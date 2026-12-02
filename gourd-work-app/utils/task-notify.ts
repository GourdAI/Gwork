/**
 * 任务收尾提醒（移动端）：消费内核 `session_task_finished` 帧，在 App 退到后台或用户不在
 * 该会话页面时弹系统通知栏。
 *
 * 为什么不能靠 done 帧触发：done 只发给**订阅了该会话**的客户端；手机退到后台 / 看别的会话时
 * 没订阅它，这正是「任务完成后状态栏没有通知」的真因。收尾帧经 device_link 的「*」通道
 * 按 type 透传（gwork-link.ts onTaskFinished），与 sessionId 订阅无关。
 *
 * 通知能力走 uni_modules/gwork-notify（零三方 SDK 直连系统 API）。【不用 uni.createPushMessage】
 * 它属于 uni-push 模块，云打包必须勾 uni-push 2.0 才能用，会把个推 SDK 带进包里。
 *
 * 权限口径（用户拍板「系统通知栏 + 运行时授权」）：
 *  - Android 13+ / iOS / 鸿蒙 首次在用户可理解的时机申请（本模块在第一条收尾帧到达时申请，
 *    而不是启动就弹——用户还没发过任务就被要通知权限是突兀的）；
 *  - 拒绝后不再重复申请（三端系统都不再弹框），只静默跳过通知。
 *
 * 不弹的情形：用户正看着这个会话且 App 在前台（正文就在眼前）。
 * 【不做】点击通知跳转会话：三端点击回调差异大，本轮只做提醒；点通知拉起 App 后由用户自行进入。
 */
import { i18n } from '@/locale/i18n.ts'
import { onTaskFinished, offTaskFinished, TaskFinishedFrame } from '@/utils/gwork-link.ts'
// #ifdef APP
import { isNotifyEnabled, requestNotifyPermission, showNotify, NotifyPermission, NotifyShowOptions, NotifyError } from '@/uni_modules/gwork-notify'
// #endif

/** App 前台态：App.uvue 的 onAppShow / onAppHide 写入。Web 端无此生命周期，恒 true。 */
let appForeground: boolean = true
/** 去重：同一 (sessionId, runId, status) 只算一次（两通道各送达一次的防御），保留最近 32 条 */
const seenKeys: Set<string> = new Set<string>()
const seenOrder: string[] = []
let handlerInstalled: ((frame: TaskFinishedFrame) => void) | null = null

export function setAppForeground(foreground: boolean): void {
	appForeground = foreground
}

function t(key: string): string {
	const v = i18n.global.t(key)
	return typeof v === 'string' ? v : key
}

/** 通知标题：「状态文案 · 会话标题」 */
export function headlineFor(status: string, title: string): string {
	let key = 'task_notify.completed'
	if (status == 'question') key = 'task_notify.question'
	else if (status == 'hitl') key = 'task_notify.hitl'
	else if (status == 'max_turns') key = 'task_notify.max_turns'
	else if (status == 'error') key = 'task_notify.error'
	const name = title.length > 0 ? title : t('task_notify.untitled')
	return t(key) + ' · ' + name
}

/** 通知正文：completed 带 preview；挂起态用固定引导语；error 带 preview（错误文本） */
export function bodyFor(status: string, preview: string): string {
	if (status == 'completed') return preview.length > 0 ? preview : t('task_notify.body_completed')
	if (status == 'error' && preview.length > 0) return preview
	if (status == 'question') return t('task_notify.body_question')
	if (status == 'hitl') return t('task_notify.body_hitl')
	if (status == 'max_turns') return t('task_notify.body_max_turns')
	if (status == 'error') return t('task_notify.body_error')
	return t('task_notify.body_completed')
}

/** 纯函数：这一帧该不该弹通知（去重 + 前台/当前会话判定）。导出供 verify 脚本单测。 */
export function shouldNotify(frame: TaskFinishedFrame, foreground: boolean, activeId: string): boolean {
	const key = frame.sessionId + '\u0001' + frame.runId + '\u0001' + frame.status
	if (seenKeys.has(key)) return false
	seenKeys.add(key)
	seenOrder.push(key)
	if (seenOrder.length > 32) {
		const old = seenOrder.shift()
		if (old != null) seenKeys.delete(old)
	}
	const viewingThis = frame.sessionId.length > 0 && frame.sessionId === activeId
	return !(viewingThis && foreground)
}

// #ifdef APP
/** 用户拒绝过一次后不再申请（三端系统本来也不会再弹框，这里避免每条收尾帧都白调一次原生） */
let permissionDenied: boolean = false

async function deliver(frame: TaskFinishedFrame): Promise<void> {
	if (permissionDenied) return
	const status: NotifyPermission = isNotifyEnabled()
	if (status == 'denied' || status == 'unsupported') {
		// unsupported（无 Context / 平台不支持）同样不再重试：每条收尾都白调一次原生无意义
		permissionDenied = true
		return
	}
	if (status != 'granted') {
		const after: NotifyPermission = await requestNotifyPermission()
		if (after != 'granted') {
			// denied / notDetermined / unsupported 一律不再重试（三端系统都不会再弹框）
			permissionDenied = true
			return
		}
	}
	const opts = {
		title: headlineFor(frame.status, frame.title),
		content: bodyFor(frame.status, frame.preview),
		// 三端 showNotify 都有 fail 回调，之前没传 → 权限被撤/平台错误全部静默。
		// permission 码（授权在系统设置里被撤、publish 被拒）→ 置位不再重试；其余只记日志。
		fail: (err: NotifyError) => {
			console.warn('[task-notify] showNotify failed: ' + err.code + ' ' + err.detail)
			if (err.code == 'permission') permissionDenied = true
		}
	} as NotifyShowOptions
	showNotify(opts)
}
// #endif

/** 订阅入口（useConversations.ensureWatchers 调一次）。readActiveId 读模块级 activeConvId。 */
export function installTaskNotify(readActiveId: () => string): void {
	if (handlerInstalled != null) return
	const handler = (frame: TaskFinishedFrame): void => {
		const activeId = readActiveId()
		if (!shouldNotify(frame, appForeground, activeId)) return
		// #ifdef APP
		deliver(frame)
		// #endif
		// #ifndef APP
		console.log('[task-notify] ' + headlineFor(frame.status, frame.title) + ' | ' + bodyFor(frame.status, frame.preview))
		// #endif
	}
	handlerInstalled = handler
	onTaskFinished(handler)
}

export function uninstallTaskNotify(): void {
	if (handlerInstalled == null) return
	offTaskFinished(handlerInstalled)
	handlerInstalled = null
}
