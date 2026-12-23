import MarkdownIt from 'markdown-it'
import type { Token } from 'markdown-it'
import markdownItAnchor from 'markdown-it-anchor'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import sql from 'highlight.js/lib/languages/sql'
import xml from 'highlight.js/lib/languages/xml'
import type { TocItem } from '../types'
import { slugify } from './slug'

hljs.registerLanguage('bash', bash)
hljs.registerLanguage('java', java)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('js', javascript)
hljs.registerLanguage('json', json)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('xml', xml)
hljs.registerLanguage('html', xml)

const CALLOUT_LABELS: Record<string, string> = {
  NOTE: '说明',
  TIP: '提示',
  WARNING: '注意',
  IMPORTANT: '重点',
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function resolveAssetUrl(src: string): string {
  if (!src.startsWith('/') || src.startsWith('//')) return src
  const base = import.meta.env.BASE_URL.replace(/\/$/, '')
  return `${base}${src}`
}

function highlightCode(code: string, lang: string): string {
  if (lang && hljs.getLanguage(lang)) {
    return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
  }
  return hljs.highlight(code, { language: 'java', ignoreIllegals: true }).value
}

const md = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: true,
  typographer: false,
})

md.use(markdownItAnchor, {
  slugify,
  failOnNonUnique: false,
})

md.renderer.rules.fence = (tokens: Token[], idx: number) => {
  const token = tokens[idx]
  const lang = token.info.trim().split(/\s+/)[0] || ''
  const highlighted = highlightCode(token.content, lang)
  const langLabel = lang || 'code'
  return [
    '<div class="code-block">',
    `<div class="code-block__bar"><span class="code-block__lang"><span class="code-block__dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="code-block__lang-name">${escapeHtml(langLabel)}</span></span>`,
    '<button type="button" class="code-block__copy" data-copy-code aria-label="复制代码"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>复制</span></button></div>',
    `<pre><code class="hljs language-${escapeHtml(langLabel)}">${highlighted}</code></pre>`,
    '</div>',
  ].join('')
}

md.renderer.rules.image = (tokens: Token[], idx: number) => {
  const token = tokens[idx]
  const src = String(token.attrGet('src') ?? '')
  const alt = token.content || String(token.attrGet('alt') ?? '')
  return `<figure class="md-figure"><img src="${escapeHtml(resolveAssetUrl(src))}" alt="${escapeHtml(alt)}" loading="lazy" />${
    alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''
  }</figure>`
}

function renderCallouts(source: string): string {
  return source.replace(
    /^>\s*\[!(NOTE|TIP|WARNING|IMPORTANT)\]\s*\n((?:^>.*\n?)*)/gim,
    (_match, kind: string, body: string) => {
      const text = body
        .split('\n')
        .map((line) => line.replace(/^>\s?/, ''))
        .join('\n')
        .trim()
      const label = CALLOUT_LABELS[kind.toUpperCase()] ?? kind
      return `<aside class="callout callout--${kind.toLowerCase()}"><strong>${label}</strong>\n\n${text}\n</aside>\n\n`
    },
  )
}

export function renderMarkdown(source: string): string {
  const withCallouts = renderCallouts(source)
  return md.render(withCallouts)
}

export function extractToc(source: string): TocItem[] {
  const items: TocItem[] = []
  const used = new Map<string, number>()
  const headingPattern = /^(#{2,3})\s+(.+)$/gm
  let match: RegExpExecArray | null

  while ((match = headingPattern.exec(source)) !== null) {
    const text = match[2].replace(/#+\s*$/, '').trim()
    const base = slugify(text)
    const count = used.get(base) ?? 0
    used.set(base, count + 1)
    items.push({
      id: count === 0 ? base : `${base}-${count}`,
      text,
      level: match[1].length,
    })
  }

  return items
}
