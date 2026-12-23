import { useEffect, useMemo, useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import { getGroupedTopics, getSite, getTopics } from '../lib/content'
import { filterTopics } from '../lib/search'
import { SearchDialog } from './SearchDialog'
import { ThemeToggle } from './ThemeToggle'

export function Layout() {
  const site = getSite()
  const location = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [filter, setFilter] = useState('')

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
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSearchOpen(true)
      }
      if (event.key === '/' && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) {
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
      <aside className={menuOpen ? 'sidebar is-open' : 'sidebar'}>
        <div className="sidebar__brand">
          <NavLink to="/" className="brand">
            <img src="/img/logo.png" alt="" />
            <span>
              <strong>{site.title}</strong>
              <small>{site.subtitle}</small>
            </span>
          </NavLink>
        </div>
        <label className="sidebar__filter">
          <span>筛选知识点 / 题目</span>
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="输入关键词过滤菜单"
          />
        </label>
        <nav className="sidebar__nav" aria-label="知识点菜单">
          {grouped.map((group) => (
            <section key={group.id}>
              <h2>{group.title}</h2>
              <ul>
                {group.topics.map((topic) => (
                  <li key={topic.id}>
                    <NavLink
                      to={`/topics/${topic.id}`}
                      className={({ isActive }) => (isActive ? 'topic-link is-active' : 'topic-link')}
                    >
                      <span>{topic.title}</span>
                      <em>{topic.questions.length}</em>
                    </NavLink>
                    {topic.questions.length > 0 && (filter.trim() !== '' || location.pathname.startsWith(`/topics/${topic.id}`)) ? (
                      <ul className="question-nav">
                        {topic.questions.map((question) => (
                          <li key={question.id}>
                            <NavLink
                              to={`/topics/${topic.id}/${question.id}`}
                              className={({ isActive }) => (isActive ? 'is-active' : undefined)}
                            >
                              {question.title}
                            </NavLink>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {grouped.length === 0 ? <p className="muted">没有匹配的知识点或题目。</p> : null}
        </nav>
      </aside>
      {menuOpen ? <button type="button" className="sidebar-backdrop" aria-label="关闭菜单" onClick={() => setMenuOpen(false)} /> : null}
      <div className="app-main">
        <header className="topbar">
          <button type="button" className="icon-button menu-button" onClick={() => setMenuOpen(true)}>
            菜单
          </button>
          <button type="button" className="search-trigger" onClick={() => setSearchOpen(true)}>
            搜索题目
            <kbd>{typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
          <ThemeToggle />
        </header>
        <main id="main" className="page">
          <Outlet />
        </main>
      </div>
      <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} />
    </div>
  )
}
