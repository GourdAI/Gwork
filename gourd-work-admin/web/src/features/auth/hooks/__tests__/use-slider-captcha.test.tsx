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
*/
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { useSliderCaptcha } from '../use-slider-captcha'

// jsdom 未实现 Pointer Capture，产品代码在 onPointerDown 会调用它
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {}
}

const statusMock = vi.hoisted(() => ({ provider: 'slider' as string }))

vi.mock('@/hooks/use-status', () => ({
  useStatus: () => ({ status: { captcha_provider: statusMock.provider } }),
}))

vi.mock('../../captcha-api', () => ({
  getSliderCaptcha: vi.fn(async () => ({
    id: 'cap-1',
    master_image: 'data:image/png;base64,AAA',
    tile_image: 'data:image/png;base64,BBB',
    tile_x: 10,
    tile_y: 20,
    tile_width: 40,
    tile_height: 40,
    width: 300,
    height: 220,
  })),
  verifySliderCaptcha: vi.fn(async () => 'ticket-ok'),
}))

function Probe({
  onSettled,
}: {
  onSettled?: (cancelled: boolean) => void
} = {}) {
  const { runWithCaptcha, captchaDialog } = useSliderCaptcha()
  return (
    <div>
      <button
        type='button'
        onClick={() => {
          void runWithCaptcha(async (ticket) => {
            ;(window as unknown as { __ticket: string }).__ticket = ticket
            return ticket
          }).then((ticket) => onSettled?.(!ticket))
        }}
      >
        go
      </button>
      {captchaDialog}
    </div>
  )
}

async function openDialog() {
  const user = userEvent.setup()
  render(<Probe />)
  await user.click(screen.getByRole('button', { name: 'go' }))
  const dialog = await screen.findByRole('dialog')
  await waitFor(() => {
    expect(dialog.querySelector('img[src^="data:image"]')).not.toBeNull()
  })
  return { user, dialog }
}

describe('useSliderCaptcha', () => {
  beforeEach(() => {
    ;(window as unknown as { __ticket?: string }).__ticket = undefined
    vi.clearAllMocks()
  })

  test('dragging the handle completes verification and yields the ticket', async () => {
    const { user, dialog } = await openDialog()
    // 把手 = 滑轨上 role=slider 的元素（jsdom 无布局，位移按指针 x 差计算）
    const handle = screen.getByRole('slider')
    expect(dialog).toContainElement(handle)

    await user.pointer([
      { target: handle, keys: '[MouseLeft>]', coords: { x: 10, y: 10 } },
      { target: handle, coords: { x: 120, y: 10 } },
      { target: handle, keys: '[/MouseLeft]', coords: { x: 120, y: 10 } },
    ])

    await waitFor(() => {
      expect((window as unknown as { __ticket: string }).__ticket).toBe(
        'ticket-ok'
      )
    })
    // pointerup 与 pointercancel 对同一次拖动各触发一次时，只能提交一次校验
    const { verifySliderCaptcha } = await import('../../captcha-api')
    expect(verifySliderCaptcha).toHaveBeenCalledTimes(1)
  })

  test('a tiny drag does not submit and the handle snaps back', async () => {
    const { user } = await openDialog()
    const handle = screen.getByRole('slider')

    await user.pointer([
      { target: handle, keys: '[MouseLeft>]', coords: { x: 10, y: 10 } },
      { target: handle, coords: { x: 13, y: 10 } }, // 仅 3px < MIN_DRAG_PX
      { target: handle, keys: '[/MouseLeft]', coords: { x: 13, y: 10 } },
    ])

    const { verifySliderCaptcha } = await import('../../captcha-api')
    expect(verifySliderCaptcha).not.toHaveBeenCalled()
    expect((window as unknown as { __ticket?: string }).__ticket).toBeUndefined()
    // 回弹到起点
    await waitFor(() => {
      expect(handle.getAttribute('aria-valuenow')).toBe('0')
    })

    // 同一挑战可继续重试：再拖一次足够距离应提交校验
    await user.pointer([
      { target: handle, keys: '[MouseLeft>]', coords: { x: 10, y: 10 } },
      { target: handle, coords: { x: 100, y: 10 } },
      { target: handle, keys: '[/MouseLeft]', coords: { x: 100, y: 10 } },
    ])
    await waitFor(() => {
      expect(verifySliderCaptcha).toHaveBeenCalledTimes(1)
    })
  })

  test('pointercancel snaps back without submitting (challenge stays usable)', async () => {
    const { user } = await openDialog()
    const handle = screen.getByRole('slider')
    const { verifySliderCaptcha } = await import('../../captcha-api')

    handle.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        pointerId: 1,
        clientX: 10,
        clientY: 10,
        button: 0,
      })
    )
    handle.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        pointerId: 1,
        clientX: 120,
        clientY: 10,
      })
    )
    // 切窗/系统手势打断：浏览器发 pointercancel，中间位移不能被当成松手提交
    handle.dispatchEvent(
      new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 })
    )

    expect(verifySliderCaptcha).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(handle.getAttribute('aria-valuenow')).toBe('0')
    })

    // 之后仍可正常拖动并提交（dragging 状态没有被 cancel 卡死）
    await user.pointer([
      { target: handle, keys: '[MouseLeft>]', coords: { x: 10, y: 10 } },
      { target: handle, coords: { x: 100, y: 10 } },
      { target: handle, keys: '[/MouseLeft]', coords: { x: 100, y: 10 } },
    ])
    await waitFor(() => {
      expect(verifySliderCaptcha).toHaveBeenCalledTimes(1)
    })
  })

  test('keyboard: arrow keys move the handle and Enter submits', async () => {
    const { user } = await openDialog()
    const handle = screen.getByRole('slider')
    const { verifySliderCaptcha } = await import('../../captcha-api')

    handle.focus()
    await user.keyboard('{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}{Enter}')

    await waitFor(() => {
      expect(verifySliderCaptcha).toHaveBeenCalledTimes(1)
    })
    // 4 × Shift+10px = 40px → tile_x(10) + 40 = 50
    expect(verifySliderCaptcha).toHaveBeenCalledWith('cap-1', 50, 20)
    await waitFor(() => {
      expect((window as unknown as { __ticket: string }).__ticket).toBe(
        'ticket-ok'
      )
    })
  })

  test('provider switched off while open resolves as cancelled (no rejection)', async () => {
    statusMock.provider = 'slider'
    const user = userEvent.setup()
    const rejectionSpy = vi.fn()
    window.addEventListener('unhandledrejection', rejectionSpy)
    const settled = vi.fn()
    const ui = <Probe onSettled={settled} />
    const view = render(ui)
    await user.click(screen.getByRole('button', { name: 'go' }))
    await screen.findByRole('dialog')

    // 后台把人机校验关掉 → status 轮询读到 close → 弹窗应被关闭并按「取消」resolve
    statusMock.provider = 'close'
    // 同一实例重渲染（不能换 key，否则 hook 重挂载丢掉 pending）
    view.rerender(<Probe onSettled={settled} />)
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    await waitFor(() => {
      expect(settled).toHaveBeenCalledWith(true)
    })

    await new Promise((r) => setTimeout(r, 50))
    expect(rejectionSpy).not.toHaveBeenCalled()
    window.removeEventListener('unhandledrejection', rejectionSpy)
    statusMock.provider = 'slider'
  })
})
