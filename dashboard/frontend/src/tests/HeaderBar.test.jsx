import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'

import HeaderBar from '../components/HeaderBar.jsx'

describe('HeaderBar', () => {
  it('links to all four pages', () => {
    render(<HeaderBar current="dashboard" />)
    expect(screen.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/')
    expect(screen.getByRole('link', { name: 'Radar' })).toHaveAttribute('href', '/radar')
    expect(screen.getByRole('link', { name: 'Vector space' })).toHaveAttribute('href', '/vectordb')
    expect(screen.getByRole('link', { name: 'Replay' })).toHaveAttribute('href', '/replay')
  })

  it.each([
    ['dashboard', 'Dashboard'],
    ['radar', 'Radar'],
    ['vectordb', 'Vector space'],
    ['replay', 'Replay'],
  ])('marks only %s as the current page', (current, label) => {
    render(<HeaderBar current={current} />)
    const currentLink = screen.getByRole('link', { name: label })
    expect(currentLink).toHaveAttribute('aria-current', 'page')
    screen.getAllByRole('link').filter((link) => link !== currentLink).forEach((link) => {
      expect(link).not.toHaveAttribute('aria-current')
    })
  })
})
