import { useRef, useEffect, useCallback, useState } from 'react'
import { useCanvasSize } from '../hooks/useCanvasSize.js'
import { WATERFALL_LABEL_WIDTH } from './WaterfallPanel.jsx'
import { freqMatches } from '../utils/frequency.js'
import { readThemeToken, withAlpha } from '../utils/themeColours.js'

const SAMPLE_RATE_HZ = 2_000_000
const DB_GUTTER = 40
const MHZ_GUTTER = 18

/** Select the newest spectrum row matching the focused frequency tolerance. */
function findLatestSpectrum(spectrumUpdates, focusedFreq) {
  if (!spectrumUpdates || spectrumUpdates.length === 0 || focusedFreq == null) {
    return null
  }
  for (let i = 0; i < spectrumUpdates.length; i++) {
    if (freqMatches(spectrumUpdates[i].center_freq_hz, focusedFreq)) {
      return spectrumUpdates[i]
    }
  }
  return null
}

/** Draw a DPR-scaled spectrum, axes and display-only crosshair.
 *  thresholdDb is dB above the noise floor; its drawn line is an estimate.
 *  Clear the crosshair on a band change. */
export default function SpectrometerBar({ spectrumUpdates, focusedFreq, thresholdDb = null }) {
  const containerRef = useRef(null)
  const canvasRef = useRef(null)
  const [crosshair, setCrosshair] = useState(null)
  const canvasSize = useCanvasSize(canvasRef)

  // Discard the previous band's cursor before drawing, including a later return
  // to that band. This guarded state adjustment never reads a ref in render.
  if (crosshair !== null && crosshair.focusedFreq !== focusedFreq) {
    setCrosshair(null)
  }

  /**
   * Handle a click on the spectrometer canvas.
   *
   * Use CSS coordinates within the plot, ignoring the dB and MHz gutters.
   * Store a band-keyed cursor for redraw without changing focus frequency.
   */
  const handleClick = useCallback((e) => {
    const canvas = canvasRef.current
    if (!canvas || focusedFreq == null) return
    const rect = canvas.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    const plotWidth = rect.width - DB_GUTTER
    if (plotWidth <= 0 || x < DB_GUTTER || x > rect.width || y < 0 || y > rect.height - MHZ_GUTTER) return
    // The read-only cursor spans the plot width, excluding the dB gutter.
    const relativeX = (x - DB_GUTTER) / plotWidth
    const rawFreq = focusedFreq + (relativeX - 0.5) * SAMPLE_RATE_HZ
    setCrosshair({ x, frequency: rawFreq, focusedFreq })
  }, [focusedFreq])

  // Resolve theme values and reset the DPR transform on every CSS-coordinate draw.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const { width, height, dpr } = canvasSize
    const plotWidth = width - DB_GUTTER
    const plotTop = 8
    const plotBottom = height - MHZ_GUTTER
    const plotHeight = plotBottom - plotTop
    if (plotWidth <= 0 || plotHeight <= 0) return

    const accent = readThemeToken('--accent', '#49D3E8')
    const dim = readThemeToken('--text-dim', '#8FA1B3')
    const grid = readThemeToken('--line', 'rgba(160, 190, 220, .10)')
    const warn = readThemeToken('--warn', '#F2B544')
    const font = readThemeToken('--font-mono', 'monospace')
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.setLineDash([])
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.font = `11px ${font}`
    ctx.fillStyle = readThemeToken('--bg-deep', '#0A0F14')
    ctx.fillRect(0, 0, width, height)

    const latest = findLatestSpectrum(spectrumUpdates, focusedFreq)
    const psd = latest ? latest.psd_db : null
    const finiteBins = psd ? Array.from(psd).filter(Number.isFinite) : []
    let thresholdLevel = null
    if (Number.isFinite(thresholdDb) && finiteBins.length >= 8) {
      // Mirrors features.py NOISE_FLOOR_PERCENTILE (10th percentile). This is
      // an estimate because the backend may measure a different trace.
      const sorted = [...finiteBins].sort((a, b) => a - b)
      const index = 0.1 * (sorted.length - 1)
      const lower = Math.floor(index)
      const upper = Math.ceil(index)
      const noiseFloor = sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower)
      thresholdLevel = noiseFloor + thresholdDb
    }
    const levels = finiteBins.length ? finiteBins : [-100, -20]
    const minLevel = Math.min(...levels, thresholdLevel ?? Infinity)
    const maxLevel = Math.max(...levels, thresholdLevel ?? -Infinity)
    const minDb = Math.floor(minLevel / 10) * 10
    const maxDb = Math.max(minDb + 10, Math.ceil(maxLevel / 10) * 10)
    /** Map a power value to CSS plot height using the rounded dB range. */
    const toY = (value) => plotBottom - ((value - minDb) / (maxDb - minDb)) * plotHeight

    // Label dB ticks at 10 dB, using 20 dB when the vertical spacing is tight.
    const dbStep = plotHeight * 10 / (maxDb - minDb) < 16 ? 20 : 10
    ctx.lineWidth = 1
    for (let db = Math.ceil(minDb / dbStep) * dbStep; db <= maxDb; db += dbStep) {
      const y = toY(db)
      ctx.beginPath()
      ctx.moveTo(DB_GUTTER, y)
      ctx.lineTo(width, y)
      ctx.strokeStyle = grid
      ctx.stroke()
      const label = `${db}`
      ctx.fillStyle = dim
      ctx.fillText(label, Math.max(0, DB_GUTTER - ctx.measureText(label).width - 6), Math.max(11, y + 4))
    }

    if (focusedFreq != null) {
      const startMhz = (focusedFreq - SAMPLE_RATE_HZ / 2) / 1e6
      const endMhz = (focusedFreq + SAMPLE_RATE_HZ / 2) / 1e6
      // The current 2 MHz span uses a readable half-MHz tick interval.
      const mhzStep = 0.5
      const precision = mhzStep < 0.1 ? 3 : 1
      for (let mhz = Math.ceil(startMhz / mhzStep) * mhzStep; mhz <= endMhz; mhz += mhzStep) {
        const x = DB_GUTTER + ((mhz - startMhz) / (endMhz - startMhz)) * plotWidth
        ctx.beginPath()
        ctx.moveTo(x, plotTop)
        ctx.lineTo(x, plotBottom)
        ctx.strokeStyle = grid
        ctx.stroke()
        const label = `${mhz.toFixed(precision)} MHz`
        const labelWidth = ctx.measureText(label).width
        ctx.fillStyle = dim
        ctx.fillText(label, Math.max(DB_GUTTER, Math.min(width - labelWidth, x - labelWidth / 2)), height - 3)
      }
    }

    if (finiteBins.length > 0) {
      // Average bins into CSS-pixel columns; device pixels only affect sharpness.
      const columns = Math.max(1, Math.floor(plotWidth))
      const points = []
      for (let column = 0; column < columns; column++) {
        const start = Math.floor(column * psd.length / columns)
        const end = Math.min(psd.length, Math.max(start + 1, Math.floor((column + 1) * psd.length / columns)))
        let sum = 0
        let count = 0
        for (let bin = start; bin < end; bin++) {
          if (Number.isFinite(psd[bin])) {
            sum += psd[bin]
            count++
          }
        }
        points.push({ x: DB_GUTTER + column * plotWidth / columns, y: toY(count ? sum / count : minDb) })
      }
      ctx.beginPath()
      ctx.moveTo(points[0].x, points[0].y)
      for (let i = 0; i < points.length - 1; i++) {
        const point = points[i]
        const next = points[i + 1]
        ctx.quadraticCurveTo(point.x, point.y, (point.x + next.x) / 2, (point.y + next.y) / 2)
      }
      const last = points[points.length - 1]
      ctx.quadraticCurveTo(last.x, last.y, width, last.y)
      ctx.strokeStyle = accent
      ctx.lineWidth = 1.5
      ctx.stroke()

      ctx.lineTo(width, plotBottom)
      ctx.lineTo(DB_GUTTER, plotBottom)
      ctx.closePath()
      const gradient = ctx.createLinearGradient(0, plotTop, 0, plotBottom)
      gradient.addColorStop(0, withAlpha(accent, 0.35))
      gradient.addColorStop(1, withAlpha(accent, 0))
      ctx.fillStyle = gradient
      ctx.fill()
    } else {
      const y = plotTop + plotHeight / 2
      ctx.beginPath()
      ctx.moveTo(DB_GUTTER, y)
      ctx.lineTo(width, y)
      ctx.strokeStyle = dim
      ctx.lineWidth = 1
      ctx.stroke()
    }

    if (thresholdLevel !== null) {
      const y = toY(thresholdLevel)
      ctx.beginPath()
      ctx.setLineDash([6, 4])
      ctx.moveTo(DB_GUTTER, y)
      ctx.lineTo(width, y)
      ctx.strokeStyle = warn
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.setLineDash([])
      ctx.fillStyle = warn
      ctx.fillText('Threshold', DB_GUTTER + 4, Math.max(11, y - 4))
    }

    if (crosshair !== null && crosshair.focusedFreq === focusedFreq && crosshair.x >= DB_GUTTER && crosshair.x <= width) {
      const cx = crosshair.x
      ctx.beginPath()
      ctx.setLineDash([3, 3])
      ctx.moveTo(cx, plotTop)
      ctx.lineTo(cx, plotBottom)
      ctx.strokeStyle = accent
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.setLineDash([])
      // Keep the read-only frequency label inside the CSS plot area.
      if (crosshair.frequency !== null) {
        const freqLabel = (crosshair.frequency / 1e6).toFixed(3) + ' MHz'
        ctx.font = `11px ${font}`
        const labelWidth = ctx.measureText(freqLabel).width
        const labelX = Math.max(DB_GUTTER + 4, cx + labelWidth + 8 < width ? cx + 4 : cx - labelWidth - 4)
        ctx.fillStyle = accent
        ctx.fillText(freqLabel, labelX, 24)
      }
    }

  }, [spectrumUpdates, focusedFreq, thresholdDb, canvasSize, crosshair])

  return (
    <div
      ref={containerRef}
      style={{
        width: '100%',
        height: '180px',
        flexShrink: 0,
        position: 'relative',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'row',
      }}
    >
      <div style={{ width: WATERFALL_LABEL_WIDTH, flexShrink: 0 }} />
      <canvas
        ref={canvasRef}
        style={{
          flex: 1,
          // Keep the DPR-scaled intrinsic width from expanding the CSS layout.
          minWidth: 0,
          height: '100%',
        }}
        onClick={handleClick}
      />
    </div>
  )
}
