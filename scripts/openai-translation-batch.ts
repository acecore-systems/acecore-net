import {
  blogGridDelta,
  getFrontmatterString,
  renderBlogFields,
} from './blog-translation-fields.ts'
import {
  createOpenAiSubmissionStore,
  submitOpenAiTranslations,
} from './openai-batch-submission.ts'
import { getDirectTranslationRoute } from './translation-model-policy.ts'
import {
  cleanupProcessedMetaResponses,
  createGitHubJournalStore,
  collectMetaGroup,
  submitMetaTranslations,
  metaInputHash,
  metaGroupId,
  metaTranslationRoute,
  type JournalStore,
  type MetaJournalGroup,
} from './meta-translation-background.ts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getPageTranslationKey } from '../src/i18n/page-translation-keys.ts'
import {
  CORPORATE_MOTTO_SOURCE,
  createSiteTranslationTerms,
  protectSiteTranslationTerms,
  restoreSiteTranslationTerms,
} from './site-translation-terms.ts'

const API_BASE_URL = 'https://api.openai.com/v1'
const BATCH_ENDPOINT = '/v1/responses'
const BATCH_METADATA_KEY = 'translation_system'
const BATCH_METADATA_VALUE = 'acecore-net-v1'
// OpenAI deletes Batch output files 30 days after completion.
const BATCH_OUTPUT_RETENTION_SECONDS = 30 * 24 * 60 * 60
const CUSTOM_ID_PREFIX = 'acecore-net:'
const SOURCE_MARKER_PREFIX = '<!-- openai-translation-source:'
const SOURCE_MARKER_SUFFIX = ' -->'
const BATCH_MARKER_PREFIX = '<!-- openai-translation-batch:'
const BATCH_MARKER_SUFFIX = ' -->'
const ZERO_SHA = '0000000000000000000000000000000000000000'
const DEFAULT_LOCALE = 'ja'
const SITE_SOURCE_DIR = 'src/i18n/source/ja'

type JsonPrimitive = boolean | number | string | null
interface JsonRecord {
  [key: string]: JsonValue
}
type JsonValue = JsonPrimitive | JsonValue[] | JsonRecord
type BatchStatus =
  | 'validating'
  | 'failed'
  | 'in_progress'
  | 'finalizing'
  | 'completed'
  | 'expired'
  | 'cancelling'
  | 'cancelled'

type ChangeStatus = 'A' | 'C' | 'D' | 'M' | 'R' | string
type TranslationKind = 'blog' | 'blog-delete' | 'site' | 'site-delete'

interface ChangedEntry {
  status: ChangeStatus
  path: string
  previousPath: string | null
}

interface RequestMetadata {
  version: 1
  kind: TranslationKind
  locale?: string
  sourcePath: string
  previousPath?: string | null
  sourceHash: string
}

interface BatchInputLine {
  custom_id: string
  method: 'POST'
  url: typeof BATCH_ENDPOINT
  body: JsonRecord
}

interface OpenAiBatch {
  id: string
  status: BatchStatus
  output_file_id: string | null
  error_file_id?: string | null
  metadata: Record<string, string> | null
  created_at: number
  completed_at?: number | null
}

interface OpenAiBatchList {
  data: OpenAiBatch[]
}

interface BatchOutputLine {
  custom_id: string
  response: {
    status_code: number
    body: JsonRecord
  } | null
  error: {
    code?: string | null
    message?: string | null
  } | null
}

interface TranslationEntry {
  id: string
  source: string
  current: string | null
}

interface SiteFragment {
  source: JsonValue
  targetMode: 'merge-root' | 'replace-path'
  targetPath: string[]
}

interface BlogDocument {
  frontmatter: string
  body: string
}

interface CollectedResult {
  processedBatchId: string | null
  hasChanges: boolean
  bodyPath: string | null
  batchId: string | null
}

interface ParsedArgs {
  command: 'submit' | 'collect' | 'verify-pr'
  baseSha: string | null
  headSha: string | null
  currentRef: string | null
  processedBatchIds: Set<string>
  prNumber: number | null
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, '\n')
}

export function hashSource(value: string): string {
  return createHash('sha256').update(normalizeText(value)).digest('hex')
}

function hashJson(value: JsonValue): string {
  return hashSource(JSON.stringify(value))
}

function runGit(args: readonly string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

function tryRunGit(args: readonly string[]): string | null {
  try {
    return runGit(args)
  } catch {
    return null
  }
}

function readFileAtRef(ref: string, filePath: string): string | null {
  try {
    return execFileSync('git', ['show', `${ref}:${filePath}`], {
      encoding: 'utf8',
    })
  } catch {
    return null
  }
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const command = argv[0]
  if (
    command !== 'submit' &&
    command !== 'collect' &&
    command !== 'verify-pr'
  ) {
    throw new Error(
      'Usage: openai-translation-batch.ts <submit|collect|verify-pr>',
    )
  }

  const parsed: ParsedArgs = {
    command,
    baseSha: null,
    headSha: null,
    currentRef: null,
    processedBatchIds: new Set(),
    prNumber: null,
  }

  for (const argument of argv.slice(1)) {
    if (argument.startsWith('--base=')) {
      parsed.baseSha = argument.slice('--base='.length) || null
      continue
    }

    if (argument.startsWith('--head=')) {
      parsed.headSha = argument.slice('--head='.length) || null
      continue
    }

    if (argument.startsWith('--current-ref=')) {
      parsed.currentRef = argument.slice('--current-ref='.length) || null
      continue
    }

    if (argument.startsWith('--processed-batches=')) {
      const values = argument
        .slice('--processed-batches='.length)
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
      parsed.processedBatchIds = new Set(values)
      continue
    }

    if (argument.startsWith('--pr=')) {
      const value = Number(argument.slice('--pr='.length))
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error('--pr must be a positive integer')
      }
      parsed.prNumber = value
      continue
    }

    throw new Error(`Unknown argument: ${argument}`)
  }

  return parsed
}

function normalizeSha(value: string | null | undefined): string | null {
  return value && value !== ZERO_SHA ? value : null
}

function resolveHeadSha(value: string | null): string {
  return normalizeSha(value) ?? normalizeSha(process.env.GITHUB_SHA) ?? 'HEAD'
}

function getTargetLocales(): string[] {
  const config = readFileSync('src/i18n/config.ts', 'utf8')
  const match = config.match(/locales\s*=\s*\[([^\]]+)\]\s*as const/s)
  if (!match?.[1]) throw new Error('Could not load i18n locale configuration')

  return [...match[1].matchAll(/'([^']+)'/g)]
    .map((entry) => entry[1])
    .filter((locale): locale is string =>
      Boolean(locale && locale !== DEFAULT_LOCALE),
    )
}

function parseChangedEntry(line: string): ChangedEntry | null {
  const [statusText, ...rest] = line.split('\t')
  if (!statusText || rest.length === 0) return null
  const status = statusText[0]
  if (!status) return null

  if ((status === 'R' || status === 'C') && rest[0] && rest[1]) {
    return { status, previousPath: rest[0], path: rest[1] }
  }

  if (!rest[0]) return null
  return { status, previousPath: null, path: rest[0] }
}

function isTranslationSourcePath(filePath: string): boolean {
  if (isBlogPath(filePath) || isCampaignPath(filePath)) return true
  if (
    ['common.json', 'blog.json', 'legacy-tags.json'].some(
      (name) => filePath === `${SITE_SOURCE_DIR}/${name}`,
    )
  )
    return true
  const slug = getJapanesePageSlug(filePath)
  return Boolean(slug && getPageTranslationKey(slug))
}

function getJapanesePageSlug(filePath: string): string | undefined {
  return filePath.match(/^src\/i18n\/source\/ja\/pages\/([^/]+)\.json$/)?.[1]
}

function listChangedEntries(
  baseSha: string | null,
  headSha: string,
): ChangedEntry[] {
  const args = baseSha
    ? [
        'diff',
        '--name-status',
        '--find-renames',
        baseSha,
        headSha,
        '--',
        'src/content/blog',
        SITE_SOURCE_DIR,
      ]
    : [
        'diff-tree',
        '--no-commit-id',
        '--name-status',
        '--find-renames',
        '-r',
        headSha,
        '--',
        'src/content/blog',
        SITE_SOURCE_DIR,
      ]
  const output = tryRunGit(args)
  if (!output) return []
  return output
    .split(/\r?\n/)
    .map(parseChangedEntry)
    .filter((entry): entry is ChangedEntry => entry !== null)
}

function isBlogPath(filePath: string): boolean {
  return /^src\/content\/blog\/[^/]+\.md$/.test(filePath)
}

function isCampaignPath(filePath: string): boolean {
  return /^src\/i18n\/source\/ja\/campaigns\/[^/]+\.json$/.test(filePath)
}

function readJsonFile(filePath: string): JsonValue {
  return JSON.parse(readFileSync(filePath, 'utf8')) as JsonValue
}

function getByPath(
  value: JsonValue,
  segments: readonly string[],
): JsonValue | null {
  let current: JsonValue = value
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment)
      if (!Number.isInteger(index) || index < 0 || index >= current.length)
        return null
      current = current[index] as JsonValue
      continue
    }
    if (!isJsonRecord(current) || !(segment in current)) return null
    current = current[segment] as JsonValue
  }
  return current
}

function setByPath(
  root: JsonRecord,
  segments: readonly string[],
  value: JsonValue,
): void {
  if (segments.length === 0) {
    throw new Error('setByPath requires a non-empty target path')
  }

  let current: JsonRecord = root
  for (const [index, segment] of segments.entries()) {
    const isLeaf = index === segments.length - 1
    if (isLeaf) {
      current[segment] = value
      return
    }
    const next = current[segment]
    if (!isJsonRecord(next)) current[segment] = {}
    current = current[segment] as JsonRecord
  }
}

function deleteByPath(root: JsonRecord, segments: readonly string[]): void {
  if (segments.length === 0) return
  let current: JsonRecord = root
  for (const [index, segment] of segments.entries()) {
    const isLeaf = index === segments.length - 1
    if (isLeaf) {
      delete current[segment]
      return
    }
    const next = current[segment]
    if (!isJsonRecord(next)) return
    current = next
  }
}

function getCampaignFragment(ref?: string): JsonRecord {
  const campaignDirectory = `${SITE_SOURCE_DIR}/campaigns`
  const names = ref
    ? runGit(['ls-tree', '--name-only', ref + ':' + campaignDirectory]).split(
        '\n',
      )
    : existsSync(campaignDirectory)
      ? readdirSync(campaignDirectory)
      : []
  const entries = names
    .filter((name) => name.endsWith('.json'))
    .sort((left, right) => left.localeCompare(right, 'ja'))
    .map((name) =>
      ref
        ? (JSON.parse(
            readFileAtRef(ref, campaignDirectory + '/' + name)!,
          ) as JsonValue)
        : readJsonFile(path.join(campaignDirectory, name)),
    )
    .filter(isJsonRecord)
    .sort((left, right) => {
      const leftOrder = typeof left.order === 'number' ? left.order : 100
      const rightOrder = typeof right.order === 'number' ? right.order : 100
      const leftId = typeof left.id === 'string' ? left.id : ''
      const rightId = typeof right.id === 'string' ? right.id : ''
      return leftOrder - rightOrder || leftId.localeCompare(rightId, 'ja')
    })

  const announcements = entries
    .filter((entry) => entry.type === 'announcement')
    .map((entry) => ({
      enabled: entry.enabled,
      title: entry.title ?? entry.eyebrow ?? null,
      body: entry.body ?? entry.message ?? null,
      href: entry.href ?? null,
      ctaLabel: entry.ctaLabel ?? null,
      startsAt: entry.startsAt ?? null,
      endsAt: entry.endsAt ?? null,
      tone: entry.tone ?? null,
    }))
  const campaignNotices = entries
    .filter((entry) => entry.type === 'page-notice')
    .map((entry) => ({
      id: entry.id,
      page: entry.page ?? null,
      placement: entry.placement ?? null,
      enabled: entry.enabled,
      title: entry.title ?? entry.eyebrow ?? null,
      body: entry.body ?? entry.message ?? null,
      href: entry.href ?? null,
      ctaLabel: entry.ctaLabel ?? null,
      icon: entry.icon ?? null,
      tone: entry.tone ?? null,
      startsAt: entry.startsAt ?? null,
      endsAt: entry.endsAt ?? null,
    }))

  return {
    announcement: announcements[0] ?? null,
    campaignNotices,
  }
}

export function getSiteFragment(sourcePath: string): SiteFragment {
  if (sourcePath === `${SITE_SOURCE_DIR}/common.json`) {
    return {
      source: readJsonFile(sourcePath),
      targetMode: 'merge-root',
      targetPath: [],
    }
  }
  if (sourcePath === `${SITE_SOURCE_DIR}/blog.json`) {
    return {
      source: readJsonFile(sourcePath),
      targetMode: 'replace-path',
      targetPath: ['blog'],
    }
  }
  if (sourcePath === `${SITE_SOURCE_DIR}/legacy-tags.json`) {
    return {
      source: readJsonFile(sourcePath),
      targetMode: 'replace-path',
      targetPath: ['tags'],
    }
  }
  if (isCampaignPath(sourcePath)) {
    return {
      source: getCampaignFragment(),
      targetMode: 'merge-root',
      targetPath: [],
    }
  }

  const pageSlug = getJapanesePageSlug(sourcePath)
  if (pageSlug) {
    const pageKey = getPageTranslationKey(pageSlug)
    if (pageKey) {
      return {
        source: readJsonFile(sourcePath),
        targetMode: 'replace-path',
        targetPath: ['pages', pageKey],
      }
    }
  }

  throw new Error(`Unsupported Japanese translation source: ${sourcePath}`)
}

function getCurrentSiteFragment(
  translation: JsonRecord,
  fragment: SiteFragment,
): JsonValue | null {
  if (fragment.targetMode === 'replace-path') {
    return getByPath(translation, fragment.targetPath)
  }
  if (!isJsonRecord(fragment.source)) return null

  const current: JsonRecord = {}
  for (const key of Object.keys(fragment.source)) {
    if (key in translation) current[key] = translation[key] as JsonValue
  }
  return current
}

const LOCKED_JSON_KEYS = new Set([
  'articleId',
  'author',
  'date',
  'endsAt',
  'href',
  'icon',
  'id',
  'image',
  'page',
  'placement',
  'src',
  'startsAt',
  'tone',
  'type',
  'uploadedImage',
  'url',
])

function isTranslatableJsonString(value: string, key: string): boolean {
  if (LOCKED_JSON_KEYS.has(key)) return false
  if (/^(?:https?:\/\/|\/)/.test(value)) return false
  if (/^[\w.-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(value)) return false
  return true
}

function toJsonPointer(segments: readonly string[]): string {
  return `/${segments
    .map((segment) => segment.replaceAll('~', '~0').replaceAll('/', '~1'))
    .join('/')}`
}

function listTranslationEntries(
  source: JsonValue,
  current: JsonValue | null,
  segments: string[] = [],
): TranslationEntry[] {
  if (typeof source === 'string') {
    const key = segments.at(-1) ?? ''
    if (!isTranslatableJsonString(source, key)) return []
    return [
      {
        id: toJsonPointer(segments),
        source,
        current: typeof current === 'string' ? current : null,
      },
    ]
  }
  if (source === null || typeof source !== 'object') return []

  if (Array.isArray(source)) {
    return source.flatMap((entry, index) =>
      listTranslationEntries(
        entry,
        Array.isArray(current)
          ? ((current[index] as JsonValue | undefined) ?? null)
          : null,
        [...segments, String(index)],
      ),
    )
  }

  return Object.entries(source).flatMap(([key, value]) =>
    listTranslationEntries(
      value,
      isJsonRecord(current)
        ? ((current[key] as JsonValue | undefined) ?? null)
        : null,
      [...segments, key],
    ),
  )
}

function getPlaceholderTokens(value: string): string[] {
  return [...value.matchAll(/\{[A-Za-z0-9_.-]+\}/g)].map((match) => match[0])
}

function getUrlTokens(value: string): string[] {
  return [...value.matchAll(/https?:\/\/[^\s)\]}>]+/g)].map((match) => match[0])
}

function assertProtectedTokens(
  source: string,
  translated: string,
  label: string,
): void {
  for (const token of [
    ...getPlaceholderTokens(source),
    ...getUrlTokens(source),
  ]) {
    if (!translated.includes(token)) {
      throw new Error(`${label} must preserve ${token}`)
    }
  }
}

function translateJsonValue(
  source: JsonValue,
  translations: ReadonlyMap<string, string>,
  segments: string[] = [],
): JsonValue {
  if (typeof source === 'string') {
    const key = segments.at(-1) ?? ''
    if (!isTranslatableJsonString(source, key)) return source
    const id = toJsonPointer(segments)
    const translated = translations.get(id)
    if (typeof translated !== 'string') {
      throw new Error(`Missing translation for ${id}`)
    }
    assertProtectedTokens(source, translated, `Translation ${id}`)
    return translated
  }
  if (source === null || typeof source !== 'object') return source
  if (Array.isArray(source)) {
    return source.map((entry, index) =>
      translateJsonValue(entry, translations, [...segments, String(index)]),
    )
  }

  return Object.fromEntries(
    Object.entries(source).map(([key, value]) => [
      key,
      translateJsonValue(value, translations, [...segments, key]),
    ]),
  ) as JsonRecord
}

function applySiteFragment(
  translation: JsonRecord,
  fragment: SiteFragment,
  translatedSource: JsonValue,
): JsonRecord {
  if (fragment.targetMode === 'replace-path') {
    setByPath(translation, fragment.targetPath, translatedSource)
    return translation
  }
  if (!isJsonRecord(translatedSource)) {
    throw new Error('A root translation fragment must be an object')
  }

  for (const [key, value] of Object.entries(translatedSource)) {
    if (
      value === null &&
      (key === 'announcement' || key === 'campaignNotices')
    ) {
      delete translation[key]
      continue
    }
    translation[key] = value
  }
  return translation
}

export function removeSiteTarget(
  translation: JsonRecord,
  sourcePath: string,
): JsonRecord {
  if (sourcePath === `${SITE_SOURCE_DIR}/common.json`) return translation
  if (sourcePath === `${SITE_SOURCE_DIR}/blog.json`) {
    delete translation.blog
    return translation
  }
  if (sourcePath === `${SITE_SOURCE_DIR}/legacy-tags.json`) {
    delete translation.tags
    return translation
  }
  const pageMatch = sourcePath.match(
    /^src\/i18n\/source\/ja\/pages\/([^/]+)\.json$/,
  )
  if (pageMatch?.[1]) {
    // The removed designs page predates the current source registry.
    const pageKey =
      getPageTranslationKey(pageMatch[1]) ??
      (pageMatch[1] === 'designs' ? 'designs' : null)
    if (!pageKey) {
      throw new Error(`Unsupported Japanese translation source: ${sourcePath}`)
    }
    deleteByPath(translation, ['pages', pageKey])
  }
  return translation
}

function splitMarkdownDocument(source: string): BlogDocument {
  const normalized = normalizeText(source)
  if (!normalized.startsWith('---\n')) {
    throw new Error('Japanese blog source must have YAML frontmatter')
  }
  const endIndex = normalized.indexOf('\n---\n', 4)
  if (endIndex === -1)
    throw new Error('Japanese blog frontmatter is not closed')
  return {
    frontmatter: normalized.slice(4, endIndex),
    body: normalized.slice(endIndex + 5),
  }
}

function isTranslationDisabled(frontmatter: string): boolean {
  return /^translation:\s*false\s*$/m.test(frontmatter)
}

function getMarkdownExternalUrls(markdown: string): string[] {
  return getUrlTokens(markdown)
}

function validateMarkdownTranslation(
  source: BlogDocument,
  translated: BlogDocument,
  locale: string,
  existing: string | null,
): void {
  const sourceFenceCount = (source.body.match(/^```/gm) ?? []).length
  const translatedFenceCount = (translated.body.match(/^```/gm) ?? []).length
  if (sourceFenceCount !== translatedFenceCount) {
    throw new Error('Translated Markdown must preserve fenced code block count')
  }

  const prior = new Set(
    existing
      ? getMarkdownExternalUrls(splitMarkdownDocument(existing).body)
      : [],
  )
  const current = new Set(getMarkdownExternalUrls(translated.body))
  for (const url of getMarkdownExternalUrls(source.body)) {
    if (current.has(url)) continue
    // A previously reviewed locale link may be reused verbatim. New or
    // modified paths, hosts, query strings and other locales are not aliases.
    const localized = url.replace(
      /^(https:\/\/(?:asv|systems|schools)\.acecore\.net\/)/u,
      '$1' + locale + '/',
    )
    if (localized === url || !prior.has(localized) || !current.has(localized))
      throw new Error('Translated Markdown must preserve every source URL')
  }
}

function getBlogTargetPath(locale: string, sourcePath: string): string {
  const basename = path.posix.basename(sourcePath)
  return path.posix.join('src/content/blog', locale, basename)
}

function getBlogHash(sourcePath: string): string | null {
  if (!existsSync(sourcePath)) return null
  return hashSource(readFileSync(sourcePath, 'utf8'))
}

function getSiteHash(sourcePath: string): string | null {
  try {
    return hashJson(getSiteFragment(sourcePath).source)
  } catch {
    return null
  }
}

function getCurrentSourceHash(metadata: RequestMetadata): string | null {
  if (metadata.kind === 'blog') return getBlogHash(metadata.sourcePath)
  if (metadata.kind === 'blog-delete') {
    return existsSync(metadata.sourcePath)
      ? null
      : hashSource(`deleted:${metadata.sourcePath}`)
  }
  if (metadata.kind === 'site') return getSiteHash(metadata.sourcePath)
  return existsSync(metadata.sourcePath)
    ? null
    : hashSource(`deleted:${metadata.sourcePath}`)
}

function encodeMetadata(metadata: RequestMetadata): string {
  return `${CUSTOM_ID_PREFIX}${Buffer.from(JSON.stringify(metadata)).toString('base64url')}`
}

export function decodeMetadata(customId: string): RequestMetadata {
  if (!customId.startsWith(CUSTOM_ID_PREFIX)) {
    throw new Error(`Unexpected batch custom_id: ${customId}`)
  }
  const decoded = JSON.parse(
    Buffer.from(customId.slice(CUSTOM_ID_PREFIX.length), 'base64url').toString(
      'utf8',
    ),
  ) as Partial<RequestMetadata>
  if (
    decoded.version !== 1 ||
    (decoded.kind !== 'blog' &&
      decoded.kind !== 'blog-delete' &&
      decoded.kind !== 'site' &&
      decoded.kind !== 'site-delete') ||
    typeof decoded.sourcePath !== 'string' ||
    typeof decoded.sourceHash !== 'string'
  ) {
    throw new Error(`Malformed translation batch custom_id: ${customId}`)
  }
  if (decoded.locale !== undefined && typeof decoded.locale !== 'string') {
    throw new Error(`Malformed locale in batch custom_id: ${customId}`)
  }
  return decoded as RequestMetadata
}

function sourceMarker(metadata: RequestMetadata): string {
  const source = {
    kind: metadata.kind,
    sourcePath: metadata.sourcePath,
    sourceHash: metadata.sourceHash,
  }
  return `${SOURCE_MARKER_PREFIX}${Buffer.from(JSON.stringify(source)).toString('base64url')}${SOURCE_MARKER_SUFFIX}`
}

function parseSourceMarkers(
  body: string | null | undefined,
): RequestMetadata[] {
  if (!body) return []
  const matches = [
    ...body.matchAll(/<!-- openai-translation-source:([^\s]+) -->/g),
  ]
  return matches.map((match) => {
    const decoded = JSON.parse(
      Buffer.from(match[1] as string, 'base64url').toString('utf8'),
    ) as Partial<RequestMetadata>
    if (
      (decoded.kind !== 'blog' &&
        decoded.kind !== 'blog-delete' &&
        decoded.kind !== 'site' &&
        decoded.kind !== 'site-delete') ||
      typeof decoded.sourcePath !== 'string' ||
      typeof decoded.sourceHash !== 'string'
    ) {
      throw new Error('A translation PR has an invalid source marker')
    }
    return {
      version: 1,
      kind: decoded.kind,
      sourcePath: decoded.sourcePath,
      sourceHash: decoded.sourceHash,
    }
  })
}

function createResponseFormat(name: string, schema: JsonRecord): JsonRecord {
  return {
    type: 'json_schema',
    name,
    strict: true,
    schema,
  }
}

const SITE_RESPONSE_SCHEMA: JsonRecord = {
  type: 'object',
  properties: {
    translations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['id', 'text'],
        additionalProperties: false,
      },
    },
  },
  required: ['translations'],
  additionalProperties: false,
}

const DELETE_RESPONSE_SCHEMA: JsonRecord = {
  type: 'object',
  properties: { delete: { type: 'boolean' } },
  required: ['delete'],
  additionalProperties: false,
}

interface DeltaPlan {
  entries: TranslationEntry[]
  baseline: string
  validate: (entry: TranslationEntry, text: string) => void
  finish: (values: Map<string, string>) => JsonRecord
  terms: ReturnType<typeof getSiteTranslationTerms>
}

// Keep fenced examples intact, including their blank lines. Separators stay local.
function blocks(body: string) {
  const values: string[] = []
  let fence = '',
    block: string[] = []
  const flush = () => {
    if (block.length) values.push(block.join('\n'))
    block = []
  }
  for (const line of body.split('\n')) {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]
    if (!fence && !line.trim()) {
      flush()
      continue
    }
    if (mark && !fence) {
      flush()
      fence = mark
    } else if (fence && mark?.startsWith(fence) && line.trim() === mark) {
      block.push(line)
      flush()
      fence = ''
      continue
    }
    block.push(line)
  }
  if (fence) throw new Error('Unclosed code block')
  flush()
  return values
}
function shape(s: string) {
  return [...s.matchAll(/^ {0,3}(#{1,6} |[-*+] |\d+\. |> |\||`{3,}|~{3,})/gm)]
    .map((m) => m[1])
    .join(';')
}
function checkEntry(entry: TranslationEntry, text: string) {
  const tokens = (s: string) =>
    JSON.stringify(
      [
        ...getPlaceholderTokens(s),
        ...getUrlTokens(s),
        ...(s.match(/`[^`\n]+`|\]\([^)]+\)|<\/?[a-z][^>]*>/gi) ?? []),
      ].sort(),
    )
  if (tokens(entry.source) !== tokens(text))
    throw new Error('Protected values differ')
  if (entry.source.trim() && !text.trim()) throw new Error('Empty translation')
  assertProtectedTokens(entry.source, text, entry.id)
  if (
    [
      '/description',
      '/meta/defaultDescription',
      '/indexDescription',
      '/pageDescription',
      '/tagListDescription',
      '/archiveListDescription',
    ].includes(entry.id) &&
    ([...text].length < 50 || [...text].length > 160)
  )
    throw new Error('Invalid description length')
}

export function blogDelta(
  source: string,
  previous: string | null,
  current: string | null,
): DeltaPlan {
  const next = splitMarkdownDocument(source)
  const old = previous ? splitMarkdownDocument(previous) : null
  const localized = current ? splitMarkdownDocument(current) : null
  const field = (d: BlogDocument | null, key: string) =>
    d ? getFrontmatterString(d.frontmatter, key) : null
  const synced =
    !!old &&
    !!localized &&
    !!field(old, 'articleId') &&
    field(next, 'articleId') === field(old, 'articleId') &&
    ['articleId', 'date', 'lastUpdated'].every(
      (key) => field(old, key) === field(localized, key),
    )
  const entries: TranslationEntry[] = []
  const saved = new Map<string, string>()
  for (const key of ['title', 'description']) {
    const value = field(next, key)
    if (!value) throw new Error('Missing blog metadata')
    const translated = field(localized, key)
    if (synced && translated && value === field(old, key))
      saved.set('/' + key, translated)
    else entries.push({ id: '/' + key, source: value, current: null })
  }
  const grid = blogGridDelta(
    next.frontmatter,
    synced ? old.frontmatter : undefined,
    synced ? localized.frontmatter : undefined,
  )
  entries.push(...grid.entries)
  const before = synced ? blocks(old.body) : []
  const target = synced ? blocks(localized.body) : []
  const parts = blocks(next.body)
  const unchanged = synced && next.body === old.body
  const aligned =
    before.length === target.length &&
    before.every((v, i) => shape(v) === shape(target[i]))
  if (localized && !unchanged && (!synced || !aligned))
    throw new Error(
      'Translation baseline is ambiguous. Review article identity, revision and block alignment.',
    )
  const index = new Map<string, number[]>()
  if (aligned)
    before.forEach((part, i) => {
      const queue = index.get(part) ?? []
      queue.push(i)
      index.set(part, queue)
    })
  const ids = unchanged
    ? []
    : parts.map((value, i) => {
        const id = '/body/' + i
        const j = index.get(value)?.shift()
        if (/^ {0,3}(`{3,}|~{3,})/.test(value)) saved.set(id, value)
        else if (j !== undefined) saved.set(id, target[j])
        else entries.push({ id, source: value, current: null })
        return id
      })
  return {
    entries,
    baseline: hashSource(current ?? ''),
    terms: [],
    validate(entry, text) {
      checkEntry(entry, text)
      if (entry.id.startsWith('/body/')) {
        if (
          blocks(text).length !== 1 ||
          shape(entry.source) !== shape(text) ||
          text.startsWith('---\n')
        )
          throw new Error('Invalid markdown structure')
      } else if (/[\r\n]/.test(text)) throw new Error('Invalid metadata')
    },
    finish(values) {
      const read = (id: string) => {
        const value = saved.get(id) ?? values.get(id)
        if (value === undefined) throw new Error('Missing translation ' + id)
        return value
      }
      return {
        ...grid.fill(read),
        title: read('/title'),
        description: read('/description'),
        body: unchanged
          ? localized.body
          : '\n' + ids.map(read).join('\n\n') + '\n',
      }
    },
  }
}

// Another Japanese save may land before the first translation is collected.
// Only reuse a historical source matching the published article and revision.
function publishedSource(
  previous: string | null,
  current: string | null,
  ref: string,
  file: string,
) {
  if (!previous || !current) return previous
  const key = (doc: string) => {
    const { frontmatter } = splitMarkdownDocument(doc)
    return JSON.stringify(
      ['articleId', 'date', 'lastUpdated'].map((k) =>
        getFrontmatterString(frontmatter, k),
      ),
    )
  }
  const wanted = key(current)
  if (key(previous) === wanted) return previous
  const revisions = runGit(['log', '-n', '30', '--format=%H', ref, '--', file])
  for (const sha of revisions.split('\n').filter(Boolean)) {
    const value = readFileAtRef(sha, file)
    if (value && key(value) === wanted) return value
  }
  throw new Error('No reviewed source revision for ' + file)
}

function siteDelta(
  fragment: SiteFragment,
  previous: JsonValue,
  translation: JsonRecord,
): DeltaPlan {
  const target = getCurrentSiteFragment(translation, fragment)
  const all = listTranslationEntries(fragment.source, target)
  const before = new Map(
    listTranslationEntries(previous, null).map((e) => [e.id, e.source]),
  )
  const saved = new Map<string, string>()
  const entries = all.filter((e) => {
    if (e.current && before.get(e.id) === e.source) {
      try {
        assertProtectedTokens(e.source, e.current, e.id)
        saved.set(e.id, e.current)
        return false
      } catch {
        /* repair broken tokens */
      }
    }
    return true
  })
  const terms = getSiteTranslationTerms(all, translation)
  return {
    entries,
    terms,
    baseline: hashJson(target),
    validate(entry, text) {
      const restored = restoreSiteTranslationTerms(
        new Map([[entry.id, text]]),
        [entry],
        terms,
      )
      checkEntry(entry, restored.get(entry.id)!)
    },
    finish(values) {
      return {
        translations: all.map(({ id }) => ({
          id,
          text: saved.get(id) ?? values.get(id)!,
        })),
      }
    },
  }
}

function deltaRequest(
  metadata: RequestMetadata,
  plan: DeltaPlan,
  entries = plan.entries,
): BatchInputLine {
  const terms = plan.terms.filter((t) =>
    entries.some((e) => e.source.includes(t.source)),
  )
  return {
    custom_id: encodeMetadata(metadata),
    method: 'POST',
    url: BATCH_ENDPOINT,
    body: {
      ...metaTranslationRoute(),
      max_output_tokens: 32768,
      instructions:
        'Translate only the supplied Japanese entries to targetLocale. Return JSON translations with the same ids, one per entry, in order. Keep Markdown headings, lists, tables, URLs, link targets, inline code, placeholders, product names, protectedTerms tokens and numbers unchanged. Never include YAML or wrap output in code fences. Keep /description, /meta/defaultDescription, /indexDescription, /pageDescription, /tagListDescription and /archiveListDescription between 50 and 160 Unicode characters. For empty entries return an empty array.',
      input: JSON.stringify({
        targetLocale: metadata.locale,
        sourcePath: metadata.sourcePath,
        baseline: plan.baseline,
        entries: protectSiteTranslationTerms(entries, terms),
        ...(terms.length ? { protectedTerms: terms } : {}),
      }),
      text: {
        format: createResponseFormat('delta_translation', SITE_RESPONSE_SCHEMA),
      },
    },
  }
}
function getSiteTranslationTerms(
  entries: readonly TranslationEntry[],
  currentTranslation: JsonRecord,
) {
  if (!entries.some((entry) => entry.source.includes(CORPORATE_MOTTO_SOURCE))) {
    return []
  }
  return createSiteTranslationTerms(
    getByPath(readJsonFile(`${SITE_SOURCE_DIR}/pages/home.json`), [
      'heroTitle',
    ]),
    getByPath(currentTranslation, ['pages', 'home', 'heroTitle']),
  )
}

export function createSiteBatchRequest(
  metadata: RequestMetadata,
  fragment: SiteFragment,
  currentTranslation: JsonRecord,
): BatchInputLine {
  const currentFragment = getCurrentSiteFragment(currentTranslation, fragment)
  const entries = listTranslationEntries(fragment.source, currentFragment)
  if (entries.length === 0) {
    throw new Error(
      `${metadata.sourcePath} does not contain translatable strings`,
    )
  }
  const protectedTerms = getSiteTranslationTerms(entries, currentTranslation)

  return {
    custom_id: encodeMetadata(metadata),
    method: 'POST',
    url: BATCH_ENDPOINT,
    body: {
      model: getDirectTranslationRoute().model,
      reasoning: { effort: 'medium' },
      max_output_tokens: 32768,
      instructions:
        'Translate each Japanese string into the requested locale. Return JSON only. Keep each id unchanged. For SEO metadata ids /description, /meta/defaultDescription, /indexDescription, /pageDescription, /tagListDescription, and /archiveListDescription, keep the translation between 50 and 160 Unicode characters. Preserve placeholders such as {count}, URLs embedded in a string, product names, route paths, and code-like tokens exactly. Preserve each protectedTerms token in every source entry containing it; the token will be replaced by its text after translation, so count that text toward SEO length limits. Use the current translation as terminology context, but return one translation for every supplied id.',
      input: JSON.stringify({
        targetLocale: metadata.locale,
        sourcePath: metadata.sourcePath,
        entries: protectSiteTranslationTerms(entries, protectedTerms),
        ...(protectedTerms.length ? { protectedTerms } : {}),
      }),
      text: {
        format: createResponseFormat('site_translation', SITE_RESPONSE_SCHEMA),
      },
    },
  }
}

// A fixed synthetic request using the normal site-translation prompt and schema.
export function createMetaTranslationProbeInput(
  sourceHash = '0'.repeat(64),
): BatchInputLine {
  if (!/^[a-f0-9]{64}$/.test(sourceHash))
    throw new Error('invalid_probe_source_hash')
  const metadata: RequestMetadata = {
    version: 1,
    kind: 'site',
    locale: 'en',
    sourcePath: 'synthetic-probe',
    sourceHash,
  }
  const input = createSiteBatchRequest(
    metadata,
    {
      source: { greeting: 'こんにちは' },
      targetMode: 'merge-root',
      targetPath: [],
    },
    {},
  )
  input.body.max_output_tokens = 1024
  return input
}
export function validateMetaTranslationProbeOutput(body: JsonRecord): void {
  const values = parseSiteTranslations(parseJsonResponse(body), [
    { id: '/greeting', source: 'こんにちは', current: null },
  ])
  if (!values.get('/greeting')?.trim())
    throw new Error('meta_probe_empty_translation')
}

function createDeleteBatchRequest(metadata: RequestMetadata): BatchInputLine {
  return {
    custom_id: encodeMetadata(metadata),
    method: 'POST',
    url: BATCH_ENDPOINT,
    body: {
      model: getDirectTranslationRoute().model,
      reasoning: { effort: 'medium' },
      instructions: 'Return the requested JSON object without additional text.',
      input: 'Confirm this translation source deletion.',
      text: {
        format: createResponseFormat(
          'translation_delete',
          DELETE_RESPONSE_SCHEMA,
        ),
      },
    },
  }
}

function requireApiKey(): string {
  const key = process.env.OPENAI_TRANSLATION_API_KEY
  if (!key) throw new Error('OPENAI_TRANSLATION_API_KEY is required')
  return key
}

async function openAiFetch(
  pathName: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await fetch(`${API_BASE_URL}${pathName}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${requireApiKey()}`,
      ...(init.headers ?? {}),
    },
  })
  if (!response.ok) {
    throw new Error(
      `OpenAI API ${init.method ?? 'GET'} ${pathName} failed: ${response.status} ${await response.text()}`,
    )
  }
  return response
}

async function openAiJson<T>(
  pathName: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await openAiFetch(pathName, init)
  return (await response.json()) as T
}

function sourceAtCurrentRefMatches(
  sourcePath: string,
  expectedSource: string | null,
  currentRef: string | null,
): boolean {
  if (!currentRef) return true
  const current = readFileAtRef(currentRef, sourcePath)
  if (expectedSource === null) return current === null
  return current !== null && hashSource(current) === hashSource(expectedSource)
}

// Campaign requests aggregate multiple source files, so every file in that
// directory must still match the checked-out revision after the wait.
export function isCurrentSiteSource(
  sourcePath: string,
  deleted: boolean,
  headSha: string,
  currentRef: string | null,
): boolean {
  if (!currentRef) return true
  const source = deleted ? null : readFileAtRef(headSha, sourcePath)
  if (!deleted && source === null) return false
  if (!sourceAtCurrentRefMatches(sourcePath, source, currentRef)) return false
  if (isCampaignPath(sourcePath)) {
    const changes = tryRunGit([
      'diff',
      '--name-only',
      headSha,
      currentRef,
      '--',
      `${SITE_SOURCE_DIR}/campaigns`,
    ])
    if (changes === null) throw new Error('current_campaign_comparison_failed')
    if (changes) return false
  }
  return true
}

export function planTranslationInputs({
  baseSha,
  headSha,
  currentRef,
  sourcePaths,
  customIdHashes,
  plans,
}: Pick<ParsedArgs, 'baseSha' | 'currentRef'> & {
  headSha: string
  sourcePaths?: ReadonlySet<string>
  customIdHashes?: ReadonlySet<string>
  plans?: Map<string, DeltaPlan>
}): BatchInputLine[] {
  const inputs: BatchInputLine[] = []
  const locales = getTargetLocales()
  const changes = listChangedEntries(baseSha, headSha)
  const parent = baseSha ?? tryRunGit(['rev-parse', '--verify', headSha + '^'])
  const writtenPaths = new Set(
    changes.filter((entry) => entry.status !== 'D').map((entry) => entry.path),
  )
  for (const entry of changes) {
    if (sourcePaths && !sourcePaths.has(entry.path)) continue
    if (!isTranslationSourcePath(entry.path)) continue
    if (isBlogPath(entry.path)) {
      if (entry.status === 'D') {
        if (!sourceAtCurrentRefMatches(entry.path, null, currentRef)) continue
        inputs.push(
          createDeleteBatchRequest({
            version: 1,
            kind: 'blog-delete',
            sourcePath: entry.path,
            sourceHash: hashSource(`deleted:${entry.path}`),
          }),
        )
        continue
      }

      const source = readFileAtRef(headSha, entry.path)
      if (
        !source ||
        !sourceAtCurrentRefMatches(entry.path, source, currentRef)
      ) {
        continue
      }
      const sourceDocument = splitMarkdownDocument(source)
      if (isTranslationDisabled(sourceDocument.frontmatter)) continue

      // Leave reviewed translations included in the Japanese PR with the author.
      // A source-only change sends all locales through the same Batch path.
      const reviewedWithSource = (locale: string) => {
        const path = getBlogTargetPath(locale, entry.path)
        if (!writtenPaths.has(path)) return false
        const target = readFileAtRef(headSha, path)
        if (!target || !sourceAtCurrentRefMatches(path, target, currentRef)) {
          return false
        }
        const localized = splitMarkdownDocument(target)
        return (
          localized.body.trim().length > 0 &&
          ['articleId', 'date', 'lastUpdated'].every(
            (key) =>
              getFrontmatterString(localized.frontmatter, key) ===
              getFrontmatterString(sourceDocument.frontmatter, key),
          )
        )
      }

      const previous = parent
        ? readFileAtRef(parent, entry.previousPath ?? entry.path)
        : null
      for (const locale of locales) {
        if (reviewedWithSource(locale)) continue
        const targetPath = getBlogTargetPath(locale, entry.path)
        const priorPath =
          entry.status === 'R' && entry.previousPath
            ? getBlogTargetPath(locale, entry.previousPath)
            : targetPath
        const current = readFileAtRef(headSha, priorPath)
        if (
          currentRef &&
          currentRef !== headSha &&
          !sourceAtCurrentRefMatches(priorPath, current, currentRef)
        )
          continue
        const metadata: RequestMetadata = {
          version: 1,
          kind: 'blog',
          locale,
          sourcePath: entry.path,
          previousPath: entry.status === 'R' ? entry.previousPath : null,
          sourceHash: hashSource(source),
        }
        if (
          customIdHashes &&
          !customIdHashes.has(hashSource(encodeMetadata(metadata)))
        )
          continue
        const plan = blogDelta(
          source,
          publishedSource(
            previous,
            current,
            parent ?? headSha,
            entry.previousPath ?? entry.path,
          ),
          current,
        )
        const input = deltaRequest(metadata, plan)
        plans?.set(input.custom_id, plan)
        inputs.push(input)
      }
      continue
    }

    if (entry.status === 'D' && !isCampaignPath(entry.path)) {
      if (!sourceAtCurrentRefMatches(entry.path, null, currentRef)) continue
      inputs.push(
        createDeleteBatchRequest({
          version: 1,
          kind: 'site-delete',
          sourcePath: entry.path,
          sourceHash: hashSource(`deleted:${entry.path}`),
        }),
      )
      continue
    }

    if (
      !isCurrentSiteSource(
        entry.path,
        entry.status === 'D',
        headSha,
        currentRef,
      )
    )
      continue
    const fragment = getSiteFragment(entry.path)
    const raw = parent ? readFileAtRef(parent, entry.path) : null
    const previous =
      parent && isCampaignPath(entry.path)
        ? tryRunGit([
            'rev-parse',
            '--verify',
            parent + ':' + SITE_SOURCE_DIR + '/campaigns',
          ])
          ? getCampaignFragment(parent)
          : null
        : raw
          ? (JSON.parse(raw) as JsonValue)
          : null
    const sourceHash = hashJson(fragment.source)
    for (const locale of locales) {
      const translationPath = `src/i18n/translations/${locale}.json`
      const currentTranslation = readJsonFile(translationPath)
      if (!isJsonRecord(currentTranslation)) {
        throw new Error(`${translationPath} must contain a JSON object`)
      }
      const plan = siteDelta(fragment, previous, currentTranslation)
      const input = deltaRequest(
        {
          version: 1,
          kind: 'site',
          locale,
          sourcePath: entry.path,
          sourceHash,
        },
        plan,
      )
      plans?.set(input.custom_id, plan)
      inputs.push(input)
    }
  }

  return inputs
}

// Fixed fragments share a file for each locale. Keep them together while
// isolating each independent article, including any rename and its prior path.
export function translationSourceGroups(files: string[]): Set<string>[] {
  const fixed = new Set<string>()
  const groups: Set<string>[] = []
  for (const path of new Set(files)) {
    if (!isTranslationSourcePath(path)) continue
    if (isBlogPath(path)) groups.push(new Set([path]))
    else fixed.add(path)
  }
  if (fixed.size) groups.push(fixed)
  return groups
}

export async function submitSourceGroups(
  groups: Set<string>[],
  submit: (paths: Set<string>) => Promise<void>,
  report: (msg: string) => void = console.error,
) {
  let failed = 0
  for (const paths of groups) {
    try {
      await submit(paths)
    } catch {
      failed++
      report(
        '::error::Translation submission held for source ' +
          hashSource([...paths].join('\n')).slice(0, 12) +
          '. Check the baseline and receipts before resuming.',
      )
    }
  }
  if (failed) throw new Error(failed + ' translation group(s) need review.')
}

async function submitBatch(args: ParsedArgs): Promise<void> {
  const headSha = resolveHeadSha(args.headSha)
  const baseSha =
    normalizeSha(args.baseSha) ?? normalizeSha(process.env.GITHUB_EVENT_BEFORE)
  const groups = translationSourceGroups(
    listChangedEntries(baseSha, headSha).map((e) => e.path),
  )
  if (!groups.length) return

  const repo = process.env.GITHUB_REPOSITORY ?? ''
  const token = process.env.GITHUB_TOKEN ?? ''
  const metaKey = process.env.META_TRANSLATION_API_KEY
  if (!metaKey) throw new Error('META_TRANSLATION_API_KEY is required')
  const metaStore = createGitHubJournalStore(repo, token, headSha)
  const store = createOpenAiSubmissionStore(repo, token, headSha)
  const receipts = Object.values((await store.read()).submissions)
  if (receipts.some((r) => !r.customIdHashes))
    throw new Error('legacy_openai_journal_requires_reconciliation')
  const reserved = new Set(receipts.flatMap((r) => r.customIdHashes!))
  const meta = await metaStore.read()
  const existing = new Map(
    Object.values(meta.groups).flatMap((g) =>
      g.entries.map((e) => [e.customId, { entry: e, group: g }] as const),
    ),
  )
  const ids: string[] = []
  await submitSourceGroups(groups, async (sourcePaths) => {
    const plans = new Map<string, DeltaPlan>()
    const inputs = planTranslationInputs({
      plans,
      baseSha,
      headSha,
      currentRef: args.currentRef,
      sourcePaths,
    })
    const available = inputs.filter((i) => {
      if (reserved.has(hashSource(i.custom_id))) return false
      const match = existing.get(i.custom_id)
      if (!match) return true
      const { entry, group } = match
      if (entry.state === 'dispatching')
        throw new Error('meta_unknown_submission')
      return (
        group.delta &&
        !group.processedAt &&
        group.entries.some((e) => e.state === 'queued') &&
        entry.requestKey === metaInputHash(i)
      )
    })
    if (!available.length) return
    const revision = {
      head: runGit(['rev-parse', '--verify', headSha]),
      base: baseSha ? runGit(['rev-parse', '--verify', baseSha]) : 'none',
    }
    const local = available.filter(
      (input) => !plans.get(input.custom_id)?.entries.length,
    )
    if (local.length)
      await submitOpenAiTranslations(
        local,
        getDirectTranslationRoute(),
        store,
        '',
        fetch,
        'local',
        revision,
      )
    if (local.length === available.length) return
    const batchId = await submitMetaTranslations(
      available.filter((i) => !local.includes(i)),
      metaStore,
      metaKey,
      fetch,
      { delta: revision },
    )
    console.log('Submitted Meta translation group ' + batchId)
    ids.push(batchId)
  })
  if (ids.length) writeOutput('batch_id', ids.join(','))
}

function getResponseText(body: JsonRecord): string {
  if (typeof body.output_text === 'string') return body.output_text
  const output = body.output
  if (!Array.isArray(output)) throw new Error('Responses output is missing')
  const parts: string[] = []
  for (const item of output) {
    if (!isJsonRecord(item) || !Array.isArray(item.content)) continue
    for (const content of item.content) {
      if (isJsonRecord(content) && typeof content.text === 'string') {
        parts.push(content.text)
      }
    }
  }
  if (parts.length === 0) throw new Error('Responses output text is missing')
  return parts.join('')
}

function parseJsonResponse(body: JsonRecord): JsonRecord {
  const parsed = JSON.parse(getResponseText(body)) as unknown
  if (!isJsonRecord(parsed))
    throw new Error('Translation response must be a JSON object')
  return parsed
}

function parseSiteTranslations(
  response: JsonRecord,
  expectedEntries: readonly TranslationEntry[],
): Map<string, string> {
  const values = response.translations
  if (!Array.isArray(values))
    throw new Error('Site response.translations must be an array')
  const translations = new Map<string, string>()
  for (const value of values) {
    if (
      !isJsonRecord(value) ||
      typeof value.id !== 'string' ||
      typeof value.text !== 'string'
    ) {
      throw new Error('Site translation item must have id and text')
    }
    if (translations.has(value.id))
      throw new Error(`Duplicate site translation id: ${value.id}`)
    translations.set(value.id, value.text)
  }
  const expectedIds = new Set(expectedEntries.map((entry) => entry.id))
  if (translations.size !== expectedIds.size) {
    throw new Error('Site translation response has an unexpected entry count')
  }
  for (const id of expectedIds) {
    if (!translations.has(id))
      throw new Error(`Missing site translation: ${id}`)
  }
  return translations
}

function parseBlogResponse(response: JsonRecord): {
  title: string
  description: string
  body: string
} {
  if (
    typeof response.title !== 'string' ||
    typeof response.description !== 'string' ||
    typeof response.body !== 'string'
  ) {
    throw new Error('Blog translation response is incomplete')
  }
  if (response.body.startsWith('---\n')) {
    throw new Error('Blog translation must not include YAML frontmatter')
  }
  return {
    title: response.title,
    description: response.description,
    body: normalizeText(response.body),
  }
}

function writeTranslationFile(filePath: string, content: string): boolean {
  const previous = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null
  if (previous === content) return false
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  return true
}

function prepareBlogTranslation(
  metadata: RequestMetadata,
  response: JsonRecord,
) {
  if (!metadata.locale || !getTargetLocales().includes(metadata.locale))
    throw new Error('Invalid blog translation locale')
  const targetPath = getBlogTargetPath(metadata.locale, metadata.sourcePath)
  const prior = getBlogTargetPath(
    metadata.locale,
    metadata.previousPath ?? metadata.sourcePath,
  )
  const existing = existsSync(prior) ? readFileSync(prior, 'utf8') : null
  const source = readFileSync(metadata.sourcePath, 'utf8')
  if (hashSource(source) !== metadata.sourceHash) {
    throw new Error(`Stale source: ${metadata.sourcePath}`)
  }
  return {
    targetPath,
    translatedDocument: renderBlogTranslation(
      source,
      response,
      metadata.locale,
      existing,
    ),
  }
}

export function renderBlogTranslation(
  source: string,
  response: JsonRecord,
  locale: string,
  existing: string | null,
) {
  const sourceDocument = splitMarkdownDocument(source)
  const translated = parseBlogResponse(response)
  const frontmatter = renderBlogFields(
    sourceDocument.frontmatter,
    translated.title,
    translated.description,
    response.gridText,
  )
  const body = translated.body.endsWith('\n')
    ? translated.body
    : translated.body + '\n'
  const translatedDocument = { frontmatter, body }
  assertProtectedTokens(
    getFrontmatterString(sourceDocument.frontmatter, 'title') ?? '',
    translated.title,
    'Blog title',
  )
  assertProtectedTokens(
    getFrontmatterString(sourceDocument.frontmatter, 'description') ?? '',
    translated.description,
    'Blog description',
  )
  validateMarkdownTranslation(
    sourceDocument,
    translatedDocument,
    locale,
    existing,
  )
  return translatedDocument
}

function applyBlogTranslation(
  metadata: RequestMetadata,
  response: JsonRecord,
): boolean {
  if (!metadata.locale) throw new Error('Missing translation locale')
  const { targetPath, translatedDocument } = prepareBlogTranslation(
    metadata,
    response,
  )
  let changed = writeTranslationFile(
    targetPath,
    `---\n${translatedDocument.frontmatter}\n---\n${translatedDocument.body}`,
  )
  if (metadata.previousPath && metadata.previousPath !== metadata.sourcePath) {
    const previousTargetPath = getBlogTargetPath(
      metadata.locale,
      metadata.previousPath,
    )
    if (existsSync(previousTargetPath)) {
      rmSync(previousTargetPath)
      changed = true
    }
  }
  return changed
}

function applyBlogDeletion(metadata: RequestMetadata): boolean {
  if (existsSync(metadata.sourcePath)) {
    throw new Error(`Stale deletion: ${metadata.sourcePath}`)
  }
  let changed = false
  for (const locale of getTargetLocales()) {
    const targetPath = getBlogTargetPath(locale, metadata.sourcePath)
    if (existsSync(targetPath)) {
      rmSync(targetPath)
      changed = true
    }
  }
  return changed
}

export function translateSiteFragment(
  fragment: SiteFragment,
  translation: JsonRecord,
  response: JsonRecord,
): JsonRecord {
  const expectedEntries = listTranslationEntries(
    fragment.source,
    getCurrentSiteFragment(translation, fragment),
  )
  const translatedSource = translateJsonValue(
    fragment.source,
    restoreSiteTranslationTerms(
      parseSiteTranslations(response, expectedEntries),
      expectedEntries,
      getSiteTranslationTerms(expectedEntries, translation),
    ),
  )
  return applySiteFragment(translation, fragment, translatedSource)
}

function prepareSiteTranslation(
  metadata: RequestMetadata,
  response: JsonRecord,
) {
  if (!metadata.locale) throw new Error('Site translation is missing a locale')
  const fragment = getSiteFragment(metadata.sourcePath)
  if (hashJson(fragment.source) !== metadata.sourceHash) {
    throw new Error(`Stale source: ${metadata.sourcePath}`)
  }
  const translationPath = `src/i18n/translations/${metadata.locale}.json`
  const translation = readJsonFile(translationPath)
  if (!isJsonRecord(translation)) {
    throw new Error(`${translationPath} must contain a JSON object`)
  }
  const next = translateSiteFragment(fragment, translation, response)
  return { translationPath, next }
}

function applySiteTranslation(
  metadata: RequestMetadata,
  response: JsonRecord,
): boolean {
  const { translationPath, next } = prepareSiteTranslation(metadata, response)
  return writeTranslationFile(
    translationPath,
    `${JSON.stringify(next, null, 2)}\n`,
  )
}

function applySiteDeletion(metadata: RequestMetadata): boolean {
  if (existsSync(metadata.sourcePath)) {
    throw new Error(`Stale deletion: ${metadata.sourcePath}`)
  }
  let changed = false
  for (const locale of getTargetLocales()) {
    const translationPath = `src/i18n/translations/${locale}.json`
    const translation = readJsonFile(translationPath)
    if (!isJsonRecord(translation)) continue
    const next = removeSiteTarget(translation, metadata.sourcePath)
    changed =
      writeTranslationFile(
        translationPath,
        `${JSON.stringify(next, null, 2)}\n`,
      ) || changed
  }
  return changed
}

function parseOutputLines(source: string): BatchOutputLine[] {
  return source
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as BatchOutputLine)
}

async function listBatches(): Promise<OpenAiBatch[]> {
  const response = await openAiJson<OpenAiBatchList>('/batches?limit=100')
  return response.data
}

async function getBatchOutput(batch: OpenAiBatch): Promise<BatchOutputLine[]> {
  if (!batch.output_file_id)
    throw new Error(`Batch ${batch.id} has no output file`)
  const response = await openAiFetch(
    `/files/${encodeURIComponent(batch.output_file_id)}/content`,
  )
  return parseOutputLines(await response.text())
}

function isTranslationBatch(batch: OpenAiBatch): boolean {
  return batch.metadata?.[BATCH_METADATA_KEY] === BATCH_METADATA_VALUE
}

function isBatchOutputExpired(batch: OpenAiBatch, nowSeconds: number): boolean {
  // A completed Batch normally has completed_at. The 24-hour window gives an
  // upper bound when that field is unexpectedly absent, avoiding an early skip.
  const completedAt = batch.completed_at ?? batch.created_at + 24 * 60 * 60
  return completedAt + BATCH_OUTPUT_RETENTION_SECONDS <= nowSeconds
}

export function selectCompletedBatch(
  batches: readonly OpenAiBatch[],
  processed: ReadonlySet<string>,
  nowSeconds: number,
): OpenAiBatch | null {
  return (
    [...batches]
      .filter(
        (batch) =>
          isTranslationBatch(batch) &&
          batch.status === 'completed' &&
          !processed.has(batch.id) &&
          !isBatchOutputExpired(batch, nowSeconds),
      )
      .sort((left, right) => left.created_at - right.created_at)[0] ?? null
  )
}

function makePrBody(
  batchId: string,
  markers: readonly RequestMetadata[],
): string {
  const uniqueMarkers = new Map<string, RequestMetadata>()
  for (const marker of markers) {
    const key = `${marker.kind}:${marker.sourcePath}:${marker.sourceHash}`
    uniqueMarkers.set(key, marker)
  }
  return [
    `${BATCH_MARKER_PREFIX}${batchId}${BATCH_MARKER_SUFFIX}`,
    ...[...uniqueMarkers.values()].map(sourceMarker),
    '',
    '## 概要',
    batchId.startsWith('batch_local_')
      ? '- 既訳と日本語原本から機械的な変更を反映しました。外部翻訳は実行していません。'
      : batchId.startsWith('meta-')
        ? '- Meta Muse Emberで最新の日本語sourceを翻訳しました。'
        : '- OpenAI Batch の完了結果を反映しました。',
    '- sourceHash が現在の日本語sourceと一致する結果だけを含めています。',
    '',
    '## 確認',
    '- Translation PR Build と必須CIの成功後にsquashで自動マージされます。',
    '',
    '## 補足',
    '自動生成された翻訳PRです。',
  ].join('\n')
}

function writePrBody(
  batchId: string,
  markers: readonly RequestMetadata[],
): string {
  const outputDirectory = process.env.RUNNER_TEMP ?? '.tmp'
  mkdirSync(outputDirectory, { recursive: true })
  const outputPath = path.join(
    outputDirectory,
    `openai-translation-${batchId}.md`,
  )
  writeFileSync(outputPath, makePrBody(batchId, markers))
  return outputPath
}

function writeProcessedMarker(batchId: string): string {
  const outputDirectory = process.env.RUNNER_TEMP ?? '.tmp'
  mkdirSync(outputDirectory, { recursive: true })
  const outputPath = path.join(
    outputDirectory,
    `openai-translation-processed-${batchId}.txt`,
  )
  writeFileSync(outputPath, `${batchId}\n`)
  return outputPath
}

function writeOutput(key: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`, { flag: 'a' })
  }
}

function writeCollectedOutputs(result: CollectedResult): void {
  writeOutput('processed_batch_id', result.processedBatchId ?? '')
  writeOutput('batch_id', result.batchId ?? '')
  writeOutput('has_changes', result.hasChanges ? 'true' : 'false')
  writeOutput('body_path', result.bodyPath ?? '')
  if (result.processedBatchId) {
    writeOutput('marker_path', writeProcessedMarker(result.processedBatchId))
  }
}

export function selectCurrentTranslationOutputs(
  outputs: readonly BatchOutputLine[],
  currentHash: (
    metadata: RequestMetadata,
  ) => string | null = getCurrentSourceHash,
): Array<{ metadata: RequestMetadata; response: JsonRecord }> {
  const selected: Array<{ metadata: RequestMetadata; response: JsonRecord }> =
    []
  for (const output of outputs) {
    if (!output.response || output.response.status_code !== 200) continue
    const metadata = decodeMetadata(output.custom_id)
    if (currentHash(metadata) !== metadata.sourceHash) {
      console.log(
        `Discarded stale translation result for ${metadata.sourcePath}`,
      )
      continue
    }
    selected.push({
      metadata,
      response: parseJsonResponse(output.response.body),
    })
  }
  return selected
}

export function acceptDelta(
  plan: DeltaPlan,
  output: BatchOutputLine | undefined,
  values: Map<string, string>,
  expected = plan.entries,
) {
  if (output?.response?.status_code !== 200 || output.error) return
  let items: JsonValue
  try {
    items = parseJsonResponse(output.response.body).translations
  } catch {
    return
  }
  if (!Array.isArray(items)) return
  const found = new Map<string, string | null>()
  for (const item of items) {
    if (!isJsonRecord(item) || typeof item.id !== 'string') continue
    found.set(
      item.id,
      found.has(item.id) || typeof item.text !== 'string' ? null : item.text,
    )
  }
  for (const e of expected) {
    const text = found.get(e.id)
    if (typeof text !== 'string' || values.has(e.id)) continue
    try {
      plan.validate(e, text)
      values.set(e.id, text)
    } catch {
      /* only this id is retried */
    }
  }
}

function indexResults(outputs: BatchOutputLine[]) {
  const map = new Map<string, BatchOutputLine>()
  for (const o of outputs) {
    if (map.has(o.custom_id)) throw new Error('Duplicate batch result')
    map.set(o.custom_id, o)
  }
  return map
}

export async function collectDelta(
  batch: OpenAiBatch,
  store = createOpenAiSubmissionStore(
    process.env.GITHUB_REPOSITORY ?? '',
    process.env.GITHUB_TOKEN ?? '',
    runGit(['rev-parse', 'HEAD']),
  ),
) {
  const receipt = (await store.read()).submissions[
    batch.metadata!.submission_key
  ]
  if (!receipt?.customIdHashes || receipt.batchId !== batch.id)
    throw new Error('Unverified translation batch')
  const head = batch.metadata!.delta_head
  const base = batch.metadata!.delta_base
  if (!/^[a-f0-9]{40}$/.test(head) || !/^([a-f0-9]{40}|none)$/.test(base))
    throw new Error('Invalid translation revision')
  const plans = new Map<string, DeltaPlan>()
  const current = planTranslationInputs({
    headSha: head,
    baseSha: base === 'none' ? null : base,
    currentRef: 'HEAD',
    customIdHashes: new Set(receipt.customIdHashes),
    plans,
  })
  const results = indexResults([
    ...(batch.output_file_id ? await getBatchOutput(batch) : []),
    ...(batch.error_file_id
      ? await getBatchOutput({ ...batch, output_file_id: batch.error_file_id })
      : []),
  ])
  return assembleDelta(
    batch.id,
    current.filter((input) => {
      const index = receipt.customIdHashes!.indexOf(hashSource(input.custom_id))
      if (index < 0) return false // stale, deferred, or already reserved by another submission
      const { model, reasoning, ...body } = input.body
      if (
        hashSource(JSON.stringify({ ...input, body })) !==
        receipt.requestHashes[index]
      )
        throw new Error(
          'Translation plan changed during collection. Review the baseline before proceeding.',
        )

      return true
    }),
    plans,
    results,
    receipt.state === 'local',
    async (retry) => {
      // Replaying the parent always resolves the same receipt. Repair batches
      // are never collected independently or allowed to initiate a second retry.
      const retryBatch = await submitOpenAiTranslations(
        retry,
        getDirectTranslationRoute(),
        store,
        requireApiKey(),
        fetch,
        'repair',
      )
      if (!retryBatch) throw new Error('Repair reservation conflict')
      const repair = await openAiJson<OpenAiBatch>(
        '/batches/' + encodeURIComponent(retryBatch),
      )
      if (repair.id !== retryBatch) throw new Error('Unexpected repair batch')
      if (['cancelled', 'failed', 'expired'].includes(repair.status))
        throw new Error('Repair batch did not complete')
      if (repair.status !== 'completed') {
        console.log(
          'Awaiting one repair batch for ' + retry.length + ' requests.',
        )
        return null
      }
      return indexResults(await getBatchOutput(repair))
    },
  )
}

export async function collectMetaDelta(
  group: MetaJournalGroup,
  outputs: BatchOutputLine[],
  store: JournalStore,
  key: string,
  reserveRepair: () => boolean = () => true,
) {
  const revision = group.delta
  if (
    !revision ||
    !/^[a-f0-9]{40}$/.test(revision.head) ||
    !/^([a-f0-9]{40}|none)$/.test(revision.base)
  )
    throw new Error('Invalid Meta source revision')
  if (group.entries.some((e) => e.state !== 'submitted'))
    throw new Error('Meta submission incomplete; review receipts')
  const received = indexResults(outputs)
  if (
    received.size !== group.entries.length ||
    group.entries.some((e) => !received.has(e.customId)) ||
    new Set(group.entries.map((e) => e.customId)).size !== group.entries.length
  )
    throw new Error('Unverified Meta response coverage')
  const sourcePaths = new Set(
    group.entries.map((e) => decodeMetadata(e.customId).sourcePath),
  )
  const plans = new Map<string, DeltaPlan>()
  const current = planTranslationInputs({
    headSha: revision.head,
    baseSha: revision.base === 'none' ? null : revision.base,
    currentRef: 'HEAD',
    sourcePaths,
    plans,
  })
  const retained = current.filter((input) => {
    const entry = group.entries.find((e) => e.customId === input.custom_id)
    if (!entry) return false
    if (metaInputHash(input) !== entry.requestKey)
      throw new Error('Meta translation baseline changed')
    return true
  })
  // A changed source supersedes an earlier translation. If only the target
  // changed, keep the receipts so a reviewer can reconcile the newer edit.
  for (const entry of group.entries) {
    if (retained.some((input) => input.custom_id === entry.customId)) continue
    const metadata = decodeMetadata(entry.customId)
    if (getCurrentSourceHash(metadata) === metadata.sourceHash)
      throw new Error('Meta translation target changed')
  }
  return assembleDelta(
    group.id,
    retained,
    plans,
    received,
    false,
    async (retry) => {
      const repairId = metaGroupId(retry)
      let journal = await store.read()
      if (
        Object.values(journal.groups).some(
          (item) => item.repairFor === group.id && item.id !== repairId,
        )
      )
        throw new Error('Meta repair plan changed')
      const saved = journal.groups[repairId]
      if (!saved || saved.entries.some((e) => e.state === 'queued')) {
        if (!reserveRepair()) return null
        await submitMetaTranslations(retry, store, key, fetch, {
          repairFor: group.id,
        })
        journal = await store.read()
      }
      const child = journal.groups[repairId]
      if (
        !child ||
        child.id !== repairId ||
        child.repairFor !== group.id ||
        child.entries.length !== retry.length ||
        child.entries.some(
          (e, i) =>
            e.state !== 'submitted' ||
            e.customId !== retry[i].custom_id ||
            e.requestKey !== metaInputHash(retry[i]),
        )
      )
        throw new Error('Unexpected Meta repair receipts')
      const repair = await collectMetaGroup(
        journal,
        new Set(),
        key,
        fetch,
        group.id,
      )
      if (!repair) return null
      if (repair.id !== repairId)
        throw new Error('Unexpected Meta repair group')
      return indexResults(repair.outputs as BatchOutputLine[])
    },
  )
}

async function assembleDelta(
  parentId: string,
  current: BatchInputLine[],
  plans: Map<string, DeltaPlan>,
  results: Map<string, BatchOutputLine>,
  local: boolean,
  repair: (
    inputs: BatchInputLine[],
  ) => Promise<Map<string, BatchOutputLine> | null>,
) {
  const retry: BatchInputLine[] = []
  const assembled: BatchOutputLine[] = []
  const pending: Array<{
    id: string
    plan: DeltaPlan
    values: Map<string, string>
    missing: TranslationEntry[]
    retryId: string
  }> = []
  for (const input of current) {
    const id = input.custom_id
    const plan = plans.get(id)
    if (!plan) {
      const deletion = local
        ? {
            custom_id: id,
            response: {
              status_code: 200,
              body: { output_text: '{"delete":true}' },
            },
            error: null,
          }
        : results.get(id)
      if (deletion?.response?.status_code !== 200)
        throw new Error('Missing deletion acknowledgment')
      assembled.push(deletion)
      continue
    }
    const values = new Map<string, string>()
    const result = results.get(id)
    if (
      plan.entries.length &&
      !result?.error?.code &&
      !(
        typeof result?.response?.status_code === 'number' &&
        (result.response.status_code === 200 ||
          result.response.status_code >= 400)
      )
    )
      throw new Error(
        'Unknown translation outcome. Reconcile output and error files before retrying.',
      )
    acceptDelta(plan, result, values)
    const missing = plan.entries.filter((e) => !values.has(e.id))
    const retryId = 'retry:' + hashSource(parentId + ':' + id)
    if (missing.length)
      retry.push({
        ...deltaRequest(decodeMetadata(id), plan, missing),
        custom_id: retryId,
      })
    pending.push({ id, plan, values, missing, retryId })
  }
  let repairs = new Map<string, BatchOutputLine>()
  if (retry.length) {
    if (local) throw new Error('Local job unexpectedly requires translation')
    const completed = await repair(retry)
    if (!completed) return null
    repairs = completed
  }
  for (const { id, plan, values, missing, retryId } of pending) {
    if (missing.length) acceptDelta(plan, repairs.get(retryId), values, missing)
    if (values.size !== plan.entries.length)
      throw new TranslationReviewRequired(
        'Translation repair incomplete. Manual review required.',
      )
    assembled.push({
      custom_id: id,
      error: null,
      response: {
        status_code: 200,
        body: { output_text: JSON.stringify(plan.finish(values)) },
      },
    })
  }
  return assembled
}

class TranslationReviewRequired extends Error {}

function preflightOutputs(outputs: BatchOutputLine[]) {
  for (const { metadata, response } of selectCurrentTranslationOutputs(
    outputs,
  )) {
    if (metadata.kind === 'blog') prepareBlogTranslation(metadata, response)
    if (metadata.kind === 'site') prepareSiteTranslation(metadata, response)
  }
}

export async function nextMetaResult(
  store: JournalStore,
  key: string,
  processed: ReadonlySet<string>,
  report: (message: string) => void = console.warn,
) {
  const journal = await store.read()
  const groups = Object.values(journal.groups)
    .filter((g) => !g.repairFor && !g.processedAt && !processed.has(g.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  let failed = 0
  // One new repair submission per pass. Polling an existing receipt is free
  // to proceed even while a different article waits for its repair.
  let requested = false
  const reserveRepair = () => {
    if (requested) return false
    requested = true
    return true
  }
  for (const group of groups) {
    const label = /^meta-[a-f0-9]{32}$/u.test(group.id)
      ? group.id.slice(0, 17)
      : 'unknown'
    if (group.manualReview) {
      report(
        '::warning::Translation ' +
          label +
          ' awaits manual review. Receipts retained.',
      )
      continue
    }
    try {
      if (journal.groups[group.id] !== group)
        throw new Error('Meta journal key mismatch')
      const meta = await collectMetaGroup(
        { version: 1, groups: { [group.id]: group } },
        processed,
        key,
      )
      if (!meta) continue
      const raw = meta.outputs as BatchOutputLine[]
      const outputs = group.delta
        ? await collectMetaDelta(group, raw, store, key, reserveRepair)
        : raw
      if (!outputs) continue
      // Preflight every applicable locale before any file is written.
      preflightOutputs(outputs)
      return { id: group.id, outputs }
    } catch (error) {
      failed++
      const invalid = error instanceof TranslationReviewRequired
      if (invalid) {
        await store.mutate((j) => {
          const parent = j.groups[group.id]
          if (
            !parent ||
            parent.processedAt ||
            JSON.stringify(parent.entries) !== JSON.stringify(group.entries)
          )
            throw new Error('Meta parent changed')
          parent.manualReview = 'invalid_after_repair'
        })
      }
      report(
        '::warning::Translation ' +
          label +
          (invalid
            ? ' failed validation after one repair.'
            : ' could not be verified.') +
          ' Retained its receipts and continued with other articles.',
      )
    }
  }
  if (failed) throw new Error('Meta translation group requires review')
  return null
}

async function collectBatch(args: ParsedArgs): Promise<void> {
  await closeStaleOpenAiTranslationPullRequests()
  let selected: { id: string; outputs: BatchOutputLine[] } | null = null
  const metaKey = process.env.META_TRANSLATION_API_KEY
  let deferredFailure = false
  if (metaKey) {
    const headSha = runGit(['rev-parse', 'HEAD'])
    const store = createGitHubJournalStore(
      process.env.GITHUB_REPOSITORY ?? '',
      process.env.GITHUB_TOKEN ?? '',
      headSha,
    )
    try {
      await cleanupProcessedMetaResponses(store, metaKey)
    } catch {
      console.error(
        'Meta processed-response cleanup deferred; IDs remain in the journal.',
      )
    }
    try {
      selected = await nextMetaResult(store, metaKey, args.processedBatchIds)
    } catch {
      deferredFailure = true
      // Provider/journal unavailability must not prevent the independent legacy Batch drain.
      console.error(
        'Meta translation collection deferred; journal and response IDs are retained.',
      )
    }
  }
  if (!selected && (metaKey || process.env.OPENAI_TRANSLATION_API_KEY)) {
    const journal = await createOpenAiSubmissionStore(
      process.env.GITHUB_REPOSITORY ?? '',
      process.env.GITHUB_TOKEN ?? '',
      runGit(['rev-parse', 'HEAD']),
    ).read()
    const pendingLocal = Object.values(journal.submissions).filter(
      (r) =>
        r.state === 'local' &&
        !args.processedBatchIds.has(r.batchId!) &&
        Date.now() - Date.parse(r.createdAt) <
          BATCH_OUTPUT_RETENTION_SECONDS * 1000,
    )
    for (const local of pendingLocal) {
      try {
        const id = local.batchId!
        const outputs = await collectDelta({
          id,
          status: 'completed',
          created_at: Date.parse(local.createdAt) / 1000,
          output_file_id: null,
          metadata: {
            submission_key: local.key,
            delta_head: local.revision!.head,
            delta_base: local.revision!.base,
          },
        })
        if (!outputs)
          throw new Error('Local translation cannot require repairs')
        preflightOutputs(outputs)
        selected = { id, outputs }
        break
      } catch {
        deferredFailure = true
        console.warn(
          '::warning::Local translation ' +
            hashSource(local.key).slice(0, 12) +
            ' could not be verified. Check the source revision and retained receipt.',
        )
      }
    }
  }
  if (!selected && process.env.OPENAI_TRANSLATION_API_KEY) {
    const batches = await listBatches()
    const nowSeconds = Math.floor(Date.now() / 1000)
    const expiredCount = batches.filter(
      (item) =>
        isTranslationBatch(item) &&
        item.status === 'completed' &&
        !args.processedBatchIds.has(item.id) &&
        isBatchOutputExpired(item, nowSeconds),
    ).length
    if (expiredCount > 0)
      console.log(
        `Ignored ${expiredCount} completed translation batches whose OpenAI output files have expired.`,
      )
    const batch = selectCompletedBatch(
      batches,
      args.processedBatchIds,
      nowSeconds,
    )
    if (batch) {
      const outputs = batch.metadata?.delta_head
        ? await collectDelta(batch)
        : await getBatchOutput(batch)
      if (!outputs) return
      selected = { id: batch.id, outputs }
    }
  }
  if (!selected) {
    if (deferredFailure)
      throw new Error(
        'Translation collection failed. Check response receipts before retrying.',
      )
    console.log('No unprocessed completed translation jobs found.')
    writeCollectedOutputs({
      processedBatchId: null,
      hasChanges: false,
      bodyPath: null,
      batchId: null,
    })
    return
  }
  const outputs = selected.outputs
  const batch = { id: selected.id }
  let hasChanges = false
  const appliedMarkers: RequestMetadata[] = []
  for (const { metadata, response } of selectCurrentTranslationOutputs(
    outputs,
  )) {
    const changed =
      metadata.kind === 'blog'
        ? applyBlogTranslation(metadata, response)
        : metadata.kind === 'blog-delete'
          ? applyBlogDeletion(metadata)
          : metadata.kind === 'site'
            ? applySiteTranslation(metadata, response)
            : applySiteDeletion(metadata)
    hasChanges = changed || hasChanges
    appliedMarkers.push(metadata)
  }

  const bodyPath = hasChanges ? writePrBody(batch.id, appliedMarkers) : null
  writeCollectedOutputs({
    processedBatchId: batch.id,
    hasChanges,
    bodyPath,
    batchId: batch.id,
  })
  console.log(
    hasChanges
      ? `Applied current results from ${batch.id}.`
      : `No current file changes from ${batch.id}.`,
  )
}

interface PullRequestResponse {
  body?: unknown
}

interface OpenTranslationPullRequest {
  number?: unknown
  body?: unknown
  head?: {
    ref?: unknown
  }
}

async function githubRequest<T>(
  pathName: string,
  init: RequestInit = {},
): Promise<T> {
  const token = process.env.GITHUB_TOKEN
  const repository = process.env.GITHUB_REPOSITORY
  if (!token || !repository) {
    throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required')
  }
  const response = await fetch(
    `https://api.github.com/repos/${repository}${pathName}`,
    {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.headers ?? {}),
      },
    },
  )
  if (!response.ok) {
    throw new Error(`GitHub API ${pathName} failed: ${response.status}`)
  }
  return (await response.json()) as T
}

export function isCurrentTranslationMarker(metadata: RequestMetadata): boolean {
  return getCurrentSourceHash(metadata) === metadata.sourceHash
}

export function areOpenAiTranslationMarkersCurrent(
  body: string | null | undefined,
): boolean {
  const markers = parseSourceMarkers(body)
  return markers.length > 0 && markers.every(isCurrentTranslationMarker)
}

async function closeStaleOpenAiTranslationPullRequests(): Promise<void> {
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY) return
  const pulls = await githubRequest<OpenTranslationPullRequest[]>(
    '/pulls?state=open&per_page=100',
  )
  for (const pull of pulls) {
    if (
      typeof pull.number !== 'number' ||
      typeof pull.head?.ref !== 'string' ||
      !pull.head.ref.startsWith('translation/openai/')
    ) {
      continue
    }

    let markers: RequestMetadata[]
    try {
      markers = parseSourceMarkers(
        typeof pull.body === 'string' ? pull.body : null,
      )
    } catch {
      continue
    }
    if (markers.length === 0 || markers.every(isCurrentTranslationMarker)) {
      continue
    }

    await githubRequest<unknown>(`/pulls/${pull.number}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'closed' }),
    })
    console.log(`Closed stale OpenAI translation PR #${pull.number}.`)
  }
}

async function verifyPullRequest(prNumber: number): Promise<void> {
  const pullRequest = await githubRequest<PullRequestResponse>(
    `/pulls/${prNumber}`,
  )
  const markers = parseSourceMarkers(
    typeof pullRequest.body === 'string' ? pullRequest.body : null,
  )
  if (markers.length === 0) {
    writeOutput('fresh', 'true')
    return
  }
  const fresh = markers.every(isCurrentTranslationMarker)
  writeOutput('fresh', fresh ? 'true' : 'false')
  if (!fresh) console.log(`Translation PR #${prNumber} is stale.`)
}

async function main(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv)
  if (args.command === 'submit') return submitBatch(args)
  if (args.command === 'collect') return collectBatch(args)
  if (!args.prNumber) throw new Error('verify-pr requires --pr=<number>')
  return verifyPullRequest(args.prNumber)
}

function isDirectExecution(): boolean {
  return (
    process.argv[1] !== undefined &&
    path.resolve(process.argv[1]).toLowerCase() ===
      fileURLToPath(import.meta.url).toLowerCase()
  )
}

if (isDirectExecution()) {
  await main(process.argv.slice(2))
}
