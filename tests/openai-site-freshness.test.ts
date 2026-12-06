import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  isCurrentSiteSource,
  planTranslationInputs,
} from '../scripts/openai-translation-batch.ts'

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

test('通常の日本語PRをmainへ統合すると既訳を読取り、同時に審査した言語だけを守る', () => {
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
    put(about, JSON.stringify({ headline: '旧案内' }))
    for (const locale of locales) {
      put(
        `src/content/blog/${locale}/example.md`,
        article(`Existing ${locale}`, '2026-11-30'),
      )
      put(
        `src/i18n/translations/${locale}.json`,
        JSON.stringify({
          pages: { about: { headline: `Existing ${locale}` } },
        }),
      )
    }
    const base = commit('current published translations')
    git('switch', '-qc', 'editorial')
    put(blog, article('新しい日本語原本', '2026-12-01'))
    put(about, JSON.stringify({ headline: '新案内' }))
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
    }: ReturnType<typeof planTranslationInputs>[number]) => {
      assert.ok(typeof body.input === 'string')
      return JSON.parse(body.input) as {
        targetLocale: string
        entries?: unknown[]
        current?: { body: string }
      }
    }
    const requests = planTranslationInputs({
      baseSha: base,
      headSha: head,
      currentRef: 'HEAD',
    }).map(readInput)
    assert.deepEqual(
      requests
        .filter((request) => request.current)
        .map(({ targetLocale }) => targetLocale),
      locales,
    )
    assert.deepEqual(
      requests
        .filter((request) => request.entries)
        .map(({ targetLocale }) => targetLocale),
      locales,
    )
    assert.equal(
      requests.find((request) => request.current)?.current?.body.trim(),
      'Existing en',
    )
    assert.equal(git('status', '--short'), '')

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
