import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { SearchHit } from '../types'
import { getTopics } from '../lib/content'
import { searchCatalog } from '../lib/search'
import { getTopicVisual } from '../lib/topicVisuals'
import { Icon } from './Icons'

interface SearchDialogProps {
  open: boolean
  onClose: () => void
}

export function SearchDialog({ open, onClose }: SearchDialogProps) {
  const navigate = useNavigate()
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const topics = useMemo(() => getTopics(), [])
  const hits = useMemo(() => searchCatalog(topics, query), [topics, query])

  const quickHits: SearchHit[] = useMemo(
    () =>
      topics.slice(0, 6).map((topic) => ({
        type: 'topic',
        topicId: topic.id,
        title: topic.title,
        subtitle: topic.questions.length > 0 ? `${topic.questions.length} 道题目 · ${topic.description}` : '题目整理中 · 即将上线',
        href: `/topics/${topic.id}`,
      })),
    [topics],
  )

  const items = query.trim() === '' ? quickHits : hits

  useEffect(() => {
    if (!open) return
    restoreFocusRef.current = document.activeElement as HTMLElement | null
    setQuery('')
    setActiveIndex(0)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20)

    return () => {
      window.clearTimeout(timer)
      document.body.style.overflow = previousOverflow
      restoreFocusRef.current?.focus?.()
    }
  }, [open])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  useEffect(() => {
    if (!open) return
    const active = resultsRef.current?.querySelector('.search-hit.is-active')
    active?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  if (!open) return null

  function go(index: number) {
    const hit = items[index]
    if (!hit) return
    navigate(hit.href)
    onClose()
  }

  return (
    <div className="search-overlay" onClick={onClose} role="presentation">
      <div
        ref={dialogRef}
        className="search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="搜索知识点和题目"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="search-dialog__header">
          <Icon name="search" size={20} className="search-dialog__search-icon" />
          <input
            ref={inputRef}
            value={query}
            role="combobox"
            aria-expanded="true"
            aria-controls="search-results-listbox"
            aria-autocomplete="list"
            aria-activedescendant={items[activeIndex] ? `search-option-${activeIndex}` : undefined}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索知识点或题目，例如 JVM、双亲委派…"
            aria-label="搜索关键词"
            autoComplete="off"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              }
              if (event.key === 'Tab') {
                const focusables = dialogRef.current?.querySelectorAll<HTMLElement>(
                  'input, button:not([disabled])',
                )
                if (!focusables || focusables.length === 0) return
                const first = focusables[0]
                const last = focusables[focusables.length - 1]
                if (event.shiftKey && document.activeElement === first) {
                  event.preventDefault()
                  last.focus()
                } else if (!event.shiftKey && document.activeElement === last) {
                  event.preventDefault()
                  first.focus()
                }
              }
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setActiveIndex((index) => (items.length ? (index + 1) % items.length : 0))
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setActiveIndex((index) =>
                  items.length ? (index - 1 + items.length) % items.length : 0,
                )
              }
              if (event.key === 'Home') {
                event.preventDefault()
                setActiveIndex(0)
              }
              if (event.key === 'End') {
                event.preventDefault()
                setActiveIndex(Math.max(items.length - 1, 0))
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                go(activeIndex)
              }
            }}
          />
          <button type="button" className="search-dialog__esc" onClick={onClose} aria-label="关闭搜索">
            ESC
          </button>
        </div>

        <div className="search-dialog__meta">
          <span>{query.trim() === '' ? '快速导航' : `搜索结果 · ${hits.length}`}</span>
          {query.trim() !== '' ? <span className="search-dialog__scope">匹配标题、摘要与正文</span> : null}
        </div>

        <div
          id="search-results-listbox"
          className="search-dialog__results"
          ref={resultsRef}
          role="listbox"
          aria-label="搜索结果"
        >
          {items.length === 0 ? (
            <div className="search-dialog__empty">
              <span className="search-dialog__empty-icon">
                <Icon name="compass" size={22} />
              </span>
              <strong>没有找到匹配内容</strong>
              <p>试试更短的关键词，如 “GC”、“Spring” 或 “并发”。</p>
            </div>
          ) : (
            items.map((hit, index) => {
              const visual = getTopicVisual(hit.topicId, hit.title)
              return (
                <button
                  key={`${hit.type}-${hit.href}`}
                  id={`search-option-${index}`}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={index === activeIndex ? 'search-hit is-active' : 'search-hit'}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => go(index)}
                >
                  <span className={`search-hit__icon topic-tone-${visual.tone}`}>
                    <Icon name={hit.type === 'topic' ? visual.icon : 'file-text'} size={17} />
                  </span>
                  <span className="search-hit__body">
                    <strong>{hit.title}</strong>
                    <span>{hit.subtitle}</span>
                  </span>
                  <span className={`search-hit__type ${hit.type === 'question' ? 'is-question' : ''}`}>
                    {hit.type === 'topic' ? '知识点' : '题目'}
                  </span>
                  <span className="search-hit__enter" aria-hidden="true">
                    <Icon name="arrow-up-right" size={15} />
                  </span>
                </button>
              )
            })
          )}
        </div>

        <div className="search-dialog__footer">
          <div className="search-dialog__hints">
            <span>
              <kbd>↑</kbd>
              <kbd>↓</kbd> 选择
            </span>
            <span>
              <kbd>↵</kbd> 打开
            </span>
            <span>
              <kbd>esc</kbd> 关闭
            </span>
          </div>
          <span className="search-dialog__brand">全文检索</span>
        </div>
      </div>
    </div>
  )
}
