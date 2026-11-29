import { isCmsUsername } from './_cms-session.ts'
import { GitHubApiError } from './_github-api.ts'

// cms-ai へ渡す AD 編集者の署名ヘッダー。仕様は cms-ai の docs/ad-editor-assertion.md と一致させる。
export const CMS_AI_EDITOR_ASSERTION_HEADER = 'X-Acecore-Cms-Editor-Assertion'
export const CMS_AI_SITE_ID = 'acecore-net'

const ASSERTION_CONTEXT = 'cms-ai-editor-assertion.v1.'
const ASSERTION_VERSION = 1
const ASSERTION_TTL_SECONDS = 60
const ASSERTION_SECRET_MIN_BYTES = 32

export type CmsAiAssertionEnv = {
  CMS_AI_EDITOR_ASSERTION_SECRET?: string
}

export type CmsAiAssertionInput = {
  siteId: string
  username: string
  method: string
  pathAndQuery: string
}

export function assertCmsAiAssertionSecret(env: CmsAiAssertionEnv) {
  const secret = env.CMS_AI_EDITOR_ASSERTION_SECRET

  if (
    typeof secret !== 'string' ||
    new TextEncoder().encode(secret).byteLength < ASSERTION_SECRET_MIN_BYTES
  )
    throw new GitHubApiError(
      'CMS AIの連携設定が不足しています。',
      503,
      'CMS_AI_ASSERTION_NOT_CONFIGURED',
    )
  return secret
}

export async function createCmsAiEditorAssertion(
  secret: string,
  input: CmsAiAssertionInput,
  now = Date.now(),
) {
  if (!isCmsUsername(input.username))
    throw new GitHubApiError(
      'CMSのログイン情報を確認できません。',
      502,
      'CMS_AUTH_IDENTITY_INVALID',
    )

  const issuedAt = Math.floor(now / 1000)
  // キーの順序は cms-ai 側の固定ベクタと一致させる（v, site, sub, m, p, iat, exp）。
  const payload = encodeBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        v: ASSERTION_VERSION,
        site: input.siteId,
        sub: input.username,
        m: input.method.toUpperCase(),
        p: input.pathAndQuery,
        iat: issuedAt,
        exp: issuedAt + ASSERTION_TTL_SECONDS,
      }),
    ),
  )
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(ASSERTION_CONTEXT + payload),
  )

  return payload + '.' + encodeBase64Url(new Uint8Array(signature))
}

function encodeBase64Url(bytes: Uint8Array) {
  let binary = ''

  for (const byte of bytes) binary += String.fromCharCode(byte)

  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
