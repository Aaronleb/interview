import type { TocItem } from '../types'

interface TocProps {
  items: TocItem[]
  hideTitle?: boolean
}

export function Toc({ items, hideTitle = false }: TocProps) {
  if (items.length === 0) return null

  return (
    <nav className="toc" aria-label="本页目录">
      {hideTitle ? null : <p className="toc__title">本页目录</p>}
      <ol>
        {items.map((item) => (
          <li key={item.id} className={item.level === 3 ? 'toc__sub' : undefined}>
            <a href={`#${item.id}`}>{item.text}</a>
          </li>
        ))}
      </ol>
    </nav>
  )
}
