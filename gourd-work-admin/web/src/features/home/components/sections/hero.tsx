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
import { ArrowRight, Download } from 'lucide-react'
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'

import { HeroAppDemo } from '../hero-app-demo'
import { StarLinks } from '../star-buttons'

interface HeroProps {
  isAuthenticated?: boolean
}

/** Fixed star ids for the twinkling backdrop (positions live in CSS nth-child). */
const STARS = Array.from({ length: 18 }, (_, i) => `star-${i}`)

/** Inline helper: attach the hero entrance stagger index to an element. */
function stagger(i: number): CSSProperties {
  return { '--gw-reveal-i': i } as CSSProperties
}

/**
 * Hero: headline over an ambient starfield. Every entrance effect is a pure CSS
 * keyframe (no JS needed for the first screen to be visible), staggered per
 * element via --gw-reveal-i.
 */
export function Hero(_props: HeroProps) {
  const { t } = useTranslation()

  return (
    <section id='top' className='gw-section gw-hero'>
      <div className='gw-hero-sky' aria-hidden='true'>
        <div className='gw-hero-aurora gw-hero-aurora--a' />
        <div className='gw-hero-aurora gw-hero-aurora--c' />
        <div className='gw-hero-aurora gw-hero-aurora--b' />
        <div className='gw-hero-grid' />
        <div className='gw-hero-stars'>
          {STARS.map((id, i) => (
            <span key={id} style={{ '--gw-star-i': i } as CSSProperties} />
          ))}
        </div>
        <div className='gw-hero-beam' />
      </div>

      <div className='gw-container gw-hero-inner'>
        <div className='gw-hero-mark gw-hero-enter' style={stagger(0)}>
          <span className='gw-hero-mark-glow' aria-hidden='true' />
          <img src='/logo.png' alt='GWork' />
        </div>

        <h1 className='gw-hero-enter' style={stagger(1)}>
          {t('One desktop,')}
          <br />
          <span className='gw-accent'>{t('every AI at hand')}</span>
        </h1>

        <p className='gw-hero-tagline gw-hero-enter' style={stagger(2)}>
          {t('Ask one model to draft a report, another to build the slides.')}
        </p>

        <p className='gw-hero-desc gw-hero-enter' style={stagger(3)}>
          {t(
            'GWork brings models, agents, skills and your local files into one desktop workspace, so the conversation, the code and the documents all stay in the same place.'
          )}
        </p>

        <div className='gw-hero-actions gw-hero-enter' style={stagger(4)}>
          <Button className='gw-btn gw-btn-lg gw-btn-hero' render={<a href='#downloads' />}>
            <Download className='mr-1.5 size-4' aria-hidden='true' />
            {t('Download GWork')}
            <ArrowRight className='ml-1.5 size-4' aria-hidden='true' />
          </Button>
          <Button
            variant='outline'
            className='gw-btn gw-btn-lg'
            render={<a href='#features' />}
          >
            {t('Explore capabilities')}
          </Button>
        </div>

        <StarLinks className='gw-hero-enter' style={stagger(5)} />

        <HeroAppDemo />
      </div>
    </section>
  )
}
