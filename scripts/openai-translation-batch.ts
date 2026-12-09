import {
  createOpenAiSubmissionStore,
  excludePendingMetaTranslations,
  submitOpenAiTranslations,
} from './openai-batch-submission.ts'
import { getDirectTranslationRoute } from './translation-model-policy.ts'
import {
  cleanupProcessedMetaResponses,
  createGitHubJournalStore,
  collectMetaGroup,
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

function getCampaignFragment(): JsonRecord {
  const campaignDirectory = `${SITE_SOURCE_DIR}/campaigns`
  const entries = existsSync(campaignDirectory)
    ? readdirSync(campaignDirectory)
        .filter((name) => name.endsWith('.json'))
        .sort((left, right) => left.localeCompare(right, 'ja'))
        .map((name) => readJsonFile(path.join(campaignDirectory, name)))
        .filter(isJsonRecord)
        .sort((left, right) => {
          const leftOrder = typeof left.order === 'number' ? left.order : 100
          const rightOrder = typeof right.order === 'number' ? right.order : 100
          const leftId = typeof left.id === 'string' ? left.id : ''
          const rightId = typeof right.id === 'string' ? right.id : ''
          return leftOrder - rightOrder || leftId.localeCompare(rightId, 'ja')
        })
    : []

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

function getFrontmatterString(frontmatter: string, key: string): string | null {
  const raw = frontmatter.match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm'))?.[1]
  if (!raw) return null
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  return trimmed
}

function isTranslationDisabled(frontmatter: string): boolean {
  return /^translation:\s*false\s*$/m.test(frontmatter)
}

function updateFrontmatterString(
  frontmatter: string,
  key: string,
  value: string,
): string {
  const pattern = new RegExp(`^${key}:\\s*.*$`, 'm')
  const replacement = `${key}: ${JSON.stringify(value)}`
  if (pattern.test(frontmatter))
    return frontmatter.replace(pattern, replacement)
  return `${frontmatter}\n${replacement}`
}

function getMarkdownExternalUrls(markdown: string): string[] {
  return getUrlTokens(markdown)
}

function validateMarkdownTranslation(
  source: BlogDocument,
  translated: BlogDocument,
): void {
  const sourceFenceCount = (source.body.match(/^```/gm) ?? []).length
  const translatedFenceCount = (translated.body.match(/^```/gm) ?? []).length
  if (sourceFenceCount !== translatedFenceCount) {
    throw new Error('Translated Markdown must preserve fenced code block count')
  }

  for (const url of getMarkdownExternalUrls(source.body)) {
    if (!translated.body.includes(url)) {
      throw new Error(`Translated Markdown must preserve ${url}`)
    }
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

const BLOG_RESPONSE_SCHEMA: JsonRecord = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    body: { type: 'string' },
  },
  required: ['title', 'description', 'body'],
  additionalProperties: false,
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

function createBlogBatchRequest(
  metadata: RequestMetadata,
  source: string,
  current: string | null,
): BatchInputLine {
  const sourceDocument = splitMarkdownDocument(source)
  const currentDocument = current ? splitMarkdownDocument(current) : null
  const sourceTitle = getFrontmatterString(sourceDocument.frontmatter, 'title')
  const sourceDescription = getFrontmatterString(
    sourceDocument.frontmatter,
    'description',
  )
  if (!sourceTitle || !sourceDescription) {
    throw new Error(`${metadata.sourcePath} must have title and description`)
  }

  return {
    custom_id: encodeMetadata(metadata),
    method: 'POST',
    url: BATCH_ENDPOINT,
    body: {
      model: getDirectTranslationRoute().model,
      reasoning: { effort: 'medium' },
      max_output_tokens: 32768,
      instructions:
        'Translate the supplied Japanese Acecore blog content into the requested locale. Return JSON only. Translate title, description, and Markdown body. Keep description between 50 and 160 Unicode characters so it can be used as a meta description. Preserve external URLs, placeholders such as {count}, code fences, image references, factual names, and Markdown structure. Do not include YAML frontmatter.',
      input: JSON.stringify({
        targetLocale: metadata.locale,
        source: {
          title: sourceTitle,
          description: sourceDescription,
          body: sourceDocument.body,
        },
        current: currentDocument
          ? {
              title: getFrontmatterString(currentDocument.frontmatter, 'title'),
              description: getFrontmatterString(
                currentDocument.frontmatter,
                'description',
              ),
              body: currentDocument.body,
            }
          : null,
      }),
      text: {
        format: createResponseFormat('blog_translation', BLOG_RESPONSE_SCHEMA),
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
}: Pick<ParsedArgs, 'baseSha' | 'currentRef'> & {
  headSha: string
}): BatchInputLine[] {
  const inputs: BatchInputLine[] = []
  const locales = getTargetLocales()
  const changes = listChangedEntries(baseSha, headSha)
  const writtenPaths = new Set(
    changes.filter((entry) => entry.status !== 'D').map((entry) => entry.path),
  )
  for (const entry of changes) {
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

      for (const locale of locales) {
        if (reviewedWithSource(locale)) continue
        const targetPath = getBlogTargetPath(locale, entry.path)
        const current = existsSync(targetPath)
          ? readFileSync(targetPath, 'utf8')
          : null
        inputs.push(
          createBlogBatchRequest(
            {
              version: 1,
              kind: 'blog',
              locale,
              sourcePath: entry.path,
              previousPath: entry.status === 'R' ? entry.previousPath : null,
              sourceHash: hashSource(source),
            },
            source,
            current,
          ),
        )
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
    const sourceHash = hashJson(fragment.source)
    for (const locale of locales) {
      const translationPath = `src/i18n/translations/${locale}.json`
      const currentTranslation = readJsonFile(translationPath)
      if (!isJsonRecord(currentTranslation)) {
        throw new Error(`${translationPath} must contain a JSON object`)
      }
      inputs.push(
        createSiteBatchRequest(
          {
            version: 1,
            kind: 'site',
            locale,
            sourcePath: entry.path,
            sourceHash,
          },
          fragment,
          currentTranslation,
        ),
      )
    }
  }

  return inputs
}

async function submitBatch(args: ParsedArgs): Promise<void> {
  const headSha = resolveHeadSha(args.headSha)
  const baseSha =
    normalizeSha(args.baseSha) ?? normalizeSha(process.env.GITHUB_EVENT_BEFORE)
  const inputs = planTranslationInputs({
    baseSha,
    headSha,
    currentRef: args.currentRef,
  })

  if (inputs.length === 0) {
    console.log('No current translation inputs to submit.')
    return
  }

  const repo = process.env.GITHUB_REPOSITORY ?? ''
  const token = process.env.GITHUB_TOKEN ?? ''
  const available = await excludePendingMetaTranslations(
    inputs,
    createGitHubJournalStore(repo, token, headSha),
  )
  if (available.length !== inputs.length)
    console.log('Deferred inputs with unprocessed Meta jobs.')
  if (available.length === 0) return
  const batchId = await submitOpenAiTranslations(
    available,
    getDirectTranslationRoute(),
    createOpenAiSubmissionStore(repo, token, headSha),
    process.env.OPENAI_TRANSLATION_API_KEY ?? '',
  )
  if (!batchId) {
    console.log('All translation inputs already have a reserved submission.')
    return
  }
  console.log(`Submitted OpenAI translation batch ${batchId}.`)
  writeOutput('batch_id', batchId)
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

function applyBlogTranslation(
  metadata: RequestMetadata,
  response: JsonRecord,
): boolean {
  if (!metadata.locale) throw new Error('Blog translation is missing a locale')
  const source = readFileSync(metadata.sourcePath, 'utf8')
  if (hashSource(source) !== metadata.sourceHash) {
    throw new Error(`Stale source: ${metadata.sourcePath}`)
  }
  const sourceDocument = splitMarkdownDocument(source)
  const translated = parseBlogResponse(response)
  const translatedDocument: BlogDocument = {
    frontmatter: updateFrontmatterString(
      updateFrontmatterString(
        sourceDocument.frontmatter,
        'title',
        translated.title,
      ),
      'description',
      translated.description,
    ),
    body: translated.body.endsWith('\n')
      ? translated.body
      : `${translated.body}\n`,
  }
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
  validateMarkdownTranslation(sourceDocument, translatedDocument)

  const targetPath = getBlogTargetPath(metadata.locale, metadata.sourcePath)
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

function applySiteTranslation(
  metadata: RequestMetadata,
  response: JsonRecord,
): boolean {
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
    batchId.startsWith('meta-')
      ? '- Meta Muse Ember（medium）で最新の日本語sourceを翻訳しました。'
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

async function collectBatch(args: ParsedArgs): Promise<void> {
  await closeStaleOpenAiTranslationPullRequests()
  let selected: { id: string; outputs: BatchOutputLine[] } | null = null
  const metaKey = process.env.META_TRANSLATION_API_KEY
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
      const journal = await store.read()
      const meta = await collectMetaGroup(
        journal,
        args.processedBatchIds,
        metaKey,
      )
      if (meta)
        selected = {
          id: meta.id,
          outputs: meta.outputs as unknown as BatchOutputLine[],
        }
    } catch {
      // Provider/journal unavailability must not prevent the independent legacy Batch drain.
      console.error(
        'Meta translation collection deferred; journal and response IDs are retained.',
      )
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
    if (batch) selected = { id: batch.id, outputs: await getBatchOutput(batch) }
  }
  if (!selected) {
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
