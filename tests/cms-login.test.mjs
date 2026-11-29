import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  CMS_SESSION_COOKIE,
  clearSessionCookie,
  getCmsEditor,
} from '../functions/admin/api/_cms-session.ts'
import { onRequest as handleLogin } from '../functions/admin/api/login.ts'
import { onRequest as handleLogout } from '../functions/admin/api/logout.ts'

const origin = 'https://acecore.net'
const loginUrl = origin + '/admin/api/login'
const logoutUrl = origin + '/admin/api/logout'
const secret = 'test-cms-login-secret-0123456789abcdefgh'
const password = 'Pa55-w0rd-probe-LOGIN'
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

function recordConsole() {
  const calls = []

  for (const method of ['debug', 'error', 'info', 'log', 'warn'])
    console[method] = (...args) => calls.push([method, args])

  return calls
}

// result が Error なら fetch が失敗し、関数なら返す Response を組み立てる
function makeAuth(result) {
  const auth = {
    calls: [],
    fetch: async (url, init) => {
      auth.calls.push({ url, init })

      if (result instanceof Error) throw result
      if (typeof result === 'function') return result()

      return new Response(
        typeof result === 'string' ? result : JSON.stringify(result),
        { headers: { 'Content-Type': 'application/json' } },
      )
    },
  }

  return auth
}

function makeEnv(
  auth = makeAuth({ ok: false, reason: 'invalid' }),
  overrides = {},
) {
  return { CMS_SESSION_SECRET: secret, CMS_AUTH: auth, ...overrides }
}

function defaultHeaders() {
  return { Origin: origin, 'Sec-Fetch-Site': 'same-origin' }
}

function loginRequest({
  host = origin,
  method = 'POST',
  headers = defaultHeaders(),
  contentType = 'application/json',
  body = { username: 'taro.yamada', password },
  rawBody,
} = {}) {
  const requestHeaders = { ...headers }

  if (contentType !== null) requestHeaders['Content-Type'] = contentType

  const init = { method, headers: requestHeaders }

  if (method !== 'GET' && method !== 'HEAD')
    init.body = rawBody ?? JSON.stringify(body)

  return new Request(host + '/admin/api/login', init)
}

async function assertLoginError(response, { status, code, message }) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.match(response.headers.get('Content-Type'), /^application\/json/)
  assert.equal(response.headers.get('Set-Cookie'), null)

  const data = await response.json()

  assert.equal(data.code, code)
  if (message !== undefined) assert.equal(data.message, message)
  assert.ok(!JSON.stringify(data).includes(password))
}

test('ログインはPOST以外を405で拒否する', async () => {
  const auth = makeAuth({ ok: false, reason: 'invalid' })
  const response = await handleLogin({
    request: new Request(loginUrl, {
      method: 'GET',
      headers: defaultHeaders(),
    }),
    env: makeEnv(auth),
  })

  assert.equal(response.status, 405)
  assert.equal(response.headers.get('Allow'), 'POST')
  assert.equal(auth.calls.length, 0)
})

test('ログインは同一origin以外のPOSTを403で拒否し、ADへ問い合わせない', async () => {
  const rejected = [
    { host: origin, headers: {} },
    {
      host: origin,
      headers: {
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'same-origin',
      },
    },
    {
      host: origin,
      headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
    },
    {
      host: origin,
      headers: { Origin: origin, 'Sec-Fetch-Site': 'same-site' },
    },
    {
      host: 'https://acecore-net.pages.dev',
      headers: {
        Origin: 'https://acecore-net.pages.dev',
        'Sec-Fetch-Site': 'same-origin',
      },
    },
  ]

  for (const options of rejected) {
    const auth = makeAuth({
      ok: true,
      username: 'taro.yamada',
      displayName: '山田',
    })
    const response = await handleLogin({
      request: loginRequest(options),
      env: makeEnv(auth),
    })

    assert.equal(response.status, 403)
    assert.equal(response.headers.get('Set-Cookie'), null)
    assert.equal(auth.calls.length, 0)
  }
})

test('ログインはJSON以外の本文型を415で拒否する', async () => {
  const auth = makeAuth({ ok: false, reason: 'invalid' })

  for (const contentType of [
    'text/plain',
    'application/x-www-form-urlencoded',
    null,
  ]) {
    const response = await handleLogin({
      request: loginRequest({ contentType }),
      env: makeEnv(auth),
    })

    await assertLoginError(response, {
      status: 415,
      code: 'CMS_LOGIN_UNSUPPORTED_MEDIA_TYPE',
    })
  }

  assert.equal(auth.calls.length, 0)
})

test('ログインは4 KiBを超える本文を413で拒否し、不正なJSONや入力を400で拒否する', async () => {
  const auth = makeAuth({ ok: false, reason: 'invalid' })
  const tooLarge = await handleLogin({
    request: loginRequest({
      rawBody: JSON.stringify({
        username: 'taro.yamada',
        password: 'p'.repeat(4500),
      }),
    }),
    env: makeEnv(auth),
  })

  await assertLoginError(tooLarge, {
    status: 413,
    code: 'CMS_LOGIN_BODY_TOO_LARGE',
  })

  const invalidBodies = [
    'not json',
    '',
    JSON.stringify([]),
    JSON.stringify(null),
    JSON.stringify({ username: 'taro.yamada', password: '' }),
    JSON.stringify({ username: 'taro.yamada', password: 'p'.repeat(257) }),
    JSON.stringify({ username: 'taro yamada', password }),
    JSON.stringify({ username: 'a'.repeat(65), password }),
    JSON.stringify({ username: 'taro.yamada' }),
    JSON.stringify({ username: 'taro.yamada', password: 123 }),
    JSON.stringify({ username: 'taro.yamada', password, extra: 1 }),
  ]

  for (const rawBody of invalidBodies) {
    const response = await handleLogin({
      request: loginRequest({ rawBody }),
      env: makeEnv(auth),
    })

    await assertLoginError(response, {
      status: 400,
      code: 'CMS_LOGIN_BAD_REQUEST',
    })
  }

  assert.equal(auth.calls.length, 0)

  // 境界の256文字は受け入れてADへ渡す
  const boundary = makeAuth({ ok: false, reason: 'invalid' })
  const response = await handleLogin({
    request: loginRequest({
      body: { username: 'taro.yamada', password: 'p'.repeat(256) },
    }),
    env: makeEnv(boundary),
  })

  assert.equal(response.status, 401)
  assert.equal(boundary.calls.length, 1)
})

test('ADの拒否理由をHTTP応答とエラーコードへ対応づける', async () => {
  const cases = [
    {
      worker: { ok: false, reason: 'invalid' },
      status: 401,
      code: 'CMS_LOGIN_INVALID',
      message: 'ユーザー名またはパスワードが正しくありません。',
      retryAfter: null,
    },
    {
      worker: { ok: false, reason: 'forbidden' },
      status: 403,
      code: 'CMS_LOGIN_FORBIDDEN',
      message: 'このアカウントにはCMSの編集権限がありません。',
      retryAfter: null,
    },
    {
      worker: { ok: false, reason: 'rate_limited' },
      status: 429,
      code: 'CMS_LOGIN_RATE_LIMITED',
      message:
        '試行回数が上限に達しました。しばらくしてからやり直してください。',
      retryAfter: '60',
    },
    {
      worker: { ok: false, reason: 'unavailable' },
      status: 503,
      code: 'CMS_LOGIN_UNAVAILABLE',
      message:
        'ディレクトリサービスに接続できません。時間をおいてやり直してください。',
      retryAfter: null,
    },
  ]

  for (const { worker, retryAfter, ...expected } of cases) {
    const auth = makeAuth(worker)
    const response = await handleLogin({
      request: loginRequest(),
      env: makeEnv(auth),
    })

    await assertLoginError(response, expected)
    assert.equal(response.headers.get('Retry-After'), retryAfter)
    assert.equal(auth.calls.length, 1)
  }
})

test('ADが例外・タイムアウト・不正な応答を返したら503で、Cookieは発行しない', async () => {
  const failures = [
    new Error('network down'),
    new DOMException('timed out', 'TimeoutError'),
    'oops',
    'null',
    { ok: true, username: 'taro.yamada' },
    { ok: true, username: 'taro yamada', displayName: '山田' },
    { ok: true, username: 'taro.yamada', displayName: 'a\u0007b' },
    { ok: false, reason: 'weird' },
    { ok: 'yes', username: 'taro.yamada', displayName: '山田' },
    () =>
      new Response(
        JSON.stringify({ ok: false, reason: 'invalid', pad: 'x'.repeat(5000) }),
      ),
  ]

  for (const failure of failures) {
    const response = await handleLogin({
      request: loginRequest(),
      env: makeEnv(makeAuth(failure)),
    })

    await assertLoginError(response, {
      status: 503,
      code: 'CMS_LOGIN_UNAVAILABLE',
      message:
        'ディレクトリサービスに接続できません。時間をおいてやり直してください。',
    })
  }
})

test('ADへ渡すのはパスワードを含む認証要求だけで、クライアントIPを添え、応答とログには出さない', async () => {
  const calls = recordConsole()
  const auth = makeAuth({ ok: false, reason: 'invalid' })
  const response = await handleLogin({
    request: loginRequest({
      headers: {
        ...defaultHeaders(),
        'CF-Connecting-IP': '203.0.113.7',
      },
    }),
    env: makeEnv(auth),
  })
  const [call] = auth.calls

  assert.equal(call.url, 'https://cms-ad-auth.internal/authenticate')
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.headers['Content-Type'], 'application/json')
  assert.ok(call.init.signal instanceof AbortSignal)
  assert.deepEqual(JSON.parse(call.init.body), {
    username: 'taro.yamada',
    password,
    clientIp: '203.0.113.7',
  })
  assert.ok(!(await response.text()).includes(password))
  assert.ok(!JSON.stringify([...response.headers]).includes(password))
  assert.deepEqual(calls, [])

  const withoutIp = makeAuth({ ok: false, reason: 'invalid' })

  await handleLogin({
    request: loginRequest(),
    env: makeEnv(withoutIp),
  })

  assert.equal(
    Object.hasOwn(JSON.parse(withoutIp.calls[0].init.body), 'clientIp'),
    false,
  )
})

test('CMS_AUTH・秘密が未設定なら503で拒否し、秘密の不足はADへ問い合わせる前に検出する', async () => {
  const auth = makeAuth({
    ok: true,
    username: 'taro.yamada',
    displayName: '山田',
  })

  const noAuth = await handleLogin({
    request: loginRequest(),
    env: makeEnv(undefined, { CMS_AUTH: undefined }),
  })

  await assertLoginError(noAuth, {
    status: 503,
    code: 'CMS_LOGIN_UNAVAILABLE',
  })

  for (const overrides of [
    { CMS_SESSION_SECRET: undefined },
    { CMS_SESSION_SECRET: 'x'.repeat(31) },
  ]) {
    const response = await handleLogin({
      request: loginRequest(),
      env: makeEnv(auth, overrides),
    })

    await assertLoginError(response, {
      status: 503,
      code: 'CMS_SESSION_NOT_CONFIGURED',
    })
  }

  assert.equal(auth.calls.length, 0)
})

test('ADが別のユーザー名を返した場合はCookieを発行しない', async () => {
  const auth = makeAuth({
    ok: true,
    username: 'hanako.yamada',
    displayName: '山田 花子',
  })
  const response = await handleLogin({
    request: loginRequest(),
    env: makeEnv(auth),
  })

  await assertLoginError(response, {
    status: 503,
    code: 'CMS_LOGIN_UNAVAILABLE',
  })
})

test('認証成功時はセッションCookieを発行し、CMS編集者として検証できる', async () => {
  const auth = makeAuth({
    ok: true,
    username: 'Taro.Yamada',
    displayName: '山田 太郎',
  })
  const response = await handleLogin({
    request: loginRequest({ contentType: 'application/json; charset=utf-8' }),
    env: makeEnv(auth),
  })

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await response.clone().json(), {
    ok: true,
    username: 'Taro.Yamada',
    displayName: '山田 太郎',
  })

  const setCookie = response.headers.get('Set-Cookie')

  assert.match(
    setCookie,
    new RegExp(
      `^${CMS_SESSION_COOKIE}=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict$`,
    ),
  )
  assert.ok(!setCookie.includes(password))

  const cookie = setCookie.split(';')[0]
  const { user } = await getCmsEditor(
    new Request(origin + '/admin/api/github/user', {
      headers: { Cookie: cookie },
    }),
    makeEnv(),
  )

  assert.equal(user.login, 'Taro.Yamada')
  assert.equal(user.name, '山田 太郎')
})

test('ログアウトはPOST以外を405で拒否する', async () => {
  const response = await handleLogout({
    request: new Request(logoutUrl, {
      method: 'GET',
      headers: defaultHeaders(),
    }),
  })

  assert.equal(response.status, 405)
  assert.equal(response.headers.get('Allow'), 'POST')
})

test('ログアウトは同一origin POSTだけを受け付け、Cookieを失効させる', async () => {
  const rejected = [
    {},
    { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'same-origin' },
    { Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
  ]

  for (const headers of rejected) {
    const response = await handleLogout({
      request: new Request(logoutUrl, { method: 'POST', headers }),
    })

    assert.equal(response.status, 403)
    assert.equal(response.headers.get('Set-Cookie'), null)
  }

  const response = await handleLogout({
    request: new Request(logoutUrl, {
      method: 'POST',
      headers: defaultHeaders(),
    }),
  })

  assert.equal(response.status, 303)
  assert.equal(response.headers.get('Location'), '/admin/')
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.equal(
    response.headers.get('Set-Cookie'),
    `${CMS_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
  )
  assert.equal(response.headers.get('Set-Cookie'), clearSessionCookie())
})

test('ログアウトは本番以外のhostを403で拒否する', async () => {
  const response = await handleLogout({
    request: new Request('https://acecore-net.pages.dev/admin/api/logout', {
      method: 'POST',
      headers: {
        Origin: 'https://acecore-net.pages.dev',
        'Sec-Fetch-Site': 'same-origin',
      },
    }),
  })

  assert.equal(response.status, 403)
  assert.equal(response.headers.get('Set-Cookie'), null)
})
