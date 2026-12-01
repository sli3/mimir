import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { DEFAULT_WATERFALL_STOPS } from '../utils/colourmap.js'

// npm runs from dashboard/frontend; check the active glass cockpit theme.
const css = readFileSync(resolve(process.cwd(), 'src/theme/glass-cockpit.css'), 'utf8')

/** Read exactly one declaration, matching the full token name at line start. */
function readToken(name) {
  const matches = [...css.matchAll(new RegExp(`^\\s*${name}\\s*:\\s*([^;]+);`, 'gm'))]
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one theme token: ${name}; found ${matches.length}`)
  }
  return matches[0][1].trim()
}

/** Convert a six-digit hex colour to WCAG 2 relative luminance. */
function relativeLuminance(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) {
    throw new Error(`Expected a six-digit hex colour: ${hex}`)
  }
  const channels = hex.slice(1).match(/.{2}/g).map((channel) => {
    const srgb = parseInt(channel, 16) / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

describe('theme readability tokens', () => {
  it('keeps the waterfall fallback stops equal to the glass cockpit theme colours', () => {
    const tokens = ['noise', 'weak', 'low', 'mid', 'signal', 'strong', 'peak', 'hot', 'hot']
    DEFAULT_WATERFALL_STOPS.forEach(({ r, g, b }, index) => {
      const hex = '#' + [r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')
      expect(hex.toUpperCase()).toBe(readToken(`--wf-${tokens[index]}`).toUpperCase())
    })
  })

  it.each(['--bg', '--surface-1', '--surface-2', '--surface-3'])(
    'gives dim text at least 4.5:1 contrast against %s', (surface) => {
      const text = relativeLuminance(readToken('--text-dim'))
      const background = relativeLuminance(readToken(surface))
      const contrast = (Math.max(text, background) + 0.05)
        / (Math.min(text, background) + 0.05)

      expect(contrast).toBeGreaterThanOrEqual(4.5)
    }
  )

  it('keeps the minimum label size at least 11 px', () => {
    const labelSize = readToken('--fs-label')

    expect(labelSize).toMatch(/^\d+(?:\.\d+)?px$/)
    expect(parseFloat(labelSize)).toBeGreaterThanOrEqual(11)
  })
})
