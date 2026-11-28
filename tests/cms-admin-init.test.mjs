import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'

const source = await readFile(
  new URL('../public/admin/init.js', import.meta.url),
  'utf8',
)

const SESSION_USER = {
  id: 0,
  login: 'taro.yamada',
  name: '山田 太郎',
  email: null,
  avatar_url: '',
  html_url: '',
  type: 'User',
}

const LOGIN_REQUIRED = 'CMS_AUTH_LOGIN_REQUIRED'

function unauthorizedResponse() {
  return Response.json(
    { message: 'login required', code: LOGIN_REQUIRED },
    { status: 401 },
  )
}

function createFakeElement(tagName) {
  return {
    tagName,
    textContent: '',
    attributes: {},
    children: [],
    listeners: {},
    addEventListener(type, listener) {
      this.listeners[type] = listener
    },
    append(...nodes) {
      this.children.push(...nodes)
    },
    focus() {
      this.focused = true
    },
    remove() {
      this.removed = true
    },
    setAttribute(name, value) {
      this.attributes[name] = value
    },
  }
}

async function settle() {
  for (let index = 0; index < 10; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/**
 * Runs public/admin/init.js in a fake DOM. `respond(callIndex, url, init)`
 * returns the Response (or a promise of it) for each fetch call in order.
 */
async function runAdminInit(respond) {
  const appended = []
  const created = []
  const cmsCalls = []
  const fetchCalls = []
  const replaceStateCalls = []
  const state = { reloads: 0 }
  const document = {
    body: {
      append(...nodes) {
        appended.push(...nodes)
      },
    },
    createElement(tagName) {
      const node = createFakeElement(tagName)
      created.push(node)
      return node
    },
  }
  const context = {
    CMS: {
      init: async (options) => {
        // Normalize across the vm realm so deepEqual works on the copy.
        cmsCalls.push(JSON.parse(JSON.stringify(options)))
      },
    },
    Reflect,
    TextDecoder,
    btoa: (value) => Buffer.from(value).toString('base64'),
    document,
    fetch: async (url, init) => {
      const call = fetchCalls.length + 1
      fetchCalls.push({
        url,
        init: { ...init, headers: { ...init?.headers } },
      })
      return respond(call, url, init)
    },
    history: {
      replaceState: (...args) => {
        replaceStateCalls.push(args)
      },
    },
    location: {
      hostname: 'example.test',
      pathname: '/admin/',
      search: '',
      reload: () => {
        state.reloads += 1
      },
    },
    window: { location: { hostname: 'acecore.net' } },
  }
  vm.runInNewContext(source, context)
  await settle()
  return { appended, created, cmsCalls, fetchCalls, replaceStateCalls, state }
}

function findInput(created, name) {
  return created.find((node) => node.tagName === 'input' && node.name === name)
}

function findAlert(created) {
  return created.find((node) => node.attributes.role === 'alert')
}

function findLoginForm(created) {
  return created.find((node) => node.className === 'cms-login__form')
}

function findSubmitButton(created) {
  return created.find(
    (node) => node.tagName === 'button' && node.type === 'submit',
  )
}

function submitForm(created) {
  let prevented = false
  findLoginForm(created).listeners.submit({
    preventDefault() {
      prevented = true
    },
  })
  return () => prevented
}

function fillLoginForm(created, username, password) {
  findInput(created, 'username').value = username
  findInput(created, 'password').value = password
}

/** Every string the page can show or link to, for leak checks. */
function collectOutput({ appended, created }) {
  return [...appended, ...created]
    .flatMap((node) => [
      node.textContent,
      node.action,
      node.href,
      ...Object.values(node.attributes ?? {}),
    ])
    .filter((value) => typeof value === 'string')
    .join('\n')
}

test('401ならログイン画面を出し、CMSは初期化しない', async () => {
  const { appended, created, cmsCalls } = await runAdminInit(() =>
    unauthorizedResponse(),
  )
  assert.deepEqual(cmsCalls, [])
  assert.equal(
    appended.some((node) => node.tagName === 'main'),
    true,
  )
  assert.equal(
    created.find((node) => node.tagName === 'h1').textContent,
    'Acecore CMS ログイン',
  )
  assert.equal(
    created.find(
      (node) =>
        node.tagName === 'p' && node.className === 'cms-login__description',
    ).textContent,
    '社内ADのアカウントでログインします。編集できるのはCMS管理グループ（GP-ACO-ADMIN）のメンバーです。',
  )
  const username = findInput(created, 'username')
  assert.equal(username.autocomplete, 'username')
  assert.equal(username.maxLength, 64)
  assert.equal(username.required, true)
  const password = findInput(created, 'password')
  assert.equal(password.type, 'password')
  assert.equal(password.autocomplete, 'current-password')
  assert.equal(password.maxLength, 256)
  assert.equal(password.required, true)
  assert.equal(findSubmitButton(created).textContent, 'ログイン')
  assert.equal(
    created.some((node) => node.className === 'cms-publish-notice'),
    false,
  )
})

test('ログイン送信は同一originのJSON POSTを行い、成功時に再読み込みする', async () => {
  const { created, fetchCalls, state } = await runAdminInit((call) =>
    call === 1
      ? unauthorizedResponse()
      : Response.json({
          ok: true,
          username: 'taro.yamada',
          displayName: '山田 太郎',
        }),
  )
  fillLoginForm(created, ' taro.yamada ', 'correct-password')
  const wasPrevented = submitForm(created)
  await settle()

  assert.equal(wasPrevented(), true)
  assert.equal(fetchCalls.length, 2)
  assert.equal(fetchCalls[1].url, '/admin/api/login')
  assert.deepEqual(fetchCalls[1].init, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'taro.yamada',
      password: 'correct-password',
    }),
  })
  assert.equal(state.reloads, 1)
})

test('ログイン失敗は固定文言だけを表示し、パスワードを空にして再送信できるようにする', async () => {
  const failures = [
    [
      401,
      'CMS_LOGIN_INVALID',
      'ユーザー名またはパスワードが正しくありません。',
      {},
    ],
    [
      403,
      'CMS_LOGIN_FORBIDDEN',
      'このアカウントにはCMSの編集権限がありません。',
      {},
    ],
    [
      429,
      'CMS_LOGIN_RATE_LIMITED',
      '試行回数が多すぎます。1分ほど待ってから再度お試しください。',
      { 'Retry-After': '60' },
    ],
    [
      503,
      'CMS_LOGIN_UNAVAILABLE',
      '社内ディレクトリに接続できませんでした。時間をおいて再度お試しください。',
      {},
    ],
  ]
  for (const [status, code, expected, headers] of failures) {
    const { created, state } = await runAdminInit((call) =>
      call === 1
        ? unauthorizedResponse()
        : Response.json(
            { message: 'server detail', code },
            { status, headers },
          ),
    )
    fillLoginForm(created, 'taro.yamada', 'wrong-password')
    submitForm(created)
    await settle()

    assert.equal(findAlert(created).textContent, expected, code)
    assert.equal(
      collectOutput({ appended: [], created }).includes('server detail'),
      false,
      code,
    )
    assert.equal(findInput(created, 'password').value, '', code)
    assert.equal(findSubmitButton(created).disabled, false, code)
    assert.equal(findSubmitButton(created).textContent, 'ログイン', code)
    assert.equal(state.reloads, 0, code)
  }
})

test('未知のcodeや本文が過大な失敗は共通文言にする', async () => {
  const failures = [
    Response.json(
      { code: 'CMS_LOGIN_UNKNOWN', message: 'server detail' },
      { status: 400 },
    ),
    new Response('<html>gateway</html>', {
      status: 413,
      headers: { 'Content-Type': 'text/html' },
    }),
  ]
  for (const failure of failures) {
    const { created } = await runAdminInit((call) =>
      call === 1 ? unauthorizedResponse() : failure,
    )
    fillLoginForm(created, 'taro.yamada', 'wrong-password')
    submitForm(created)
    await settle()
    assert.equal(
      findAlert(created).textContent,
      'ログインできませんでした。時間をおいて再度お試しください。',
    )
  }
})

test('送信中の二重送信を防ぎ、ボタンを無効化する', async () => {
  let resolveLogin
  const pendingLogin = new Promise((resolve) => {
    resolveLogin = resolve
  })
  const { created, fetchCalls, state } = await runAdminInit((call) =>
    call === 1 ? unauthorizedResponse() : pendingLogin,
  )
  fillLoginForm(created, 'taro.yamada', 'correct-password')
  submitForm(created)
  submitForm(created)
  await settle()

  assert.equal(fetchCalls.length, 2)
  assert.equal(findSubmitButton(created).disabled, true)

  resolveLogin(Response.json({ ok: true, username: 'taro.yamada' }))
  await settle()
  assert.equal(fetchCalls.length, 2)
  assert.equal(state.reloads, 1)
})

test('401以外の初期化エラーは固定文言で表示し、CMSを開始しない', async () => {
  const failures = [
    [
      403,
      'CMS_LOGIN_FORBIDDEN',
      'このアカウントにはCMSの編集権限がありません。CMS管理グループへの所属を管理者に確認してください。（HTTP 403 / CMS_LOGIN_FORBIDDEN）',
    ],
    [
      503,
      'CMS_SESSION_NOT_CONFIGURED',
      'CMSのセッション設定が未完了です。管理者に連絡してください。（HTTP 503 / CMS_SESSION_NOT_CONFIGURED）',
    ],
    [
      503,
      'CMS_LOGIN_UNAVAILABLE',
      '社内ディレクトリに接続できませんでした。時間をおいて再度お試しください。（HTTP 503 / CMS_LOGIN_UNAVAILABLE）',
    ],
  ]
  for (const [status, code, expected] of failures) {
    const { appended, created, cmsCalls } = await runAdminInit(() =>
      Response.json({ message: 'server detail', code }, { status }),
    )
    assert.equal(findAlert(created).textContent, expected, code)
    assert.equal(
      collectOutput({ appended, created }).includes('server detail'),
      false,
      code,
    )
    assert.equal(findLoginForm(created), undefined)
    assert.deepEqual(cmsCalls, [])
  }
})

test('未知codeと過大なJSON本文は共通案内に制限する', async () => {
  const failures = [
    Response.json(
      { code: 'CMS_AUTH_UNKNOWN', message: 'server detail' },
      { status: 403 },
    ),
    new Response(
      JSON.stringify({
        code: 'CMS_LOGIN_FORBIDDEN',
        padding: 'x'.repeat(4096),
      }),
      {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      },
    ),
  ]
  failures.push(
    Response.json(
      { code: 'CMS_AUTH_IDENTITY_UNAVAILABLE', message: 'server detail' },
      { status: 502 },
    ),
  )
  for (const failure of failures) {
    const { appended, created, cmsCalls } = await runAdminInit(() => failure)
    const status = failure.status
    assert.equal(
      findAlert(created).textContent,
      `CMSを開始できませんでした。時間をおいて再度お試しください。解消しない場合は管理者に連絡してください。（HTTP ${status}）`,
    )
    assert.equal(
      collectOutput({ appended, created }).includes('server detail'),
      false,
    )
    assert.deepEqual(cmsCalls, [])
  }
})

test('通信に失敗した場合も固定の案内を表示する', async () => {
  const { created, cmsCalls } = await runAdminInit(() => {
    throw new TypeError('Failed to fetch')
  })
  assert.equal(
    findAlert(created).textContent,
    'CMSを開始できませんでした。時間をおいて再度お試しください。解消しない場合は管理者に連絡してください。',
  )
  assert.deepEqual(cmsCalls, [])
})

test('初期化成功時は main 設定で1回開始し、サインイン sentinel・公開案内・ログアウトを用意する', async () => {
  const { appended, created, cmsCalls, replaceStateCalls, state } =
    await runAdminInit(() => Response.json(SESSION_USER))

  assert.deepEqual(cmsCalls, [{ config: { backend: { branch: 'main' } } }])
  assert.equal(
    appended.some((node) => node.tagName === 'p' || node.tagName === 'main'),
    false,
  )
  assert.equal(replaceStateCalls.length, 1)
  const hash = replaceStateCalls[0][2]
  assert.equal(hash.startsWith('/admin/#/signin/'), true)
  assert.deepEqual(
    JSON.parse(
      Buffer.from(hash.slice('/admin/#/signin/'.length), 'base64').toString(
        'utf8',
      ),
    ),
    { token: 'acecore-ad-session', prefs: { language: 'ja' } },
  )

  assert.equal(
    created.some((node) => node.className === 'cms-publish-notice'),
    true,
  )
  const bar = created.find((node) => node.className === 'cms-session-bar')
  assert.equal(
    bar.children.find((node) => node.className === 'cms-session-bar__user')
      .textContent,
    'ログイン中: 山田 太郎（taro.yamada）',
  )
  const logoutForm = bar.children.find((node) => node.tagName === 'form')
  assert.equal(logoutForm.method, 'post')
  assert.equal(logoutForm.action, '/admin/api/logout')
  assert.equal(logoutForm.children[0].type, 'submit')
  assert.equal(logoutForm.children[0].textContent, 'ログアウト')
  assert.equal(state.reloads, 0)
})

test('画面の出力と初期化スクリプトにAcecoreIDや旧更新導線の語を残さず、innerHTMLを使わない', async () => {
  const forbidden =
    /AcecoreID|acecore-id|refresh-session|id\.acecore\.net|ログイン情報を更新|Cloudflare|CMS_ACCESS/
  assert.equal(forbidden.test(source), false)
  assert.equal(source.includes('innerHTML'), false)

  const scenarios = [
    () => unauthorizedResponse(),
    () =>
      Response.json(
        { message: 'x', code: 'CMS_LOGIN_FORBIDDEN' },
        { status: 403 },
      ),
    () => Response.json(SESSION_USER),
  ]
  for (const respond of scenarios) {
    const result = await runAdminInit((call) =>
      call === 1 ? respond() : Response.json({ ok: true }),
    )
    assert.equal(forbidden.test(collectOutput(result)), false)
  }
})

test('ログアウトはサーバーのフォーム POST として定義する', async () => {
  const { created } = await runAdminInit(() => Response.json(SESSION_USER))
  const logoutForm = created.find(
    (node) => node.tagName === 'form' && node.action === '/admin/api/logout',
  )
  assert.equal(logoutForm.method, 'post')
})
