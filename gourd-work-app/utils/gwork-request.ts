/**
 * GWork 官方账号请求实例（gourd-work-admin / new-api）。
 *
 * 契约与桌面端 src-tauri/src/auth.rs 逐条对齐：
 * - 响应信封 {success, message, data}，只有「HTTP 2xx + 显式 success:true」算成功
 *   （fail-closed：缺 success 字段的异常 JSON 一律按失败处理，绝不 fail-open）。
 * - 业务错误也常是 HTTP 200 + success:false；message 可能只是 HTTP StatusText，
 *   精确原因在 code 里。已知鉴权 code 会翻成本地化文案（AUTH_ERROR_I18N_KEYS），
 *   未知 code 仍按 `message [code]` 原样带出（如 AUTH_SESSION_REVOKED），
 *   调用方依据 body.code 判定，不依赖 message 文本。
 * - 站点固定为唯一官方站 gourdwork.com，会话 Cookie / 刷新令牌不跨站重放。
 *
 * 本实例不用工厂的 token 注入（access token 由 gwork-auth.ts 管理并在临期时
 * 先 refresh），故不配 tokenKey。
 */
import { createApiClient, ApiError, type ApiBody, type ApiClient, type ApiRequestBody, type ApiRequestOptions, type ApiResponse, type ResponseVerdict } from '@/utils/request.ts'
import { i18n } from '@/locale/i18n.ts'
import { GWORK_BASES, GWORK_REQUEST_TIMEOUT, originOf } from '@/config/gwork-config.ts'

const clients: ApiClient[] = GWORK_BASES.map((base: string): ApiClient => {
	return createApiClient({
		baseUrl: base,
		timeout: GWORK_REQUEST_TIMEOUT,
		errorSubject: 'gwork',
		interceptResponse: interceptGworkResponse
	})
})

/** 当前锁定的站点下标；-1 = 尚未做健康检查（单站下恒为 0） */
let hostIndex: number = -1
let probing: Promise<number> | null = null

function gworkBase(): string {
	return GWORK_BASES[hostIndex >= 0 ? hostIndex : 0]
}

/** refresh/logout 的 Origin 必须是站点真实源（H5 代理前缀不是合法 Origin） */
export function gworkOrigin(): string {
	return originOf(gworkBase())
}

/** 当前锁定站点下标（-1=未检查，单站下检查后恒为 0）。中转 WS 的 H5 代理前缀
 * 必须与 REST 用同一站点，否则凭据跨站重放；调用前先 await ensureGworkHost() */
export function gworkHostIndex(): number {
	return hostIndex
}

function strOf(body: ApiBody | null, key: string): string {
	if (body == null) return ''
	const v = body[key]
	return typeof v === 'string' ? v : ''
}

/**
 * 鉴权命名空间错误码 → 本地化文案键。
 *
 * 【2026-11 用户报障】登录失败时移动端上屏的是服务端原样拼出来的
 * `Conflict [AUTH_SESSION_LIMIT]`：`Conflict` 来自 HTTP StatusText，方括号里是
 * 机器码，两句都不面向用户。桌面端有同一张表（app-account.js AUTH_ERROR_KEYS），
 * admin 的 web 控制台有 serverErrorMessageKeys，移动端此前缺这一层。
 *
 * 只认这张表里的**精确** code，不做宽松子串匹配：正文里恰好出现的大写词不该
 * 被当成错误码而给出误导文案。映射不到时保持 `message [code]` 原样透出，绝不
 * 吞掉后台的真因。
 */
const AUTH_ERROR_I18N_KEYS: Record<string, string> = {
	'AUTH_SESSION_LIMIT': 'gwork.errSessionLimit',
	'AUTH_SESSION_ISSUANCE_LIMIT': 'gwork.errIssuanceLimit',
	'AUTH_SESSION_MISMATCH': 'gwork.errSessionMismatch',
	'AUTH_REFRESH_RACE': 'gwork.errRefreshRace',
	'AUTH_TOKEN_EXPIRED': 'gwork.errTokenExpired',
	'AUTH_SESSION_REVOKED': 'gwork.errSessionRevoked',
	'AUTH_UNAUTHORIZED': 'gwork.errUnauthorized',
	'AUTH_INTERNAL_ERROR': 'gwork.errInternal',
	// 邮箱换绑/安全验证（后台 writeSecurityOperationError 固定 code，HTTP 200/400/403/409 + success:false）
	'SECURITY_VERIFICATION_FAILED': 'gwork.errVerifyFailed',
	'SECURITY_VERIFICATION_LOCKED': 'gwork.errVerifyLocked',
	'SECURITY_METHOD_UNAVAILABLE': 'gwork.errVerifyUnavailable',
	'SECURITY_PROOF_INVALID': 'gwork.errProofInvalid',
	'SECURITY_PROOF_SCOPE_MISMATCH': 'gwork.errProofInvalid',
	'SECURITY_PROOF_METHOD_MISMATCH': 'gwork.errProofInvalid',
	'SECURITY_CONTEXT_INVALID': 'gwork.errProofInvalid',
	'SECURITY_VERIFICATION_FLOW_REQUIRED': 'gwork.errVerifyUnavailable',
	'AUTH_FLOW_INVALID': 'gwork.errFlowInvalid',
	'EMAIL_ADDRESS_REJECTED': 'gwork.errEmailRejected',
	'EMAIL_ALREADY_TAKEN': 'gwork.errEmailTaken',
	'EMAIL_BINDING_CODE_INVALID': 'rebind.codeInvalid',
	'EMAIL_BINDING_LOCKED': 'gwork.errBindLocked',
	'EMAIL_BINDING_RESEND_WAIT': 'gwork.errResendWait',
	'EMAIL_BINDING_DELIVERY_FAILED': 'gwork.errDeliveryFailed',
	'ACCOUNT_SECURITY_STATE_CHANGED': 'gwork.errStateChanged'
}

/**
 * new-api 判定：HTTP 2xx + 显式 success:true 才成功。
 * 会话终结类错误（token 失效 / 会话撤销）由 gwork-auth.ts 依据 code 处理，
 * 这里只负责如实报错，不清凭据、不跳页 —— 网络抖动不能把用户踢下线。
 */
function interceptGworkResponse(statusCode: number, body: ApiBody | null): ResponseVerdict {
	const httpOk = statusCode >= 200 && statusCode < 300
	const success = body != null && body.success === true
	if (httpOk && success && body != null) return { ok: true }

	const code = strOf(body, 'code')
	// 已知鉴权码优先翻成人话。i18n 缺键时 vue-i18n 会回吐键名本身，那比裸的
	// `Conflict [CODE]` 更难懂，所以显式判一次：译文取不到就走下面的原样透出。
	if (code.length > 0) {
		const key = AUTH_ERROR_I18N_KEYS[code]
		if (key != null) {
			const localized = i18n.global.t(key)
			if (localized.length > 0 && localized !== key) {
				return { ok: false, message: localized, businessCode: statusCode, silent: true }
			}
		}
	}
	const msg = strOf(body, 'message')
	const fallback = httpOk
		? i18n.global.t('request.failed')
		: i18n.global.t('request.httpError', { status: statusCode })
	const base = msg.length > 0 ? msg : fallback
	return {
		ok: false,
		message: code.length > 0 ? base + ' [' + code + ']' : base,
		businessCode: statusCode,
		// 错误统一由调用方按场景展示（登录表单 hint / toast），避免双重提示
		silent: true
	}
}

/**
 * 真正允许「匿名」的端点白名单（登录注册流程本身，以及用 Cookie 而非
 * Bearer 鉴权的续期端点）。
 *
 * 本实例所有请求都写 `anon: true` 并手动带 Bearer（见文件头注释），因此
 * `anon` 在这个实例里**不代表**「不需要身份」。缺了鉴权头却仍以匿名身份发出，
 * 后台会回 401，用户只看到「未登录」而没人知道是漏写 header —— 更糟的是，
 * 将来若某个业务接口误配成匿名可访问，漏写 header 的调用会**静默成功**。
 * 所以除下面这批端点外，缺 Authorization 一律在发请求前抛错（fail-closed）。
 */
const GWORK_ANONYMOUS_PATHS: string[] = [
	'/api/status',
	'/api/user/login',
	'/api/user/login/encryption-key',
	'/api/user/register',
	'/api/verification',
	// 续期用 refresh cookie + X-Auth-Session，凭证不在 Authorization 头里；
	// 放行它不会是漏洞（后台对 refresh 有自己的 Cookie/Origin/会话校验）。
	'/api/user/auth/refresh',
	// 滑块人机校验：登录/注册/发码之前调用，此时必然没有登录态。
	// 后端对这两个接口有独立限流（每 IP 20 分钟 20/40 次），放行不会成为漏洞。
	// 漏配的后果：滑块挑战请求在本地被 fail-closed 拦截，滑块模式下的
	// 登录/注册/发码全部不可用（弹层只能显示「验证失败」）。
	'/api/captcha/slider',
	'/api/captcha/slider/verify',
	// 用户服务协议 / 隐私政策：登录页的协议链接在注册前就要能点开（后台这两条路由
	// 本就匿名可读，见 router/api-router.go）。漏配的后果：点协议链接时请求在本地被
	// fail-closed 拦截，用户只看到「加载失败」而正文永远出不来。
	'/api/user-agreement',
	'/api/privacy-policy'
]

function isAnonymousPath(path: string): boolean {
	const bare: string = path.split('?')[0]
	// /api/verification 带 query，其余为精确匹配；一律按去掉 query 后比较
	return GWORK_ANONYMOUS_PATHS.indexOf(bare) >= 0
}

/** 对锁定站点发请求；未锁定时先探测 */
async function call<T>(method: 'get' | 'post' | 'put', path: string, data?: ApiRequestBody | null, options?: ApiRequestOptions): Promise<ApiResponse<T>> {
	if (!isAnonymousPath(path)) {
		const header: Record<string, string> | undefined = options != null ? options.header : undefined
		let hasAuth: boolean = false
		if (header != null) {
			const keys: string[] = Object.keys(header)
			for (let i = 0; i < keys.length; i++) {
				if (keys[i].toLowerCase() === 'authorization' && header[keys[i]].length > 0) {
					hasAuth = true
					break
				}
			}
		}
		if (!hasAuth) {
			// 漏带凭据的调用必须立刻失败，不能静默以匿名身份发出
			throw new ApiError(
				'gwork request without Authorization: ' + path,
				'gwork',
				0,
				0,
				null
			)
		}
	}
	const idx = await ensureGworkHost()
	const client = clients[idx]
	if (method === 'get') return client.get<T>(path, data, options)
	if (method === 'put') return client.put<T>(path, data, options)
	return client.post<T>(path, data, options)
}

/** 会话请求头：Origin 与站点同源（SessionCookieOriginGuard 在 secure cookie 部署下强制校验） */
export function sessionHeader(extra?: Record<string, string>): Record<string, string> {
	const header: Record<string, string> = { 'Origin': gworkOrigin() }
	if (extra != null) {
		const keys = Object.keys(extra)
		for (let i = 0; i < keys.length; i++) {
			header[keys[i]] = extra[keys[i]]
		}
	}
	return header
}

export const gworkRequest = {
	get: async <T>(path: string, data?: ApiRequestBody | null, options?: ApiRequestOptions): Promise<ApiResponse<T>> => {
		return call<T>('get', path, data, options)
	},
	post: async <T>(path: string, data?: ApiRequestBody | null, options?: ApiRequestOptions): Promise<ApiResponse<T>> => {
		return call<T>('post', path, data, options)
	},
	put: async <T>(path: string, data?: ApiRequestBody | null, options?: ApiRequestOptions): Promise<ApiResponse<T>> => {
		return call<T>('put', path, data, options)
	},
	/** 以预序列化的 JSON 字符串发 POST。请求体含嵌套对象时必须走这里：
	 *  UTS 编到 Kotlin 时 Record 内嵌匿名对象字面量会落成 UTSJSONObject 异常形态，
	 *  uni.request 序列化阶段直接抛异常走 fail（用户看到「网络异常」，服务端没收到请求）。
	 *  data 为 string 时 uni-app x 原样发出，不再二次编码。 */
	postJson: async <T>(path: string, rawBody: string, options?: ApiRequestOptions): Promise<ApiResponse<T>> => {
		const merged: ApiRequestOptions = options != null ? { ...options } : {}
		const header: Record<string, string> = merged.header != null ? { ...merged.header } : {}
		header['Content-Type'] = 'application/json'
		merged.header = header
		return call<T>('post', path, rawBody, merged)
	}
}

/** 单站健康检查：GET {base}/api/status 必须 2xx + success:true + data 对象存在。
 * 工厂已把 success/fail 接管为 Promise（ApiRequestOptions 剔除了回调字段），
 * 这里必须走 .then/.catch，传 success 回调既过不了类型也不会执行 */
function probeOne(idx: number): Promise<number> {
	return clients[idx].request<ApiBody>('/api/status', {
		method: 'GET',
		anon: true,
		toast: false
	}).then((res): number => {
		const body = res.data as ApiBody | null
		const data = body != null ? body.data : null
		if (body != null && body.success === true && data != null && typeof data === 'object') {
			return idx
		}
		throw new Error('invalid status')
	})
}

/**
 * 官方站点健康检查（与桌面端 ensure_host 同语义）：首个请求前检查一次
 * /api/status，成功即锁定（单站下恒为下标 0）；失败时抛错，绝不静默放行 ——
 * 登录请求打到不可达站点只会得到误导性网络错误。
 * 失败结果**不缓存**：进程内下次入口会重试，避免启动早于网络就绪时被钉死。
 */
export function ensureGworkHost(): Promise<number> {
	if (hostIndex >= 0) return Promise.resolve(hostIndex)
	if (probing != null) return probing
	probing = new Promise<number>((resolve, reject) => {
		let settled = false
		probeOne(0).then((idx: number) => {
			if (settled) return
			settled = true
			hostIndex = idx
			probing = null
			resolve(idx)
		}, () => {
			if (settled) return
			settled = true
			probing = null
			reject(new Error(i18n.global.t('request.network')))
		})
	})
	return probing
}

/** 取响应信封的 data 对象；缺失时返回空对象，字段读取一律经 fieldString 判型 */
export function gworkDataOf(body: ApiBody): ApiBody {
	const data = body.data
	return data != null && typeof data === 'object' ? data as ApiBody : {}
}