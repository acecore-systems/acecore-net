import {
  assertCmsOrigin,
  assertCmsSessionSecret,
  buildSessionCookie,
  createCmsSessionValue,
  isCmsDisplayName,
  isCmsUsername,
  type CmsEditorEnv,
} from './_cms-session.ts'
import { GitHubApiError, isRecord } from './_github-api.ts'

const MAX_REQUEST_BODY_BYTES = 4 * 1024
const MAX_AUTH_RESPONSE_BYTES = 4 * 1024
const MAX_PASSWORD_CHARS = 256
const AUTH_WORKER_URL = 'https://cms-ad-auth.internal/authenticate'
const AUTH_WORKER_TIMEOUT_MS = 15 * 1000
const UNAVAILABLE_MESSAGE =
  'ディレクトリサービスに接続できません。時間をおいてやり直してください。'
const AUTH_REASONS = [
  'invalid',
  'forbidden',
  'rate_limited',
  'unavailable',
] as const

type AuthReason = (typeof AUTH_REASONS)[number]
type LoginCredentials = { username: string; password: string }
type AuthResult =
  | { ok: true; username: string; displayName: string }
  | { ok: false; reason: AuthReason }

const AUTH_FAILURES: Record<
  AuthReason,
  {
    status: number
    code: string
    message: string
    headers?: Record<string, string>
  }
> = {
  invalid: {
    status: 401,
    code: 'CMS_LOGIN_INVALID',
    message: 'ユーザー名またはパスワードが正しくありません。',
  },
  forbidden: {
    status: 403,
    code: 'CMS_LOGIN_FORBIDDEN',
    message: 'このアカウントにはCMSの編集権限がありません。',
  },
  rate_limited: {
    status: 429,
    code: 'CMS_LOGIN_RATE_LIMITED',
    message: '試行回数が上限に達しました。しばらくしてからやり直してください。',
    headers: { 'Retry-After': '60' },
  },
  unavailable: {
    status: 503,
    code: 'CMS_LOGIN_UNAVAILABLE',
    message: UNAVAILABLE_MESSAGE,
  },
}

export const onRequest: PagesFunction<CmsEditorEnv> = async ({
  request,
  env,
}) => {
  if (request.method !== 'POST')
    return json({ message: 'Method not allowed' }, 405, { Allow: 'POST' })

  try {
    assertCmsOrigin(request)

    const credentials = await readCredentials(request)

    assertCmsSessionSecret(env)

    if (!env.CMS_AUTH)
      throw new GitHubApiError(
        UNAVAILABLE_MESSAGE,
        503,
        'CMS_LOGIN_UNAVAILABLE',
      )

    const result = await authenticate(
      env.CMS_AUTH,
      credentials,
      request.headers.get('CF-Connecting-IP'),
    )

    if (!result.ok) {
      const failure = AUTH_FAILURES[result.reason]

      return json(
        { message: failure.message, code: failure.code },
        failure.status,
        failure.headers,
      )
    }

    // 入力と別名のユーザーで認証された場合は、別人の Cookie を発行しない
    if (result.username.toLowerCase() !== credentials.username.toLowerCase())
      throw new GitHubApiError(
        UNAVAILABLE_MESSAGE,
        503,
        'CMS_LOGIN_UNAVAILABLE',
      )

    const sessionValue = await createCmsSessionValue(env, {
      username: result.username,
      displayName: result.displayName,
    })

    return json(
      { ok: true, username: result.username, displayName: result.displayName },
      200,
      { 'Set-Cookie': buildSessionCookie(sessionValue) },
    )
  } catch (error) {
    return toErrorResponse(error)
  }
}

async function readCredentials(request: Request): Promise<LoginCredentials> {
  const mediaType = (request.headers.get('Content-Type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase()

  if (mediaType !== 'application/json')
    throw new GitHubApiError(
      'ログイン要求はJSONで送信してください。',
      415,
      'CMS_LOGIN_UNSUPPORTED_MEDIA_TYPE',
    )

  const declaredLength = request.headers.get('Content-Length')

  if (
    declaredLength !== null &&
    Number(declaredLength) > MAX_REQUEST_BODY_BYTES
  )
    throw bodyTooLargeError()

  const bytes = await readBoundedBytes(request.body, MAX_REQUEST_BODY_BYTES)

  if (!bytes) throw bodyTooLargeError()

  const body = parseJsonBytes(bytes)

  if (
    !isRecord(body) ||
    Object.keys(body).some((key) => key !== 'username' && key !== 'password') ||
    !isCmsUsername(body.username) ||
    !isPassword(body.password)
  )
    throw new GitHubApiError(
      'CMSログイン要求が不正です。',
      400,
      'CMS_LOGIN_BAD_REQUEST',
    )

  return { username: body.username, password: body.password }
}

function bodyTooLargeError() {
  return new GitHubApiError(
    'ログイン要求が大きすぎます。',
    413,
    'CMS_LOGIN_BODY_TOO_LARGE',
  )
}

function isPassword(value: unknown): value is string {
  if (typeof value !== 'string') return false

  const length = Array.from(value).length

  return length >= 1 && length <= MAX_PASSWORD_CHARS
}

async function authenticate(
  auth: Fetcher,
  credentials: LoginCredentials,
  clientIp: string | null,
): Promise<AuthResult> {
  let response: Response

  try {
    response = await auth.fetch(AUTH_WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: credentials.username,
        password: credentials.password,
        clientIp: clientIp ?? undefined,
      }),
      signal: AbortSignal.timeout(AUTH_WORKER_TIMEOUT_MS),
    })
  } catch {
    return unavailableResult()
  }

  const bytes = await readBoundedBytes(response.body, MAX_AUTH_RESPONSE_BYTES)

  if (!bytes) return unavailableResult()

  return parseAuthResult(parseJsonBytes(bytes))
}

function parseAuthResult(data: unknown): AuthResult {
  if (!isRecord(data)) return unavailableResult()

  if (data.ok === true) {
    if (isCmsUsername(data.username) && isCmsDisplayName(data.displayName))
      return {
        ok: true,
        username: data.username,
        displayName: data.displayName,
      }

    return unavailableResult()
  }

  if (data.ok === false && isAuthReason(data.reason))
    return { ok: false, reason: data.reason }

  return unavailableResult()
}

function unavailableResult(): AuthResult {
  return { ok: false, reason: 'unavailable' }
}

function isAuthReason(value: unknown): value is AuthReason {
  return (
    typeof value === 'string' &&
    (AUTH_REASONS as readonly string[]).includes(value)
  )
}

function parseJsonBytes(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes),
    )
  } catch {
    return undefined
  }
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array()

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()

      if (done) break

      totalBytes += value.byteLength

      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }

      chunks.push(value)
    }
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(totalBytes)
  let offset = 0

  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  return bytes
}

function toErrorResponse(error: unknown) {
  if (error instanceof GitHubApiError) {
    return json(
      error.code
        ? { message: error.message, code: error.code }
        : { message: error.message },
      error.status,
    )
  }

  // 認証情報を含みうるエラー本文はログに出さない
  console.error(JSON.stringify({ message: 'CMS login failed' }))

  return json(
    {
      message: 'CMSログインでエラーが発生しました。',
      code: 'CMS_LOGIN_FAILED',
    },
    500,
  )
}

function json(data: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  })
}
