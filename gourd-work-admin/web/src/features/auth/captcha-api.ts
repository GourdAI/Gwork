/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the License,
or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { api } from '@/lib/api'

export interface SliderCaptchaData {
  id: string
  master_image: string
  tile_image: string
  tile_x: number
  tile_y: number
  tile_width: number
  tile_height: number
  width: number
  height: number
}

/** 票据用途：签发时写入、消费时由 CaptchaCheck 精确比对，防止跨接口挪用。 */
export type CaptchaPurpose = 'login' | 'register' | 'email' | 'reset' | 'checkin'

/**
 * 一次拖动的采样序列。
 *
 * t 为相对拖动起点的毫秒偏移（严格递增），x 为累计横向位移（**原图像素**）。
 * 服务端据此判断「这条轨迹是否像真人」：不带轨迹、点数不足、耗时过短、
 * 终点与提交坐标不一致都会被拒绝（见 service/slidercaptcha/behavior.go）。
 */
export interface SliderTrail {
  t: number[]
  x: number[]
}

// GET /api/captcha/slider — 生成一次拼图滑块挑战（答案坐标不下发）
export async function getSliderCaptcha(): Promise<SliderCaptchaData> {
  const res = await api.get('/api/captcha/slider', {
    skipAuthRefresh: true,
    skipBusinessError: true,
    skipErrorHandler: true,
  })
  if (res.data?.success && res.data.data) return res.data.data
  throw new Error(res.data?.message || 'Failed to load captcha')
}

// POST /api/captcha/slider/verify — 校验坐标 + 拖动行为，换取一次性 captcha_ticket
export async function verifySliderCaptcha(
  id: string,
  x: number,
  y: number,
  purpose: CaptchaPurpose,
  trail: SliderTrail
): Promise<string> {
  const res = await api.post(
    '/api/captcha/slider/verify',
    {
      id,
      x,
      y,
      purpose,
      trail_t: trail.t,
      trail_x: trail.x,
    },
    { skipAuthRefresh: true, skipBusinessError: true, skipErrorHandler: true }
  )
  if (res.data?.success && res.data.data?.captcha_ticket) {
    return res.data.data.captcha_ticket
  }
  throw new Error(res.data?.message || 'Captcha verification failed')
}
