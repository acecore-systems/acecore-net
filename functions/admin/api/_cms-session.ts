import { CMS_PRODUCTION_HOSTNAME } from './_cms-policy.ts'
import {
  GitHubApiError,
  isRecord,
  type CmsGitHubAppEnv,
} from './_github-api.ts'

export const CMS_SESSION_COOKIE = '__Host-acecore-cms-session'
export const CMS_SESSION_TTL_SECONDS = 8 * 60 * 60

const SESSION_VERSION = 1
const SESSION_SECRET_MIN_BYTES = 32
const SESSION_CLOCK_SKEW_SECONDS = 60
const MAX_SESSION_COOKIE_BYTES = 4 * 1024
const HMAC_SIGNATURE_BYTES = 32
const SESSION_TOKEN_PATTERN = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/
const USERNAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
const SESSION_PAYLOAD_KEYS = new Set(['v', 'u', 'n', 'iat', 'exp'])

export type CmsSessionEnv = {
  CMS_SESSION_SECRET?: string
  CMS_AUTH?: Fetcher
}

export type CmsEditorEnv = CmsGitHubAppEnv & CmsSessionEnv

export type CmsEditorIdentity = {
  username: string
  displayName: string
}

export type CmsEditorUser = {
  id: number
  login: string
  name: string
  email: null
  avatar_url: ''
  html_url: ''
  type: 'User'
}

export function assertCmsOrigin(request: Request) {
  const url = new URL(request.url)

  if (url.origin !== 'https://' + CMS_PRODUCTION_HOSTNAME)
    throw new GitHubApiError('CMS APIは本番サイトでのみ利用できます。', 403)
  if (
    request.method === 'POST' &&
    (request.headers.get('Origin') !== url.origin ||
      ['cross-site', 'same-site'].includes(
        request.headers.get('Sec-Fetch-Site') || '',
      ))
  )
    throw new GitHubApiError('CMSの同一originから操作してください。', 403)
}

export function assertCmsSessionSecret(env: CmsSessionEnv) {
  const secret = env.CMS_SESSION_SECRET

  if (
    typeof secret !== 'string' ||
    new TextEncoder().encode(secret).byteLength < SESSION_SECRET_MIN_BYTES
  )
    throw new GitHubApiError(
      'CMSのセッション設定が不足しています。',
      503,
      'CMS_SESSION_NOT_CONFIGURED',
    )
  return secret
}

export function isCmsUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME_PATTERN.test(value)
}

export function isCmsDisplayName(value: unknown): value is string {
  if (typeof value !== 'string') return false

  const length = Array.from(value).length

  return length >= 1 && length <= 128 && !/\p{Cc}/u.test(value)
}

export async function createCmsSessionValue(
  env: CmsSessionEnv,
  identity: CmsEditorIdentity,
  now = Date.now(),
) {
  const secret = assertCmsSessionSecret(env)

  if (
    !isCmsUsername(identity.username) ||
    !isCmsDisplayName(identity.displayName)
  )
    throw new GitHubApiError(
      'CMSのログイン情報を確認できません。',
      502,
      'CMS_AUTH_IDENTITY_INVALID',
    )

  const issuedAt = Math.floor(now / 1000)
  const payload = encodeBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        v: SESSION_VERSION,
        u: identity.username,
        n: identity.displayName,
        iat: issuedAt,
        exp: issuedAt + CMS_SESSION_TTL_SECONDS,
      }),
    ),
  )
  const key = await importSessionKey(secret, ['sign'])
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(payload),
  )

  return payload + '.' + encodeBase64Url(new Uint8Array(signature))
}

export function buildSessionCookie(value: string) {
  return `${CMS_SESSION_COOKIE}=${value}; Path=/; Max-Age=${CMS_SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`
}

export function clearSessionCookie() {
  return `${CMS_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`
}

export async function getCmsEditor(
  request: Request,
  env: CmsSessionEnv,
): Promise<{ user: CmsEditorUser }> {
  assertCmsOrigin(request)

  const secret = assertCmsSessionSecret(env)
  const token = readSessionCookie(request.headers.get('Cookie'))

  if (token === null) throw loginRequiredError()

  const identity = await verifySessionToken(secret, token, Date.now())

  return { user: toCmsEditorUser(identity) }
}

function toCmsEditorUser(identity: CmsEditorIdentity): CmsEditorUser {
  return {
    id: 0,
    login: identity.username,
    name: identity.displayName,
    email: null,
    avatar_url: '',
    html_url: '',
    type: 'User',
  }
}

function loginRequiredError() {
  return new GitHubApiError(
    'CMSにログインしてください。',
    401,
    'CMS_AUTH_LOGIN_REQUIRED',
  )
}

function readSessionCookie(header: string | null) {
  if (!header) return null

  let value: string | null = null

  for (const part of header.split(';')) {
    const cookie = part.trim()
    const separator = cookie.indexOf('=')

    if (separator === -1 || cookie.slice(0, separator) !== CMS_SESSION_COOKIE)
      continue
    // 同名 Cookie が複数ある場合はどちらが正か判断できないため拒否する
    if (value !== null) return null
    value = cookie.slice(separator + 1)
  }

  if (!value || value.length > MAX_SESSION_COOKIE_BYTES) return null

  return value
}

async function verifySessionToken(
  secret: string,
  token: string,
  now: number,
): Promise<CmsEditorIdentity> {
  const match = SESSION_TOKEN_PATTERN.exec(token)

  if (!match) throw loginRequiredError()

  const payload = match[1]
  const signature = decodeBase64Url(match[2])

  if (!signature || signature.byteLength !== HMAC_SIGNATURE_BYTES)
    throw loginRequiredError()

  const key = await importSessionKey(secret, ['verify'])
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    new TextEncoder().encode(payload),
  )

  if (!valid) throw loginRequiredError()

  const payloadBytes = decodeBase64Url(payload)

  if (!payloadBytes) throw loginRequiredError()

  let data: unknown

  try {
    data = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
        payloadBytes,
      ),
    )
  } catch {
    throw loginRequiredError()
  }

  return parseSessionPayload(data, Math.floor(now / 1000))
}

function parseSessionPayload(
  data: unknown,
  nowSeconds: number,
): CmsEditorIdentity {
  if (
    !isRecord(data) ||
    Object.keys(data).length !== SESSION_PAYLOAD_KEYS.size ||
    Object.keys(data).some((key) => !SESSION_PAYLOAD_KEYS.has(key))
  )
    throw loginRequiredError()

  const { v, u, n, iat, exp } = data

  if (
    v !== SESSION_VERSION ||
    !isCmsUsername(u) ||
    !isCmsDisplayName(n) ||
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(iat) ||
    !Number.isSafeInteger(exp) ||
    exp - iat !== CMS_SESSION_TTL_SECONDS ||
    iat > nowSeconds + SESSION_CLOCK_SKEW_SECONDS ||
    nowSeconds >= exp
  )
    throw loginRequiredError()

  return { username: u, displayName: n }
}

function importSessionKey(secret: string, usages: ('sign' | 'verify')[]) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  )
}

function encodeBase64Url(bytes: Uint8Array) {
  let binary = ''

  for (const byte of bytes) binary += String.fromCharCode(byte)

  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64Url(value: string) {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return null

  const base64 = value
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=')

  try {
    return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
  } catch {
    return null
  }
}
