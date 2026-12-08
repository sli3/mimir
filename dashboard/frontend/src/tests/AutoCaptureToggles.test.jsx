import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import AutoCaptureToggles from '../components/AutoCaptureToggles.jsx'

const DISARMED = { fm_broadcast: false, aprs: false, ism: false, adsb: false }

describe('AutoCaptureToggles', () => {
  it('renders the four armable bands in order with OFF states', () => {
    render(<AutoCaptureToggles triggerArmed={DISARMED} onToggle={vi.fn()} />)
    expect(screen.getByText('Auto-capture')).toBeInTheDocument()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'FM OFF', 'APRS OFF', 'ISM OFF', 'ADS-B OFF',
    ])
    for (const bandKey of Object.keys(DISARMED)) {
      const button = screen.getByTestId(`trigger-toggle-${bandKey}`)
      expect(button).toBeEnabled()
      expect(button).toHaveAttribute('type', 'button')
      expect(button).toHaveAttribute('aria-pressed', 'false')
    }
  })

  it('shows ARMED and OFF from confirmed props', () => {
    const { rerender } = render(
      <AutoCaptureToggles triggerArmed={{ ...DISARMED, adsb: true }} onToggle={vi.fn()} />,
    )
    const button = screen.getByTestId('trigger-toggle-adsb')
    expect(button).toHaveTextContent('ADS-B ARMED')
    expect(button).toHaveAttribute('aria-pressed', 'true')
    rerender(<AutoCaptureToggles triggerArmed={DISARMED} onToggle={vi.fn()} />)
    expect(button).toHaveTextContent('ADS-B OFF')
    expect(button).toHaveAttribute('aria-pressed', 'false')
  })

  it.each([true, false])('requests the flipped state when currently armed=%s', (armed) => {
    const onToggle = vi.fn()
    render(<AutoCaptureToggles triggerArmed={{ ...DISARMED, adsb: armed }} onToggle={onToggle} />)
    fireEvent.click(screen.getByTestId('trigger-toggle-adsb'))
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledWith('adsb', !armed)
  })

  it('disables every band and shows --- while the snapshot is unknown', () => {
    const onToggle = vi.fn()
    render(<AutoCaptureToggles triggerArmed={null} onToggle={onToggle} />)
    // Unknown armed flags must visibly disable every control.
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled()
      expect(button).toHaveStyle({ opacity: '0.4', cursor: 'not-allowed' })
      expect(button).toHaveTextContent('---')
      expect(button).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(button)
    }
    expect(onToggle).not.toHaveBeenCalled()
  })

  it('disables a missing band key without guessing its armed flag', () => {
    const onToggle = vi.fn()
    render(<AutoCaptureToggles triggerArmed={{ adsb: false }} onToggle={onToggle} />)
    for (const bandKey of ['fm_broadcast', 'aprs', 'ism']) {
      const button = screen.getByTestId(`trigger-toggle-${bandKey}`)
      expect(button).toBeDisabled()
      expect(button).toHaveTextContent('---')
      expect(button).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(button)
    }
    expect(screen.getByTestId('trigger-toggle-adsb')).toBeEnabled()
    expect(onToggle).not.toHaveBeenCalled()
  })

  it('disables an unsupported band and shows its reason in the title', () => {
    const onToggle = vi.fn()
    const reason = "Below Pluto's tuning range"
    render(
      <AutoCaptureToggles
        triggerArmed={DISARMED}
        onToggle={onToggle}
        unsupportedBands={{ fm_broadcast: reason }}
      />,
    )
    const button = screen.getByTestId('trigger-toggle-fm_broadcast')
    expect(button).toBeDisabled()
    // Unsupported bands are dimmed while supported controls remain at full opacity.
    expect(button).toHaveStyle({ opacity: '0.4', cursor: 'not-allowed' })
    expect(button).toHaveAttribute('title', reason)
    fireEvent.click(button)
    expect(onToggle).not.toHaveBeenCalled()
    expect(screen.getByTestId('trigger-toggle-adsb')).toBeEnabled()
    expect(screen.getByTestId('trigger-toggle-adsb')).toHaveStyle({ opacity: '1', cursor: 'pointer' })
  })
})
