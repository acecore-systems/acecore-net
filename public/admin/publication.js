;(() => {
  const $ = (id) => document.getElementById(id)
  const status = {
    draft: '下書き',
    scheduled: '予約済み',
    running: '保存中',
    deploying: '本番反映中',
    published: '公開済み',
    unknown: '要確認',
    failed: '失敗',
    conflict: '競合',
  }
  const folders = { 'systems.acecore.net': 'insights', 'acecore.net': 'blog' }
  const folder = folders[location.hostname]
  const jst = (t) => new Date(t + 32400000).toISOString().slice(0, 16)
  let current,
    dirty = false,
    busy = false,
    previous
  $('site').textContent = location.hostname + ' ・ 日本時間'
  $('create').hidden = !folder
  const notify = (text) => {
    $('notice').textContent = text
  }
  async function api(action, args = {}) {
    const res = await fetch('/admin/api/publication', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...args, action }),
    })
    if (!res.headers.get('content-type')?.includes('application/json'))
      throw Error('CMSから再ログインしてください。')
    const data = await res.json()
    if (!res.ok) throw Error(data.message)
    return data
  }
  async function guard(fn) {
    if (busy) return
    busy = true
    $('editor').inert = true
    try {
      await fn()
    } catch (e) {
      notify(e.message)
    } finally {
      busy = false
      $('editor').inert = false
    }
  }
  function edit(row) {
    current = row
    dirty = false
    $('editor').hidden = false
    $('path').textContent = row.path
    $('content').value = row.content
    $('due').value = row.due ? jst(row.due) : ''
    const locked =
      row.status &&
      !['scheduled', 'draft', 'failed', 'conflict'].includes(row.status)
    $('content').readOnly = !!locked
    $('due').disabled = !!locked
    for (const id of ['draft', 'schedule', 'now']) $(id).hidden = !!locked
    $('draft').textContent =
      row.status === 'scheduled' ? '下書きに戻す' : '下書き保存'
    $('schedule').textContent =
      row.status === 'scheduled' ? '予約を変更' : '公開予約'
    $('delete').hidden = row.status !== 'draft'
    notify(row.detail || '編集中の原稿は保存するまで反映されません。')
  }
  function open(args) {
    if (dirty && !confirm('未保存の変更を破棄しますか？')) return
    guard(async () => {
      const row = await api(args.id ? 'read' : 'open', args)
      if (args.new) {
        if (row.base) throw Error('同じURLの記事があります。')
        row.content = [
          '---',
          'title: ""',
          'description: ""',
          'date: ' + jst(Date.now()),
          ...(folder === 'blog'
            ? [
                'articleId: ' + crypto.randomUUID(),
                'lastUpdated: ' + jst(Date.now()),
              ]
            : []),
          'author: gui',
          'tags: []',
          '---',
          '',
          '',
        ].join('\n')
      }
      edit(row)
    })
  }
  async function refresh(silent = false) {
    const { jobs, files } = await api('list')
    const changed = jobs.filter(
      (j) => previous?.has(j.id) && previous.get(j.id) !== j.status,
    )
    previous = new Map(jobs.map((j) => [j.id, j.status]))
    if (!silent || changed.length)
      notify(
        changed.length
          ? changed
              .map((j) => status[j.status] + ' ' + j.path + ' ' + j.detail)
              .join(' / ')
          : '原稿を選択してください。',
      )
    $('files').replaceChildren(
      new Option('選択してください', ''),
      ...files.sort().map((path) => new Option(path, path)),
    )
    $('jobs').replaceChildren()
    if (!jobs.length) $('jobs').textContent = '保存した原稿はありません。'
    for (const j of jobs) {
      const b = document.createElement('button')
      b.textContent = [
        status[j.status],
        j.due ? jst(j.due).replace('T', ' ') : '',
        j.path,
        j.detail,
      ]
        .filter(Boolean)
        .join('\n')
      b.setAttribute('aria-current', String(j.id === current?.id))
      b.onclick = () => open(j)
      $('jobs').append(b)
    }
  }
  $('files').onchange = (e) => {
    if (e.target.value) open({ path: e.target.value })
    e.target.value = ''
  }
  $('new').onclick = () => {
    const slug = $('slug').value.trim()
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))
      return notify('英小文字・数字・ハイフンで入力してください。')
    open({ path: 'src/content/' + folder + '/' + slug + '.md', new: true })
  }
  $('refresh').onclick = () => guard(() => refresh())
  $('editor').oninput = () => {
    dirty = true
  }
  window.addEventListener('beforeunload', (e) => {
    if (dirty) {
      e.preventDefault()
      e.returnValue = true
    }
  })
  $('editor').onsubmit = (e) => {
    e.preventDefault()
    if (!current || !e.submitter) return
    const action = e.submitter.id
    const due = Date.parse($('due').value + ':00+09:00')
    if (action === 'schedule' && !(due > Date.now()))
      return notify('未来の日時を選択してください。')
    if (
      (action !== 'draft' || current.status === 'scheduled') &&
      !confirm(
        current.path +
          '\n' +
          e.submitter.textContent +
          (action === 'schedule'
            ? '　' + jst(due).replace('T', ' ') + '（日本時間）'
            : '') +
          'を実行しますか？',
      )
    )
      return
    guard(async () => {
      const result = await api(action, {
        ...current,
        due,
        content: $('content').value,
      })
      dirty = false
      current = null
      $('editor').hidden = true
      await refresh()
      if (result.id) edit(await api('read', { id: result.id }))
      notify(
        action === 'delete'
          ? '削除しました。'
          : status[current.status] +
              '　' +
              (current.detail || '保存しました。'),
      )
    })
  }
  guard(async () => {
    await refresh()
    const id = location.hash.slice(1)
    if (id && previous?.has(id)) edit(await api('read', { id }))
  })
  setInterval(() => {
    if (!document.hidden && previous) guard(() => refresh(true))
  }, 60000)
})()
