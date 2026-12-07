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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'

// 【回归锁】滑块模式下签到必须带 captcha_ticket。
//
// 背景：POST /api/user/checkin 挂了 CaptchaCheck 中间件。滑块模式（captcha_provider
// = slider）下没有一次性 captcha_ticket 必然被 CAPTCHA_REQUIRED 拒绝。此前
// performCheckin 只带 turnstile 参数、组件也只认 Turnstile，于是滑块模式下签到
// 100% 失败；更糟的是前端靠匹配 message 里的 "Turnstile" 字样决定是否重试，
// 新文案是 "Captcha ticket is empty"，连重试都不会触发 —— 用户只看到一个死错误。
const performCheckin = vi.fn()

vi.mock('../api', () => ({
  getCheckinStatus: vi.fn(async () => ({
    success: true,
    data: {
      stats: {
        checked_in_today: false,
        total_checkins: 0,
        total_quota: 0,
        records: [],
      },
    },
  })),
  performCheckin: (...args: unknown[]) => performCheckin(...args),
}))

// jsdom 未实现 Pointer Capture，滑块组件在 onPointerDown 会调用它
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {}
}

const mockStatus = vi.fn()
vi.mock('@/hooks/use-status', () => ({
  useStatus: () => ({ status: mockStatus() }),
}))

vi.mock('@/features/auth/captcha-api', () => ({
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

import { CheckinCalendarCard } from '../components/checkin-calendar-card'

// 组件内部用 useQuery 拉签到状态，必须包一层 QueryClientProvider
function renderCard(): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    (
      <QueryClientProvider client={client}>
        <CheckinCalendarCard
          checkinEnabled
          turnstileEnabled={false}
          turnstileSiteKey=''
        />
      </QueryClientProvider>
    ) as ReactElement
  )
}

describe('CheckinCalendarCard under slider captcha', () => {
  beforeEach(() => {
    performCheckin.mockReset()
    performCheckin.mockResolvedValue({
      success: true,
      data: { quota_awarded: 500 },
    })
    mockStatus.mockReturnValue({ captcha_provider: 'slider' })
  })

  test('slider mode opens the slider and submits the one-shot ticket', async () => {
    const user = userEvent.setup()
    renderCard()

    const button = await screen.findByRole('button', { name: /check in now/i })
    await user.click(button)

    // 滑块弹窗必须出现（而不是直接吃一个 CAPTCHA_REQUIRED 死错误）
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => {
      expect(dialog.querySelector('img[src^="data:image"]')).not.toBeNull()
    })

    // 拖动把手（role=slider）完成验证 → 提交时必须带上换来的 ticket
    const handle = await screen.findByRole('slider')
    expect(dialog).toContainElement(handle)
    await user.pointer([
      { target: handle, keys: '[MouseLeft>]', coords: { x: 10, y: 10 } },
      { target: handle, coords: { x: 120, y: 10 } },
      { target: handle, keys: '[/MouseLeft]', coords: { x: 120, y: 10 } },
    ])

    await waitFor(() => {
      expect(performCheckin).toHaveBeenCalled()
    })
    // 关键断言：滑块模式下必须带上 captcha_ticket，否则后台必回 CAPTCHA_REQUIRED
    const [, ticket] = performCheckin.mock.calls[0]
    expect(ticket).toBe('ticket-ok')
  })

  test('cancelling the slider sends no request at all', async () => {
    const user = userEvent.setup()
    renderCard()

    const button = await screen.findByRole('button', { name: /check in now/i })
    await user.click(button)
    await screen.findByRole('dialog')

    await user.keyboard('{Escape}')

    // 取消必须静默结束：不能发请求（ticket 是一次性的，也不该浪费）
    await waitFor(() => {
      expect(performCheckin).not.toHaveBeenCalled()
    })
  })
})
