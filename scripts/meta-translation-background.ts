import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import selection from '../config/ai-models.generated.json' with { type: 'json' }

export interface MetaTranslationInput {
  custom_id: string
  body: Record<string, unknown>
}
export interface MetaJournalEntry {
  customId: string
  state: 'queued' | 'dispatching' | 'submitted' | 'failed' | 'superseded'
  requestKey: string
  ownerGroupId?: string
  model?: string
  deletingAt?: string
  responseId?: string
  deletedAt?: string
}
export interface MetaJournalGroup {
  delta?: { head: string; base: string }
  repairFor?: string
  id: string
  createdAt: string
  processedAt?: string
  manualReview?: 'invalid_after_repair'
  entries: MetaJournalEntry[]
  superseded?: {
    reason: 'translations_already_merged'
    pullRequest: number
    mergedCommit: string
    validatedCommit: string
    sourcePath: string
    sourceHash: string
    targetPath: string[]
    targetHashes: Record<string, string>
    acceptedResponseStatus: string
  }
}
export interface MetaJournal {
  version: 1
  groups: Record<string, MetaJournalGroup>
}
export interface JournalStore {
  read(): Promise<MetaJournal>
  mutate(change: (journal: MetaJournal) => void): Promise<MetaJournal>
}
const BRANCH = 'translation/meta-journal'
const JOURNAL_PATH = '.translation-meta/journal.json'
const BASE_URL = 'https://api.meta.ai/v1'
const META_TRANSLATION_MODEL = 'muse-ember-1.1'
const LEGACY_META_MODEL = 'muse-ember-1.0'
const empty = (): MetaJournal => ({ version: 1, groups: {} })

function snapshot(journal: MetaJournal): void {
  const dir = process.env.RUNNER_TEMP
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, 'meta-translation-journal.json'),
    JSON.stringify(journal, null, 2),
  )
}
function validJournal(value: unknown): value is MetaJournal {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as MetaJournal).version === 1 &&
    typeof (value as MetaJournal).groups === 'object' &&
    (value as MetaJournal).groups !== null &&
    !Array.isArray((value as MetaJournal).groups)
  )
}
export function createGitHubJournalStore(
  repo: string,
  token: string,
  baseSha: string,
  fetchImpl = fetch,
): JournalStore {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    !token ||
    !/^[a-f0-9]{40}$/.test(baseSha)
  )
    throw new Error('invalid_journal_configuration')
  const root = `https://api.github.com/repos/${repo}`
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  // Pin content reads to commits. GitHub can briefly serve an older branch
  // snapshot after a successful write; never feed that snapshot to a mutator.
  let writtenCommit: string | undefined
  const readState = async (): Promise<{
    journal: MetaJournal
    sha?: string
  }> => {
    let ref = await fetchImpl(`${root}/git/ref/heads/${BRANCH}`, { headers })
    if (ref.status === 404) {
      const created = await fetchImpl(`${root}/git/refs`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: `refs/heads/${BRANCH}`, sha: baseSha }),
      })
      if (!created.ok && created.status !== 422)
        throw new Error(`journal_ref_create_${created.status}`)
      ref = await fetchImpl(`${root}/git/ref/heads/${BRANCH}`, { headers })
    }
    if (!ref.ok) throw new Error(`journal_ref_read_${ref.status}`)
    const refData = (await ref.json()) as { object?: { sha?: unknown } }
    const branchCommit = refData.object?.sha
    if (
      typeof branchCommit !== 'string' ||
      !/^[a-f0-9]{40}$/.test(branchCommit)
    )
      throw new Error('journal_invalid_ref')
    let commit = branchCommit
    if (writtenCommit && branchCommit !== writtenCommit) {
      const comparison = await fetchImpl(
        `${root}/compare/${writtenCommit}...${branchCommit}`,
        { headers },
      )
      if (!comparison.ok)
        throw new Error(`journal_compare_${comparison.status}`)
      const { status } = (await comparison.json()) as { status?: unknown }
      if (status === 'behind') commit = writtenCommit
      else if (status !== 'ahead' && status !== 'identical')
        throw new Error('journal_history_diverged')
    }
    const response = await fetchImpl(
      `${root}/contents/${JOURNAL_PATH}?ref=${commit}`,
      { headers },
    )
    if (response.status === 404) return { journal: empty() }
    if (!response.ok) throw new Error(`journal_read_${response.status}`)
    const data = (await response.json()) as { content?: string; sha?: string }
    if (!data.content || !data.sha) throw new Error('journal_invalid_response')
    const journal: unknown = JSON.parse(
      Buffer.from(data.content.replace(/\s/g, ''), 'base64').toString('utf8'),
    )
    if (!validJournal(journal)) throw new Error('journal_invalid_content')
    return { journal, sha: data.sha }
  }
  return {
    async read() {
      const { journal } = await readState()
      snapshot(journal)
      return journal
    },
    async mutate(change) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const { journal, sha } = await readState()
        change(journal)
        const response = await fetchImpl(`${root}/contents/${JOURNAL_PATH}`, {
          method: 'PUT',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: '翻訳処理の進行状態を記録',
            branch: BRANCH,
            content: Buffer.from(JSON.stringify(journal)).toString('base64'),
            ...(sha ? { sha } : {}),
          }),
        })
        if (response.ok) {
          const result = (await response.json()) as {
            commit?: { sha?: unknown }
          }
          const commit = result.commit?.sha
          if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit))
            throw new Error('journal_write_missing_commit')
          writtenCommit = commit
          snapshot(journal)
          return journal
        }
        if (![409, 422].includes(response.status))
          throw new Error(`journal_write_${response.status}`)
      }
      throw new Error('journal_conflict')
    },
  }
}
export function metaTranslationRoute() {
  const route = selection.features['acecore-net.translation.background']
  if (
    selection.schema_version !== 1 ||
    route?.profile !== 'text.background' ||
    route.reasoning_effort !== 'max' ||
    route.provider !== 'meta' ||
    route.execution_mode !== 'realtime' ||
    route.api_model_id !== META_TRANSLATION_MODEL
  )
    throw new Error('unsupported_meta_translation_route')
  return { model: route.api_model_id, reasoning: { effort: 'max' } }
}
export function metaBackgroundBody(body: Record<string, unknown>) {
  return {
    ...body,
    ...metaTranslationRoute(),
    background: true,
    store: true,
  }
}
export function metaRequestHash(customId: string): string {
  return createHash('sha256').update(customId).digest('hex')
}
function journalInput(input: MetaTranslationInput): MetaTranslationInput {
  // Keep the old hash for existing requests even when the model in the draft changes.
  // Keep the pre-max site translation key so accepted work is not resubmitted.
  const reasoning = input.body.reasoning as { effort?: string } | undefined
  if (
    input.body.model === META_TRANSLATION_MODEL &&
    reasoning?.effort === 'max'
  ) {
    input = {
      ...input,
      body: { ...input.body, reasoning: { ...reasoning, effort: 'low' } },
    }
  }
  return Object.hasOwn(input.body, 'model')
    ? { ...input, body: { ...input.body, model: LEGACY_META_MODEL } }
    : input
}
export function metaInputHash(input: MetaTranslationInput): string {
  return createHash('sha256')
    .update(JSON.stringify(journalInput(input)))
    .digest('hex')
}
export function metaGroupId(inputs: readonly MetaTranslationInput[]): string {
  return (
    'meta-' +
    createHash('sha256')
      .update(JSON.stringify(inputs.map(journalInput)))
      .digest('hex')
      .slice(0, 32)
  )
}
export async function submitMetaTranslations(
  inputs: readonly MetaTranslationInput[],
  store: JournalStore,
  apiKey: string,
  fetchImpl = fetch,
  job?: Pick<MetaJournalGroup, 'delta' | 'repairFor'>,
): Promise<string> {
  if (!apiKey) throw new Error('META_TRANSLATION_API_KEY is required')
  if (
    job &&
    (!inputs.length ||
      new Set(inputs.map((i) => i.custom_id)).size !== inputs.length)
  )
    throw new Error('meta_duplicate_or_empty_input')
  const id = metaGroupId(inputs)
  await store.mutate((journal) => {
    if (job && !journal.groups[id]) {
      const reserved = new Set(
        Object.values(journal.groups).flatMap((g) =>
          g.entries.map((e) => e.customId),
        ),
      )
      if (inputs.some((i) => reserved.has(i.custom_id)))
        throw new Error('meta_duplicate_reservation')
      if (
        job.repairFor &&
        Object.values(journal.groups).some((g) => g.repairFor === job.repairFor)
      )
        throw new Error('meta_repair_already_reserved')
    }
    if (!journal.groups[id])
      journal.groups[id] = {
        ...job,
        id,
        createdAt: new Date().toISOString(),
        entries: inputs.map((input) => ({
          customId: input.custom_id,
          requestKey: metaInputHash(input),
          state: 'queued',
        })),
      }
    if (job && journal.groups[id].repairFor !== job.repairFor)
      throw new Error('meta_parent_mismatch')
    if (job && journal.groups[id].entries.some((e) => e.state === 'failed'))
      throw new Error('meta_rejected_submission')
    if (journal.groups[id].entries.some((e) => e.state === 'dispatching'))
      throw new Error('meta_unknown_submission')
  })
  for (let index = 0; index < inputs.length; index++) {
    const request = metaBackgroundBody(inputs[index].body)
    let reserved = false
    await store.mutate((journal) => {
      reserved = false
      const entry = journal.groups[id]?.entries[index]
      if (!entry || entry.customId !== inputs[index].custom_id)
        throw new Error('journal_input_mismatch')
      if (entry.requestKey !== metaInputHash(inputs[index]))
        throw new Error('journal_input_mismatch')
      if (entry.state === 'queued') {
        const matches = Object.values(journal.groups).flatMap((group) =>
          group.entries.filter(
            (other) =>
              other !== entry &&
              other.requestKey === entry.requestKey &&
              !other.deletedAt,
          ),
        )
        const active = matches.find(
          (other) =>
            other.deletingAt ||
            other.state === 'dispatching' ||
            other.state === 'submitted' ||
            other.state === 'failed' ||
            other.state === 'superseded',
        )
        if (active?.deletingAt) return
        if (active) {
          entry.state = active.state
          entry.ownerGroupId = active.ownerGroupId
          entry.model = active.model
          entry.responseId = active.responseId
        } else {
          entry.state = 'dispatching'
          entry.ownerGroupId = id
          entry.model = request.model
          reserved = true
        }
      }
    })
    if (!reserved) continue
    // Once marked dispatching, a lost response is unknown and must never be resent automatically.
    let response: Response | undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      response = await fetchImpl(`${BASE_URL}/responses`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...request,
          metadata: {
            translation_group: id,
            request_hash: metaRequestHash(inputs[index].custom_id),
          },
        }),
        signal: AbortSignal.timeout(120_000),
      })
      // A 429 explicitly rejects the request; an unknown network/5xx outcome is never retried.
      if (response.status !== 429 || attempt === 2) break
      const retryAfter = response.headers.get('retry-after')
      const seconds = retryAfter === null ? NaN : Number(retryAfter)
      const delay =
        Number.isFinite(seconds) && seconds >= 0
          ? Math.min(seconds * 1000, 30_000)
          : (attempt + 1) * 1000
      await response.body?.cancel()
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    if (!response) throw new Error('meta_submit_missing_response')
    if (!response.ok) {
      if (
        response.status === 429 ||
        [400, 401, 403, 404, 413, 422].includes(response.status)
      ) {
        const state = response.status === 429 ? 'queued' : 'failed'
        await store.mutate((journal) => {
          const key = journal.groups[id].entries[index].requestKey
          for (const group of Object.values(journal.groups))
            for (const entry of group.entries)
              if (
                entry.requestKey === key &&
                entry.ownerGroupId === id &&
                entry.state === 'dispatching'
              ) {
                entry.state = state
                if (state === 'queued') entry.ownerGroupId = undefined
              }
        })
      }
      throw new Error(`meta_submit_${response.status}`)
    }
    const result: unknown = await response.json()
    const responseId = (result as { id?: unknown })?.id
    if (
      typeof responseId !== 'string' ||
      !/^resp_[A-Za-z0-9_-]+$/.test(responseId)
    )
      throw new Error('meta_submit_missing_id')
    // Retain the accepted ID in an artifact even if the journal write fails.
    if (process.env.RUNNER_TEMP) {
      try {
        mkdirSync(process.env.RUNNER_TEMP, { recursive: true })
        appendFileSync(
          path.join(process.env.RUNNER_TEMP, 'meta-translation-receipts.jsonl'),
          JSON.stringify({
            groupId: id,
            customId: inputs[index].custom_id,
            responseId,
          }) + '\n',
        )
      } catch {
        console.error(
          'Meta receipt artifact write failed; persisting the ID to the journal.',
        )
      }
    }
    await store.mutate((journal) => {
      const entry = journal.groups[id].entries[index]
      if (entry.state !== 'dispatching')
        throw new Error('journal_state_changed')
      for (const group of Object.values(journal.groups))
        for (const target of group.entries)
          if (
            target.requestKey === entry.requestKey &&
            target.ownerGroupId === id &&
            target.state === 'dispatching'
          ) {
            target.responseId = responseId
            target.state = 'submitted'
          }
    })
  }
  const final = await store.read()
  if (job && final.groups[id].entries.some((entry) => entry.state === 'failed'))
    throw new Error('meta_rejected_submission')
  if (final.groups[id].entries.some((entry) => entry.state === 'dispatching'))
    throw new Error('meta_unknown_submission')
  if (final.groups[id].entries.some((entry) => entry.state === 'queued'))
    throw new Error('meta_cleanup_pending')
  return id
}
export async function finalizeMetaGroup(
  id: string,
  store: JournalStore,
): Promise<void> {
  if (!/^meta-[a-f0-9]{32}$/.test(id)) throw new Error('invalid_meta_group_id')
  await store.mutate((journal) => {
    const group = journal.groups[id]
    if (
      !group ||
      group.manualReview ||
      group.entries.some(
        (entry) => entry.state === 'queued' || entry.state === 'dispatching',
      )
    )
      throw new Error('meta_group_not_finalizable')
    group.processedAt ??= new Date().toISOString()
    for (const child of Object.values(journal.groups)) {
      if (child.repairFor !== id) continue
      if (child.entries.some((e) => e.state !== 'submitted'))
        throw new Error('meta_repair_not_finalizable')
      child.processedAt ??= group.processedAt
    }
  })
}
export async function reconcileMetaReceipt(
  receipt: { groupId: string; customId: string; responseId: string },
  store: JournalStore,
  apiKey: string,
  fetchImpl = fetch,
): Promise<void> {
  if (
    !apiKey ||
    !/^meta-[a-f0-9]{32}$/.test(receipt.groupId) ||
    !/^resp_[A-Za-z0-9_-]+$/.test(receipt.responseId)
  )
    throw new Error('invalid_meta_receipt')
  const response = await fetchImpl(
    `${BASE_URL}/responses/${receipt.responseId}`,
    {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30_000),
    },
  )
  if (!response.ok) throw new Error(`meta_receipt_poll_${response.status}`)
  const value = (await response.json()) as {
    id?: unknown
    model?: unknown
    metadata?: { translation_group?: unknown; request_hash?: unknown }
  }
  if (
    value.id !== receipt.responseId ||
    value.metadata?.translation_group !== receipt.groupId ||
    value.metadata?.request_hash !== metaRequestHash(receipt.customId)
  )
    throw new Error('meta_receipt_mismatch')
  await store.mutate((journal) => {
    const group = journal.groups[receipt.groupId]
    const entry = group?.entries.find(
      (item) => item.customId === receipt.customId,
    )
    if (
      !entry ||
      group.processedAt ||
      (entry.state !== 'dispatching' &&
        !(
          entry.state === 'submitted' && entry.responseId === receipt.responseId
        ))
    )
      throw new Error('meta_receipt_state_mismatch')
    if (value.model !== (entry.model ?? LEGACY_META_MODEL))
      throw new Error('meta_receipt_mismatch')
    for (const otherGroup of Object.values(journal.groups))
      for (const target of otherGroup.entries)
        if (
          target.requestKey === entry.requestKey &&
          target.ownerGroupId === receipt.groupId &&
          target.state === 'dispatching'
        ) {
          target.responseId = receipt.responseId
          target.state = 'submitted'
        }
  })
}

// Only processed groups are eligible: the PR/processed artifact already exists.
export async function cleanupProcessedMetaResponses(
  store: JournalStore,
  apiKey: string,
  fetchImpl = fetch,
  groupIds?: ReadonlySet<string>,
): Promise<void> {
  if (!apiKey) throw new Error('META_TRANSLATION_API_KEY is required')
  const journal = await store.read()
  const ids = new Set(
    Object.values(journal.groups).flatMap((group) =>
      group.entries
        .filter(
          (entry) =>
            (!groupIds || groupIds.has(group.id)) &&
            group.processedAt &&
            entry.responseId &&
            !entry.deletedAt,
        )
        .map((entry) => entry.responseId!),
    ),
  )
  for (const responseId of ids) {
    if (!/^resp_[A-Za-z0-9_-]+$/.test(responseId))
      throw new Error('journal_invalid_response_id')
    let eligible = false
    await store.mutate((latest) => {
      eligible = false
      const all = Object.values(latest.groups).flatMap((group) =>
        group.entries.map((entry) => ({ group, entry })),
      )
      const refs = all.filter(
        ({ entry }) => entry.responseId === responseId && !entry.deletedAt,
      )
      if (!refs.length) return
      const keys = new Set(refs.map(({ entry }) => entry.requestKey))
      const deleting = refs.some(({ entry }) => entry.deletingAt)
      if (
        all.some(
          ({ group, entry }) =>
            keys.has(entry.requestKey) &&
            !group.processedAt &&
            (!deleting || entry.responseId === responseId),
        )
      )
        return
      for (const { entry } of refs)
        entry.deletingAt ??= new Date().toISOString()
      eligible = true
    })
    if (!eligible) continue
    const response = await fetchImpl(`${BASE_URL}/responses/${responseId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok && response.status !== 404)
      throw new Error(`meta_delete_${response.status}`)
    await store.mutate((latest) => {
      for (const group of Object.values(latest.groups))
        for (const entry of group.entries)
          if (entry.responseId === responseId)
            entry.deletedAt ??= new Date().toISOString()
    })
  }
}
export interface MetaOutput {
  custom_id: string
  response: { status_code: number; body: Record<string, unknown> } | null
  error: { code: string } | null
}
export async function collectMetaGroup(
  journal: MetaJournal,
  processed: ReadonlySet<string>,
  apiKey: string,
  fetchImpl = fetch,
  repairFor?: string,
): Promise<{ id: string; outputs: MetaOutput[] } | null> {
  if (!apiKey) throw new Error('META_TRANSLATION_API_KEY is required')
  const groups = Object.values(journal.groups)
    .filter(
      (group) =>
        group.repairFor === repairFor &&
        !group.manualReview &&
        !group.processedAt &&
        !processed.has(group.id),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const group of groups) {
    if (
      group.entries.some(
        (entry) => entry.state === 'queued' || entry.state === 'dispatching',
      )
    )
      continue
    const outputs: MetaOutput[] = []
    let pending = false
    for (const entry of group.entries) {
      if (entry.state === 'failed' || entry.state === 'superseded') {
        outputs.push({
          custom_id: entry.customId,
          response: null,
          error: {
            code:
              entry.state === 'superseded'
                ? 'superseded_by_merged_translation'
                : 'submit_rejected',
          },
        })
        continue
      }
      if (!entry.responseId || !/^resp_[A-Za-z0-9_-]+$/.test(entry.responseId))
        throw new Error('journal_invalid_response_id')
      const response = await fetchImpl(
        `${BASE_URL}/responses/${entry.responseId}`,
        {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(30_000),
        },
      )
      if (!response.ok) throw new Error(`meta_poll_${response.status}`)
      const body = (await response.json()) as Record<string, unknown>
      const metadata = body.metadata as
        { translation_group?: unknown; request_hash?: unknown } | undefined
      if (
        body.id !== entry.responseId ||
        body.model !== (entry.model ?? LEGACY_META_MODEL) ||
        metadata?.translation_group !== (entry.ownerGroupId ?? group.id) ||
        metadata?.request_hash !== metaRequestHash(entry.customId)
      )
        throw new Error('meta_poll_mismatch')
      if (body.status === 'queued' || body.status === 'in_progress') {
        pending = true
        break
      }
      if (body.status === 'completed')
        outputs.push({
          custom_id: entry.customId,
          response: { status_code: 200, body },
          error: null,
        })
      else if (
        body.status === 'failed' ||
        body.status === 'cancelled' ||
        body.status === 'incomplete'
      )
        outputs.push({
          custom_id: entry.customId,
          response: null,
          error: { code: String(body.status) },
        })
      else throw new Error('meta_poll_invalid_status')
    }
    if (!pending) return { id: group.id, outputs }
  }
  return null
}
