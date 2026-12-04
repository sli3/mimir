import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import SignalDetailsPanel from '../components/SignalDetailsPanel.jsx'

describe('SignalDetailsPanel receiver status badge', () => {
  it.each([
    [{ hackrf_status: 'NOT_RESPONDING' }, 'acars', 'SDR LOST'],
    [{ hackrf_status: 'DISCONNECTED' }, 'acars', 'SDR LOST'],
    [{ hackrf_status: 'DISCONNECTED' }, null, 'SDR LOST'],
    [{ hackrf_status: 'CONNECTED' }, 'acars', 'ACTIVE'],
    [{ hackrf_status: 'DEMO' }, 'acars', 'ACTIVE'],
    [undefined, 'acars', 'ACTIVE'],
    [{}, 'acars', 'ACTIVE'],
    [undefined, null, 'IDLE'],
  ])('renders %s with signal %s as %s', (systemStats, signalType, badgeText) => {
    render(
      <SignalDetailsPanel
        displayed={{ signal_type: signalType }}
        systemStats={systemStats}
        operatorState="MONITORING"
        operatorConfig={{
          opColor: 'var(--neon-cyan)',
          color: 'var(--neon-cyan)',
          label: 'MONITORING',
        }}
      />
    )

    // Check the badge independently of retained signal measurements.
    const badge = screen.getByText(badgeText).parentElement
    expect(badge).toHaveClass('gc-badge')
    for (const otherText of ['SDR LOST', 'ACTIVE', 'IDLE'].filter((text) => text !== badgeText)) {
      expect(screen.queryByText(otherText)).not.toBeInTheDocument()
    }
    if (badgeText === 'SDR LOST') {
      // Receiver loss uses steady amber styling, without the red active pulse.
      expect(badge.style.border).toBe('1px solid var(--neon-amber)')
      expect(badge.style.color).toBe('var(--neon-amber)')
      expect(badge).not.toHaveClass('gc-badge-alert')
      expect(badge).not.toHaveClass('gc-active-badge')
    }
  })
})

describe('SignalDetailsPanel AU legal colour', () => {
  it.each([
    ['legal_rx', 'var(--neon-green)'],
    ['LEGAL RX', 'var(--neon-green)'],
    ['verify_before_use', 'var(--neon-red)'],
  ])('renders %s with colour %s', (status, colour) => {
    render(
      <SignalDetailsPanel
        displayed={{ au_legal_status: status }}
        systemStats={null}
        scanResults={null}
        operatorState="MONITORING"
        operatorConfig={{
          opColor: 'var(--neon-cyan)',
          color: 'var(--neon-cyan)',
          label: 'MONITORING',
        }}
        aiReasoning={null}
        operatorTooltipVisible={false}
        setOperatorTooltipVisible={vi.fn()}
        operatorFocused={false}
        setOperatorFocused={vi.fn()}
      />
    )

    // Read the value beside the AU legal label to check this row's colour.
    const value = screen.getByText('AU legal').nextElementSibling
    expect(value).toHaveTextContent(status)
    expect(value.style.color).toBe(colour)
  })
})
