/** Resolve a root theme token for canvas drawing, using the fallback when empty. */
export function readThemeToken(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

/** Parse #RRGGBB or #RGB into RGB channels; return null for other formats. */
export function hexToRgb(hex) {
  if (typeof hex !== 'string' || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return null
  const digits = hex.slice(1)
  const expanded = digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits
  return [0, 2, 4].map((offset) => parseInt(expanded.slice(offset, offset + 2), 16))
}

/** Apply alpha to a hex colour, passing through existing rgba and other formats. */
export function withAlpha(colour, alpha) {
  const rgb = hexToRgb(colour)
  return rgb ? `rgba(${rgb.join(', ')}, ${alpha})` : colour
}
