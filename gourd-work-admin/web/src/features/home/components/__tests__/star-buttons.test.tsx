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

import { StarLinks } from '../star-buttons'

describe('StarLinks', () => {
  it('links to the GitHub and Gitee repositories in new tabs', () => {
    render(<StarLinks />)

    const github = screen.getByRole('link', { name: 'Star on GitHub' })
    const gitee = screen.getByRole('link', { name: 'Star on Gitee' })

    expect(github).toHaveAttribute('href', 'https://github.com/GourdAI/Gwork')
    expect(gitee).toHaveAttribute('href', 'https://gitee.com/gourdwork/gwork')
    for (const link of [github, gitee]) {
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    }
  })

  it('renders as plain icon + text links (no button chrome)', () => {
    const { container } = render(<StarLinks />)

    const links = container.querySelectorAll('.gw-star-link')
    expect(links).toHaveLength(2)
    links.forEach((link) => {
      expect(link.querySelector('svg')).not.toBeNull()
      expect(link.textContent?.trim().length).toBeGreaterThan(0)
    })
    expect(container.querySelector('.gw-star-btn')).toBeNull()
  })
})
