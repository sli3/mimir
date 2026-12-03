import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'

import ReplayPage, { burstIntensity } from '../pages/ReplayPage.jsx'

const BASE_REPLAY_RESULT = {
  file_metadata: {
    path: '/tmp/capture_98000000hz_20260819_120000.sigmf-meta',
    core_frequency_hz: 98_000_000,
    core_sample_rate_hz: 2_000_000,
    core_datatype: 'cf32_le',
    mimir_device_profile: 'hackrf',
    fingerprint_field: 'mimir:fingerprint',
  },
  band_resolution: {
    band_key: 'fm_broadcast',
    match: 'exact',
    band_center_freq_hz: 98_000_000,
    profile_source: 'hackrf_base',
  },
  summary: {
    total_chunks: 1,
    matched_chunks: 1,
    mismatched_chunks: 0,
  },
}

/** Build comparison fields including the API's exponential delta hint. */
function buildFieldResults(overrides = {}) {
  return {
    peak_freq_hz: { saved: 98_000_000, replayed: 98_000_000, match: true },
    peak_power_db: { saved: -20.0, replayed: -20.1, match: true, delta_db: -0.1 },
    noise_floor_db: { saved: -45.0, replayed: -45.0, match: true, delta_db: 0.0 },
    snr_db: { saved: 25.0, replayed: 24.9, match: true, delta_db: -0.1 },
    bandwidth_hz: { saved: 100_000, replayed: 100_000, match: true },
    occupied_bins: { saved: 102, replayed: 102, match: true },
    spectral_flatness: { saved: 0.123, replayed: 0.123, match: true, delta: 0.0, delta_format: 'exponential' },
    ...overrides,
  }
}

function buildOneShotResult(overrides = {}, replayedFingerprint = {}) {
  return {
    ...BASE_REPLAY_RESULT,
    summary: { total_chunks: 1, matched_chunks: 1, mismatched_chunks: 0 },
    per_chunk_results: [
      {
        replayed_fingerprint: replayedFingerprint,
        saved_fingerprint: {},
        comparison: {
          tolerance_db: 0.1,
          all_match: true,
          field_results: buildFieldResults(),
        },
      },
    ],
    ...overrides,
  }
}

function buildRecordResult(chunks = 5, mismatchIndex = -1, burstOverrides = {}) {
  const perChunkResults = Array.from({ length: chunks }, (_, idx) => {
    const allMatch = idx !== mismatchIndex
    const burst = burstOverrides[idx] ?? {}
    return {
      replayed_fingerprint: burst,
      saved_fingerprint: {},
      sample_start: idx * 16384,
      sample_count: 16384,
      timestamp_sec: idx,
      comparison: {
        tolerance_db: 0.1,
        all_match: allMatch,
        field_results: buildFieldResults(
          allMatch
            ? {}
            : {
                snr_db: { saved: 25.0, replayed: 30.5, match: false, delta_db: 5.5 },
              }
        ),
      },
    }
  })
  return {
    ...BASE_REPLAY_RESULT,
    file_metadata: {
      ...BASE_REPLAY_RESULT.file_metadata,
      fingerprint_field: 'mimir:fingerprint_sequence',
    },
    summary: {
      total_chunks: chunks,
      matched_chunks: chunks - (mismatchIndex >= 0 ? 1 : 0),
      mismatched_chunks: mismatchIndex >= 0 ? 1 : 0,
    },
    per_chunk_results: perChunkResults,
  }
}

function mockFetchCaptures(captures = []) {
  return vi.fn(() =>
    Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ captures }),
    })
  )
}

function mockFetchForCaptureAndReplay(captureEntry, replayResult) {
  return vi.fn((url) => {
    if (url === '/api/captures') {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ captures: [captureEntry] }),
      })
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(replayResult),
    })
  })
}

async function selectFirstCapture() {
  const firstRow = screen.getByTestId(/^capture-row-/)
  await act(async () => {
    fireEvent.click(firstRow)
  })
}

describe('ReplayPage replay hardening', () => {
  const capture = {
    filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
    mode: 'oneshot',
    chunk_count: 1,
    core_frequency_hz: 98_000_000,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    document.body.className = ''
  })

  it('keeps replay styling on its shell without adding a body class', async () => {
    global.fetch = mockFetchCaptures()
    document.body.className = 'existing-theme'
    const { unmount } = render(<ReplayPage />)
    await screen.findByTestId('captures-empty')
    expect(screen.getByRole('heading', { level: 1, name: 'Replay' })).toBeInTheDocument()
    expect(document.body.className).toBe('existing-theme')
    unmount()
    expect(document.body.className).toBe('existing-theme')
  })

  it.each(['fetch', 'body'])('Back aborts a pending %s and ignores its late result', async (phase) => {
    let finishReplay
    let replaySignal
    const pending = new Promise((resolve) => { finishReplay = resolve })
    const result = buildOneShotResult()
    vi.stubGlobal('fetch', vi.fn((url, options) => {
      if (url === '/api/captures') {
        return Promise.resolve({ ok: true, json: async () => ({ captures: [capture] }) })
      }
      replaySignal = options.signal
      return phase === 'fetch'
        ? pending
        : Promise.resolve({ ok: true, json: () => pending })
    }))
    render(<ReplayPage />)
    await screen.findByTestId('captures-list')
    await selectFirstCapture()
    expect(screen.getByTestId('replay-loading')).toBeInTheDocument()
    expect(replaySignal.aborted).toBe(false)
    await act(async () => { fireEvent.click(screen.getByTestId('replay-back-link')) })
    expect(replaySignal.aborted).toBe(true)
    await screen.findByTestId('captures-list')
    // Resolve even though the signal was aborted, as a delayed server response might.
    await act(async () => {
      finishReplay(phase === 'fetch' ? { ok: true, json: async () => result } : result)
    })
    expect(screen.queryByTestId('replay-oneshot-result')).not.toBeInTheDocument()
    expect(screen.queryByTestId('replay-loading')).not.toBeInTheDocument()
    expect(screen.getByTestId('captures-list')).toBeInTheDocument()
  })

  it.each(['oneshot', 'record'])('uses delta_format on %s rows independently of the name', async (mode) => {
    const result = mode === 'oneshot' ? buildOneShotResult() : buildRecordResult(1)
    result.per_chunk_results[0].comparison.field_results = {
      custom_measurement: {
        saved: 0.1, replayed: 0.1000000005, match: true,
        delta: 5e-10, delta_format: 'exponential',
      },
      spectral_flatness: { saved: 0.1, replayed: 0.1, match: true, delta: 0 },
    }
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(capture, result))
    render(<ReplayPage />)
    await screen.findByTestId('captures-list')
    await selectFirstCapture()
    const row = await screen.findByTestId('replay-field-row-custom_measurement')
    expect(row).toHaveTextContent('(5.00e-10)')
    expect(screen.getByTestId('replay-field-row-spectral_flatness')).not.toHaveTextContent('e+')
  })

  it.each([
    ['oneshot', null], ['record', null],
    ['oneshot', undefined], ['record', undefined],
  ])('renders missing numeric values in %s results as dashes (%s)', async (mode, missing) => {
    const result = mode === 'oneshot'
      ? buildOneShotResult({}, { is_burst: true, burst_excess_db: missing })
      : buildRecordResult(1, -1, { 0: { is_burst: true, burst_excess_db: missing } })
    result.file_metadata = { ...result.file_metadata, core_frequency_hz: missing }
    result.per_chunk_results[0].comparison.field_results = {
      snr_db: { saved: missing, replayed: missing, match: true, delta_db: missing },
      spectral_flatness: {
        saved: missing, replayed: missing, match: true,
        delta: missing, delta_format: 'exponential',
      },
    }
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(capture, result))
    render(<ReplayPage />)
    await screen.findByTestId('captures-list')
    await selectFirstCapture()
    const flatness = await screen.findByTestId('replay-field-row-spectral_flatness')
    expect(flatness).toHaveTextContent('Saved --- → Replayed --- (---)')
    const snr = screen.getByTestId('replay-field-row-snr_db')
    expect(snr).toHaveTextContent('Saved --- → Replayed ---')
    if (missing === null) expect(snr).toHaveTextContent('(--- dB)')
    expect(snr).not.toHaveTextContent('+0.00')
    expect(flatness).not.toHaveTextContent('0.00e+')
    expect(screen.getByTestId('replay-info-line')).toHaveTextContent('--- MHz')
    if (mode === 'oneshot') {
      expect(screen.getByTestId('replay-burst-badge')).toHaveTextContent('Burst ---dB')
    } else {
      expect(screen.getByTestId('replay-burst-row-0')).toHaveTextContent('Replayed --- dB')
      expect(screen.getByTestId('burst-stat-burst-range')).toHaveTextContent('no bursts detected')
      expect(screen.getByTestId('burst-stat-full-range')).toHaveTextContent('—')
    }
  })
})

describe('ReplayPage picker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.className = ''
  })

  it('explains replay and labels the five capture columns for a non-empty list', async () => {
    vi.stubGlobal('fetch', mockFetchCaptures([{
      filename: 'fm.sigmf-meta', mode: 'oneshot', chunk_count: 1,
      core_frequency_hz: 98_000_000,
    }]))
    render(<ReplayPage />)
    const help = await screen.findByTestId('replay-picker-help')
    expect(help).toHaveTextContent("Select a capture to recompute its fingerprint from the saved samples under today's thresholds and compare it, field by field, with the values saved when it was recorded. No radio is used.")
    const columns = screen.getByTestId('replay-picker-columns')
    expect(columns.tagName).toBe('DIV')
    expect(columns).toHaveAttribute('aria-hidden', 'true')
    expect(Array.from(columns.children, (column) => column.textContent))
      .toEqual(['Frequency', 'Device', 'Captured', 'Chunks', 'Mode'])
    expect(Array.from(columns.children, (column) => column.className)).toEqual([
      'replay-row-freq', 'replay-row-device', 'replay-row-time',
      'replay-row-chunks', 'replay-row-mode',
    ])
    expect(within(columns).queryByRole('button')).not.toBeInTheDocument()
  })

  it.each(['empty', 'loading', 'failure'])('omits picker help and columns in the %s state', async (state) => {
    const fetchMock = mockFetchCaptures()
    if (state === 'loading') {
      fetchMock.mockImplementationOnce(() => new Promise(() => {}))
    } else if (state === 'failure') {
      fetchMock.mockResolvedValueOnce({
        ok: false, status: 500,
        json: async () => ({ error: 'internal_error', detail: 'disk unreadable' }),
      })
    }
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await screen.findByTestId(`captures-${state}`)
    expect(screen.queryByTestId('replay-picker-help')).not.toBeInTheDocument()
    expect(screen.queryByTestId('replay-picker-columns')).not.toBeInTheDocument()
  })

  it('groups captures in canonical band order and preserves API order within OTHER', async () => {
    const captures = [
      ['unknown-frequency', 300_000_000],
      ['ism', 915_825_000],
      ['adsb', 1_090_030_000],
      ['fm', 98_000_000],
      ['missing-frequency', null],
    ].map(([name, frequency]) => ({
      filename: `${name}.sigmf-meta`, mode: 'oneshot', chunk_count: 1,
      core_frequency_hz: frequency,
    }))
    vi.stubGlobal('fetch', mockFetchCaptures(captures))
    render(<ReplayPage />)
    const list = await screen.findByTestId('captures-list')
    expect(within(list).getAllByTestId(/^replay-group-/).map((group) => group.dataset.testid))
      .toEqual(['replay-group-FM', 'replay-group-ADS-B', 'replay-group-ISM', 'replay-group-OTHER'])
    for (const [label, name] of [['FM', 'fm'], ['ADS-B', 'adsb'], ['ISM', 'ism']]) {
      const group = screen.getByTestId(`replay-group-${label}`)
      expect(group.tagName).toBe('SECTION')
      expect(within(group).getByText(`${label} · 1`)).toBeInTheDocument()
      expect(within(group).getByTestId(`capture-row-${name}.sigmf-meta`)).toBeInTheDocument()
    }
    const other = screen.getByTestId('replay-group-OTHER')
    expect(within(other).getByText('OTHER · 2')).toBeInTheDocument()
    expect(within(other).getAllByRole('button').map((row) => row.dataset.testid)).toEqual([
      'capture-row-unknown-frequency.sigmf-meta', 'capture-row-missing-frequency.sigmf-meta',
    ])
  })

  it.each([NaN, Infinity, -Infinity, 100_100_000, 119_000_000])(
    'groups non-finite or non-canonical frequencies under OTHER (%s)', async (frequency) => {
      vi.stubGlobal('fetch', mockFetchCaptures([{
        filename: 'other.sigmf-meta', mode: 'oneshot', chunk_count: 1,
        core_frequency_hz: frequency,
      }]))
      render(<ReplayPage />)
      const group = await screen.findByTestId('replay-group-OTHER')
      expect(within(group).getByText('OTHER · 1')).toBeInTheDocument()
      expect(within(group).getByTestId('capture-row-other.sigmf-meta')).toBeInTheDocument()
    }
  )

  it('starts a replay when a capture inside a band group is selected', async () => {
    const capture = {
      filename: 'fm.sigmf-meta', mode: 'oneshot', chunk_count: 1,
      core_frequency_hz: 98_000_000,
    }
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(capture, buildOneShotResult()))
    render(<ReplayPage />)
    const group = await screen.findByTestId('replay-group-FM')
    await act(async () => {
      fireEvent.click(within(group).getByTestId('capture-row-fm.sigmf-meta'))
    })
    expect(await screen.findByTestId('replay-oneshot-result')).toBeInTheDocument()
    expect(screen.queryByTestId('captures-list')).not.toBeInTheDocument()
  })

  it('renders replay navigation and the loading state while captures are loading', async () => {
    const deferred = {}
    const jsonPromise = new Promise((resolve) => { deferred.resolveJson = resolve })
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => jsonPromise,
      })
    )
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    expect(screen.getByRole('link', { name: 'Replay' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTestId('captures-loading')).toHaveTextContent('Loading captures…')
    await act(async () => {
      deferred.resolveJson({ captures: [] })
    })
    await waitFor(() => expect(screen.getByTestId('captures-empty')).toBeInTheDocument())
  })

  it('renders the empty state when no captures exist', async () => {
    vi.stubGlobal('fetch', mockFetchCaptures())
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-empty')).toBeInTheDocument())
    expect(screen.getByTestId('captures-empty')).toHaveTextContent('No captures recorded yet')
  })

  it('renders the failure state when /api/captures fails', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: 'internal_error', detail: 'disk unreadable' }),
      })
    )
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-failure')).toBeInTheDocument())
    expect(screen.getByTestId('captures-failure')).toHaveTextContent('disk unreadable')
  })

  it('renders a capture row with frequency, device, timestamp, chunks, and mode badge', async () => {
    const captures = [
      {
        filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
        mode: 'oneshot',
        chunk_count: 1,
        core_frequency_hz: 98_000_000,
        device: 'hackrf',
        timestamp: '2026-08-19T12:00:00',
      },
      {
        filename: 'capture_915000000hz_20260819_130000.sigmf-meta',
        mode: 'record',
        chunk_count: 5,
        core_frequency_hz: 915_000_000,
        device: 'plutosdr',
        timestamp: '2026-08-19T13:00:00',
      },
    ]
    vi.stubGlobal('fetch', mockFetchCaptures(captures))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    const oneshotRow = screen.getByTestId('capture-row-capture_98000000hz_20260819_120000.sigmf-meta')
    expect(oneshotRow).toHaveTextContent('98.0 MHz')
    expect(oneshotRow).toHaveTextContent('hackrf')
    expect(oneshotRow).toHaveTextContent('19 Aug 2026')
    expect(oneshotRow).toHaveTextContent('1 chunk')
    expect(oneshotRow).toHaveTextContent('[oneshot]')
    const recordRow = screen.getByTestId('capture-row-capture_915000000hz_20260819_130000.sigmf-meta')
    expect(recordRow).toHaveTextContent('915.0 MHz')
    expect(recordRow).toHaveTextContent('plutosdr')
    expect(recordRow).toHaveTextContent('5 chunks')
    expect(recordRow).toHaveTextContent('[record]')
  })

  it('does not allow clicking rows with mode unknown', async () => {
    const captures = [
      {
        filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
        mode: 'unknown',
        chunk_count: 0,
        core_frequency_hz: null,
        device: null,
        timestamp: '2026-08-19T12:00:00',
        error: 'metadata parse error',
      },
    ]
    vi.stubGlobal('fetch', mockFetchCaptures(captures))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    const row = screen.getByTestId('capture-row-capture_98000000hz_20260819_120000.sigmf-meta')
    expect(row).toBeDisabled()
  })
})

describe('ReplayPage results view — one-shot', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.className = ''
  })

  it('renders the info line, status dot, label, and all seven field rows', async () => {
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'oneshot',
              chunk_count: 1,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(buildOneShotResult()),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-info-line')).toBeInTheDocument())
    expect(screen.getByTestId('replay-info-line')).toHaveTextContent('fm_broadcast · 98.0 MHz · exact · hackrf_base')
    expect(screen.getByText('Exact match')).toBeInTheDocument()
    const expectedFields = [
      'peak_freq_hz',
      'peak_power_db',
      'noise_floor_db',
      'snr_db',
      'bandwidth_hz',
      'occupied_bins',
      'spectral_flatness',
    ]
    for (const field of expectedFields) {
      expect(screen.getByTestId(`replay-field-row-${field}`)).toBeInTheDocument()
    }
  })
})

describe('ReplayPage results view — record-mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.className = ''
  })

  it('renders a grid of five cells and the summary line', async () => {
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'record',
              chunk_count: 5,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(buildRecordResult(5)),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-record-result')).toBeInTheDocument())
    expect(screen.getByTestId('replay-record-result')).toHaveTextContent('5/5 chunks matched · 0 mismatched')
    for (let i = 0; i < 5; i += 1) {
      expect(screen.getByTestId(`replay-chunk-cell-${i}`)).toBeInTheDocument()
    }
  })

  it('renders record-mode grid for a single-entry sequence capture', async () => {
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'record',
              chunk_count: 1,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(buildRecordResult(1)),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-record-result')).toBeInTheDocument())
    expect(screen.getByTestId('replay-record-result')).toHaveTextContent('1/1 chunks matched · 0 mismatched')
    expect(screen.getByTestId('replay-chunk-cell-0')).toBeInTheDocument()
    expect(screen.queryByTestId('replay-oneshot-result')).not.toBeInTheDocument()
  })

  it('clicking a matched cell shows that chunk detail with all seven fields', async () => {
    const result = buildRecordResult(5)
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'record',
              chunk_count: 5,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(result),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-chunk-cell-2')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByTestId('replay-chunk-cell-2'))
    })
    await waitFor(() => expect(screen.getByTestId('replay-chunk-detail')).toBeInTheDocument())
    expect(screen.getByText('Chunk 3 detail')).toBeInTheDocument()
    const expectedFields = [
      'peak_freq_hz',
      'peak_power_db',
      'noise_floor_db',
      'snr_db',
      'bandwidth_hz',
      'occupied_bins',
      'spectral_flatness',
    ]
    for (const field of expectedFields) {
      expect(screen.getByTestId(`replay-field-row-${field}`)).toBeInTheDocument()
    }
  })

  it('clicking a mismatched cell shows mismatched fields in danger colour', async () => {
    const result = buildRecordResult(5, 3)
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'record',
              chunk_count: 5,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(result),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-chunk-cell-3')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByTestId('replay-chunk-cell-3'))
    })
    await waitFor(() => expect(screen.getByTestId('replay-chunk-detail')).toBeInTheDocument())
    const snrRow = screen.getByTestId('replay-field-row-snr_db')
    expect(snrRow).toHaveTextContent('Saved 25 → Replayed 30.5 (+5.50 dB)')
    expect(snrRow.style.color).toBe('var(--alert)')
  })
})

describe('ReplayPage back navigation and failures', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.className = ''
  })

  it('clicking Back returns to the picker without a page reload', async () => {
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'oneshot',
              chunk_count: 1,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(buildOneShotResult()),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-oneshot-result')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByTestId('replay-back-link'))
    })
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(3) // captures + replay + refetch-captures, no page reload
  })

  it('refetches /api/captures when Back is pressed', async () => {
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'oneshot',
              chunk_count: 1,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(buildOneShotResult()),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-oneshot-result')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByTestId('replay-back-link'))
    })
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    const capturesCalls = fetchMock.mock.calls.filter(([url]) => url === '/api/captures')
    expect(capturesCalls.length).toBe(2)
  })

  it('maps busy (503) to the specific retry message', async () => {
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'oneshot',
              chunk_count: 1,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: false,
        status: 503,
        json: () => Promise.resolve({ error: 'busy', detail: 'another replay is in progress' }),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-failure')).toBeInTheDocument())
    expect(screen.getByTestId('replay-failure')).toHaveTextContent(
      'Previous replay is still finishing on the server — try again in a moment'
    )
  })

  it('maps replay_failed and other error codes to the generic failure message', async () => {
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'oneshot',
              chunk_count: 1,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'replay_failed', detail: 'no fingerprint field' }),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-failure')).toBeInTheDocument())
    expect(screen.getByTestId('replay-failure')).toHaveTextContent(
      'Replay failed: no fingerprint field'
    )
  })

  it('maps network/transport errors to the transport message', async () => {
    const fetchMock = vi.fn((url) => {
      if (url === '/api/captures') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            captures: [{
              filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
              mode: 'oneshot',
              chunk_count: 1,
              core_frequency_hz: 98_000_000,
              device: 'hackrf',
              timestamp: '2026-08-19T12:00:00',
            }],
          }),
        })
      }
      return Promise.reject(new Error('net down'))
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-failure')).toBeInTheDocument())
    expect(screen.getByTestId('replay-failure')).toHaveTextContent(
      'Could not reach replay server'
    )
  })
})

describe('ReplayPage burst fade overlay', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.className = ''
  })

  const RECORD_CAPTURE_ENTRY = {
    filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
    mode: 'record',
    chunk_count: 1,
    core_frequency_hz: 98_000_000,
    device: 'hackrf',
    timestamp: '2026-08-19T12:00:00',
  }

  const ONESHOT_CAPTURE_ENTRY = {
    filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
    mode: 'oneshot',
    chunk_count: 1,
    core_frequency_hz: 98_000_000,
    device: 'hackrf',
    timestamp: '2026-08-19T12:00:00',
  }

  describe('burstIntensity()', () => {
    it('returns 0 at or below the 6.0 dB threshold', () => {
      expect(burstIntensity(6.0)).toBe(0)
      expect(burstIntensity(0.0)).toBe(0)
      expect(burstIntensity(-5.0)).toBe(0)
    })

    it('returns 1 at or above the 11.27 dB empirical ceiling', () => {
      expect(burstIntensity(11.27)).toBe(1)
      expect(burstIntensity(15.0)).toBe(1)
      expect(burstIntensity(20.0)).toBe(1)
    })

    it('returns the linear midpoint at 8.635 dB', () => {
      expect(burstIntensity(8.635)).toBeCloseTo(0.5, 9)
    })

    it('returns 0 for non-finite or negative inputs', () => {
      expect(burstIntensity(undefined)).toBe(0)
      expect(burstIntensity(null)).toBe(0)
      expect(burstIntensity(NaN)).toBe(0)
      expect(burstIntensity(Infinity)).toBe(0)
      expect(burstIntensity(-Infinity)).toBe(0)
      expect(burstIntensity(-2.6)).toBe(0)
    })
  })

  it('RecordResult matched chunk with no burst renders pure green background', async () => {
    const result = buildRecordResult(1)
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-record-result')).toBeInTheDocument())
    const cell = screen.getByTestId('replay-chunk-cell-0')
    expect(cell.style.backgroundColor).toBe('var(--ok)')
    expect(cell.style.boxShadow).toBeFalsy()
    expect(cell).toHaveAttribute('title', 'Chunk 1: matched')
  })

  it('RecordResult matched chunk with high burst renders an amber-tinged background', async () => {
    const result = buildRecordResult(1, -1, { 0: { is_burst: true, burst_excess_db: 11.27 } })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-record-result')).toBeInTheDocument())
    const cell = screen.getByTestId('replay-chunk-cell-0')
    expect(cell.style.backgroundColor).not.toBe('var(--ok)')
    expect(cell.style.backgroundColor).toBe('var(--warn)')
    expect(cell).toHaveAttribute('title', 'Chunk 1: matched · burst 1.00')
  })

  it('RecordResult matched chunk at half intensity renders the interpolated rgb colour', async () => {
    const result = buildRecordResult(1, -1, { 0: { is_burst: true, burst_excess_db: 8.635 } })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-record-result')).toBeInTheDocument())
    const cell = screen.getByTestId('replay-chunk-cell-0')
    // interpolateBurstColour() at t=0.5:
    // r = round(61 * 0.5 + 242 * 0.5) = 152
    // g = round(220 * 0.5 + 181 * 0.5) = 201
    // b = round(151 * 0.5 + 68 * 0.5) = 110
    expect(cell.style.backgroundColor).toBe('rgb(152, 201, 110)')
    expect(cell.style.boxShadow).toBeFalsy()
    expect(cell).toHaveAttribute('title', 'Chunk 1: matched · burst 0.50')
  })

  it('RecordResult mismatched chunk with no burst renders solid red and no ring', async () => {
    const result = buildRecordResult(1, 0)
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-record-result')).toBeInTheDocument())
    const cell = screen.getByTestId('replay-chunk-cell-0')
    expect(cell.style.backgroundColor).toBe('var(--alert)')
    expect(cell.style.boxShadow).toBeFalsy()
    expect(cell).toHaveAttribute('title', 'Chunk 1: mismatched')
  })

  it('RecordResult mismatched chunk with high burst renders red with an amber ring', async () => {
    const result = buildRecordResult(1, 0, { 0: { is_burst: true, burst_excess_db: 11.27 } })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-record-result')).toBeInTheDocument())
    const cell = screen.getByTestId('replay-chunk-cell-0')
    expect(cell.style.backgroundColor).toBe('var(--alert)')
    expect(cell.style.boxShadow).toContain('var(--warn)')
    expect(cell).toHaveAttribute('title', 'Chunk 1: mismatched · burst 1.00')
  })

  it('OneShotResult with is_burst=false does not render a burst badge', async () => {
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(ONESHOT_CAPTURE_ENTRY, buildOneShotResult()))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-oneshot-result')).toBeInTheDocument())
    expect(screen.queryByTestId('replay-burst-badge')).not.toBeInTheDocument()
  })

  it('OneShotResult with is_burst=true renders the formatted badge', async () => {
    const result = buildOneShotResult({}, { is_burst: true, burst_excess_db: 8.635 })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(ONESHOT_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-oneshot-result')).toBeInTheDocument())
    const badge = screen.getByTestId('replay-burst-badge')
    expect(badge).toHaveTextContent('Burst')
    expect(badge).toHaveTextContent('8.6dB')
  })

  it('OneShotResult badge rounds 11.27 dB to one decimal place', async () => {
    const result = buildOneShotResult({}, { is_burst: true, burst_excess_db: 11.27 })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(ONESHOT_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-oneshot-result')).toBeInTheDocument())
    expect(screen.getByTestId('replay-burst-badge')).toHaveTextContent('Burst 11.3dB')
  })

  it('OneShotResult badge falls back to ---dB when burst_excess_db is non-finite', async () => {
    const result = buildOneShotResult({}, { is_burst: true, burst_excess_db: NaN })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(ONESHOT_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-oneshot-result')).toBeInTheDocument())
    expect(screen.getByTestId('replay-burst-badge')).toHaveTextContent('Burst ---dB')
  })
})

describe('ReplayPage burst analysis panel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.className = ''
  })

  const RECORD_CAPTURE_ENTRY = {
    filename: 'capture_98000000hz_20260819_120000.sigmf-meta',
    mode: 'record',
    chunk_count: 5,
    core_frequency_hz: 98_000_000,
    device: 'hackrf',
    timestamp: '2026-08-19T12:00:00',
  }

  it('FieldRow labels appear for matched and mismatched rows', async () => {
    const result = buildRecordResult(5, 3)
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-chunk-cell-3')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByTestId('replay-chunk-cell-3'))
    })
    await waitFor(() => expect(screen.getByTestId('replay-chunk-detail')).toBeInTheDocument())
    const snrRow = screen.getByTestId('replay-field-row-snr_db')
    expect(snrRow).toHaveTextContent('Saved')
    expect(snrRow).toHaveTextContent('Replayed')
    const peakRow = screen.getByTestId('replay-field-row-peak_freq_hz')
    expect(peakRow).toHaveTextContent('Saved')
    expect(peakRow).toHaveTextContent('Replayed')
  })

  it('Burst row shows Burst pill when is_burst is true', async () => {
    const result = buildRecordResult(1, -1, { 0: { is_burst: true, burst_excess_db: 8.0 } })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-chunk-detail')).toBeInTheDocument())
    expect(screen.getByTestId('replay-burst-row-0')).toHaveTextContent('8.0 dB')
    expect(screen.getByTestId('replay-burst-row-badge-0')).toHaveTextContent('Burst')
  })

  it('Burst row shows below-threshold note when is_burst is false', async () => {
    const result = buildRecordResult(1, -1, { 0: { is_burst: false, burst_excess_db: 2.0 } })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-chunk-detail')).toBeInTheDocument())
    expect(screen.getByTestId('replay-burst-row-0')).toHaveTextContent('2.0 dB')
    expect(screen.getByTestId('replay-burst-row-note-0')).toHaveTextContent('below')
    expect(screen.getByTestId('replay-burst-row-note-0')).toHaveTextContent('6.0 dB')
    expect(screen.queryByTestId('replay-burst-row-badge-0')).not.toBeInTheDocument()
  })

  it('Burst row falls back to --- dB when burst_excess_db is non-finite', async () => {
    const result = buildRecordResult(1, -1, { 0: { is_burst: true, burst_excess_db: NaN } })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-chunk-detail')).toBeInTheDocument())
    expect(screen.getByTestId('replay-burst-row-0')).toHaveTextContent('--- dB')
    expect(screen.queryByTestId('replay-burst-row-badge-0')).not.toBeInTheDocument()
  })

  it('Stats panel computes burst statistics from mixed fixture', async () => {
    const result = buildRecordResult(5, -1, {
      0: { is_burst: false, burst_excess_db: 1.0 },
      1: { is_burst: true, burst_excess_db: 8.0 },
      2: { is_burst: false, burst_excess_db: -1.0 },
      3: { is_burst: true, burst_excess_db: 10.5 },
      4: { is_burst: true, burst_excess_db: 9.0 },
    })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-burst-panel')).toBeInTheDocument())
    expect(screen.getByTestId('burst-stat-count')).toHaveTextContent('3 / 5')
    expect(screen.getByTestId('burst-stat-count')).toHaveTextContent('60.0%')
    expect(screen.getByTestId('burst-stat-burst-range')).toHaveTextContent('8.0 – 10.5 dB')
    expect(screen.getByTestId('burst-stat-strongest')).toHaveTextContent('chunk 4 @ 10.5 dB')
    expect(screen.getByTestId('burst-stat-full-range')).toHaveTextContent('-1.0 – 10.5 dB')
  })

  it('Stats panel shows empty state when no bursts are detected', async () => {
    const result = buildRecordResult(3, -1, {
      0: { is_burst: false, burst_excess_db: 1.0 },
      1: { is_burst: false, burst_excess_db: 2.0 },
      2: { is_burst: false, burst_excess_db: 3.0 },
    })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-burst-panel')).toBeInTheDocument())
    expect(screen.getByTestId('burst-stat-burst-range')).toHaveTextContent('no bursts detected in this capture')
    expect(screen.getByTestId('burst-stat-strongest')).toHaveTextContent('—')
  })

  it('full range shows "—" when no chunks have finite burst_excess_db', async () => {
    const result = buildRecordResult(3, -1, {
      0: { is_burst: false, burst_excess_db: NaN },
      1: { is_burst: false, burst_excess_db: undefined },
      2: { is_burst: false, burst_excess_db: null },
    })
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-record-result')).toBeInTheDocument())
    expect(screen.getByTestId('burst-stat-full-range')).toHaveTextContent('—')
  })

  it('Stats panel renders four cards in a grid layout', async () => {
    const result = buildRecordResult(3)
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-burst-panel')).toBeInTheDocument())
    // Verify the grid wrapper exists
    expect(screen.getByTestId('replay-burst-stat-grid')).toBeInTheDocument()
    // Verify all four cards are present
    expect(screen.getByTestId('burst-stat-count')).toBeInTheDocument()
    expect(screen.getByTestId('burst-stat-burst-range')).toBeInTheDocument()
    expect(screen.getByTestId('burst-stat-strongest')).toBeInTheDocument()
    expect(screen.getByTestId('burst-stat-full-range')).toBeInTheDocument()
    // Verify each card has the expected label-value structure
    const countCard = screen.getByTestId('burst-stat-count')
    expect(countCard.querySelector('.replay-burst-stat-label')).toHaveTextContent('Bursts detected')
    expect(countCard.querySelector('.replay-burst-stat-value')).toBeInTheDocument()
    const fullRangeCard = screen.getByTestId('burst-stat-full-range')
    expect(fullRangeCard.querySelector('.replay-burst-stat-label')).toHaveTextContent('Full range')
    // Confirm the full-range card has the secondary/muted modifier class
    expect(fullRangeCard.classList.contains('replay-burst-stat-card-secondary')).toBe(true)
  })

  it('Burst analysis panel is expanded by default', async () => {
    const result = buildRecordResult(1)
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-burst-panel')).toBeInTheDocument())
    expect(screen.getByTestId('replay-burst-panel-body')).toBeInTheDocument()
  })

  it('Burst analysis panel toggles open and closed', async () => {
    const result = buildRecordResult(1)
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-burst-panel-body')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByTestId('replay-burst-panel-toggle'))
    })
    await waitFor(() => expect(screen.queryByTestId('replay-burst-panel-body')).not.toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByTestId('replay-burst-panel-toggle'))
    })
    await waitFor(() => expect(screen.getByTestId('replay-burst-panel-body')).toBeInTheDocument())
  })

  it('Legend renders all four swatch labels', async () => {
    const result = buildRecordResult(1)
    vi.stubGlobal('fetch', mockFetchForCaptureAndReplay(RECORD_CAPTURE_ENTRY, result))
    render(<ReplayPage />)
    await waitFor(() => expect(screen.getByTestId('captures-list')).toBeInTheDocument())
    await selectFirstCapture()
    await waitFor(() => expect(screen.getByTestId('replay-burst-legend')).toBeInTheDocument())
    expect(screen.getByTestId('replay-burst-legend')).toHaveTextContent('matched, no burst')
    expect(screen.getByTestId('replay-burst-legend')).toHaveTextContent('matched, burst')
    expect(screen.getByTestId('replay-burst-legend')).toHaveTextContent('mismatch')
    expect(screen.getByTestId('replay-burst-legend')).toHaveTextContent('mismatch, burst')
  })
})
