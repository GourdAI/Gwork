/**
 * App 前后台标志（零依赖独立模块）。
 *
 * 【为什么单独拆出来】此前 App.uvue 为了写一个 `setAppForeground(true)`，
 * 直接 `import { setAppForeground } from '@/utils/task-notify.ts'`，
 * 而 task-notify.ts 顶层 import 了 gwork-link.ts —— 于是 App 入口的模块求值期
 * 被拖进「WS 中继层（gwork-link）+ 12 份 locale JSON」
 * 整条链，全部发生在冷启动首帧之前。
 *
 * 这里只放一个模块级 boolean：写方（App.uvue onAppShow/onAppHide）与读方
 * （task-notify.ts 的 shouldNotify 判定）都从这里取，App 入口不再依赖任何业务模块。
 *
 * 【2026-12-11 回前台订阅】用户报障「有运行中任务时 App 切后台再切回来，运行中
 * 信息不再加载，只有顶部执行时间在跳」：切后台期间系统会冻结 JS 定时器（心跳 /
 * 活性看门狗 / 运行看门狗一起停），socket 在这期间死掉也不会有任何回调。所以回前台
 * 这一刻必须有人【主动】做三件事：复验链路、重连、对进行中的会话补帧。
 *
 * 但 App 入口绝不能为了这件事静态 import gwork-link（冷启动约束见上）。所以本模块
 * 额外提供一个零依赖的「回前台订阅」：App.uvue 只调 setAppForeground(true)，由业务
 * 层（useConversations.ensureWatchers，它本来就 import 了 gwork-link）在这里登记
 * 回调。订阅方自己保证幂等。
 *
 * 【仍然零 import】本文件不得引入任何 import —— 这是它存在的全部理由。
 */

/** App 是否在前台。Web 端没有 onAppHide 生命周期，恒 true。 */
let foreground: boolean = true

/** 回前台回调表（Set：重复登记同一函数只算一次） */
const foregroundHandlers: Set<() => void> = new Set<() => void>()

/**
 * 登记「回前台」回调。返回退订函数。
 * 【绝不在这里抛】任何回调抛错都不得影响其它回调与 App 生命周期本身。
 */
export function onAppForeground(handler: () => void): () => void {
	foregroundHandlers.add(handler)
	return (): void => {
		foregroundHandlers.delete(handler)
	}
}

export function setAppForeground(next: boolean): void {
	const was: boolean = foreground
	foreground = next
	// 只在「从后台回到前台」这一跃迁上通知：冷启动时 onAppShow 也会调
	// setAppForeground(true)，但那一刻业务层还没准备好，白跑一轮复验没有意义。
	if (next && !was) {
		foregroundHandlers.forEach((handler: () => void): void => {
			try {
				handler()
			} catch (_) {
				// 单个订阅者出错不得连累其它订阅者，更不得打断 App 生命周期回调
			}
		})
	}
}

export function isAppForeground(): boolean {
	return foreground
}
