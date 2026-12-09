import React, { useEffect, useRef, useState } from 'react'
import App from './App.jsx'
import SocketProvider from './components/SocketProvider.jsx'
import RadarPage from './pages/RadarPage.jsx'
import ReplayPage from './pages/ReplayPage.jsx'

// Load the vector page lazily so three.js stays out of the other pages' bundle.
const VectorSpacePage = React.lazy(() => import('./pages/VectorSpacePage.jsx'))

/**
 * Map a pathname to its page key. Anything unrecognised (including trailing
 * slashes) is the dashboard. Both the page switch and the focus-control flag
 * use this one rule, so they can never disagree.
 */
function pageForRoute(route) {
  if (route === '/vectordb') return 'vectordb'
  if (route === '/radar') return 'radar'
  if (route === '/replay') return 'replay'
  return 'dashboard'
}

/** Render the page component for a page key from `pageForRoute`. */
function renderPage(page) {
  if (page === 'vectordb') {
    return (
      <React.Suspense fallback={<div>LOADING VECTOR SPACE…</div>}>
        <VectorSpacePage />
      </React.Suspense>
    )
  }
  if (page === 'radar') return <RadarPage />
  if (page === 'replay') return <ReplayPage />
  return <App />
}

/**
 * Render the page for the current pathname, defaulting to the dashboard.
 * The route starts from the `route` prop and then follows `popstate`
 * (in-app navigation and the back and forward buttons), so pages switch in
 * place without a reload. One `SocketProvider` wraps every route, so a
 * single connection and its live data last for the whole app session; replay
 * and vector space hold it too, an accepted change so that every page shares
 * one connection. Only the dashboard controls the scanner's focus.
 */
export default function AppRouter({ route }) {
  const [currentRoute, setCurrentRoute] = useState(route)
  const prevRouteRef = useRef(currentRoute)

  useEffect(() => {
    /** Follow the browser's pathname after a history change. */
    const handlePopState = () => setCurrentRoute(window.location.pathname)
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  useEffect(() => {
    // Scroll to the top on a route change, but not on first load.
    if (prevRouteRef.current !== currentRoute) window.scrollTo(0, 0)
    prevRouteRef.current = currentRoute
  }, [currentRoute])

  const page = pageForRoute(currentRoute)
  return (
    <SocketProvider controlsFocus={page === 'dashboard'}>
      {renderPage(page)}
    </SocketProvider>
  )
}
