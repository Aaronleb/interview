import { useEffect, useMemo, useRef } from 'react'
import { renderMarkdown } from '../lib/markdown'

interface MarkdownViewProps {
  source: string
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
  }

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  document.body.removeChild(textarea)
  return ok
}

export function MarkdownView({ source }: MarkdownViewProps) {
  const ref = useRef<HTMLDivElement>(null)
  const html = useMemo(() => {
    const rendered = renderMarkdown(source)
    return rendered
      .replace(/<table>/g, '<div class="table-wrap"><table>')
      .replace(/<\/table>/g, '</table></div>')
      .replace(
        /<h([23]) id="([^"]+)"([^>]*)>([\s\S]*?)<\/h\1>/g,
        (_match, level, id, attrs, content) =>
          `<h${level} id="${id}"${attrs}>${content}<a class="heading-anchor" href="#${id}" aria-label="跳转到本节">#</a></h${level}>`,
      )
  }, [source])

  useEffect(() => {
    const root = ref.current
    if (!root) return

    const timers = new WeakMap<HTMLButtonElement, number>()

    const onClick = async (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const button = target?.closest('[data-copy-code]') as HTMLButtonElement | null
      if (!button) return
      const block = button.closest('.code-block')
      const code = block?.querySelector('code')?.textContent ?? ''
      const label = button.querySelector('span') ?? button
      const ok = await copyText(code)

      const previousTimer = timers.get(button)
      if (previousTimer) window.clearTimeout(previousTimer)

      button.classList.toggle('is-copied', ok)
      label.textContent = ok ? '已复制' : '复制失败'

      const timer = window.setTimeout(() => {
        button.classList.remove('is-copied')
        label.textContent = '复制'
      }, 1600)
      timers.set(button, timer)
    }

    root.addEventListener('click', onClick)
    return () => root.removeEventListener('click', onClick)
  }, [html])

  return <div ref={ref} className="markdown" dangerouslySetInnerHTML={{ __html: html }} />
}
