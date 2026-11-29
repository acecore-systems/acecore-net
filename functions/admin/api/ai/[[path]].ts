import { getCmsEditor, type CmsSessionEnv } from '../_cms-session.ts'
import {
  assertCmsAiAssertionSecret,
  CMS_AI_EDITOR_ASSERTION_HEADER,
  CMS_AI_SITE_ID,
  createCmsAiEditorAssertion,
  type CmsAiAssertionEnv,
} from '../_cms-ai-assertion.ts'
import { GitHubApiError } from '../_github-api.ts'

export const onRequest: PagesFunction<
  CloudflareEnv & CmsSessionEnv & CmsAiAssertionEnv
> = async ({ request, env }) => {
  if (!env.CMS_AI) {
    return new Response(
      JSON.stringify({ message: 'CMS AIのService Bindingが未設定です。' }),
      {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json; charset=utf-8',
        },
        status: 503,
      },
    )
  }

  let headers: Headers

  try {
    const { user } = await getCmsEditor(request, env)
    const secret = assertCmsAiAssertionSecret(env)
    const url = new URL(request.url)

    // cms-ai へ CMS セッションの Cookie は渡さず、編集者は署名ヘッダーだけで伝える。
    // クライアントが送った同名の署名ヘッダーは、ここで必ず置き換える。
    headers = new Headers(request.headers)
    headers.delete('Cookie')
    headers.set(
      CMS_AI_EDITOR_ASSERTION_HEADER,
      await createCmsAiEditorAssertion(secret, {
        siteId: CMS_AI_SITE_ID,
        username: user.login,
        method: request.method,
        pathAndQuery: url.pathname + url.search,
      }),
    )
  } catch (error) {
    if (!(error instanceof GitHubApiError)) throw error

    return new Response(
      JSON.stringify(
        error.code
          ? { message: error.message, code: error.code }
          : { message: error.message },
      ),
      {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json; charset=utf-8',
        },
        status: error.status,
      },
    )
  }

  return env.CMS_AI.fetch(new Request(request, { headers }))
}
