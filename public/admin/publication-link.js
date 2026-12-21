;(() => {
  const original = window.fetch.bind(window)
  const link = document.createElement('a')
  link.href = '/admin/publication.html'
  link.target = '_blank'
  link.rel = 'noopener'
  link.textContent = '下書き・公開予約 ↗'
  link.className = 'publication-link'
  document.addEventListener('DOMContentLoaded', () =>
    document.body.append(link),
  )
  const choose = (path) =>
    new Promise((resolve) => {
      const dialog = document.createElement('dialog')
      dialog.className = 'publication-choice'
      const form = document.createElement('form')
      form.method = 'dialog'
      const title = document.createElement('h2')
      title.textContent = '公開方法を選択'
      const target = document.createElement('p')
      target.textContent =
        path +
        '　下書き・予約も公開GitHubに保存されます。機密情報は入力しないでください。'
      const label = document.createElement('label')
      label.textContent = '予約日時（日本時間）'
      const time = document.createElement('input')
      time.type = 'datetime-local'
      label.append(time)
      form.append(title, target, label)
      for (const [value, caption] of [
        ['cancel', '戻る'],
        ['draft', '下書き保存'],
        ['schedule', '公開予約'],
        ['now', '今すぐ公開'],
      ]) {
        const button = document.createElement('button')
        button.value = value
        button.textContent = caption
        form.append(button)
      }
      form.onsubmit = (e) => {
        if (
          e.submitter?.value === 'schedule' &&
          !(Date.parse(time.value + ':00+09:00') > Date.now())
        ) {
          e.preventDefault()
          time.setCustomValidity('未来の日時を指定してください。')
          time.reportValidity()
        }
      }
      time.oninput = () => time.setCustomValidity('')
      dialog.onclose = () => {
        const action = dialog.returnValue
        dialog.remove()
        resolve({ action, due: Date.parse(time.value + ':00+09:00') })
      }
      dialog.append(form)
      document.body.append(dialog)
      dialog.showModal()
    })
  const stop = (message) =>
    Response.json({ errors: [{ message }], message }, { status: 409 })
  window.fetch = async (resource, options) => {
    const url = new URL(
      resource instanceof Request ? resource.url : resource,
      location.href,
    )
    if (url.origin !== location.origin || url.pathname !== '/admin/api/graphql')
      return original(resource, options)
    const req = new Request(
      resource instanceof Request ? resource.clone() : resource,
      options,
    )
    if (req.method !== 'POST') return original(resource, options)
    const body = await req.json()
    const input = body.variables?.input
    if (!input?.fileChanges) return original(resource, options)
    const { additions = [], deletions = [] } = input.fileChanges
    if (
      additions.length !== 1 ||
      deletions.length ||
      !/\.(md|json)$/.test(additions[0].path)
    ) {
      if (
        !confirm('画像の同時保存や削除は予約対象外です。今すぐ公開しますか？')
      )
        return stop('操作を取り消しました。')
      return original(resource, options)
    }
    const { path, contents } = additions[0]
    const { action, due } = await choose(path)
    if (action === 'now') return original(resource, options)
    if (action !== 'draft' && action !== 'schedule')
      return stop('公開を取り消しました。')
    const content = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(atob(contents), (c) => c.charCodeAt(0)),
    )
    const result = await original('/admin/api/publication', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path,
        content,
        expectedHead: input.expectedHeadOid,
        action,
        due,
      }),
    })
    if (!result.ok) {
      const reason = await result.json().catch(() => ({}))
      const message =
        reason.message ||
        '原稿を保存できませんでした。ログインを確認してください。'
      alert(message)
      return stop(message)
    }
    const { id } = await result.json()
    location.assign('/admin/publication.html#' + id)
    return stop('原稿は保存済みです。公開予約一覧で確認してください。')
  }
})()
