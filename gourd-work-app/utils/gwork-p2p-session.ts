/**
 * gwork-p2p-session — 移动端 P2P 协商与降级状态机（PROTOCOL-V2-P2P §5）。
 *
 * ## 定位
 * 业务层**零改动**。本模块只负责「在后台中继之外，多提供一条可选的直连传输」：
 * - 出站：给一条 v1 业务信封文本 → 加密 → 分片 → DataChannel；
 * - 入站：DataChannel 文本 → 重组 → 解密 → 原样交回 `onBusinessText`
 *   （调用方把它喂给**同一个** `handleEnvelope`，因此 res/frame 分发逻辑零改动）。
 *
 * ## 三条硬纪律
 * 1. **降级永远可用**：任何失败（不支持/协商失败/鉴权失败/判死）都只是回到
 *    `relay_only`，业务功能不受损。P2P 是优化，不是前提。
 * 2. **鉴权通过前不跑业务帧**：`p2p_auth_ok` 之前一律不下发也不接收业务信封。
 * 3. **不跨传输重放在途请求**：本模块只负责「把新帧写进直连」；是否重发由
 *    `gwork-link.request()` 的既有 undelivered 纪律决定，本模块不碰。
 *
 * ## 平台无关
 * 本文件不 import 任何 uni / 平台模块：WebRTC 能力经 `RtcFactory` 注入
 * （WEB 用浏览器原生 API，Android/iOS/鸿蒙用 `gwork-rtc` UTS 插件）。
 * 任何平台没注册工厂 → `p2pSupported()===false` → 固定走中继（运行时事实，
 * 不是编译期写死）。
 */

import {
	DC_PROTOCOL, IDLE_DEAD_MS, MAX_REASSEMBLIES, PROBE_BASE_MS, PROBE_MAX_MS,
	Reassembler, SIGNAL_TIMEOUT_MS, newPeerId, p2pSupported, registerRtcFactory,
	splitFragments
} from '@/utils/gwork-p2p.ts'
import type { P2pState, RtcChannel, RtcEngine, RtcFactory } from '@/utils/gwork-p2p.ts'
import { KeyPair, SessionKey, nowMs, randomSecure } from '@/utils/gwork-p2p-crypto.ts'

export { registerRtcFactory }
export type { P2pState, RtcFactory }

/** 业务信封文本的接收方（gwork-link 把它喂给 handleEnvelope）。 */
export type BusinessTextHandler = (text: string) => void
/** 把一条信令信封交给后台中继 socket 发送。 */
export type SignalSender = (envelope: string) => boolean
/** 状态变化通知（设置页据此显示「P2P 直连 / 中继转发」）。 */
export type StateHandler = (state: P2pState) => void

/** 单 peer 在途 req 上限（§1.2；与桌面 MAX_INFLIGHT_REQ 同值）。 */
const MAX_INFLIGHT_REQ: number = 32

export class P2pSession {
	private state: P2pState = 'relay_only'
	private peerId: string = ''
	private epoch: number = 0
	private deviceId: string = ''
	private kp: KeyPair | null = null
	private key: SessionKey | null = null
	private engine: RtcEngine | null = null
	private channel: RtcChannel | null = null
	private reassembler: Reassembler = new Reassembler()
	private txSeq: number = 0
	private rxSeq: number = 0
	private fragSeq: number = 0
	private authed: boolean = false
	private inflight: number = 0
	private lastInboundAt: number = 0
	private signalTimer: number = 0
	private probeTimer: number = 0
	private probeDelay: number = PROBE_BASE_MS
	private watchdog: number = 0
	private disposed: boolean = false

	private readonly sendSignal: SignalSender
	private readonly onBusinessText: BusinessTextHandler
	private readonly onState: StateHandler | null

	constructor(sendSignal: SignalSender, onBusinessText: BusinessTextHandler, onState: StateHandler | null = null) {
		this.sendSignal = sendSignal
		this.onBusinessText = onBusinessText
		this.onState = onState
	}

	/** 当前传输状态。 */
	getState(): P2pState { return this.state }

	/** 直连是否可用（业务帧可以走 P2P）。 */
	isReady(): boolean { return this.state === 'p2p_ready' && this.channel != null && this.authed }

	/* ---------------- 生命周期 ---------------- */

	/**
	 * 链路 ready 后调用：尝试一次升级（§5「每次链路 ready 后发 p2p_hello」）。
	 *
	 * 首次升级**同步**执行（不排 setTimeout）：调用方刚确认中继 ready，此刻
	 * 立刻发 hello 能把「中继已通 → 开始协商」的窗口压到最短；而且若排到
	 * 宏任务，调用方在 start() 之后同步做的任何断言/状态读取都看不到
	 * `signaling`。后续探测（失败退避）仍走定时器。
	 */
	start(deviceId: string): void {
		this.deviceId = deviceId
		this.disposed = false
		this.probeDelay = PROBE_BASE_MS
		this.cancelProbe()
		this.tryUpgrade()
	}

	/** 断开/切设备/退后台：立即降级并清理（§8.2「退后台主动降级」）。 */
	stop(): void {
		this.disposed = true
		this.teardown('stopped')
		this.cancelProbe()
		this.setState('relay_only')
	}

	private setState(s: P2pState): void {
		if (this.state === s) return
		this.state = s
		if (this.onState != null) {
			try { this.onState(s) } catch (_) { /* UI 回调异常不得影响链路 */ }
		}
	}

	private scheduleProbe(delay: number): void {
		this.cancelProbe()
		if (this.disposed) return
		this.probeTimer = setTimeout((): void => { this.tryUpgrade() }, delay) as unknown as number
	}

	private cancelProbe(): void {
		if (this.probeTimer !== 0) {
			clearTimeout(this.probeTimer)
			this.probeTimer = 0
		}
	}

	/* ---------------- 升级探测（§5） ---------------- */

	private tryUpgrade(): void {
		this.probeTimer = 0
		if (this.disposed) return
		// 已是直连：不主动降级，只被判死时降级（§5）。
		if (this.state === 'p2p_ready') return
		// 运行时能力：工厂未注册（平台无实现）→ 固定走中继。
		if (!p2pSupported()) return
		// 弱熵环境不建链：密钥协商必须有密码学随机源。
		if (!randomSecure()) return

		this.peerId = newPeerId()
		this.epoch += 1
		this.kp = new KeyPair()
		this.key = null
		this.authed = false
		this.txSeq = 0
		this.rxSeq = 0
		this.fragSeq = 0
		this.inflight = 0
		this.reassembler = new Reassembler()
		this.setState('signaling')

		const hello = JSON.stringify({
			type: 'p2p_hello',
			peerId: this.peerId,
			epoch: this.epoch,
			proto: 2,
			pk: this.kp.publicB64(),
			ts: nowMs()
		})
		if (!this.sendSignal(hello)) {
			this.fail('hello not sent')
			return
		}
		// §5：超时 15s 即回落。
		this.signalTimer = setTimeout((): void => {
			this.fail('signaling timeout')
		}, SIGNAL_TIMEOUT_MS) as unknown as number
	}

	/** 任何失败 → 回 relay_only，并按指数退避排下一次探测（§5）。 */
	private fail(reason: string): void {
		if (this.disposed) return
		this.teardown(reason)
		this.setState('relay_only')
		this.probeDelay = Math.min(this.probeDelay * 2, PROBE_MAX_MS)
		this.scheduleProbe(this.probeDelay)
	}

	private teardown(_reason: string): void {
		if (this.signalTimer !== 0) {
			clearTimeout(this.signalTimer)
			this.signalTimer = 0
		}
		if (this.watchdog !== 0) {
			clearInterval(this.watchdog)
			this.watchdog = 0
		}
		this.authed = false
		this.channel = null
		if (this.engine != null) {
			try { this.engine.close() } catch (_) { }
			this.engine = null
		}
		this.key = null
		this.kp = null
	}

	/* ---------------- 入站信令（来自后台中继 socket） ---------------- */

	/** 后台单播回来的 v2 信令。返回 true 表示已消费（调用方不要再当业务信封处理）。 */
	handleSignalEnvelope(text: string): boolean {
		let env: any = null
		try { env = JSON.parse(text) } catch (_) { return false }
		if (env == null || typeof env !== 'object') return false
		const kind: string = typeof env.type === 'string' ? env.type : ''
		if (kind !== 'p2p_accept' && kind !== 'p2p_reject' && kind !== 'p2p_answer' &&
			kind !== 'p2p_candidate' && kind !== 'p2p_close') {
			return false
		}
		// 陌生 peerId / 旧 epoch 一律丢弃（防串扰）。
		if (env.peerId !== this.peerId) return true
		if (typeof env.epoch === 'number' && env.epoch < this.epoch) return true

		if (kind === 'p2p_reject' || kind === 'p2p_close') {
			this.fail(kind + ':' + (typeof env.reason === 'string' ? env.reason : ''))
			return true
		}
		if (this.state !== 'signaling') return true

		if (kind === 'p2p_accept') {
			this.onAccept(typeof env.pk === 'string' ? env.pk : '', env.iceServers)
			return true
		}
		if (kind === 'p2p_answer') {
			const sdp: string = typeof env.sdp === 'string' ? env.sdp : ''
			if (sdp.length === 0 || this.engine == null) {
				this.fail('bad answer')
				return true
			}
			// 不直接 .catch()：UTS 原生插件可能返回「只有 then 的 thenable」
			// （没有 .catch），直接调 .catch 会 TypeError 把 App 带崩。
			this.settle(this.engine.setAnswer(sdp), 'setAnswer failed')
			return true
		}
		if (kind === 'p2p_candidate') {
			const c: string = typeof env.candidate === 'string' ? env.candidate : ''
			if (c.length > 0 && this.engine != null) this.engine.addCandidate(c)
			return true
		}
		return true
	}

	private onAccept(peerPkB64: string, iceServers: any): void {
		if (this.kp == null) { this.fail('no keypair'); return }
		const key: SessionKey | null = this.kp.deriveSessionKey(peerPkB64, this.peerId, this.deviceId)
		if (key == null) { this.fail('derive failed'); return }
		this.key = key

		const factory: RtcFactory | null = currentFactory()
		if (factory == null) { this.fail('no factory'); return }

		const engine: RtcEngine | null = factory({
			onSignal: (envelope: string): void => {
				// 引擎自己产出的 offer / candidate → 经后台单播给桌面。
				this.sendSignal(envelope)
			},
			onOpen: (): void => { this.onChannelOpen() },
			onText: (text: string): void => { this.onChannelText(text) },
			onClose: (): void => { this.fail('channel closed') },
			onError: (message: string): void => { this.fail('engine error: ' + message) }
		}, JSON.stringify(iceServers ?? []))
		if (engine == null) { this.fail('factory returned null'); return }
		this.engine = engine

		this.settle(engine.createOffer().then((sdp: string): void => {
			if (this.state !== 'signaling') return
			this.sendSignal(JSON.stringify({
				type: 'p2p_offer',
				peerId: this.peerId,
				epoch: this.epoch,
				sdp: sdp,
				sdpType: 'offer'
			}))
		}), 'createOffer failed')
	}

	/**
	 * 统一处理「可能成功、可能失败的引擎调用」。
	 *
	 * 不假设返回值是原生 Promise：UTS 原生插件（Android/iOS/鸿蒙）经桥接后
	 * 常见形状是「只有 then 的 thenable」，直接 `.catch()` 会 TypeError。
	 * 这里用 Promise.resolve 包一层，失败一律走 `fail()`（降级中继）。
	 */
	private settle(result: any, what: string): void {
		try {
			Promise.resolve(result).catch((): void => { this.fail(what) })
		} catch (_) {
			this.fail(what)
		}
	}

	/* ---------------- 数据面 ---------------- */

	private onChannelOpen(): void {
		if (this.signalTimer !== 0) {
			clearTimeout(this.signalTimer)
			this.signalTimer = 0
		}
		const ch: RtcChannel | null = this.engine != null ? this.engine.channel() : null
		if (ch == null) { this.fail('no channel'); return }
		this.channel = ch
		this.lastInboundAt = nowMs()
		// §3.1：首帧必须是 p2p_auth（明文 JSON，不加密）。
		const ts: number = nowMs()
		const mac: string = this.key != null ? this.key.authMac(this.peerId, this.deviceId, ts) : ''
		ch.send(JSON.stringify({ type: 'p2p_auth', peerId: this.peerId, ts: ts, mac: mac }))

		// §3.3 看门狗：75s 无入站判死（与 v1 同口径）。
		this.watchdog = setInterval((): void => {
			if (nowMs() - this.lastInboundAt > IDLE_DEAD_MS) this.fail('idle dead')
		}, 5000) as unknown as number
	}

	private onChannelText(text: string): void {
		this.lastInboundAt = nowMs()
		let env: any = null
		try { env = JSON.parse(text) } catch (_) { this.fail('malformed dc json'); return }
		if (env == null || typeof env !== 'object') { this.fail('malformed dc json'); return }
		const kind: string = typeof env.type === 'string' ? env.type : ''

		if (kind === 'p2p_auth_ok') {
			this.authed = true
			this.probeDelay = PROBE_BASE_MS
			this.setState('p2p_ready')
			return
		}
		if (kind === 'gwork_frag') {
			// §3.1：鉴权前的一切业务帧一律断链。
			if (!this.authed) { this.fail('business frame before auth'); return }
			let whole: string | null = null
			try {
				whole = this.reassembler.push(
					typeof env.id === 'string' ? env.id : '',
					typeof env.i === 'number' ? env.i : -1,
					typeof env.n === 'number' ? env.n : 0,
					decodeB64Fragment(typeof env.d === 'string' ? env.d : '')
				)
			} catch (_) {
				this.fail('reassembly guard')
				return
			}
			if (whole == null) return
			this.deliverWhole(whole)
			return
		}
		// 未知 type 丢弃（与 v1 同口径）。
	}

	private deliverWhole(whole: string): void {
		let env: any = null
		try { env = JSON.parse(whole) } catch (_) { this.fail('reassembled not json'); return }
		if (env == null || env.type !== 'gwork_enc') { this.fail('reassembled not gwork_enc'); return }
		const seq: number = typeof env.seq === 'number' ? env.seq : -1
		// §3.2：seq 严格连续；有序可靠通道上的空洞＝对端异常，断链。
		if (seq !== this.rxSeq) { this.fail('seq gap'); return }
		this.rxSeq = seq + 1
		if (this.key == null) { this.fail('no key'); return }
		const plain: number[] | null = this.key.open(
			this.peerId,
			typeof env.n === 'string' ? env.n : '',
			typeof env.c === 'string' ? env.c : ''
		)
		if (plain == null) { this.fail('decrypt failed'); return }
		// 解密成功 → 原样交给业务层（与中继同一条 handleEnvelope 路径）。
		try {
			this.onBusinessText(bytesToText(plain))
		} catch (_) { /* 业务层异常不得打断链路 */ }
	}

	/**
	 * 把一条 v1 业务信封写进直连。返回 false 表示「没写进去」（调用方按 undelivered
	 * 处理，与中继 socket 的 send fail 同口径）。
	 */
	send(text: string): boolean {
		if (!this.isReady() || this.key == null || this.channel == null) return false
		// §1.2：在途 req 限流（桌面侧也会再判一次，这里是纵深）。
		if (isReq(text) && this.inflight >= MAX_INFLIGHT_REQ) return false
		const env: string = this.key.seal(this.peerId, this.txSeq, textToBytes(text))
		this.txSeq += 1
		const id: string = 'f-' + this.fragSeq.toString()
		this.fragSeq += 1
		const frags: string[] = splitFragments(id, env)
		try {
			for (let i = 0; i < frags.length; i++) this.channel.send(frags[i])
		} catch (_) {
			return false
		}
		if (isReq(text)) this.inflight += 1
		return true
	}

	/** res 到达后归还一个在途额度（由 gwork-link 在 res 分发时调用）。 */
	releaseInflight(): void {
		if (this.inflight > 0) this.inflight -= 1
	}
}

/* ---------------- 与平台无关的纯工具（可单测） ---------------- */

function isReq(text: string): boolean {
	try { return (JSON.parse(text) as any).type === 'req' } catch (_) { return false }
}

function textToBytes(s: string): number[] {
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

function bytesToText(bytes: number[]): string {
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

function decodeB64Fragment(s: string): number[] {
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

/* ---------------- 工厂读取（gwork-p2p 的模块级状态，不导出 getter） ---------------- */

let cachedFactory: RtcFactory | null = null

/** 平台入口注册工厂时一并调用本函数（供 session 读取）。 */
export function installRtcFactory(f: RtcFactory | null): void {
	cachedFactory = f
	registerRtcFactory(f)
}

function currentFactory(): RtcFactory | null {
	return cachedFactory
}

export const _internals = {
	textToBytes, bytesToText, decodeB64Fragment, isReq, MAX_REASSEMBLIES, DC_PROTOCOL
}
