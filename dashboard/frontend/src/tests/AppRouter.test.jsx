import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'

const vectorPage = vi.hoisted(() => ({ loaded: false }))
const provider = vi.hoisted(() => ({ mounts: 0 }))

vi.mock('../App.jsx', () => ({
  default: () => <div>APP STUB</div>,
}))
vi.mock('../pages/RadarPage.jsx', () => ({
  default: () => <div>RADAR STUB</div>,
}))
vi.mock('../pages/ReplayPage.jsx', () => ({
  default: () => <div>REPLAY STUB</div>,
}))
vi.mock('../pages/VectorSpacePage.jsx', () => {
  vectorPage.loaded = true
  return { default: () => <div>VECTOR SPACE STUB</div> }
})
vi.mock('../components/SocketProvider.jsx', async () => {
  const { useEffect } = await import('react')
  return {
    /** Stub provider that exposes controlsFocus and counts its mounts. */
    default: function SocketProviderStub({ controlsFocus, children }) {
      useEffect(() => {
        provider.mounts += 1
      }, [])
      return (
        <div data-testid="socket-provider" data-controls-focus={String(controlsFocus)}>
          {children}
        </div>
      )
    },
  }
})

/** Move the browser to `path` the way back and forward buttons do. */
function popTo(path) {
  act(() => {
    window.history.pushState({}, '', path)
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
}

describe('AppRouter', () => {
  let scrollSpy

  beforeEach(() => {
    // Give each test a fresh lazy component and module-load flag.
    vi.resetModules()
    vectorPage.loaded = false
    provider.mounts = 0
    scrollSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  })

  afterEach(() => {
    scrollSpy.mockRestore()
    window.history.pushState({}, '', '/')
  })

  it('renders the dashboard without loading the vector page', async () => {
    const { default: AppRouter } = await import('../AppRouter.jsx')
    render(<AppRouter route="/" />)
    expect(screen.getByText('APP STUB')).toBeInTheDocument()
    expect(vectorPage.loaded).toBe(false)
  })

  it('renders radar without loading the vector page', async () => {
    const { default: AppRouter } = await import('../AppRouter.jsx')
    render(<AppRouter route="/radar" />)
    expect(screen.getByText('RADAR STUB')).toBeInTheDocument()
    expect(vectorPage.loaded).toBe(false)
  })

  it('renders replay without loading the vector page', async () => {
    const { default: AppRouter } = await import('../AppRouter.jsx')
    render(<AppRouter route="/replay" />)
    expect(screen.getByText('REPLAY STUB')).toBeInTheDocument()
    expect(vectorPage.loaded).toBe(false)
  })

  it('shows the fallback before loading the vector page', async () => {
    const { default: AppRouter } = await import('../AppRouter.jsx')
    render(<AppRouter route="/vectordb" />)
    expect(screen.getByText('LOADING VECTOR SPACE…')).toBeInTheDocument()
    expect(await screen.findByText('VECTOR SPACE STUB')).toBeInTheDocument()
    expect(vectorPage.loaded).toBe(true)
  })

  it('falls back to the dashboard for an unknown path', async () => {
    const { default: AppRouter } = await import('../AppRouter.jsx')
    render(<AppRouter route="/radar/" />)
    expect(screen.getByText('APP STUB')).toBeInTheDocument()
    expect(screen.getByTestId('socket-provider')).toHaveAttribute('data-controls-focus', 'true')
  })

  it.each([
    ['/', 'true'],
    ['/unknown', 'true'],
    ['/radar', 'false'],
    ['/replay', 'false'],
    ['/vectordb', 'false'],
  ])('wraps %s in the provider with controlsFocus %s', async (route, expected) => {
    const { default: AppRouter } = await import('../AppRouter.jsx')
    render(<AppRouter route={route} />)
    expect(screen.getByTestId('socket-provider')).toHaveAttribute('data-controls-focus', expected)
  })

  it('switches page on popstate and keeps one provider mounted', async () => {
    const { default: AppRouter } = await import('../AppRouter.jsx')
    render(<AppRouter route="/" />)
    expect(screen.getByText('APP STUB')).toBeInTheDocument()

    popTo('/radar')
    expect(screen.getByText('RADAR STUB')).toBeInTheDocument()
    expect(screen.queryByText('APP STUB')).not.toBeInTheDocument()
    expect(screen.getByTestId('socket-provider')).toHaveAttribute('data-controls-focus', 'false')

    popTo('/')
    expect(screen.getByText('APP STUB')).toBeInTheDocument()
    expect(screen.getByTestId('socket-provider')).toHaveAttribute('data-controls-focus', 'true')
    // The shared connection survives page switches.
    expect(provider.mounts).toBe(1)
  })

  it('scrolls to the top on a route change but not on first render', async () => {
    const { default: AppRouter } = await import('../AppRouter.jsx')
    render(<AppRouter route="/" />)
    expect(scrollSpy).not.toHaveBeenCalled()
    popTo('/replay')
    expect(scrollSpy).toHaveBeenCalledWith(0, 0)
  })

  it('removes its popstate listener on unmount', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const { default: AppRouter } = await import('../AppRouter.jsx')
    const { unmount } = render(<AppRouter route="/" />)
    const added = addSpy.mock.calls.find(([type]) => type === 'popstate')
    expect(added).toBeDefined()
    unmount()
    expect(removeSpy).toHaveBeenCalledWith('popstate', added[1])
    addSpy.mockRestore()
    removeSpy.mockRestore()
  })
})
