import useClock from '../hooks/useClock.js'
import { isPlainLeftClick, navigate } from '../utils/navigation.js'

const PAGE_LINKS = [
  { current: 'dashboard', label: 'Dashboard', href: '/' },
  { current: 'radar', label: 'Radar', href: '/radar' },
  { current: 'vectordb', label: 'Vector space', href: '/vectordb' },
  { current: 'replay', label: 'Replay', href: '/replay' },
]

/**
 * Render the wordmark, receive-only badge, page pills and live clock.
 * A plain left click on a pill switches page in place (no reload); a click on
 * the current page's pill does nothing. Modified and middle clicks are left
 * to the browser, so a pill can still open in a new tab.
 */
export default function HeaderBar({ current }) {
  const clock = useClock()

  /** Intercept a plain left click on a pill and switch page in place. */
  const handlePillClick = (event, link) => {
    if (!isPlainLeftClick(event)) return
    event.preventDefault()
    if (link.current === current) return
    navigate(link.href)
  }

  return (
    <nav aria-label="Main navigation" className="gc-nav">
      <span className="gc-wordmark" style={{ fontFamily: "'Press Start 2P', monospace" }}>
        MIMIR
      </span>
      <span className="gc-badge gc-badge-ok">Receive only</span>
      <div className="gc-nav-pills">
        {PAGE_LINKS.map((link) => (
          <a
            key={link.current}
            href={link.href}
            aria-current={current === link.current ? 'page' : undefined}
            className={`gc-nav-pill${current === link.current ? ' gc-nav-pill-active' : ''}`}
            onClick={(event) => handlePillClick(event, link)}
          >
            {link.label}
          </a>
        ))}
      </div>
      <span className="gc-clock num">{clock}</span>
    </nav>
  )
}
