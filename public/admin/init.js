// @ts-check

/**
 * @typedef {{
 *   init: (options: { config: { backend: { branch: string } } }) => void | Promise<void>
 * }} SveltiaCms
 */

/** @type {unknown} */
const cmsCandidate = Reflect.get(globalThis, 'CMS')

/**
 * @param {unknown} value
 * @returns {value is SveltiaCms}
 */
const isSveltiaCms = (value) =>
  typeof value === 'object' &&
  value !== null &&
  'init' in value &&
  typeof value.init === 'function'

if (!isSveltiaCms(cmsCandidate)) {
  throw new Error('Sveltia CMS failed to load.')
}

const cms = cmsCandidate

const SESSION_URL = '/admin/api/github/user'
const LOGIN_URL = '/admin/api/login'
const LOGOUT_URL = '/admin/api/logout'
const SESSION_REQUIRED_STATUS = 401
const MAX_RESPONSE_BYTES = 4 * 1024
const INITIALIZE_FALLBACK_MESSAGE =
  'CMSを開始できませんでした。時間をおいて再度お試しください。解消しない場合は管理者に連絡してください。'
const INITIALIZE_ERROR_MESSAGES = new Map([
  [
    '403:CMS_LOGIN_FORBIDDEN',
    'このアカウントにはCMSの編集権限がありません。CMS管理グループへの所属を管理者に確認してください。',
  ],
  [
    '503:CMS_SESSION_NOT_CONFIGURED',
    'CMSのセッション設定が未完了です。管理者に連絡してください。',
  ],
  [
    '503:CMS_LOGIN_UNAVAILABLE',
    '社内ディレクトリに接続できませんでした。時間をおいて再度お試しください。',
  ],
])
const LOGIN_FALLBACK_MESSAGE =
  'ログインできませんでした。時間をおいて再度お試しください。'
const LOGIN_ERROR_MESSAGES = new Map([
  ['CMS_LOGIN_BAD_REQUEST', '入力内容を確認してください。'],
  ['CMS_LOGIN_INVALID', 'ユーザー名またはパスワードが正しくありません。'],
  ['CMS_LOGIN_FORBIDDEN', 'このアカウントにはCMSの編集権限がありません。'],
  [
    'CMS_LOGIN_RATE_LIMITED',
    '試行回数が多すぎます。1分ほど待ってから再度お試しください。',
  ],
  [
    'CMS_LOGIN_UNAVAILABLE',
    '社内ディレクトリに接続できませんでした。時間をおいて再度お試しください。',
  ],
  [
    'CMS_SESSION_NOT_CONFIGURED',
    'CMSのセッション設定が未完了です。管理者に連絡してください。',
  ],
])

/** Starts the CMS for a signed-in editor, or shows the login form or an error. */
async function start() {
  const response = await fetch(SESSION_URL, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  }).catch(() => null)
  if (!response) {
    renderErrorScreen(INITIALIZE_FALLBACK_MESSAGE)
    return
  }
  if (response.status === SESSION_REQUIRED_STATUS) {
    renderLoginScreen()
    return
  }
  if (!response.ok) {
    renderErrorScreen(await getInitializationErrorMessage(response))
    return
  }
  const user = await response.json().catch(() => null)
  renderPublishNotice()
  renderSessionBar(getUserLabel(user))
  history.replaceState(
    null,
    '',
    `${location.pathname}${location.search}#/signin/${createSigninSentinel()}`,
  )
  await cms.init({ config: { backend: { branch: 'main' } } })
}

function createSigninSentinel() {
  // A UI sentinel only. Server endpoints ignore Authorization and verify the session cookie.
  return btoa(
    JSON.stringify({ token: 'acecore-ad-session', prefs: { language: 'ja' } }),
  )
}

function renderLoginScreen() {
  const card = appendPageCard('Acecore CMS ログイン')
  const description = document.createElement('p')
  description.className = 'cms-login__description'
  description.textContent =
    '社内ADのアカウントでログインします。編集できるのはCMS管理グループ（GP-ACO-ADMIN）のメンバーです。'

  const username = document.createElement('input')
  username.id = 'cms-login-username'
  username.name = 'username'
  username.type = 'text'
  username.className = 'cms-login__input'
  username.autocomplete = 'username'
  username.autocapitalize = 'none'
  username.spellcheck = false
  username.maxLength = 64
  username.required = true

  const password = document.createElement('input')
  password.id = 'cms-login-password'
  password.name = 'password'
  password.type = 'password'
  password.className = 'cms-login__input'
  password.autocomplete = 'current-password'
  password.maxLength = 256
  password.required = true

  const errorText = document.createElement('p')
  errorText.className = 'cms-login__error'
  errorText.setAttribute('role', 'alert')

  const submitButton = document.createElement('button')
  submitButton.type = 'submit'
  submitButton.className = 'cms-login__submit'
  submitButton.textContent = 'ログイン'

  const form = document.createElement('form')
  form.className = 'cms-login__form'
  let submitting = false
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (submitting) return
    submitting = true
    submitButton.disabled = true
    submitButton.textContent = 'ログイン中…'
    errorText.textContent = ''
    void requestLogin(username.value.trim(), password.value).then((message) => {
      if (message === null) return
      password.value = ''
      errorText.textContent = message
      submitButton.disabled = false
      submitButton.textContent = 'ログイン'
      submitting = false
      password.focus()
    })
  })
  form.append(
    createField('ユーザー名', username),
    createField('パスワード', password),
    errorText,
    submitButton,
  )
  card.append(description, form)
}

/**
 * @param {string} username
 * @param {string} password
 * @returns {Promise<string | null>} null when the login succeeded and the page reloads
 */
async function requestLogin(username, password) {
  const response = await fetch(LOGIN_URL, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  }).catch(() => null)
  if (!response) return LOGIN_FALLBACK_MESSAGE
  if (response.ok) {
    location.reload()
    return null
  }
  const code = getErrorCode(await readBoundedJson(response))
  return LOGIN_ERROR_MESSAGES.get(code) || LOGIN_FALLBACK_MESSAGE
}

/**
 * @param {string} labelText
 * @param {HTMLInputElement} input
 */
function createField(labelText, input) {
  const field = document.createElement('div')
  field.className = 'cms-login__field'
  const label = document.createElement('label')
  label.className = 'cms-login__label'
  label.htmlFor = input.id
  label.textContent = labelText
  field.append(label, input)
  return field
}

/** @param {string} title */
function appendPageCard(title) {
  const page = document.createElement('main')
  page.className = 'cms-login'
  const card = document.createElement('section')
  card.className = 'cms-login__card'
  const heading = document.createElement('h1')
  heading.className = 'cms-login__title'
  heading.textContent = title
  card.append(heading)
  page.append(card)
  document.body.append(page)
  return card
}

/** @param {string} message */
function renderErrorScreen(message) {
  const card = appendPageCard('Acecore CMS')
  const errorText = document.createElement('p')
  errorText.className = 'cms-login__error'
  errorText.setAttribute('role', 'alert')
  errorText.textContent = message
  card.append(errorText)
}

/** @param {Response} response */
async function getInitializationErrorMessage(response) {
  const code = getErrorCode(await readBoundedJson(response))
  const message = INITIALIZE_ERROR_MESSAGES.get(response.status + ':' + code)
  if (!message) {
    return INITIALIZE_FALLBACK_MESSAGE + '（HTTP ' + response.status + '）'
  }
  return message + '（HTTP ' + response.status + ' / ' + code + '）'
}

/** @param {any} body */
function getErrorCode(body) {
  return body && typeof body.code === 'string' ? body.code : ''
}

/** @param {unknown} user */
function getUserLabel(user) {
  if (!user || typeof user !== 'object') return ''
  const login = readText(Reflect.get(user, 'login'))
  const name = readText(Reflect.get(user, 'name'))
  if (name && login) return name + '（' + login + '）'
  return name || login
}

/** @param {unknown} value */
function readText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function renderPublishNotice() {
  const notice = document.createElement('aside')
  const noticeTitle = document.createElement('strong')
  const noticeBody = document.createElement('span')
  const noticePolicy = document.createElement('span')
  const noticeClose = document.createElement('button')
  const isPreview = window.location.hostname.endsWith('.pages.dev')

  notice.className = 'cms-publish-notice'
  notice.setAttribute('aria-label', 'CMSの公開方法')
  noticeTitle.textContent = isPreview
    ? 'プレビューでは保存できません'
    : '保存すると自動で公開されます'
  noticeBody.textContent = isPreview
    ? 'コンテンツの編集と公開は本番の /admin/ から行ってください。'
    : 'サイトへの反映には少し時間がかかります。'
  noticePolicy.textContent =
    '記事・キャンペーンは削除できます。著者・タグ・画像は削除できません。'
  noticeClose.className = 'cms-publish-notice__close'
  noticeClose.type = 'button'
  noticeClose.setAttribute('aria-label', '公開方法の案内を閉じる')
  noticeClose.textContent = '×'
  noticeClose.addEventListener('click', () => notice.remove())
  notice.append(noticeTitle, noticeBody, noticePolicy, noticeClose)
  document.body.append(notice)
}

/** @param {string} label */
function renderSessionBar(label) {
  const bar = document.createElement('div')
  bar.className = 'cms-session-bar'
  if (label) {
    const user = document.createElement('span')
    user.className = 'cms-session-bar__user'
    user.textContent = 'ログイン中: ' + label
    bar.append(user)
  }
  const form = document.createElement('form')
  form.method = 'post'
  form.action = LOGOUT_URL
  const logoutButton = document.createElement('button')
  logoutButton.type = 'submit'
  logoutButton.textContent = 'ログアウト'
  form.append(logoutButton)
  bar.append(form)
  document.body.append(bar)
}

/** @param {Response} response */
async function readBoundedJson(response) {
  if (
    !/^application\/json(?:;|$)/i.test(
      response.headers.get('Content-Type')?.trim() || '',
    )
  )
    return null
  const reader = response.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}

void start().catch(() => renderErrorScreen(INITIALIZE_FALLBACK_MESSAGE))
