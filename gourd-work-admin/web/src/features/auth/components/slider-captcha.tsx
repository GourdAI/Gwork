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
  type CaptchaPurpose,
  type SliderCaptchaData,
  type SliderTrail,
  getSliderCaptcha,
  verifySliderCaptcha,
} from '../captcha-api'

interface SliderCaptchaProps {
  /** 票据用途：随坐标与轨迹一起提交，服务端签发时写入、消费时比对。 */
  purpose: CaptchaPurpose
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
// 轨迹采样上限。服务端拒绝超过 400 个点的请求（防内存/CPU 放大），
// 客户端先截断，避免真人长时间微调拖出超长数组反而验证失败。
const MAX_TRAIL_POINTS = 380
// 途中采样最小间隔（毫秒）：按【时间】而不是按事件分桶，点数只与拖动时长成正比。
const MIN_SAMPLE_GAP_MS = 20
// 与服务端 service/slidercaptcha/behavior.go 同值：收尾补点保证每一步 <= 60px；
// 回删时保留至少 MinTrailPoints(5) 个点。
const MAX_TRAIL_STEP_PX = 60
const MIN_TRAIL_POINTS = 5

export function SliderCaptcha({
  purpose,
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
  // 轨迹采样：服务端行为校验要求轨迹与终点坐标自洽（见 captcha-api.ts 的 SliderTrail）。
  // 用 ref 而非 state：采样在 pointermove 里高频发生，触发重渲染没有意义。
  const trailRef = useRef<SliderTrail>({ t: [], x: [] })
  const dragStartAtRef = useRef(0)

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
    trailRef.current = { t: [], x: [] }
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

  // 采样当前位移（换算成原图像素，与提交坐标同一口径）。
  // 时间戳用 performance.now()：单调递增，不会因系统时钟回拨出现乱序，
  // 而服务端要求严格递增。
  //
  // 【codereview 修复·按时间分桶】旧实现每个 pointermove 都采，60~1000Hz 下采满
  // MAX_TRAIL_POINTS(200) 只需一瞬间，之后 offset 继续变而轨迹永远停在最后一个点 ——
  // 服务端行为校验要求「轨迹终点 == 提交坐标」（容差 3px，见 behavior.go 的
  // TrailEndTolerancePX），于是判 `trail ends at Xpx but submitted offset is Ypx`
  // 直接拒绝，用户看到「明明拖对齐了却一直验证失败」，且换图也救不回来（每轮都复现）。
  // 按 20ms 分桶后点数只与拖动时长成正比，轨迹末点始终是最新位移。
  // 【收尾采样必须成功】final=true 时不受分桶与点数上限限制：末点直接对齐提交位移
  // （点数 >= 2 时就地改写末点，否则追加），时间戳取 t 与 lastT+1 的较大者。
  // 【为什么用下标而非 .at()】末点必须【可写】，at() 返回的是副本。
  const sampleTrail = (final = false) => {
    const trail = trailRef.current
    const t = Math.round(performance.now() - dragStartAtRef.current)
    const x = Math.round(offsetRef.current / scale)
    const n = trail.t.length
    if (n === 0) {
      trail.t.push(0)
      trail.x.push(x)
      return
    }
    const lastT = trail.t[n - 1]
    if (!final) {
      if (t - lastT < MIN_SAMPLE_GAP_MS) return
      if (n >= MAX_TRAIL_POINTS) return
      trail.t.push(t)
      trail.x.push(x)
      return
    }
    const at = t > lastT ? t : lastT + 1
    if (n >= 2) {
      trail.t[n - 1] = at
      trail.x[n - 1] = x
    } else {
      trail.t.push(at)
      trail.x.push(x)
    }
  }

  // 收尾合规化：末点已对齐提交位移后，若与倒数第二点的跨度超过服务端
  // MaxTrailStepPX(60)，就在这两点之间【向前插值补点】（时间戳线性插值、严格递增）；
  // 时间戳不够用（1ms 内跨 200px 补不出严格递增的点）或插值后仍超限时，改为
  // 【向前回删】到跨度合规（保留末点，且点数不低于服务端 MinTrailPoints）。
  // 【为什么不能只覆盖末点】覆盖末点会让相邻两点一步跨出 60px 上限，同样被拒
  // （行为级仿真实测：覆盖末点仍报 `step of 100px`）。
  const finalizeTrail = (submittedX: number) => {
    const trail = trailRef.current
    let i = trail.t.length - 1
    while (i > 0) {
      const gap = trail.x[i] - trail.x[i - 1]
      if (gap > MAX_TRAIL_STEP_PX) {
        const steps = Math.ceil(gap / MAX_TRAIL_STEP_PX)
        const insT: number[] = []
        const insX: number[] = []
        let prevT = trail.t[i - 1]
        for (let k = 1; k < steps; k++) {
          const tt = Math.round(
            trail.t[i - 1] + ((trail.t[i] - trail.t[i - 1]) * k) / steps
          )
          if (tt > prevT && tt < trail.t[i]) {
            insT.push(tt)
            insX.push(Math.round(trail.x[i - 1] + (gap * k) / steps))
            prevT = tt
          }
        }
        if (insT.length > 0) {
          trail.t.splice(i, 0, ...insT)
          trail.x.splice(i, 0, ...insX)
          i += insT.length
        }
      }
      i--
    }
    let guard = 0
    while (trail.t.length > MIN_TRAIL_POINTS && guard < 4096) {
      // 用下标而非 .at()：末点/倒数第二点都要参与后续的可写操作，at() 返回副本。
      const n = trail.t.length
      if (Math.abs(trail.x[n - 1] - trail.x[n - 2]) <= MAX_TRAIL_STEP_PX) break
      trail.t.splice(n - 2, 1)
      trail.x.splice(n - 2, 1)
      guard++
    }
    trail.x[trail.x.length - 1] = submittedX
  }

  // 开一段新轨迹并采样起点。
  //
  // 【起点必须是 0】服务端要求轨迹从 0 起步（容差 3px）且终点与提交坐标一致。
  // 每次按下/首次按键都重开：上一段残留的采样会让本次提交直接被行为校验拒绝。
  // 起点采样必须在**位移发生之前**调用 —— 否则首个采样点已经是位移后的值
  // （如 Shift+→ 的 10px），超出起点容差而被判非法。
  const beginTrail = () => {
    trailRef.current = { t: [], x: [] }
    dragStartAtRef.current = performance.now()
    sampleTrail()
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!data || loading || verifying) return
    e.currentTarget.setPointerCapture(e.pointerId)
    finishingRef.current = false
    draggingRef.current = true
    setDragging(true)
    startXRef.current = e.clientX
    startOffsetRef.current = offsetRef.current
    beginTrail()
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return
    setDragOffset(startOffsetRef.current + (e.clientX - startXRef.current))
    sampleTrail()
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
    sampleTrail(true) // 收尾采样：末点必须落在提交位移上（不受分桶/上限限制）
    finalizeTrail(Math.round(offsetRef.current / scale)) // 末段跨度过大时向前插值补点
    /* 【为什么不加提交前本地预检】移动端与桌面端已加（点数 < 5 / 耗时 < 200ms 直接本地
       拦下，避免烧掉服务端的失败惩罚额度）。web 端刻意【不加】：这里是唯一提供键盘
       无障碍路径的一端（方向键每次只产生一个采样点，见 onKeyDown 的已知限制注释），
       本地拦下等于让键盘用户「按了没反应」且拿不到任何反馈，比服务端明确拒绝更糟。
       键盘用户本来就已被服务端拒（点数不足），行为不变；鼠标/触摸用户则受益于上面
       的收尾采样修复。 */
    // 显示像素 → 原图像素：tile_x 是滑块起始横坐标，用户移动了 offset/scale
    const originX = data.tile_x + Math.round(offsetRef.current / scale)
    const originY = data.tile_y
    setVerifying(true)
    try {
      const ticket = await verifySliderCaptcha(
        data.id,
        originX,
        originY,
        purpose,
        trailRef.current
      )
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
    trailRef.current = { t: [], x: [] }
  }

  // 键盘：左右方向键移动（Shift 为 10px），Home 回起点；移动到位后按 Enter 提交。
  //
  // 【键盘路径同样要采样】服务端行为校验不看输入设备，只看轨迹是否自洽。
  // 键盘操作产生的也是真实的「逐步位移 + 真实时间戳」，与拖动同构。
  // 【已知限制】键盘每次按键只产生一个采样点，要凑够服务端要求的最少点数
  // 需要至少 MinTrailPoints-1 次方向键按压；纯键盘用户会觉得繁琐。
  // 这是刻意的取舍：放宽点数下限等于给脚本开口子，而滑块本身以指针拖动为主。
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!data || busy) return
    const step = e.shiftKey ? 10 : 2
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowLeft':
        e.preventDefault()
        finishingRef.current = false
        if (!draggingRef.current) {
          draggingRef.current = true
          setDragging(true)
          beginTrail() // 先采起点（位移发生前），再移动
        }
        setDragOffset(
          offsetRef.current + (e.key === 'ArrowRight' ? step : -step)
        )
        sampleTrail()
        break
      case 'Home':
        e.preventDefault()
        setDragOffset(0)
        sampleTrail()
        break
      case 'Enter':
      case ' ':
        e.preventDefault()
        if (!draggingRef.current) {
          draggingRef.current = true
          setDragging(true)
          beginTrail() // 未移动过直接提交：轨迹只有起点，会被点数下限拒绝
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
