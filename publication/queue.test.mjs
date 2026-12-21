import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { CMS_PRODUCTION_HOSTNAME } from '../functions/admin/api/_cms-policy.ts'
const path = 'src/content/blog/example.md'
const auth = { user: { id: 7 }, token: 'test' }
let sha = 'a'.repeat(40),
  writes = 0,
  denied = false,
  rev = 0
const oid = 'b'.repeat(40)
const head = () => rev.toString(16).padStart(40, '0')
const files = new Map([['queue.json', btoa('[]')]])
let unavailable = false
const getGitHubAppToken = async () => 'test'
mock.module('../functions/admin/api/_github-editor.ts', {
  namedExports: {
    getGitHubEditor: async () => auth,
    verifyPublicationEditor: async (id) => {
      assert.equal(id, '7')
      if (denied) throw Error()
      return auth
    },
  },
})
mock.module('../functions/admin/api/_github-api.ts', {
  namedExports: {
    getGitHubAppToken,
    githubJson: async ({ path, body }) => {
      if (path.endsWith('/main')) return { object: { sha: oid } }
      if (path.endsWith('/cms-publication')) return { object: { sha: head() } }
      if (path.includes('/contents/')) {
        const content = files.get(path.split('/contents/')[1].split('?')[0])
        if (content === undefined) throw Object.assign(Error(), { status: 404 })
        if (unavailable && path.includes('/drafts/'))
          throw Object.assign(Error(), { status: 503 })
        return { encoding: 'base64', content, size: atob(content).length }
      }
      assert.equal(path, '/graphql')
      const input = body.variables.input
      assert.equal(input.branch.branchName, 'cms-publication')
      if (input.expectedHeadOid !== head()) return { errors: ['conflict'] }
      for (const item of input.fileChanges.additions)
        files.set(item.path, item.contents)
      for (const item of input.fileChanges.deletions) files.delete(item.path)
      rev++
      return { data: { createCommitOnBranch: { commit: { oid: head() } } } }
    },
    fetchCmsTree: async () => ({ tree: [{ path, type: 'blob', sha }] }),
  },
})
mock.module('../functions/admin/api/graphql.ts', {
  namedExports: {
    validPublication: () => true,
    publishText: async (_a, _e, input) => {
      assert.equal(input.expectedHeadOid, oid)
      assert.equal(input.fileChanges.additions[0].path, path)
      writes++
      return Response.json({
        data: { createCommitOnBranch: { commit: { oid } } },
      })
    },
  },
})
const { manage, runOne, tick, editable, dateFor } =
  await import('../functions/admin/api/_publication.ts')
const { loadQueue } = await import('../functions/admin/api/_publication-git.ts')
const { onRequestPost } = await import('../functions/api/cms-tick.ts')
const env = { CMS_TICK_SECRET: 'x'.repeat(40) }
const origin = 'https://' + CMS_PRODUCTION_HOSTNAME
async function send(params, site = origin) {
  const body = JSON.stringify({
    path,
    content: '未公開の原稿',
    base: sha,
    ...params,
  })
  return manage(
    new Request(origin + '/admin/api/publication', {
      method: 'POST',
      body,
      headers: {
        origin: site,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
    }),
    env,
  )
}
test('対象・日時・出所を制限する', async () => {
  assert(!editable('.github/workflows/test.yml'))
  assert(!editable('src/content/insights/en/example.md'))
  assert(editable(path))
  assert.throws(() => dateFor('schedule', 5, 6))
  assert.equal(
    (await send({ action: 'list' }, 'https://example.org')).status,
    403,
  )
  assert.equal(
    (
      await onRequestPost({
        request: new Request(origin + '/api/cms-tick'),
        env,
      })
    ).status,
    404,
  )
})
test('Git原稿の署名、日時変更、取消、競合、二重実行、権限喪失、本番確認', async (t) => {
  const { id } = await (
    await send({ action: 'draft', base: undefined, expectedHead: oid })
  ).json()
  const row = async () => (await loadQueue(env)).jobs.find((j) => j.id === id)
  const save = async (action, due) =>
    send({ action, due, id, version: (await row()).version })
  const future = Date.now() + 600000
  await tick(env)
  assert.equal((await row()).status, 'draft')
  assert.equal(
    (await (await send({ action: 'read', id })).json()).content,
    '未公開の原稿',
  )
  const key = 'drafts/' + id + '/' + path
  assert.equal(Buffer.from(files.get(key), 'base64').toString(), '未公開の原稿')
  assert.equal((await save('schedule', future)).status, 200)
  assert.equal(
    await (await loadQueue(env)).verified(await row(), '差し替え'),
    false,
  )
  assert.equal((await send({ action: 'schedule', due: future })).status, 409)
  await save('schedule', future + 500)
  assert.equal((await row()).due, future + 500)
  await runOne(env, id)
  assert.equal((await row()).status, 'scheduled')
  await save('draft')
  assert.equal((await row()).due, null)
  assert.equal((await send({ action: 'now', id, version: 1 })).status, 409)
  await save('schedule', future)
  const expire = async () => {
    const q = await loadQueue(env)
    await q.save({ ...q.jobs[0], due: 1 }, '未公開の原稿')
  }
  await expire()
  sha = 'c'.repeat(40)
  await tick(env)
  assert.equal((await row()).status, 'conflict')
  sha = 'a'.repeat(40)
  denied = true
  await save('now')
  assert.equal((await row()).status, 'failed')
  denied = false
  assert.equal(writes, 0)
  await save('schedule', future)
  await expire()
  unavailable = true
  await assert.rejects(tick(env))
  unavailable = false
  assert.equal((await row()).status, 'scheduled')
  files.delete(key)
  await tick(env)
  assert.equal((await row()).status, 'failed')
  assert.equal(writes, 0)
  await save('schedule', future)
  await expire()
  await Promise.allSettled([runOne(env, id), runOne(env, id)])
  assert.equal(writes, 1)
  assert.equal((await row()).status, 'deploying')
  let redirected = true
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.redirect, 'manual')
    if (redirected)
      return new Response(null, {
        status: 302,
        headers: { location: 'https://example.org' },
      })
    return Response.json({ commit: oid })
  })
  await tick(env)
  assert.equal((await row()).status, 'deploying')
  redirected = false
  await tick(env)
  assert.equal((await row()).status, 'published')
  assert.equal((await save('now')).status, 409)
})

test('時計は転送先に認証情報を送らず、成功応答だけを受け付ける', async (t) => {
  const { default: clock } = await import('./clock.js')
  const config = {
    SITE: 'https://' + CMS_PRODUCTION_HOSTNAME,
    CMS_TICK_SECRET: 'x'.repeat(40),
  }
  let status = 302
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, config.SITE + '/api/cms-tick')
    assert.equal(options.redirect, 'manual')
    assert.equal(options.method, 'POST')
    assert.equal(
      options.headers.authorization,
      'Bearer ' + config.CMS_TICK_SECRET,
    )
    return status === 302
      ? new Response(null, {
          status,
          headers: { location: 'https://example.org' },
        })
      : Response.json({ ok: true })
  })
  await assert.rejects(clock.scheduled({}, config), /CMS tick failed: 302/)
  status = 200
  await clock.scheduled({}, config)
})
