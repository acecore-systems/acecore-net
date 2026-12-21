import { tick, reply, type Env } from '../admin/api/_publication.ts'
import { CMS_PRODUCTION_HOSTNAME } from '../admin/api/_cms-policy.ts'
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const secret = env.CMS_TICK_SECRET
  if (
    !secret ||
    secret.length < 32 ||
    new URL(request.url).hostname !== CMS_PRODUCTION_HOSTNAME ||
    request.headers.get('Authorization') !== 'Bearer ' + secret
  )
    return reply({}, 404)
  await tick(env)
  return reply({ ok: true })
}
