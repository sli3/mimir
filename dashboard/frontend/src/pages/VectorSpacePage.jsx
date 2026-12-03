// Glass cockpit vector space page with an interactive embedding projection.
import React, { useEffect, useMemo, useState } from 'react'
import * as THREE from 'three'
import { Canvas } from '@react-three/fiber'
import { OrbitControls, Grid, Html } from '@react-three/drei'
import HeaderBar from '../components/HeaderBar.jsx'
import {
  VECTOR_COLOUR_MAP,
  VECTOR_BAND_NAMES,
  OTHER_BAND_KEY,
  FALLBACK_COLOUR,
  countPointsByBand,
  getPointColour,
} from '../utils/vectorColours.js'
import { readThemeToken } from '../utils/themeColours.js'
import './VectorSpacePage.css'

function formatNumber(value) {
  if (value === null || value === undefined) return '---'
  const num = Number(value)
  if (Number.isNaN(num)) return '---'
  return num.toLocaleString('en-AU', { maximumFractionDigits: 2 })
}

/** Render point metadata with dim labels and mono values. */
function VectorTooltip({ point }) {
  return (
    <div className="vector-tooltip">
      <div className="vector-tooltip-row">
        <span className="vector-tooltip-label">Label</span>
        <span className="vector-tooltip-value">{point.label || 'unknown'}</span>
      </div>
      <div className="vector-tooltip-row">
        <span className="vector-tooltip-label">Frequency</span>
        <span className="vector-tooltip-value">{formatNumber(point.frequency_hz)} Hz</span>
      </div>
      <div className="vector-tooltip-row">
        <span className="vector-tooltip-label">SNR</span>
        <span className="vector-tooltip-value">{formatNumber(point.snr_db)} dB</span>
      </div>
      <div className="vector-tooltip-row">
        <span className="vector-tooltip-label">Peak</span>
        <span className="vector-tooltip-value">{formatNumber(point.peak_power_db)} dB</span>
      </div>
      <div className="vector-tooltip-row">
        <span className="vector-tooltip-label">Time</span>
        <span className="vector-tooltip-value">{point.timestamp || '---'}</span>
      </div>
    </div>
  )
}

function DataPointComponent({ point, colour }) {
  const [hovered, setHovered] = useState(false)

  return (
    <mesh
      position={[point.x, point.y, point.z]}
      onPointerOver={(event) => {
        event.stopPropagation()
        setHovered(true)
      }}
      onPointerOut={() => setHovered(false)}
    >
      <sphereGeometry args={[0.12, 16, 16]} />
      <meshBasicMaterial
        color={colour}
        transparent
        opacity={0.95}
        blending={THREE.AdditiveBlending}
        depthWrite={false}
      />
      {hovered && (
        <Html distanceFactor={12}>
          <VectorTooltip point={point} />
        </Html>
      )}
    </mesh>
  )
}

const DataPoint = React.memo(DataPointComponent)

const PointsCloud = React.memo(function PointsCloud({ points }) {
  return points.map((point) => (
    <DataPoint key={point.id} point={point} colour={getPointColour(point.label)} />
  ))
})

/** Draw band-coloured points over the resolved glass cockpit grid. */
function Scene({ points, gridCell, gridSection }) {
  return (
    <>
      <ambientLight intensity={0.4} />
      <OrbitControls makeDefault target={[0, 0, 0]} />
      <Grid
        position={[0, -10, 0]}
        args={[40, 40]}
        cellSize={1}
        sectionSize={5}
        cellColor={gridCell}
        sectionColor={gridSection}
        fadeDistance={60}
        infiniteGrid
      />
      <PointsCloud points={points} />
    </>
  )
}

/** Render the title and record, method and sentence-case status tiles. */
function Header({ count, method, status }) {
  const methodText = method ? method.toUpperCase() : 'N/A'
  return (
    <header className="vector-header">
      <div className="vector-header-title">
        <h1>Vector space</h1>
        <span className="vector-header-subtitle">ChromaDB embedding visualisation</span>
      </div>
      <div className="vector-header-stats">
        <div className="vector-header-stat gc-stat-tile">
          <span className="gc-label">Records</span>
          <span className="gc-stat-value num">{count}</span>
        </div>
        <div className="vector-header-stat gc-stat-tile">
          <span className="gc-label">Method</span>
          <span className="gc-stat-value num">{methodText}</span>
        </div>
        <div className="vector-header-stat gc-stat-tile">
          <span className="gc-label">Status</span>
          <span className="gc-stat-value num">{status.charAt(0).toUpperCase() + status.slice(1)}</span>
        </div>
      </div>
    </header>
  )
}

/** Render a glass card of populated band counts inside the canvas container. */
function Legend({ points }) {
  const counts = useMemo(() => countPointsByBand(points), [points])
  const entries = Object.entries(VECTOR_COLOUR_MAP).filter(([key]) => counts[key] > 0)
  if (counts[OTHER_BAND_KEY] > 0) entries.push([OTHER_BAND_KEY, FALLBACK_COLOUR])

  return (
    <aside className="vector-legend gc-card">
      <h2 className="vector-legend-title">Bands</h2>
      <ul className="vector-legend-list">
        {entries.map(([key, colour]) => (
          <li key={key} className="vector-legend-item" data-testid={`vector-legend-item-${key}`}>
            <span className="vector-legend-swatch" style={{ backgroundColor: colour }} />
            <span className="vector-legend-label">{VECTOR_BAND_NAMES[key] || 'OTHER'}</span>
            <span className="vector-legend-count num">{counts[key]}</span>
          </li>
        ))}
        {entries.length === 0 && <li className="vector-legend-empty">No points yet</li>}
      </ul>
    </aside>
  )
}

/** Show a static loading message in a glass card. */
function LoadingState() {
  return (
    <div className="vector-overlay">
      <div className="vector-message gc-card">
        <span>Loading the vector store projection…</span>
      </div>
    </div>
  )
}

/** Show the projection failure and its message in a glass card. */
function ErrorState({ message }) {
  return (
    <div className="vector-overlay">
      <div className="vector-message vector-message-error gc-card">
        <div>Projection failed</div>
        <div className="vector-message-detail">{message || 'Unknown error'}</div>
      </div>
    </div>
  )
}

/** Show the record count and existing capture guidance in a glass card. */
function EmptyState({ count }) {
  return (
    <div className="vector-overlay">
      <div className="vector-message gc-card">
        <div>Not enough data yet</div>
        <div className="vector-message-detail">
          Current record count: {count}. Run <code>./mimir tool capture store</code> to
          populate the vector store with live RF captures.
        </div>
      </div>
    </div>
  )
}

/** Fallback canvas clear colour, used when the --bg theme token cannot be resolved. */
const CANVAS_BG_FALLBACK = '#080F14'

/**
 * Render the glass cockpit projection, themed grid and point-count legend.
 *
 * The WebGL canvas is opaque (alpha: false), so a CSS background alone is
 * hidden behind its clear colour. The --bg theme token is therefore resolved
 * to a real colour string once and applied both as the renderer clear colour
 * and as the canvas element's CSS background.
 */
export default function VectorSpacePage() {
  const canvasBg = useMemo(() => readThemeToken('--bg', CANVAS_BG_FALLBACK), [])
  const gridCell = useMemo(() => readThemeToken('--surface-3', '#212D39'), [])
  const gridSection = useMemo(() => readThemeToken('--accent', '#49D3E8'), [])

  const [state, setState] = useState({
    status: 'loading',
    points: [],
    count: 0,
    method: null,
    error: null,
  })

  useEffect(() => {
    const controller = new AbortController()

    fetch('/api/vectorstore/points', { signal: controller.signal })
      .then((response) => {
        if (!response.ok) {
          return response.json().then((body) => {
            throw new Error(body.error || `HTTP ${response.status}`)
          })
        }
        return response.json()
      })
      .then((data) => {
        if (controller.signal.aborted) return
        if (data.status === 'empty') {
          setState({
            status: 'empty',
            points: [],
            count: data.count || 0,
            method: data.method,
            error: null,
          })
        } else {
          setState({
            status: 'ready',
            points: data.points || [],
            count: data.count || 0,
            method: data.method,
            error: null,
          })
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        setState({
          status: 'error',
          points: [],
          count: 0,
          method: null,
          error: err.message,
        })
      })

    return () => {
      controller.abort()
    }
  }, [])

  return (
    <div className="vector-page">
      <HeaderBar current="vectordb" />
      <Header count={state.count} method={state.method} status={state.status} />
      <div className="vector-canvas-container">
        <Legend points={state.points} />
        <Canvas
          camera={{ position: [18, 12, 18], fov: 50 }}
          gl={{ antialias: true, alpha: false }}
          onCreated={({ gl }) => gl.setClearColor(canvasBg)}
          style={{ background: canvasBg }}
        >
          <Scene points={state.points} gridCell={gridCell} gridSection={gridSection} />
        </Canvas>
        {state.status === 'loading' && <LoadingState />}
        {state.status === 'error' && <ErrorState message={state.error} />}
        {state.status === 'empty' && <EmptyState count={state.count} />}
      </div>
    </div>
  )
}
