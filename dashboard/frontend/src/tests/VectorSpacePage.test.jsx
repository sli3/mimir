import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'

// Stand-in WebGL renderer handed to Canvas onCreated, so tests can check the clear colour.
const mockGl = vi.hoisted(() => ({ setClearColor: vi.fn() }))

vi.mock('@react-three/fiber', () => ({
  Canvas: ({ style, onCreated }) => {
    onCreated?.({ gl: mockGl })
    return <div data-testid="canvas" style={style} />
  },
}))

vi.mock('@react-three/drei', () => ({
  OrbitControls: () => null,
  Grid: () => null,
  Html: ({ children }) => <div>{children}</div>,
}))

import VectorSpacePage from '../pages/VectorSpacePage.jsx'
import {
  VECTOR_COLOUR_MAP,
  VECTOR_BAND_NAMES,
  OTHER_BAND_KEY,
  FALLBACK_COLOUR,
  countPointsByBand,
  normaliseLabel,
  getPointColour,
} from '../utils/vectorColours.js'

describe('VectorSpacePage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    document.body.className = ''
  })

  it('renders navigation, loading state and a legend inside the canvas container initially', () => {
    global.fetch = vi.fn(() => new Promise(() => {}))
    render(<VectorSpacePage />)
    expect(screen.getByRole('heading', { level: 1, name: 'Vector space' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Vector space' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByText(/Loading the vector store projection/)).toBeInTheDocument()
    expect(screen.getByRole('complementary').parentElement).toHaveClass('vector-canvas-container')
  })

  it('renders empty state when store has no records', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ status: 'empty', count: 0, method: null, points: [] }),
      })
    )
    render(<VectorSpacePage />)
    await waitFor(() => {
      expect(screen.getByText(/Not enough data yet/)).toBeInTheDocument()
    })
    expect(screen.getByText(/mimir tool capture store/)).toBeInTheDocument()
  })

  it('renders header with record count and reduction method', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            status: 'ok',
            count: 3,
            method: 'pca',
            points: [
              { id: 'r1', x: 1, y: 2, z: 3, label: 'FM_broadcast' },
              { id: 'r2', x: 4, y: 5, z: 6, label: 'ADS_B' },
            ],
          }),
      })
    )
    render(<VectorSpacePage />)
    await waitFor(() => {
      expect(screen.getByText('3')).toBeInTheDocument()
    })
    expect(screen.getByText('PCA')).toBeInTheDocument()
  })

  it('renders error state when fetch fails', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: 'projection failed' }),
      })
    )
    render(<VectorSpacePage />)
    await waitFor(() => {
      expect(screen.getByText(/Projection failed/)).toBeInTheDocument()
    })
    expect(screen.getByText(/projection failed/)).toBeInTheDocument()
  })

  it('paints the opaque canvas with the resolved theme background and adds no body class', () => {
    global.fetch = vi.fn(() => new Promise(() => {}))
    mockGl.setClearColor.mockClear()
    document.documentElement.style.setProperty('--bg', '#0c1218')
    document.body.className = 'existing-theme'
    const { unmount } = render(<VectorSpacePage />)
    expect(document.body.className).toBe('existing-theme')
    expect(mockGl.setClearColor).toHaveBeenCalledWith('#0c1218')
    expect(screen.getByTestId('canvas')).toHaveStyle({ background: '#0c1218' })
    unmount()
    expect(document.body.className).toBe('existing-theme')
    document.documentElement.style.removeProperty('--bg')
  })

  it('falls back to the dark default clear colour when the --bg token is unset', () => {
    global.fetch = vi.fn(() => new Promise(() => {}))
    mockGl.setClearColor.mockClear()
    document.documentElement.style.removeProperty('--bg')
    render(<VectorSpacePage />)
    expect(mockGl.setClearColor).toHaveBeenCalledWith('#080F14')
  })

  it('shows populated band names and counts in colour-map order with OTHER last', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          status: 'ok',
          count: 4,
          method: 'pca',
          points: [
            { id: 'r1', x: 1, y: 2, z: 3, label: 'Some_Other_Label' },
            { id: 'r2', x: 2, y: 3, z: 4, label: 'ADS_B' },
            { id: 'r3', x: 3, y: 4, z: 5, label: 'FM_broadcast' },
            { id: 'r4', x: 4, y: 5, z: 6, label: 'FM_broadcast' },
          ],
        }),
      })
    )
    render(<VectorSpacePage />)
    await screen.findByTestId('vector-legend-item-fm_broadcast')

    const legend = within(screen.getByRole('complementary'))
    const items = legend.getAllByRole('listitem')
    expect(items.map((item) => item.dataset.testid)).toEqual([
      'vector-legend-item-fm_broadcast',
      'vector-legend-item-adsb',
      'vector-legend-item-other',
    ])
    for (const [index, [name, count, colour]] of [
      ['FM', '2', VECTOR_COLOUR_MAP.fm_broadcast],
      ['ADS-B', '1', VECTOR_COLOUR_MAP.adsb],
      ['OTHER', '1', FALLBACK_COLOUR],
    ].entries()) {
      expect(within(items[index]).getByText(name)).toHaveClass('vector-legend-label')
      expect(within(items[index]).getByText(count)).toHaveClass('vector-legend-count')
      expect(items[index].querySelector('.vector-legend-swatch')).toHaveStyle({ backgroundColor: colour })
    }
    for (const key of ['ism_915', 'aviation_vhf', 'aprs', 'acars', 'ais', 'unknown']) {
      expect(legend.queryByTestId(`vector-legend-item-${key}`)).not.toBeInTheDocument()
    }
    for (const key of Object.keys(VECTOR_COLOUR_MAP)) {
      expect(legend.queryByText(key)).not.toBeInTheDocument()
    }
    expect(legend.queryByText('No points yet')).not.toBeInTheDocument()
  })

  it('counts a null label under UNKNOWN in the legend', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          status: 'ok',
          count: 1,
          method: 'pca',
          points: [{ id: 'r1', x: 1, y: 2, z: 3, label: null }],
        }),
      })
    )
    render(<VectorSpacePage />)
    const item = await screen.findByTestId('vector-legend-item-unknown')
    expect(within(item).getByText('UNKNOWN')).toHaveClass('vector-legend-label')
    expect(within(item).getByText('1')).toHaveClass('vector-legend-count')
    expect(item.querySelector('.vector-legend-swatch')).toHaveStyle({ backgroundColor: VECTOR_COLOUR_MAP.unknown })
    expect(screen.queryByTestId('vector-legend-item-other')).not.toBeInTheDocument()
  })

  it('shows No points yet as the only legend item while loading', () => {
    global.fetch = vi.fn(() => new Promise(() => {}))
    render(<VectorSpacePage />)
    const legend = within(screen.getByRole('complementary'))
    expect(legend.getByText('Bands')).toBeInTheDocument()
    expect(legend.getAllByRole('listitem')).toEqual([legend.getByText('No points yet')])
    expect(legend.getByText('No points yet')).toHaveClass('vector-legend-empty')
  })
})

describe('VECTOR_BAND_NAMES', () => {
  it('covers every colour-map key with its dashboard band name', () => {
    expect(Object.keys(VECTOR_BAND_NAMES)).toEqual(Object.keys(VECTOR_COLOUR_MAP))
    expect(VECTOR_BAND_NAMES).toEqual({
      fm_broadcast: 'FM',
      adsb: 'ADS-B',
      ism_915: 'ISM',
      aviation_vhf: 'AVIATION',
      aprs: 'APRS',
      acars: 'ACARS',
      ais: 'AIS',
      unknown: 'UNKNOWN',
    })
  })
})

describe('countPointsByBand', () => {
  it('counts known labels under their normalised colour-map keys', () => {
    expect(countPointsByBand([
      { label: 'FM_broadcast' },
      { label: 'FM broadcast' },
      { label: 'ADS_B' },
      { label: 'ISM_LoRa' },
      { label: 'Aviation_VHF' },
      { label: 'APRS' },
      { label: 'ACARS' },
      { label: 'AIS' },
    ])).toEqual({ fm_broadcast: 2, adsb: 1, ism_915: 1, aviation_vhf: 1, aprs: 1, acars: 1, ais: 1 })
  })

  it('groups unrecognised labels under other', () => {
    expect(OTHER_BAND_KEY).toBe('other')
    expect(countPointsByBand([
      { label: 'Some_Other_Label' },
      { label: 'another band' },
    ])).toEqual({ [OTHER_BAND_KEY]: 2 })
  })

  it('counts null and missing labels under unknown', () => {
    expect(countPointsByBand([{ label: null }, {}])).toEqual({ unknown: 2 })
  })

  it('returns an empty object for an empty array', () => {
    expect(countPointsByBand([])).toEqual({})
  })

  it('returns an empty object for null, undefined or non-array input', () => {
    expect(countPointsByBand(null)).toEqual({})
    expect(countPointsByBand(undefined)).toEqual({})
    expect(countPointsByBand({ label: 'FM_broadcast' })).toEqual({})
    expect(countPointsByBand('FM_broadcast')).toEqual({})
  })
})

describe('VECTOR_COLOUR_MAP', () => {
  it('contains all expected band keys', () => {
    expect(VECTOR_COLOUR_MAP).toHaveProperty('fm_broadcast')
    expect(VECTOR_COLOUR_MAP).toHaveProperty('adsb')
    expect(VECTOR_COLOUR_MAP).toHaveProperty('ism_915')
    expect(VECTOR_COLOUR_MAP).toHaveProperty('aviation_vhf')
    expect(VECTOR_COLOUR_MAP).toHaveProperty('aprs')
    expect(VECTOR_COLOUR_MAP).toHaveProperty('acars')
    expect(VECTOR_COLOUR_MAP).toHaveProperty('ais')
    expect(VECTOR_COLOUR_MAP).toHaveProperty('unknown')
  })

  it('uses the exact colours from the phase spec', () => {
    expect(VECTOR_COLOUR_MAP.fm_broadcast).toBe('#00f0ff')
    expect(VECTOR_COLOUR_MAP.adsb).toBe('#ff2a6d')
    expect(VECTOR_COLOUR_MAP.ism_915).toBe('#05ffa1')
    expect(VECTOR_COLOUR_MAP.aviation_vhf).toBe('#fcee0a')
    expect(VECTOR_COLOUR_MAP.aprs).toBe('#ff8a00')
    expect(VECTOR_COLOUR_MAP.acars).toBe('#b400ff')
    expect(VECTOR_COLOUR_MAP.ais).toBe('#2d7bff')
    expect(VECTOR_COLOUR_MAP.unknown).toBe('#f5f5f5')
  })
})

describe('normaliseLabel', () => {
  it('maps known store labels to colour-map keys', () => {
    expect(normaliseLabel('FM_broadcast')).toBe('fm_broadcast')
    expect(normaliseLabel('Aviation_VHF')).toBe('aviation_vhf')
    expect(normaliseLabel('ACARS')).toBe('acars')
    expect(normaliseLabel('APRS')).toBe('aprs')
    expect(normaliseLabel('AIS')).toBe('ais')
    expect(normaliseLabel('ISM_LoRa')).toBe('ism_915')
    expect(normaliseLabel('ADS_B')).toBe('adsb')
  })

  it('returns lowercased underscore key for unknown labels', () => {
    expect(normaliseLabel('Some_Other_Label')).toBe('some_other_label')
  })

  it('treats null/undefined as unknown', () => {
    expect(normaliseLabel(null)).toBe('unknown')
    expect(normaliseLabel(undefined)).toBe('unknown')
  })
})

describe('getPointColour', () => {
  it('returns the correct colour for known labels', () => {
    expect(getPointColour('FM_broadcast')).toBe('#00f0ff')
    expect(getPointColour('ADS_B')).toBe('#ff2a6d')
    expect(getPointColour('ISM_LoRa')).toBe('#05ffa1')
  })

  it('returns unknown colour for nullish labels', () => {
    expect(getPointColour(null)).toBe('#f5f5f5')
    expect(getPointColour(undefined)).toBe('#f5f5f5')
  })

  it('returns fallback grey for unrecognised labels', () => {
    expect(getPointColour('totally_unknown_band')).toBe('#888888')
  })
})
