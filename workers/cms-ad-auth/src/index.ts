import {
  ldapAuthenticate,
  ldapConfigFrom,
  usernamePattern,
  type LdapAuthResult,
  type LdapNetwork,
} from './ldap.ts'

const BODY_LIMIT_BYTES = 4 * 1024
const MAX_CLIENT_IP_LENGTH = 45

type Reason = 'invalid' | 'forbidden' | 'rate_limited' | 'unavailable'

const STATUS: Record<Reason, number> = {
  invalid: 401,
  forbidden: 403,
  rate_limited: 429,
  unavailable: 503,
}

function reply(
  body:
    | { ok: true; username: string; displayName: string }
    | { ok: false; reason: Reason },
  status: number,
  headers: Record<string, string> = {},
): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
  })
}

function fail(
  reason: Reason,
  status = STATUS[reason],
  headers: Record<string, string> = {},
): Response {
  return reply({ ok: false, reason }, status, headers)
}

/** Reads at most BODY_LIMIT_BYTES and parses a JSON object. Null for a missing, oversized or non-object body. */
async function readJsonObject(
  request: Request,
): Promise<Record<string, unknown> | null> {
  const declared = request.headers.get('Content-Length')
  if (declared !== null && Number(declared) > BODY_LIMIT_BYTES) return null
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > BODY_LIMIT_BYTES) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

interface Attempt {
  username: string
  password: string
  clientIp: string | undefined
}

/** Field types are checked strictly; clientIp may be absent or null. */
function attemptFrom(body: Record<string, unknown>): Attempt | null {
  const { username, password, clientIp } = body
  if (typeof username !== 'string' || typeof password !== 'string') return null
  if (
    clientIp !== undefined &&
    clientIp !== null &&
    typeof clientIp !== 'string'
  )
    return null
  return {
    username,
    password,
    clientIp: typeof clientIp === 'string' ? clientIp : undefined,
  }
}

/** Rate-limit key for the client address. Anything missing or malformed shares one fixed bucket. */
function clientKey(clientIp: string | undefined): string {
  if (clientIp === undefined || clientIp.length > MAX_CLIENT_IP_LENGTH)
    return 'unknown'
  return /^[0-9A-Fa-f.:]+$/.test(clientIp) && /[.:]/.test(clientIp)
    ? clientIp
    : 'unknown'
}

/** Consumes one client-IP attempt and one username attempt. Returns the refusal reason, or null to continue. */
async function admit(
  env: CmsAdAuthConfig,
  ip: string,
  username: string,
): Promise<Reason | null> {
  const ipLimit = env.LOGIN_IP_LIMIT
  const userLimit = env.LOGIN_USER_LIMIT
  if (
    typeof ipLimit?.limit !== 'function' ||
    typeof userLimit?.limit !== 'function'
  )
    return 'unavailable'
  try {
    if (!(await ipLimit.limit({ key: ip })).success) return 'rate_limited'
    if (!(await userLimit.limit({ key: username })).success)
      return 'rate_limited'
    return null
  } catch {
    // Fail closed: a limiter that cannot answer must not let the login through.
    return 'unavailable'
  }
}

function outcome(result: LdapAuthResult): Response {
  if (result.status === 'ok')
    return reply(
      { ok: true, username: result.username, displayName: result.displayName },
      200,
    )
  return fail(result.status === 'forbidden' ? 'forbidden' : 'invalid')
}

export default {
  async fetch(request: Request, env: CmsAdAuthConfig): Promise<Response> {
    // This Worker has no route and no public URL. It is reached only through the Pages Service
    // Binding, so no caller header is checked here. Its answer is a login verdict, nothing more.
    if (new URL(request.url).pathname !== '/authenticate')
      return fail('invalid', 404)
    if (request.method !== 'POST')
      return fail('invalid', 405, { Allow: 'POST' })
    const body = await readJsonObject(request)
    const attempt = body ? attemptFrom(body) : null
    // Malformed usernames never reach the limiter or the directory.
    if (!attempt || !usernamePattern.test(attempt.username))
      return fail('invalid')
    const config = ldapConfigFrom(env)
    const network = env.AD_NETWORK as unknown as LdapNetwork | undefined
    if (!config || typeof network?.connect !== 'function')
      return fail('unavailable')
    const refused = await admit(
      env,
      clientKey(attempt.clientIp),
      attempt.username.toLowerCase(),
    )
    if (refused) return fail(refused)
    try {
      return outcome(
        await ldapAuthenticate(
          network,
          config,
          attempt.username,
          attempt.password,
        ),
      )
    } catch {
      // Fixed message only: no username, password, server output or error detail.
      console.warn('cms-ad-auth: directory check unavailable')
      return fail('unavailable')
    }
  },
} satisfies ExportedHandler<CmsAdAuthConfig>
