import { useRef, useState, useCallback, useEffect, useMemo } from 'react'
import { useSocket } from '../hooks/useSocket.js'
import { useCanvasSize } from '../hooks/useCanvasSize.js'
import { useWaterfall } from '../hooks/useWaterfall.js'
import { freqMatches } from '../utils/frequency.js'
import { readThemeToken, withAlpha } from '../utils/themeColours.js'

export const WATERFALL_LABEL_WIDTH = 0
export const WATERFALL_BORDER_WIDTH = 3

const SAMPLE_RATE_HZ = 2_000_000

// Resolve semantic marker colours when drawing so canvas receives actual colours.
const MARKER_COLOUR_TOKENS = {
  capture: ['--accent', '#49D3E8'],
  record_start: ['--ok', '#3DDC97'],
  record_stop: ['--alert', '#F2706B'],
}
const MARKER_LABEL_PREFIXES = {
  capture: 'CAPTURE',
  record_start: 'REC START',
  record_stop: 'REC STOP',
}

/** Format a marker label timestamp. Matches the frontend convention in
 *  SignalHistoryLog.jsx (toLocaleTimeString en-AU, hour12 false) so the
 *  operator sees the same time format everywhere. Takes the marker's
 *  createdAt (Date.now() at add time) so the label shows WHEN the event
 *  happened, not the wall-clock time at redraw. */
function formatMarkerTime(createdAt) {
  return new Date(createdAt).toLocaleTimeString('en-AU', { hour12: false })
}

/** Draw a device-row marker in CSS coordinates using resolved theme colours.
 *  Skip rows outside the CSS height and preserve the caller's canvas state. */
function drawMarker(ctx, marker, canvasWidth, canvasHeight, dpr) {
  const y = marker.rowOffset / dpr
  if (y < 0 || y >= canvasHeight) return
  const colour = withAlpha(readThemeToken(...MARKER_COLOUR_TOKENS[marker.type]), 0.85)
  ctx.save()
  ctx.strokeStyle = colour
  ctx.lineWidth = 1
  if (marker.type === 'capture') {
    ctx.setLineDash([])
  } else {
    ctx.setLineDash([6, 4])
  }
  ctx.beginPath()
  ctx.moveTo(0, y + 0.5)
  ctx.lineTo(canvasWidth, y + 0.5)
  ctx.stroke()
  ctx.setLineDash([])

  const label = `${MARKER_LABEL_PREFIXES[marker.type]} ${formatMarkerTime(marker.createdAt)}`
  ctx.font = `11px ${readThemeToken('--font-mono', 'monospace')}`
  const textWidth = ctx.measureText(label).width
  const textX = 4
  const textY = Math.min(y + 14, canvasHeight - 2)
  ctx.fillStyle = withAlpha(readThemeToken('--bg-deep', '#0A0F14'), 0.6)
  ctx.fillRect(textX - 2, textY - 11, textWidth + 4, 13)
  ctx.fillStyle = colour
  ctx.fillText(label, textX, textY)
  ctx.restore()
}

/** Waterfall strip configuration for each monitored band.
 *  Seven AU-legal frequencies, each with a display label, name,
 *  and CSS colour variable.  Used by WaterfallStrip to render
 *  the per-band waterfall canvas and by SpectrometerBar for
 *  frequency snapping.  Ordered by frequency ascending.
 *
 *  NOTE: STRIP_CONFIGS, BAND_GROUPS in constants/bands.js, and
 *  FREQ_COLOUR_MAP in SignalHistoryLog.jsx are all
 *  in sync at 162.000 MHz for AIS (Phase 15b — dual-channel centre). */
const STRIP_CONFIGS = [
  { freq_hz: 98000000,   label: '98.0 MHz',    name: 'FM BROADCAST', colourVar: '--neon-cyan'    },
  { freq_hz: 145175000,  label: '145.175 MHz',  name: 'APRS',         colourVar: '--neon-green'  },
  { freq_hz: 127000000,  label: '127.0 MHz',   name: 'AVIATION VHF', colourVar: '--neon-cyan'   },
  { freq_hz: 129125000,  label: '129.125 MHz',  name: 'ACARS',        colourVar: '--neon-amber'  },
  { freq_hz: 915000000,  label: '915.0 MHz',    name: 'ISM / LoRa',   colourVar: '--neon-amber'  },
  { freq_hz: 162000000,  label: '162.000 MHz',  name: 'AIS',          colourVar: '--neon-red'    },
  { freq_hz: 1090000000, label: '1090.0 MHz',   name: 'ADS-B',        colourVar: '--neon-magenta'},
]

/** Render device-pixel waterfall rows with CSS-coordinate overlays and an explicit shared border width. */
function WaterfallStrip({ config, latestPsd, focusedFreq, focusFrequency, singleBand, hideSidebar, device, markers, onStripScroll }) {
  const canvasRef = useRef(null)
  const crosshairRef = useRef(null)
  const canvasSize = useCanvasSize(canvasRef)
  const [crosshairX, setCrosshairX] = useState(null)

  useWaterfall({
    canvasRef,
    psdDb: latestPsd,
    device,
  })

  // Phase 69: cache this strip's marker view until markers or frequency change.
  const stripMarkers = useMemo(
    () => markers.filter((m) => m.freqHz === config.freq_hz),
    [markers, config.freq_hz]
  )

  // Advance markers one device-pixel row on the same PSD/device trigger as
  // useWaterfall; prune against backing height and wait for device information.
  useEffect(() => {
    if (!latestPsd || device == null) return
    onStripScroll(config.freq_hz, canvasSize.pixelHeight)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Match useWaterfall scroll ticks on PSD or device changes only.
  }, [latestPsd, device])

  /**
   * Map a click using the CSS rectangle, independently of the backing DPR.
   *
   * The crosshair is drawn in every mode.  In multi-band overview mode
   * (singleBand=false) the click position is mapped to a frequency and
   * emitted via focusFrequency.  In singleBand mode the mapping is
   * suppressed because an off-centre click would compute a non-STRIP_CONFIG
   * value (e.g. 1089753124 instead of 1090000000).  config.freq_hz is the
   * exact focusedFreq for named bands, so a click outside the band would
   * target a different freq and break the latestUpdate lookup against the
   * strip's data (now matched within 100 kHz tolerance by freqMatches()).
   */
  const handleCanvasClick = useCallback((e) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0) return
    const x = e.clientX - rect.left
    // Draw the crosshair cursor regardless of mode.
    setCrosshairX(x)
    // In singleBand mode, do NOT change the focus frequency.
    // An off-centre click computes a non-STRIP_CONFIG value (e.g. 1089753124
    // instead of 1090000000). config.freq_hz is the exact focusedFreq for
    // named bands, so a click outside the band would target a different
    // freq and break the latestUpdate lookup against the strip's data.
    // In multi-band overview mode (singleBand=false), preserve original behaviour.
    if (!singleBand) {
      const relativeX = x / rect.width
      const freq = config.freq_hz + (relativeX - 0.5) * SAMPLE_RATE_HZ
      focusFrequency(Math.round(freq))
    }
  }, [config.freq_hz, focusFrequency, singleBand])

  // Scale the overlay to device pixels, then draw markers and crosshair in CSS pixels.
  useEffect(() => {
    const canvas = crosshairRef.current
    if (!canvas) return
    if (canvasSize.width === 0 || canvasSize.height === 0) return
    const { width, height, dpr, pixelWidth, pixelHeight } = canvasSize
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)

    // Phase 69: draw markers FIRST so the crosshair (drawn next)
    // renders on top. The drawMarker helper no-ops off-canvas rows.
    for (const marker of stripMarkers) {
      drawMarker(ctx, marker, width, height, dpr)
    }

    if (crosshairX !== null && crosshairX >= 0 && crosshairX <= width) {
      const accent = readThemeToken('--accent', '#49D3E8')
      ctx.strokeStyle = accent
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(crosshairX, 0)
      ctx.lineTo(crosshairX, height)
      ctx.stroke()
      // The label uses the same CSS-width mapping as the click handler.
      const rect = canvasRef.current.getBoundingClientRect()
      if (rect.width <= 0) return
      const relativeX = crosshairX / rect.width
      const freq = config.freq_hz + (relativeX - 0.5) * SAMPLE_RATE_HZ
      const label = (freq / 1e6).toFixed(3) + ' MHz'
      ctx.font = `11px ${readThemeToken('--font-mono', 'monospace')}`
      const labelWidth = ctx.measureText(label).width
      const labelX = Math.max(
        4,
        crosshairX + labelWidth + 8 < width
          ? crosshairX + 4
          : crosshairX - labelWidth - 4
      )
      ctx.fillStyle = accent
      ctx.fillText(label, labelX, 24)
    }
  }, [crosshairX, canvasSize, stripMarkers, config.freq_hz])

  const isActive = config.freq_hz === focusedFreq

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'row',
      flex: 1,
      borderBottom: '1px solid var(--border)',
      // Keep width and style independent of CSS-variable colour parsing.
      borderLeftWidth: WATERFALL_BORDER_WIDTH,
      borderLeftStyle: 'solid',
      borderLeftColor: isActive ? 'var(--border-active)' : 'transparent',
      background: isActive ? 'rgba(0,255,255,0.03)' : 'transparent',
    }}>
      {!hideSidebar && (
        <div
          onClick={() => focusFrequency(config.freq_hz)}
          style={{
            width: singleBand ? 110 : 90,
            flexShrink: 0,
            padding: 4,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          <div style={{
            fontFamily: 'var(--font-display)',
            fontSize: singleBand ? 14 : 9,
            color: `var(${config.colourVar})`,
          }}>
            {config.label}
          </div>
          <div style={{
            fontFamily: 'var(--font-data)',
            fontSize: singleBand ? 13 : 12,
            color: 'var(--text-dim)',
            marginTop: 4,
          }}>
            {config.name}
          </div>
        </div>
      )}
      <div style={{
        flex: 1,
        position: 'relative',
        overflow: 'hidden',
      }}>
        <canvas
          ref={canvasRef}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
          }}
          onClick={handleCanvasClick}
        />
        <canvas
          ref={crosshairRef}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
          }}
        />
      </div>
    </div>
  )
}

export default function WaterfallPanel({ focusedFreq, focusFrequency, singleBand = false, markers = [], onStripScroll = () => {} }) {
  // device is the raw SoapySDR driver string ("hackrf" / "plutosdr") from
  // system_stats — threaded into useWaterfall for per-device colour scaling
  // (Phase 42). Drawing and marker ticks wait until system_stats supplies
  // a non-null device; unknown device strings use the _default profile.
  // Phase 76 third fix: opt out of focus control. WaterfallPanel's own useSocket()
  // instance opens its own socket and holds its own focusedFreqRef, but it has no
  // legitimate opinion about which frequency the dashboard should be focused on.
  // Without skipInitialRetune, this hook's stale 98MHz default would emit
  // set_focus_frequency on every socket connect and silently overwrite the
  // server's single global focus state whenever its resync fires last after
  // pages/DashboardPage.jsx's real focus-control instance. Most visibly broken in --demo mode
  // where it caused ALL classification results to be filtered out of the
  // dashboard because the server's focus kept getting reset to FM.
  const { spectrumUpdates, device } = useSocket({ skipInitialRetune: true })

  const configs = singleBand
    ? (() => {
        // Exact match — user clicked a named band button.
        const exact = STRIP_CONFIGS.find((c) => c.freq_hz === focusedFreq)
        if (exact) return [exact]
        // Custom frequency — synthesise a temporary strip config so the
        // latestPsd lookup matches the actual center_freq_hz the backend
        // emits. Borrow the colour from the nearest named band.
        const nearest = STRIP_CONFIGS.reduce((a, b) =>
          Math.abs(a.freq_hz - focusedFreq) <= Math.abs(b.freq_hz - focusedFreq) ? a : b
        )
        return [{
          freq_hz: focusedFreq,
          label: `${(focusedFreq / 1e6).toFixed(3)} MHz`,
          name: 'CUSTOM',
          colourVar: nearest.colourVar,
        }]
      })()
    : STRIP_CONFIGS

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      width: '100%',
    }}>
      {configs.map((config) => {
        const latestUpdate = spectrumUpdates.find(
          (u) => freqMatches(u.center_freq_hz, config.freq_hz)
        )
        return (
          <WaterfallStrip
            key={config.freq_hz}
            config={config}
            latestPsd={latestUpdate ? latestUpdate.psd_db : null}
            focusedFreq={focusedFreq}
            focusFrequency={focusFrequency}
            singleBand={singleBand}
            hideSidebar={singleBand}
            device={device}
            markers={markers}
            onStripScroll={onStripScroll}
          />
        )
      })}
    </div>
  )
}
