/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Hero } from '../sections/hero'

/**
 * Guard against the first-screen blank-page regression.
 *
 * `.gw-reveal` starts at `opacity: 0` and only becomes visible once the
 * IntersectionObserver hook (JS) flips `data-visible`. The hero is above the
 * fold, so it must NOT use `.gw-reveal` — otherwise a JS error before the
 * effect runs leaves the headline, download button and Star links invisible.
 * The hero uses the pure-CSS `.gw-hero-enter` keyframe animation instead.
 */
describe('Hero', () => {
  it('never relies on the observer-driven reveal for above-the-fold content', () => {
    const { container } = render(<Hero />)

    expect(container.querySelectorAll('.gw-reveal')).toHaveLength(0)
    expect(container.querySelectorAll('.gw-hero-enter').length).toBeGreaterThan(0)
  })

  it('renders plain icon + text Star links to both repositories', () => {
    const { container } = render(<Hero />)

    expect(screen.getByRole('link', { name: 'Star on GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/GourdAI/Gwork'
    )
    expect(screen.getByRole('link', { name: 'Star on Gitee' })).toHaveAttribute(
      'href',
      'https://gitee.com/gourdwork/gwork'
    )
    // No button chrome, no star-count / proof strip.
    expect(container.querySelector('.gw-star-btn')).toBeNull()
    expect(container.querySelector('.gw-hero-metric')).toBeNull()
    expect(container.querySelector('.gw-star-link svg')).not.toBeNull()
  })

  it('gives each top-level hero child an explicit, strictly increasing stagger index', () => {
    const { container } = render(<Hero />)
    const items = [
      ...container.querySelectorAll<HTMLElement>('.gw-hero-inner > .gw-hero-enter'),
    ]
    const indices = items.map((el) => Number(el.style.getPropertyValue('--gw-reveal-i')))

    expect(indices.length).toBeGreaterThanOrEqual(6)
    for (let i = 1; i < indices.length; i++) {
      expect(indices[i]).toBeGreaterThan(indices[i - 1])
    }
  })

  it('animates the accent headline with gradient text (no underline fallback)', () => {
    const { container } = render(<Hero />)

    const accent = container.querySelector<HTMLElement>('.gw-hero h1 .gw-accent')
    expect(accent).not.toBeNull()
    expect(accent?.className).not.toContain('gw-reveal')
  })
})
