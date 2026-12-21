import { CMS_REPOSITORY as repo } from './_cms-policy.ts'
import {
  githubJson,
  getGitHubAppToken,
  type CmsGitHubAppEnv,
} from './_github-api.ts'
export type QueueEnv = CmsGitHubAppEnv & { CMS_TICK_SECRET?: string }
export type Job = {
  id: string
  editor: string
  path: string
  base: string
  due: number | null
  status: string
  version: number
  updated: number
  oid: string | null
  detail: string
  approval?: string
}
const branch = 'cms-publication'
const index = 'queue.json'
const repositoryNameWithOwner = repo.owner + '/' + repo.name
const root = '/repos/' + repositoryNameWithOwner
const encoder = new TextEncoder()
function bytes(text: string) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
}
function base64(data: Uint8Array) {
  let text = ''
  for (let i = 0; i < data.length; i += 8192)
    text += String.fromCharCode(...data.subarray(i, i + 8192))
  return btoa(text)
}
export async function loadQueue(env: QueueEnv) {
  if (!env.CMS_TICK_SECRET || env.CMS_TICK_SECRET.length < 32)
    throw Error('Missing publication secret')
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(env.CMS_TICK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  const token = await getGitHubAppToken(env)
  const ref = await githubJson<{ object: { sha: string } }>({
    token,
    path: root + '/git/ref/heads/' + branch,
  })
  const expectedHeadOid = ref.object.sha
  if (!/^[a-f0-9]{40}$/.test(expectedHeadOid))
    throw Error('Missing publication branch')
  function filename(job: Job) {
    if (
      !/^[0-9a-f-]{36}$/.test(job.id) ||
      !job.path.startsWith('src/') ||
      job.path.includes('..') ||
      job.path.includes('\\')
    )
      throw Error('Invalid draft filename')
    return 'drafts/' + job.id + '/' + job.path
  }
  function approval(job: Job, content: string) {
    return encoder.encode(
      JSON.stringify([
        repositoryNameWithOwner,
        branch,
        job.id,
        job.editor,
        job.path,
        job.base,
        job.version,
        job.due,
        content,
      ]),
    )
  }
  function file(path: string, content: string) {
    return { path, contents: base64(encoder.encode(content)) }
  }
  async function read(path: string) {
    const file = await githubJson<{
      encoding: string
      content: string
      size: number
    }>({
      token,
      path:
        root +
        '/contents/' +
        path.split('/').map(encodeURIComponent).join('/') +
        '?ref=' +
        expectedHeadOid,
    })
    if (file.encoding !== 'base64') throw Error('Publication blob too large')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      bytes(file.content),
    )
  }
  const jobs: Job[] = JSON.parse(await read(index))
  if (
    !Array.isArray(jobs) ||
    new Set(jobs.map((j) => j.id)).size !== jobs.length
  )
    throw Error('Invalid queue')
  async function commit(job: Job, content?: string, remove = false) {
    const next = jobs.filter((j) => j.id !== job.id)
    if (!remove) {
      const entry = { ...job }
      delete entry.approval
      if (job.status === 'scheduled') {
        if (content === undefined) throw Error('Missing draft')
        entry.approval = base64(
          new Uint8Array(
            await crypto.subtle.sign('HMAC', key, approval(job, content)),
          ),
        )
      }
      next.push(entry)
    }
    const data = JSON.stringify(next, null, 2)
    if (encoder.encode(data).length > 900000)
      throw Error('Archive completed publications first')
    const additions = [file(index, data)]
    const path = filename(job)
    if (content !== undefined) additions.push(file(path, content))
    const input = {
      branch: { repositoryNameWithOwner, branchName: branch },
      message: { headline: '[skip ci] cms: update publication queue' },
      expectedHeadOid,
      fileChanges: { additions, deletions: remove ? [{ path }] : [] },
    }
    const result = await githubJson<{
      errors?: unknown
      data?: { createCommitOnBranch?: { commit?: { oid: string } } }
    }>({
      token,
      path: '/graphql',
      method: 'POST',
      body: {
        query:
          'mutation Save($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}',
        variables: { input },
      },
    })
    if (result.errors || !result.data?.createCommitOnBranch?.commit?.oid)
      throw Error('Queue changed. Reload before retrying.')
  }
  return {
    jobs,
    read: async (job: Job) => {
      const content = await read(filename(job))

      return content
    },
    verified: async (job: Job, content: string) => {
      try {
        return (
          !!job.approval &&
          (await crypto.subtle.verify(
            'HMAC',
            key,
            bytes(job.approval),
            approval(job, content),
          ))
        )
      } catch {
        return false
      }
    },
    save: (job: Job, content?: string) => commit(job, content),
    remove: (job: Job) => commit(job, undefined, true),
  }
}
