// Public excerpts from the Systems CMS, performance and translation guides.
// Never accept a custom prompt, log a receipt or create an article/PR.
import { setTimeout as delay } from 'node:timers/promises'
const url = 'https://api.meta.ai/v1/responses'
const model = 'muse-ember-1.1'
const key = process.env.META_TRANSLATION_API_KEY
if (!key || process.env.GITHUB_RUN_ATTEMPT !== '1')
  throw Error('Missing key or repeated run')
const samples = [
  '相談前に[導入ガイド](/guide/)で進め方を確認し、現在の構成や制約を添えてください。',
  'ブラウザーのネットワークタブで、検索を開いたときの `pagefind-entry.json` と、検索語を入力した後に取得した索引の `Cache-Control` を見比べます。',
  'たとえば「12月3日」が「3月12日」になっていれば、訳文を直してからHTMLを生成し直します。',
]
const string = { type: 'string' }
const item = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'text'],
  properties: { id: string, text: string },
}
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['translations'],
  properties: { translations: { type: 'array', items: item } },
}
async function call(method, path, body) {
  const res = await fetch(url + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    body: body && JSON.stringify(body),
  })
  if (!res.ok) {
    const e = await res.json().catch(() => ({}))
    const p = e.error?.param
    throw Error(
      'Meta ' +
        method +
        ' HTTP ' +
        res.status +
        (/^[a-z_.]{1,48}$/i.test(p || '') ? ' field ' + p : ''),
    )
  }
  if (method !== 'DELETE') return res.json()
}
let count = 0,
  spent = 0
for (const locale of ['en', 'zh-cn', 'ko', 'de', 'es', 'fr', 'pt', 'ru']) {
  const metadata = { probe: 'public_translation', locale }
  const input = JSON.stringify({
    targetLocale: locale,
    entries: samples.map((source, i) => ({ id: String(i), source })),
  })
  const r = await call('POST', '', {
    model,
    background: true,
    store: true,
    reasoning: { effort: 'max' },
    max_output_tokens: 8192,
    metadata,
    input,
    instructions:
      'Translate each Japanese entry into targetLocale. Preserve ids, order, dates, HTML, Markdown link destinations and inline code exactly. Use natural prose and unambiguous dates.',
    text: {
      format: {
        type: 'json_schema',
        name: 'translations',
        strict: true,
        schema,
      },
    },
  })
  if (!/^resp_[a-zA-Z0-9_-]{1,180}$/.test(r.id) || r.background !== true)
    throw Error('Unexpected receipt')
  const path = '/' + r.id
  let done = false
  for (let j = 0; j < 40; j++) {
    await delay(1500)
    const o = await call('GET', path)
    if (['queued', 'in_progress'].includes(o.status)) continue
    if (
      o.status !== 'completed' ||
      o.id !== r.id ||
      o.model !== model ||
      o.metadata?.locale !== locale ||
      o.metadata?.probe !== metadata.probe
    )
      throw Error('Response verification failed')
    const { input_tokens: it, output_tokens: ot } = o.usage
    if (!Number.isSafeInteger(it) || !Number.isSafeInteger(ot))
      throw Error('Invalid usage')
    spent += it * 0.07 + ot * 0.35
    const data = JSON.parse(
      o.output.find((x) => x.type === 'message').content[0].text,
    ).translations
    const valid =
      data.length === 3 &&
      data.every(
        (v, i) =>
          v.id === String(i) && v.text.trim() && !/[ぁ-ゖ]/u.test(v.text),
      ) &&
      data[0].text.includes('](/guide/)') &&
      ['`pagefind-entry.json`', '`Cache-Control`'].every((x) =>
        data[1].text.includes(x),
      ) &&
      data[2].text.includes('HTML')
    console.log(
      'probe-result ' +
        JSON.stringify({
          locale,
          valid,
          it,
          ot,
          dates: data[2]?.text?.slice(0, 220),
        }),
    )
    await call('DELETE', path)
    done = true
    if (valid) count++
    break
  }
  if (!done) throw Error('Polling timed out. Do not resubmit.')
  if (spent > 25000) throw Error('Probe budget reached')
}
console.log('probe-total ' + count + '/8 USD ' + (spent / 1e6).toFixed(6))
if (count !== 8) throw Error('Inspect probe results')
