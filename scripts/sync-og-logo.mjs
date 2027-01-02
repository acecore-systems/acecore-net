import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

// 外側の寸法だけを指定し、文字とシンボルは一つの横組み SVG のまま使う。
const logo = await readFile(
  new URL('../public/brand/acecore-horizontal.svg', import.meta.url),
  'base64',
)
const sourceUrl = new URL('../public/uploads/og-default.svg', import.meta.url)
const source = await readFile(sourceUrl, 'utf8')
const slot =
  /(<image id="acecore"[^>]*href=")data:image\/svg\+xml;base64,[^"]+"/
if (!slot.test(source)) throw new Error('OG内の同期対象ロゴが見つかりません')
const next = source.replace(
  slot,
  (_, start) => start + 'data:image/svg+xml;base64,' + logo + '"',
)
await writeFile(sourceUrl, next)
await sharp(Buffer.from(next))
  .png()
  .toFile(
    fileURLToPath(new URL('../public/uploads/og-default.png', import.meta.url)),
  )
