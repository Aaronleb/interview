import { useEffect, useRef } from 'react'
import { renderMarkdown } from '../lib/markdown'

interface MarkdownViewProps {
  source: string
}

export function MarkdownView({ source }: MarkdownViewProps) {
  const ref = useRef<HTMLDivElement>(null)
  const html = renderMarkdown(source)

  useEffect(() => {
    const root = ref.current
    if (!root) return

    const onClick = async (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const button = target?.closest('[data-copy-code]') as HTMLButtonElement | null
      if (!button) return
      const block = button.closest('.code-block')
      const code = block?.querySelector('code')?.textContent ?? ''
      try {
        await navigator.clipboard.writeText(code)
        button.textContent = '已复制'
        window.setTimeout(() => {
          button.textContent = '复制'
        }, 1200)
      } catch {
        button.textContent = '复制失败'
      }
    }

    root.addEventListener('click', onClick)
    return () => root.removeEventListener('click', onClick)
  }, [html])

  return <div ref={ref} className="markdown" dangerouslySetInnerHTML={{ __html: html }} />
}
