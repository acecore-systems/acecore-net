import { assertCmsOrigin, clearSessionCookie } from './_cms-session.ts'
import { GitHubApiError } from './_github-api.ts'

export const onRequest: PagesFunction = async ({ request }) => {
  if (request.method !== 'POST')
    return json({ message: 'Method not allowed' }, 405, { Allow: 'POST' })

  try {
    assertCmsOrigin(request)
  } catch (error) {
    if (!(error instanceof GitHubApiError)) throw error

    return json({ message: error.message }, error.status)
  }

  return new Response(null, {
    status: 303,
    headers: {
      Location: '/admin/',
      'Cache-Control': 'no-store',
      'Set-Cookie': clearSessionCookie(),
    },
  })
}

function json(data: unknown, status: number, headers?: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  })
}
