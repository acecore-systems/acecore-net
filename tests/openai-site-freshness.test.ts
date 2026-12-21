import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  acceptDelta,
  collectDelta,
  collectMetaDelta,
  blogDelta,
  decodeMetadata,
  isCurrentSiteSource,
  planTranslationInputs,
} from '../scripts/openai-translation-batch.ts'
import {
  submitMetaTranslations,
  collectMetaGroup,
  finalizeMetaGroup,
  type MetaJournal,
  type JournalStore,
} from '../scripts/meta-translation-background.ts'
import {
  submitOpenAiTranslations,
  type SubmissionJournal,
  type SubmissionStore,
} from '../scripts/openai-batch-submission.ts'
import { getDirectTranslationRoute } from '../scripts/translation-model-policy.ts'

test('待機中のsite原稿と別campaign更新を実Gitで検出する', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'acecore-translation-freshness-'))
  const previous = process.cwd()
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  try {
    git('init')
    git('config', 'user.name', 'Synthetic Test')
    git('config', 'user.email', 'test@example.invalid')
    const site = 'src/i18n/source/ja/pages/about.json'
    const campaignA = 'src/i18n/source/ja/campaigns/a.json'
    const campaignB = 'src/i18n/source/ja/campaigns/b.json'
    for (const file of [site, campaignA, campaignB]) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      writeFileSync(path.join(dir, file), '{}')
    }
    git('add', '.')
    git('commit', '-m', 'base')
    const head = git('rev-parse', 'HEAD')
    process.chdir(dir)
    assert.equal(isCurrentSiteSource(site, false, head, 'HEAD'), true)
    assert.equal(isCurrentSiteSource(campaignA, false, head, 'HEAD'), true)
    writeFileSync(path.join(dir, campaignB), '{"new":true}')
    git('add', '.')
    git('commit', '-m', 'campaign')
    const campaignHead = git('rev-parse', 'HEAD')
    assert.equal(isCurrentSiteSource(site, false, head, campaignHead), true)
    assert.equal(
      isCurrentSiteSource(campaignA, false, head, campaignHead),
      false,
    )
    writeFileSync(path.join(dir, site), '{"new":true}')
    git('add', '.')
    git('commit', '-m', 'site')
    const siteHead = git('rev-parse', 'HEAD')
    assert.equal(isCurrentSiteSource(site, false, head, siteHead), false)
  } finally {
    process.chdir(previous)
    if (
      !path.basename(dir).startsWith('acecore-translation-freshness-') ||
      path.dirname(dir) !== path.resolve(tmpdir())
    )
      throw new Error('unexpected_test_directory')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('通常の日本語PRをmainへ統合すると既訳を読取り、同時に審査した言語だけを守る', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'acecore-translation-intake-'))
  const previous = process.cwd()
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  const put = (file: string, content: string) => {
    const full = path.join(dir, file)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  const commit = (message: string) => {
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  const article = (body: string, updated: string) =>
    [
      '---',
      'articleId: "00000000-0000-4000-8000-000000000001"',
      'date: "2026-11-30"',
      `lastUpdated: "${updated}"`,
      'title: "Title"',
      'description: "Description"',
      '---',
      body,
      '',
    ].join('\n')
  const locales = ['en', 'zh-cn', 'es', 'pt', 'fr', 'ko', 'de', 'ru']
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'core.autocrlf', 'false')
    git('config', 'user.name', 'Synthetic Test')
    git('config', 'user.email', 'test@example.invalid')
    put(
      'src/i18n/config.ts',
      `export const locales = ['ja', ${locales.map((locale) => `'${locale}'`).join(', ')}] as const\n`,
    )
    const blog = 'src/content/blog/example.md'
    const about = 'src/i18n/source/ja/pages/about.json'
    put(blog, article('旧原本', '2026-11-30'))
    put(about, JSON.stringify({ headline: '旧案内', keep: '固定' }))
    for (const locale of locales) {
      put(
        `src/content/blog/${locale}/example.md`,
        article(`Existing ${locale}`, '2026-11-30'),
      )
      put(
        `src/i18n/translations/${locale}.json`,
        JSON.stringify({
          pages: {
            about: { headline: `Existing ${locale}`, keep: 'Unchanged' },
          },
        }),
      )
    }
    const base = commit('current published translations')
    git('switch', '-qc', 'editorial')
    put(blog, article('新しい日本語原本', '2026-12-01'))
    put(about, JSON.stringify({ headline: '新案内', keep: '固定' }))
    put(
      'src/i18n/source/ja/pages/not-registered.json',
      '{"headline":"未登録の案内"}',
    )
    put('src/i18n/source/ja/notes.json', '{"text":"自動翻訳対象外"}')
    commit('revise Japanese source')
    git('switch', '-q', 'main')
    git('merge', '--no-ff', '--no-edit', 'editorial')
    const head = git('rev-parse', 'HEAD')
    process.chdir(dir)
    const readInput = ({
      body,
      custom_id,
    }: ReturnType<typeof planTranslationInputs>[number]) => {
      assert.ok(typeof body.input === 'string')
      const parsed = JSON.parse(body.input) as {
        targetLocale: string
        entries: { id: string; source: string }[]
      }
      return { ...parsed, kind: decodeMetadata(custom_id).kind }
    }
    const lines = planTranslationInputs({
      baseSha: base,
      headSha: head,
      currentRef: 'HEAD',
    })
    const requests = lines.map(readInput)
    assert.deepEqual(
      requests
        .filter((request) => request.kind === 'blog')
        .map(({ targetLocale }) => targetLocale),
      locales,
    )
    assert.deepEqual(
      requests
        .filter((request) => request.kind === 'site')
        .map(({ targetLocale }) => targetLocale),
      locales,
    )
    assert.deepEqual(
      requests
        .filter((r) => r.kind === 'blog')
        .map((r) => r.entries.map((e) => e.source)),
      locales.map(() => ['新しい日本語原本']),
    )
    assert.deepEqual(
      requests
        .filter((r) => r.kind === 'site')
        .map((r) => r.entries.map((e) => e.id)),
      locales.map(() => ['/headline']),
    )
    assert.equal(git('status', '--short'), '')

    // Exercise the journal and collector without a real provider. One locale
    // is missing, the good result must survive a second collector invocation.
    const journal: SubmissionJournal = { version: 1, submissions: {} }
    const store: SubmissionStore = {
      async read() {
        return journal
      },
      async mutate(change) {
        change(journal)
        return journal
      },
    }
    const original = globalThis.fetch
    const key = process.env.OPENAI_TRANSLATION_API_KEY
    const inputs = lines
      .filter((x) => decodeMetadata(x.custom_id).kind === 'blog')
      .slice(0, 2)
    const sent: string[][] = []
    let metadata: Record<string, string> = {}
    const response = (id: string, text: string) =>
      new Response(
        JSON.stringify({
          custom_id: id,
          error: null,
          response: {
            status_code: 200,
            body: {
              output_text: JSON.stringify({
                translations: [{ id: '/body/0', text }],
              }),
            },
          },
        }),
      )
    try {
      process.env.OPENAI_TRANSLATION_API_KEY = 'test-key'
      globalThis.fetch = async (url, init) => {
        const endpoint = String(url).split('/v1/')[1]
        if (endpoint === 'files') {
          const file = (init?.body as FormData).get('file') as Blob
          sent.push(
            (await file.text())
              .trim()
              .split('\n')
              .map((s) => JSON.parse(s).custom_id),
          )
          return Response.json({ id: 'file-' + sent.length })
        }
        if (endpoint === 'batches') {
          if (sent.length === 1)
            metadata = JSON.parse(String(init?.body)).metadata
          return Response.json({ id: 'batch_' + sent.length })
        }
        if (endpoint === 'files/root/content')
          return response(sent[0][0], 'Original success')
        if (endpoint === 'files/errors/content')
          return new Response(
            JSON.stringify({
              custom_id: sent[0][1],
              error: { code: 'server_error' },
              response: null,
            }),
          )
        if (endpoint === 'batches/batch_2')
          return Response.json({
            id: 'batch_2',
            status: 'completed',
            output_file_id: 'repair',
          })
        if (endpoint === 'files/repair/content')
          return response(sent[1][0], 'Repaired')
        throw new Error('Unexpected mock call')
      }
      await submitOpenAiTranslations(
        inputs,
        getDirectTranslationRoute(),
        store,
        'test-key',
        fetch,
        'translation',
        { head, base },
      )
      await assert.rejects(
        collectDelta(
          {
            id: 'batch_1',
            status: 'completed',
            created_at: 1,
            output_file_id: 'root',
            metadata,
          },
          store,
        ),
        /Unknown translation outcome/,
      )
      assert.equal(sent.length, 1)
      for (let i = 0; i < 2; i++) {
        const result = await collectDelta(
          {
            id: 'batch_1',
            status: 'completed',
            created_at: 1,
            output_file_id: 'root',
            error_file_id: 'errors',
            metadata,
          },
          store,
        )
        assert.deepEqual(
          result?.map((r) =>
            JSON.parse(String(r.response!.body.output_text)).body.trim(),
          ),
          ['Original success', 'Repaired'],
        )
      }
      assert.deepEqual(
        sent.map((lines) => lines.length),
        [2, 1],
      )
      const state: MetaJournal = { version: 1, groups: {} }
      const metaStore: JournalStore = {
        async read() {
          return structuredClone(state)
        },
        async mutate(change) {
          change(state)
          return structuredClone(state)
        },
      }
      const requests = new Map<
        string,
        { metadata: Record<string, string>; model: string }
      >()
      globalThis.fetch = async (url, init) => {
        assert.equal(new URL(String(url)).origin, 'https://api.meta.ai')
        if (init?.method === 'POST') {
          const request = JSON.parse(String(init.body))
          assert.equal(request.model, 'muse-ember-1.1')
          assert.equal(request.reasoning.effort, 'max')
          assert.equal(request.background, true)
          assert.equal(request.store, true)
          const id = 'resp_' + requests.size
          requests.set(id, request)
          return Response.json({ id })
        }
        const id = String(url).split('/').at(-1)!
        const { model, metadata } = requests.get(id)!
        return Response.json({
          id,
          model,
          metadata,
          status: id === 'resp_1' ? 'failed' : 'completed',
          output_text: JSON.stringify({
            translations: [
              { id: '/body/0', text: id === 'resp_0' ? 'Kept' : 'Repaired' },
            ],
          }),
        })
      }
      const groupId = await submitMetaTranslations(
        inputs,
        metaStore,
        'test',
        fetch,
        { delta: { head, base } },
      )
      const group = state.groups[groupId]
      const root = await collectMetaGroup(state, new Set(), 'test')
      assert.equal(root?.id, groupId)
      for (let i = 0; i < 2; i++) {
        const assembled = await collectMetaDelta(
          group,
          root!.outputs as Parameters<typeof collectMetaDelta>[1],
          metaStore,
          'test',
        )
        assert.deepEqual(
          assembled?.map((line) =>
            JSON.parse(String(line.response!.body.output_text)).body.trim(),
          ),
          ['Kept', 'Repaired'],
        )
      }
      assert.equal(requests.size, 3)
      assert.equal(
        await collectMetaGroup(state, new Set([groupId]), 'test'),
        null,
      )
      await finalizeMetaGroup(groupId, metaStore)
      assert.ok(Object.values(state.groups).every((group) => group.processedAt))
    } finally {
      globalThis.fetch = original
      if (key === undefined) delete process.env.OPENAI_TRANSLATION_API_KEY
      else process.env.OPENAI_TRANSLATION_API_KEY = key
    }

    put(blog, article('次の日本語原本', '2026-12-02'))
    put(
      'src/content/blog/en/example.md',
      article('Reviewed English', '2026-12-02'),
    )
    const reviewed = commit('revise original and review English in the same PR')
    const additionalRequests = planTranslationInputs({
      baseSha: head,
      headSha: reviewed,
      currentRef: 'HEAD',
    })
    assert.deepEqual(
      additionalRequests.map(readInput).map(({ targetLocale }) => targetLocale),
      locales.slice(1),
    )
    assert.equal(git('status', '--short'), '')
  } finally {
    process.chdir(previous)
    if (
      !path.basename(dir).startsWith('acecore-translation-intake-') ||
      path.dirname(dir) !== path.resolve(tmpdir())
    )
      throw new Error('unexpected_test_directory')
    rmSync(dir, { recursive: true, force: true })
  }
})
const doc = (body: string) =>
  '---\narticleId: uuid\ntitle: Title\ndescription: Description\ndate: 2026-11-30\n---\n\n' +
  body +
  '\n'
test('段落の挿入と削除、コード、失敗した項目だけの修復', () => {
  const code = ['~~~js', 'foo()', '', 'bar()', '~~~'].join('\n')
  const plan = blogDelta(
    doc('変更\n\n残す\n\n追加 {n}\n\n' + code),
    doc('残す\n\n削除'),
    doc('Keep\n\nDelete'),
  )
  assert.deepEqual(
    plan.entries.map((e) => e.source),
    ['変更', '追加 {n}'],
  )
  const values = new Map<string, string>()
  assert.throws(() => plan.validate(plan.entries[0], 'extra\n\nparagraph'))
  assert.throws(() =>
    plan.validate(plan.entries[0], 'extra https://example.com'),
  )
  const output = (translations: { id: string; text: string }[]) => ({
    custom_id: 'test',
    error: null,
    response: {
      status_code: 200,
      body: { output_text: JSON.stringify({ translations }) },
    },
  })
  acceptDelta(plan, undefined, values)
  assert.equal(values.size, 0)
  acceptDelta(
    plan,
    output([
      { id: '/body/0', text: 'Changed' },
      { id: '/body/2', text: 'Lost' },
    ]),
    values,
  )
  const missing = plan.entries.filter((e) => !values.has(e.id))
  assert.deepEqual(
    missing.map((e) => e.id),
    ['/body/2'],
  )
  assert.throws(() => plan.finish(values))
  acceptDelta(
    plan,
    output([
      { id: '/body/0', text: 'Overwritten' },
      { id: '/body/2', text: 'Added {n}' },
    ]),
    values,
    missing,
  )
  assert.equal(
    plan.finish(values).body,
    '\nChanged\n\nKeep\n\nAdded {n}\n\n' + code + '\n',
  )
})
test('重複結果を採用せず、対応が不明な訳を差し替えない', () => {
  const plan = blogDelta(doc('差分'), doc('原文'), doc('Existing'))
  const values = new Map<string, string>()
  const item = { id: '/body/0', text: 'duplicate' }
  acceptDelta(
    plan,
    {
      custom_id: 'test',
      error: null,
      response: {
        status_code: 200,
        body: { output_text: JSON.stringify({ translations: [item, item] }) },
      },
    },
    values,
  )
  assert.equal(values.size, 0)
  assert.throws(
    () => blogDelta(doc('差分'), doc('原文'), doc('Two\n\nParagraphs')),
    /ambiguous/,
  )
  const unchanged = blogDelta(
    doc('原文'),
    doc('原文'),
    doc('Two\n\nParagraphs'),
  )
  assert.deepEqual(unchanged.entries, [])
  assert.equal(unchanged.finish(values).body, '\nTwo\n\nParagraphs\n')
})
