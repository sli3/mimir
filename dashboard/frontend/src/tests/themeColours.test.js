import { afterEach, describe, expect, it } from 'vitest'
import { readThemeToken, hexToRgb, withAlpha } from '../utils/themeColours.js'

afterEach(() => document.documentElement.style.removeProperty('--test-colour'))

describe('readThemeToken', () => {
  it('returns the fallback for missing and empty tokens', () => {
    expect(readThemeToken('--test-colour', '#123456')).toBe('#123456')
    document.documentElement.style.setProperty('--test-colour', '   ')
    expect(readThemeToken('--test-colour', '#123456')).toBe('#123456')
  })

  it('returns the trimmed computed token value', () => {
    document.documentElement.style.setProperty('--test-colour', '  #abcdef  ')
    expect(readThemeToken('--test-colour', '#123456')).toBe('#abcdef')
  })
})

describe('hexToRgb', () => {
  it.each([
    ['#49D3E8', [73, 211, 232]],
    ['#abc', [170, 187, 204]],
    ['#000', [0, 0, 0]],
    ['#ffffff', [255, 255, 255]],
  ])('parses %s', (hex, rgb) => expect(hexToRgb(hex)).toEqual(rgb))

  it.each(['red', 'rgba(1, 2, 3, 0.5)', '#12', '#1234', '#gggggg', '', null, undefined])(
    'rejects %s', (value) => expect(hexToRgb(value)).toBeNull()
  )
})

describe('withAlpha', () => {
  it('adds alpha to full and short hex colours', () => {
    expect(withAlpha('#49D3E8', 0.35)).toBe('rgba(73, 211, 232, 0.35)')
    expect(withAlpha('#abc', 0)).toBe('rgba(170, 187, 204, 0)')
  })

  it.each(['rgba(1, 2, 3, 0.1)', 'rgb(1, 2, 3)', 'red'])('passes through %s', (colour) => {
    expect(withAlpha(colour, 0.8)).toBe(colour)
  })
})
