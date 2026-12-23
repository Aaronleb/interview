export interface FrontmatterResult {
  data: Record<string, string>
  content: string
}

export function parseFrontmatter(raw: string): FrontmatterResult {
  const normalized = raw.replace(/^\uFEFF/, '')
  if (!normalized.startsWith('---')) {
    return { data: {}, content: normalized.trim() }
  }

  const end = normalized.indexOf('\n---', 3)
  if (end === -1) {
    return { data: {}, content: normalized.trim() }
  }

  const yaml = normalized.slice(3, end).trim()
  const content = normalized.slice(end + 4).replace(/^\r?\n/, '')
  const data: Record<string, string> = {}

  for (const line of yaml.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf(':')
    if (idx === -1) continue
    const key = trimmed.slice(0, idx).trim()
    const value = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '')
    data[key] = value
  }

  return { data, content }
}
