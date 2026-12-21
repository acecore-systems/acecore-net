// Read only pinned public files. No raw prompts, model output or receipts in logs.
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
const sources = [
  [
    'acecore-net',
    '698deb5de1aea0307c012326fc6ac77d493be4ef',
    'blog',
    'community-and-education',
    19,
    '48a005b734ad63e4c82f891cc6f33e474393e7a2252c1be59825a1d920433c7b',
  ],
  [
    'acecore-systems',
    '15aaa2886ce63c11c8001127d3049f171a541842',
    'insights',
    'cloudflare-vectorize-safe-implementation',
    16,
    '2a6d85da6ac7de88d0038e5ad21c46cd4c87a87c2025f20bb958d60a6d7ca10d',
  ],
  [
    'aceserver-portal',
    '1efe25e8cd2a1eaa988bcf69d4333742d5fcef4d',
    'stories',
    'minecraft-play-with-friends',
    14,
    'f810c11725560d75a020908a7347bd60fda22ba01f7e7f9453cd35f6cf8d9c89',
  ],
]
const locales = ['en', 'zh-cn', 'ko', 'de', 'es', 'fr', 'pt', 'ru']
const maxInput = 12000,
  maxOutput = 32768
const amount = (i, o) => (0.07 * i + 0.35 * o) / 1e6
const digest = (s) => createHash('sha256').update(s).digest('hex')
const tokens = (s) =>
  s.match(/\]\([^\n)]+\)|`[^`\n]+`|^#{1,6} |^\d+\. /gm) || []

function check(ok, code) {
  if (!ok) throw new Error(code)
}
async function prepare() {
  const jobs = []
  for (const [repo, sha, folder, slug, n, hash] of sources) {
    const url =
      'https://raw.githubusercontent.com/acecore-systems/' +
      repo +
      '/' +
      sha +
      '/src/content/' +
      folder +
      '/' +
      slug +
      '.md'
    const result = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    })
    check(result.ok, 'source_unavailable')
    const text = await result.text()
    check(digest(text) === hash, 'source_modified')
    const original = text
      .replaceAll('\r\n', '\n')
      .replace(/^---\n[\s\S]*?\n---\n/, '')
      .trim()
      .split('\n\n')
      .slice(0, n)
    check(original.length === n, 'source_short')
    const entries = original.map((text, i) => ({ id: String(i), text }))
    for (const locale of locales)
      for (const effort of ['low', 'max']) {
        const request = {
          model: 'muse-ember-1.1',
          reasoning: { effort },
          background: true,
          store: true,
          max_output_tokens: maxOutput,
          instructions:
            'Translate the Japanese Markdown paragraphs to the requested locale. Keep every id and order, link destination, code span, product name, date and number. Preserve Markdown structure. Use unambiguous month names for dates.',
          input: JSON.stringify({ locale, entries }),
          metadata: {
            probe: 'public_long',
            effort,
            locale,
            sha,
            source: digest(JSON.stringify(entries)),
          },
          text: {
            format: {
              type: 'json_schema',
              name: 'translations',
              strict: true,
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['translations'],
                properties: {
                  translations: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['id', 'text'],
                      properties: {
                        id: { type: 'string' },
                        text: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        }

        check(
          Buffer.byteLength(JSON.stringify(request)) + 1024 <= maxInput,
          'input_limit',
        )
        jobs.push({ repo, entries, request })
      }
  }
  check(
    jobs.length === 48 && amount(maxInput, maxOutput) * jobs.length <= 0.6,
    'estimate_limit',
  )
  return jobs
}
function quality(entries, rows, locale, repo) {
  const structure =
    Array.isArray(rows) &&
    entries.length === rows.length &&
    entries.every(
      ({ id }, i) =>
        rows[i]?.id === id &&
        typeof rows[i].text === 'string' &&
        rows[i].text.trim(),
    )
  if (!structure) return { structure: false }
  const markdown = entries.every(
    ({ text }, i) =>
      JSON.stringify(tokens(text)) === JSON.stringify(tokens(rows[i].text)),
  )
  const t = rows.map((x) => x.text).join('\n')
  const lang =
    !/[ぁ-ゖ]/u.test(t) &&
    (
      { ru: /[а-я]/iu, ko: /[가-힣]/u, 'zh-cn': /\p{Script=Han}/u }[locale] ||
      /[a-z]/i
    ).test(t)
  const row = rows[2].text
  const date =
    repo !== 'acecore-systems' ||
    (/(?<!\d)2026(?!\d)/u.test(row) &&
      /(?<!\d)26(?!\d)/u.test(row) &&
      /(?:09|9月|9월|sept|setembro|сентябр)/iu.test(row))
  const dimensions =
    repo !== 'acecore-systems' ||
    /(?<!\d)1[,. \u00a0\u202f]?024(?!\d)/u.test(row)
  return { structure, markdown, lang, date, dimensions }
}
async function call(method, path, body) {
  const res = await fetch('https://api.meta.ai/v1/responses' + path, {
    method,
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + process.env.META_TRANSLATION_API_KEY,
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
  })
  check(res.ok, 'api_error')
  if (method !== 'DELETE') return res.json()
}
async function measure({ request, repo, entries }) {
  const { locale, effort } = request.metadata
  const start = Date.now()
  const r = await call('POST', '', request)
  check(
    /^resp_[a-zA-Z0-9_-]{1,180}$/.test(r.id) && r.background === true,
    'invalid_receipt',
  )
  const path = '/' + r.id
  for (let j = 0; j < 100; j++) {
    await sleep(2000)
    const o = await call('GET', path)
    if (['queued', 'in_progress'].includes(o.status)) continue
    check(
      o.id === r.id &&
        o.model === request.model &&
        Object.entries(request.metadata).every(
          ([k, v]) => o.metadata?.[k] === v,
        ) &&
        (!o.reasoning?.effort || o.reasoning.effort === effort),
      'response_mismatch',
    )
    check(['completed', 'incomplete'].includes(o.status), 'response_error')
    const { input_tokens: it, output_tokens: ot } = o.usage
    check(
      Number.isSafeInteger(it) &&
        it > 0 &&
        it <= maxInput &&
        Number.isSafeInteger(ot) &&
        ot > 0 &&
        ot <= maxOutput,
      'usage_limit',
    )
    let checks = { structure: false }
    if (o.status === 'completed') {
      try {
        const m = o.output.filter((x) => x.type === 'message')
        if (
          m.length === 1 &&
          m[0].content.length === 1 &&
          m[0].content[0].type === 'output_text'
        ) {
          const data = JSON.parse(m[0].content[0].text)
          checks = quality(entries, data.translations, locale, repo)
        }
      } catch {
        /* invalid output is measured, never retried */
      }
    }
    const ms = Date.now() - start
    await call('DELETE', path)
    const valid = Object.values(checks).every(Boolean)
    console.log(
      'long-result ' +
        JSON.stringify({
          repo,
          locale,
          effort,
          confirmed: o.reasoning?.effort === effort,
          ms,
          it,
          ot,
          valid,
          complete: o.status === 'completed',
          ...checks,
        }),
    )
    return { valid, usd: amount(it, ot) }
  }
  throw new Error('poll_timeout')
}
async function main() {
  const live = process.argv[2] === '--compare'
  if (live)
    check(
      process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
        process.env.GITHUB_RUN_ATTEMPT === '1' &&
        process.env.META_TRANSLATION_API_KEY,
      'not_authorized',
    )
  const jobs = await prepare()
  console.log('fixed inputs checked: ' + jobs.length)
  if (!live) return
  let spent = 0,
    passed = 0
  for (let i = 0; i < jobs.length; i += 3) {
    check(spent + 3 * amount(maxInput, maxOutput) <= 0.6, 'budget')
    const result = await Promise.allSettled(jobs.slice(i, i + 3).map(measure))
    check(
      result.every((x) => x.status === 'fulfilled'),
      'group_failure',
    )
    for (const { value } of result) {
      spent += value.usd
      if (value.valid) passed++
    }
  }
  console.log('long-total ' + passed + '/48 USD ' + spent.toFixed(6))
}
main().catch(() => {
  console.error('Stopped: check the last confirmed group. Do not resubmit.')
  process.exitCode = 1
})
