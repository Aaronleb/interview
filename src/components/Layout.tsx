import { useEffect, useMemo, useState } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom'
import { getGroupedTopics, getQuestion, getSite, getTopic, getTopics } from '../lib/content'
import { filterTopics } from '../lib/search'
import { getTopicVisual } from '../lib/topicVisuals'
import { BrandMark, Icon } from './Icons'
import { SearchDialog } from './SearchDialog'
import { ThemeToggle } from './ThemeToggle'

export function Layout() {
  const site = getSite()
  const location = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [isMac, setIsMac] = useState(false)

  const pathnameParts = location.pathname.split('/').filter(Boolean)
  const currentTopic = pathnameParts[0] === 'topics' && pathnameParts[1] ? getTopic(pathnameParts[1]) : undefined
  const currentQuestion =
    currentTopic && pathnameParts[2] ? getQuestion(currentTopic.id, pathnameParts[2]) : undefined
  const activeTopicId = currentTopic?.id

  const grouped = useMemo(() => {
    const filtered = filterTopics(getTopics(), filter)
    return getGroupedTopics()
      .map((group) => ({
        ...group,
        topics: group.topics
          .map((topic) => filtered.find((item) => item.id === topic.id))
          .filter((topic): topic is NonNullable<typeof topic> => Boolean(topic)),
      }))
      .filter((group) => group.topics.length > 0)
  }, [filter])

  useEffect(() => {
    setMenuOpen(false)
  }, [location.pathname])

  useEffect(() => {
    setIsMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent))
  }, [])

  useEffect(() => {
    if (location.hash) {
      const id = decodeURIComponent(location.hash.slice(1))
      const timer = window.setTimeout(() => {
        document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }, 30)
      return () => window.clearTimeout(timer)
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  }, [location.pathname, location.hash])

  useEffect(() => {
    if (!menuOpen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const isTyping =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSearchOpen((open) => !open)
      } else if (event.key === '/' && !isTyping && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        跳到正文
      </a>
      <aside className={menuOpen ? 'sidebar is-open' : 'sidebar'} aria-label="站点侧边栏">
        <div className="sidebar__brand">
          <Link to="/" className="brand" aria-label={`${site.title} 首页`}>
            <BrandMark size={38} className="brand__mark" />
            <span className="brand__text">
              <strong>{site.title}</strong>
              <small>{site.subtitle}</small>
            </span>
          </Link>
          <button
            type="button"
            className="icon-button sidebar__close"
            onClick={() => setMenuOpen(false)}
            aria-label="关闭导航菜单"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <div className="sidebar__filter">
          <Icon name="filter" size={15} className="sidebar__filter-icon" />
          <input
            id="sidebar-filter"
            aria-label="筛选知识点或题目"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="筛选知识点或题目…"
            autoComplete="off"
          />
          {filter ? (
            <button
              type="button"
              className="sidebar__filter-clear"
              onClick={() => setFilter('')}
              aria-label="清空筛选"
            >
              <Icon name="close" size={13} />
            </button>
          ) : null}
        </div>

        <nav className="sidebar__nav" aria-label="知识点菜单">
          {grouped.map((group) => (
            <section key={group.id} className="sidebar__group">
              <h2>
                <span>{group.title}</span>
                <span className="sidebar__group-count">{group.topics.length}</span>
              </h2>
              <ul className="sidebar__topic-list">
                {group.topics.map((topic) => {
                  const visual = getTopicVisual(topic.id, topic.title)
                  const isTopicActive = activeTopicId === topic.id
                  const expanded = isTopicActive || filter.trim() !== ''

                  return (
                    <li key={topic.id} className={isTopicActive ? 'topic-item is-active' : 'topic-item'}>
                      <NavLink
                        to={`/topics/${topic.id}`}
                        className={({ isActive }) => (isActive ? 'topic-link is-active' : 'topic-link')}
                        aria-expanded={topic.questions.length > 0 ? expanded : undefined}
                      >
                        <span className={`topic-link__icon topic-tone-${visual.tone}`}>
                          <Icon name={visual.icon} size={16} />
                        </span>
                        <span className="topic-link__label">{topic.title}</span>
                        <em className="topic-link__count">{topic.questions.length}</em>
                      </NavLink>
                      <div
                        className={expanded ? 'topic-questions is-expanded' : 'topic-questions'}
                        inert={!expanded}
                      >
                        <div className="topic-questions__inner">
                          {topic.questions.length > 0 ? (
                            <ul className="question-nav" aria-label={`${topic.title} 题目列表`}>
                              {topic.questions.map((question) => (
                                <li key={question.id}>
                                  <NavLink
                                    to={`/topics/${topic.id}/${question.id}`}
                                    title={question.title}
                                    className={({ isActive }) => (isActive ? 'is-active' : undefined)}
                                  >
                                    {question.title}
                                  </NavLink>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="question-nav__empty">题目整理中</p>
                          )}
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
          {grouped.length === 0 ? (
            <div className="sidebar__empty">
              <p className="muted">没有匹配的知识点或题目</p>
              <button type="button" className="text-button" onClick={() => setFilter('')}>
                清除筛选条件
              </button>
            </div>
          ) : null}
        </nav>

        <div className="sidebar__footer">
          <button type="button" className="sidebar__shortcut" onClick={() => setSearchOpen(true)}>
            <span className="sidebar__shortcut-icon">
              <Icon name="sparkles" size={15} />
            </span>
            <span>
              <strong>快速检索全站内容</strong>
              <small>搜索题目正文与知识点</small>
            </span>
            <kbd>{isMac ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
        </div>
      </aside>

      {menuOpen ? (
        <button
          type="button"
          className="sidebar-backdrop"
          aria-label="关闭菜单"
          onClick={() => setMenuOpen(false)}
        />
      ) : null}

      <div className="app-main">
        <header className="topbar">
          <div className="topbar__left">
            <button
              type="button"
              className="icon-button menu-button"
              onClick={() => setMenuOpen(true)}
              aria-label="打开导航菜单"
              aria-expanded={menuOpen}
            >
              <Icon name="menu" size={20} />
            </button>
            <nav className="topbar__context" aria-label="当前位置">
              <Link to="/" className="topbar__context-home">
                {site.title}
              </Link>
              {currentTopic ? (
                <>
                  <Icon name="chevron-right" size={14} />
                  <Link
                    to={`/topics/${currentTopic.id}`}
                    className={currentQuestion ? '' : 'is-current'}
                  >
                    {currentTopic.title}
                  </Link>
                </>
              ) : null}
              {currentQuestion ? (
                <>
                  <Icon name="chevron-right" size={14} />
                  <span className="is-current">{currentQuestion.title}</span>
                </>
              ) : null}
            </nav>
          </div>

          <div className="topbar__actions">
            <button type="button" className="search-trigger" onClick={() => setSearchOpen(true)}>
              <span className="search-trigger__left">
                <Icon name="search" size={16} />
                <span className="search-trigger__text">搜索题目、知识点…</span>
              </span>
              <kbd className="search-trigger__kbd">{isMac ? '⌘ K' : 'Ctrl K'}</kbd>
            </button>
            <ThemeToggle />
          </div>
        </header>
        <main id="main" className="page">
          <Outlet />
        </main>
        <footer className="site-footer">
          <span>{site.title} · {site.subtitle}</span>
          <span>{site.scope}</span>
        </footer>
      </div>
      <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} />
    </div>
  )
}
