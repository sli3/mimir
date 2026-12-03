import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

import LlmReasoningPanel from '../components/LlmReasoningPanel.jsx'
import { PREDICTION_HORIZON_SEC } from '../utils/pathPrediction.js'

// Fixture mirrors the props PathPredictionPanel passes in State 3:
// a selected aircraft with a derived vector and a 45 s projection.
const makeProps = (overrides = {}) => ({
  icao: 'ABC123',
  callsign: 'QFA1',
  squawk: null,
  altitude_ft: 35000,
  track: 270,
  groundspeed: 450,
  vertical_rate: 0,
  bearing_deg: 45,
  range_nm: 10,
  vector: { thetaDegPerSec: 0.5, deltaRNmPerSec: -0.1 },
  projected: { bearing_deg: 67.5, range_nm: 5.5 },
  trailLength: 3,
  ...overrides,
})

const okBody = {
  status: 'ok',
  verdict: 'Steady cruise on a stable heading',
  confidence: 'high',
  notes: 'Projection consistent with current vector.',
  cause: null,
}

const mockFetchOk = (body = okBody) =>
  vi.fn(() =>
    Promise.resolve({
      ok: true,
      json: () => Promise.resolve(body),
    })
  )

// A fetch that never settles — used for loading-state, abort, and
// late-response tests where the promise resolution is controlled by
// capturing the signal rather than resolving.
const mockFetchPending = () =>
  vi.fn(
    (_url, _opts) => new Promise(() => {})
  )

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('LlmReasoningPanel', () => {

  describe('result notifications', () => {
    it.each(['high', 'medium', 'absolute'])('reports the click-time endpoints and clamped %s confidence once', async (tier) => {
      let resolveRequest
      vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { resolveRequest = resolve })))
      const onResult = vi.fn()
      const props = makeProps({ onResult })
      const { rerender } = render(<LlmReasoningPanel {...props} />)
      fireEvent.click(screen.getByRole('button'))
      // Position updates during inference must not move the analysed path.
      rerender(<LlmReasoningPanel {...props} bearing_deg={90} range_nm={20} projected={{ bearing_deg: 100, range_nm: 30 }} />)
      const beforeResponse = Date.now()
      await act(async () => {
        resolveRequest({ ok: true, json: async () => ({ ...okBody, confidence: tier }) })
      })
      expect(onResult).toHaveBeenCalledTimes(1)
      expect(onResult).toHaveBeenCalledWith({
        icao: 'ABC123', confidence: tier === 'absolute' ? 'low' : tier,
        origin: { bearing_deg: 45, range_nm: 10 },
        projected: { bearing_deg: 67.5, range_nm: 5.5 },
        receivedAt: expect.any(Number),
      })
      expect(onResult.mock.calls[0][0].receivedAt).toBeGreaterThanOrEqual(beforeResponse)
      expect(onResult.mock.calls[0][0].receivedAt).toBeLessThanOrEqual(Date.now())
    })

    it('reports null on a guarded request failure', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
      const onResult = vi.fn()
      render(<LlmReasoningPanel {...makeProps({ onResult })} />)
      fireEvent.click(screen.getByRole('button'))
      await waitFor(() => expect(onResult).toHaveBeenCalledWith(null))
      expect(onResult).toHaveBeenCalledTimes(1)
    })

    it.each(['selection', 'unmount'])('does not notify after %s on late success or failure', async (change) => {
      for (const fails of [false, true]) {
        let resolveRequest
        let rejectRequest
        vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve, reject) => {
          resolveRequest = resolve
          rejectRequest = reject
        })))
        const onResult = vi.fn()
        const view = render(<LlmReasoningPanel {...makeProps({ onResult })} />)
        fireEvent.click(screen.getByRole('button'))
        if (change === 'unmount') view.unmount()
        else view.rerender(<LlmReasoningPanel {...makeProps({ icao: 'DEF456', onResult })} />)
        await act(async () => {
          if (fails) rejectRequest(new TypeError('offline'))
          else resolveRequest({ ok: true, json: async () => okBody })
        })
        expect(onResult).not.toHaveBeenCalled()
        view.unmount()
      }
    })
  })

  describe('idle state', () => {
    it('renders the sentence-case trigger button with shared glass cockpit styling', () => {
      render(<LlmReasoningPanel {...makeProps()} />)
      const button = screen.getByRole('button', { name: 'Analyse path with LLM' })
      expect(button).toBeInTheDocument()
      expect(button).toHaveClass('gc-button')
      expect(button).not.toBeDisabled()
      expect(screen.getByTestId('radar-prediction-llm')).toBeInTheDocument()
    })

    it('posts the validated payload shape to the relative endpoint', async () => {
      const fetchMock = mockFetchOk()
      vi.stubGlobal('fetch', fetchMock)

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, opts] = fetchMock.mock.calls[0]
      expect(url).toBe('/api/radar/reason')
      expect(opts.method).toBe('POST')
      const payload = JSON.parse(opts.body)
      expect(payload).toEqual({
        icao: 'ABC123',
        callsign: 'QFA1',
        squawk: null,
        altitude_ft: 35000,
        track: 270,
        groundspeed: 450,
        vertical_rate: 0,
        bearing_deg: 45,
        range_nm: 10,
        theta_deg_per_sec: 0.5,
        delta_r_nm_per_sec: -0.1,
        projected_bearing_deg: 67.5,
        projected_range_nm: 5.5,
        trail_length: 3,
      })
      await waitFor(() =>
        expect(screen.getByText('Steady cruise on a stable heading')).toBeInTheDocument()
      )
    })
  })

  describe('loading state', () => {
    it('disables the button and shows the analysing message after click', () => {
      vi.stubGlobal('fetch', mockFetchPending())

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      expect(screen.getByRole('button')).toBeDisabled()
      expect(screen.getByText('ANALYSING…')).toBeInTheDocument()
    })

    it('escalates the loading message after 10 seconds', () => {
      vi.useFakeTimers()
      vi.stubGlobal('fetch', mockFetchPending())

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))
      expect(screen.getByText('ANALYSING…')).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(10000)
      })

      expect(screen.getByText('ANALYSING — SERVER BUSY…')).toBeInTheDocument()
    })

    it('does not escalate the message before 10 seconds', () => {
      vi.useFakeTimers()
      vi.stubGlobal('fetch', mockFetchPending())

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      act(() => {
        vi.advanceTimersByTime(9999)
      })

      expect(screen.getByText('ANALYSING…')).toBeInTheDocument()
      expect(screen.queryByText('ANALYSING — SERVER BUSY…')).not.toBeInTheDocument()
    })
  })

  describe('result state', () => {
    it('renders verdict, colour-coded confidence and notes', async () => {
      vi.stubGlobal('fetch', mockFetchOk())

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(screen.getByText('Steady cruise on a stable heading')).toBeInTheDocument()
      )
      const confidence = screen.getByText('HIGH CONFIDENCE')
      expect(confidence.className).toContain('radar-prediction-llm-confidence-high')
      expect(
        screen.getByText('Projection consistent with current vector.')
      ).toBeInTheDocument()
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      expect(screen.queryByText('Expired')).not.toBeInTheDocument()
    })

    it('expires from the shared result time, retains the result, and allows a fresh request', async () => {
      vi.useFakeTimers()
      const fetchMock = mockFetchOk()
      vi.stubGlobal('fetch', fetchMock)
      const onResult = vi.fn()
      const props = makeProps({ onResult })
      const { rerender, unmount } = render(<LlmReasoningPanel {...props} />)
      fireEvent.click(screen.getByRole('button'))
      await act(async () => {})
      const receivedAt = onResult.mock.calls[0][0].receivedAt
      expect(receivedAt).toBe(Date.now())
      expect(screen.queryByRole('button')).not.toBeInTheDocument()

      act(() => vi.advanceTimersByTime(PREDICTION_HORIZON_SEC * 1000 - 1))
      // Live prop updates must not restart the result's expiry horizon.
      rerender(<LlmReasoningPanel {...props} bearing_deg={90} />)
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      expect(screen.queryByText('Expired')).not.toBeInTheDocument()
      act(() => vi.advanceTimersByTime(1))

      expect(screen.getByText('Expired')).toBeInTheDocument()
      expect(screen.getByText(okBody.verdict).parentElement).toHaveClass('radar-prediction-llm-result-expired')
      expect(screen.getByText('HIGH CONFIDENCE')).toBeInTheDocument()
      expect(screen.getByText(okBody.notes)).toBeInTheDocument()
      const button = screen.getByRole('button', { name: 'Analyse path with LLM' })
      expect(button).not.toBeDisabled()
      fireEvent.click(button)
      expect(screen.queryByText('Expired')).not.toBeInTheDocument()
      expect(screen.getByRole('button')).toBeDisabled()
      await act(async () => {})

      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(onResult).toHaveBeenCalledTimes(2)
      expect(onResult.mock.calls[1][0]).toMatchObject({
        receivedAt: receivedAt + PREDICTION_HORIZON_SEC * 1000,
        origin: { bearing_deg: 90, range_nm: 10 },
      })
      expect(screen.queryByText('Expired')).not.toBeInTheDocument()
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      unmount()
    })

    it('does not render the prediction glyph in the result state (Phase 58-FIX)', async () => {
      // Phase 58-FIX moved the prediction glyph OUT of LlmReasoningPanel
      // into PathPredictionPanel's main column as a SIBLING. Rendered in
      // isolation, LlmReasoningPanel's result state now contains only
      // the verdict, confidence and notes — the glyph is the parent's
      // responsibility. The glyph-as-sibling placement contract is now
      // covered by PathPredictionPanel.test.jsx's "renders the
      // LlmReasoningPanel child and PredictionGlyph sibling in the main
      // column" test.
      vi.stubGlobal('fetch', mockFetchOk())

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(screen.getByText('Steady cruise on a stable heading')).toBeInTheDocument()
      )
      expect(screen.queryByTestId('prediction-glyph')).toBeNull()
    })

    it('clamps an unexpected confidence tier to the low styling', async () => {
      vi.stubGlobal(
        'fetch',
        mockFetchOk({ ...okBody, confidence: 'absolute' })
      )

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(screen.getByText('LOW CONFIDENCE')).toBeInTheDocument()
      )
    })
  })

  describe('error state', () => {
    it('maps a transport failure to "LLM unreachable"', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
      )

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(screen.getByText('LLM unreachable')).toBeInTheDocument()
      )
      expect(screen.getByRole('button', { name: 'Analyse path with LLM' })).not.toBeDisabled()
    })

    it('clears the error during retries, reports repeated failure, and accepts a successful retry', async () => {
      vi.useFakeTimers()
      const fetchMock = mockFetchOk()
        .mockRejectedValueOnce(new TypeError('offline'))
        .mockRejectedValueOnce(new TypeError('still offline'))
      vi.stubGlobal('fetch', fetchMock)
      const onResult = vi.fn()
      const { unmount } = render(<LlmReasoningPanel {...makeProps({ onResult })} />)
      fireEvent.click(screen.getByRole('button'))
      await act(async () => {})
      expect(screen.getByText('LLM unreachable')).toBeInTheDocument()
      expect(onResult).toHaveBeenNthCalledWith(1, null)

      fireEvent.click(screen.getByRole('button', { name: 'Analyse path with LLM' }))
      expect(screen.queryByText('LLM unreachable')).not.toBeInTheDocument()
      expect(screen.getByRole('button')).toBeDisabled()
      expect(screen.getByText('ANALYSING…')).toBeInTheDocument()
      await act(async () => {})
      expect(screen.getByText('LLM unreachable')).toBeInTheDocument()
      expect(onResult).toHaveBeenNthCalledWith(2, null)

      fireEvent.click(screen.getByRole('button'))
      expect(screen.queryByText('LLM unreachable')).not.toBeInTheDocument()
      await act(async () => {})
      expect(screen.getByText(okBody.verdict)).toBeInTheDocument()
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      expect(onResult).toHaveBeenCalledTimes(3)
      expect(onResult).toHaveBeenNthCalledWith(3, expect.objectContaining({ icao: 'ABC123' }))
      expect(fetchMock).toHaveBeenCalledTimes(3)
      unmount()
    })

    it('maps a server timeout cause to the timeout message', async () => {
      vi.stubGlobal(
        'fetch',
        mockFetchOk({ status: 'unavailable', verdict: 'unavailable', confidence: 'low', notes: 'timed out', cause: 'timeout' })
      )

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(
          screen.getByText('LLM timed out — server busy, retry shortly')
        ).toBeInTheDocument()
      )
    })

    it('maps a server parse cause to "Response unreadable"', async () => {
      vi.stubGlobal(
        'fetch',
        mockFetchOk({ status: 'unavailable', verdict: 'unavailable', confidence: 'low', notes: 'bad json', cause: 'parse' })
      )

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(screen.getByText('Response unreadable')).toBeInTheDocument()
      )
    })

    it('maps an unparseable response body to "Response unreadable"', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve({
            ok: true,
            json: () => Promise.reject(new Error('invalid json')),
          })
        )
      )

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(screen.getByText('Response unreadable')).toBeInTheDocument()
      )
    })

    it('maps a 400 validation rejection to the rejected message, not "LLM unreachable" (Phase 55)', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve({
            ok: false,
            status: 400,
            json: () => Promise.resolve({ error: 'Invalid theta_deg_per_sec' }),
          })
        )
      )

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(
          screen.getByText('Invalid request — payload rejected')
        ).toBeInTheDocument()
      )
      expect(screen.queryByText('LLM unreachable')).not.toBeInTheDocument()
    })

    it('maps a 500 server failure to "LLM unreachable" (Phase 55)', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve({
            ok: false,
            status: 500,
            json: () => Promise.resolve({ error: 'Internal server error' }),
          })
        )
      )

      render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      await waitFor(() =>
        expect(screen.getByText('LLM unreachable')).toBeInTheDocument()
      )
      expect(
        screen.queryByText('Invalid request — payload rejected')
      ).not.toBeInTheDocument()
    })
  })

  describe('lifecycle guards', () => {
    it('clears the expiry timer on selection changes and cannot expire a newer result', async () => {
      vi.useFakeTimers()
      vi.stubGlobal('fetch', mockFetchOk())
      const timersBefore = vi.getTimerCount()
      const { rerender, unmount } = render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))
      await act(async () => {})
      expect(vi.getTimerCount()).toBe(timersBefore + 1)
      act(() => vi.advanceTimersByTime(10000))
      rerender(<LlmReasoningPanel {...makeProps({ icao: 'DEF456' })} />)
      expect(vi.getTimerCount()).toBe(timersBefore)
      expect(screen.queryByText(okBody.verdict)).not.toBeInTheDocument()
      expect(screen.queryByText('Expired')).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button'))
      await act(async () => {})
      act(() => vi.advanceTimersByTime(PREDICTION_HORIZON_SEC * 1000 - 10000))
      expect(screen.queryByText('Expired')).not.toBeInTheDocument()
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      unmount()
      expect(vi.getTimerCount()).toBe(timersBefore)
    })

    it('resets to idle when the selected icao changes', async () => {
      vi.stubGlobal('fetch', mockFetchOk())

      const { rerender } = render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))
      await waitFor(() =>
        expect(screen.getByText('Steady cruise on a stable heading')).toBeInTheDocument()
      )

      rerender(<LlmReasoningPanel {...makeProps({ icao: 'DEF456' })} />)

      expect(
        screen.queryByText('Steady cruise on a stable heading')
      ).not.toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Analyse path with LLM' })
      ).not.toBeDisabled()
    })

    it('aborts the in-flight request on unmount', () => {
      let capturedSignal = null
      vi.stubGlobal(
        'fetch',
        vi.fn((_url, opts) => {
          capturedSignal = opts.signal
          return new Promise(() => {})
        })
      )

      const { unmount } = render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))
      expect(capturedSignal).not.toBeNull()
      expect(capturedSignal.aborted).toBe(false)

      unmount()

      expect(capturedSignal.aborted).toBe(true)
    })

    it('ignores a late response after the selection changes', async () => {
      let resolveRequest = null
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise((resolve) => {
              resolveRequest = resolve
            })
        )
      )

      const { rerender } = render(<LlmReasoningPanel {...makeProps()} />)
      fireEvent.click(screen.getByRole('button'))

      // Selection changes while the request is in flight.
      rerender(<LlmReasoningPanel {...makeProps({ icao: 'DEF456' })} />)

      // The stale request now resolves — its verdict must be dropped.
      await act(async () => {
        resolveRequest({
          ok: true,
          json: () => Promise.resolve(okBody),
        })
      })

      expect(
        screen.queryByText('Steady cruise on a stable heading')
      ).not.toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Analyse path with LLM' })
      ).toBeInTheDocument()
    })
  })
})
