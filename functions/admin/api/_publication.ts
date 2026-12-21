import {
  getGitHubEditor,
  verifyPublicationEditor,
  type CmsEditorEnv,
} from './_github-editor.ts'
import { getGitHubAppToken, fetchCmsTree, githubJson } from './_github-api.ts'
import {
  CMS_PRODUCTION_HOSTNAME,
  CMS_REPOSITORY,
  isAllowedCmsWritePath,
} from './_cms-policy.ts'
import { publishText, validPublication } from './graphql.ts'
import { loadQueue, type Job, type QueueEnv } from './_publication-git.ts'
export type Env = CmsEditorEnv & QueueEnv & { CMS_TICK_SECRET?: string }
const root = '/repos/' + CMS_REPOSITORY.owner + '/' + CMS_REPOSITORY.name
const marker = '/.well-known/acecore-build.json'
export const reply = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
  })
const reject = (message: string, status = 400) => reply({ message }, status)
export function editable(path: string) {
  return (
    /\.(?:json|md)$/.test(path) &&
    path.startsWith('src/') &&
    isAllowedCmsWritePath(path)
  )
}
async function snapshot(token: string) {
  const ref = await githubJson<{ object: { sha: string } }>({
    token,
    path: root + '/git/ref/heads/main',
  })
  const head = ref.object.sha
  const { tree } = await fetchCmsTree(token, head)
  return {
    head,
    files: new Map(
      tree
        .filter((x) => x.type === 'blob' && editable(x.path))
        .map((x) => [x.path, x.sha]),
    ),
  }
}
function encode(text: string) {
  const bytes = new TextEncoder().encode(text)
  let str = ''
  for (let i = 0; i < bytes.length; i += 8192)
    str += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(str)
}
export function dateFor(action: string, due: unknown, now: number) {
  if (action === 'draft') return null
  if (action === 'now') return now
  if (
    action === 'schedule' &&
    typeof due === 'number' &&
    Number.isSafeInteger(due) &&
    due > now &&
    due <= 8640000000000000
  )
    return due
  throw new Error('予約日時は未来を指定してください。')
}

function publicationInput(head: string, path: string, content: string) {
  return {
    branch: {
      repositoryNameWithOwner: CMS_REPOSITORY.owner + '/' + CMS_REPOSITORY.name,
      branchName: CMS_REPOSITORY.branch,
    },
    expectedHeadOid: head,
    message: { headline: 'cms: publish' },
    fileChanges: { additions: [{ path, contents: encode(content) }] },
  }
}
const pending = ['scheduled', 'running', 'deploying']
export async function manage(request: Request, env: Env) {
  if (
    new URL(request.url).hostname !== CMS_PRODUCTION_HOSTNAME ||
    request.headers.get('Origin') !== new URL(request.url).origin ||
    request.headers.get('Content-Type') !== 'application/json'
  )
    return reject('管理画面から操作してください。', 403)
  if (!env.CMS_TICK_SECRET || env.CMS_TICK_SECRET.length < 32)
    return reject('予約公開の初期設定が必要です。', 503)
  const auth = await getGitHubEditor(request, env, { forceRefresh: true })
  const editor = String(auth.user.id)
  const token = await getGitHubAppToken(env)
  const size = Number(request.headers.get('content-length'))
  if (!size || size > 1500000)
    return reject('データサイズを確認してください。', 413)
  const { action, id, version, path, due, base, content, expectedHead } =
    await request.json<Record<string, unknown>>()
  const queue = await loadQueue(env)
  const owned = queue.jobs.filter((j) => j.editor === editor)
  if (action === 'list') {
    const { files } = await snapshot(token)
    return reply({
      files: [...files.keys()],
      jobs: owned.sort((a, b) => b.updated - a.updated),
    })
  }
  const old = owned.find((j) => j.id === id)
  if (id && (!old || (action !== 'read' && old.version !== version)))
    return reject('一覧を更新してください。', 409)
  if (action === 'read' && old)
    return reply({ ...old, content: await queue.read(old) })
  if (typeof path !== 'string' || !editable(path) || (old && old.path !== path))
    return reject('編集できないファイルです。')
  if (old && !['draft', 'scheduled', 'failed', 'conflict'].includes(old.status))
    return reject('処理中または公開済みです。', 409)
  if (action === 'delete' && old && old.status === 'draft') {
    await queue.remove(old)
    return reply({ ok: true })
  }
  const { head, files } = await snapshot(token)
  const current = files.get(path) ?? ''
  if (action === 'open') {
    if (!current) return reply({ path, base: '', content: '' })
    const blob = await githubJson<{ content: string; encoding: string }>({
      token,
      path: root + '/git/blobs/' + current,
    })
    if (blob.encoding !== 'base64') return reject('本文を取得できません。')
    return reply({
      path,
      base: current,
      content: new TextDecoder().decode(
        Uint8Array.from(atob(blob.content), (c) => c.charCodeAt(0)),
      ),
    })
  }
  if (
    typeof content !== 'string' ||
    !content.trim() ||
    new TextEncoder().encode(content).length > 448 * 1024
  )
    return reject('本文は1～448 KiB以内で入力してください。')
  const source = expectedHead === head && !id ? current : base
  if (
    typeof source !== 'string' ||
    (old && old.base !== source) ||
    ((!old || action !== 'draft') && current !== source)
  )
    return reject('対象が更新されています。最新版を開き直してください。', 409)
  const now = Date.now()
  let at
  try {
    at = dateFor(String(action), due, now)
  } catch {
    return reject('未来の日時を指定してください。')
  }
  if (at !== null) {
    if (
      queue.jobs.some(
        (j) => j.id !== id && j.path === path && pending.includes(j.status),
      )
    )
      return reject('このファイルには既に予約があります。', 409)
    try {
      if (!validPublication(publicationInput(head, path, content)))
        throw Error()
    } catch {
      return reject('本文・必須項目・ファイル名を確認してください。')
    }
  }
  const job: Job = {
    id: old?.id ?? crypto.randomUUID(),
    editor,
    path,
    base: source,
    due: at,
    status: at === null ? 'draft' : 'scheduled',
    version: (old?.version ?? 0) + 1,
    updated: now,
    oid: null,
    detail: '',
  }
  await queue.save(job, content)
  if (action === 'now') await runOne(env, job.id)
  return reply({ id: job.id })
}

export async function runOne(env: Env, id: string) {
  const queue = await loadQueue(env)
  const job = queue.jobs.find((j) => j.id === id)
  if (
    !job ||
    job.status !== 'scheduled' ||
    job.due === null ||
    job.due > Date.now()
  )
    return
  let content: string
  try {
    content = await queue.read(job)
  } catch (error) {
    if (
      !error ||
      typeof error !== 'object' ||
      !('status' in error) ||
      error.status !== 404
    )
      throw error
    return queue.save({
      ...job,
      status: 'failed',
      version: job.version + 1,
      updated: Date.now(),
      detail: '予約原稿がGit上にありません。履歴を確認してください。',
    })
  }
  if (!(await queue.verified(job, content)))
    return queue.save({
      ...job,
      status: 'conflict',
      version: job.version + 1,
      detail:
        'Git上で予約内容が変わりました。内容を確認して再予約してください。',
    })
  const claimed = {
    ...job,
    version: job.version + 1,
    status: 'running',
    updated: Date.now(),
  }
  await queue.save(claimed)
  const finish = async (
    status: string,
    detail: string,
    oid: string | null = null,
  ) => {
    const current = await loadQueue(env)
    if (
      current.jobs.some(
        (j) =>
          j.id === id &&
          j.status === 'running' &&
          j.version === claimed.version,
      )
    )
      await current.save({
        ...claimed,
        status,
        detail,
        oid,
        version: claimed.version + 1,
        updated: Date.now(),
      })
  }
  let writing = false
  try {
    if (!editable(job.path)) return finish('failed', '対象外のファイルです。')
    const auth = await verifyPublicationEditor(job.editor, env)
    const token = await getGitHubAppToken(env)
    const { head, files } = await snapshot(token)
    if ((files.get(job.path) ?? '') !== job.base)
      return finish(
        'conflict',
        '対象が変更されました。最新版から作り直してください。',
      )
    writing = true
    const response = await publishText(
      auth,
      env,
      publicationInput(head, job.path, content),
    )
    if (!response.ok)
      return finish('failed', '保存検証または競合の確認に失敗しました。')
    const result = await response.json<{
      data: { createCommitOnBranch: { commit: { oid: string } } }
    }>()
    const oid = result.data.createCommitOnBranch.commit.oid
    if (!/^[0-9a-f]{40}$/.test(oid)) throw Error()
    return finish('deploying', '本番ビルドを確認中です。', oid)
  } catch {
    return finish(
      writing ? 'unknown' : 'failed',
      writing
        ? '保存結果をGitHubで照合してください。'
        : '編集権限またはGitHubへの接続を確認してください。',
    )
  }
}

export async function tick(env: Env) {
  const now = Date.now()
  const queue = await loadQueue(env)
  const stale = queue.jobs.find(
    (j) => j.status === 'running' && now - j.updated > 900000,
  )
  if (stale)
    return queue.save({
      ...stale,
      status: 'unknown',
      version: stale.version + 1,
      detail: '実行中断。GitHubを確認してください。',
    })
  const pending = queue.jobs.filter((j) => j.status === 'deploying')
  if (pending.length) {
    let live = ''
    try {
      const resp = await fetch(
        'https://' + CMS_PRODUCTION_HOSTNAME + marker + '?t=' + now,
        { cache: 'no-store', redirect: 'manual' },
      )
      if (resp.ok) live = (await resp.json<{ commit: string }>()).commit
    } catch {
      /* Try again on the next tick. */
    }
    for (const job of pending) {
      const ok = live === job.oid
      if (!ok && now - job.updated < 1800000) continue
      return queue.save({
        ...job,
        status: ok ? 'published' : 'unknown',
        detail: ok
          ? '本番反映を確認しました。'
          : '本番反映を確認できません。デプロイ履歴を確認してください。',
        updated: now,
        version: job.version + 1,
      })
    }
  }
  const next = queue.jobs
    .filter((j) => j.status === 'scheduled' && j.due !== null && j.due <= now)
    .sort((a, b) => Number(a.due) - Number(b.due))[0]
  if (next) await runOne(env, next.id)
}
