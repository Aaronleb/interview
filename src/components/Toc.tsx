import { useEffect, useState } from 'react'
import type { TocItem } from '../types'
import { Icon } from './Icons'

interface TocProps {
  items: TocItem[]
  hideTitle?: boolean
}

export function Toc({ items, hideTitle = false }: TocProps) {
  const [activeId, setActiveId] = useState(items[0]?.id ?? '')
  const itemKey = items.map((item) => item.id).join('|')

  useEffect(() => {
    if (items.length === 0) return
    setActiveId((current) => (items.some((item) => item.id === current) ? current : items[0].id))

    let frame = 0
    const update = () => {
      frame = 0
      const offset = 110
      let current = items[0].id
      for (const item of items) {
        const heading = document.getElementById(item.id)
        if (!heading) continue
        if (heading.getBoundingClientRect().top <= offset) {
          current = item.id
        } else {
          break
        }
      }
      const doc = document.documentElement
      if (window.scrollY + window.innerHeight >= doc.scrollHeight - 8 && items.length > 0) {
        current = items[items.length - 1].id
      }
      setActiveId(current)
    }

    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(update)
    }

    update()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [itemKey])

  if (items.length === 0) return null

  return (
    <nav className="toc" aria-label="本页目录">
      {hideTitle ? null : (
        <p className="toc__title">
          <Icon name="list" size={15} />
          <span>本页目录</span>
        </p>
      )}
      <ol>
        {items.map((item) => (
          <li key={item.id} className={item.level === 3 ? 'toc__sub' : undefined}>
            <a
              href={`#${item.id}`}
              className={item.id === activeId ? 'is-active' : undefined}
              aria-current={item.id === activeId ? 'location' : undefined}
              onClick={() => setActiveId(item.id)}
            >
              {item.text}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  )
}
