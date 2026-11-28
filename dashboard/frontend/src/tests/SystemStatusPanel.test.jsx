import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import SystemStatusPanel from '../components/SystemStatusPanel.jsx'

afterEach(cleanup)

describe('SystemStatusPanel SDR status', () => {
  it.each([
    ['DEMO', 'DEMO', 'var(--neon-cyan)'],
    ['CONNECTED', 'CONNECTED', 'var(--neon-green)'],
    [undefined, 'DISCONNECTED', 'var(--neon-red)'],
  ])('shows %s with the expected label and colour', (status, label, colour) => {
    render(<SystemStatusPanel systemStats={status ? { hackrf_status: status } : {}} />)

    const value = screen.getByText(label)
    expect(value.style.color).toBe(colour)
  })
})
