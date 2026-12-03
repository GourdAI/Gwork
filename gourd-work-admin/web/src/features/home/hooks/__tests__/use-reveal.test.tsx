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
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'

import { useReveal } from '../use-reveal'

/**
 * Contract for the scroll-entrance reveal driver.
 *
 * CSS hides `.gw-reveal` until `data-visible='true'` is set. The hook must
 * therefore guarantee that EVERY matching element eventually becomes visible,
 * and must never leave content permanently hidden — including when the
 * container mounts late (after a loading state) or IntersectionObserver is
 * unavailable.
 */

type IntersectCallback = (entries: Array<{ isIntersecting: boolean; target: Element }>) => void

let intersectCallback: IntersectCallback | null = null
let observed: Element[] = []
let unobserved: Element[] = []

function installIntersectionObserver() {
  class IntersectionObserverMock {
    constructor(cb: IntersectCallback) {
      intersectCallback = cb
    }
    observe(el: Element) {
      observed.push(el)
    }
    unobserve(el: Element) {
      unobserved.push(el)
    }
    disconnect() {
      intersectCallback = null
    }
  }
  Object.defineProperty(window, 'IntersectionObserver', {
    configurable: true,
    writable: true,
    value: IntersectionObserverMock,
  })
}

/** Puts an element inside the mocked viewport so `revealIfReached` accepts it. */
function bringOnScreen(el: Element) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    top: 100, bottom: 200, left: 0, right: 0, width: 0, height: 100, x: 0, y: 100, toJSON: () => ({}),
  } as DOMRect)
}

function fireIntersecting(targets: Element[]) {
  intersectCallback?.(targets.map((target) => ({ isIntersecting: true, target })))
}

/** Mounts the hook on a container that renders `children` as JSX. */
function Direct(props: { children?: ReactNode }) {
  const ref = useReveal<HTMLDivElement>()
  return <div ref={ref}>{props.children}</div>
}

/** Simulates the Home page: loading state first, real content later. */
function LazyMount(props: { children?: ReactNode }) {
  const [loaded, setLoaded] = useState(false)
  const ref = useReveal<HTMLDivElement>()
  if (!loaded) {
    return (
      <button type='button' onClick={() => setLoaded(true)}>
        Loading
      </button>
    )
  }
  return <div ref={ref}>{props.children}</div>
}

beforeEach(() => {
  intersectCallback = null
  observed = []
  unobserved = []
  installIntersectionObserver()
  // jsdom has no layout: every element looks far below the fold by default.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    top: 5000, bottom: 5100, left: 0, right: 0, width: 0, height: 100, x: 0, y: 5000, toJSON: () => ({}),
  } as DOMRect)
  window.innerHeight = 900
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('useReveal', () => {
  it('assigns --gw-reveal-i per sibling group so stagger is local to each parent', () => {
    const { container } = render(
      <Direct>
        <div>
          {[0, 1, 2].map((i) => (
            <div key={i} className='gw-reveal' />
          ))}
        </div>
        <div>
          {[0, 1].map((i) => (
            <div key={i} className='gw-reveal' />
          ))}
        </div>
      </Direct>
    )

    const indices = [...container.querySelectorAll<HTMLElement>('.gw-reveal')].map((el) =>
      el.style.getPropertyValue('--gw-reveal-i')
    )
    // Group A: 0,1,2 — Group B restarts at 0 instead of continuing 3,4.
    expect(indices).toEqual(['0', '1', '2', '0', '1'])
  })

  it('observes below-the-fold elements and marks them visible only once they intersect', () => {
    const { container } = render(
      <Direct>
        <div className='gw-reveal' />
        <div className='gw-reveal' />
      </Direct>
    )
    const [first, second] = container.querySelectorAll<HTMLElement>('.gw-reveal')

    expect(first).not.toHaveAttribute('data-visible')
    expect(second).not.toHaveAttribute('data-visible')
    expect(observed).toHaveLength(2)

    bringOnScreen(first)
    act(() => fireIntersecting([first]))

    expect(first).toHaveAttribute('data-visible', 'true')
    expect(second).not.toHaveAttribute('data-visible')
    expect(unobserved).toEqual([first])
  })

  it('ignores non-intersecting entries instead of revealing them', () => {
    const { container } = render(
      <Direct>
        <div className='gw-reveal' />
      </Direct>
    )
    const only = container.querySelector<HTMLElement>('.gw-reveal')
    expect(only).not.toBeNull()

    act(() => intersectCallback?.([{ isIntersecting: false, target: only as HTMLElement }]))

    expect(only).not.toHaveAttribute('data-visible')
    expect(unobserved).toHaveLength(0)
  })

  it('reveals elements already inside the viewport immediately (no observer wait)', () => {
    // Route layout boxes by class: `.on-screen` is visible, everything else is below the fold.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const onScreen = this.classList.contains('on-screen')
      const top = onScreen ? 100 : 5000
      return { top, bottom: top + 100, left: 0, right: 0, width: 0, height: 100, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })
    const { container } = render(
      <Direct>
        <div className='gw-reveal on-screen' />
        <div className='gw-reveal below' />
      </Direct>
    )
    const onScreen = container.querySelector<HTMLElement>('.on-screen')
    const below = container.querySelector<HTMLElement>('.below')
    expect(onScreen).not.toBeNull()
    expect(below).not.toBeNull()

    expect(onScreen).toHaveAttribute('data-visible', 'true')
    expect(below).not.toHaveAttribute('data-visible')
    expect(observed).toEqual([below])
  })

  it('attaches when the container mounts late (after a loading state) — regression for blank sections', () => {
    const { container, getByText } = render(
      <LazyMount>
        <div className='gw-reveal' />
      </LazyMount>
    )
    expect(observed).toHaveLength(0)

    act(() => getByText('Loading').click())

    const el = container.querySelector<HTMLElement>('.gw-reveal')
    expect(el).not.toBeNull()
    expect(observed).toEqual([el])
    bringOnScreen(el as HTMLElement)
    act(() => fireIntersecting([el as HTMLElement]))
    expect(el).toHaveAttribute('data-visible', 'true')
  })

  it('reveals every element immediately when IntersectionObserver is unavailable', () => {
    delete (window as unknown as Record<string, unknown>).IntersectionObserver
    const { container } = render(
      <Direct>
        <div className='gw-reveal' />
        <div className='gw-reveal' />
      </Direct>
    )

    container.querySelectorAll<HTMLElement>('.gw-reveal').forEach((el) => {
      expect(el).toHaveAttribute('data-visible', 'true')
    })
  })

  it('does nothing when the container has no reveal elements', () => {
    render(<Direct>plain text</Direct>)

    expect(observed).toHaveLength(0)
  })

  it('disconnects the observer on unmount', () => {
    const { unmount } = render(
      <Direct>
        <div className='gw-reveal' />
      </Direct>
    )
    expect(intersectCallback).not.toBeNull()

    unmount()

    expect(intersectCallback).toBeNull()
  })
})
