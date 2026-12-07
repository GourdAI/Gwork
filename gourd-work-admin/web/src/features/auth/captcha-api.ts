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

// POST /api/captcha/slider/verify — 校验并换取一次性 captcha_ticket
export async function verifySliderCaptcha(
  id: string,
  x: number,
  y: number
): Promise<string> {
  const res = await api.post(
    '/api/captcha/slider/verify',
    { id, x, y },
    { skipAuthRefresh: true, skipBusinessError: true, skipErrorHandler: true }
  )
  if (res.data?.success && res.data.data?.captcha_ticket) {
    return res.data.data.captcha_ticket
  }
  throw new Error(res.data?.message || 'Captcha verification failed')
}
