import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

import PathPredictionPanel from '../components/PathPredictionPanel.jsx'

// Mirror of the makeAircraft pattern in AircraftDetailPanel.test.jsx:
// every fixture is a valid in-range contact by default.
const makeAc = (overrides = {}) => ({
  icao: 'ABC123',
  callsign: 'QFA1',
  bearing_deg: 45,
  range_nm: 10,
  ...overrides,
})

// Build a trailsRef of the shape RadarScopePanel owns:
// { current: Map<icao, [{bearing_deg, range_nm, ts}, ...]> }.
const makeTrailsRef = (entries = {}) => ({
  current: new Map(Object.entries(entries)),
})

describe('PathPredictionPanel', () => {
  describe('no-selection state', () => {
    it('renders a selection hint when selectedIcao is null', () => {
      render(
        <PathPredictionPanel adsbAircraft={{}} selectedIcao={null} />
      )
      // The prediction panel shows its own centred selection hint.
      const placeholder = screen.getByTestId('radar-prediction-placeholder')
      expect(placeholder).toBeInTheDocument()
      expect(placeholder.textContent).toBe('Select an aircraft to see its predicted path')
      expect(placeholder).toHaveClass('radar-prediction-placeholder-empty')
    })
  })

  describe('gathering state', () => {
    it('renders the gathering state when the selected aircraft has no trail history', () => {
      render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc({ callsign: 'TESTCALL' }) }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef()}
        />
      )
      const gathering = screen.getByTestId('radar-prediction-gathering')
      expect(gathering).toBeInTheDocument()
      expect(gathering.textContent).toContain('TESTCALL')
      expect(gathering.textContent).toContain('gathering position history (0 fix)')
    })

    it('falls back to the ICAO as identifier when callsign is null', () => {
      render(
        <PathPredictionPanel
          adsbAircraft={{
            ABC123: makeAc({ callsign: null, bearing_deg: 45, range_nm: 10 }),
          }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef()}
        />
      )
      const gathering = screen.getByTestId('radar-prediction-gathering')
      expect(gathering.textContent).toContain('ABC123')
      expect(gathering.textContent).toContain('gathering position history')
    })

    it('still renders the gathering state with exactly 1 trail point', () => {
      render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc() }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef({
            ABC123: [{ bearing_deg: 45, range_nm: 10, ts: 1000 }],
          })}
        />
      )
      const gathering = screen.getByTestId('radar-prediction-gathering')
      expect(gathering.textContent).toContain('gathering position history (1 fix)')
    })

    it('keeps the anomaly strip as a direct child of the panel, outside .radar-prediction-main (Phase 58-FIX-4)', () => {
      // Phase 58-FIX-4 (Fix 3): the anomaly strip relocates between
      // states. In state 2 (no glyph yet) the strip stays a direct
      // child of .radar-prediction-panel, a sibling below .radar-
      // prediction-main — it is NOT inside .radar-prediction-glyph-row
      // (which only exists in state 3).
      const { container } = render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc() }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef()}
        />
      )
      const panel = container.querySelector('.radar-prediction-panel')
      const main = container.querySelector('.radar-prediction-main')
      // The strip is a DIRECT child of the panel (not nested in main).
      const strip = panel.querySelector(':scope > [data-testid="radar-anomaly-strip"]')
      expect(strip).not.toBeNull()
      expect(main.contains(strip)).toBe(false)
      // No glyph-row wrapper exists in state 2.
      expect(panel.querySelector('.radar-prediction-glyph-row')).toBeNull()
    })
  })

  describe('physics state (2+ trail points)', () => {
    it('forwards the analysed track-based path while retaining trail-derived reasoning rates', async () => {
      // The trail implies a turning, closing vector, while current motion is
      // due east. The request retains both quantities; the callback forwards
      // the analysed endpoints even when confidence is low.
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'ok', verdict: 'Track projection received', confidence: 'low', notes: '' }),
      })
      const onLlmResult = vi.fn()
      const view = render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc({ bearing_deg: 0, range_nm: 3, track: 90, groundspeed: 320 }) }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef({
            ABC123: [
              { bearing_deg: 40, range_nm: 15, ts: 0 },
              { bearing_deg: 60, range_nm: 10, ts: 10000 },
            ],
          })}
          onLlmResult={onLlmResult}
        />
      )
      try {
        fireEvent.click(screen.getByRole('button', { name: 'Analyse path with LLM' }))
        expect(fetchSpy).toHaveBeenCalledTimes(1)
        const [url, request] = fetchSpy.mock.calls[0]
        expect(url).toBe('/api/radar/reason')
        const payload = JSON.parse(request.body)
        // 320 knots over 45 s travels 4 NM east from 3 NM north.
        expect(payload.projected_bearing_deg).toBeCloseTo(53.1301023542, 8)
        expect(payload.projected_range_nm).toBeCloseTo(5, 10)
        expect(payload.theta_deg_per_sec).toBe(2)
        expect(payload.delta_r_nm_per_sec).toBe(-0.5)
        expect(payload.trail_length).toBe(2)
        expect(await screen.findByText('Track projection received')).toBeInTheDocument()
        expect(onLlmResult).toHaveBeenCalledTimes(1)
        expect(onLlmResult).toHaveBeenCalledWith({
          icao: 'ABC123', confidence: 'low',
          origin: { bearing_deg: 0, range_nm: 3 },
          projected: { bearing_deg: payload.projected_bearing_deg, range_nm: payload.projected_range_nm },
          receivedAt: expect.any(Number),
        })
      } finally {
        view.unmount()
        fetchSpy.mockRestore()
      }
    })

    it('does not render the orphan physics readout (replaced by scope box for selected aircraft)', () => {
      // Phase 58-FIX: the standalone θ/Δr readout was removed from this
      // panel — its data now lives in the floating scope box on the
      // selected aircraft's blip in RadarScopePanel, so a third on-screen
      // copy here was redundant. The vector is still derived (used by the
      // LLM column and the anomaly strip's high-turn-rate flag); only the
      // orphan readout text is gone.
      render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc() }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef({
            ABC123: [
              { bearing_deg: 40, range_nm: 15, ts: 0 },
              { bearing_deg: 60, range_nm: 10, ts: 10000 },
            ],
          })}
        />
      )
      expect(screen.queryByTestId('radar-prediction-physics')).toBeNull()
    })

    it('renders the main column and anomaly strip with 3 trail points', () => {
      render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc() }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef({
            ABC123: [
              { bearing_deg: 40, range_nm: 15, ts: 0 },
              { bearing_deg: 50, range_nm: 12, ts: 5000 },
              { bearing_deg: 60, range_nm: 10, ts: 10000 },
            ],
          })}
        />
      )
      expect(screen.getByTestId('radar-prediction-llm')).toBeInTheDocument()
      expect(screen.getByTestId('radar-anomaly-strip')).toBeInTheDocument()
      // No orphan physics readout — its content is in the scope box.
      expect(screen.queryByTestId('radar-prediction-physics')).toBeNull()
    })

    it('renders the circular glyph summary beside the labelled reasoning column', () => {
      // The summary and labelled reasoning column are separate children
      // of the main layout; the glyph stays outside the LLM state machine.
      render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc() }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef({
            ABC123: [
              { bearing_deg: 40, range_nm: 15, ts: 0 },
              { bearing_deg: 60, range_nm: 10, ts: 10000 },
            ],
          })}
        />
      )
      // LLM panel is present (idle = the manual trigger button).
      const llm = screen.getByTestId('radar-prediction-llm')
      expect(llm).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Analyse path with LLM' })
      ).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Reasoning' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'QFA1' })).toBeInTheDocument()
      // The circular holder leaves the glyph independent of the LLM lifecycle.
      const glyph = screen.getByTestId('prediction-glyph')
      expect(glyph.parentElement).toHaveClass('radar-prediction-glyph-holder')
      expect(llm.contains(glyph)).toBe(false)
    })

    it('wraps the glyph and anomaly strip together in a glyph-row inside the main column (Phase 58-FIX-4)', () => {
      // In the physics state, the summary contains the glyph and chips.
      // The reasoning column is beside that summary at wide widths.
      const { container } = render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc() }}
          selectedIcao="ABC123"
          trailsRef={makeTrailsRef({
            ABC123: [
              { bearing_deg: 40, range_nm: 15, ts: 0 },
              { bearing_deg: 60, range_nm: 10, ts: 10000 },
            ],
          })}
        />
      )
      const glyphRow = container.querySelector('.radar-prediction-glyph-row')
      expect(glyphRow).toBeInTheDocument()
      const glyphInRow = glyphRow.querySelector('[data-testid="prediction-glyph"]')
      const stripInRow = glyphRow.querySelector('[data-testid="radar-anomaly-strip"]')
      expect(glyphInRow).not.toBeNull()
      expect(stripInRow).not.toBeNull()
      // Reasoning is inside main but outside the glyph/identity summary.
      const main = container.querySelector('.radar-prediction-main')
      expect(main.contains(glyphRow)).toBe(true)
      const llm = container.querySelector('[data-testid="radar-prediction-llm"]')
      expect(glyphRow.contains(llm)).toBe(false)
      expect(main.contains(llm)).toBe(true)
    })
  })

  describe('defensive behaviour', () => {
    it('renders the no-selection state when the selected ICAO is absent from adsbAircraft', () => {
      expect(() => {
        render(
          <PathPredictionPanel adsbAircraft={{}} selectedIcao="ABC123" />
        )
      }).not.toThrow()
      expect(screen.getByTestId('radar-prediction-placeholder').textContent)
        .toBe('Select an aircraft to see its predicted path')
    })

    it('keeps the current-position message for an invalid selected contact', () => {
      render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc({ bearing_deg: null, range_nm: null }) }}
          selectedIcao="ABC123"
        />
      )
      const placeholder = screen.getByTestId('radar-prediction-placeholder')
      expect(placeholder.textContent).toBe('No current position for selected aircraft')
      expect(screen.queryByText('Select an aircraft to see its predicted path')).not.toBeInTheDocument()
      expect(placeholder).not.toHaveClass('radar-prediction-placeholder-empty')
    })

    it('renders the no-selection state when adsbAircraft is undefined (default)', () => {
      expect(() => {
        render(<PathPredictionPanel selectedIcao={null} />)
      }).not.toThrow()
      expect(screen.getByTestId('radar-prediction-placeholder')).toBeInTheDocument()
    })

    it('uses a default empty Map when trailsRef is not passed', () => {
      render(
        <PathPredictionPanel
          adsbAircraft={{ ABC123: makeAc() }}
          selectedIcao="ABC123"
        />
      )
      expect(screen.getByTestId('radar-prediction-gathering')).toBeInTheDocument()
    })

    it('does not throw on any combination of missing/null inputs', () => {
      const cases = [
        {},
        { adsbAircraft: null, selectedIcao: null },
        { adsbAircraft: undefined, selectedIcao: 'ABC123' },
        { adsbAircraft: {}, selectedIcao: 'ABC123', trailsRef: { current: new Map() } },
        { adsbAircraft: { ABC123: makeAc() }, selectedIcao: 'ABC123', trailsRef: null },
      ]
      for (const props of cases) {
        expect(() => render(<PathPredictionPanel {...props} />)).not.toThrow()
      }
    })
  })

  describe('continuous anomaly strip (Phase 58)', () => {
    const twoFixes = [
      { bearing_deg: 40, range_nm: 15, ts: 0 },
      { bearing_deg: 80, range_nm: 10, ts: 10000 },
    ]
    const renderPanel = (aircraft, history = []) => render(
      <PathPredictionPanel adsbAircraft={{ ABC123: makeAc(aircraft) }} selectedIcao="ABC123" trailsRef={makeTrailsRef({ ABC123: history })} />
    )

    it('anomaly strip renders continuously when an aircraft is selected', () => {
      const first = renderPanel({ squawk: '7700' })
      expect(screen.getByTestId('radar-anomaly-strip')).toBeInTheDocument()
      first.unmount()
      renderPanel({ squawk: '7700' }, twoFixes)
      expect(screen.getByTestId('radar-anomaly-strip')).toBeInTheDocument()
    })
    it('emergency squawk flag renders during history gathering', () => {
      renderPanel({ squawk: '7700' })
      expect(screen.getByTestId('anomaly-flag-squawk')).toHaveTextContent('Emergency squawk 7700')
    })
    it('emergency squawk flag does not render for a non-emergency squawk', () => {
      renderPanel({ squawk: '1200' }, twoFixes)
      expect(screen.queryByTestId('anomaly-flag-squawk')).toBeNull()
    })
    it('emergency squawk flag does not render when squawk is null', () => {
      renderPanel({ squawk: null }, twoFixes)
      expect(screen.queryByTestId('anomaly-flag-squawk')).toBeNull()
    })
    it('rapid altitude flag renders during history gathering', () => {
      renderPanel({ vertical_rate: 4000 })
      expect(screen.getByTestId('anomaly-flag-altitude')).toHaveTextContent('Rapid climb 4000 ft/min')
    })
    it('rapid altitude flag does not render at exactly 3000 ft/min', () => {
      renderPanel({ vertical_rate: 3000 })
      expect(screen.queryByTestId('anomaly-flag-altitude')).toBeNull()
    })
    it('rapid altitude flag does not render below the 3000 ft/min threshold', () => {
      renderPanel({ vertical_rate: 2000 })
      expect(screen.queryByTestId('anomaly-flag-altitude')).toBeNull()
    })
    it('high turn rate flag renders when a motion vector is available', () => {
      renderPanel({}, [
        { bearing_deg: 40, range_nm: 15, ts: 0 },
        { bearing_deg: 90, range_nm: 10, ts: 10000 },
      ])
      expect(screen.getByTestId('anomaly-flag-turn')).toHaveTextContent('High turn rate 5.0°/s')
    })
    it('high turn rate flag does not render at exactly 3.0 deg/s', () => {
      renderPanel({}, [
        { bearing_deg: 40, range_nm: 10, ts: 0 },
        { bearing_deg: 70, range_nm: 10, ts: 10000 },
      ])
      expect(screen.queryByTestId('anomaly-flag-turn')).toBeNull()
    })
    it('high turn rate flag does not render during history gathering', () => {
      renderPanel({})
      expect(screen.queryByTestId('anomaly-flag-turn')).toBeNull()
    })
    it('all three anomaly flags can render simultaneously', () => {
      renderPanel({ squawk: '7700', vertical_rate: -4000 }, twoFixes)
      expect(screen.getByTestId('anomaly-flag-squawk')).toBeInTheDocument()
      expect(screen.getByTestId('anomaly-flag-altitude')).toHaveTextContent('Rapid descent 4000 ft/min')
      expect(screen.getByTestId('anomaly-flag-turn')).toBeInTheDocument()
    })
    it.each(['7500', '7600', '7700'])('renders an alert chip for emergency squawk %s', (squawk) => {
      renderPanel({ squawk })
      expect(screen.getByTestId('anomaly-flag-squawk')).toHaveTextContent(`Emergency squawk ${squawk}`)
      expect(screen.getByTestId('anomaly-flag-squawk')).toHaveClass('anomaly-flag-emergency')
      expect(screen.queryByTestId('anomaly-strip-clear')).toBeNull()
    })
    it('renders a warning chip for rapid descent during gathering', () => {
      renderPanel({ vertical_rate: -4000 })
      expect(screen.getByTestId('anomaly-flag-altitude')).toHaveTextContent('Rapid descent 4000 ft/min')
      expect(screen.getByTestId('anomaly-flag-altitude')).toHaveClass('anomaly-flag-warn')
    })
    it('keeps a descent of exactly 3000 ft/min below the rapid-change threshold', () => {
      renderPanel({ vertical_rate: -3000 })
      expect(screen.queryByTestId('anomaly-flag-altitude')).toBeNull()
      expect(screen.getByTestId('anomaly-strip-clear')).toHaveTextContent('No anomalies')
    })
    it('does not confuse a high range rate with a high bearing rate', () => {
      // Range changes rapidly while bearing stays fixed; only BEARING
      // rate in °/s may activate the high-turn-rate chip.
      renderPanel({}, [
        { bearing_deg: 40, range_nm: 5, ts: 0 },
        { bearing_deg: 40, range_nm: 35, ts: 1000 },
      ])
      expect(screen.queryByTestId('anomaly-flag-turn')).toBeNull()
      expect(screen.getByTestId('anomaly-strip-clear')).toHaveTextContent('No anomalies')
    })
    it('clear state renders the no-anomalies message and neutral chips', () => {
      renderPanel({}, [
        { bearing_deg: 40, range_nm: 10, ts: 0 },
        { bearing_deg: 70, range_nm: 10, ts: 10000 },
      ])
      expect(screen.getByTestId('anomaly-strip-clear')).toHaveTextContent('No anomalies')
      for (const label of ['Emergency squawk', 'Rapid climb', 'Rapid descent', 'High turn rate']) {
        expect(screen.getByText(label)).toHaveClass('anomaly-flag')
        expect(screen.getByText(label)).not.toHaveClass('anomaly-flag-warn', 'anomaly-flag-emergency')
      }
    })
  })
})
