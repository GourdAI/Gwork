/**
 * GWork 设备中转客户端（契约 .gwork/mobile-link/PROTOCOL.md §1/§3）。
 *
 * 移动端经官方后台把「会话/任务」请求中转给桌面客户端上的本地内核：
 * - REST：GET /api/gwork/devices 发现账号下的设备（Bearer JWT，信封 success/data）。
 * - WS：GET /api/gwork/link?token=&deviceId=，信封 req/res/frame/ready/ping/pong/device_offline。
 *   token 走 query（H5 无法自定义 WS header，契约三端统一 query）；日志不打印 token。
 * - reqId 自增 + pending Map（35s 超时 reject，条目记录所属 socket）；res 信封
 *   status!=200 也 resolve，业务层按内核信封 code 自行判定（502=设备离线/内核不可达，403=白名单外）。
 * - 心跳 25s ping，并带活性看门狗：连续 75s 无任何入站数据即判死（后台 60s 无帧就断，
 *   看门狗必须比后台更早发现才能主动重建，否则只能等迟到的 onClose）。
 * - 断线自愈：非用户主动断开（切换设备/登出）时按指数退避自动重连；offline→ready
 *   跃迁（无论由退避定时器还是有在途请求的强制重建达成）统一在 succeed() 里通知
 *   订阅者（onLinkResumed）以便会话层 replay 补帧、清离线提示。
 * - 重试纪律：request() 在链路非 ready 时先透明重连再发；已经「发出去过」的写请求
 *   绝不重放（设备侧可能已受理，重发 input 会命中 busy 分支把消息回滚掉），
 *   只有幂等 GET 或「帧根本没写进 socket」的失败才自动重试一次。
 */
import { ref } from 'vue'
import type { Ref } from 'vue'
import type { UniSocketTask } from '@/utils/request.ts'
import { i18n } from '@/locale/i18n.ts'
import { fieldString } from '@/utils/tools.ts'
import { ensureFresh, gworkSignedIn } from '@/utils/gwork-auth.ts'
import type { GworkSession } from '@/utils/gwork-auth.ts'
import { gworkRequest, gworkOrigin, gworkHostIndex, sessionHeader, ensureGworkHost } from '@/utils/gwork-request.ts'
import { GWORK_BASES } from '@/config/gwork-config.ts'
import type { ApiBody } from '@/utils/request.ts'
import type { DeviceOption } from '@/data/app-data'
import { gunzipBase64ToText } from '@/utils/gwork-inflate.ts'

// #ifdef APP
import { rtcClose, rtcCreate, rtcSend, rtcSignal } from '@/uni_modules/gwork-rtc'
// #endif

export type LinkState = 'disconnected' | 'connecting' | 'ready'

/** WS 信封里的内核流帧原文（字段类型不稳定，读取一律 fieldString/判型） */
export type LinkFrame = ApiBody

export type FrameHandler = (sessionId: string, frame: LinkFrame) => void
export type OfflineHandler = () => void
/** 链路恢复（自动重连成功）：会话层据此 replay 补帧 */
export type ResumedHandler = () => void
/** 会话列表变更提示（契约 §3.5）：reason = created | renamed | deleted | project。
 *  只提示「列表变了」，内容由订阅方自己重拉；不按 sessionId 订阅。 */
export type ListChangedHandler = (reason: string) => void
/** 任务收尾通知帧（契约 §3.5 同通道）：一次 run 到终态时内核经「*」通道广播一次，
 *  带 sessionId / runId / status（completed|question|hitl|max_turns|error）/ title / preview。
 *  不按 sessionId 订阅——手机不在该会话页面也要能收到，这正是它与 done 帧的区别。 */
export type TaskFinishedHandler = (frame: TaskFinishedFrame) => void
export type TaskFinishedFrame = {
	sessionId: string
	runId: string
	status: string
	title: string
	preview: string
}

/** 内核列表变更提示帧类型名（与 desktop device_link SESSION_LIST_CHANGED 同值） */
const SESSION_LIST_CHANGED: string = 'session_list_changed'
/** 内核任务收尾通知帧类型名（与 desktop device_link TASK_FINISHED 同值） */
const TASK_FINISHED: string = 'session_task_finished'

type RtcSession = {
	socket: UniSocketTask
	sessionId: string
	peerId: string
	handle: string
	timer: number
	dataChannelOpen: boolean
	closed: boolean
	offerSent: boolean
	answerSdp: string
	answerApplied: boolean
	localCandidates: ApiBody[]
	remoteCandidates: ApiBody[]
	/** 健康门槛：true 才允许把业务请求投到 P2P；false＝本次连接只走中继，后台继续探活 */
	healthy: boolean
	/** 在途探针（DataChannel ping）的发出时刻，0 = 无在途探针 */
	probeSentAt: number
	/** 下一次探活的定时器句柄，0 = 无 */
	probeTimer: number
	/** 在途探针的超时定时器句柄，0 = 无 */
	probeWait: number
	/** 降级后的重探退避档位（每调度一次 +1） */
	probeStep: number
	/** 降级后连续「没探到好结果」的次数：达上限即判通道已死 → 后台重协商 */
	probeFails: number
}

type WsTransportOwner = { kind: 'ws'; socket: UniSocketTask }
type RtcTransportOwner = { kind: 'rtc'; socket: UniSocketTask; session: RtcSession; dispatching: boolean }
type TransportOwner = WsTransportOwner | RtcTransportOwner

type PendingEntry = {
	resolve: (body: ApiBody) => void
	reject: (err: Error) => void
	timer: number
	/** 原请求的传输所有者；RTC 回退到 WSS 时原地改成 WSS，保持 reqId/pending 不变 */
	owner: TransportOwner | null
}

type IceConfiguration = { iceServers: ApiBody[]; expiresAt: number }

/**
 * 链路失败原因。undelivered=true 表示这帧**确实没写进 socket**（没 socket/未 ready/
 * send fail/同步抛错），重发对非幂等请求也是安全的；否则「可能已投递」，
 * 对 POST /web/chat/input 绝不能重放（设备侧已受理，重发会命中 busy 分支把
 * 用户刚发的消息回滚掉，表现为「消息发出后自己消失」）。
 */
type LinkFailure = Error & { undelivered?: boolean; transport?: 'ws' | 'rtc' }

function linkFailure(message: string, undelivered: boolean, transport: 'ws' | 'rtc' = 'ws'): LinkFailure {
	const err: LinkFailure = new Error(message) as LinkFailure
	err.undelivered = undelivered
	err.transport = transport
	return err
}

function isUndelivered(err: any): boolean {
	return err != null && (err as LinkFailure).undelivered === true
}

/** 后台超时 35s，本地略放宽避免与后台的 502 res 竞争 */
const REQUEST_TIMEOUT_MS: number = 36000
/**
 * 本进程唯一的 reqId 后缀。
 *
 * 【为什么不能只用自增序号 · 2026-12 排查】reqId 是后台 `pending` 表的键，而那张表
 * 按 (userId, deviceId, reqId) 索引、**不含 mobileId**：同一账号的两台手机各自从
 * `m-1` 开始编号，第二台发出 `m-1` 时会覆盖第一台的条目并 Stop 掉它的 35s 定时器；
 * 设备对两条请求各回一个 `res(m-1)`，第一个被投递给后一台，前一台的响应被静默丢弃
 * —— 那台手机只能等自己 36s 的超时，表现为「打开会话一直转圈」。加一段进程内随机
 * 后缀让 reqId 全局唯一，碰撞不再可能发生（后台无需改动）。
 */
const REQ_ID_SUFFIX: string = Math.random().toString(36).slice(2, 8)
const HEARTBEAT_MS: number = 25000
const CONNECT_TIMEOUT_MS: number = 15000
/** 自动重连退避（毫秒），最后一档保持 */
const RECONNECT_BACKOFF_MS: number[] = [1000, 2000, 4000, 8000, 15000]
/**
 * 链路稳活多久才认为「真的恢复了」并把退避计数清零。
 * 【不能一 open 就清零】设备真离线时后台先接受 WS、再回 device_offline + 4001 关链，
 * 若 succeed() 立刻 reconnectAttempt=0，就会变成「连上→被踢→1s 后再连」的无限
 * 重连风暴（实测 100ms 内就能建出多条连接）。稳活 30s 才算恢复。
 */
const STABLE_MS: number = 30000
/**
 * 重连成功后延迟多久才向会话层宣告「已恢复」。设备真离线时后台接受 WS 后会立刻
 * device_offline + 4001 关链，若一 open 就通知，离线提示会「清掉→又出现」反复闪，
 * 每次都白跑一遍 resumeRunning 补帧。宽限期过后仍 ready 才认恢复。
 */
const RESUMED_GRACE_MS: number = 1500

const linkState: Ref<LinkState> = ref<LinkState>('disconnected')

let socket: UniSocketTask | null = null
/** 当前连接对应的设备；切换设备必须先 disconnect */
let linkedDeviceId: string = ''
let connecting: Promise<void> | null = null
/** 在途 connect 的收尾函数：disconnect() 必须显式调用它来 settle，
 *  不能指望 onClose（连接从未 open 时很多平台不回调 close，Promise 会永久 pending） */
let connectingFail: ((message: string, undelivered: boolean) => void) | null = null
/** 进行中连接的目标设备（socket 尚未建立时 linkedDeviceId 还是空，用它判目标） */
let connectingDeviceId: string = ''
let reqSeq: number = 0
let heartbeatTimer: number = 0
/** 看门狗：最后一次收到任何入站数据的时刻（毫秒） */
let lastInboundAt: number = 0
/**
 * 连续多少跳心跳「发了 ping 却零入站」。
 *
 * 【为什么判死必须用它，而不是 lastInboundAt 的墙钟时间差 · 2026-12-12 code review 修复】
 * 旧判据是 `Date.now() - lastInboundAt > IDLE_DEAD_MS`。但 App 切后台期间系统会
 * **冻结 JS 定时器**：心跳与看门狗一起停摆，而墙钟照走。于是回到前台的第一跳，
 * 这个差值等于「后台时长」而不是「链路静默时长」—— 后台超过 75s 的用户，健康的
 * socket 会在回前台瞬间被误判死亡并拆链重建，连带 reject 掉这条连接上所有在途请求。
 *
 * 改成**计数**后天然冻结安全：冻结期间定时器根本不触发，计数不会涨；只有真的
 * 「发出去 ping、等了整整一个心跳周期、零入站」才 +1，涨满阈值才是 75s 的
 * **已验证**静默。任何入站（pong/ready/res/frame）立即清零。
 */
let pingMisses: number = 0
/** 连续多少跳零入站即判死：3 × 25s = 75s，与旧 IDLE_DEAD_MS 等值 */
const PING_MISS_LIMIT: number = 3
/** 回前台/超时探活窗口：发出 ping 后等这么久，没有任何入站即判死 */
const LINK_PROBE_MS: number = 5000
/** 回前台探活窗口的定时器（0 = 无）；连接变更时必须清掉，绝不允许它误拆新连接 */
let reviveProbeTimer: number = 0
/** 探活代次：只有最新一次探活有权裁决链路 */
let reviveGen: number = 0
/**
 * 入站**计数器**（每收到任何入站 +1）。
 *
 * 【为什么探活必须比计数而不是比时间戳】时间戳是毫秒级的：pong 在与发 ping
 * 同一毫秒内到达时，`lastInboundAt > probeInboundAt` 为 false，会把一条**刚刚
 * 证明存活**的链路误判死亡。计数严格单调，同毫秒也能正确区分。
 */
let inboundSeq: number = 0
/** 自动重连定时器（0 = 未安排）；主动 disconnect 必须清掉 */
let reconnectTimer: number = 0
let reconnectAttempt: number = 0
/** 最近一次连接成功的设备：断线自愈要回到它 */
let lastDeviceId: string = ''
/** 上层意图目标（useDevices 把 activeDeviceId 同步进来）：切换设备/登出后 request() 的
 *  透明重连以此为准，绝不回到旧设备。旧实现只靠 lastDeviceId，而 disconnect() 会清空它，
 *  于是切换设备瞬间的在途请求自愈「无目标可回」只能静默失败。 */
let intentDeviceId: string = ''
/** 主动断开标记：置位期间的 onClose 不触发自动重连，也不通知离线 */
let manualClose: boolean = false
/** 曾经连上过、且此后发生过掉线：只有这种「恢复」才通知 onLinkResumed（首连不算） */
let degraded: boolean = false
/** connect 代次：每次新连接自增，旧闭包据此识别「已被取代」，绝不清理新连接的状态 */
let connectGen: number = 0
// UTS/Kotlin 对对象字面量 delete 不可靠，一律 Map
const pending: Map<string, PendingEntry> = new Map<string, PendingEntry>()
const frameHandlers: Map<string, FrameHandler> = new Map<string, FrameHandler>()
/** RTC 从属于当前 WSS；UI 状态仍只反映 WSS。 */
let rtcSession: RtcSession | null = null
let rtcAttemptSocket: UniSocketTask | null = null
let rtcSequence: number = 0
/** 当前 WSS 连接上桌面下发的 peerId 与 ICE 配置：后台重协商要用它们重新发 offer */
let rtcPeerId: string = ''
let rtcConfig: IceConfiguration | null = null
/** 后台重协商的定时器与退避档位（0 = 未安排） */
let rtcRenegTimer: number = 0
let rtcRenegStep: number = 0
/** 最近一次中继（WSS）ping 的发出时刻与实测 RTT：健康门槛的相对基线（0 = 还没测到） */
let wsPingSentAt: number = 0
let wsRttMs: number = 0
const RTC_OPEN_TIMEOUT_MS: number = 15000
const MAX_RTC_CANDIDATES: number = 256
/**
 * 【RTC 健康门槛 · 2026-12】DataChannel 能打开 ≠ 这条 P2P 路径够用。
 *
 * 手机蜂窝网下 srflx 打洞常常能成功，但打通的是一条高 RTT / 高丢包路径：请求确实
 * 发得出去，回包却慢到几秒甚至十几秒（大响应还要在 UDP 上按 2KB 分片排队）。
 * 旧实现只按「RTC 已打开」判优——通道一开就把所有塞得进 4K 的请求都投到 P2P，
 * 直到 36s 请求超时 / 协商报错才 closeRtcSession 掉，而拆掉之后**再也不重试**
 * （下一次 ready 帧要等整条 WSS 重连），用户看到的就是「同一条连接里时快时慢，
 * 慢一次就一直慢到下次重开应用」。
 *
 * 现在改成「探针测量 + 自动轮换」：
 * - **未知即保守**：DataChannel 刚打开时 healthy=false，业务请求先走中继——
 *   探针合格之后才把请求切到 P2P（宁可用中继，也不拿首屏 replay 去赌一条
 *   还没测过的路径）；
 * - 每 10s 在通道空闲时发一个 ping（桌面 device_link 的 Incoming::Ping 原路回
 *   pong，不碰内核），RTT 就是这条 P2P 路径的即时质量；
 * - RTT 超过门槛（绝对下限 400ms，或比中继 RTT 的 2 倍还慢）→ 降级：新请求一律
 *   走 WSS 中继，P2P 留在后台继续探活（4s → 8s → 16s → 30s 退避）；
 * - 探到合格 RTT → 立刻恢复 P2P，用户无需任何操作；
 * - 降级后连续几次探不到 pong → 判通道已死 → 后台静默重协商（15s → 45s → 120s →
 *   90s → 180s 退避），协商成功后直接切回 P2P，绝不把 P2P 废到下次重开应用。
 */
const RTC_PROBE_INTERVAL_MS: number = 10000
/** 通道刚打开时第一次探活要快：别等 10s 才发现这条路是慢的 */
const RTC_PROBE_FIRST_MS: number = 800
/** 探针在这段时间内没有 pong 即算「没探到」（往返 3.5s 已经远低于可用线） */
const RTC_PROBE_TIMEOUT_MS: number = 3500
/** 采样时通道正忙（有在途请求）：不是质量差，稍后重试，不推进退避 */
const RTC_PROBE_BUSY_RETRY_MS: number = 1500
/** 探针 RTT 的绝对下限（ms）：RTT 超过 max(它, 中继 RTT × 2) 即判「P2P 不如中继」 */
const RTC_SLOW_RTT_FLOOR_MS: number = 400
/** 与中继 RTT 的相对门槛：P2P 比中继还慢一倍就没必要走 P2P */
const RTC_SLOW_RTT_RATIO: number = 2
/** 降级后连续多少次探不到 pong 就判通道已死（走后台重协商） */
const RTC_DEAD_PROBE_LIMIT: number = 3
/** 降级后的重探退避（末档保持） */
const RTC_PROBE_BACKOFF_MS: number[] = [4000, 8000, 16000, 30000]
/**
 * 后台重协商退避（末档保持）：设备真实离线/对端不支持打洞时也不狂刷。
 * 不能太密：一次协商是「offer + 若干 candidate」，后台按 120 条/分钟限流
 * （service/gwork_hub.go 的 gworkMaxRTCPerMinute），15s 起跳足够安全，
 * 而「通道只是慢」的情况根本不走重协商（走探针，4s 起就能切回来）。
 */
const RTC_RENEG_BACKOFF_MS: number[] = [15000, 45000, 120000, 300000]
// 桌面端入站直帧上限是 12 KiB（p2p.rs MAX_DIRECT_TEXT_BYTES），移动端入站没有分片能力
// 之前这条通道只能跑小请求。取最坏情况每个 UTF-16 单元 3 字节，4096 字符 ≤ 12 KiB，
// 超出的请求直接走 WSS 中继（保持相同 reqId/pending，语义不变），避免落进
// 「原生 rtcSend 成功（≤16 KiB）但桌面端判超限」的窗口。
const RTC_DIRECT_MAX_CHARS: number = 4096
const MAX_INBOUND_TEXT_BYTES: number = 16 * 1024 * 1024
const offlineHandlers: Set<OfflineHandler> = new Set<OfflineHandler>()
const resumedHandlers: Set<ResumedHandler> = new Set<ResumedHandler>()
const listChangedHandlers: Set<ListChangedHandler> = new Set<ListChangedHandler>()
const taskFinishedHandlers: Set<TaskFinishedHandler> = new Set<TaskFinishedHandler>()

function t(key: string): string {
	return i18n.global.t(key)
}

/* ---------------- 设备发现（REST） ---------------- */

/** 设备清单（含离线）。信封 success/data；note 由 UI 层按 lastSeen 生成文案 */
export async function fetchDevices(): Promise<DeviceOption[]> {
	const s: GworkSession = await ensureFresh()
	const res = await gworkRequest.get<ApiBody>('/api/gwork/devices', null, {
		anon: true,
		toast: false,
		header: sessionHeader({ 'Authorization': 'Bearer ' + s.accessToken })
	})
	const body = res.data as ApiBody
	const raw = body.data
	if (!Array.isArray(raw)) return []
	const list: DeviceOption[] = []
	const rows = raw as ApiBody[]
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]
		const deviceId = fieldString(row, 'deviceId')
		if (deviceId.length === 0) continue
		const lastSeenRaw = row.lastSeen
		list.push({
			deviceId: deviceId,
			name: fieldString(row, 'name'),
			online: row.online === true,
			note: '',
			lastSeen: typeof lastSeenRaw === 'number' ? lastSeenRaw as number : 0
		})
	}
	return list
}

/* ---------------- 帧/离线订阅 ---------------- */

/** 会话层按 sessionId 订阅流帧；同 id 重复订阅覆盖旧回调（会话重建场景） */
export function onFrame(sessionId: string, handler: FrameHandler): void {
	frameHandlers.set(sessionId, handler)
}

export function offFrame(sessionId: string): void {
	frameHandlers.delete(sessionId)
}

/** 设备离线/断线通知（契约 §3.3：后台关闭移动连接前发 device_offline） */
export function onDeviceOffline(handler: OfflineHandler): void {
	offlineHandlers.add(handler)
}

export function offDeviceOffline(handler: OfflineHandler): void {
	offlineHandlers.delete(handler)
}

/** 链路恢复通知：自动重连成功，会话层据此 replay 补帧 */
export function onLinkResumed(handler: ResumedHandler): void {
	resumedHandlers.add(handler)
}

export function offLinkResumed(handler: ResumedHandler): void {
	resumedHandlers.delete(handler)
}

/** 订阅会话列表变更提示（契约 §3.5）。桌面 device_link 从内核「*」通道透传，
 *  移动端收到后重拉 /web/chat/sessions 与 /web/chat/projects。 */
export function onSessionListChanged(handler: ListChangedHandler): void {
	listChangedHandlers.add(handler)
}

export function offSessionListChanged(handler: ListChangedHandler): void {
	listChangedHandlers.delete(handler)
}

function notifyListChanged(reason: string): void {
	listChangedHandlers.forEach((handler: ListChangedHandler): void => {
		handler(reason)
	})
}

/** 订阅任务收尾通知（契约 §3.5 同通道）。桌面 device_link 从内核「*」通道透传，
 *  App 层据此在后台/非当前会话时弹系统通知栏（utils/task-notify.ts）。 */
export function onTaskFinished(handler: TaskFinishedHandler): void {
	taskFinishedHandlers.add(handler)
}

export function offTaskFinished(handler: TaskFinishedHandler): void {
	taskFinishedHandlers.delete(handler)
}

/** 纯函数：从帧原文提取通知所需字段（字段类型不稳定，一律 fieldString 判型）。
 *  preview 缺失/非字符串回落空串，调用方按 status 决定用不用它。 */
export function parseTaskFinished(frame: ApiBody): TaskFinishedFrame {
	return {
		sessionId: fieldString(frame, 'sessionId'),
		runId: fieldString(frame, 'runId'),
		status: fieldString(frame, 'status'),
		title: fieldString(frame, 'title'),
		preview: fieldString(frame, 'preview')
	}
}

function notifyTaskFinished(frame: ApiBody): void {
	const parsed: TaskFinishedFrame = parseTaskFinished(frame)
	taskFinishedHandlers.forEach((handler: TaskFinishedHandler): void => {
		handler(parsed)
	})
}

/* ---------------- 连接管理 ---------------- */

/** 不分配完整 UTF-8 副本；超限立即拒绝。 */
function inboundTextAllowed(text: string): boolean {
	if (text.length > MAX_INBOUND_TEXT_BYTES) return false
	if (text.length * 3 <= MAX_INBOUND_TEXT_BYTES) return true
	let bytes: number = 0
	for (let i = 0; i < text.length; i++) {
		const code: number = text.charCodeAt(i)
		if (code < 0x80) bytes += 1
		else if (code < 0x800) bytes += 2
		else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
			bytes += 4
			i += 1
		} else bytes += 3
		if (bytes > MAX_INBOUND_TEXT_BYTES) return false
	}
	return true
}

/** ICE 配置来自服务端，仅接受尚未过期且结构完整的服务器配置。 */
function parseIceConfiguration(value: unknown): IceConfiguration | null {
	if (value == null || typeof value !== 'object' || Array.isArray(value)) return null
	const row = value as ApiBody
	if (!Array.isArray(row.iceServers)) return null
	let expiresAt: number = 0
	if (typeof row.expiresAt === 'number') expiresAt = row.expiresAt < 1000000000000 ? row.expiresAt * 1000 : row.expiresAt
	else if (typeof row.expiresAt === 'string') expiresAt = Date.parse(row.expiresAt)
	if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null
	const servers: ApiBody[] = []
	for (let i = 0; i < row.iceServers.length; i++) {
		const server = row.iceServers[i] as ApiBody | null
		if (server == null || typeof server !== 'object' || Array.isArray(server)) return null
		const urls: string[] = []
		if (typeof server.urls === 'string' && server.urls.length > 0) urls.push(server.urls)
		else if (Array.isArray(server.urls)) {
			for (let j = 0; j < server.urls.length; j++) {
				if (typeof server.urls[j] !== 'string' || server.urls[j].length === 0) return null
				urls.push(server.urls[j])
			}
		}
		if (urls.length === 0) return null
		const normalized: ApiBody = { urls: urls }
		if (typeof server.username === 'string') normalized.username = server.username
		if (typeof server.credential === 'string') normalized.credential = server.credential
		servers.push(normalized)
	}
	return { iceServers: servers, expiresAt: expiresAt }
}


/** 使用已登录会话读取 ICE 凭据；凭据失败不阻塞 WSS。 */
function fetchIceCredentials(session: GworkSession): Promise<IceConfiguration | null> {
	return gworkRequest.get<ApiBody>('/api/gwork/ice', null, {
		anon: true,
		toast: false,
		header: sessionHeader({ 'Authorization': 'Bearer ' + session.accessToken })
	}).then((res): IceConfiguration | null => {
		const body = res.data as ApiBody
		const envelope = body.data as ApiBody
		if (envelope == null || envelope.enabled !== true) return null
		return parseIceConfiguration(envelope)
	}).catch((): null => null)
}

const nativeRtcCreate: (optionsJson: string, onEvent: (eventJson: string) => void) => string = (optionsJson: string, onEvent: (eventJson: string) => void): string => {
	// #ifdef APP
	return rtcCreate(optionsJson, onEvent)
	// #endif
	// #ifndef APP
	return ''
	// #endif
}

const nativeRtcSignal: (handle: string, signalJson: string) => void = (handle: string, signalJson: string): void => {
	// #ifdef APP
	rtcSignal(handle, signalJson)
	// #endif
}

const nativeRtcSend: (handle: string, text: string) => boolean = (handle: string, text: string): boolean => {
	// #ifdef APP
	return rtcSend(handle, text)
	// #endif
	// #ifndef APP
	return false
	// #endif
}

const nativeRtcClose: (handle: string) => void = (handle: string): void => {
	// #ifdef APP
	rtcClose(handle)
	// #endif
}

function closeRtcSession(owner: UniSocketTask | null = null): void {
	const current = rtcSession
	if (current == null || (owner != null && current.socket !== owner)) return
	rtcSession = null
	// 【必须通知桌面】桌面在 DataChannel 打开后会把该 peer 的业务帧路由到 P2P sink；
	// 手机单方面拆掉原生会话却不发 close，桌面会继续往死通道写帧，形成「两边都以为
	// 走 P2P」的悬挂（手机已回落 WSS，桌面还在等 P2P 回执）。只在已经发过 offer
	// （桌面此时才可能持有会话）且会话未标记关闭时发；sendRtcSignal 自身还会再判一次
	// socket 归属，socket 已死时直接跳过，不会往死链写。
	if (current.offerSent && !current.closed) {
		try { sendRtcSignal(current, 'close', {}) } catch (_) { }
	}
	current.closed = true
	clearTimeout(current.timer)
	current.timer = 0
	if (current.probeTimer !== 0) {
		clearTimeout(current.probeTimer)
		current.probeTimer = 0
	}
	if (current.probeWait !== 0) {
		clearTimeout(current.probeWait)
		current.probeWait = 0
	}
	current.probeSentAt = 0
	current.localCandidates.length = 0
	current.remoteCandidates.length = 0
	current.answerSdp = ''
	// 半截分片永远等不到后续（对端已拆会话），留着只会占内存并让同 id 的迟到分片串味。
	rtcChunks.clear()
	const dead: string[] = []
	pending.forEach((entry: PendingEntry, reqId: string): void => {
		if (entry.owner == null || entry.owner.kind !== 'rtc' || entry.owner.session !== current) return
		clearTimeout(entry.timer)
		entry.reject(linkFailure(t('link.disconnected'), false, 'rtc'))
		dead.push(reqId)
	})
	for (let i = 0; i < dead.length; i++) pending.delete(dead[i])
	if (current.handle.length > 0) {
		try { nativeRtcClose(current.handle) } catch (_) { }
		current.handle = ''
	}
}

function rtcFailure(session: RtcSession): void {
	if (rtcSession === session) closeRtcSession(session.socket)
	// 会话真的坏了（协商失败 / 对端 close / 通道 error）：后台按退避重新协商。
	// rtcScheduleRenegotiate 只认「收过 ready 的那条 socket」：链路本身已经断了时
	// 它什么都不会做（下一次 ready 会重新协商，不会叠会话）。
	rtcScheduleRenegotiate()
}

/* ---------------- RTC 健康门槛（探针 + 自动轮换） ---------------- */

/**
 * 这条 RTC 会话上还有多少在途业务请求。
 * 【探针只在空闲时采样】有大响应正在通道上排队时，pong 会排在它后面——那是「忙」
 * 不是「慢」，拿它判健康必然误杀一条好通道。
 */
function rtcInflightCount(session: RtcSession): number {
	let count: number = 0
	pending.forEach((entry: PendingEntry, _reqId: string): void => {
		if (entry.owner == null || entry.owner.kind !== 'rtc') return
		if ((entry.owner as RtcTransportOwner).session === session) count += 1
	})
	return count
}

/** 探针 RTT 是否合格：既要过绝对下限，也不能比中继还慢一倍（中继好就走中继） */
function rtcRttAccepted(rttMs: number): boolean {
	let limit: number = RTC_SLOW_RTT_FLOOR_MS
	if (wsRttMs > 0) {
		const relayLimit: number = wsRttMs * RTC_SLOW_RTT_RATIO
		if (relayLimit > limit) limit = relayLimit
	}
	return rttMs <= limit
}

/** 排一次探活（覆盖旧安排：降级/恢复切换时以最新一次为准） */
function rtcScheduleProbe(session: RtcSession, delayMs: number): void {
	if (rtcSession !== session || session.closed) return
	if (session.probeTimer !== 0) {
		clearTimeout(session.probeTimer)
		session.probeTimer = 0
	}
	session.probeTimer = setTimeout((): void => {
		session.probeTimer = 0
		rtcProbe(session)
	}, delayMs)
}

/** 下一档重探延迟：健康时按周期探，降级后逐档退避（末档保持） */
function rtcNextProbeDelay(session: RtcSession): number {
	if (session.healthy) return RTC_PROBE_INTERVAL_MS
	const idx: number = session.probeStep < RTC_PROBE_BACKOFF_MS.length ? session.probeStep : RTC_PROBE_BACKOFF_MS.length - 1
	session.probeStep += 1
	return RTC_PROBE_BACKOFF_MS[idx]
}

/**
 * 结算一次探活：合格立刻恢复 P2P，不合格 / 没响应按降级路径走。
 * 恢复不需要通知任何人——下一个请求自己就会重新走 P2P（门槛只影响 request() 选路）。
 */
function rtcProbeOutcome(session: RtcSession, rttMs: number, answered: boolean): void {
	if (rtcSession !== session || session.closed) return
	if (answered && rtcRttAccepted(rttMs)) {
		session.healthy = true
		session.probeStep = 0
		session.probeFails = 0
		// 通道确实好用：把后台重协商的退避也一并清零
		rtcRenegStep = 0
		rtcScheduleProbe(session, RTC_PROBE_INTERVAL_MS)
		return
	}
	if (session.healthy) {
		// 健康时探到「慢 / 无响应」：立刻降级——后续请求走中继，P2P 留后台重探
		session.healthy = false
		session.probeStep = 0
		session.probeFails = 0
		rtcScheduleProbe(session, rtcNextProbeDelay(session))
		return
	}
	session.probeFails += 1
	if (session.probeFails >= RTC_DEAD_PROBE_LIMIT) {
		// 降级后连探几次都没有回音：这条 DataChannel 已经死了（NAT 重绑 / 系统掐了
		// UDP / 对端会话被回收）。拆掉它并在后台按退避重新协商——绝不把 P2P
		// 永久废掉等到下次重开应用。
		closeRtcSession(session.socket)
		rtcScheduleRenegotiate()
		return
	}
	rtcScheduleProbe(session, rtcNextProbeDelay(session))
}

/** 在 DataChannel 上空闲时发一个 ping（桌面 device_link 原路回 pong，不碰内核） */
function rtcProbe(session: RtcSession): void {
	if (rtcSession !== session || session.closed || !session.dataChannelOpen || session.handle.length === 0) return
	if (session.probeSentAt > 0 || rtcInflightCount(session) > 0) {
		// 已有探针在飞 / 通道正忙：这次不采样，稍后再来（不推进退避档位）
		rtcScheduleProbe(session, RTC_PROBE_BUSY_RETRY_MS)
		return
	}
	session.probeSentAt = Date.now()
	let sent: boolean = false
	try { sent = nativeRtcSend(session.handle, '{"type":"ping"}') } catch (_) { sent = false }
	if (!sent) {
		// 原生层连写都写不进去：按「这次没探到」处理（不立刻拆会话，交给连续失败计数）
		session.probeSentAt = 0
		rtcProbeOutcome(session, 0, false)
		return
	}
	session.probeWait = setTimeout((): void => {
		session.probeWait = 0
		if (rtcSession !== session || session.closed || session.probeSentAt === 0) return
		session.probeSentAt = 0
		rtcProbeOutcome(session, 0, false)
	}, RTC_PROBE_TIMEOUT_MS)
}

/** 收到探针的 pong：清掉超时定时器并结算 RTT */
function rtcProbeAnswered(session: RtcSession, rttMs: number): void {
	session.probeSentAt = 0
	if (session.probeWait !== 0) {
		clearTimeout(session.probeWait)
		session.probeWait = 0
	}
	rtcProbeOutcome(session, rttMs < 0 ? 0 : rttMs, true)
}

/** 只有短小的 pong 信封才算探针回包，避免把普通 res/frame 误判成 pong */
function rtcIsPongText(text: string): boolean {
	if (text.length === 0 || text.length > 64) return false
	if (text.indexOf('pong') < 0) return false
	try {
		const value = JSON.parse(text) as ApiBody
		return value != null && fieldString(value, 'type') === 'pong'
	} catch (_) {
		return false
	}
}

/**
 * 把这条 RTC 会话降级到中继（请求超时 / 探针判慢都走这里）。
 * 【只降级，不拆通道】通道还在就留着后台探活——拆掉的话要等整条 WSS 重连才会
 * 再协商，那正是「慢一次就一直慢到下次重开应用」的旧病根。
 */
function rtcDemote(session: RtcSession): void {
	if (rtcSession !== session || session.closed) return
	if (session.healthy) {
		session.healthy = false
		session.probeStep = 0
		session.probeFails = 0
	}
	// 在途探针由它自己的超时定时器结算；已有重探安排就不再叠
	if (session.probeSentAt > 0 || session.probeTimer !== 0) return
	rtcScheduleProbe(session, rtcNextProbeDelay(session))
}

/** 撤掉后台重协商安排（连接易主 / 断开 / 用户主动断开时必须调） */
function cancelRtcRenegotiate(): void {
	if (rtcRenegTimer !== 0) {
		clearTimeout(rtcRenegTimer)
		rtcRenegTimer = 0
	}
}

/**
 * 安排一次后台静默重协商。用户完全无感：走中继的业务请求不受影响，
 * 协商成功后下一个请求自动回到 P2P。
 */
function rtcScheduleRenegotiate(): void {
	if (manualClose || rtcRenegTimer !== 0) return
	const idx: number = rtcRenegStep < RTC_RENEG_BACKOFF_MS.length ? rtcRenegStep : RTC_RENEG_BACKOFF_MS.length - 1
	const delay: number = RTC_RENEG_BACKOFF_MS[idx]
	rtcRenegStep += 1
	rtcRenegTimer = setTimeout((): void => {
		rtcRenegTimer = 0
		rtcRenegotiate()
	}, delay)
}

/** 重协商：用同一条 socket 上 ready 帧下发的 peerId / ICE 配置重新发 offer */
function rtcRenegotiate(): void {
	if (manualClose || !gworkSignedIn().value) return
	const task: UniSocketTask | null = socket
	if (task == null || linkState.value !== 'ready' || rtcSession != null) return
	// 只对「收过 ready 的那条 socket」重协商：peerId / ICE 配置都是它下发的
	if (rtcAttemptSocket !== task || rtcPeerId.length === 0 || rtcConfig == null) return
	// ICE 凭据已过期（后台按 expiresAt 回收）：只能等下一次 ready 重新取，不硬发
	if (rtcConfig.expiresAt <= Date.now()) return
	createRtcAfterReady(task, rtcPeerId, rtcConfig)
}

/**
 * 连接易主 / 断开：桌面下发的 peerId、ICE 配置、重协商安排与中继 RTT 基线一起作废。
 * 任何原来写 `rtcAttemptSocket = null` 的地方都必须改调它，否则重协商会拿着上一条
 * 连接的凭据往新 socket 上发 offer。
 */
function resetRtcNegotiation(): void {
	rtcAttemptSocket = null
	rtcPeerId = ''
	rtcConfig = null
	cancelRtcRenegotiate()
	wsPingSentAt = 0
	wsRttMs = 0
}

function sendRtcSignal(session: RtcSession, kind: string, payload: ApiBody): void {
	if (session.closed || socket !== session.socket) return
	const envelope: ApiBody = {
		type: 'rtc',
		kind: kind,
		sessionId: session.sessionId,
		peerId: session.peerId,
		payload: payload
	}
	try {
		session.socket.send({ data: JSON.stringify(envelope), fail: (): void => { rtcFailure(session) } })
	} catch (_) {
		rtcFailure(session)
	}
}

function applyRtcSignal(session: RtcSession, signalJson: string): void {
	if (session.closed || rtcSession !== session || session.handle.length === 0) return
	try { nativeRtcSignal(session.handle, signalJson) } catch (_) { rtcFailure(session) }
}

function rtcCandidate(value: ApiBody): ApiBody | null {
	if (typeof value.candidate !== 'string' || value.candidate.length === 0) return null
	const text = value.candidate
	// 【必须先按后台契约本地判一次】后台（controller/gwork_rtc.go）对不合规的 rtc 帧是
	// 静默丢弃、不回 rtc_error 的：candidate 必须以 "candidate:" 开头或等于
	// "end-of-candidates"；sdpMid 与 sdpMLineIndex 至少一个存在且非空；sdpMLineIndex
	// 必须是 0..65535 的整数。不合规的候选发出去只会白耗 120 条/分钟的信令配额，
	// 对端一个候选都收不到，ICE 永远打不通而且无法定位（表现为 15s 后静默回落中继）。
	const isEndOfCandidates = text === 'end-of-candidates'
	if (!isEndOfCandidates && text.indexOf('candidate:') !== 0) return null
	const candidate: ApiBody = { candidate: text }
	let associated = false
	if (typeof value.sdpMid === 'string' && value.sdpMid.length > 0) {
		candidate.sdpMid = value.sdpMid
		associated = true
	} else if (value.sdpMid === null) {
		candidate.sdpMid = null
	}
	const index = value.sdpMLineIndex
	if (typeof index === 'number' && Math.floor(index) === index && index >= 0 && index <= 65535) {
		candidate.sdpMLineIndex = index
		associated = true
	} else if (index === null) {
		candidate.sdpMLineIndex = null
	}
	if (typeof value.usernameFragment === 'string' || value.usernameFragment === null) candidate.usernameFragment = value.usernameFragment
	// 没有任何 m-line 关联的候选（两端都缺）后台一定丢，本地直接丢，别发出去。
	if (!associated) return null
	return candidate
}

function flushRemoteRtcSignals(session: RtcSession): void {
	if (session.answerSdp.length > 0 && !session.answerApplied) {
		if (session.handle.length === 0) return
		applyRtcSignal(session, JSON.stringify({ kind: 'answer', payload: { sdp: session.answerSdp } }))
		if (session.closed) return
		session.answerApplied = true
	}
	while (!session.closed && session.handle.length > 0 && session.remoteCandidates.length > 0) {
		const candidate = session.remoteCandidates.shift() as ApiBody
		applyRtcSignal(session, JSON.stringify({ kind: 'candidate', ...candidate }))
	}
}

function handleRtcEvent(session: RtcSession, eventJson: string): void {
	if (rtcSession !== session || session.closed || socket !== session.socket || !inboundTextAllowed(eventJson)) return
	let event: ApiBody
	try { event = JSON.parse(eventJson) as ApiBody } catch (_) { return }
	if (event == null || typeof event !== 'object' || Array.isArray(event)) return
	const kind = fieldString(event, 'kind')
	if (kind === 'offer') {
		const payload = event.payload as ApiBody | null
		const sdp = payload != null ? fieldString(payload, 'sdp') : ''
		if (sdp.length === 0) { rtcFailure(session); return }
		if (session.offerSent) return
		session.offerSent = true
		sendRtcSignal(session, 'offer', { sdp: sdp })
		while (!session.closed && session.localCandidates.length > 0) {
			sendRtcSignal(session, 'candidate', session.localCandidates.shift() as ApiBody)
		}
		return
	}
	if (kind === 'candidate') {
		const candidate = rtcCandidate(event)
		if (candidate == null) return
		if (session.offerSent) sendRtcSignal(session, 'candidate', candidate)
		else if (session.localCandidates.length < MAX_RTC_CANDIDATES) session.localCandidates.push(candidate)
		else rtcFailure(session)
		return
	}
	if (kind === 'open') {
		if (!session.offerSent) { rtcFailure(session); return }
		// gwork-rtc 只在 DTLS + 可靠有序 DataChannel 可用后派发 open。
		session.dataChannelOpen = true
		clearTimeout(session.timer)
		session.timer = 0
		// 健康门槛：通道刚打开时状态是「未知」，此时**不押注 P2P**——业务请求先走
		// 中继（中继慢不到哪去），~1s 后的首个探针合格才把请求切到 P2P。
		// 旧实现（以及本方案的早期版本）在这里乐观置 true：蜂窝网下一条高 RTT 的
		// srflx 路径会让**首屏 replay 直接砸在慢路上**，用户等的就是这一下（最多 36s）。
		rtcScheduleProbe(session, RTC_PROBE_FIRST_MS)
		return
	}
	if (kind === 'close' || kind === 'error') { rtcFailure(session); return }
	if (kind === 'message' && session.dataChannelOpen) {
		const text = fieldString(event, 'text')
		if (text.length === 0) return
		// 探针回包：只结算 RTT，不当业务信封分发（pong 本来也没有业务含义）
		if (session.probeSentAt > 0 && rtcIsPongText(text)) {
			rtcProbeAnswered(session, Date.now() - session.probeSentAt)
			return
		}
		handleEnvelope(text, session.socket, false)
	}
}

function createRtcAfterReady(task: UniSocketTask, peerId: string, config: IceConfiguration | null): void {
	if (socket !== task || manualClose || peerId.length === 0 || config == null || config.expiresAt <= Date.now()) return
	// 记下这次 ready 下发的协商凭据：后台静默重协商要用同一份重新发 offer
	rtcPeerId = peerId
	rtcConfig = config
	const session: RtcSession = {
		socket: task,
		sessionId: 'rtc-' + REQ_ID_SUFFIX + '-' + (++rtcSequence).toString(36),
		peerId: peerId,
		handle: '',
		timer: 0,
		dataChannelOpen: false,
		closed: false,
		offerSent: false,
		answerSdp: '',
		answerApplied: false,
		localCandidates: [],
		remoteCandidates: [],
		// 未知即保守：探针合格前一律走中继（见 open 分支的注释）
		healthy: false,
		probeSentAt: 0,
		probeTimer: 0,
		probeWait: 0,
		probeStep: 0,
		probeFails: 0
	}
	rtcSession = session
	// 原生 rtcCreate 可能同步回调 offer/open，先启动整个协商超时。
	session.timer = setTimeout((): void => rtcFailure(session), RTC_OPEN_TIMEOUT_MS)
	try {
		const handle = nativeRtcCreate(JSON.stringify({ iceServers: config.iceServers }), (eventJson: string): void => handleRtcEvent(session, eventJson))
		if (session.closed || rtcSession !== session || socket !== task) {
			if (handle.length > 0) nativeRtcClose(handle)
			return
		}
		if (handle.length === 0) { rtcFailure(session); return }
		session.handle = handle
		flushRemoteRtcSignals(session)
	} catch (_) { rtcFailure(session) }
}

function stopHeartbeat(): void {
	if (heartbeatTimer !== 0) {
		clearInterval(heartbeatTimer)
		heartbeatTimer = 0
	}
}

function cancelReconnect(): void {
	if (reconnectTimer !== 0) {
		clearTimeout(reconnectTimer)
		reconnectTimer = 0
	}
}

/**
 * 【死链裁决 · 2026-12-11 用户报障「有运行中任务时切后台再切回来，运行中信息不再
 * 加载，只有顶部执行时间在持续活动」】
 *
 * 真因链：手机切后台期间系统会冻结 JS 定时器（心跳 25s / 活性看门狗 75s 一起停），
 * 回到前台时这条 socket 往往【已经死了但 onClose 永不回调】（NAT 超时 / 系统在后台
 * 悄悄关掉 socket / 中继侧早已把它摘掉）。而此前对「链路已死」只有两个发现渠道，
 * 且都有洞：
 *  1) 看门狗（75s 无入站）：只 `live.close()`，而半开连接上 close **不回调 onClose**，
 *     于是既不 notifyOffline 也不 scheduleReconnect —— 链路永久停在「ready 但已死」，
 *     之后的请求全部写进死 socket：send 成功、永远等不到 res。
 *  2) 请求超时（36s）：只 reject 调用方，**从不拆链**。调用方（useConversations 的
 *     catchUpFrames / replayFrom）拿到失败后退避重试，重试还是发往同一条死 socket
 *     —— 表现为「运行中信息不再加载」；而 UI 的批次计时靠本地 setInterval 照跳，
 *     正是用户看到的「只有上面的执行时间在持续活动」。
 *
 * 所以：任何一次「请求超时」或「看门狗判定无入站」都必须【主动拆掉这条 socket 并
 * 进入自愈】，绝不能只把错误抛给上层了事。幂等 GET 由调用方按既有纪律重试。
 *
 * 【只拆链，不重发】这里绝不替调用方重发任何帧：写请求可能已被设备受理。
 */
function dropDeadLink(reason: string): void {
	if (manualClose) return
	const dead: UniSocketTask | null = socket
	if (dead == null) return
	if (socket !== dead) return
	socket = null
	linkedDeviceId = ''
	linkState.value = 'disconnected'
	stopHeartbeat()
	cancelReviveProbe()
	closeRtcSession(dead)
	resetRtcNegotiation()
	// 这些帧都写进过（死）socket：对端可能已受理，一律 undelivered=false，
	// 非幂等写请求绝不会被重放（与 rejectAllPending 同口径）。
	rejectAllPending(reason, dead)
	try {
		dead.close({ code: 1000, complete: (): void => { } })
	} catch (_) { }
	// 曾经连上过、现在掉了：走离线通知 + 退避自愈（与 onClose 分支同口径）
	notifyOffline()
	scheduleReconnect()
}

/** 撤掉回前台探活窗口（连接易主/断开时必须调，否则它会误拆新连接或空转） */
function cancelReviveProbe(): void {
	reviveGen += 1
	if (reviveProbeTimer !== 0) {
		clearTimeout(reviveProbeTimer)
		reviveProbeTimer = 0
	}
}

/**
 * 这条 socket 上是否【还有别的在途请求】（不含刚超时的那个，它已被调用方移除）。
 *
 * 【为什么超时裁决必须以它为前提 · 2026-12-12 code review 修复】
 * 旧实现「任何一次请求 36s 超时就无条件拆链」。但请求超时与链路死亡不是一回事：
 * 内核跑长任务时单个 GET 完全可能超过 36s，而链路本身健康（心跳 pong 一直在回、
 * 其它请求正常往返）。此时无条件拆链会 ① 把健康链路拆掉重建 ② 连带 reject 同一条
 * 连接上其它**正常在途**的请求 ③ 触发离线提示与 resumed 闪动 —— 用户看到的是
 * 「跑着跑着提示离线、消息乱序/重复」，比不拆链更糟。
 *
 * 有别的在途请求还在飞 ⇒ 链路是通的（只是这个请求慢），只 reject 这一个，绝不拆链。
 */
function hasOtherInflight(owner: UniSocketTask): boolean {
	let found: boolean = false
	pending.forEach((entry: PendingEntry, _reqId: string): void => {
		if (entry.owner != null && entry.owner.socket === owner) found = true
	})
	return found
}

/**
 * 主动探活：发一个 ping，等 LINK_PROBE_MS，期间有**任何入站**即证明链路活着；
 * 零入站才判死拆链。
 *
 * 【为什么不能用墙钟时间差判死】后台冻结 JS 定时器时墙钟照走，任何
 * `Date.now() - lastInboundAt` 的判据都会把「后台时长」误当成「静默时长」，
 * 回前台必然误杀健康连接并连带 reject 在途请求。探活窗口是**事件驱动**的：
 * 冻结期间它根本没启动；启动后只有真的收不到 pong 才会裁决。
 *
 * 【绝不重发任何帧】这里只处理连接；只发协议层 ping。
 * 【代次保护】窗口内连接若已易主/已断开，立即作废，绝不误拆新连接。
 */
function probeLinkThenJudge(reason: string, onAlive?: () => void): void {
	const target: UniSocketTask | null = socket
	if (target == null) return
	// 已有探活在跑：让它裁决，不叠窗口
	if (reviveProbeTimer !== 0) return
	reviveGen += 1
	const gen: number = reviveGen
	// 水位用【计数器】而非时间戳：pong 与 ping 落在同一毫秒时时间戳比不出大小，
	// 会把一条刚刚证明存活的链路误判死亡
	const watermark: number = inboundSeq
	try {
		target.send({ data: '{"type":"ping"}', fail: (): void => { } })
	} catch (_) {
		// send 同步抛错＝这条 socket 确实不可用，直接裁决
		if (socket === target) dropDeadLink(reason)
		return
	}
	reviveProbeTimer = setTimeout((): void => {
		reviveProbeTimer = 0
		// 窗口内连接已易主/已断开：这次探活作废，绝不误拆新连接
		if (gen !== reviveGen || socket !== target) return
		if (inboundSeq > watermark) {
			// 有新入站：链路健康。计数清零，交给调用方补帧
			pingMisses = 0
			if (onAlive != null) onAlive()
			return
		}
		// 发了 ping 却零入站：这条 socket 已死
		dropDeadLink(reason)
	}, LINK_PROBE_MS)
}

/**
 * 清掉在途请求。owner 非空时只清这条 socket 发出的帧：force 重建/切换设备时
 * 绝不能连带 reject 新连接上刚发出的请求（旧实现是全局清空）。
 * 这里的帧都已写进过 socket，故一律标记 undelivered=false（对端可能已受理），
 * 非幂等写请求不会再被重放。
 */
function rejectAllPending(reason: string, owner: UniSocketTask | null = null): void {
	const dead: string[] = []
	pending.forEach((entry: PendingEntry, reqId: string): void => {
		if (owner != null && (entry.owner == null || entry.owner.socket !== owner)) return
		clearTimeout(entry.timer)
		entry.reject(linkFailure(reason, false, entry.owner != null ? entry.owner.kind : 'ws'))
		dead.push(reqId)
	})
	for (let i = 0; i < dead.length; i++) pending.delete(dead[i])
}

function notifyOffline(): void {
	degraded = true
	offlineHandlers.forEach((handler: OfflineHandler): void => {
		handler()
	})
}

function notifyResumed(): void {
	resumedHandlers.forEach((handler: ResumedHandler): void => {
		handler()
	})
}

/** 自愈目标：上层意图 > 最近成功 > 当前连接 */
function targetDevice(): string {
	if (intentDeviceId.length > 0) return intentDeviceId
	if (lastDeviceId.length > 0) return lastDeviceId
	return linkedDeviceId
}

/**
 * 断线自愈：非用户主动断开时按指数退避重建到同一设备。
 * 成功后的 onLinkResumed 由 connect 的 succeed() 统一发（覆盖「退避重建」与
 * 「有在途请求时的强制重建」两条路径），这里只负责重试节奏。
 * 不检查设备在线态（devices 列表可能滞后），连不上就继续退避即可。
 */
function scheduleReconnect(): void {
	if (manualClose) return
	const deviceId: string = targetDevice()
	if (deviceId.length === 0) return
	// 已有在途连接（别的路径正在重连）就不必再排：connect 内部单飞共享
	if (reconnectTimer !== 0) return
	const idx: number = reconnectAttempt < RECONNECT_BACKOFF_MS.length ? reconnectAttempt : RECONNECT_BACKOFF_MS.length - 1
	const delay: number = RECONNECT_BACKOFF_MS[idx]
	reconnectAttempt += 1
	reconnectTimer = setTimeout((): void => {
		reconnectTimer = 0
		// 期间用户可能已登出/切设备：认最新目标而不是闭包里的旧值
		if (manualClose || !gworkSignedIn().value) return
		const target: string = targetDevice()
		if (target.length === 0) return
		connect(target).then((): void => {
			// succeed() 已发过 onLinkResumed，这里不再重复
			reconnectAttempt = 0
		}, (): void => {
			// 一次失败可能是设备离线/网络抖动：继续退避，绝不放弃
			scheduleReconnect()
		})
	}, delay)
}

/**
 * 主动断开（切换设备/登出）：不触发离线通知、不触发自愈，调用方自己负责清态。
 * 【保留上层意图目标】旧实现连 lastDeviceId 一起清空，切换设备/清缓存后若还有
 * 在途请求，自愈会「无目标可回」而静默放弃——用户看到的是链路再不恢复。
 * 是否允许重连只由 manualClose 决定（登出时 gworkSignedIn 也为 false，双保险）。
 */
export function disconnect(): void {
	manualClose = true
	// 代次自增：所有在途 connect 闭包立即失效，不会再改状态/不会再 settle 到全局
	connectGen += 1
	cancelReconnect()
	reconnectAttempt = 0
	degraded = false
	stopHeartbeat()
	cancelReviveProbe()
	const rtcOwnerSocket = rtcSession != null ? rtcSession.socket : null
	closeRtcSession(rtcOwnerSocket)
	resetRtcNegotiation()
	rejectAllPending(t('link.disconnected'))
	// 【必须主动 settle 在途 connect】连接尚未 open 时多数平台不会回调 onClose，
	// 只把 connecting 置 null 会让返回的 Promise 永久 pending，上层
	// `await ensureConnected` 的发送/停止/选模型链路一起挂死
	// —— 用户看到的就是「点发送没有任何反应」。
	const pendingFail = connectingFail
	connectingFail = null
	if (pendingFail != null) pendingFail(t('link.disconnected'), true)
	connecting = null
	connectingDeviceId = ''
	const task = socket
	closeRtcSession(task)
	socket = null
	resetRtcNegotiation()
	linkedDeviceId = ''
	linkState.value = 'disconnected'
	if (task != null) {
		try {
			task.close({ code: 1000, complete: (): void => { } })
		} catch (_) {
			// 连接可能已被对端关闭，close 抛错无需处理
		}
	}
}

/**
 * 同步上层意图目标（useDevices 的 activeDeviceId）。切换设备必须先 disconnect()
 * 再调用本函数；request() 的透明重连以它为准，不会回到旧设备。
 */
export function setLinkTarget(deviceId: string): void {
	intentDeviceId = deviceId
}


/** 只允许回环主机使用明文 ws://：token 只能走 query（H5 无法设 WS header），
 * 对非回环主机降级成 ws:// 等于把会话凭据明文发到网络上。 */
function isLoopbackUrl(url: string): boolean {
	const m = /^ws:\/\/(\[[^\]]+\]|[^:/]+)/.exec(url)
	if (m == null) return false
	const host: string = m[1].replace(/^\[|\]$/g, '')
	return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

/** H5 走当前页面 origin + vite/网关代理前缀（与 REST 同一站点）；原生直连站点 */
function socketUrl(token: string, deviceId: string): string {
	const query: string = '/api/gwork/link?token=' + encodeURIComponent(token) + '&deviceId=' + encodeURIComponent(deviceId)
	let url: string = ''
	// #ifdef WEB
	const base: string = GWORK_BASES[gworkHostIndex() >= 0 ? gworkHostIndex() : 0]
	const scheme: string = location.protocol === 'https:' ? 'wss://' : 'ws://'
	url = scheme + location.host + base + query
	// #endif
	// #ifndef WEB
	const origin: string = gworkOrigin()
	url = origin.replace('https://', 'wss://').replace('http://', 'ws://') + query
	// #endif
	if (url.indexOf('ws://') === 0 && !isLoopbackUrl(url)) {
		// 绝不静默用明文发送会话 token：调用方按连接失败处理（提示检查站点配置）
		throw new Error('insecure ws:// for non-loopback host: ' + url.split('?')[0])
	}
	return url
}

/* ---------------- P2P 分片重组 ---------------- */
// 桌面端对 >12 KiB 的出站消息会切成 {"type":"rtc_chunk",id,part,parts,data}（p2p.rs 的
// encode_chunks）。移动端原先完全不认这个 type，>12 KiB 的 res/frame 经 P2P 下发后被
// 静默丢弃、请求只能等 36s 超时——这里补齐重组，重组后的完整文本再走正常 handleEnvelope。

type RtcChunkBuffer = { parts: number; received: Map<number, string>; bytes: number; at: number }
const rtcChunks: Map<string, RtcChunkBuffer> = new Map<string, RtcChunkBuffer>()
// 【上限必须与桌面端 p2p.rs 对齐】桌面 MAX_CHUNKS=8192、MAX_MESSAGE_BYTES=16 MiB、
// MAX_CHUNK_CHARS=2048。旧值 512 / 4 MiB 会让 1M 字符以上的大响应（内核大 res、
// 长会话 frame）在 P2P 上被静默丢弃，手机只能干等 36s 请求超时才回落中继。
const RTC_CHUNK_MAX_PARTS: number = 8192
const RTC_CHUNK_MAX_BYTES: number = 16 * 1024 * 1024
// 必须与桌面 p2p.rs 的 MAX_ID_BYTES/MAX_CHUNK_CHARS 对齐。
const RTC_CHUNK_MAX_ID_BYTES: number = 64
const RTC_CHUNK_MAX_DATA_CHARS: number = 2048
const RTC_CHUNK_TTL_MS: number = 30000
// 并发分片流上限：桌面端出站是单通道顺序写，实际同时只有 1~2 条；留 8 条既不误杀
// 又能把最坏内存（8 × 16 MiB）压住。
const RTC_CHUNK_MAX_STREAMS: number = 8

/** UTF-8 字节数。故意不依赖 TextEncoder：原生 UTS 运行时不保证提供它。 */
export function utf8ByteLength(text: string): number {
	let bytes: number = 0
	for (let i = 0; i < text.length; i++) {
		const code: number = text.charCodeAt(i)
		if (code < 0x80) bytes += 1
		else if (code < 0x800) bytes += 2
		else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next: number = text.charCodeAt(i + 1)
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4
				i += 1
			} else bytes += 3
		} else bytes += 3
	}
	return bytes
}

/** JS 的 length 统计 UTF-16 单元；桌面端 chars().count() 统计 Unicode 标量。 */
function rtcChunkCharCount(text: string): number {
	let count: number = 0
	for (let i = 0; i < text.length; i++) {
		const code: number = text.charCodeAt(i)
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next: number = text.charCodeAt(i + 1)
			if (next >= 0xdc00 && next <= 0xdfff) i += 1
		}
		count += 1
	}
	return count
}

/** 与桌面端 valid_id 对齐：非空、ASCII 字符集，且 UTF-8 字节数不超过 64。 */
function validRtcChunkId(id: string): boolean {
	if (id.length === 0 || utf8ByteLength(id) > RTC_CHUNK_MAX_ID_BYTES) return false
	for (let i = 0; i < id.length; i++) {
		const code: number = id.charCodeAt(i)
		if (!((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x2d || code === 0x5f)) return false
	}
	return true
}

/** P2P 入站分片无法重组时拆掉 RTC 会话，让在途请求立刻回落中继而不是等 36s 超时。 */
function failRtcFromChunk(sourceSocket: UniSocketTask | null, allowControl: boolean): void {
	if (allowControl || sourceSocket == null) return
	const session = rtcSession
	if (session == null || session.socket !== sourceSocket || session.closed) return
	rtcFailure(session)
}

function reassembleRtcChunk(env: ApiBody, sourceSocket: UniSocketTask | null, allowControl: boolean): void {
	const id = fieldString(env, 'id')
	const data = fieldString(env, 'data')
	const part = env.part
	const parts = env.parts
	if (!validRtcChunkId(id) || data.length === 0 || rtcChunkCharCount(data) > RTC_CHUNK_MAX_DATA_CHARS) {
		failRtcFromChunk(sourceSocket, allowControl)
		return
	}
	if (typeof part !== 'number' || typeof parts !== 'number' || Math.floor(part) !== part || Math.floor(parts) !== parts) {
		failRtcFromChunk(sourceSocket, allowControl)
		return
	}
	if (parts < 1 || parts > RTC_CHUNK_MAX_PARTS || part < 0 || part >= parts) {
		failRtcFromChunk(sourceSocket, allowControl)
		return
	}
	const now = Date.now()
	// 先清理过期条目，避免对端用分片把内存堆满。
	rtcChunks.forEach((buffer: RtcChunkBuffer, key: string): void => {
		if (now - buffer.at > RTC_CHUNK_TTL_MS) rtcChunks.delete(key)
	})
	if (!rtcChunks.has(id) && rtcChunks.size >= RTC_CHUNK_MAX_STREAMS) {
		failRtcFromChunk(sourceSocket, allowControl)
		return
	}
	let buffer: RtcChunkBuffer | null = rtcChunks.get(id) ?? null
	if (buffer == null) {
		buffer = { parts: parts, received: new Map<number, string>(), bytes: 0, at: now }
		rtcChunks.set(id, buffer)
	}
	// parts 前后不一致说明对端换了消息却复用 id，整条丢弃（不猜）。
	if (buffer.parts !== parts) { rtcChunks.delete(id); failRtcFromChunk(sourceSocket, allowControl); return }
	if (buffer.received.has(part)) return
	buffer.received.set(part, data)
	buffer.bytes += utf8ByteLength(data)
	// 只有接受到新的分片才刷新 TTL；重复分片不能延长恶意占用的生命周期。
	buffer.at = now
	if (buffer.bytes > RTC_CHUNK_MAX_BYTES) { rtcChunks.delete(id); failRtcFromChunk(sourceSocket, allowControl); return }
	if (buffer.received.size < buffer.parts) return
	rtcChunks.delete(id)
	let text = ''
	for (let i = 0; i < buffer.parts; i++) text += buffer.received.get(i) as string
	if (!inboundTextAllowed(text)) { failRtcFromChunk(sourceSocket, allowControl); return }
	handleEnvelope(text, sourceSocket, allowControl)
}

function handleEnvelope(text: string, sourceSocket: UniSocketTask | null = null, allowControl: boolean = true): void {
	if (!inboundTextAllowed(text)) return
	let env: ApiBody | null = null
	try {
		env = JSON.parse(text) as ApiBody
	} catch (_) {
		return
	}
	if (env == null || typeof env !== 'object') return
	const kind = fieldString(env, 'type')
	if (kind === 'pong') {
		// 中继（WSS）ping 的 RTT 实测：RTC 健康门槛的相对基线（中继好就走中继）。
		// 只认 WSS 上的 pong（allowControl）：RTC 通道上的 pong 在 handleRtcEvent 里
		// 就地结算，不会走到这里来污染中继基线。
		if (allowControl && wsPingSentAt > 0) {
			wsRttMs = Date.now() - wsPingSentAt
			wsPingSentAt = 0
		}
		return
	}
	if (kind === 'rtc_chunk') {
		reassembleRtcChunk(env, sourceSocket, allowControl)
		return
	}
	if (kind === 'rtc_error' && allowControl && sourceSocket != null) {
		// 后台拒绝/回收了这条会话（并发上限、10 分钟过期、重复 answer、非法候选）。
		// 不处理的话手机只能干等 RTC_OPEN_TIMEOUT_MS 才回落中继，且没有任何诊断信息。
		if (sourceSocket !== socket) return
		const session = rtcSession
		if (session == null || session.socket !== sourceSocket) return
		if (fieldString(env, 'sessionId') !== session.sessionId) return
		rtcFailure(session)
		return
	}
	if (kind === 'ready' && allowControl && sourceSocket != null) {
		if (sourceSocket !== socket) return
		const peerId = fieldString(env, 'peerId')
		if (peerId.length === 0) {
			closeRtcSession(sourceSocket)
			try { sourceSocket.close({ code: 1002, complete: (): void => { } }) } catch (_) { }
			return
		}
		const rtcReady = env.rtc as ApiBody | null
		if (rtcAttemptSocket === sourceSocket) return
		rtcAttemptSocket = sourceSocket
		// 新连接上的第一次 ready：这是全新的协商起点，重协商退避从头算
		rtcRenegStep = 0
		if (rtcReady == null || rtcReady.enabled !== true) closeRtcSession(sourceSocket)
		return
	}
	if (kind === 'rtc' && allowControl && sourceSocket != null) {
		if (sourceSocket !== socket) return
		const session = rtcSession
		if (session == null || session.socket !== sourceSocket || fieldString(env, 'sessionId') !== session.sessionId) return
		const signalKind = fieldString(env, 'kind')
		const payload = env.payload
		if (signalKind === 'answer' && payload != null && typeof payload === 'object') {
			const sdp = fieldString(payload as ApiBody, 'sdp')
			if (sdp.length > 0 && session.answerSdp.length === 0) {
				session.answerSdp = sdp
				if (session.handle.length > 0) flushRemoteRtcSignals(session)
			}
			return
		}
		if (signalKind === 'candidate' && payload != null && typeof payload === 'object') {
			const candidate = rtcCandidate(payload as ApiBody)
			if (candidate == null) return
			if (session.answerApplied) applyRtcSignal(session, JSON.stringify({ kind: 'candidate', ...candidate }))
			else if (session.remoteCandidates.length < MAX_RTC_CANDIDATES) session.remoteCandidates.push(candidate)
			else rtcFailure(session)
		}
		return
	}
	if (kind === 'res') {
		const reqId = fieldString(env, 'reqId')
		const entry = pending.get(reqId)
		if (entry == null) return
		if (sourceSocket != null && (entry.owner == null || entry.owner.socket !== sourceSocket)) return
		if (sourceSocket != null && allowControl && entry.owner?.kind !== 'ws') return
		if (sourceSocket != null && !allowControl && entry.owner?.kind !== 'rtc') return
		pending.delete(reqId)
		clearTimeout(entry.timer)
		const statusRaw = env.status
		const status: number = typeof statusRaw === 'number' ? statusRaw as number : 0
		// v1.4 §2.2：bodyGz 优先——设备端把大响应体 gzip 后放这里（body 置空），
		// 后台纯字节转发故本端直接可解。解压失败**不静默产出空 body**：
		// 那会让业务层看到「code=200 但没有 data」的诡异状态，必须 reject 让它重试。
		let bodyText: string = fieldString(env, 'body')
		// 【必须按「键是否存在」判定，而不是按值是否为 null】
		// 契约 §2.2：`bodyGz` **存在** ⇒ `body` 恒为空串，内容全在压缩体里。
		// 旧实现用 fieldString 取值，它对非字符串一律返回 ''，于是
		// `bodyGz: null / 123 / {}` 都会被当成「这条响应没压缩」，接着拿空 body
		// 继续走 → status=200 + body={} 被业务层当成内核成功响应（静默降级，
		// 用户看到「成功但没有数据」）。设备端从不发 bodyGz 键（None 时
		// skip_serializing_if 直接不出字段），所以「键存在」本身就是压缩声明，
		// 解析不出内容必须 reject 让上层重试。
		if (env.bodyGz !== undefined) {
			const gzRaw = env.bodyGz
			const inflated: string | null = typeof gzRaw === 'string' ? gunzipBase64ToText(gzRaw) : null
			if (inflated == null) {
				entry.reject(new Error(t('link.requestFailed')))
				return
			}
			bodyText = inflated
		}
		let body: ApiBody = {}
		if (bodyText.length > 0) {
			try {
				body = JSON.parse(bodyText) as ApiBody
			} catch (_) {
				body = {}
			}
		}
		// status!=200 也 resolve：502/403 等由业务层按内核信封 code 处理
		if (status !== 200 && body.code == null) {
			body = { code: status, description: 'link http ' + status.toString() }
		}
		entry.resolve(body)
		return
	}
	if (kind === 'frame') {
		const sessionId = fieldString(env, 'sessionId')
		const payload = env.payload
		if (payload == null || typeof payload !== 'object') return
		// §3.5 列表变更提示：不按 sessionId 订阅，先于会话帧分发。
		// 项目注册表变化的提示 sessionId 为空；会话级提示虽带 id 但手机未必订阅了它，
		// 走 frameHandlers 会查不到处理器而静默丢弃——这正是「电脑新建任务手机侧栏不刷新」的旧症状。
		if (fieldString(payload as ApiBody, 'type') === SESSION_LIST_CHANGED) {
			notifyListChanged(fieldString(payload as ApiBody, 'reason'))
			return
		}
		// §3.5 任务收尾通知：同样不按 sessionId 订阅。手机不在该会话页面时没有订阅它，
		// done 帧根本到不了——「任务完成后状态栏没有通知」的真因。此处先于会话帧分发，
		// 否则 frameHandlers 查不到处理器而静默丢弃。
		if (fieldString(payload as ApiBody, 'type') === TASK_FINISHED) {
			notifyTaskFinished(payload as ApiBody)
			return
		}
		if (sessionId.length === 0) return
		const handler = frameHandlers.get(sessionId)
		if (handler != null) handler(sessionId, payload as ApiBody)
		return
	}
	if (kind === 'device_offline' && allowControl) {
		// WSS 控制连接仍是链路状态真源；RTC 数据不能伪造设备离线状态。
		notifyOffline()
		return
	}
	// frame 原样进入既有业务分发（会话层按 eventSeq 去重）；pong 只算 WSS 活性。
}

/**
 * 连接目标设备；已连同一设备直接复用。同设备并发 connect 共享同一 Promise。
 * 切换设备请先 disconnect（useDevices.selectDevice 负责）。
 * force=true 时丢弃现有 socket 强制新建：用于「链路看似 ready 实则已死」的自愈
 * （例如 close 在途、或远端已断但 onClose 尚未回调）。
 */
export function connect(deviceId: string, force: boolean = false): Promise<void> {
	if (!force && linkState.value === 'ready' && socket != null && linkedDeviceId === deviceId) {
		return Promise.resolve()
	}
	// 未登录一律不建链：登出时 resetDevices 会 setLinkTarget('') + disconnect()，
	// 若此时还有在途请求在飞，透明重连会借 lastDeviceId 把链路重新拉起来（幽灵连接）。
	if (!gworkSignedIn().value) {
		return Promise.reject(linkFailure(t('link.disconnected'), true))
	}
	// 已有在途连接（单飞）：同目标一律共享——force 也共享，绝不叠加出第二条 socket，
	// 否则多个在途请求各自 force 重建会互相把对方的 socket 关掉（实测 3 个请求 → 3 条连接）。
	if (connecting != null) {
		if (connectingDeviceId === deviceId) return connecting
		// 目标不同（快速切设备）：旧闭包靠 connectGen 自行收尾，这里只让位。
		// 【不要调用 disconnect()】它会置 manualClose 并把并发在途请求一起 reject；
		// 切换设备的清态是 useDevices.selectDevice 的职责，不在这里顺手做。
		connectGen += 1
		// 旧的 fail 已随代次失效：解绑，避免 disconnect() 误 settle 到一个死闭包
		connectingFail = null
		connecting = null
		connectingDeviceId = ''
	}
	const gen: number = connectGen + 1
	connectGen = gen
	linkState.value = 'connecting'
	connectingDeviceId = deviceId
	// 显式 connect 就是用户/上层要连：解除主动断开标记并撤掉待执行的自愈，
	// 否则 disconnect() 里置位的 manualClose 会让本次连接的 onClose 不再自愈。
	manualClose = false
	cancelReconnect()
	lastDeviceId = deviceId
	// 只在链路层还不知道用户意图时采纳本次目标：意图的权威来源是 setLinkTarget
	// （useDevices 的 activeDeviceId）。无条件覆盖会让一个迟到的 connect(旧设备)
	// 把用户刚切过去的新设备意图踩掉，自愈又跑回旧设备。
	if (intentDeviceId.length === 0) intentDeviceId = deviceId
	// force 重建：先丢掉旧 socket（存在 close 在途/半开的情况），否则新 socket
	// 会被旧 socket 的 onClose 误伤（wasSocket 判定为 false 而不清理新连接状态）。
	// 在途请求按 owner 精确清理，只 reject 这条死 socket 发出的帧。
	if (force) {
		const stale = socket
		closeRtcSession(stale)
		resetRtcNegotiation()
		// 丢弃一条真实存在的旧连接＝链路刚从「可用」退化：置 degraded 让 succeed()
		// 在重建成功后补发 onLinkResumed。半开连接（onClose 迟迟不回调）从不触发
		// notifyOffline，若只靠 offline 置位，这条最常见的自愈路径就不会通知会话层，
		// 断线期间的回答也就不会 replay 续上。
		if (stale != null) degraded = true
		socket = null
		linkedDeviceId = ''
		stopHeartbeat()
		// 旧连接上的回前台探活窗口一并作废：它认的是旧 socket，绝不能去裁决新连接
		cancelReviveProbe()
		rejectAllPending(t('link.disconnected'), stale)
		if (stale != null) {
			try {
				stale.close({ code: 1000, complete: (): void => { } })
			} catch (_) { }
		}
	}
	connecting = new Promise<void>((resolve, reject) => {
		let settled: boolean = false
		let guardTimer: number = 0
		/** 本次 connect 创建的 socket（凭据阶段还是 null）；用于识别「已被替换」 */
		let myTask: UniSocketTask | null = null
		/**
		 * 收尾并 settle。任何分支都必须 settle（旧实现在「连接已被取代」时直接 return，
		 * Promise 永远 pending，上层 await ensureConnected 的发送/停止/选模型链路永久挂住，
		 * 用户看到的就是「点了发送没有任何反应」）。
		 * 已被取代时不碰全局状态（connecting/linkState/socket 都属于新连接）。
		 */
		const fail = (message: string, undelivered: boolean = false): void => {
			if (settled) return
			settled = true
			clearTimeout(guardTimer)
			if (connectingFail === fail) connectingFail = null
			// 本连接已被取代（代次变了 / socket 已易主）：只清自己这条 socket，
			// 绝不碰新连接的 socket 与全局限流状态（旧实现在这种情形直接 return，
			// 既不 settle 也不清 connecting）。
			const superseded: boolean = gen !== connectGen || (myTask != null && socket !== myTask)
			if (superseded) {
				const orphan = myTask
				myTask = null
				if (orphan != null) {
					closeRtcSession(orphan)
					try {
						orphan.close({ code: 1000, complete: (): void => { } })
					} catch (_) { }
				}
				reject(linkFailure(message, undelivered))
				return
			}
			connecting = null
			connectingDeviceId = ''
			linkState.value = 'disconnected'
			const task = socket
			socket = null
			closeRtcSession(task)
			resetRtcNegotiation()
			linkedDeviceId = ''
			if (task != null) {
				try {
					task.close({ code: 1000, complete: (): void => { } })
				} catch (_) { }
			}
			reject(linkFailure(message, undelivered))
			// 曾经建好过、现在重建失败（设备刚睡醒/网络还没回来）：继续退避重试，
			// 绝不停在 disconnected 等用户手动操作，否则就是「一直显示已断开」。
			// 首连失败（degraded=false）不自动重试：交给调用方提示，避免冷启动狂刷后台。
			if (degraded && !manualClose && gworkSignedIn().value) scheduleReconnect()
		}
		// 登记给 disconnect()：连接未 open 时平台可能不回调 onClose，必须由外部主动 settle
		connectingFail = fail
		const succeed = (): void => {
			if (settled) return
			settled = true
			clearTimeout(guardTimer)
			if (connectingFail === fail) connectingFail = null
			connecting = null
			connectingDeviceId = ''
			linkState.value = 'ready'
			// 【不要在这里把 reconnectAttempt 清零】设备真离线时后台先接受 WS、紧接着
			// device_offline + 4001 关链，一 open 就清零会退化成 1s 一轮的重连风暴。
			// 只有稳活 STABLE_MS 才算真恢复（见下）。
			// 【offline→ready 跃迁必须通知】旧实现只在退避定时器那一支 notifyResumed()，
			// 而最常见路径（发消息途中抖动 → request() 强制重建 → connect 成功）从不通知：
			// 会话层收不到 ⇒ 离线提示永不清、断线期间的回答不再 replay 补帧。
			// 统一收敛到 succeed()，两条自愈路径都覆盖；首连（degraded=false）不算恢复。
			// 【延迟一个宽限期再通知】设备真离线时后台先接受 WS、紧接着 device_offline +
			// 4001 关链：若 open 即通知，离线提示会「清掉→1s 后又出现」反复闪，
			// 且每次都会触发一次 resumeRunning 补帧。稳过 RESUMED_GRACE_MS 才认恢复。
			const mine: UniSocketTask | null = myTask
			if (degraded) {
				setTimeout((): void => {
					if (mine != null && socket === mine && linkState.value === 'ready' && degraded) {
						degraded = false
						notifyResumed()
					}
				}, RESUMED_GRACE_MS)
			}
			setTimeout((): void => {
				// 稳活判据：这条 socket 仍是在用连接且状态仍 ready，才清零退避计数
				if (mine != null && socket === mine && linkState.value === 'ready') reconnectAttempt = 0
			}, STABLE_MS)
			resolve()
		}
		ensureGworkHost().then((_idx: number): Promise<GworkSession> => {
			return ensureFresh()
		}).then((s: GworkSession): void => {
			// ICE 获取与 WSS 建连并行，避免登录后 REST 延迟丢失 ready；失败只降级 RTC。
			const icePromise = fetchIceCredentials(s)
			const iceConfigPromise: Promise<IceConfiguration | null> = icePromise.then((ice: IceConfiguration | null): IceConfiguration | null => ice)
			// 凭据阶段期间被 disconnect/切设备抢先：直接收尾，不留孤儿 socket
			if (gen !== connectGen) {
				fail(t('link.disconnected'), true)
				return
			}
			let url: string = ''
			try {
				url = socketUrl(s.accessToken, deviceId)
			} catch (err: any) {
				// 非回环主机被拒绝降级成明文 ws://：按连接失败收尾，
				// 绝不静默把会话 token 明文发出去。
				fail(err instanceof Error ? err.message : t('link.connectFailed'), true)
				return
			}
			const task: UniSocketTask = uni.connectSocket({
				url: url,
				// 回调统一走 task.onXxx；complete 仅为满足参数类型
				complete: (): void => { }
			})
			// 凭据阶段被 disconnect 抢先（切换设备/登出）：这条连接直接关掉，不留孤儿 socket。
			// 【必须 settle】见 fail() 注释。
			if (gen !== connectGen) {
				try {
					task.close({ code: 1000, complete: (): void => { } })
				} catch (_) { }
				fail(t('link.disconnected'), true)
				return
			}
			socket = task
			myTask = task
			linkedDeviceId = deviceId
			lastInboundAt = Date.now()
			guardTimer = setTimeout((): void => {
				fail(t('link.connectTimeout'), true)
			}, CONNECT_TIMEOUT_MS)
			task.onOpen((_res): void => {
				// 凭据阶段后、open 前被 disconnect 抢先：这条 socket 已易主，直接关掉
				if (socket !== task) {
					try {
						task.close({ code: 1000, complete: (): void => { } })
					} catch (_) { }
					return
				}
				// 后台连上即回 ready 信封，但 onOpen 已可收发；以 open 为准就绪
				lastInboundAt = Date.now()
				pingMisses = 0
				stopHeartbeat()
				heartbeatTimer = setInterval((): void => {
					const live = socket
					if (live == null) return
					// 活性看门狗：后台 60s 收不到帧就断连，而 onClose 在半开连接上
					// 可能长时间不触发（移动网络 NAT 超时/切网最典型）。
					// 【判据是「连续几跳零入站」的计数，不是墙钟时间差 · 2026-12-12 code review 修复】
					//  后台冻结 JS 定时器时墙钟照走、定时器不触发：任何 `Date.now() - lastInboundAt`
					//  的判据都会把「后台时长」误当「静默时长」，回前台必然误杀健康链路。
					//  计数天然冻结安全（冻结期间不涨），且任何入站立即清零（见 onMessage）。
					pingMisses += 1
					if (pingMisses > PING_MISS_LIMIT) {
						// 【必须走 dropDeadLink】半开连接上 close 常常永不回调 onClose：
						// 只 close 的话既不 notifyOffline 也不 scheduleReconnect，
						// 链路永久停在「ready 但已死」，后续请求全部写进死 socket。
						dropDeadLink(t('link.disconnected'))
						return
					}
					// 记下这次中继 ping 的发出时刻：pong 回来时算出的 RTT 是 RTC 健康门槛的
					// 相对基线（P2P 比中继还慢一倍就没必要走 P2P，见 rtcRttAccepted）
					wsPingSentAt = Date.now()
					try {
						live.send({ data: '{"type":"ping"}', fail: (): void => { } })
					} catch (_) { }
				}, HEARTBEAT_MS)
				succeed()
			})
			task.onMessage((res): void => {

				// 任何入站数据都算链路活着（后台的 pong / ready / res / frame）
				lastInboundAt = Date.now()
				// 入站计数器 +1：探活窗口靠它判定「窗口内有没有新入站」。
				// 用计数而不是时间戳——pong 与 ping 落在同一毫秒时时间戳比不出大小。
				inboundSeq += 1
				// 连续零入站计数立即清零：链路已证明存活，不得累积到判死
				pingMisses = 0
				// v1 只处理文本帧；ArrayBuffer（协议层 ping 等）忽略
				if (typeof res.data === 'string') {
					const raw = res.data as string
					handleEnvelope(raw, task, true)
					let ready: ApiBody | null = null
					try { ready = JSON.parse(raw) as ApiBody } catch (_) { }
					if (ready != null && ready.type === 'ready' && rtcAttemptSocket === task && rtcSession == null) {
						const peerId = fieldString(ready, 'peerId')
						const rtcReady = ready.rtc as ApiBody | null
						iceConfigPromise.then((ice: IceConfiguration | null): void => {
							if (socket !== task || rtcAttemptSocket !== task || rtcSession != null || ice == null || peerId.length === 0 || rtcReady == null || rtcReady.enabled !== true) return
							const config = rtcReady.ice != null ? parseIceConfiguration(rtcReady.ice) : ice
						if (config != null) createRtcAfterReady(task, peerId, config)
						})
					}
				}
			})
			task.onError((_err): void => {
				fail(t('link.connectFailed'))
			})
			task.onClose((_res): void => {
				const wasSocket = socket === task
				// 已被取代的 socket 关闭：只清它自己的在途帧，不碰新连接的状态
				if (!wasSocket) {
					closeRtcSession(task)
					rejectAllPending(t('link.disconnected'), task)
					return
				}
				stopHeartbeat()
				closeRtcSession(task)
				resetRtcNegotiation()
				socket = null
				linkedDeviceId = ''
				linkState.value = 'disconnected'
				rejectAllPending(t('link.disconnected'), task)
				if (!settled) {
					fail(t('link.connectFailed'))
					return
				}
				// 【自愈】非主动断开的关闭（网络抖动/后台 60s 判死/设备重连踢旧连接）
				// 必须自动重建并补帧。旧实现只 notifyOffline 就结束：链路一旦断过，
				// linkState 永久停在 disconnected，后续每次 request() 直接抛
				// 「设备连接已断开」，用户看到的就是「一直显示设备连接已断开」。
				// 重连成功后的 onLinkResumed 由 succeed() 统一发（不在这里发，
				// 否则「退避那一支也发」会重复通知）。
				notifyOffline()
				scheduleReconnect()
			})
		}, (err: any): void => {
			const msg: string = err instanceof Error ? err.message : t('link.connectFailed')
			// 凭据阶段失败＝帧还没进 socket，标记为「未投递」，写请求可以安全重试
			fail(msg, true)
		})
	})
	return connecting
}

/**
 * 【回前台复验 · 2026-12-11 同报障的第二道防线】
 *
 * App 退到后台时系统会冻结 JS 定时器：心跳与活性看门狗一起停摆，socket 在这期间
 * 死掉也【不会】有任何回调。于是回到前台的第一时间，链路层可能处于「状态 ready、
 * 实际已死」，而没有任何东西会去戳破它。
 *
 * 【判据必须是主动探活，绝不能用墙钟时间差 · 2026-12-12 code review 修复】
 * 旧实现是 `Date.now() - lastInboundAt > HEARTBEAT_MS` 就判死。**后台时长在这里被
 * 直接当成了静默时长**：用户只要在后台停留超过一个心跳周期（25s），回前台瞬间
 * 健康的 socket 就会被拆链重建，连带 reject 掉这条连接上所有在途请求、触发离线
 * 提示 —— 这本身就是一个「新引入的用户可见故障」，且恰好发生在用户切回来的那一刻。
 *
 * 改为事件驱动探活：发一个 ping，等 LINK_PROBE_MS；期间有**任何入站**即证明链路
 * 活着（什么都不做，业务层自己的补帧会跑）；零入站才判死并立即重建。
 *
 * 【绝不重发任何帧】这里只处理连接，不碰在途请求的语义。
 * 【不得叠连接】有在途 connect 时直接让位（connect 内部单飞）。
 */
export function reviveLink(): void {
	if (manualClose) return
	if (!gworkSignedIn().value) return
	const target: string = targetDevice()
	if (target.length === 0) return
	// 有在途 connect：它自己会收尾，这里只让位，绝不叠第二条 socket
	if (connecting != null) return
	const task: UniSocketTask | null = socket
	if (task != null && linkState.value === 'ready') {
		// 冻结期间计数没涨，链路可能是活的也可能是死的：只有探活能区分。
		// 判死后由 dropDeadLink 走离线通知 + 自愈，与看门狗同口径。
		probeLinkThenJudge(t('link.disconnected'))
		return
	}
	// disconnected / 退避中：撤掉退避定时器立即重连
	cancelReconnect()
	reconnectAttempt = 0
	connect(target, false).then((): void => { }, (): void => { scheduleReconnect() })
}

/** 发送前确保链路可用：同设备已连直接过，否则重连 */
export async function ensureConnected(deviceId: string): Promise<void> {
	if (deviceId.length === 0) throw new Error(t('chat.deviceRequired'))
	await connect(deviceId)
}

/* ---------------- 请求中转 ---------------- */

/**
 * 经后台中转内核 REST。query 不含 '?'（如 'root='）；body 为原始字符串
 * （form 或 json，contentType 决定）；cwd 传原始绝对路径（契约 §2.1：设备侧
 * 负责 percent-encode 一次转 X-Session-Cwd，移动端再编码会双重编码导致项目路由错）。
 * 调用前须 ensureConnected；返回内核信封 {code,data|description}。
 *
 * 重试纪律（评审 P0-2）：只有「帧确实没写进 socket」(undelivered) 或 GET（幂等）
 * 才自动重试一次。链路抖动时 onClose 会先 rejectAllPending，此时设备侧可能**已经受理**
 * 了 POST /web/chat/input；旧实现把它当「没发出去」在新连接上重发一次，第二次命中
 * 内核 data:"busy" 分支 → useConversations 走 rollbackOptimisticSend 把用户刚发的
 * 消息和 AI 占位一起撤掉，用户看到「消息发出后自己消失了」。
 */
export function request(method: 'GET' | 'POST', path: string, query: string = '', body: string = '', cwd: string = '', contentType: string = 'application/json'): Promise<ApiBody> {
	const idempotent: boolean = method === 'GET'
	/** 直接在当前 socket 上发一帧；要求调用时链路已 ready */
	const sendNow = (): Promise<ApiBody> => {
		const task = socket
		if (task == null || linkState.value !== 'ready') {
			return Promise.reject(linkFailure(t('link.disconnected'), true))
		}
		reqSeq += 1
		const reqId: string = 'm-' + reqSeq.toString() + '-' + REQ_ID_SUFFIX
		const envelope: ApiBody = {
			type: 'req',
			reqId: reqId,
			method: method,
			path: path,
			query: query,
			cwd: cwd,
			body: body,
			contentType: contentType,
			// v1.4 §2.2：声明本端能解 `bodyGz`。设备端**只在看到它时**才压缩，
			// 故旧版桌面端（不认识该字段）不会压缩、新版桌面端不会给旧手机压缩——
			// 两端版本差任意组合都安全。
			acceptGz: true
		}
		return new Promise<ApiBody>((resolve, reject) => {
			const timer: number = setTimeout((): void => {
				const stale: PendingEntry | undefined = pending.get(reqId)
				if (stale == null) return
				pending.delete(reqId)
				clearTimeout(stale.timer)
				// 【超时必须裁决链路，但不能误杀】帧已写进 socket 却 36s 没有回包，
				// 这条 socket 可能已死（半开 / 后台被系统掐断）—— 不裁决的话调用方的
				// 每一次重试都还是发往同一条死 socket，用户看到的就是「运行中信息不再
				// 加载，只有计时在跳」。
				//
				// 【2026-12-12 code review 修复：慢请求 ≠ 死链路】旧实现无条件
				// dropDeadLink。但内核跑长任务时单个 GET 完全可能超过 36s 而链路健康，
				// 无条件拆链会连带 reject 同连接上其它**正常在途**的请求、触发离线提示
				// 闪动 —— 比不拆链更糟。因此：
				//  1) 这条连接上还飞着别的请求 ⇒ 链路是通的，只 reject 这一个，绝不拆链；
				//  2) 否则主动探活（ping + 窗口）：有入站=链路活着，只 reject 这一个；
				//     零入站=链路真死，拆链自愈。
				if (stale.owner != null && stale.owner.socket === socket) {
					const owner: UniSocketTask = stale.owner.socket
					// 【RTC 超时只降级、不拆通道 · 2026-12】旧实现直接 closeRtcSession：通道
					// 一拆就再也不会协商（下一次 ready 要等整条 WSS 重连），只能一直走中继
					// 直到重开应用。现在只把这条 RTC 会话降级（后续请求走中继），通道留在
					// 后台继续探活——探到合格 RTT 就自动切回 P2P。
					if (stale.owner.kind === 'rtc') rtcDemote((stale.owner as RtcTransportOwner).session)
					else if (!hasOtherInflight(owner)) probeLinkThenJudge(t('link.disconnected'))
				}
				reject(new Error(t('link.requestTimeout')))
			}, REQUEST_TIMEOUT_MS)
			const entry: PendingEntry = { resolve: resolve, reject: reject, timer: timer, owner: { kind: 'ws', socket: task } }
			pending.set(reqId, entry)
			const text: string = JSON.stringify(envelope)
			const rtc = rtcSession
			// 健康门槛：只有「通道开着」不够，还要这条 P2P 路径当前测得合格（rtc.healthy）。
			// 不合格时同一份 envelope 走 WSS 中继（reqId / pending 语义完全不变）。
			if (rtc != null && rtc.socket === task && rtc.dataChannelOpen && rtc.healthy && !rtc.closed && rtc.handle.length > 0 && text.length <= RTC_DIRECT_MAX_CHARS) {
				const owner: RtcTransportOwner = { kind: 'rtc', socket: task, session: rtc, dispatching: true }
				entry.owner = owner
				let sent: boolean = false
				try { sent = nativeRtcSend(rtc.handle, text) } catch (_) { sent = false }
				owner.dispatching = false
				if (sent) return
				// 插件明确返回 false 才能安全降级：保持相同 envelope、reqId 和 pending entry。
				if (pending.get(reqId) !== entry) return
				entry.owner = { kind: 'ws', socket: task }
				rtcFailure(rtc)
			}
			try {
				task.send({
					data: text,
					fail: (): void => {
						const current = pending.get(reqId)
						if (current == null || current.owner == null || current.owner.kind !== 'ws') return
						pending.delete(reqId)
						clearTimeout(current.timer)
						// 只有 WSS 明确写失败才表示未投递；GET/写请求沿用旧重试纪律。
						reject(linkFailure(t('link.disconnected'), true, 'ws'))
					}
				})
			} catch (_) {
				const current = pending.get(reqId)
				if (current == null) return
				pending.delete(reqId)
				clearTimeout(timer)
				reject(linkFailure(t('link.disconnected'), true, 'ws'))
			}
		})
	}
	/** 透明重连到目标设备后发送 */
	const reconnectAndSend = (force: boolean): Promise<ApiBody> => {
		const target: string = targetDevice()
		if (target.length === 0) return Promise.reject(linkFailure(t('link.disconnected'), true))
		return connect(target, force).then((): Promise<ApiBody> => {
			return sendNow()
		}, (_err: any): never => {
			throw linkFailure(t('link.disconnected'), true)
		})
	}
	/** 可重试：幂等 GET，或对端确定未受理（undelivered） */
	const mayRetry = (err: any): boolean => {
		const msg: string = err instanceof Error ? err.message : ''
		if (msg !== t('link.disconnected')) return false
		return idempotent || isUndelivered(err)
	}
	if (socket != null && linkState.value === 'ready') {
		return sendNow().catch((err: any): Promise<ApiBody> => {
			// 半开连接 / close 在途：socket 已死但 onClose 还没回调，linkState 仍是 ready，
			// send 会立即失败。这时强制重建一次再发；只重试一次，绝不无限重试
			// （设备真离线时后台会回 502 信封，由业务层按内核码提示，而不是在这里吞掉）。
			if (!mayRetry(err)) throw err
			return reconnectAndSend(true)
		})
	}
	// 【自愈】链路未就绪（刚断/正在退避重连）：先透明重连到目标设备，成功即照常发送。
	// 旧实现此处直接 reject「设备连接已断开」，只要链路断过一次且用户没手动切设备，
	// 之后每次发送都会立刻失败——这正是「一直显示设备连接已断开」。
	return reconnectAndSend(false)
}

/** 内核信封 code 判定（code 类型不稳定，String 归一化） */
export function kernelOk(body: ApiBody): boolean {
	return String(body.code ?? '') === '200'
}

export function useLinkState(): Ref<LinkState> {
	return linkState
}
