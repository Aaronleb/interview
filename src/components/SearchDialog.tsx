import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { getTopics } from '../lib/content'
import { searchCatalog } from '../lib/search'

interface SearchDialogProps {
  open: boolean
  onClose: () => void
}

export function SearchDialog({ open, onClose }: SearchDialogProps) {
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const hits = useMemo(() => searchCatalog(getTopics(), query), [query])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20)
    return () => window.clearTimeout(timer)
  }, [open])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  if (!open) return null

  function go(index: number) {
    const hit = hits[index]
    if (!hit) return
    navigate(hit.href)
    onClose()
  }

  return (
    <div className="search-overlay" onClick={onClose} role="presentation">
      <div
        className="search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="搜索知识点和题目"
        onClick={(event) => event.stopPropagation()}
      >
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索知识点或题目，例如 JVM、双亲委派"
          onKeyDown={(event) => {
            if (event.key === 'Escape') onClose()
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setActiveIndex((index) => Math.min(index + 1, Math.max(hits.length - 1, 0)))
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              setActiveIndex((index) => Math.max(index - 1, 0))
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              go(activeIndex)
            }
          }}
        />
        <div className="search-dialog__results">
          {query.trim() === '' ? (
            <p className="muted">输入关键词，即可同时检索知识点与题目正文。</p>
          ) : hits.length === 0 ? (
            <p className="muted">没有找到匹配内容。</p>
          ) : (
            hits.map((hit, index) => (
              <button
                key={`${hit.type}-${hit.href}`}
                type="button"
                className={index === activeIndex ? 'search-hit is-active' : 'search-hit'}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => go(index)}
              >
                <span className="search-hit__type">{hit.type === 'topic' ? '知识点' : '题目'}</span>
                <strong>{hit.title}</strong>
                <span>{hit.subtitle}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
