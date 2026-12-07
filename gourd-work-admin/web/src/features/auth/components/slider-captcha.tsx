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
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import {
  type SliderCaptchaData,
  getSliderCaptcha,
  verifySliderCaptcha,
} from '../captcha-api'

interface SliderCaptchaProps {
  /** 校验成功：拿到一次性 captcha_ticket */
  onVerified: (ticket: string) => void
  onError?: (message: string) => void
  className?: string
}

// 松手时位移不足此值（显示像素）不提交校验，直接回弹到起点。
// 否则用户点一下图或轻微拖动就松手会白白消耗一次挑战并显示「验证失败」。
const MIN_DRAG_PX = 8
// 拼图区显示宽度（与后端原图 300px 一致，缩放比为 1，指针位移即原图位移）。
// 不用 ResizeObserver 测 clientWidth：弹窗打开动画期间测量值为 0 或中间值，
// 会导致 scale=0 → maxOffset=0 → 把手被钳死在起点、完全拖不动。
const TRACK_WIDTH = 300

export function SliderCaptcha({
  onVerified,
  onError,
  className,
}: SliderCaptchaProps) {
  const { t } = useTranslation()
  const [data, setData] = useState<SliderCaptchaData | null>(null)
  const [loading, setLoading] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [failed, setFailed] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [offset, setOffset] = useState(0) // 显示像素
  const startXRef = useRef(0)
  const startOffsetRef = useRef(0)
  // pointerup 与 pointercancel 可能对同一次拖动各触发一次 finish；用 ref 保证只提交一次校验，
  // 否则第二次会消费已失效的挑战 id → 后端返回 CAPTCHA_EXPIRED → 前端误判为失败并丢弃已拿到的 ticket。
  const finishingRef = useRef(false)
  // 当前位移的同步镜像（state 异步提交，pointerup 时读到的是旧值）
  const offsetRef = useRef(0)
  // 拖动状态的同步镜像（同上，pointermove 里读 state 可能拿到旧值导致首帧不动）
  const draggingRef = useRef(false)

  const scale = data ? TRACK_WIDTH / data.width : 1
  const maxOffset = data
    ? (data.width - data.tile_width - data.tile_x) * scale
    : 0

  const load = useCallback(async () => {
    setLoading(true)
    setFailed(false)
    setOffset(0)
    offsetRef.current = 0
    draggingRef.current = false
    setDragging(false)
    try {
      const next = await getSliderCaptcha()
      setData(next)
    } catch (error) {
      setData(null)
      onError?.(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [onError])

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const setDragOffset = (next: number) => {
    const clamped = Math.min(Math.max(0, next), maxOffset)
    offsetRef.current = clamped
    setOffset(clamped)
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!data || loading || verifying) return
    e.currentTarget.setPointerCapture(e.pointerId)
    finishingRef.current = false
    draggingRef.current = true
    setDragging(true)
    startXRef.current = e.clientX
    startOffsetRef.current = offsetRef.current
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return
    setDragOffset(startOffsetRef.current + (e.clientX - startXRef.current))
  }

  const finish = async () => {
    if (!draggingRef.current || !data) return
    if (finishingRef.current) return
    finishingRef.current = true
    draggingRef.current = false
    setDragging(false)
    const moved = offsetRef.current
    // 位移不足：不提交校验，回弹到起点，同一挑战可继续重试
    if (moved < MIN_DRAG_PX) {
      setDragOffset(0)
      return
    }
    // 显示像素 → 原图像素：tile_x 是滑块起始横坐标，用户移动了 offset/scale
    const originX = data.tile_x + Math.round(offsetRef.current / scale)
    const originY = data.tile_y
    setVerifying(true)
    try {
      const ticket = await verifySliderCaptcha(data.id, originX, originY)
      onVerified(ticket)
    } catch (error) {
      setFailed(true)
      onError?.(error instanceof Error ? error.message : String(error))
      await load()
    } finally {
      setVerifying(false)
    }
  }

  // pointercancel / lostpointercapture：切窗、系统手势、弹窗抢占时浏览器会发 cancel，
  // 此时位移是中间值，提交会白白消费挑战并显示「验证失败」。只回弹到起点，不提交。
  const cancelDrag = () => {
    if (!draggingRef.current) return
    finishingRef.current = true
    draggingRef.current = false
    setDragging(false)
    setDragOffset(0)
  }

  // 键盘：左右方向键移动（Shift 为 10px），Home 回起点，仅 pointer 路径才在松手时提交；
  // 键盘移动到位后需按 Enter 提交（与松手等价）。
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!data || busy) return
    const step = e.shiftKey ? 10 : 2
    switch (e.key) {
      case 'ArrowRight':
        e.preventDefault()
        finishingRef.current = false
        setDragOffset(offsetRef.current + step)
        break
      case 'ArrowLeft':
        e.preventDefault()
        finishingRef.current = false
        setDragOffset(offsetRef.current - step)
        break
      case 'Home':
        e.preventDefault()
        setDragOffset(0)
        break
      case 'Enter':
      case ' ':
        e.preventDefault()
        if (!draggingRef.current) {
          draggingRef.current = true
          setDragging(true)
        }
        void finish()
        break
    }
  }

  const dragHandlers = {
    onPointerDown,
    onPointerMove,
    onPointerUp: () => void finish(),
    onPointerCancel: cancelDrag,
    onLostPointerCapture: cancelDrag,
  }

  const busy = loading || verifying

  return (
    <div className={cn('mx-auto flex w-full flex-col', className)}>
      {/* 背景图 + 拼图块，右上角悬浮刷新按钮 */}
      <div
        className={cn(
          'relative select-none overflow-hidden rounded-lg border',
          dragging ? 'cursor-grabbing' : 'cursor-grab'
        )}
        style={{ width: TRACK_WIDTH, height: data ? data.height * scale : 220 }}
        {...dragHandlers}
      >
        {data ? (
          <>
            <img
              src={data.master_image}
              alt=''
              draggable={false}
              className='pointer-events-none block h-full w-full'
            />
            <img
              src={data.tile_image}
              alt=''
              draggable={false}
              className='pointer-events-none absolute'
              style={{
                left: data.tile_x * scale,
                top: data.tile_y * scale,
                width: data.tile_width * scale,
                height: data.tile_height * scale,
                transform: `translateX(${offset}px)`,
                filter: 'drop-shadow(0 2px 4px rgba(0,0,0,0.35))',
              }}
            />
            {failed && !busy && (
              <div className='bg-destructive/85 absolute inset-x-0 top-0 flex items-center justify-center py-1.5'>
                <span className='text-sm font-medium text-white'>
                  {t('Verification failed, please try again')}
                </span>
              </div>
            )}
            {busy && (
              <div className='bg-background/60 absolute inset-0 flex items-center justify-center'>
                <span className='text-sm'>{t('Loading...')}</span>
              </div>
            )}
          </>
        ) : (
          <div className='text-muted-foreground absolute inset-0 flex items-center justify-center text-sm'>
            {t('Loading...')}
          </div>
        )}

        <Button
          type='button'
          variant='ghost'
          size='icon-sm'
          aria-label={t('Refresh')}
          title={t('Refresh')}
          className='absolute top-2 right-2 size-7 rounded-full bg-black/35 text-white hover:bg-black/50 hover:text-white'
          onClick={() => void load()}
          disabled={busy}
        >
          <RefreshIcon />
        </Button>
      </div>

      {/* 滑轨：把手可拖动，拼图块跟随 */}
      <div className='bg-muted/50 relative mt-2 h-11 w-full overflow-hidden rounded-lg border'>
        <div
          role='slider'
          aria-label={t('Slide right to complete verification')}
          aria-valuemin={0}
          aria-valuemax={Math.round(maxOffset)}
          aria-valuenow={Math.round(offset)}
          tabIndex={0}
          className={cn(
            'bg-background absolute top-0 left-0 z-10 flex h-full w-11 touch-none items-center justify-center border-r',
            dragging ? 'cursor-grabbing' : 'cursor-grab',
            !dragging && 'transition-transform duration-300'
          )}
          style={{ transform: `translateX(${offset}px)` }}
          {...dragHandlers}
          onKeyDown={onKeyDown}
        >
          <ChevronRightIcon />
        </div>
        <span
          className={cn(
            'text-muted-foreground pointer-events-none absolute left-1/2 -translate-x-1/2 text-sm transition-opacity duration-200',
            dragging || offset > 0 ? 'opacity-0' : 'opacity-100'
          )}
        >
          {t('Slide right to complete verification')}
        </span>
      </div>
    </div>
  )
}

function RefreshIcon() {
  return (
    <svg
      xmlns='http://www.w3.org/2000/svg'
      width='15'
      height='15'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
    >
      <path d='M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' />
      <path d='M21 3v5h-5' />
      <path d='M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' />
      <path d='M8 16H3v5' />
    </svg>
  )
}

function ChevronRightIcon() {
  return (
    <svg
      xmlns='http://www.w3.org/2000/svg'
      width='18'
      height='18'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
    >
      <path d='m9 18 6-6-6-6' />
    </svg>
  )
}
