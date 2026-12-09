/**
 * gwork-p2p-factory — 四端 WebRTC 工厂注册（PROTOCOL-V2-P2P §8.1）。
 *
 * ## 统一策略
 * - **APP 端（Android / iOS / 鸿蒙）**：统一走 `gwork-rtc` UTS 插件，它把
 *   libwebrtc 的 `RTCPeerConnection` + `RTCDataChannel` 封成同一组方法，
 *   三端 API 形状一致，因此**一份逻辑三端复用**。
 * - **WEB 端**：直接用浏览器原生 `RTCPeerConnection`（零插件）。
 * - **拿不到能力** → 不注册工厂 → `p2pSupported()===false` → 固定走中继。
 *   这是**运行时事实**，不是编译期把某端写死为不支持。
 *
 * ## 为什么必须用条件编译包一层
 * UTS 插件在 WEB 端不存在（`uni.requireNativePlugin` 在 H5 返回 null），
 * 而 `import` 一个不存在的原生模块会让 H5 构建失败。因此这里用
 * `/* #ifdef APP-PLUS *\/` 把原生分支隔离，WEB 分支只碰 `globalThis.RTCPeerConnection`。
 *
 * ## 关于鸿蒙
 * 原设计文档写「鸿蒙不实现 P2P、固定走中继」——已作废。
 * 鸿蒙有两条路：① ArkWeb 内嵌页（Chromium 支持 W3C RTCDataChannel）；
 * ② `@ohos/webrtc`（Google WebRTC 的 OpenHarmony 移植）。**采用 ②**：
 * 与 Android/iOS 同一套 API 形状，且不受坚盾守护模式禁用 WebRTC 的影响。
 * 若目标机器没装该模块，工厂注册失败 → 自动回落中继（运行时事实）。
 */

import type { RtcChannel, RtcEngine, RtcFactory } from '@/utils/gwork-p2p.ts'
import { DC_PROTOCOL } from '@/utils/gwork-p2p.ts'

/** 引擎回调（与 gwork-p2p.RtcCallbacks 同形，这里重复声明以免循环依赖）。 */
interface Cb {
	onSignal: (envelope: string) => void
	onOpen: () => void
	onText: (text: string) => void
	onClose: () => void
	onError: (message: string) => void
}

/** 把候选行包成信令信封（手机是 offerer，主动产出 offer/candidate）。 */
function candidateEnvelope(peerId: string, epoch: number, c: any): string {
	return JSON.stringify({
		type: 'p2p_candidate',
		peerId: peerId,
		epoch: epoch,
		candidate: typeof c.candidate === 'string' ? c.candidate : '',
		sdpMid: c.sdpMid == null ? '0' : String(c.sdpMid),
		sdpMLineIndex: typeof c.sdpMLineIndex === 'number' ? c.sdpMLineIndex : 0
	})
}

/* ============================ WEB 端（浏览器原生） ============================ */

/**
 * 浏览器实现：RTCPeerConnection + RTCDataChannel（ordered、reliable，
 * 与桌面 str0m 的 `write(false, ...)` 语义一致）。
 *
 * 返回 null 表示浏览器没有 WebRTC（如老 WebView / 小程序）→ 调用方降级中继。
 */
function webFactory(cb: Cb, iceServersJson: string, peerId: string, epoch: number): RtcEngine | null {
	const g: any = globalThis as any
	const PC = g.RTCPeerConnection
	if (typeof PC !== 'function') return null

	let ice: any[] = []
	try { ice = JSON.parse(iceServersJson) } catch (_) { ice = [] }

	let pc: any = null
	let dc: any = null
	let closed = false

	const send = (data: string): void => {
		if (dc == null || closed) throw new Error('datachannel not open')
		dc.send(data)
	}

	return {
		createOffer: (): Promise<string> => {
			return new Promise<string>((resolve, reject): void => {
				try {
					pc = new PC({ iceServers: ice })
					// 桌面是 answerer：手机主动建 DataChannel。
					dc = pc.createDataChannel('gwork', { ordered: true, protocol: DC_PROTOCOL })
					dc.onopen = (): void => { cb.onOpen() }
					dc.onmessage = (ev: any): void => {
						const d: any = ev.data
						if (typeof d === 'string') cb.onText(d)
					}
					dc.onclose = (): void => { cb.onClose() }
					dc.onerror = (): void => { cb.onError('datachannel error') }
					pc.onicecandidate = (ev: any): void => {
						if (ev.candidate != null) cb.onSignal(candidateEnvelope(peerId, epoch, ev.candidate))
					}
					pc.oniceconnectionstatechange = (): void => {
						const st: string = pc.iceConnectionState
						if (st === 'failed' || st === 'closed') cb.onClose()
					}
					pc.createOffer()
						.then((o: any): void => {
							pc.setLocalDescription(o).then((): void => {
								resolve(typeof o.sdp === 'string' ? o.sdp : '')
							}).catch((e: any): void => { reject(e) })
						})
						.catch((e: any): void => { reject(e) })
				} catch (e) {
					reject(e)
				}
			})
		},
		setAnswer: (sdp: string): Promise<void> => {
			return new Promise<void>((resolve, reject): void => {
				try {
					pc.setRemoteDescription({ type: 'answer', sdp: sdp })
						.then((): void => { resolve() })
						.catch((e: any): void => { reject(e) })
				} catch (e) {
					reject(e)
				}
			})
		},
		addCandidate: (c: string): void => {
			try { pc.addIceCandidate({ candidate: c, sdpMid: '0', sdpMLineIndex: 0 }).catch((): void => { }) } catch (_) { }
		},
		channel: (): RtcChannel | null => {
			if (dc == null) return null
			return {
				send: send,
				close: (): void => { try { dc.close() } catch (_) { } },
				bufferedAmount: (): number => (typeof dc.bufferedAmount === 'number' ? dc.bufferedAmount : 0)
			}
		},
		close: (): void => {
			closed = true
			try { if (dc != null) dc.close() } catch (_) { }
			try { if (pc != null) pc.close() } catch (_) { }
			dc = null
			pc = null
		}
	}
}

/* ============================ APP 端（Android / iOS / 鸿蒙） ============================ */

/**
 * 统一走 `gwork-rtc` UTS 插件。
 *
 * 插件契约（Android/iOS/鸿蒙三端同形）：
 * - `create(configJson, callbacksJson)` → 返回 sessionId；
 * - `setAnswer(sessionId, sdp)` / `addCandidate(sessionId, candidate)`；
 * - `send(sessionId, text)` / `close(sessionId)` / `bufferedAmount(sessionId)`；
 * - 事件经 `globalThis.__gworkRtcEmit(kind, sessionId, payload)` 回调。
 *
 * 插件缺失（未实现 / 未打进包 / 鸿蒙未装 @ohos/webrtc）→ 返回 null →
 * P2pSession 立刻 `fail('no factory')` 回落中继，**业务不受影响**。
 */
function nativeFactory(cb: Cb, iceServersJson: string, peerId: string, epoch: number): RtcEngine | null {
	let plugin: any = null
	try {
		// eslint-disable-next-line no-undef
		plugin = (typeof uni !== 'undefined' && typeof (uni as any).requireNativePlugin === 'function')
			? (uni as any).requireNativePlugin('gwork-rtc')
			: null
	} catch (_) {
		plugin = null
	}
	if (plugin == null || typeof plugin.create !== 'function') return null

	let sid: string = ''
	let closed = false

	// 事件桥：插件回调统一走这个全局函数，转成 RtcCallbacks。
	const g: any = globalThis as any
	g.__gworkRtcEmit = (kind: string, sessionId: string, payload: any): void => {
		if (sessionId !== sid || closed) return
		if (kind === 'open') cb.onOpen()
		else if (kind === 'message') { if (typeof payload === 'string') cb.onText(payload) }
		else if (kind === 'close') cb.onClose()
		else if (kind === 'error') cb.onError(typeof payload === 'string' ? payload : 'native error')
		else if (kind === 'candidate') cb.onSignal(candidateEnvelope(peerId, epoch, payload))
	}

	const guard = (p: any): any => {
		// 原生桥可能返回 Promise / thenable / 直接返回；统一包成 Promise。
		return Promise.resolve(p)
	}

	return {
		createOffer: (): Promise<string> => {
			return guard(plugin.create(iceServersJson, DC_PROTOCOL)).then((r: any): string => {
				// 插件直接返回 { sessionId, sdp }。
				sid = typeof r === 'string' ? r : String(r.sessionId ?? '')
				const sdp: string = typeof r === 'string' ? '' : String(r.sdp ?? '')
				if (sid.length === 0) throw new Error('native create returned no sessionId')
				return sdp
			})
		},
		setAnswer: (sdp: string): Promise<void> => {
			return guard(plugin.setAnswer(sid, sdp)).then((): void => { })
		},
		addCandidate: (c: string): void => {
			try { guard(plugin.addCandidate(sid, c)).catch((): void => { }) } catch (_) { }
		},
		channel: (): RtcChannel | null => {
			if (sid.length === 0) return null
			return {
				send: (data: string): void => { plugin.send(sid, data) },
				close: (): void => { try { plugin.close(sid) } catch (_) { } },
				bufferedAmount: (): number => {
					const v: any = plugin.bufferedAmount(sid)
					return typeof v === 'number' ? v : 0
				}
			}
		},
		close: (): void => {
			closed = true
			try { plugin.close(sid) } catch (_) { }
		}
	}
}

/**
 * 按当前运行平台选工厂并注册。
 *
 * @param install 由 gwork-p2p-session 提供的注册函数（避免循环依赖）
 * @param peerId  本次协商的 peerId（闭包捕获；工厂按 peer 创建，故每次协商重建）
 * @param epoch   本次协商代次
 */
export function installPlatformRtc(
	install: (f: RtcFactory | null) => void,
	peerId: string,
	epoch: number
): void {
	// WEB：浏览器原生。
	// #ifdef H5
	install((cb: any, ice: string): RtcEngine | null => webFactory(cb as Cb, ice, peerId, epoch))
	return
	// #endif

	// APP（Android / iOS / 鸿蒙）：统一 UTS 插件。
	// #ifdef APP-PLUS
	install((cb: any, ice: string): RtcEngine | null => nativeFactory(cb as Cb, ice, peerId, epoch))
	return
	// #endif

	// 其余平台（小程序等）：不注册 → 固定走中继。
	// #ifndef H5
	// #ifndef APP-PLUS
	install(null)
	// #endif
	// #endif
}

/** 平台名（设置页展示「P2P 直连」时的诊断信息）。 */
export function rtcPlatformName(): string {
	// #ifdef H5
	return 'web'
	// #endif
	// #ifdef APP-PLUS
	// 鸿蒙在 uni-app 里同样编译为 APP-PLUS，用 ua 兜底区分。
	try {
		// eslint-disable-next-line no-undef
		const sys: any = typeof uni !== 'undefined' ? (uni as any).getSystemInfoSync() : null
		if (sys != null && typeof sys.platform === 'string') return sys.platform
	} catch (_) { }
	return 'app'
	// #endif
	return 'unknown'
}

export const _internals = { webFactory, nativeFactory, candidateEnvelope }
