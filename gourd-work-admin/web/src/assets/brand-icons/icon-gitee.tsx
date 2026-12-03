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
import type { SVGProps } from 'react'

import { cn } from '@/lib/utils'

/**
 * Gitee brand mark — the official solid "G" glyph (Simple Icons path, CC0).
 * Filled rather than stroked: Gitee's identity is a solid red G, and a stroke
 * outline would not read as Gitee next to the GitHub mark.
 */
export function IconGitee({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      role='img'
      viewBox='0 0 24 24'
      xmlns='http://www.w3.org/2000/svg'
      width='24'
      height='24'
      className={cn('[&>path]:fill-current', className)}
      fill='currentColor'
      aria-hidden='true'
      {...props}
    >
      <title>Gitee</title>
      <path d='M11.984 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12a12 12 0 0 0 12-12A12 12 0 0 0 12 0zm6.09 5.333c.328 0 .593.26.593.593v1.852a.594.594 0 0 1-.593.593H9.777c-.982 0-1.778.796-1.778 1.778v5.63c0 .327.266.592.593.592h5.63c.982 0 1.778-.796 1.778-1.778v-.296a.593.593 0 0 0-.592-.593h-4.148a.592.592 0 0 1-.592-.592v-1.852a.593.593 0 0 1 .592-.593h6.815c.327 0 .593.265.593.592v3.334c0 2.946-2.388 5.333-5.334 5.333h-7.407a.593.593 0 0 1-.593-.593V9.778c0-2.946 2.388-5.333 5.333-5.333z' />
    </svg>
  )
}
