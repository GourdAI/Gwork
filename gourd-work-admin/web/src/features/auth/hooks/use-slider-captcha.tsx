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
import i18next from 'i18next'
import { useCallback, useEffect, useState } from 'react'

import { useStatus } from '@/hooks/use-status'

import { SliderCaptcha } from '../components/slider-captcha'
import { Dialog } from '@/components/dialog'
import type { CaptchaPurpose } from '../captcha-api'

type CaptchaProvider = 'close' | 'turnstile' | 'slider' | undefined

/**
 * 人机校验（滑块模式）。
 *
 * 后台 /api/status.captcha_provider === 'slider' 时：
 *   - isSliderCaptcha = true
 *   - `await runWithCaptcha(purpose, fn)` 弹出滑块，验证通过后把一次性
 *     captcha_ticket 交给 fn；fn 的返回值原样返回。取消时返回 undefined。
 *   - 渲染 `captchaDialog` 承载弹窗。
 * 其他模式：isSliderCaptcha=false，runWithCaptcha 直接透传 fn（ticket 为空串）。
 *
 * 【purpose 必填】票据在签发时写入用途、由服务端 CaptchaCheck 在消费时精确比对。
 * 没有默认值的理由：漏传就等于退回「通用票」，而通用票正是本次修复要堵的漏洞。
 */
export function useSliderCaptcha() {
  const { status } = useStatus()
  const provider = (status?.captcha_provider ??
    status?.data?.captcha_provider) as CaptchaProvider
  const isSliderCaptcha = provider === 'slider'

  const [open, setOpen] = useState(false)
  const [purpose, setPurpose] = useState<CaptchaPurpose>('login')
  const [pending, setPending] = useState<{
    resolve: (ticket: string) => void
    reject: () => void
  } | null>(null)

  useEffect(() => {
    // 模式切换（后台关闭滑块）时清理未完成的弹窗。按「用户取消」处理（resolve 空串）
    // 而不是 reject：调用方 await runWithCaptcha(...) 处没有 catch，reject 会变成
    // 无人处理的 Promise rejection 一路抛到 form.handleSubmit。
    if (!isSliderCaptcha && open) {
      setOpen(false)
      setPending((current) => {
        current?.resolve('')
        return null
      })
    }
  }, [isSliderCaptcha, open])

  const runWithCaptcha = useCallback(
    async <T,>(
      captchaPurpose: CaptchaPurpose,
      fn: (ticket: string) => Promise<T>
    ): Promise<T | undefined> => {
      if (!isSliderCaptcha) return fn('')
      // 用途必须与发起弹窗的同一轮绑定：把 purpose 存进 state 供 SliderCaptcha
      // 提交时读取，而不是放进闭包，避免「上一轮的用途」被本轮复用。
      setPurpose(captchaPurpose)
      const ticket = await new Promise<string>((resolve, reject) => {
        setPending({ resolve, reject })
        setOpen(true)
      })
      if (!ticket) return undefined
      return fn(ticket)
    },
    [isSliderCaptcha]
  )

  const closeWithCancel = () => {
    setOpen(false)
    pending?.resolve('')
    setPending(null)
  }

  const captchaDialog = isSliderCaptcha ? (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          closeWithCancel()
          return
        }
        setOpen(next)
      }}
      title={i18next.t('Security verification')}
      // 封装 Dialog 默认 sm:max-w-2xl（672px），内容仅 ~320px 会两侧大片留白。
      // 用内联宽度锁定，不受 Tailwind class 生成顺序影响。
      contentClassName='gap-0 p-5 sm:max-w-none'
      contentStyle={{ maxWidth: 352 }}
      headerClassName='pb-3'
      bodyClassName='px-0 py-0'
    >
      <SliderCaptcha
        className='w-full'
        purpose={purpose}
        onVerified={(ticket) => {
          setOpen(false)
          pending?.resolve(ticket)
          setPending(null)
        }}
        onError={() => {
          // 验证失败由组件内刷新挑战并显示提示；此处不重复弹 toast
        }}
      />
    </Dialog>
  ) : null

  return { isSliderCaptcha, runWithCaptcha, captchaDialog }
}
