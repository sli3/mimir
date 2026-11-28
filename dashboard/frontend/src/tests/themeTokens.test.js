import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'

// npm runs this suite from dashboard/frontend, so resolve the CSS from there.
const css = readFileSync(resolve(process.cwd(), 'src/theme/cyberpunk.css'), 'utf8')

/** Read a theme declaration, allowing aligned whitespace and trailing comments. */
function readToken(name) {
  const match = css.match(new RegExp(`${name}\\s*:\\s*([^;]+);`))
  if (!match) throw new Error(`Missing theme token: ${name}`)
  return match[1].trim()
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
  it('gives dim text at least 4.5:1 contrast against the panel background', () => {
    const text = relativeLuminance(readToken('--text-dim'))
    const background = relativeLuminance(readToken('--bg-panel'))
    const contrast = (Math.max(text, background) + 0.05)
      / (Math.min(text, background) + 0.05)

    expect(contrast).toBeGreaterThanOrEqual(4.5)
  })

  it('keeps the minimum label size at least 11 px', () => {
    const labelSize = readToken('--fs-label')

    expect(labelSize).toMatch(/^\d+(?:\.\d+)?px$/)
    expect(parseFloat(labelSize)).toBeGreaterThanOrEqual(11)
  })
})
