import { useEffect, useState } from 'react'
import { registerControls } from './control'

type Theme = 'auto' | 'light' | 'dark'

/** Also read by the inline script in index.html, before first paint. */
const STORAGE_KEY = 'dance-theme'
const THEMES: Theme[] = ['auto', 'light', 'dark']
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')

const ICONS: Record<Theme, React.ReactNode> = {
  auto: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </>
  ),
  light: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  dark: <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />,
}

function saved(): Theme {
  try {
    const t = localStorage.getItem(STORAGE_KEY) as Theme
    return THEMES.includes(t) ? t : 'auto'
  } catch {
    return 'auto'
  }
}

const resolve = (t: Theme) => (t === 'auto' ? (darkQuery.matches ? 'dark' : 'light') : t)

const paint = (t: Theme) => {
  document.documentElement.dataset.theme = resolve(t)
}

/** When the look actually changes, it grows as a circle from the switch. */
function reveal(t: Theme, origin?: HTMLElement) {
  const flips = resolve(t) !== document.documentElement.dataset.theme
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (!flips || reduced || !origin || !document.startViewTransition) {
    paint(t)
    return
  }
  const b = origin.getBoundingClientRect()
  const x = b.left + b.width / 2
  const y = b.top + b.height / 2
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))
  document
    .startViewTransition(() => paint(t))
    .ready.then(() =>
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 700, easing: 'cubic-bezier(.16, 1, .3, 1)', pseudoElement: '::view-transition-new(root)' },
      ),
    )
    // Skipped when switched again mid-way; the theme itself is already applied.
    .catch(() => {})
}

export default function ThemeSwitch() {
  const [theme, setTheme] = useState<Theme>(saved)

  const choose = (t: Theme, origin?: HTMLElement) => {
    try {
      localStorage.setItem(STORAGE_KEY, t)
    } catch {
      // Still switches for this visit.
    }
    setTheme(t)
    reveal(t, origin)
  }

  useEffect(() => {
    paint(theme)
    const follow = () => paint(theme)
    darkQuery.addEventListener('change', follow)
    return () => darkQuery.removeEventListener('change', follow)
  }, [theme])

  useEffect(() =>
    registerControls({
      theme: (t = 'auto') => {
        if (!THEMES.includes(t as Theme)) throw new Error('auto, light or dark')
        choose(t as Theme)
      },
    }),
  )

  return (
    <div
      className="theme-switch"
      role="group"
      aria-label="Theme"
      style={{ '--theme-index': THEMES.indexOf(theme) } as React.CSSProperties}
    >
      <span className="theme-switch-thumb" aria-hidden="true" />
      {THEMES.map((t) => (
        <button
          key={t}
          type="button"
          aria-pressed={t === theme}
          aria-label={`${t} theme`}
          title={t === 'auto' ? 'Follow the system theme' : `${t[0].toUpperCase()}${t.slice(1)} theme`}
          onClick={(e) => choose(t, e.currentTarget)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {ICONS[t]}
          </svg>
        </button>
      ))}
    </div>
  )
}
