import { dump, JSON_SCHEMA, load } from 'js-yaml'
import { isDeepStrictEqual } from 'node:util'

type Fields = Record<string, unknown>
function fields(text: string): Fields {
  const value = load(text, { schema: JSON_SCHEMA })
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid blog fields')
  return value as Fields
}

export function getFrontmatterString(
  frontmatter: string,
  key: string,
): string | null {
  const value = fields(frontmatter)[key]
  return typeof value === 'string' ? value : null
}

// Translate text only. The Japanese article controls icons, layout, links,
// identifiers, dates and display settings, even when a prior translation exists.
function gridFields(
  grid: unknown,
  visit: (id: string, text: string) => string,
) {
  if (!grid || typeof grid !== 'object' || Array.isArray(grid))
    throw new Error('Invalid insight grid')
  const root = grid as Fields
  if (!Array.isArray(root.items)) throw new Error('Invalid insight grid items')
  function localize(row: unknown, prefix: string, keys: string[]) {
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw new Error('Invalid insight grid row')
    const fields = { ...row } as Fields
    for (const name of keys) {
      if (!Object.hasOwn(fields, name)) continue
      const text = fields[name]
      if (typeof text !== 'string')
        throw new Error('Invalid insight grid field')
      fields[name] = visit(prefix + '/' + name, text)
    }
    return fields
  }
  return {
    ...localize(root, '/insightGrid', ['title', 'description', 'eyebrow']),
    items: root.items.map((row, i) =>
      localize(row, '/insightGrid/items/' + i, ['title', 'description']),
    ),
  }
}

function texts(grid: unknown) {
  const values = new Map<string, string>()
  if (grid !== undefined)
    gridFields(grid, (id, text) => {
      values.set(id, text)
      return text
    })
  return values
}

export function blogGridDelta(
  source: string,
  previous?: string,
  current?: string,
) {
  const next = fields(source).insightGrid
  const old = previous ? fields(previous).insightGrid : undefined
  const published = current ? fields(current).insightGrid : undefined
  const before = texts(old),
    localized = texts(published)
  const saved = new Map<string, string>()
  const entries: Array<{ id: string; source: string; current: null }> = []
  for (const [id, text] of texts(next)) {
    const prior = localized.get(id)
    if (prior?.trim() && before.get(id) === text) saved.set(id, prior)
    else entries.push({ id, source: text, current: null })
  }
  return {
    entries,
    fill(read: (id: string) => string): Record<string, Record<string, string>> {
      if (next === undefined) return {}
      const translated: Record<string, string> = {}
      gridFields(next, (id) => (translated[id] = saved.get(id) ?? read(id)))
      return { gridText: translated }
    },
  }
}

function applyBlogGrid(parsed: Fields, values: unknown) {
  if (parsed.insightGrid === undefined) {
    if (values !== undefined) throw new Error('Unexpected translated grid')
    return
  }
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new Error('Missing translated grid')
  const expected = texts(parsed.insightGrid)
  if (Object.keys(values).length !== expected.size)
    throw new Error('Invalid translated grid size')
  parsed.insightGrid = gridFields(parsed.insightGrid, (id) => {
    const value = (values as Fields)[id]
    if (typeof value !== 'string' || !value.trim() || /[\r\n]/u.test(value))
      throw new Error('Invalid translated grid text')
    return value
  })
}

export function renderBlogFields(
  frontmatter: string,
  title: string,
  description: string,
  grid: unknown,
) {
  const parsed = fields(frontmatter)
  parsed.title = title
  parsed.description = description
  applyBlogGrid(parsed, grid)
  const yaml = dump(parsed, { lineWidth: -1 }).trimEnd()
  if (!isDeepStrictEqual(fields(yaml), parsed))
    throw new Error('Blog metadata changed during serialization')
  return yaml
}
