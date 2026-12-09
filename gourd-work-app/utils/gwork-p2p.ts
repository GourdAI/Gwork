/**
 * gwork-p2p — P2P 直连传输层（PROTOCOL-V2-P2P §3/§4/§5/§8）。
 *
 * ## 定位
 * 业务层（useConversations 等）**零改动**：它们只消费 gwork-link 的
 * request/onFrame/offFrame/ensureConnected/kernelOk/onSessionListChanged/
 * onTaskFinished/onDeviceOffline/onLinkResumed。本模块只负责
 * 「在后台中继之外，多提供一条可选的直连传输」，并把**业务信封原样**送进去。
 *
 * ## 三条硬纪律（违反即回归旧 bug）
 * 1. **在途请求绝不跨传输重放**：已写进某传输的非幂等 POST（尤其 /web/chat/input）
 *    在该传输断开时一律按「可能已受理」reject，只让**新**请求换传输。§5 铁律。
 * 2. **分片在 TS 层做**，不依赖插件能力：插件只提供「发一个 ≤64KB 字符串」的最小接口。
 * 3. **降级永远可用**：任何失败（不支持/协商失败/鉴权失败/判死）都只是回到 relay_only，
 *    业务功能不受损——P2P 是优化，不是前提。
 *
 * ## 平台落地（§8.1，2026-12 重新核实）
 * 四端**同等对待**，P2P 不是 Android 专属能力：
 * - WEB：浏览器原生 RTCPeerConnection / RTCDataChannel（零插件）；
 * - APP-ANDROID：经 `gwork-rtc` UTS 插件（Kotlin + libwebrtc AAR）；
 * - APP-IOS：经 `gwork-rtc` UTS 插件（Swift + WebRTC.framework）；
 * - APP-HARMONY：经 `gwork-rtc` UTS 插件（ArkTS + `@ohos/webrtc`，ohpm 仓库
 *   `CPF-ApplicationTPC/ohos_webrtc`）。**鸿蒙不是「固定走中继」**——原先协议文档
 *   写「鸿蒙能力未核实，按不实现处理」是错的：鸿蒙原生确实没有官方 WebRTC API，
 *   但有两条成熟路径——① ArkWeb 内嵌页面走 W3C 标准 RTCDataChannel；
 *   ② 移植好的 `@ohos/webrtc` 提供 RTCPeerConnection/RTCDataChannel。
 *   本项目取 ②（与 Android/iOS 同构，都是「原生 PeerConnection + DataChannel」）。
 *
 * 只有 `registerRtcFactory` 未被调用（平台没有可用实现）时才固定走中继——
 * 这是**运行时事实**，不是编译期按平台写死的排除。
 *
 * 本文件**刻意零依赖**（不 import 任何项目模块）：分片/重组/base64/UTF-8 都是
 * 纯函数，可被 HBuilderX 之外的 tsc/node 直接单测，不受 uni 运行时注入影响。
 */

/* ---------------- 契约常量（§3/§4） ---------------- */

/** DataChannel 的 protocol 字段，桌面据此拒绝非本协议连接（§3）。 */
export const DC_PROTOCOL: string = 'gwork-v2'
/** 单分片明文上限 64KB（§4）。 */
export const FRAG_PLAINTEXT_MAX: number = 64 * 1024
/** 同时重组条数上限（§4 内存守卫）。 */
export const MAX_REASSEMBLIES: number = 4
/** 重组占用内存合计上限 64MB（§4）。 */
export const MAX_REASSEMBLY_BYTES: number = 64 * 1024 * 1024
/** 连续 75s 无入站判死（§3.3，与 v1 看门狗同口径）。 */
export const IDLE_DEAD_MS: number = 75000
/** 信令等待 p2p_accept / p2p_answer 的超时（§5 状态机：超时 15s）。 */
export const SIGNAL_TIMEOUT_MS: number = 15000
/** relay_only 时的升级探测间隔：60s 起，指数退避到 5min 封顶（§5）。 */
export const PROBE_BASE_MS: number = 60000
export const PROBE_MAX_MS: number = 300000

/** 传输状态（§5）。UI 设置页据此显示「P2P 直连 / 中继转发」。 */
export type P2pState = 'relay_only' | 'signaling' | 'p2p_ready'

/* ---------------- WebRTC 能力抽象（§8.1） ---------------- */

/**
 * 平台无关的 DataChannel 最小接口。
 *
 * 刻意只暴露「建连 / 发一条 ≤64KB 文本 / 收文本 / 关闭 / bufferedAmount」，
 * 把 SDP 协商细节藏在各平台实现里——UTS 插件与浏览器 API 差异极大，
 * 接口越窄，两套实现越不容易漂移。
 */
export type RtcChannel = {
	send(data: string): void
	close(): void
	bufferedAmount(): number
}

export type RtcCallbacks = {
	/** SDP offer/answer 与 trickle candidate 都要经后台信令单播给桌面。 */
	onSignal(envelope: string): void
	onOpen(): void
	onText(text: string): void
	onClose(): void
	onError(message: string): void
}

export type RtcEngine = {
	createOffer(): Promise<string>
	setAnswer(sdp: string): Promise<void>
	addCandidate(candidate: string): void
	channel(): RtcChannel | null
	close(): void
}

/** 各平台实现必须提供的工厂；返回 null 表示该平台不支持 P2P（固定走中继）。 */
export type RtcFactory = (cb: RtcCallbacks, iceServers: string) => RtcEngine | null

let rtcFactory: RtcFactory | null = null

/** 由入口按平台注册实现（WEB 用原生 API，APP 用 UTS 插件；不注册＝不支持）。 */
export function registerRtcFactory(f: RtcFactory | null): void {
	rtcFactory = f
}

/** 当前平台是否具备 P2P 能力。 */
export function p2pSupported(): boolean {
	return rtcFactory != null
}

/* ---------------- 分片（§4） ---------------- */

let fragSeq: number = 0

/**
 * 把一条业务明文切成 ≤64KB 的分片信封。
 *
 * 分片在**加密之后**做（对密文分片），因此这里收到的是已封装的
 * `gwork_enc` JSON 字符串；把它按 UTF-8 字节切，base64 后放进 `d`。
 */
export function splitFragments(id: string, payload: string): string[] {
	const bytes: number[] = utf8Bytes(payload)
	const n: number = Math.max(1, Math.ceil(bytes.length / FRAG_PLAINTEXT_MAX))
	const out: string[] = []
	for (let i = 0; i < n; i++) {
		const start: number = i * FRAG_PLAINTEXT_MAX
		const end: number = Math.min((i + 1) * FRAG_PLAINTEXT_MAX, bytes.length)
		out.push(JSON.stringify({
			type: 'gwork_frag',
			id: id,
			i: i,
			n: n,
			d: base64Encode(bytes.slice(start, end))
		}))
	}
	return out
}

/** 分片重组器（§4 内存守卫：条数与字节双上限，超限即断链）。 */
export class Reassembler {
	private parts: Map<string, { n: number, slots: (number[] | null)[], got: number }> = new Map()
	private totalBytes: number = 0

	/**
	 * 喂入一片。返回完整负载，或 null（未收齐）。
	 * 抛错表示触发守卫/畸形，调用方必须断链。
	 */
	push(id: string, i: number, n: number, data: number[]): string | null {
		if (n <= 0 || n > 4096 || i < 0 || i >= n) throw new Error('bad fragment header')
		let e = this.parts.get(id)
		if (e == null) {
			if (this.parts.size >= MAX_REASSEMBLIES) throw new Error('too many reassemblies')
			const slots: (number[] | null)[] = []
			for (let k = 0; k < n; k++) slots.push(null)
			e = { n: n, slots: slots, got: 0 }
			this.parts.set(id, e)
		}
		if (e.n !== n) throw new Error('inconsistent fragment count')
		if (this.totalBytes + data.length > MAX_REASSEMBLY_BYTES) throw new Error('reassembly byte budget')
		if (e.slots[i] != null) throw new Error('duplicate fragment')
		e.slots[i] = data
		e.got += 1
		this.totalBytes += data.length
		if (e.got < n) return null
		this.parts.delete(id)
		const whole: number[] = []
		for (let k = 0; k < n; k++) {
			const s = e.slots[k]
			if (s == null) throw new Error('missing fragment')
			for (let j = 0; j < s.length; j++) whole.push(s[j])
		}
		return utf8Decode(whole)
	}
}

/* ---------------- 纯工具（无平台依赖，可单测） ---------------- */

export function utf8Bytes(s: string): number[] {
	const out: number[] = []
	for (let i = 0; i < s.length; i++) {
		let c: number = s.charCodeAt(i)
		if (c < 0x80) {
			out.push(c)
		} else if (c < 0x800) {
			out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
		} else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
			const c2: number = s.charCodeAt(i + 1)
			c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00)
			i++
			out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
		} else {
			out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
		}
	}
	return out
}

export function utf8Decode(bytes: number[]): string {
	let s: string = ''
	for (let i = 0; i < bytes.length;) {
		const b: number = bytes[i]
		let c: number = 0
		if (b < 0x80) { c = b; i += 1 }
		else if ((b & 0xe0) === 0xc0) { c = ((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f); i += 2 }
		else if ((b & 0xf0) === 0xe0) { c = ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f); i += 3 }
		else { c = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f); i += 4 }
		if (c > 0xffff) {
			c -= 0x10000
			s += String.fromCharCode(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff))
		} else {
			s += String.fromCharCode(c)
		}
	}
	return s
}

const B64: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function base64Encode(bytes: number[]): string {
	let out: string = ''
	for (let i = 0; i < bytes.length; i += 3) {
		const b0: number = bytes[i]
		const b1: number = i + 1 < bytes.length ? bytes[i + 1] : 0
		const b2: number = i + 2 < bytes.length ? bytes[i + 2] : 0
		out += B64.charAt(b0 >> 2)
		out += B64.charAt(((b0 & 3) << 4) | (b1 >> 4))
		out += (i + 1 < bytes.length) ? B64.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '='
		out += (i + 2 < bytes.length) ? B64.charAt(b2 & 63) : '='
	}
	return out
}

export function base64Decode(s: string): number[] {
	const clean: string = s.replace(/[^A-Za-z0-9+/]/g, '')
	const out: number[] = []
	for (let i = 0; i < clean.length; i += 4) {
		const c0: number = B64.indexOf(clean.charAt(i))
		const c1: number = B64.indexOf(clean.charAt(i + 1))
		const c2: number = i + 2 < clean.length ? B64.indexOf(clean.charAt(i + 2)) : -1
		const c3: number = i + 3 < clean.length ? B64.indexOf(clean.charAt(i + 3)) : -1
		out.push((c0 << 2) | (c1 >> 4))
		if (c2 >= 0) out.push(((c1 & 15) << 4) | (c2 >> 2))
		if (c3 >= 0) out.push(((c2 & 3) << 6) | c3)
	}
	return out
}

/** 生成 peerId（`peer-` + uuid8，§2.1）。同一 App 进程内稳定，重启换新。 */
export function newPeerId(): string {
	const hex: string = '0123456789abcdef'
	let s: string = ''
	for (let i = 0; i < 8; i++) s += hex.charAt(Math.floor(Math.random() * 16))
	return 'peer-' + s
}

/** 判断一段业务文本是否为 req（用于在途限流与重放纪律）。 */
export function isReqEnvelope(text: string): boolean {
	try {
		return (JSON.parse(text) as any).type === 'req'
	} catch (_) {
		return false
	}
}
