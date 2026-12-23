import { useEffect, useState } from 'react'
import { applyTheme, getPreferredTheme } from '../lib/theme'
import type { ThemeMode } from '../types'
import { Icon } from './Icons'

function getInitialTheme(): ThemeMode {
  if (typeof document !== 'undefined') {
    const current = document.documentElement.getAttribute('data-theme')
    if (current === 'dark' || current === 'light') return current
  }
  return 'light'
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme)

  useEffect(() => {
    const initial = getPreferredTheme()
    setTheme(initial)
    applyTheme(initial)
  }, [])

  function toggle() {
    const next = theme === 'light' ? 'dark' : 'light'
    setTheme(next)
    applyTheme(next)
  }

  const label = theme === 'light' ? '切换到深色模式' : '切换到浅色模式'

  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      onClick={toggle}
      aria-label={label}
      title={label}
    >
      <span className="theme-toggle__icons" aria-hidden="true">
        <Icon name="sun" size={18} className={theme === 'light' ? 'is-visible' : ''} />
        <Icon name="moon" size={18} className={theme === 'dark' ? 'is-visible' : ''} />
      </span>
    </button>
  )
}
