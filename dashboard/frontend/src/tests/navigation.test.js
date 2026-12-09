import { describe, it, expect, vi, afterEach } from 'vitest'

import { isPlainLeftClick, navigate } from '../utils/navigation.js'

describe('navigate', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/')
  })

  it('pushes the path and fires popstate after the pathname has changed', () => {
    const seen = []
    /** Record the pathname at the moment popstate fires. */
    const listener = () => seen.push(window.location.pathname)
    window.addEventListener('popstate', listener)
    const lengthBefore = window.history.length
    navigate('/radar')
    window.removeEventListener('popstate', listener)
    expect(window.location.pathname).toBe('/radar')
    expect(window.history.length).toBe(lengthBefore + 1)
    expect(seen).toEqual(['/radar'])
  })

  it('dispatches a PopStateEvent', () => {
    const spy = vi.spyOn(window, 'dispatchEvent')
    navigate('/replay')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBeInstanceOf(PopStateEvent)
    expect(spy.mock.calls[0][0].type).toBe('popstate')
    spy.mockRestore()
  })
})

describe('isPlainLeftClick', () => {
  const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }

  it('accepts a plain primary-button click', () => {
    expect(isPlainLeftClick(plain)).toBe(true)
  })

  it.each([
    ['ctrl', { ctrlKey: true }],
    ['meta', { metaKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['middle button', { button: 1 }],
    ['right button', { button: 2 }],
  ])('rejects a %s click', (_name, overrides) => {
    expect(isPlainLeftClick({ ...plain, ...overrides })).toBe(false)
  })
})
