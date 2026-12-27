/**
 * 移动端订阅下单。
 *
 * 与 admin 钱包页同一组用户接口，不另开支付通道：
 * - GET  /api/subscription/plans、/api/subscription/self、/api/user/topup/info、/api/status
 * - POST /api/subscription/balance/pay（余额，当场入账）
 * - POST /api/subscription/{stripe|creem|waffo-pancake|epay}/pay（只换收银台地址）
 *
 * 在线支付的入账由后台 webhook 完成。本模块只负责把收银台地址交出去，
 * 不把「打开了支付页」当成「已经订阅成功」。
 */
import { ensureFresh } from '@/utils/gwork-auth.ts'
import { gworkDataOf, gworkRequest, sessionHeader } from '@/utils/gwork-request.ts'
import type { ApiBody } from '@/utils/request.ts'
import { fieldString } from '@/utils/tools.ts'

export type GworkPlan = {
	id: number
	title: string
	subtitle: string
	priceAmount: number
	currency: string
	durationUnit: string
	durationValue: number
	customSeconds: number
	totalAmount: number
	quotaResetPeriod: string
	maxPurchasePerUser: number
	allowBalancePay: boolean
	stripePriceId: string
	creemProductId: string
	waffoPancakeProductId: string
	enabled: boolean
}

export type GworkPayMethod = {
	name: string
	type: string
}

export type GworkTopupInfo = {
	enableOnlineTopup: boolean
	enableStripeTopup: boolean
	enableCreemTopup: boolean
	enableWaffoPancakeTopup: boolean
	payMethods: GworkPayMethod[]
}

export type GworkCheckout =
	| { kind: 'url'; url: string }
	| { kind: 'form'; action: string; fields: Record<string, string> }

export type GworkSubscriptionCatalog = {
	plans: GworkPlan[]
	/** 当前用户对该套餐的历史购买次数（含已过期），用于限购判断 */
	purchaseCount: Record<string, number>
	/** 生效中订阅里到期最晚的套餐 id；0 表示没有生效中的订阅 */
	activePlanId: number
	/** 有历史订阅但当前没有生效中的订阅 */
	expired: boolean
	quota: number
	quotaPerUnit: number
	info: GworkTopupInfo
}

const EMPTY_INFO: GworkTopupInfo = {
	enableOnlineTopup: false,
	enableStripeTopup: false,
	enableCreemTopup: false,
	enableWaffoPancakeTopup: false,
	payMethods: []
}

function numOf(row: ApiBody, key: string): number {
	const v = row[key]
	return typeof v === 'number' ? v as number : 0
}

function asObject(v: any): ApiBody | null {
	return v != null && typeof v === 'object' && !Array.isArray(v) ? v as ApiBody : null
}

async function authHeader(): Promise<Record<string, string>> {
	const s = await ensureFresh()
	return sessionHeader({ 'Authorization': 'Bearer ' + s.accessToken })
}

function planOf(row: any): GworkPlan | null {
	const record = asObject(row)
	if (record == null) return null
	const nested = asObject(record['plan'])
	const source = nested != null ? nested : record
	const id = numOf(source, 'id')
	if (id <= 0) return null
	return {
		id: id,
		title: fieldString(source, 'title'),
		subtitle: fieldString(source, 'subtitle'),
		priceAmount: numOf(source, 'price_amount'),
		currency: fieldString(source, 'currency'),
		durationUnit: fieldString(source, 'duration_unit'),
		durationValue: numOf(source, 'duration_value'),
		customSeconds: numOf(source, 'custom_seconds'),
		totalAmount: numOf(source, 'total_amount'),
		quotaResetPeriod: fieldString(source, 'quota_reset_period'),
		maxPurchasePerUser: numOf(source, 'max_purchase_per_user'),
		allowBalancePay: source['allow_balance_pay'] !== false,
		stripePriceId: fieldString(source, 'stripe_price_id'),
		creemProductId: fieldString(source, 'creem_product_id'),
		waffoPancakeProductId: fieldString(source, 'waffo_pancake_product_id'),
		enabled: source['enabled'] !== false
	}
}

function countPurchases(selfData: ApiBody): Record<string, number> {
	const out: Record<string, number> = {}
	const rows = selfData['all_subscriptions']
	if (!Array.isArray(rows)) return out
	for (let i = 0; i < rows.length; i++) {
		const row = asObject(rows[i])
		if (row == null) continue
		const sub = asObject(row['subscription'])
		if (sub == null) continue
		const planId = numOf(sub, 'plan_id')
		if (planId <= 0) continue
		const key = planId.toString()
		const prev = out[key]
		out[key] = (prev == null ? 0 : prev) + 1
	}
	return out
}

function activePlanIdOf(selfData: ApiBody): number {
	const rows = selfData['subscriptions']
	if (!Array.isArray(rows)) return 0
	let bestEnd = 0
	let planId = 0
	for (let i = 0; i < rows.length; i++) {
		const row = asObject(rows[i])
		if (row == null) continue
		const sub = asObject(row['subscription'])
		if (sub == null) continue
		const end = numOf(sub, 'end_time')
		if (end > bestEnd) {
			bestEnd = end
			planId = numOf(sub, 'plan_id')
		}
	}
	return planId
}

function payMethodsOf(info: ApiBody): GworkPayMethod[] {
	const out: GworkPayMethod[] = []
	const rows = info['pay_methods']
	if (!Array.isArray(rows)) return out
	for (let i = 0; i < rows.length; i++) {
		const row = asObject(rows[i])
		if (row == null) continue
		const type = fieldString(row, 'type')
		if (type.length == 0) continue
		if (type == 'stripe' || type == 'creem' || type == 'waffo' || type == 'waffo_pancake') continue
		out.push({ name: fieldString(row, 'name'), type: type })
	}
	return out
}

/** 余额支付扣费额，与 admin renderQuota 同口径：ceil(price * quota_per_unit)。 */
export function subscriptionQuotaCost(priceAmount: number, quotaPerUnit: number): number {
	if (!(quotaPerUnit > 0) || !(priceAmount > 0)) return 0
	return Math.ceil(priceAmount * quotaPerUnit)
}

export async function loadSubscriptionCatalog(): Promise<GworkSubscriptionCatalog> {
	const header = await authHeader()
	const opts = { anon: true, toast: false, header: header }
	const plansRes = await gworkRequest.get<ApiBody>('/api/subscription/plans', null, opts)
	const selfRes = await gworkRequest.get<ApiBody>('/api/subscription/self', null, opts)
	const infoRes = await gworkRequest.get<ApiBody>('/api/user/topup/info', null, opts)
	const userRes = await gworkRequest.get<ApiBody>('/api/user/self', null, opts)
	const statusRes = await gworkRequest.get<ApiBody>('/api/status', null, { anon: true, toast: false })

	const plans: GworkPlan[] = []
	const plansData = (plansRes.data as ApiBody).data
	if (Array.isArray(plansData)) {
		for (let i = 0; i < plansData.length; i++) {
			const plan = planOf(plansData[i])
			if (plan != null && plan.enabled) plans.push(plan)
		}
	}
	const selfData = gworkDataOf(selfRes.data as ApiBody)
	const info = gworkDataOf(infoRes.data as ApiBody)
	const user = gworkDataOf(userRes.data as ApiBody)
	const status = gworkDataOf(statusRes.data as ApiBody)
	const activePlanId = activePlanIdOf(selfData)
	const history = selfData['all_subscriptions']
	return {
		plans: plans,
		purchaseCount: countPurchases(selfData),
		activePlanId: activePlanId,
		expired: activePlanId <= 0 && Array.isArray(history) && history.length > 0,
		quota: numOf(user, 'quota'),
		quotaPerUnit: numOf(status, 'quota_per_unit'),
		info: {
			enableOnlineTopup: info['enable_online_topup'] === true,
			enableStripeTopup: info['enable_stripe_topup'] === true,
			enableCreemTopup: info['enable_creem_topup'] === true,
			enableWaffoPancakeTopup: info['enable_waffo_pancake_topup'] === true,
			payMethods: payMethodsOf(info)
		}
	}
}

/** 余额支付。成功即入账；失败抛出服务端 message。 */
export async function paySubscriptionWithBalance(planId: number): Promise<void> {
	const header = await authHeader()
	await gworkRequest.postJson<ApiBody>(
		'/api/subscription/balance/pay',
		JSON.stringify({ plan_id: planId }),
		{ anon: true, toast: false, header: header }
	)
}

function formFieldsOf(data: ApiBody): Record<string, string> {
	const out: Record<string, string> = {}
	const keys = Object.keys(data)
	for (let i = 0; i < keys.length; i++) {
		const value = data[keys[i]]
		if (typeof value == 'string' || typeof value == 'number' || typeof value == 'boolean') {
			out[keys[i]] = String(value)
		}
	}
	return out
}

/**
 * 创建在线支付单。
 * Stripe / Creem / Waffo 返回可直接打开的收银台地址；
 * epay 的地址在信封顶层 url，data 是必须 POST 过去的签名字段，两者缺一不可。
 */
export async function createSubscriptionCheckout(planId: number, provider: string, paymentMethod: string): Promise<GworkCheckout | null> {
	const header = await authHeader()
	const path = provider == 'epay'
		? '/api/subscription/epay/pay'
		: '/api/subscription/' + provider + '/pay'
	const payload: ApiBody = { plan_id: planId }
	if (provider == 'epay') payload['payment_method'] = paymentMethod
	const res = await gworkRequest.postJson<ApiBody>(
		path,
		JSON.stringify(payload),
		{ anon: true, toast: false, header: header }
	)
	const body = res.data as ApiBody
	const data = gworkDataOf(body)
	const action = fieldString(body, 'url')
	const fields = formFieldsOf(data)
	if (action.length > 0 && Object.keys(fields).length > 0) {
		return { kind: 'form', action: action, fields: fields }
	}
	const payLink = fieldString(data, 'pay_link')
	if (payLink.length > 0) return { kind: 'url', url: payLink }
	const checkout = fieldString(data, 'checkout_url')
	if (checkout.length > 0) return { kind: 'url', url: checkout }
	return null
}

/** 只包含网关地址和签名字段的收银台页。不放本地凭据，也不放业务接口地址。 */
export function checkoutPageHtml(checkout: GworkCheckout): string {
	if (checkout.kind == 'url') {
		const url = escapeHtml(checkout.url)
		return '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=' + url + '">'
	}
	let inputs = ''
	const keys = Object.keys(checkout.fields)
	for (let i = 0; i < keys.length; i++) {
		inputs += '<input type="hidden" name="' + escapeHtml(keys[i]) + '" value="' + escapeHtml(checkout.fields[keys[i]]) + '">'
	}
	return '<!doctype html><meta charset="utf-8"><form id="pay" method="post" action="' + escapeHtml(checkout.action) + '">' + inputs + '</form><script>document.getElementById("pay").submit()</script>'
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
}

export { EMPTY_INFO }
