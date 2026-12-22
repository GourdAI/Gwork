import { zodResolver } from '@hookform/resolvers/zod'
import { useMemo } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod'

import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/password-input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { handleServerError } from '@/lib/handle-server-error'

import { SettingsForm } from '../components/settings-form-layout'
import { SettingsPageFormActions } from '../components/settings-page-context'
import { SettingsSection } from '../components/settings-section'
import { useResetForm } from '../hooks/use-reset-form'
import { useUpdateOption } from '../hooks/use-update-option'

type P2PSettings = {
  GworkP2PEnabled: boolean
  GworkSTUNURLs: string
  GworkTURNURLs: string
  GworkTURNSharedSecret: string
  GworkTURNTTLSeconds: string
}

type Props = { defaultValues: P2PSettings }

const schema = z.object({
  GworkP2PEnabled: z.boolean(),
  GworkSTUNURLs: z.string().max(32768),
  GworkTURNURLs: z.string().max(32768),
  GworkTURNSharedSecret: z.string().max(4096),
  GworkTURNTTLSeconds: z.string().regex(/^\d+$/).refine((value) => Number(value) >= 60 && Number(value) <= 86400, '请输入 60–86400 秒'),
})

export function P2PSettingsSection({ defaultValues }: Props) {
  const updateOption = useUpdateOption()
  const initialValues = useMemo(() => ({ ...defaultValues, GworkTURNSharedSecret: '' }), [defaultValues])
  const form = useForm<P2PSettings>({ resolver: zodResolver(schema), defaultValues: initialValues })
  const isSaving = form.formState.isSubmitting || updateOption.isPending
  useResetForm(form, isSaving ? undefined : initialValues)

  const onSubmit = async (values: P2PSettings) => {
    const updates: Array<{ key: string; value: string | boolean }> = []
    if (values.GworkP2PEnabled !== defaultValues.GworkP2PEnabled) updates.push({ key: 'GworkP2PEnabled', value: values.GworkP2PEnabled })
    if (values.GworkSTUNURLs.trim() !== defaultValues.GworkSTUNURLs.trim()) updates.push({ key: 'GworkSTUNURLs', value: values.GworkSTUNURLs.trim() })
    if (values.GworkTURNURLs.trim() !== defaultValues.GworkTURNURLs.trim()) updates.push({ key: 'GworkTURNURLs', value: values.GworkTURNURLs.trim() })
    if (values.GworkTURNTTLSeconds.trim() !== defaultValues.GworkTURNTTLSeconds.trim()) updates.push({ key: 'GworkTURNTTLSeconds', value: values.GworkTURNTTLSeconds.trim() })
    if (values.GworkTURNSharedSecret.trim()) updates.push({ key: 'GworkTURNSharedSecret', value: values.GworkTURNSharedSecret.trim() })
    try {
      for (const update of updates) await updateOption.mutateAsync(update)
      form.reset({ ...values, GworkTURNSharedSecret: '' })
    } catch (error) {
      handleServerError(error)
    }
  }

  return (
    <SettingsSection title='移动端 P2P / ICE'>
      <Form {...form}>
        <SettingsForm onSubmit={form.handleSubmit(onSubmit)} autoComplete='off'>
          <SettingsPageFormActions onSave={form.handleSubmit(onSubmit)} isSaving={isSaving} />
          <FormField control={form.control} name='GworkP2PEnabled' render={({ field }) => (
            <FormItem className='flex flex-row items-center justify-between rounded-lg border p-4' data-settings-form-span='full'>
              <div><FormLabel>启用移动端 P2P</FormLabel><FormDescription>优先尝试 WebRTC DataChannel，失败后自动使用现有 WSS 中继。</FormDescription></div>
              <FormControl><Switch checked={field.value} onCheckedChange={field.onChange} disabled={isSaving} /></FormControl>
            </FormItem>
          )} />
          <FormField control={form.control} name='GworkSTUNURLs' render={({ field }) => (
            <FormItem data-settings-form-span='full'><FormLabel>STUN 地址</FormLabel><FormControl><Textarea {...field} disabled={isSaving} placeholder='每行或逗号分隔，例如 stun:stun.example.com:3478' /></FormControl><FormDescription>仅填写 stun:/stuns: 地址；留空可关闭 STUN。</FormDescription><FormMessage /></FormItem>
          )} />
          <FormField control={form.control} name='GworkTURNURLs' render={({ field }) => (
            <FormItem data-settings-form-span='full'><FormLabel>TURN 地址</FormLabel><FormControl><Textarea {...field} disabled={isSaving} placeholder='每行或逗号分隔，例如 turn:turn.example.com:3478?transport=udp' /></FormControl><FormDescription>TURN 流量仍由 coturn 或现有 TURN 服务承载；后台只负责生成短期凭据。</FormDescription><FormMessage /></FormItem>
          )} />
          <FormField control={form.control} name='GworkTURNSharedSecret' render={({ field }) => (
            <FormItem><FormLabel>TURN 共享密钥</FormLabel><FormControl><PasswordInput {...field} autoComplete='new-password' disabled={isSaving} placeholder='留空保持不变' /></FormControl><FormDescription>不会回显给前端客户端，仅用于签发短期凭据。</FormDescription><FormMessage /></FormItem>
          )} />
          <FormField control={form.control} name='GworkTURNTTLSeconds' render={({ field }) => (
            <FormItem><FormLabel>TURN 凭据有效期（秒）</FormLabel><FormControl><Input {...field} type='number' min={60} max={86400} disabled={isSaving} /></FormControl><FormDescription>允许范围 60–86400 秒。</FormDescription><FormMessage /></FormItem>
          )} />
        </SettingsForm>
      </Form>
    </SettingsSection>
  )
}
