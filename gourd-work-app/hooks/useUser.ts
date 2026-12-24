/**
 * 当前登录用户的跨页面共享状态。
 *
 * 「我的」、账号设置、换绑邮箱与会话抽屉底栏共用同一份；模块级单例 ref，
 * 与 useRunEnv 同一模式，无需 provide / inject。
 *
 * 账号数据来自 GWork 官方后台（utils/gwork-auth.ts）：
 * - 登录成功 / 启动恢复后调 refreshUserFromAccount() 拉取 GetSelf 回写；
 * - 余额只认服务端格式化串 quota_display（桌面端同款纪律）：原始 quota 整数
 *   既不是金额也不是可读余额，客户端绝不自行换算；旧后台未下发时显示「—」。
 * - 订阅（套餐）来自 utils/gwork-subscription.ts，与 GetSelf 同批刷新：拉取失败
 *   保持「未开通」以外的未知态（hasActive=false 但 loaded=false 时不落文案），
 *   绝不让订阅接口的抖动影响资料卡与余额。
 * - 账号均为个人身份（产品无企业账号体系）。
 */
import { ref } from 'vue'
import type { Ref } from 'vue'
import { gworkSelf, gworkUpdateDisplayName, gworkSignedIn } from '@/utils/gwork-auth.ts'
import type { GworkSelf } from '@/utils/gwork-auth.ts'
import { gworkSubscriptionInfo } from '@/utils/gwork-subscription.ts'
import type { GworkSubscriptionInfo } from '@/utils/gwork-subscription.ts'

const DEFAULT_AVATAR = '/static/avatar-default.png'

const name: Ref<string> = ref<string>('')
const email: Ref<string> = ref<string>('')
const points: Ref<string> = ref<string>('—')
const avatar: Ref<string> = ref<string>(DEFAULT_AVATAR)
/** 订阅概览：loaded=false 表示还没拿到（既不是「有」也不是「没有」），页面按占位「—」显示 */
const subscription: Ref<GworkSubscriptionInfo> = ref<GworkSubscriptionInfo>({
	hasActive: false,
	hasRecord: false,
	planTitle: '',
	remainDays: 0,
	endTime: 0,
	loaded: false
})

/** GetSelf 回写共享状态；displayName 缺省回落 username（与后台 web 端同规则） */
function applySelf(self: GworkSelf): void {
	name.value = self.displayName.length > 0 ? self.displayName : self.username
	email.value = self.email
	points.value = self.quotaDisplay.length > 0 ? self.quotaDisplay : '—'
}

/** 刷新代次：每发起一轮刷新 / 每次登出都自增。晚到的旧响应一律丢弃 ——
 *  否则「我的页 onShow 发的请求」在登出后才落地，会把上个账号的订阅/资料写回共享状态
 *  （下个账号进来先看到别人的套餐名），两次并发刷新也会后发先至互相覆盖。 */
let refreshEpoch: number = 0

/** 登录成功 / 会话恢复后调用：拉取用户信息回写；失败静默（余额保持「—」，不阻塞页面） */
export function refreshUserFromAccount(): void {
	if (!gworkSignedIn().value) return
	const ticket: number = ++refreshEpoch
	gworkSelf().then((self: GworkSelf): void => {
		if (ticket !== refreshEpoch) return
		applySelf(self)
	}, (): void => { })
	// 订阅与 GetSelf 并行，互不牵连：订阅接口挂了只是订阅栏留占位，资料卡/余额照常
	gworkSubscriptionInfo().then((info: GworkSubscriptionInfo): void => {
		if (ticket !== refreshEpoch) return
		subscription.value = info
	}, (): void => { })
}

/** 退出登录后清空共享状态，避免下个账号看到上一个账号的资料 */
export function resetUser(): void {
	refreshEpoch++
	name.value = ''
	email.value = ''
	points.value = '—'
	avatar.value = DEFAULT_AVATAR
	subscription.value = { hasActive: false, hasRecord: false, planTitle: '', remainDays: 0, endTime: 0, loaded: false }
}

function setAvatar(value: string): void {
	avatar.value = value
}

/** 修改显示名：真实调用后台 UpdateSelf，成功后回写共享状态；失败 reject 由页面提示 */
async function updateDisplayName(value: string): Promise<void> {
	await gworkUpdateDisplayName(value)
	name.value = value
}

export type User = {
	name: Ref<string>
	email: Ref<string>
	points: Ref<string>
	avatar: Ref<string>
	/** 订阅概览（只读）：loaded=false 是未知态；loaded=true 且无活跃订阅时，hasRecord 决定「已过期」还是「未开通」 */
	subscription: Ref<GworkSubscriptionInfo>
	setAvatar: (value: string) => void
	updateDisplayName: (value: string) => Promise<void>
}

export function useUser(): User {
	return {
		name,
		email,
		points,
		avatar,
		subscription,
		setAvatar,
		updateDisplayName
	}
}