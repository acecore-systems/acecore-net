export default {
  async scheduled(_event, env) {
    if (!env.CMS_TICK_SECRET || env.CMS_TICK_SECRET.length < 32)
      throw Error('CMS_TICK_SECRET is missing')
    const response = await fetch(env.SITE + '/api/cms-tick', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + env.CMS_TICK_SECRET },
      redirect: 'manual',
    })
    if (!response.ok || !(await response.json()).ok)
      throw Error('CMS tick failed: ' + response.status)
  },
}
