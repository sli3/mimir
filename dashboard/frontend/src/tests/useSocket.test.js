import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { StrictMode, createElement } from 'react'

vi.mock('socket.io-client', () => ({
  io: vi.fn(),
}))

import {
  useSocket, useSocketConnection, ADSB_AIRCRAFT_CUTOFF_MS, ADSB_PRUNE_INTERVAL_MS,
} from '../hooks/useSocket.js'
import SocketProvider from '../components/SocketProvider.jsx'
import { mergeAircraftRecord } from '../utils/mergeAircraftRecord.js'
import { io } from 'socket.io-client'

describe('useSocket', () => {
  let mockSocket
  let eventHandlers

  beforeEach(() => {
    eventHandlers = {}
    mockSocket = {
      on: vi.fn((event, cb) => {
        if (!eventHandlers[event]) eventHandlers[event] = []
        eventHandlers[event].push(cb)
        return mockSocket
      }),
      off: vi.fn(),
      emit: vi.fn(),
      disconnect: vi.fn(),
    }
    io.mockReturnValue(mockSocket)
  })

  it('connects and returns initial state with unknown trigger armed flags', () => {
    const { result } = renderHook(() => useSocket())
    expect(io).toHaveBeenCalled()
    expect(result.current.scanResults).toEqual([])
    expect(result.current.spectrumUpdates).toEqual([])
    expect(result.current.systemStats).toBeNull()
    // Trigger controls must wait for the first confirmed server snapshot.
    expect(result.current.triggerArmed).toBeNull()
    expect(result.current.focusedFreq).toBe(98000000)
    expect(result.current.isConnected).toBe(false)
    expect(result.current.aiReasoning).toEqual({
      freq_hz: null,
      signal_type: null,
      confidence: null,
      confidence_score: null,
      au_legal_status: null,
      reasoning: null,
      timestamp: null,
      source: null,
      peak_power_db: null,
      peak_bin_power_db: null,
      snr_db: null,
      bandwidth_hz: null,
      spectral_flatness: null,
      chroma_distance: null,
      signal_threshold_db: null,
      snr_margin_db: null,
      novel: null,
    })
  })

  it('focusFrequency calls socket.emit with correct payload', () => {
    const { result } = renderHook(() => useSocket())
    act(() => {
      result.current.focusFrequency(98000000)
    })
    expect(mockSocket.emit).toHaveBeenCalledWith('set_focus_frequency', { freq_hz: 98000000 })
    expect(result.current.focusedFreq).toBe(98000000)
  })

  it('connect re-syncs set_focus_frequency when a frequency is focused', () => {
    const { result } = renderHook(() => useSocket())
    act(() => {
      result.current.focusFrequency(98000000)
    })
    mockSocket.emit.mockClear()
    act(() => {
      eventHandlers['connect'][0]()
    })
    expect(mockSocket.emit).toHaveBeenCalledWith('set_focus_frequency', { freq_hz: 98000000 })
  })

  it('scan_result event prepends to scanResults and caps at 200', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    act(() => {
      for (let i = 0; i < 250; i++) {
        handler({ timestamp: i, center_freq_hz: 98000000, label: 'FM', confidence_score: 0.9 })
      }
    })
    expect(result.current.scanResults.length).toBe(200)
    expect(result.current.scanResults[0].timestamp).toBe(249)
  })

  it('spectrum_update event prepends to spectrumUpdates', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['spectrum_update'][0]

    act(() => {
      handler({ center_freq_hz: 98000000, psd_db: [0.1, 0.2, 0.3] })
    })
    expect(result.current.spectrumUpdates.length).toBe(1)
    expect(result.current.spectrumUpdates[0].center_freq_hz).toBe(98000000)
    expect(result.current.spectrumUpdates[0].psd_db).toEqual([0.1, 0.2, 0.3])
    expect(result.current.spectrumUpdates[0].ts).toBeDefined()
  })

  it('system_stats event updates systemStats', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['system_stats'][0]

    act(() => {
      handler({ hackrf_status: 'CONNECTED', active_frequency_hz: 98000000, scan_count: 42 })
    })
    expect(result.current.systemStats).toEqual({ hackrf_status: 'CONNECTED', active_frequency_hz: 98000000, scan_count: 42 })
  })

  it('follows trigger armed snapshots from system_stats', () => {
    const { result } = renderHook(() => useSocket())
    const armed = { fm_broadcast: false, aprs: false, ism: true, adsb: false }
    act(() => eventHandlers['system_stats'][0]({ trigger_armed: armed }))
    expect(result.current.triggerArmed).toEqual(armed)
    const disarmed = { ...armed, ism: false }
    act(() => eventHandlers['system_stats'][0]({ trigger_armed: disarmed }))
    expect(result.current.triggerArmed).toEqual(disarmed)
  })

  it.each([undefined, null, [], 'invalid', 42, true, new Date(0)])(
    'ignores missing or malformed trigger armed snapshots in stats (%j)', (snapshot) => {
      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['system_stats'][0]
      const stats = snapshot === undefined ? {} : { trigger_armed: snapshot }
      act(() => handler(stats))
      expect(result.current.triggerArmed).toBeNull()
      const confirmed = { adsb: true }
      act(() => handler({ trigger_armed: confirmed }))
      act(() => handler(stats))
      expect(result.current.triggerArmed).toEqual(confirmed)
    },
  )

  it.each([true, false, 1, 0])('setCaptureTrigger emits a boolean armed flag (%s)', (armed) => {
    const { result } = renderHook(() => useSocket())
    act(() => result.current.setCaptureTrigger('adsb', armed))
    expect(mockSocket.emit).toHaveBeenCalledWith(
      'set_capture_trigger', { band: 'adsb', armed: Boolean(armed) }, expect.any(Function),
    )
    // Requests alone must not predict the shared scanner's armed state.
    expect(result.current.triggerArmed).toBeNull()
  })

  it('applies capture-trigger acknowledgement objects', () => {
    const { result } = renderHook(() => useSocket())
    act(() => result.current.setCaptureTrigger('ism', true))
    const ack = mockSocket.emit.mock.calls[0][2]
    const snapshot = { fm_broadcast: false, aprs: false, ism: true, adsb: false }
    act(() => ack(snapshot))
    expect(result.current.triggerArmed).toEqual(snapshot)
  })

  it.each([undefined, null, [], 'invalid', 42, true, new Date(0)])(
    'ignores absent or malformed capture-trigger acknowledgements (%j)', (snapshot) => {
      const { result } = renderHook(() => useSocket())
      act(() => result.current.setCaptureTrigger('adsb', true))
      const ack = mockSocket.emit.mock.calls[0][2]
      act(() => ack(snapshot))
      expect(result.current.triggerArmed).toBeNull()
      const confirmed = { adsb: true }
      act(() => ack(confirmed))
      act(() => ack(snapshot))
      expect(result.current.triggerArmed).toEqual(confirmed)
    },
  )

  it('adopts the active frequency for an unsupported focus without another retune', () => {
    const { result } = renderHook(() => useSocket())
    act(() => eventHandlers['connect'][0]())
    expect(mockSocket.emit).toHaveBeenCalledTimes(1)

    act(() => eventHandlers['system_stats'][0]({
      active_frequency_hz: 915000000,
      unsupported_bands: { fm_broadcast: 'Below tuning range' },
    }))

    expect(result.current.focusedFreq).toBe(915000000)
    expect(mockSocket.emit).toHaveBeenCalledTimes(1)
    // Reconnecting must use the adopted ref as well as the rendered state.
    act(() => eventHandlers['connect'][0]())
    expect(mockSocket.emit).toHaveBeenLastCalledWith('set_focus_frequency', { freq_hz: 915000000 })
  })

  it.each([{}, undefined, null, 'invalid'])(
    'preserves focus when unsupported_bands is empty or malformed (%j)', (unsupportedBands) => {
      const { result } = renderHook(() => useSocket())
      act(() => eventHandlers['system_stats'][0]({
        active_frequency_hz: 915000000,
        unsupported_bands: unsupportedBands,
      }))
      expect(result.current.focusedFreq).toBe(98000000)
      expect(mockSocket.emit).not.toHaveBeenCalled()
    },
  )

  it.each([0, -1, '915000000', null, NaN])('ignores an invalid active frequency (%s)', (activeFrequency) => {
    const { result } = renderHook(() => useSocket())
    act(() => eventHandlers['system_stats'][0]({
      active_frequency_hz: activeFrequency,
      unsupported_bands: { fm_broadcast: 'Below tuning range' },
    }))
    expect(result.current.focusedFreq).toBe(98000000)
    expect(mockSocket.emit).not.toHaveBeenCalled()
  })

  it('preserves a user focus on a supported band', () => {
    const { result } = renderHook(() => useSocket())
    act(() => result.current.focusFrequency(1090000000))
    mockSocket.emit.mockClear()
    act(() => eventHandlers['system_stats'][0]({
      active_frequency_hz: 915000000,
      unsupported_bands: { fm_broadcast: 'Below tuning range' },
    }))
    expect(result.current.focusedFreq).toBe(1090000000)
    expect(mockSocket.emit).not.toHaveBeenCalled()
  })

  it('does not adopt focus from stats when skipInitialRetune is true', () => {
    const { result } = renderHook(() => useSocket({ skipInitialRetune: true }))
    const stats = {
      active_frequency_hz: 915000000,
      unsupported_bands: { fm_broadcast: 'Below tuning range' },
    }
    act(() => eventHandlers['system_stats'][0](stats))
    expect(result.current.systemStats).toEqual(stats)
    expect(result.current.focusedFreq).toBe(98000000)
    expect(mockSocket.emit).not.toHaveBeenCalled()
  })

  it('focusFrequency resets aiReasoning to initial state', () => {
    const { result } = renderHook(() => useSocket())
    act(() => {
      result.current.focusFrequency(98000000)
    })
    expect(result.current.aiReasoning).toEqual({
      freq_hz: null,
      signal_type: null,
      confidence: null,
      confidence_score: null,
      au_legal_status: null,
      reasoning: null,
      timestamp: null,
      source: null,
      peak_power_db: null,
      peak_bin_power_db: null,
      snr_db: null,
      bandwidth_hz: null,
      spectral_flatness: null,
      chroma_distance: null,
      signal_threshold_db: null,
      snr_margin_db: null,
      novel: null,
    })
  })

  it('scan_result matching focusedFreq updates aiReasoning', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    act(() => {
      result.current.focusFrequency(98000000)
    })

    const payload = {
      center_freq_hz: 98000000,
      signal_type: 'fm_broadcast',
      confidence: 'high',
      confidence_score: 0.95,
      au_legal_status: 'LEGAL RX',
      reasoning: 'Signal matches FM broadcast characteristics',
      timestamp: '2026-06-03T12:00:00.000Z',
    }

    act(() => {
      handler(payload)
    })

    expect(result.current.aiReasoning).toEqual({
      freq_hz: 98000000,
      signal_type: 'fm_broadcast',
      confidence: 'high',
      confidence_score: 0.95,
      au_legal_status: 'LEGAL RX',
      reasoning: 'Signal matches FM broadcast characteristics',
      timestamp: '2026-06-03T12:00:00.000Z',
      peak_power_db: null,
      peak_bin_power_db: null,
      snr_db: null,
      bandwidth_hz: null,
      spectral_flatness: null,
      chroma_distance: null,
      signal_threshold_db: null,
      snr_margin_db: null,
      novel: null,
      source: null,
    })
  })

  it('scan_result with fingerprint fields populates aiReasoning', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    act(() => {
      result.current.focusFrequency(98000000)
    })

    const payload = {
      center_freq_hz: 98000000,
      signal_type: 'fm_broadcast',
      confidence: 'high',
      confidence_score: 0.95,
      au_legal_status: 'LEGAL RX',
      reasoning: 'Strong FM carrier',
      timestamp: '2026-06-03T12:00:00.000Z',
      peak_power_db: -72.1,
      peak_bin_power_db: -70.5,
      snr_db: 8.4,
      bandwidth_hz: 0,
      spectral_flatness: 0.123,
      chroma_distance: 0.456,
    }

    act(() => {
      handler(payload)
    })

    expect(result.current.aiReasoning).toEqual({
      freq_hz: 98000000,
      signal_type: 'fm_broadcast',
      confidence: 'high',
      confidence_score: 0.95,
      au_legal_status: 'LEGAL RX',
      reasoning: 'Strong FM carrier',
      timestamp: '2026-06-03T12:00:00.000Z',
      peak_power_db: -72.1,
      peak_bin_power_db: -70.5,
      snr_db: 8.4,
      bandwidth_hz: 0,
      spectral_flatness: 0.123,
      chroma_distance: 0.456,
      signal_threshold_db: null,
      snr_margin_db: null,
      novel: null,
      source: null,
    })
  })

  it('scan_result with source="decode" propagates to aiReasoning.source', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    act(() => {
      result.current.focusFrequency(1090000000)
    })

    act(() => {
      handler({
        center_freq_hz: 1090000000,
        signal_type: 'adsb',
        confidence: 'high',
        confidence_score: 1.0,
        au_legal_status: 'LEGAL RX',
        reasoning: 'Confirmed ADS-B decode',
        timestamp: '2026-07-14T12:00:00.000Z',
        source: 'decode',
      })
    })

    expect(result.current.aiReasoning.source).toBe('decode')
  })

  it('scan_result with source="fingerprint" propagates to aiReasoning.source', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    act(() => {
      result.current.focusFrequency(98000000)
    })

    act(() => {
      handler({
        center_freq_hz: 98000000,
        signal_type: 'fm_broadcast',
        confidence: 'high',
        confidence_score: 0.95,
        au_legal_status: 'LEGAL RX',
        reasoning: 'Strong FM carrier',
        timestamp: '2026-07-14T12:00:00.000Z',
        source: 'fingerprint',
        snr_db: 12.0,
        bandwidth_hz: 200000,
      })
    })

    expect(result.current.aiReasoning.source).toBe('fingerprint')
  })

  it('scan_result stores peak_bin_power_db in scanResults entry', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    const payload = {
      timestamp: '2026-06-03T12:00:00.000Z',
      center_freq_hz: 98000000,
      signal_type: 'fm_broadcast',
      confidence: 'high',
      confidence_score: 0.95,
      peak_power_db: -72.1,
      peak_bin_power_db: -65.0,
    }

    act(() => {
      handler(payload)
    })

    expect(result.current.scanResults[0].peak_bin_power_db).toBe(-65.0)
  })

  it('scan_result within tolerance of focusedFreq updates aiReasoning (Phase 76 demo-mode offset)', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    act(() => {
      result.current.focusFrequency(1_090_000_000)
    })

    const payload = {
      center_freq_hz: 1_090_030_000,
      signal_type: 'adsb',
      confidence: 'high',
      confidence_score: 1.0,
      au_legal_status: 'LEGAL RX',
      reasoning: 'Confirmed ADS-B decode',
      timestamp: '2026-08-31T12:00:00.000Z',
      source: 'decode',
    }

    act(() => {
      handler(payload)
    })

    expect(result.current.aiReasoning.freq_hz).toBe(1_090_030_000)
    expect(result.current.aiReasoning.signal_type).toBe('adsb')
    expect(result.current.aiReasoning.source).toBe('decode')
  })

  it('scan_result NOT matching focusedFreq does NOT update aiReasoning', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    act(() => {
      result.current.focusFrequency(98000000)
    })

    const payload = {
      center_freq_hz: 1090000000,
      signal_type: 'adsb',
      confidence: 'high',
      confidence_score: 0.98,
      au_legal_status: 'LEGAL RX',
      reasoning: 'ADS-B signal detected',
      timestamp: '2026-06-03T12:00:00.000Z',
    }

    act(() => {
      handler(payload)
    })

    expect(result.current.aiReasoning.signal_type).toBeNull()
  })

  it('scan_result propagates novel field into aiReasoning', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['scan_result'][0]

    act(() => {
      result.current.focusFrequency(98000000)
    })

    act(() => {
      handler({
        center_freq_hz: 98000000,
        signal_type: 'unknown_signal',
        confidence: 'low',
        confidence_score: 0.3,
        au_legal_status: 'verify_before_use',
        reasoning: 'Signal does not match known fingerprints',
        timestamp: '2026-06-03T12:00:00.000Z',
        novel: true,
      })
    })

    expect(result.current.aiReasoning.novel).toBe(true)
  })

  it('disconnects socket on unmount', () => {
    const { unmount } = renderHook(() => useSocket())
    unmount()
    expect(mockSocket.off).toHaveBeenCalled()
    // Catch-up subscriptions must be removed along with the live listeners.
    expect(mockSocket.off).toHaveBeenCalledWith('catch_up_snapshot')
    expect(mockSocket.disconnect).toHaveBeenCalled()
  })

  describe('catch_up_snapshot', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('replaces pre-reconnect lists in newest-first order with their existing caps', () => {
      vi.useFakeTimers()
      const now = Date.parse('2026-12-09T00:10:00Z')
      const timestamp = (index) => new Date(now - 300000 + index * 1000).toISOString()
      vi.setSystemTime(now - 400000)
      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['catch_up_snapshot'][0]
      act(() => {
        eventHandlers['connect'][0]()
        eventHandlers['scan_result'][0]({ center_freq_hz: 98000000, timestamp: timestamp(-1) })
        eventHandlers['acars_message'][0]({ registration: 'live', raw: 'live', timestamp: timestamp(-1) })
        eventHandlers['ais_message'][0]({ mmsi: 'live', raw: 'live', timestamp: timestamp(-1) })
        eventHandlers['adsb_aircraft'][0]({ icao: 'ICAO0', raw_hex: 'live', timestamp: timestamp(-1) })
      })
      vi.setSystemTime(now)
      // A reconnect discards pending events from the earlier connection.
      act(() => {
        eventHandlers['disconnect'][0]()
        eventHandlers['connect'][0]()
      })
      const scans = Array.from({ length: 230 }, (_, index) => ({
        center_freq_hz: 98000000, timestamp: timestamp(index),
      }))
      const acars = Array.from({ length: 60 }, (_, index) => ({
        registration: index === 59 ? '' : `VH-${index}`, raw: `ACARS ${index}`, timestamp: timestamp(index),
      }))
      const ais = Array.from({ length: 60 }, (_, index) => ({
        mmsi: index === 59 ? '' : String(index), raw: `AIS ${index}`, timestamp: timestamp(index),
      }))
      const raw = Array.from({ length: 60 }, (_, index) => ({
        icao: `ICAO${index}`, raw_hex: `HEX${index}`, timestamp: timestamp(index),
      }))
      const aircraft = Array.from({ length: 55 }, (_, index) => ({
        icao: `ICAO${index}`, timestamp: new Date().toISOString(),
      }))
      const snapshot = {
        scan_results: scans, acars_messages: acars, ais_messages: ais,
        adsb_aircraft: aircraft, adsb_raw: raw, trigger_armed: { adsb: true },
      }
      act(() => handler(snapshot))
      // Receiving the same history again must not append duplicate entries.
      act(() => handler(snapshot))
      expect(result.current.scanResults).toEqual(scans.slice(-200).reverse())
      expect(result.current.acarsMessages).toEqual(acars.slice(-20).reverse())
      expect(result.current.aisMessages).toEqual(ais.slice(-20).reverse())
      expect(result.current.acarsRawLog).toHaveLength(50)
      expect(result.current.acarsRawLog[0]).toEqual({
        registration: '---', raw: 'ACARS 59', timestamp: timestamp(59),
      })
      expect(result.current.acarsRawLog[49].timestamp).toBe(timestamp(10))
      expect(result.current.aisRawLog).toHaveLength(50)
      expect(result.current.aisRawLog[0]).toEqual({ mmsi: '---', raw: 'AIS 59', timestamp: timestamp(59) })
      expect(result.current.aisRawLog[49].timestamp).toBe(timestamp(10))
      expect(result.current.adsbRawLog).toEqual(raw.slice(-50).reverse())
      expect(result.current.adsbAircraft.ICAO0.raw_hex).toBeUndefined()
      expect(result.current.adsbAircraftHistory).toHaveLength(50)
      expect(result.current.adsbAircraftHistory.map((record) => record.icao))
        .toEqual(aircraft.slice(-50).reverse().map((record) => record.icao))
      expect(result.current.triggerArmed).toEqual({ adsb: true })
      // Reversing and restoring must not mutate the received snapshot.
      expect(snapshot.scan_results[0].timestamp).toBe(timestamp(0))
      expect(snapshot.adsb_aircraft[0]).not.toHaveProperty('receivedAt')
    })

    describe.each([
      ['scan_result', 'scan_results', 'scanResults', { center_freq_hz: 98000000 }, null],
      ['acars_message', 'acars_messages', 'acarsMessages', { registration: 'VH-ABC', raw: 'ACARS' }, 'acarsRawLog'],
      ['ais_message', 'ais_messages', 'aisMessages', { mmsi: '123456789', raw: '!AIVDM' }, 'aisRawLog'],
      ['adsb_aircraft', 'adsb_raw', 'adsbRawLog', { icao: 'ABCDEF', raw_hex: '8DABCDEF' }, null],
    ])('%s snapshot races', (event, snapshotKey, stateKey, fields, rawStateKey) => {
      it.each([
        ['2026-12-09T00:00:00.123100Z', '2026-12-09T00:00:00.123900Z'],
        ['2026-12-09T00:00:01Z', '2026-12-09T00:00:00Z'],
      ])('keeps post-connect live events ahead of the snapshot regardless of clock precision (%s, %s)', (snapshotTime, liveTime) => {
        const { result } = renderHook(() => useSocket())
        const snapshotRecord = { ...fields, timestamp: snapshotTime }
        const live = { ...fields, timestamp: liveTime }
        // Microseconds and skewed clocks must not affect connection order.
        act(() => {
          eventHandlers['connect'][0]()
          eventHandlers[event][0](live)
          eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [snapshotRecord] })
        })
        expect(result.current[stateKey]).toEqual([live, snapshotRecord])
        if (rawStateKey) {
          expect(result.current[rawStateKey].map((record) => record.timestamp))
            .toEqual([liveTime, snapshotTime])
        }
        if (event === 'scan_result') {
          expect(result.current.aiReasoning.timestamp).toBe(liveTime)
        }
      })

      it('keeps a live event when the snapshot list is empty', () => {
        const { result } = renderHook(() => useSocket())
        const live = { ...fields, timestamp: '2026-12-09T00:00:01Z' }
        act(() => {
          eventHandlers['connect'][0]()
          eventHandlers[event][0](live)
          eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [] })
        })
        expect(result.current[stateKey]).toEqual([live])
        if (rawStateKey) expect(result.current[rawStateKey]).toHaveLength(1)
      })

      it('keeps buffered live events when connect fires before their snapshot', () => {
        const { result } = renderHook(() => useSocket())
        const live = { ...fields, timestamp: '2026-12-09T00:00:01Z' }
        // Socket.IO can deliver buffered events before acknowledging connect.
        act(() => {
          eventHandlers[event][0](live)
          eventHandlers['connect'][0]()
          eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [] })
        })
        expect(result.current[stateKey]).toEqual([live])
        if (rawStateKey) expect(result.current[rawStateKey]).toHaveLength(1)
      })

      it('does not double a live event also present in the snapshot', () => {
        const { result } = renderHook(() => useSocket())
        const live = { ...fields, timestamp: '2026-12-09T00:00:01Z' }
        // Equal payloads with a different wire key order are still duplicates.
        const duplicate = Object.fromEntries(Object.entries(live).reverse())
        act(() => {
          eventHandlers['connect'][0]()
          eventHandlers[event][0](live)
          eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [live, duplicate] })
        })
        act(() => eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [duplicate] }))
        expect(result.current[stateKey]).toEqual([live])
        if (rawStateKey) expect(result.current[rawStateKey]).toHaveLength(1)
      })

      it('removes unknown keys before storing and deduplicating restored records', () => {
        const { result } = renderHook(() => useSocket())
        const record = { ...fields, timestamp: '2026-12-09T00:00:01Z' }
        const extra = { ...record, unexpected: { nested: 'ignored' }, extra_scalar: 123 }
        // An extra field must not cause an otherwise valid record to be dropped.
        act(() => eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [extra] }))
        expect(result.current[stateKey]).toEqual([record])
        act(() => {
          eventHandlers['connect'][0]()
          eventHandlers[event][0](record)
          eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [record, extra] })
        })
        expect(result.current[stateKey]).toEqual([record])
        expect(result.current[stateKey][0]).not.toHaveProperty('unexpected')
        expect(result.current[stateKey][0]).not.toHaveProperty('extra_scalar')
        if (rawStateKey) expect(result.current[rawStateKey]).toHaveLength(1)
        // Cleaning must not mutate the payload received from the server.
        expect(extra.unexpected).toEqual({ nested: 'ignored' })
        expect(extra.extra_scalar).toBe(123)
      })

      it('keeps an overlapping live event in snapshot order behind later snapshot entries', () => {
        const { result } = renderHook(() => useSocket())
        const live = { ...fields, timestamp: '2026-12-09T00:00:00.123100Z' }
        const latest = { ...fields, timestamp: '2026-12-09T00:00:00.123900Z' }
        act(() => {
          eventHandlers['connect'][0]()
          eventHandlers[event][0](live)
          eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [live, latest] })
        })
        expect(result.current[stateKey]).toEqual([latest, live])
        if (rawStateKey) {
          expect(result.current[rawStateKey].map((record) => record.timestamp))
            .toEqual([latest.timestamp, live.timestamp])
        }
      })

      it('clears pending live entries after the snapshot is applied', () => {
        const { result } = renderHook(() => useSocket())
        const live = { ...fields, timestamp: '2026-12-09T00:00:01Z' }
        act(() => {
          eventHandlers['connect'][0]()
          eventHandlers[event][0](live)
          eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [] })
        })
        expect(result.current[stateKey]).toEqual([live])
        act(() => eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [] }))
        expect(result.current[stateKey]).toEqual([])
        if (rawStateKey) expect(result.current[rawStateKey]).toEqual([])
      })

      it('replaces entries from before the latest connect even when their timestamp is later', () => {
        const { result } = renderHook(() => useSocket())
        const oldConnection = { ...fields, timestamp: '2026-12-09T00:00:02Z' }
        const snapshotRecord = { ...fields, timestamp: '2026-12-09T00:00:01Z' }
        act(() => {
          eventHandlers['connect'][0]()
          eventHandlers[event][0](oldConnection)
          eventHandlers['disconnect'][0]()
          eventHandlers['connect'][0]()
          eventHandlers['catch_up_snapshot'][0]({ [snapshotKey]: [snapshotRecord] })
        })
        expect(result.current[stateKey]).toEqual([snapshotRecord])
        if (rawStateKey) {
          expect(result.current[rawStateKey].map((record) => record.timestamp))
            .toEqual([snapshotRecord.timestamp])
        }
        if (event === 'scan_result') {
          expect(result.current.aiReasoning.timestamp).toBe(snapshotRecord.timestamp)
        }
      })
    })

    it.each(['before', 'after'])('restores a reconnect snapshot %s connect without retaining the old connection', (ordering) => {
      vi.useFakeTimers()
      const now = Date.parse('2026-12-09T00:10:00Z')
      vi.setSystemTime(now)
      const { result } = renderHook(() => useSocket())
      const timestamp = new Date(now - 1000).toISOString()
      const scan = {
        center_freq_hz: 98000000, timestamp, signal_type: 'fm_broadcast',
        confidence: 'high', confidence_score: 0.9, reasoning: 'restored reasoning',
      }
      const acars = { registration: 'VH-NEW', raw: 'restored ACARS', timestamp }
      const ais = { mmsi: '123456789', raw: 'restored AIS', timestamp }
      const aircraft = { icao: 'ABCDEF', callsign: 'RESTORED', altitude_ft: 30000, timestamp }
      const raw = { icao: aircraft.icao, raw_hex: '8DABCDEF', timestamp }
      act(() => {
        eventHandlers['connect'][0]()
        eventHandlers['scan_result'][0]({ ...scan, reasoning: 'old reasoning' })
        eventHandlers['acars_message'][0]({ ...acars, raw: 'old ACARS' })
        eventHandlers['ais_message'][0]({ ...ais, raw: 'old AIS' })
        eventHandlers['adsb_aircraft'][0]({
          ...aircraft, callsign: 'OLD', altitude_ft: 10000, raw_hex: 'OLD FRAME',
        })
        eventHandlers['adsb_aircraft'][0]({ icao: 'ABSENT', timestamp })
      })
      expect(result.current.aiReasoning.reasoning).toBe('old reasoning')
      act(() => {
        eventHandlers['disconnect'][0]()
        if (ordering === 'after') eventHandlers['connect'][0]()
        // The default server sends its snapshot before the reconnect acknowledgement.
        eventHandlers['catch_up_snapshot'][0]({
          scan_results: [scan], acars_messages: [acars], ais_messages: [ais],
          adsb_aircraft: [aircraft], adsb_raw: [raw],
        })
      })
      expect(result.current.scanResults).toEqual([scan])
      expect(result.current.aiReasoning).toMatchObject({
        reasoning: scan.reasoning, timestamp, confidence_score: 0.9,
      })
      expect(result.current.acarsMessages).toEqual([acars])
      expect(result.current.acarsRawLog).toEqual([acars])
      expect(result.current.aisMessages).toEqual([ais])
      expect(result.current.aisRawLog).toEqual([ais])
      expect(result.current.adsbAircraft).toEqual({
        ABCDEF: { ...aircraft, receivedAt: now - 1000 },
      })
      expect(result.current.adsbAircraftHistory).toEqual([result.current.adsbAircraft.ABCDEF])
      expect(result.current.adsbRawLog).toEqual([raw])
      if (ordering === 'before') {
        expect(result.current.isConnected).toBe(false)
        act(() => eventHandlers['connect'][0]())
      }
      expect(result.current.isConnected).toBe(true)
      expect(result.current.aiReasoning.reasoning).toBe(scan.reasoning)
    })

    it('starts a remounted socket with empty live memory even without a disconnect callback', () => {
      const first = renderHook(() => useSocket())
      const timestamp = new Date().toISOString()
      act(() => {
        eventHandlers['connect'][0]()
        eventHandlers['scan_result'][0]({
          center_freq_hz: 98000000, timestamp, reasoning: 'old reasoning',
        })
        eventHandlers['adsb_aircraft'][0]({ icao: 'OLD', callsign: 'OLD', timestamp })
      })
      // Cleanup removes listeners before disconnecting; the mock fires no callback.
      first.unmount()
      const { result } = renderHook(() => useSocket())
      const scan = { center_freq_hz: 98000000, timestamp, reasoning: 'restored reasoning' }
      act(() => eventHandlers['catch_up_snapshot'][1]({
        scan_results: [scan], adsb_aircraft: [], adsb_raw: [],
        acars_messages: [], ais_messages: [],
      }))
      expect(result.current.scanResults).toEqual([scan])
      expect(result.current.aiReasoning.reasoning).toBe(scan.reasoning)
      expect(result.current.adsbAircraft).toEqual({})
      expect(result.current.adsbAircraftHistory).toEqual([])
      expect(result.current.adsbRawLog).toEqual([])
      expect(result.current.acarsMessages).toEqual([])
      expect(result.current.aisMessages).toEqual([])
    })

    it('clears live memory when StrictMode replays socket setup without a disconnect callback', () => {
      const timestamp = new Date().toISOString()
      const scan = { center_freq_hz: 98000000, timestamp, reasoning: 'restored reasoning' }
      const register = mockSocket.on.getMockImplementation()
      let subscriptions = 0
      io.mockImplementation(() => {
        subscriptions += 1
        return mockSocket
      })
      mockSocket.on.mockImplementation((event, callback) => {
        register(event, callback)
        // Seed the first effect's buffer, then deliver the replacement snapshot
        // during setup replay. Cleanup disconnects without invoking a handler.
        if (subscriptions === 1 && event === 'scan_result') {
          callback({ ...scan, reasoning: 'old reasoning' })
        }
        if (subscriptions === 2 && event === 'catch_up_snapshot') {
          callback({ scan_results: [scan] })
        }
        return mockSocket
      })
      const { result } = renderHook(() => useSocket(), {
        wrapper: ({ children }) => createElement(StrictMode, null, children),
      })
      expect(subscriptions).toBe(2)
      expect(result.current.scanResults).toEqual([scan])
      expect(result.current.aiReasoning.reasoning).toBe(scan.reasoning)
    })

    it('fills a velocity-only live aircraft from snapshot fields without refreshing position time', () => {
      vi.useFakeTimers()
      const now = Date.parse('2026-12-09T00:10:00Z')
      vi.setSystemTime(now)
      const { result } = renderHook(() => useSocket())
      const snapshotRecord = {
        icao: 'ABCDEF', timestamp: new Date(now - 1000).toISOString(),
        callsign: 'KNOWN', latitude: -34.5, longitude: 138.6, altitude_ft: 30000,
        bearing_deg: 45, range_nm: 10, delta_r_deg_per_sec: 0.5,
        position_timestamp: new Date(now - 60000).toISOString(),
      }
      const live = {
        icao: 'ABCDEF', timestamp: new Date(now - 5000).toISOString(),
        callsign: null, latitude: null, longitude: null, altitude_ft: null,
        bearing_deg: null, range_nm: null, delta_r_deg_per_sec: null,
        groundspeed: 450, track: 90, vertical_rate: 0,
      }
      act(() => {
        eventHandlers['connect'][0]()
        eventHandlers['adsb_aircraft'][0](live)
        eventHandlers['adsb_aircraft'][0]({ ...live, icao: 'NEWICAO' })
      })
      act(() => eventHandlers['catch_up_snapshot'][0]({ adsb_aircraft: [snapshotRecord] }))
      const aircraft = result.current.adsbAircraft.ABCDEF
      expect(aircraft).toEqual({
        ...live, callsign: 'KNOWN', latitude: -34.5, longitude: 138.6, altitude_ft: 30000,
        bearing_deg: 45, range_nm: 10, delta_r_deg_per_sec: 0.5,
        positionTimestamp: snapshotRecord.position_timestamp, receivedAt: now,
      })
      expect(aircraft).not.toHaveProperty('position_timestamp')
      expect(result.current.adsbAircraft.NEWICAO).toBeDefined()
      expect(result.current.adsbAircraft.NEWICAO).not.toHaveProperty('positionTimestamp')
      expect(result.current.adsbAircraftHistory.map((record) => record.icao))
        .toEqual(['NEWICAO', 'ABCDEF'])
      expect(result.current.adsbAircraftHistory[1]).toEqual(aircraft)
    })

    it('restores an aircraft already received live without duplicating its history', () => {
      vi.useFakeTimers()
      const now = Date.parse('2026-12-09T00:10:00Z')
      vi.setSystemTime(now)
      const { result } = renderHook(() => useSocket())
      const record = { icao: 'ABCDEF', timestamp: new Date(now).toISOString(), callsign: 'KNOWN' }
      act(() => {
        eventHandlers['connect'][0]()
        eventHandlers['adsb_aircraft'][0](record)
        eventHandlers['catch_up_snapshot'][0]({ adsb_aircraft: [record] })
      })
      expect(Object.keys(result.current.adsbAircraft)).toEqual(['ABCDEF'])
      expect(result.current.adsbAircraftHistory).toEqual([{ ...record, receivedAt: now }])
    })

    it('keeps the actual live position time when a later live frame carries only velocity', () => {
      vi.useFakeTimers()
      const now = Date.parse('2026-12-09T00:10:00Z')
      vi.setSystemTime(now)
      const { result } = renderHook(() => useSocket())
      const fix = {
        icao: 'ABCDEF', timestamp: '2026-12-09T00:09:59.123100Z', bearing_deg: 55, range_nm: 7,
      }
      act(() => {
        eventHandlers['connect'][0]()
        eventHandlers['adsb_aircraft'][0](fix)
        eventHandlers['adsb_aircraft'][0]({
          icao: fix.icao, timestamp: '2026-12-09T00:09:59.123900Z', groundspeed: 450,
        })
        eventHandlers['catch_up_snapshot'][0]({ adsb_aircraft: [{
          icao: fix.icao, timestamp: fix.timestamp, bearing_deg: 45, range_nm: 10,
          position_timestamp: '2026-12-09T00:09:00Z', callsign: 'KNOWN',
        }] })
      })
      expect(result.current.adsbAircraft.ABCDEF).toMatchObject({
        bearing_deg: 55, range_nm: 7, positionTimestamp: fix.timestamp,
        callsign: 'KNOWN', groundspeed: 450, receivedAt: now,
      })
    })

    it('replaces aircraft from the previous connection even if their browser arrival was later', () => {
      vi.useFakeTimers()
      const now = Date.parse('2026-12-09T00:10:00Z')
      vi.setSystemTime(now)
      const { result } = renderHook(() => useSocket())
      const timestamp = new Date(now - 1000).toISOString()
      act(() => {
        eventHandlers['connect'][0]()
        eventHandlers['adsb_aircraft'][0]({
          icao: 'ABCDEF', callsign: 'OLD CONNECTION', timestamp: new Date(now - 5000).toISOString(),
        })
        eventHandlers['adsb_aircraft'][0]({ icao: 'ABSENT', timestamp })
        eventHandlers['disconnect'][0]()
        eventHandlers['connect'][0]()
        eventHandlers['catch_up_snapshot'][0]({ adsb_aircraft: [{ icao: 'ABCDEF', callsign: 'SNAPSHOT', timestamp }] })
      })
      expect(result.current.adsbAircraft).toEqual({
        ABCDEF: { icao: 'ABCDEF', callsign: 'SNAPSHOT', timestamp, receivedAt: now - 1000 },
      })
      expect(result.current.adsbAircraftHistory).toEqual([result.current.adsbAircraft.ABCDEF])
    })

    it('uses the live reasoning mapper and the newest result matching focus at snapshot arrival', () => {
      const { result } = renderHook(() => useSocket())
      const matching = {
        center_freq_hz: 1090030000, signal_type: 'adsb', confidence: 'high',
        confidence_score: 0, novel: false, source: 'decode', bandwidth_hz: 0,
        reasoning: 'matching', timestamp: '2026-12-09T00:00:01Z', snr_margin_db: 0,
      }
      act(() => {
        result.current.focusFrequency(1090000000)
        eventHandlers['scan_result'][0](matching)
      })
      const liveReasoning = result.current.aiReasoning
      // After reconnect, the snapshot must use the shared mapper afresh.
      act(() => {
        eventHandlers['disconnect'][0]()
        eventHandlers['connect'][0]()
      })
      act(() => eventHandlers['catch_up_snapshot'][0]({
        scan_results: [
          { ...matching, timestamp: '2026-12-09T00:00:00Z', reasoning: 'older' },
          matching,
          { center_freq_hz: 98000000, timestamp: '2026-12-09T00:00:02Z' },
        ],
      }))
      expect(result.current.aiReasoning).toEqual(liveReasoning)
      expect(result.current.aiReasoning.confidence_score).toBe(0)
      const restored = result.current.aiReasoning
      act(() => eventHandlers['catch_up_snapshot'][0]({
        scan_results: [{ center_freq_hz: 98000000, reasoning: 'other band', timestamp: '2026-12-09T00:00:03Z' }],
      }))
      expect(result.current.aiReasoning).toBe(restored)
    })

    it('restores position time directly and prunes aircraft by their recorded frame time', () => {
      vi.useFakeTimers()
      const now = Date.parse('2026-12-09T00:10:00Z')
      vi.setSystemTime(now)
      const { result } = renderHook(() => useSocket())
      const fresh = {
        icao: 'FRESH', timestamp: new Date(now - 1000).toISOString(),
        bearing_deg: 45, range_nm: 10, delta_r_deg_per_sec: 0.5,
        position_timestamp: new Date(now - 60000).toISOString(),
      }
      const stale = {
        icao: 'STALE', timestamp: new Date(now - ADSB_AIRCRAFT_CUTOFF_MS - 1).toISOString(),
      }
      const noPositionTime = {
        icao: 'NOFIX', timestamp: new Date(now).toISOString(), bearing_deg: 45, range_nm: 10,
      }
      act(() => eventHandlers['catch_up_snapshot'][0]({
        adsb_aircraft: [stale, fresh, noPositionTime],
      }))
      expect(result.current.adsbAircraft.FRESH).toEqual({
        icao: fresh.icao, timestamp: fresh.timestamp, bearing_deg: 45, range_nm: 10,
        delta_r_deg_per_sec: 0.5, positionTimestamp: fresh.position_timestamp, receivedAt: now - 1000,
      })
      expect(result.current.adsbAircraft.FRESH).not.toHaveProperty('position_timestamp')
      expect(result.current.adsbAircraft.NOFIX).not.toHaveProperty('positionTimestamp')
      expect(result.current.adsbAircraft.STALE).toBeUndefined()
      expect(result.current.adsbAircraftHistory.map((record) => record.icao))
        .toEqual(['NOFIX', 'FRESH', 'STALE'])
      expect(result.current.adsbAircraftHistory[2].receivedAt).toBe(Date.parse(stale.timestamp))
      expect(fresh).not.toHaveProperty('receivedAt')
      expect(fresh).toHaveProperty('position_timestamp')
    })

    it.each(['', 'invalid'])(
      'falls back to arrival time for an unparseable string aircraft timestamp (%j)', (timestamp) => {
        vi.useFakeTimers()
        const now = Date.parse('2026-12-09T00:10:00Z')
        vi.setSystemTime(now)
        const { result } = renderHook(() => useSocket())
        act(() => eventHandlers['catch_up_snapshot'][0]({ adsb_aircraft: [{ icao: 'FALLBACK', timestamp }] }))
        expect(result.current.adsbAircraft.FALLBACK.receivedAt).toBe(now)
      },
    )

    it.each([undefined, null, 42, true, [], { toString: null, valueOf: null }])(
      'drops records with non-string timestamps from every snapshot list (%j)', (timestamp) => {
        const { result } = renderHook(() => useSocket())
        act(() => eventHandlers['catch_up_snapshot'][0]({
          scan_results: [{ center_freq_hz: 98000000, timestamp }],
          acars_messages: [{ registration: 'VH-ABC', raw: 'ACARS', timestamp }],
          ais_messages: [{ mmsi: '123456789', raw: '!AIVDM', timestamp }],
          adsb_aircraft: [{ icao: 'ABCDEF', timestamp }],
          adsb_raw: [{ icao: 'ABCDEF', raw_hex: '8DABCDEF', timestamp }],
        }))
        for (const key of ['scanResults', 'acarsMessages', 'aisMessages', 'acarsRawLog',
          'aisRawLog', 'adsbAircraftHistory', 'adsbRawLog']) {
          expect(result.current[key]).toEqual([])
        }
        expect(result.current.adsbAircraft).toEqual({})
      },
    )

    it.each([undefined, null, '98000000', true, NaN, Infinity, -Infinity])(
      'drops scan results without finite numeric frequencies (%j)', (center_freq_hz) => {
        const { result } = renderHook(() => useSocket())
        act(() => eventHandlers['catch_up_snapshot'][0]({
          scan_results: [{ center_freq_hz, timestamp: '2026-12-09T00:00:00Z' }],
        }))
        expect(result.current.scanResults).toEqual([])
      },
    )

    it.each([undefined, null, '', 42, [], {}])(
      'drops aircraft and raw frames without string ICAOs (%j)', (icao) => {
        const { result } = renderHook(() => useSocket())
        const timestamp = new Date().toISOString()
        act(() => eventHandlers['catch_up_snapshot'][0]({
          adsb_aircraft: [{ icao, timestamp }],
          adsb_raw: [{ icao, raw_hex: '8DABCDEF', timestamp }],
        }))
        expect(result.current.adsbAircraft).toEqual({})
        expect(result.current.adsbAircraftHistory).toEqual([])
        expect(result.current.adsbRawLog).toEqual([])
      },
    )

    it.each([
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { signal_type: {} }],
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { signal_type: 123 }],
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { confidence_score: '0.9' }],
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { confidence: true }],
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { novel: 'false' }],
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { source: 123 }],
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { is_burst: 1 }],
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { reasoning: [] }],
      ['scan_results', 'scanResults', { center_freq_hz: 98000000 }, { snr_db: NaN }],
      ['acars_messages', 'acarsMessages', { raw: 'ACARS' }, { text: {} }],
      ['acars_messages', 'acarsMessages', { raw: 'ACARS' }, { registration: [] }],
      ['acars_messages', 'acarsMessages', { raw: 'ACARS' }, { freq_hz: Infinity }],
      ['acars_messages', 'acarsMessages', { raw: 'ACARS' }, { crc_ok: 'false' }],
      ['acars_messages', 'acarsMessages', { raw: 'ACARS' }, { freq_hz: '129125000' }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { vessel_name: {} }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { speed: -Infinity }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { mmsi: 123456789 }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { vessel_name: false }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { lat: true }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { lat: 'abc' }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { lon: 'abc' }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { speed: 'abc' }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { course: 'abc' }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { lat: '' }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { lat: NaN }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { lon: Infinity }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { speed: NaN }],
      ['ais_messages', 'aisMessages', { raw: '!AIVDM' }, { course: -Infinity }],
      ['adsb_aircraft', 'adsbAircraftHistory', { icao: 'ABCDEF' }, { callsign: {} }],
      ['adsb_aircraft', 'adsbAircraftHistory', { icao: 'ABCDEF' }, { altitude_ft: [] }],
      ['adsb_aircraft', 'adsbAircraftHistory', { icao: 'ABCDEF' }, { position_timestamp: {} }],
      ['adsb_aircraft', 'adsbAircraftHistory', { icao: 'ABCDEF' }, { altitude_ft: '30000' }],
      ['adsb_aircraft', 'adsbAircraftHistory', { icao: 'ABCDEF' }, { delta_r_deg_per_sec: '0.5' }],
      ['adsb_aircraft', 'adsbAircraftHistory', { icao: 'ABCDEF' }, { position_timestamp: 123 }],
      ['adsb_raw', 'adsbRawLog', { icao: 'ABCDEF' }, { raw_hex: {} }],
      ['adsb_raw', 'adsbRawLog', { icao: 'ABCDEF' }, { raw_hex: 123 }],
      ['adsb_raw', 'adsbRawLog', { icao: 'ABCDEF' }, { raw_hex: null }],
    ])('drops %s records with wrong field types or non-finite numbers (%j, %j, %j)', (snapshotKey, stateKey, fields, invalid) => {
      const { result } = renderHook(() => useSocket())
      act(() => eventHandlers['catch_up_snapshot'][0]({
        [snapshotKey]: [{ ...fields, ...invalid, timestamp: new Date().toISOString() }],
      }))
      expect(result.current[stateKey]).toEqual([])
      expect(result.current.acarsRawLog).toEqual([])
      expect(result.current.aisRawLog).toEqual([])
      expect(result.current.adsbAircraft).toEqual({})
      expect(result.current.aiReasoning.signal_type).toBeNull()
    })

    it('keeps decode scan results with null fingerprint fields and AIS placeholders', () => {
      const { result } = renderHook(() => useSocket())
      const timestamp = new Date().toISOString()
      const scan = {
        timestamp, center_freq_hz: 1090000000, signal_type: 'adsb',
        confidence: 'high', confidence_score: 1, novel: false,
        au_legal_status: 'legal_rx', reasoning: 'Confirmed ADS-B decode', source: 'decode',
        peak_power_db: null, peak_bin_power_db: null, snr_db: null,
        bandwidth_hz: null, spectral_flatness: null, chroma_distance: null,
        signal_threshold_db: null, snr_margin_db: null, burst_ratio_db: null,
        expected_noise_ratio_db: null, burst_excess_db: null, is_burst: null,
      }
      const ais = {
        timestamp, mmsi: '123456789', vessel_name: '---', lat: '---', lon: '---',
        speed: '---', course: '---', channel: null, raw: null,
      }
      act(() => {
        result.current.focusFrequency(1090000000)
        eventHandlers['catch_up_snapshot'][0]({ scan_results: [scan], ais_messages: [ais] })
      })
      expect(result.current.scanResults).toEqual([scan])
      expect(result.current.aiReasoning).toMatchObject({
        signal_type: 'adsb', source: 'decode', confidence_score: 1,
        peak_power_db: null, snr_db: null, bandwidth_hz: null,
      })
      expect(result.current.aisMessages).toEqual([ais])
      expect(result.current.aisRawLog).toEqual([])
    })

    it('keeps AIS position and motion fields that are finite numbers or exactly ---', () => {
      const { result } = renderHook(() => useSocket())
      const timestamp = new Date().toISOString()
      const numeric = {
        timestamp, mmsi: '123456789', vessel_name: 'SPIRIT', lat: -35.5, lon: 138.25,
        speed: 0, course: 359.9, channel: 'A', raw: null,
      }
      const mixed = {
        timestamp, mmsi: '987654321', vessel_name: '---', lat: '---', lon: 138.5,
        speed: '---', course: 12.5, channel: 'B', raw: null,
      }
      act(() => {
        eventHandlers['catch_up_snapshot'][0]({ ais_messages: [numeric, mixed] })
      })
      expect(result.current.aisMessages).toHaveLength(2)
      expect(result.current.aisMessages).toEqual(expect.arrayContaining([numeric, mixed]))
    })

    it('keeps allowed null scan, ACARS and aircraft fields', () => {
      const { result } = renderHook(() => useSocket())
      const timestamp = new Date().toISOString()
      const scan = {
        center_freq_hz: 98000000, timestamp, signal_type: null, confidence: null,
        confidence_score: null, au_legal_status: null, reasoning: null,
        source: null, novel: null,
      }
      const acars = {
        timestamp, freq_hz: 129125000, crc_ok: false, registration: null,
        label: null, block_id: null, text: null, raw: null,
      }
      const aircraft = {
        icao: 'ABCDEF', timestamp, callsign: null, squawk: null, raw_hex: null,
        altitude_ft: null, latitude: null, longitude: null, groundspeed: null,
        track: null, vertical_rate: null, bearing_deg: null, range_nm: null,
        delta_r_deg_per_sec: null, position_timestamp: null,
      }
      act(() => eventHandlers['catch_up_snapshot'][0]({
        scan_results: [scan], acars_messages: [acars], adsb_aircraft: [aircraft],
      }))
      expect(result.current.scanResults).toEqual([scan])
      expect(result.current.acarsMessages).toEqual([acars])
      expect(result.current.acarsRawLog).toEqual([])
      const { position_timestamp: positionTimestamp, ...fields } = aircraft
      expect(result.current.adsbAircraft.ABCDEF).toEqual({
        ...fields, positionTimestamp, receivedAt: Date.parse(timestamp),
      })
      expect(result.current.adsbAircraftHistory).toEqual([result.current.adsbAircraft.ABCDEF])
    })

    it('drops unknown aircraft fields while preserving the emitted bearing rate', () => {
      const { result } = renderHook(() => useSocket())
      const timestamp = new Date().toISOString()
      const aircraft = {
        icao: 'ABCDEF', timestamp, bearing_deg: 45, range_nm: 10,
        delta_r_deg_per_sec: 0.5, position_timestamp: timestamp,
      }
      act(() => eventHandlers['catch_up_snapshot'][0]({ adsb_aircraft: [{
        ...aircraft, unexpected: { nested: true }, receivedAt: 0, positionTimestamp: 'invalid',
        // This RANGE rate is not the backend's BEARING rate in degrees/s.
        deltaRNmPerSec: 99,
      }] }))
      const { position_timestamp: positionTimestamp, ...fields } = aircraft
      expect(result.current.adsbAircraft.ABCDEF).toEqual({
        ...fields, positionTimestamp, receivedAt: Date.parse(timestamp),
      })
      expect(result.current.adsbAircraftHistory).toEqual([result.current.adsbAircraft.ABCDEF])
    })

    it.each([undefined, null, [], 'invalid', 42, true, new Date(0)])(
      'ignores malformed snapshot payloads and individual fields (%j)', (invalid) => {
        const { result } = renderHook(() => useSocket())
        const handler = eventHandlers['catch_up_snapshot'][0]
        const timestamp = new Date().toISOString()
        act(() => handler({
          scan_results: [{ center_freq_hz: 98000000, timestamp }],
          acars_messages: [{ raw: 'acars', timestamp }], ais_messages: [{ raw: 'ais', timestamp }],
          adsb_aircraft: [{ icao: 'KNOWN', timestamp }],
          adsb_raw: [{ icao: 'KNOWN', raw_hex: '1234', timestamp }], trigger_armed: { adsb: true },
        }))
        const before = result.current
        expect(() => act(() => handler(invalid))).not.toThrow()
        expect(() => act(() => handler({
          scan_results: invalid, acars_messages: invalid, ais_messages: invalid,
          adsb_aircraft: invalid, adsb_raw: invalid, trigger_armed: invalid,
        }))).not.toThrow()
        // Arrays restore lists; all other malformed fields are ignored.
        if (!Array.isArray(invalid)) {
          for (const key of ['scanResults', 'acarsMessages', 'aisMessages', 'acarsRawLog',
            'aisRawLog', 'adsbAircraft', 'adsbAircraftHistory', 'adsbRawLog', 'triggerArmed']) {
            expect(result.current[key]).toBe(before[key])
          }
        }
        expect(result.current.triggerArmed).toBe(before.triggerArmed)
      },
    )

    it('drops unsafe scan frequencies and invalid array entries before storing them', () => {
      const { result } = renderHook(() => useSocket())
      const timestamp = '2026-12-09T00:00:00Z'
      expect(() => act(() => eventHandlers['catch_up_snapshot'][0]({
        // A plain object is insufficient: this field throws during numeric coercion.
        scan_results: [null, 42, { timestamp, center_freq_hz: { valueOf: null, toString: null } }],
        acars_messages: [null, {}, { timestamp, raw: '' }],
        ais_messages: ['bad', {}, { timestamp, raw: null }],
        adsb_aircraft: [null, {}, { timestamp, icao: [] }],
        adsb_raw: [null, {}, { timestamp, icao: 'VALID', raw_hex: '' }],
      }))).not.toThrow()
      expect(result.current.scanResults).toEqual([])
      expect(result.current.aiReasoning.freq_hz).toBeNull()
      expect(result.current.acarsMessages).toEqual([{ timestamp, raw: '' }])
      expect(result.current.aisMessages).toEqual([{ timestamp, raw: null }])
      expect(result.current.acarsRawLog).toEqual([])
      expect(result.current.aisRawLog).toEqual([])
      expect(result.current.adsbAircraft).toEqual({})
      expect(result.current.adsbRawLog).toEqual([])
    })
  })

  it('system_stats event exposes device and unsupportedBands on the hook return', () => {
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['system_stats'][0]

    // Before any system_stats arrives, both default to safe values
    expect(result.current.device).toBeNull()
    expect(result.current.unsupportedBands).toEqual({})

    act(() => {
      handler({
        hackrf_status: 'CONNECTED',
        active_frequency_hz: 98000000,
        scan_count: 42,
        device: 'plutosdr',
        unsupported_bands: {
          fm_broadcast: "Below Pluto's 325 MHz tuning floor (98 MHz)",
          aviation: "Below Pluto's 325 MHz tuning floor (127 MHz)",
        },
      })
    })

    expect(result.current.device).toBe('plutosdr')
    expect(result.current.unsupportedBands).toEqual({
      fm_broadcast: "Below Pluto's 325 MHz tuning floor (98 MHz)",
      aviation: "Below Pluto's 325 MHz tuning floor (127 MHz)",
    })
  })

  it('system_stats event without device/unsupported_bands keys keeps null/{}-defaults', () => {
    // Legacy / older server payload (Phase 35 and earlier do not emit
    // these keys) — the hook must still default cleanly, not crash.
    const { result } = renderHook(() => useSocket())
    const handler = eventHandlers['system_stats'][0]

    act(() => {
      handler({
        hackrf_status: 'CONNECTED',
        active_frequency_hz: 98000000,
        scan_count: 42,
      })
    })

    expect(result.current.device).toBeNull()
    expect(result.current.unsupportedBands).toEqual({})
  })

  // ------------------------------------------------------------------
  // BUG-06 — field-preserving merge for adsb_aircraft
  // Mode S typecodes carry disjoint field sets (typecode 4 = callsign,
  // typecode 19 = velocity, typecodes 9-18 = position). The old wholesale
  // replace clobbered known fields with nulls on every partial frame.
  // ------------------------------------------------------------------
  describe('BUG-06 adsb_aircraft field-preserving merge', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    const FULL_FRAME = {
      icao: 'ABCDEF',
      callsign: 'JST681',
      altitude_ft: 37000,
      latitude: -34.5,
      longitude: 138.6,
      groundspeed: 450,
      track: 90,
      vertical_rate: 0,
      bearing_deg: 45,
      delta_r_deg_per_sec: 0.5,
      range_nm: 12.3,
      timestamp: '2026-07-31T10:00:00Z',
      raw_hex: '8D4840D6202CC371C32CE057A8CF',
    }

    it('adsb_aircraft with position fields followed by velocity-only frame preserves altitude/lat/lon', () => {
      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]

      act(() => {
        handler({
          icao: 'ABCDEF',
          callsign: null,
          altitude_ft: 37000,
          latitude: -34.5,
          longitude: 138.6,
          groundspeed: null,
          track: null,
          vertical_rate: null,
          timestamp: '2026-07-31T10:00:00Z',
          raw_hex: '8D4840D6202CC371C32CE057A8CF',
        })
      })
      act(() => {
        handler({
          icao: 'ABCDEF',
          callsign: null,
          altitude_ft: null,
          latitude: null,
          longitude: null,
          groundspeed: 450,
          track: 90,
          vertical_rate: -64,
          timestamp: '2026-07-31T10:00:01Z',
          raw_hex: '8D4840D6994001B8380B22A1B3E4',
        })
      })

      const ac = result.current.adsbAircraft['ABCDEF']
      expect(ac.altitude_ft).toBe(37000)
      expect(ac.latitude).toBe(-34.5)
      expect(ac.longitude).toBe(138.6)
      expect(ac.groundspeed).toBe(450)
      expect(ac.track).toBe(90)
      expect(ac.vertical_rate).toBe(-64)
    })

    it('adsb_aircraft with identification frame (callsign only) does not wipe previously-known altitude/groundspeed/track', () => {
      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]

      act(() => {
        handler({ ...FULL_FRAME, callsign: null })
      })
      act(() => {
        handler({
          icao: 'ABCDEF',
          callsign: 'JST681',
          altitude_ft: null,
          latitude: null,
          longitude: null,
          groundspeed: null,
          track: null,
          vertical_rate: null,
          timestamp: '2026-07-31T10:00:01Z',
          raw_hex: '8D4840D6202CC371C32CE057A8CF',
        })
      })

      const ac = result.current.adsbAircraft['ABCDEF']
      expect(ac.callsign).toBe('JST681')
      expect(ac.altitude_ft).toBe(37000)
      expect(ac.groundspeed).toBe(450)
      expect(ac.track).toBe(90)
    })

    it('adsb_aircraft non-null incoming value overwrites a stored value', () => {
      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]

      act(() => {
        handler({ ...FULL_FRAME })
      })
      act(() => {
        handler({ ...FULL_FRAME, altitude_ft: 36000, timestamp: '2026-07-31T10:00:02Z' })
      })

      expect(result.current.adsbAircraft['ABCDEF'].altitude_ft).toBe(36000)
    })

    it('adsb_aircraft with brand-new ICAO stores correctly with no prior record', () => {
      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]

      act(() => {
        handler({ ...FULL_FRAME })
      })

      const ac = result.current.adsbAircraft['ABCDEF']
      expect(ac).toBeDefined()
      expect(ac.icao).toBe('ABCDEF')
      expect(ac.callsign).toBe('JST681')
      expect(ac.altitude_ft).toBe(37000)
      expect(ac.receivedAt).toBeDefined()
    })

    it('adsb_aircraft receivedAt updates on a frame that carries no new field data', () => {
      vi.useFakeTimers()
      const t0 = new Date('2026-07-31T10:00:00Z').getTime()
      vi.setSystemTime(t0)

      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]

      act(() => {
        handler({ ...FULL_FRAME })
      })
      const firstReceivedAt = result.current.adsbAircraft['ABCDEF'].receivedAt
      expect(firstReceivedAt).toBe(t0)

      const t1 = t0 + 5000
      vi.setSystemTime(t1)
      act(() => {
        handler({
          icao: 'ABCDEF',
          callsign: null,
          altitude_ft: null,
          latitude: null,
          longitude: null,
          groundspeed: null,
          track: null,
          vertical_rate: null,
          timestamp: '2026-07-31T10:00:05Z',
          raw_hex: '8D4840D6202CC371C32CE057A8CF',
        })
      })

      const ac = result.current.adsbAircraft['ABCDEF']
      expect(ac.receivedAt).toBe(t1)
      expect(ac.receivedAt).toBeGreaterThan(firstReceivedAt)
      // Field data preserved despite the empty frame
      expect(ac.altitude_ft).toBe(37000)
      expect(ac.callsign).toBe('JST681')
    })

    it('adsb_aircraft 90-second cutoff still evicts a genuinely silent aircraft', () => {
      vi.useFakeTimers()
      const t0 = new Date('2026-07-31T10:00:00Z').getTime()
      vi.setSystemTime(t0)

      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]

      act(() => {
        handler({ ...FULL_FRAME, icao: 'SILENT' })
      })
      expect(result.current.adsbAircraft['SILENT']).toBeDefined()

      // 100 seconds later a different aircraft transmits — the cutoff
      // pass inside the same update must evict the silent one.
      vi.setSystemTime(t0 + 100000)
      act(() => {
        handler({ ...FULL_FRAME, icao: 'ACTIVE' })
      })

      expect(result.current.adsbAircraft['SILENT']).toBeUndefined()
      expect(result.current.adsbAircraft['ACTIVE']).toBeDefined()
    })

    it('prunes a silent aircraft on an interval without further messages, retaining its history', () => {
      vi.useFakeTimers()
      const { result, unmount } = renderHook(() => useSocket())
      act(() => eventHandlers['adsb_aircraft'][0]({ ...FULL_FRAME }))
      const history = result.current.adsbAircraftHistory

      // Move the clock without running timers, then allow the next prune tick.
      vi.setSystemTime(Date.now() + ADSB_AIRCRAFT_CUTOFF_MS + 1)
      expect(result.current.adsbAircraft['ABCDEF']).toBeDefined()
      act(() => vi.advanceTimersByTime(ADSB_PRUNE_INTERVAL_MS))

      expect(result.current.adsbAircraft).toEqual({})
      expect(result.current.adsbAircraftHistory).toBe(history)
      expect(history[0].callsign).toBe('JST681')
      unmount()
    })

    it('keeps an aircraft receiving fresh messages beyond the original cutoff', () => {
      vi.useFakeTimers()
      const { result, unmount } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]
      act(() => handler({ ...FULL_FRAME }))
      act(() => vi.advanceTimersByTime(ADSB_AIRCRAFT_CUTOFF_MS - ADSB_PRUNE_INTERVAL_MS))
      const refreshedAt = Date.now()
      act(() => handler({ ...FULL_FRAME, callsign: null }))
      act(() => vi.advanceTimersByTime(ADSB_PRUNE_INTERVAL_MS * 2))

      expect(result.current.adsbAircraft['ABCDEF'].receivedAt).toBe(refreshedAt)
      expect(result.current.adsbAircraft['ABCDEF'].callsign).toBe('JST681')
      unmount()
    })

    it('preserves the aircraft map reference on prune ticks before expiry', () => {
      vi.useFakeTimers()
      const { result, unmount } = renderHook(() => useSocket())
      const empty = result.current.adsbAircraft
      act(() => vi.advanceTimersByTime(ADSB_PRUNE_INTERVAL_MS))
      expect(result.current.adsbAircraft).toBe(empty)

      act(() => eventHandlers['adsb_aircraft'][0]({ ...FULL_FRAME }))
      const aircraft = result.current.adsbAircraft
      act(() => vi.advanceTimersByTime(ADSB_AIRCRAFT_CUTOFF_MS - ADSB_PRUNE_INTERVAL_MS))
      expect(result.current.adsbAircraft).toBe(aircraft)
      // The strict cutoff removes records exactly at the boundary too.
      act(() => vi.advanceTimersByTime(ADSB_PRUNE_INTERVAL_MS))
      expect(result.current.adsbAircraft).toEqual({})
      unmount()
    })

    it('uses the same strict cutoff boundary when a message triggers pruning', () => {
      vi.useFakeTimers()
      const { result, unmount } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]
      act(() => handler({ ...FULL_FRAME, icao: 'SILENT' }))
      vi.setSystemTime(Date.now() + ADSB_AIRCRAFT_CUTOFF_MS)
      act(() => handler({ ...FULL_FRAME, icao: 'ACTIVE' }))
      expect(result.current.adsbAircraft['SILENT']).toBeUndefined()
      expect(result.current.adsbAircraft['ACTIVE']).toBeDefined()
      unmount()
    })

    it('clears the pruning interval on unmount', () => {
      vi.useFakeTimers()
      const timersBefore = vi.getTimerCount()
      const { unmount } = renderHook(() => useSocket())
      expect(vi.getTimerCount()).toBe(timersBefore + 1)
      unmount()
      expect(vi.getTimerCount()).toBe(timersBefore)
      expect(mockSocket.disconnect).toHaveBeenCalledTimes(1)
    })

    it('adsb_aircraft bearing_deg / delta_r_deg_per_sec / range_nm survive a subsequent position-less frame', () => {
      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]

      act(() => {
        handler({ ...FULL_FRAME })
      })
      act(() => {
        handler({
          icao: 'ABCDEF',
          callsign: 'JST681',
          altitude_ft: null,
          latitude: null,
          longitude: null,
          groundspeed: null,
          track: null,
          vertical_rate: null,
          bearing_deg: null,
          delta_r_deg_per_sec: null,
          range_nm: null,
          timestamp: '2026-07-31T10:00:01Z',
          raw_hex: '8D4840D6202CC371C32CE057A8CF',
        })
      })

      const ac = result.current.adsbAircraft['ABCDEF']
      expect(ac.bearing_deg).toBe(45)
      expect(ac.delta_r_deg_per_sec).toBe(0.5)
      expect(ac.range_nm).toBe(12.3)
    })

    it('adsb_aircraft history entry also merges field-by-field (not just the active dict)', () => {
      const { result } = renderHook(() => useSocket())
      const handler = eventHandlers['adsb_aircraft'][0]

      act(() => {
        handler({ ...FULL_FRAME, callsign: null })
      })
      act(() => {
        handler({
          icao: 'ABCDEF',
          callsign: 'JST681',
          altitude_ft: null,
          latitude: null,
          longitude: null,
          groundspeed: null,
          track: null,
          vertical_rate: null,
          timestamp: '2026-07-31T10:00:01Z',
          raw_hex: '8D4840D6202CC371C32CE057A8CF',
        })
      })

      // One entry per ICAO, carrying the best-known merged snapshot.
      expect(result.current.adsbAircraftHistory.length).toBe(1)
      const hist = result.current.adsbAircraftHistory[0]
      expect(hist.icao).toBe('ABCDEF')
      expect(hist.callsign).toBe('JST681')
      expect(hist.altitude_ft).toBe(37000)
      expect(hist.latitude).toBe(-34.5)
      expect(hist.groundspeed).toBe(450)
      expect(hist.bearing_deg).toBe(45)
    })
  })

  // ------------------------------------------------------------------
  // BUG-06 — mergeAircraftRecord pure helper
  // ------------------------------------------------------------------
  describe('mergeAircraftRecord helper', () => {
    const NOW = 1753965600000

    it.each([null, { icao: 'ABCDEF', positionTimestamp: '2026-12-03T00:00:00.000Z' }])(
      'records the raw position timestamp for new and existing aircraft (%j)', (prev) => {
        // Bearing/range alone establish a fix, without latitude/longitude.
        const timestamp = '2026-12-03T00:00:01.000Z'
        const data = { icao: 'ABCDEF', bearing_deg: 0, range_nm: 0, timestamp }
        expect(mergeAircraftRecord(prev, data, NOW).positionTimestamp).toBe(timestamp)
      }
    )

    it.each([
      {},
      { bearing_deg: null, range_nm: null, positionTimestamp: null },
      { bearing_deg: undefined, range_nm: undefined, positionTimestamp: undefined },
      { bearing_deg: NaN, range_nm: 10 },
      { bearing_deg: 45 },
      { range_nm: 10 },
      { bearing_deg: 45, range_nm: Infinity },
    ])('preserves position time when the incoming frame has no finite fix (%j)', (fields) => {
      // A newer frame time must not make the retained position fresh again.
      const prev = {
        icao: 'ABCDEF', bearing_deg: 45, range_nm: 10,
        positionTimestamp: '2026-12-03T00:00:00.000Z',
      }
      const timestamp = '2026-12-03T00:00:01.000Z'
      const merged = mergeAircraftRecord(prev, { icao: 'ABCDEF', timestamp, ...fields }, NOW)
      expect(merged.timestamp).toBe(timestamp)
      expect(merged.positionTimestamp).toBe(prev.positionTimestamp)
      expect(merged.receivedAt).toBe(NOW)
    })

    it.each([{}, { bearing_deg: NaN, range_nm: 10 }])(
      'leaves positionTimestamp absent for a new aircraft without a finite fix (%j)', (fields) => {
        const data = { icao: 'ABCDEF', timestamp: '2026-12-03T00:00:01.000Z', ...fields }
        expect(mergeAircraftRecord(null, data, NOW)).not.toHaveProperty('positionTimestamp')
      }
    )

    it('mergeAircraftRecord: brand-new ICAO returns data with receivedAt = now', () => {
      const data = { icao: 'ABCDEF', callsign: 'JST681', altitude_ft: 37000 }
      const merged = mergeAircraftRecord(null, data, NOW)
      expect(merged.icao).toBe('ABCDEF')
      expect(merged.callsign).toBe('JST681')
      expect(merged.altitude_ft).toBe(37000)
      expect(merged.receivedAt).toBe(NOW)
    })

    it('mergeAircraftRecord: incoming non-null field overwrites prev', () => {
      const prev = { icao: 'ABCDEF', altitude_ft: 37000, receivedAt: NOW - 1000 }
      const data = { icao: 'ABCDEF', altitude_ft: 36000 }
      const merged = mergeAircraftRecord(prev, data, NOW)
      expect(merged.altitude_ft).toBe(36000)
    })

    it('mergeAircraftRecord: incoming null field preserves prev', () => {
      const prev = { icao: 'ABCDEF', altitude_ft: 37000, groundspeed: 450, receivedAt: NOW - 1000 }
      const data = { icao: 'ABCDEF', altitude_ft: null, groundspeed: null }
      const merged = mergeAircraftRecord(prev, data, NOW)
      expect(merged.altitude_ft).toBe(37000)
      expect(merged.groundspeed).toBe(450)
    })

    it('mergeAircraftRecord: prev keys not in data are preserved (e.g. bearing from a prior frame)', () => {
      const prev = { icao: 'ABCDEF', bearing_deg: 45, delta_r_deg_per_sec: 0.5, receivedAt: NOW - 1000 }
      const data = { icao: 'ABCDEF', groundspeed: 450 }
      const merged = mergeAircraftRecord(prev, data, NOW)
      expect(merged.bearing_deg).toBe(45)
      expect(merged.delta_r_deg_per_sec).toBe(0.5)
      expect(merged.groundspeed).toBe(450)
      expect(merged.receivedAt).toBe(NOW)
    })

    it('mergeAircraftRecord: returns a NEW object (not a reference to prev or data)', () => {
      const prev = { icao: 'ABCDEF', altitude_ft: 37000, receivedAt: NOW - 1000 }
      const data = { icao: 'ABCDEF', altitude_ft: 36000 }
      const merged = mergeAircraftRecord(prev, data, NOW)
      expect(merged).not.toBe(prev)
      expect(merged).not.toBe(data)
      // Inputs must not be mutated by the merge
      expect(prev.altitude_ft).toBe(37000)
      expect(data.receivedAt).toBeUndefined()
    })
  })

  // ------------------------------------------------------------------
  // rf#145 — one shared connection across in-place page switches
  // ------------------------------------------------------------------
  describe('shared connection (SocketProvider)', () => {
    /** Wrap hooks in a provider with the given focus-control flag. */
    const providerWrapper = (controlsFocus) => function ProviderWrapper({ children }) {
      return createElement(SocketProvider, { controlsFocus }, children)
    }

    /** Count set_focus_frequency emits on the mock socket. */
    const focusEmits = () => mockSocket.emit.mock.calls
      .filter(([event]) => event === 'set_focus_frequency')

    beforeEach(() => {
      io.mockClear()
    })

    it('shares ONE io() call and the same data between several consumers', () => {
      const { result } = renderHook(() => ({
        first: useSocket(),
        second: useSocket({ skipInitialRetune: true }),
      }), { wrapper: providerWrapper(true) })
      expect(io).toHaveBeenCalledTimes(1)
      act(() => eventHandlers['scan_result'][0]({
        center_freq_hz: 98000000, signal_type: 'FM', timestamp: '2026-12-09T00:00:00',
      }))
      expect(result.current.first.scanResults).toHaveLength(1)
      expect(result.current.second).toBe(result.current.first)
    })

    it('opens a single connection for a dashboard-like tree and emits focus once', () => {
      // DashboardPage controls focus; WaterfallPanel is a read-only consumer.
      renderHook(() => {
        useSocket()
        useSocket({ skipInitialRetune: true })
      }, { wrapper: providerWrapper(true) })
      expect(io).toHaveBeenCalledTimes(1)
      act(() => eventHandlers['connect'][0]())
      expect(focusEmits()).toEqual([['set_focus_frequency', { freq_hz: 98000000 }]])
    })

    it('still opens its own socket without a provider', () => {
      const { result } = renderHook(() => useSocket())
      expect(io).toHaveBeenCalledTimes(1)
      act(() => eventHandlers['connect'][0]())
      expect(result.current.isConnected).toBe(true)
    })

    it('opens no socket, listener or timer when disabled', () => {
      vi.useFakeTimers()
      try {
        const timersBefore = vi.getTimerCount()
        const { result } = renderHook(() => useSocketConnection({ enabled: false }))
        expect(io).not.toHaveBeenCalled()
        expect(mockSocket.on).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(timersBefore)
        act(() => result.current.focusFrequency(1090000000))
        expect(mockSocket.emit).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('emits no focus on a reconnect while focus control is off', () => {
      const { rerender } = renderHook(
        ({ skip }) => useSocketConnection({ skipInitialRetune: skip }),
        { initialProps: { skip: false } },
      )
      act(() => eventHandlers['connect'][0]())
      expect(focusEmits()).toHaveLength(1)
      rerender({ skip: true })
      mockSocket.emit.mockClear()
      act(() => eventHandlers['disconnect'][0]())
      act(() => eventHandlers['connect'][0]())
      expect(focusEmits()).toHaveLength(0)
    })

    it('emits focus on a reconnect while focus control is on', () => {
      renderHook(() => useSocketConnection({ skipInitialRetune: false }))
      act(() => eventHandlers['connect'][0]())
      act(() => eventHandlers['disconnect'][0]())
      mockSocket.emit.mockClear()
      act(() => eventHandlers['connect'][0]())
      expect(focusEmits()).toEqual([['set_focus_frequency', { freq_hz: 98000000 }]])
    })

    it('does not adopt focus from stats while control is off, and does once it is on', () => {
      const stats = {
        active_frequency_hz: 915000000,
        unsupported_bands: { fm_broadcast: 'Below tuning range' },
      }
      const { result, rerender } = renderHook(
        ({ skip }) => useSocketConnection({ skipInitialRetune: skip }),
        { initialProps: { skip: true } },
      )
      act(() => eventHandlers['system_stats'][0](stats))
      expect(result.current.focusedFreq).toBe(98000000)
      rerender({ skip: false })
      act(() => eventHandlers['system_stats'][0](stats))
      expect(result.current.focusedFreq).toBe(915000000)
    })

    it('emits the current focus once when control switches on while connected', () => {
      const { result, rerender } = renderHook(
        ({ skip }) => useSocketConnection({ skipInitialRetune: skip }),
        { initialProps: { skip: true } },
      )
      mockSocket.connected = true
      act(() => eventHandlers['connect'][0]())
      act(() => result.current.focusFrequency(1090000000))
      mockSocket.emit.mockClear()
      rerender({ skip: false })
      expect(focusEmits()).toEqual([['set_focus_frequency', { freq_hz: 1090000000 }]])
      rerender({ skip: false })
      expect(focusEmits()).toHaveLength(1)
    })

    it('emits nothing when control switches on while disconnected, then once on connect', () => {
      const { rerender } = renderHook(
        ({ skip }) => useSocketConnection({ skipInitialRetune: skip }),
        { initialProps: { skip: true } },
      )
      mockSocket.connected = false
      rerender({ skip: false })
      expect(focusEmits()).toHaveLength(0)
      mockSocket.connected = true
      act(() => eventHandlers['connect'][0]())
      expect(focusEmits()).toEqual([['set_focus_frequency', { freq_hz: 98000000 }]])
    })

    it('does not double-emit on connect when mounted with control on', () => {
      mockSocket.connected = true
      renderHook(() => useSocketConnection({ skipInitialRetune: false }))
      act(() => eventHandlers['connect'][0]())
      expect(focusEmits()).toHaveLength(1)
    })
  })
})
