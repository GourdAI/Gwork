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
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

import { IconGitee, IconGithub } from '@/assets/brand-icons'
import { GWORK_GITEE_URL, GWORK_GITHUB_URL } from '@/lib/repo-links'
import { cn } from '@/lib/utils'

interface StarLinksProps {
  className?: string
  style?: CSSProperties
}

/**
 * Open-source call to action: two plain "icon + text" links to GitHub and Gitee.
 * Static links by design — no live star count is fetched, so nothing depends on
 * a third-party API being reachable from the visitor's network.
 */
export function StarLinks(props: StarLinksProps) {
  const { t } = useTranslation()

  return (
    <div className={cn('gw-star-links', props.className)} style={props.style}>
      <a
        href={GWORK_GITHUB_URL}
        target='_blank'
        rel='noopener noreferrer'
        className='gw-star-link'
      >
        <IconGithub className='gw-star-link-icon' aria-hidden='true' />
        <span>{t('Star on GitHub')}</span>
      </a>
      <a
        href={GWORK_GITEE_URL}
        target='_blank'
        rel='noopener noreferrer'
        className='gw-star-link'
      >
        <IconGitee className='gw-star-link-icon' aria-hidden='true' />
        <span>{t('Star on Gitee')}</span>
      </a>
    </div>
  )
}
