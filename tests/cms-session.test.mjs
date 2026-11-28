import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  CMS_SESSION_COOKIE,
  CMS_SESSION_TTL_SECONDS,
  buildSessionCookie,
  clearSessionCookie,
  createCmsSessionValue,
  getCmsEditor,
} from '../functions/admin/api/_cms-session.ts'
import { GitHubApiError } from '../functions/admin/api/_github-api.ts'

const origin = 'https://acecore.net'
const secret = 'test-cms-session-secret-0123456789abcdef'
const env = { CMS_SESSION_SECRET: secret }
const identity = { username: 'taro.yamada', displayName: '山田 太郎' }
const originalConsole = {
  debug: console.debug,
  error: console.error,
  info: console.info,
  log: console.log,
  warn: console.warn,
}

afterEach(() => {
  Object.assign(console, originalConsole)
})

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

// 署名検証を通ったうえで payload の検証だけを試すため、任意の payload に正しい署名を付ける
async function signPayload(key, payload) {
  const encoded = b64url(new TextEncoder().encode(JSON.stringify(payload)))
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      cryptoKey,
      new TextEncoder().encode(encoded),
    ),
  )

  return encoded + '.' + b64url(signature)
}

function validPayload() {
  const iat = Math.floor(Date.now() / 1000)

  return {
    v: 1,
    u: identity.username,
    n: identity.displayName,
    iat,
    exp: iat + CMS_SESSION_TTL_SECONDS,
  }
}

function cookieRequest(value, { method = 'GET', headers = {}, host } = {}) {
  const cookie =
    value === null ? {} : { Cookie: `${CMS_SESSION_COOKIE}=${value}` }

  return new Request(`${host ?? origin}/admin/api/github/user`, {
    method,
    headers: { ...cookie, ...headers },
  })
}

async function assertGitHubError(promise, { status, code }) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof GitHubApiError)
    assert.equal(error.status, status)
    if (code !== undefined) assert.equal(error.code, code)
    return true
  })
}

function recordConsole() {
  const calls = []

  for (const method of ['debug', 'error', 'info', 'log', 'warn'])
    console[method] = (...args) => calls.push([method, args])

  return calls
}

test('発行したセッションは同じ秘密で検証でき、CMS編集者の形で返る', async () => {
  const token = await createCmsSessionValue(env, identity)
  const { user } = await getCmsEditor(cookieRequest(token), env)

  assert.deepEqual(user, {
    id: 0,
    login: 'taro.yamada',
    name: '山田 太郎',
    email: null,
    avatar_url: '',
    html_url: '',
    type: 'User',
  })
})

test('ほかのCookieが混在しても対象のセッションだけを読む', async () => {
  const token = await createCmsSessionValue(env, identity)
  const request = new Request(origin + '/admin/api/github/user', {
    headers: { Cookie: `theme=dark; ${CMS_SESSION_COOKIE}=${token}; a=b` },
  })
  const { user } = await getCmsEditor(request, env)

  assert.equal(user.login, 'taro.yamada')
})

test('payloadまたは署名が1文字でも変わったセッションは拒否する', async () => {
  const token = await createCmsSessionValue(env, identity)
  const [payload, signature] = token.split('.')
  const flippedPayload =
    (payload[0] === 'A' ? 'B' : 'A') + payload.slice(1) + '.' + signature
  const flippedSignature =
    payload +
    '.' +
    signature.slice(0, 10) +
    (signature[10] === 'A' ? 'B' : 'A') +
    signature.slice(11)

  for (const value of [flippedPayload, flippedSignature])
    await assertGitHubError(getCmsEditor(cookieRequest(value), env), {
      status: 401,
      code: 'CMS_AUTH_LOGIN_REQUIRED',
    })
})

test('別の秘密で署名されたセッションは拒否する', async () => {
  const token = await createCmsSessionValue(
    { CMS_SESSION_SECRET: 'another-cms-session-secret-0123456789' },
    identity,
  )

  await assertGitHubError(getCmsEditor(cookieRequest(token), env), {
    status: 401,
    code: 'CMS_AUTH_LOGIN_REQUIRED',
  })
})

test('期限切れと発行時刻が未来のセッションは拒否し、許容範囲内の時刻のずれは受け入れる', async () => {
  const expired = await createCmsSessionValue(
    env,
    identity,
    Date.now() - (CMS_SESSION_TTL_SECONDS + 120) * 1000,
  )
  const future = await createCmsSessionValue(
    env,
    identity,
    Date.now() + 120 * 1000,
  )
  const slightlyFuture = await createCmsSessionValue(
    env,
    identity,
    Date.now() + 30 * 1000,
  )

  await assertGitHubError(getCmsEditor(cookieRequest(expired), env), {
    status: 401,
    code: 'CMS_AUTH_LOGIN_REQUIRED',
  })
  await assertGitHubError(getCmsEditor(cookieRequest(future), env), {
    status: 401,
    code: 'CMS_AUTH_LOGIN_REQUIRED',
  })
  const { user } = await getCmsEditor(cookieRequest(slightlyFuture), env)

  assert.equal(user.login, 'taro.yamada')
})

test('署名は正しくても payload の形式が不正なら拒否する', async () => {
  const base = validPayload()
  const withoutDisplayName = { ...base }
  delete withoutDisplayName.n
  const invalidPayloads = [
    { ...base, v: 2 },
    { ...base, extra: 'x' },
    { ...base, u: 'taro yamada' },
    { ...base, u: 'a'.repeat(65) },
    { ...base, u: '' },
    { ...base, n: '' },
    { ...base, n: 'a\nb' },
    { ...base, n: 'a'.repeat(129) },
    { ...base, n: 42 },
    { ...base, iat: 'now' },
    { ...base, exp: base.iat + CMS_SESSION_TTL_SECONDS + 1 },
    withoutDisplayName,
    [1, 2, 3],
  ]

  for (const payload of invalidPayloads) {
    const value = await signPayload(secret, payload)

    await assertGitHubError(getCmsEditor(cookieRequest(value), env), {
      status: 401,
      code: 'CMS_AUTH_LOGIN_REQUIRED',
    })
  }

  // 同じ形の正しい payload は受け入れる（上の失敗が形式だけによることの対照）
  const value = await signPayload(secret, validPayload())
  const { user } = await getCmsEditor(cookieRequest(value), env)

  assert.equal(user.login, 'taro.yamada')
})

test('Cookie値の形式が不正なら拒否する', async () => {
  for (const value of [
    '',
    'abc',
    'a.b.c',
    'a.!!',
    'a.',
    `${'a'.repeat(4)}.abc`,
  ])
    await assertGitHubError(getCmsEditor(cookieRequest(value), env), {
      status: 401,
      code: 'CMS_AUTH_LOGIN_REQUIRED',
    })
})

test('秘密が未設定または32バイト未満なら503で拒否し、UTF-8バイト数で判定する', async () => {
  const token = await createCmsSessionValue(env, identity)

  for (const badEnv of [
    {},
    { CMS_SESSION_SECRET: 'x'.repeat(31) },
    { CMS_SESSION_SECRET: 'あ'.repeat(10) },
  ]) {
    await assertGitHubError(getCmsEditor(cookieRequest(token), badEnv), {
      status: 503,
      code: 'CMS_SESSION_NOT_CONFIGURED',
    })
    await assertGitHubError(createCmsSessionValue(badEnv, identity), {
      status: 503,
      code: 'CMS_SESSION_NOT_CONFIGURED',
    })
  }

  // 秘密の検証は Cookie の有無より先に行う
  await assertGitHubError(getCmsEditor(cookieRequest(null), {}), {
    status: 503,
    code: 'CMS_SESSION_NOT_CONFIGURED',
  })

  const exactly32Bytes = 'a'.repeat(32)
  const multiByte = 'あ'.repeat(11)

  for (const key of [exactly32Bytes, multiByte]) {
    const value = await createCmsSessionValue(
      { CMS_SESSION_SECRET: key },
      identity,
    )
    const { user } = await getCmsEditor(cookieRequest(value), {
      CMS_SESSION_SECRET: key,
    })

    assert.equal(user.login, 'taro.yamada')
  }
})

test('Cookieがない・別名だけ・同名が複数・過大な場合は401で拒否する', async () => {
  const token = await createCmsSessionValue(env, identity)
  const cookieName = CMS_SESSION_COOKIE
  const requests = [
    cookieRequest(null),
    new Request(origin + '/admin/api/github/user', {
      headers: { Cookie: `other=${token}` },
    }),
    new Request(origin + '/admin/api/github/user', {
      headers: { Cookie: `${cookieName}=${token}; ${cookieName}=${token}` },
    }),
    cookieRequest('a'.repeat(4097)),
    cookieRequest(''),
  ]

  for (const request of requests)
    await assertGitHubError(getCmsEditor(request, env), {
      status: 401,
      code: 'CMS_AUTH_LOGIN_REQUIRED',
    })
})

test('本番ホスト以外からのアクセスは403で拒否する', async () => {
  const token = await createCmsSessionValue(env, identity)

  for (const host of [
    'https://acecore-net.pages.dev',
    'http://acecore.net',
    'https://localhost:8788',
  ])
    await assertGitHubError(getCmsEditor(cookieRequest(token, { host }), env), {
      status: 403,
    })
})

test('POSTは同一originのOriginとSec-Fetch-Siteだけを許可する', async () => {
  const token = await createCmsSessionValue(env, identity)
  const rejected = [
    {},
    { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'same-origin' },
    { Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
    { Origin: origin, 'Sec-Fetch-Site': 'same-site' },
  ]

  for (const headers of rejected)
    await assertGitHubError(
      getCmsEditor(cookieRequest(token, { method: 'POST', headers }), env),
      { status: 403 },
    )

  const { user } = await getCmsEditor(
    cookieRequest(token, {
      method: 'POST',
      headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
    }),
    env,
  )

  assert.equal(user.login, 'taro.yamada')
})

test('Cookieの属性は__Host-の条件を満たし、削除Cookieも同じ属性を持つ', () => {
  assert.equal(CMS_SESSION_COOKIE, '__Host-acecore-cms-session')
  assert.equal(CMS_SESSION_TTL_SECONDS, 8 * 60 * 60)

  const set = buildSessionCookie('v.s')

  assert.equal(
    set,
    `${CMS_SESSION_COOKIE}=v.s; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict`,
  )
  assert.doesNotMatch(set, /Domain=/i)
  assert.equal(
    clearSessionCookie(),
    `${CMS_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
  )
  assert.doesNotMatch(clearSessionCookie(), /Domain=/i)
})

test('不正な利用者名や表示名からはセッションを発行しない', async () => {
  for (const bad of [
    { username: 'taro/yamada', displayName: '山田' },
    { username: 'taro', displayName: 'a\u0007b' },
    { username: 'taro', displayName: '' },
  ])
    await assertGitHubError(createCmsSessionValue(env, bad), {
      status: 502,
      code: 'CMS_AUTH_IDENTITY_INVALID',
    })
})

test('秘密とCookie値はconsoleにもエラーメッセージにも出ない', async () => {
  const calls = recordConsole()
  const token = await createCmsSessionValue(env, identity)
  const tampered = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA')
  const failures = [
    () => getCmsEditor(cookieRequest(tampered), env),
    () => getCmsEditor(cookieRequest(token), { CMS_SESSION_SECRET: 'short' }),
    () =>
      getCmsEditor(
        cookieRequest(token, { host: 'https://preview.pages.dev' }),
        env,
      ),
  ]

  for (const failure of failures) {
    const error = await failure().then(
      () => null,
      (caught) => caught,
    )

    assert.ok(error instanceof GitHubApiError)
    assert.ok(!error.message.includes(secret))
    assert.ok(!error.message.includes(token))
  }

  await createCmsSessionValue(env, identity)

  assert.deepEqual(calls, [])
})
