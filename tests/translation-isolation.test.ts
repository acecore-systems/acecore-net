import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { load, JSON_SCHEMA } from 'js-yaml'
import { format, resolveConfig } from 'prettier'
import {
  blogDelta,
  collectMetaDelta,
  decodeMetadata,
  nextMetaResult,
  planTranslationInputs,
  renderBlogTranslation,
  submitSourceGroups,
  translationSourceGroups,
} from '../scripts/openai-translation-batch.ts'
import {
  finalizeMetaGroup,
  submitMetaTranslations,
  type JournalStore,
  type MetaJournal,
} from '../scripts/meta-translation-background.ts'

const dir = 'src/content/blog/'
const fixture = (text: string, updated: string) =>
  [
    '---',
    'articleId: 00000000-0000-4000-8000-000000000001',
    'title: Title',
    'description: Description',
    'date: 2026-12-01',
    'lastUpdated: ' + updated,
    '---',
    '',
    text,
    '',
  ].join('\n')

test('同じ更新の1記事が準備できなくても独立した記事を1回ずつ受け付け、固定文は同じ組に残す', async () => {
  const paths = [
    dir + 'a.md',
    dir + 'b.md',
    'src/i18n/source/ja/common.json',
    'src/i18n/source/ja/blog.json',
    dir + 'a.md',
    dir + 'en/a.md',
  ]
  const groups = translationSourceGroups(paths)
  assert.deepEqual(
    groups.map((g) => [...g]),
    [[paths[0]], [paths[1]], paths.slice(2, 4)],
  )
  const attempted: string[] = []
  const reports: string[] = []
  await assert.rejects(
    submitSourceGroups(
      groups,
      async (group) => {
        const [first] = group
        attempted.push(first)
        if (first === paths[0]) throw new Error('sensitive provider data')
      },
      (msg) => reports.push(msg),
    ),
    /1 translation group/,
  )
  assert.deepEqual(attempted, [paths[0], paths[1], paths[2]])
  assert.equal(reports.length, 1)
  assert.doesNotMatch(reports[0], /sensitive/)
})

test('1記事の再翻訳が失敗しても次の記事は回収し、照合不能な受付と手動確認中の応答を再送しない', async () => {
  const cwd = process.cwd()
  const root = mkdtempSync(path.join(tmpdir(), 'acecore-article-isolation-'))
  const originalFetch = globalThis.fetch
  const previousTemp = process.env.RUNNER_TEMP
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  const put = (name: string, value: string) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    writeFileSync(path.join(root, name), value)
  }
  const commit = () => {
    git('add', '.')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'test')
    return git('rev-parse', 'HEAD')
  }
  const files = ['unaligned.md', 'a.md', 'b.md']
  const state: MetaJournal = { version: 1, groups: {} }
  const store: JournalStore = {
    async read() {
      return structuredClone(state)
    },
    async mutate(change) {
      const draft = structuredClone(state)
      change(draft)
      state.groups = draft.groups
      return structuredClone(state)
    },
  }
  const requests = new Map<
    string,
    { model: string; metadata: object; input: string }
  >()
  const reports: string[] = []
  const report = (value: string) => reports.push(value)
  let mismatch = true
  try {
    process.env.RUNNER_TEMP = root
    git('init', '-q', '-b', 'main')
    git('config', 'core.autocrlf', 'false')
    git('config', 'user.email', 'synthetic@example.invalid')
    git('config', 'user.name', 'Test')
    put(
      'src/i18n/config.ts',
      "export const locales = ['ja','en','fr'] as const\n",
    )
    for (const file of files) {
      put(dir + file, fixture('旧段落', '2026-12-01'))
      for (const lang of ['en', 'fr'])
        put(
          dir + lang + '/' + file,
          fixture(
            file === files[0] ? 'Extra\n\nParagraph' : 'Previous',
            '2026-12-01',
          ),
        )
    }
    const base = commit()
    for (const file of files)
      put(dir + file, fixture('変更箇所\n\n追加箇所', '2026-12-02'))
    const head = commit()
    process.chdir(root)
    globalThis.fetch = async (url, init) => {
      assert.equal(new URL(String(url)).origin, 'https://api.meta.ai')
      if (init?.method === 'POST') {
        const req = JSON.parse(String(init.body))
        const id = 'resp_' + requests.size
        requests.set(id, req)
        return Response.json({ id })
      }
      const id = String(url).split('/').at(-1)!
      const req = requests.get(id)!
      const data = JSON.parse(req.input)
      const first = data.sourcePath === dir + 'a.md'
      const translations = data.entries.map(({ id }: { id: string }) => ({
        id,
        text:
          first && id === '/body/1' && data.targetLocale === 'fr'
            ? ''
            : 'Checked ' + id,
      }))
      return Response.json({
        id: modelId(),
        status: 'completed',
        model: req.model,
        metadata: req.metadata,
        output_text: JSON.stringify({ translations }),
      })
      function modelId() {
        return first && mismatch ? 'resp_other' : id
      }
    }
    const ids: string[] = []
    const groups = translationSourceGroups(files.map((f) => dir + f))
    await assert.rejects(
      submitSourceGroups(
        groups,
        async (sourcePaths) => {
          const inputs = planTranslationInputs({
            headSha: head,
            baseSha: base,
            currentRef: 'HEAD',
            sourcePaths,
          })
          assert.equal(inputs.length, 2)
          ids.push(
            await submitMetaTranslations(inputs, store, 'fixture', fetch, {
              delta: { head, base },
            }),
          )
        },
        report,
      ),
      /1 translation group/,
    )
    assert.equal(ids.length, 2)
    const [a, b] = ids
    const receipts = state.groups[a].entries.map((e) => e.responseId)
    assert.equal(requests.size, 4)
    await assert.rejects(
      collectMetaDelta(state.groups[a], [], store, 'fixture'),
      /coverage/,
    )
    const healthy = await nextMetaResult(store, 'fixture', new Set(), report)
    assert.equal(healthy?.id, b)
    assert.equal(healthy?.outputs.length, 2)
    assert.ok(
      healthy?.outputs.every(
        (row) => decodeMetadata(row.custom_id).sourcePath === dir + 'b.md',
      ),
    )
    assert.equal(requests.size, 4)
    assert.equal(state.groups[a].manualReview, undefined)
    mismatch = false
    const result = await nextMetaResult(store, 'fixture', new Set(), report)
    assert.equal(result?.id, b)
    assert.equal(state.groups[a].manualReview, 'invalid_after_repair')
    await assert.rejects(finalizeMetaGroup(a, store), /not_finalizable/)
    assert.equal(requests.size, 5)
    const repair = JSON.parse(requests.get('resp_4')!.input)
    assert.equal(repair.targetLocale, 'fr')
    assert.deepEqual(
      repair.entries.map((e: { id: string }) => e.id),
      ['/body/1'],
    )
    await finalizeMetaGroup(b, store)
    assert.equal(
      await nextMetaResult(store, 'fixture', new Set(), report),
      null,
    )
    assert.equal(requests.size, 5)
    assert.deepEqual(
      state.groups[a].entries.map((e) => e.responseId),
      receipts,
    )
    assert.ok(!state.groups[a].processedAt)
    assert.equal(
      Object.values(state.groups).filter(
        (g) => g.repairFor === a && !g.processedAt,
      ).length,
      1,
    )
    assert.ok(reports.some((msg) => msg.includes('manual review')))
    assert.doesNotMatch(reports.join(' '), /resp_|変更箇所|fixture/)
  } finally {
    globalThis.fetch = originalFetch
    if (previousTemp === undefined) delete process.env.RUNNER_TEMP
    else process.env.RUNNER_TEMP = previousTemp
    process.chdir(cwd)
    assert.equal(path.dirname(root), path.resolve(tmpdir()))
    assert.match(
      path.basename(root),
      /^acecore-article-isolation-[a-zA-Z0-9]{6}$/,
    )
    rmSync(root, { recursive: true })
  }
})

const fields = (doc: string) =>
  load(doc.split('\n---\n')[0].slice(4), { schema: JSON_SCHEMA }) as Record<
    string,
    unknown
  >
test('原文・既訳が同じ版の全ブログで1段落の改訂、整形、次の改訂を検証する', async () => {
  const read = (file: string) =>
    readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
  const config = await resolveConfig(dir + 'example.md')
  let verified = 0
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.md'))) {
    const original = read(dir + file)
    const source = fields(original)
    const next = original.trimEnd() + '\n\n最初の検証です。\n'
    for (const locale of ['en', 'zh-cn', 'es', 'pt', 'fr', 'ko', 'de', 'ru']) {
      const dest = dir + locale + '/' + file
      if (!existsSync(dest)) continue
      const previous = read(dest),
        localized = fields(previous)
      // Japanese-only updates may precede the translation PR.
      if (
        ['articleId', 'date', 'lastUpdated'].some(
          (k) => source[k] !== localized[k],
        )
      )
        continue
      const plan = blogDelta(next, original, previous)
      assert.deepEqual(
        plan.entries.map((e) => e.source),
        ['最初の検証です。'],
        dest,
      )
      const result = plan.finish(
        new Map([[plan.entries[0].id, 'Test paragraph.']]),
      )
      const doc = renderBlogTranslation(next, result, locale, previous)
      const md = await format(
        '---\n' + doc.frontmatter + '\n---\n' + doc.body,
        { ...config, filepath: dest },
      )
      const meta = fields(md)
      for (const k of [
        'articleId',
        'date',
        'lastUpdated',
        'title',
        'description',
        'insightGrid',
      ])
        assert.deepEqual(meta[k], localized[k], dest)
      const later = blogDelta(next + '\n次の検証です。\n', next, md)
      assert.deepEqual(
        later.entries.map((e) => e.source),
        ['次の検証です。'],
        dest,
      )
      verified++
    }
  }
  assert.ok(verified)
})

test('引用符と複数行の説明文が繰り返しの編集で変化しない', async () => {
  const source = fixture('本文', '2026-12-01')
  const title = 'How to use "examples" and a backslash \\'
  const description = 'Quoted "title" and explanation'
  const localized = source
    .replace('title: Title', 'title: ' + JSON.stringify(title))
    .replace(
      'description: Description',
      'description: >-\n  Quoted "title" and\n  explanation',
    )
    .replace('本文', 'Body')
  const next = source + '\n追記です。\n'
  const plan = blogDelta(next, source, localized)
  assert.deepEqual(
    plan.entries.map((e) => e.id),
    ['/body/1'],
  )
  const output = renderBlogTranslation(
    next,
    plan.finish(new Map([['/body/1', 'Update']])),
    'en',
    localized,
  )
  const md = await format(
    '---\n' + output.frontmatter + '\n---\n' + output.body,
    { parser: 'markdown' },
  )
  const data = fields(md)
  assert.equal(data.title, title)
  assert.equal(data.description, description)
  assert.equal(data.date, '2026-12-01')
  assert.deepEqual(blogDelta(next, next, md).entries, [])
})

test('承認済みの言語別URLだけを保持し、新しいリンクや別言語への置換は拒否する', () => {
  const link = 'https://asv.acecore.net/stories/help/'
  const old = link.replace('/stories/', '/en/stories/')
  const md = (url: string) => fixture('[Help](' + url + ')', '2026-12-01')
  const response = (url: string) => ({
    title: 'Title',
    description: 'Description',
    body: '[Help](' + url + ')\n',
  })
  assert.doesNotThrow(() =>
    renderBlogTranslation(md(link), response(old), 'en', md(old)),
  )
  for (const changed of [
    old + 'changed/',
    old.replace('/en/', '/de/'),
    old.replace('asv.', 'other.'),
    link + '?q=1',
  ])
    assert.throws(
      () => renderBlogTranslation(md(link), response(changed), 'en', md(old)),
      /URL/,
    )
  assert.throws(
    () => renderBlogTranslation(md(link), response(old), 'en', null),
    /URL/,
  )
})

test('案内欄は変更した文言だけを依頼し、既存の訳文・レイアウト・アイコンを維持する', () => {
  const article = (title: string, label: string) =>
    fixture('Body', '2026-12-01').replace(
      '\n---\n\nBody',
      '\ninsightGrid:\n  title: ' +
        title +
        '\n  items:\n    - title: ' +
        label +
        '\n      description: Detail\n      icon: book\n---\n\nBody',
    )
  const source = article('案内', '新しい項目')
  const old = article('案内', '前の項目')
  const prior = article('Guide', 'Previous')
  const plan = blogDelta(source, old, prior)
  const id = '/insightGrid/items/0/title'
  assert.deepEqual(
    plan.entries.map((e) => e.id),
    [id],
  )
  const result = plan.finish(new Map([[id, 'New']]))
  const next = renderBlogTranslation(source, result, 'en', prior)
  assert.deepEqual(fields('---\n' + next.frontmatter + '\n---\n').insightGrid, {
    title: 'Guide',
    items: [{ title: 'New', description: 'Detail', icon: 'book' }],
  })
  assert.throws(
    () =>
      renderBlogTranslation(source, { ...result, gridText: {} }, 'en', prior),
    /grid/,
  )
})
