import { manage, reply, type Env } from './_publication.ts'
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  try {
    return await manage(request, env)
  } catch {
    return reply(
      { message: 'ログインと編集権限、接続状態を確認してください。' },
      403,
    )
  }
}
