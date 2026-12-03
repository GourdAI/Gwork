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
import { useCallback, useEffect, useRef } from 'react'

/**
 * Drives the `.gw-reveal` scroll-entrance motion.
 *
 * Returns a callback ref. The observer is (re)built every time the container
 * mounts or re-renders with new `.gw-reveal` children, so content is never left
 * hidden when the page is rendered asynchronously (e.g. after a loading state).
 *
 * Every `.gw-reveal` descendant gets a `--gw-reveal-i` custom property that
 * counts siblings *within the same parent* (0, 1, 2 …) so the stagger stays
 * local to each section.
 *
 * An IntersectionObserver flips `data-visible='true'` the first time an element
 * enters the viewport. Any element already inside (or above) the viewport on
 * mount is revealed immediately, so a fast scroll or a restored scroll position
 * can never leave a section permanently at opacity 0. The hero is NOT dependent
 * on this hook: its entrance is a pure CSS animation.
 */
export function useReveal<T extends HTMLElement>() {
  const observerRef = useRef<IntersectionObserver | null>(null)
  const observersCleanupRef = useRef<(() => void) | null>(null)

  const teardown = useCallback(() => {
    observerRef.current?.disconnect()
    observerRef.current = null
    observersCleanupRef.current?.()
    observersCleanupRef.current = null
  }, [])

  useEffect(() => teardown, [teardown])

  return useCallback(
    (root: T | null) => {
      teardown()
      if (!root) return

      const elements = [...root.querySelectorAll<HTMLElement>('.gw-reveal')]
      if (elements.length === 0) return

      const siblingIndex = new Map<Element, number>()
      for (const el of elements) {
        const parent = el.parentElement ?? root
        const next = siblingIndex.get(parent) ?? 0
        siblingIndex.set(parent, next + 1)
        el.style.setProperty('--gw-reveal-i', String(next))
      }

      const revealAll = () => {
        for (const el of elements) el.setAttribute('data-visible', 'true')
      }

      if (!('IntersectionObserver' in window)) {
        revealAll()
        return
      }

      let observer: IntersectionObserver | null = null
      const viewportBottom = () => window.innerHeight * 0.94
      const revealIfReached = (el: HTMLElement) => {
        // Reached = on screen OR already scrolled past. Checking the live rect
        // (instead of entry.isIntersecting) means a fast scroll that jumps over
        // a section still reveals it instead of leaving it at opacity 0 forever.
        if (el.getBoundingClientRect().top < viewportBottom()) {
          el.setAttribute('data-visible', 'true')
          observer?.unobserve(el)
          return true
        }
        return false
      }

      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            revealIfReached(entry.target as HTMLElement)
          }
        },
        // Fire as soon as any edge touches the viewport, both directions.
        { threshold: 0, rootMargin: '0px 0px -6% 0px' }
      )
      observerRef.current = observer

      for (const el of elements) {
        if (!revealIfReached(el)) observer.observe(el)
      }

      // Safety net: a programmatic jump (anchor link, restored scroll) can skip
      // the observer's transition window. Sweep the leftovers on scroll.
      let pending = elements.filter((el) => !el.hasAttribute('data-visible'))
      if (pending.length > 0) {
        const onScroll = () => {
          pending = pending.filter((el) => !revealIfReached(el))
          if (pending.length === 0) {
            window.removeEventListener('scroll', onScroll)
          }
        }
        window.addEventListener('scroll', onScroll, { passive: true })
        observersCleanupRef.current = () =>
          window.removeEventListener('scroll', onScroll)
      }
    },
    [teardown]
  )
}
