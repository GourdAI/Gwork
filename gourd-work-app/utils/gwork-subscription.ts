/**
 * 订阅（套餐）状态读取：GET /api/subscription/self + GET /api/subscription/plans。
 *
 * 与桌面端 / web 端同一契约（controller/subscription.go）：
 * - /api/subscription/self 回 { billing_preference, subscriptions(服务端已筛的活跃), all_subscriptions(含过期) }，
 *   每条是 { subscription: UserSubscription }，UserSubscription 只有 plan_id，没有套餐名；
 * - 套餐名要拿 /api/subscription/plans 的 { plan: { id, title } } 自己映射。
 *
 * 【展示纪律】
 * - 活跃集合以服务端下发的 `subscriptions` 为准（后端 GetAllActiveUserSubscriptions：
 *   服务端时钟筛 status='active' AND end_time > now，按 end_time desc 排序），
 *   Web 端 subscription-plans-card.tsx 用的也是它。绝不拿本机时钟去重筛 all_subscriptions：
 *   手机时钟快几小时就会把生效中的订阅判成过期 → 我的页显示「未开通」，与后台事实矛盾。
 *   仅当旧后台未下发 `subscriptions` 字段时，才退回本地按同一判据筛 all_subscriptions。
 * - 多条活跃时取 end_time 最大的一条（与后端 end_time desc 同序）。
 * - 套餐名取不到（plans 请求失败/套餐已下架/合规未确认时 plans 返空）只是少一段文字，
 *   绝不影响「剩余天数」显示。
 * - all_subscriptions 里有记录但没有活跃订阅 = 「已过期」（hasRecord），页面不能显示成「未开通」。
 * - 本模块只读不写，不参与计费偏好设置（那是 web 端的功能）。
 */
import { ensureFresh } from '@/utils/gwork-auth.ts'
import { gworkRequest, sessionHeader } from '@/utils/gwork-request.ts'
import { fieldString } from '@/utils/tools.ts'
import type { ApiBody } from '@/utils/request.ts'

export type GworkSubscriptionInfo = {
	/** 是否有生效中的订阅（判据以服务端为准，不用本机时钟） */
	hasActive: boolean
	/** 是否有过订阅记录（含已过期/已取消）：loaded=true 且 hasActive=false 时用来区分「已过期」与「未开通」 */
	hasRecord: boolean
	/** 活跃订阅对应的套餐名；取不到为空串 */
	planTitle: string
	/** 活跃订阅剩余天数（向上取整，最小 1；无活跃订阅为 0）；按本机时钟算，设备时钟偏快时会偏小 */
	remainDays: number
	/** 活跃订阅到期时间（秒级时间戳）；无活跃订阅为 0 */
	endTime: number
	/** 是否已拿到服务端结果：false = 未知（还没拉到或拉取失败），页面不落「未开通」 */
	loaded: boolean
}

function numOf(row: ApiBody, key: string): number {
	const v = row[key]
	return typeof v === 'number' ? v as number : 0
}

function asObject(v: any): ApiBody | null {
	return v != null && typeof v === 'object' && !Array.isArray(v) ? v as ApiBody : null
}

function authHeader(accessToken: string): Record<string, string> {
	return sessionHeader({ 'Authorization': 'Bearer ' + accessToken })
}

/** 读当前用户的订阅概览；网络/鉴权失败直接 reject，由调用方决定是否静默 */
export async function gworkSubscriptionInfo(): Promise<GworkSubscriptionInfo> {
	const s = await ensureFresh()
	const res = await gworkRequest.get<ApiBody>('/api/subscription/self', null, {
		anon: true,
		toast: false,
		header: authHeader(s.accessToken)
	})
	const data: ApiBody = asObject((res.data as ApiBody).data) ?? {}
	const rawAll: any = data.all_subscriptions
	const allRows: ApiBody[] = Array.isArray(rawAll) ? rawAll as ApiBody[] : []
	// 有历史记录（哪怕已过期/已取消）→ 页面显示「已过期」而不是「未开通」
	const hasRecord: boolean = allRows.length > 0

	// 活跃集合优先用服务端筛好的 subscriptions；旧后台没这个字段时才本地重筛
	const rawActive: any = data.subscriptions
	const serverActive: boolean = Array.isArray(rawActive)
	const rows: ApiBody[] = serverActive ? rawActive as ApiBody[] : allRows

	const now: number = Math.floor(Date.now() / 1000)
	let planId: number = 0
	let endTime: number = 0
	for (let i = 0; i < rows.length; i++) {
		const wrapper: ApiBody | null = asObject(rows[i])
		if (wrapper == null) continue
		const sub: ApiBody | null = asObject(wrapper.subscription)
		if (sub == null) continue
		const end: number = numOf(sub, 'end_time')
		if (!serverActive) {
			// 兜底路径（旧后台）：判据与后端 GetAllActiveUserSubscriptions 一致
			if (fieldString(sub, 'status') !== 'active') continue
			if (end <= now) continue
		}
		if (end > endTime) {
			endTime = end
			planId = numOf(sub, 'plan_id')
		}
	}
	if (endTime <= 0) {
		return { hasActive: false, hasRecord: hasRecord, planTitle: '', remainDays: 0, endTime: 0, loaded: true }
	}

	let planTitle: string = ''
	if (planId > 0) {
		try {
			const pres = await gworkRequest.get<ApiBody>('/api/subscription/plans', null, {
				anon: true,
				toast: false,
				header: authHeader(s.accessToken)
			})
			const pdata: any = (pres.data as ApiBody).data
			const plans: ApiBody[] = Array.isArray(pdata) ? pdata as ApiBody[] : []
			for (let i = 0; i < plans.length; i++) {
				const plan: ApiBody | null = asObject(asObject(plans[i])?.plan)
				if (plan == null) continue
				if (numOf(plan, 'id') === planId) {
					planTitle = fieldString(plan, 'title')
					break
				}
			}
		} catch (_) {
			// 套餐名拿不到只少一段文字，剩余天数照常显示
		}
	}

	// 最小 1：服务端说生效中，就不可能显示「剩余 0 天」（本机时钟偏快时会算出 0）
	const remainDays: number = Math.max(1, Math.ceil((endTime - now) / 86400))
	return { hasActive: true, hasRecord: hasRecord, planTitle: planTitle, remainDays: remainDays, endTime: endTime, loaded: true }
}
