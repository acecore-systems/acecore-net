import { getCmsEditor, type CmsSessionEnv } from '../_cms-session.ts'
import { GitHubApiError } from '../_github-api.ts'

export const onRequest: PagesFunction<CloudflareEnv & CmsSessionEnv> = async ({
  request,
  env,
}) => {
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

  try {
    await getCmsEditor(request, env)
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

  return env.CMS_AI.fetch(request)
}
