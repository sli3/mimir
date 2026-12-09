import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

vi.mock('../utils/navigation.js', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, navigate: vi.fn() }
})

import HeaderBar from '../components/HeaderBar.jsx'
import { navigate } from '../utils/navigation.js'

describe('HeaderBar', () => {
  let defaultPrevented
  /** Record whether React prevented the click, then stop jsdom navigating. */
  const recordClick = (event) => {
    defaultPrevented = event.defaultPrevented
    event.preventDefault()
  }

  beforeEach(() => {
    navigate.mockClear()
    defaultPrevented = null
    document.addEventListener('click', recordClick)
  })

  afterEach(() => {
    document.removeEventListener('click', recordClick)
  })

  it('links to all four pages', () => {
    render(<HeaderBar current="dashboard" />)
    expect(screen.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/')
    expect(screen.getByRole('link', { name: 'Radar' })).toHaveAttribute('href', '/radar')
    expect(screen.getByRole('link', { name: 'Vector space' })).toHaveAttribute('href', '/vectordb')
    expect(screen.getByRole('link', { name: 'Replay' })).toHaveAttribute('href', '/replay')
  })

  it.each([
    ['dashboard', 'Dashboard'],
    ['radar', 'Radar'],
    ['vectordb', 'Vector space'],
    ['replay', 'Replay'],
  ])('marks only %s as the current page', (current, label) => {
    render(<HeaderBar current={current} />)
    const currentLink = screen.getByRole('link', { name: label })
    expect(currentLink).toHaveAttribute('aria-current', 'page')
    screen.getAllByRole('link').filter((link) => link !== currentLink).forEach((link) => {
      expect(link).not.toHaveAttribute('aria-current')
    })
  })

  it('switches page in place on a plain left click', () => {
    render(<HeaderBar current="dashboard" />)
    fireEvent.click(screen.getByRole('link', { name: 'Radar' }), { button: 0 })
    expect(defaultPrevented).toBe(true)
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/radar')
  })

  it.each([
    ['ctrl', { ctrlKey: true }],
    ['meta', { metaKey: true }],
    ['shift', { shiftKey: true }],
    ['middle', { button: 1 }],
  ])('leaves a %s click to the browser', (_name, init) => {
    render(<HeaderBar current="dashboard" />)
    fireEvent.click(screen.getByRole('link', { name: 'Radar' }), { button: 0, ...init })
    expect(defaultPrevented).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('does nothing on a click of the current page pill', () => {
    render(<HeaderBar current="radar" />)
    fireEvent.click(screen.getByRole('link', { name: 'Radar' }), { button: 0 })
    expect(defaultPrevented).toBe(true)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('keeps the hrefs after a click', () => {
    render(<HeaderBar current="dashboard" />)
    const link = screen.getByRole('link', { name: 'Replay' })
    fireEvent.click(link, { button: 0 })
    expect(link).toHaveAttribute('href', '/replay')
  })
})
