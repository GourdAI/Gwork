import Foundation
import WebRTC

/// gwork-rtc iOS 原生引擎（UTS 原生混编，Swift 直调 WebRTC.framework）。
///
/// 与 Android（GworkRtcEngine.kt）/ 鸿蒙（index.uts）暴露**完全相同**的一组方法，
/// 因此 `gwork-p2p-session` 一份逻辑三端复用（PROTOCOL-V2-P2P §8.1）。
///
/// ## 线程纪律
/// WebRTC.framework 的回调在内部队列；事件统一 `DispatchQueue.main.async` 派发，
/// 因为 `__gworkRtcEmit` 最终调用 UTS/JS 代码，而 JS 运行时要求主线程。
///
/// ## 事件桥
/// 统一走 `globalThis.__gworkRtcEmit(kind, sessionId, payload)`（见 interface.uts）。
/// 事件桥 holder：Swift 无法直接访问 JS 全局对象，因此由 UTS 侧注入回调。
///
/// 与 Android/鸿蒙的 `globalThis.__gworkRtcEmit` 是**同一个** JS 函数，
/// 只是 iOS 多一层 holder 把 Swift 闭包接到它上面——三端对外行为一致。
public class GworkRtcEmitter {
	public static let shared = GworkRtcEmitter()
	private init() {}

	/// 由 UTS 侧 `installEmitter` 注入。
	public var handler: ((String, String, Any?) -> Void)?

	public func dispatch(_ kind: String, _ sessionId: String, _ payload: Any?) {
		guard let h = handler else { return }
		h(kind, sessionId, payload)
	}
}

public class GworkRtcEngine {
	private var pc: RTCPeerConnection?
	private var dc: RTCDataChannel?
	private let sessionId: String
	private let dcProtocol: String
	private var closed = false

	public init(sessionId: String, dcProtocol: String) {
		self.sessionId = sessionId
		self.dcProtocol = dcProtocol
	}

	/// 事件派发（主线程）。
	///
	/// 事件桥 `__gworkRtcEmit` 由 UTS 侧 gwork-p2p-factory 安装在 globalThis 上。
	/// Swift 混编下没有直接访问 JS 全局对象的语言级手段，故经一个弱引用 holder
	/// 由 UTS 侧在 create() 时注入（见 index.uts `installEmitter`）。
	private func emit(_ kind: String, _ payload: Any?) {
		let sid = sessionId
		DispatchQueue.main.async {
			GworkRtcEmitter.shared.dispatch(kind, sid, payload)
		}
	}

	/// 建 PeerConnection + DataChannel + 生成 offer。
	/// 返回 offer 的 SDP（已 setLocalDescription）。
	public func create(iceServersJson: String) throws -> String {
		let servers = GworkRtcEngine.parseIceServers(iceServersJson)
		let config = RTCConfiguration()
		config.iceServers = servers
		config.sdpSemantics = .unifiedPlan
		config.continualGatheringPolicy = .gatherContinually
		// 手机是 offerer/controlling，桌面是 answerer：统一用 aggressive nomination，
		// 洞打通后立刻提名，缩短建连时间。
		config.iceCandidatePoolSize = 2

		let constraints = RTCMediaConstraints(
			mandatoryConstraints: nil,
			optionalConstraints: ["DtlsSrtpKeyAgreement": kRTCMediaConstraintsValueTrue]
		)
		guard let factory = GworkRtcEngine.factory else {
			throw NSError(domain: "gwork-rtc", code: 1, userInfo: [NSLocalizedDescriptionKey: "factory unavailable"])
		}
		guard let pc = factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
			throw NSError(domain: "gwork-rtc", code: 2, userInfo: [NSLocalizedDescriptionKey: "peerConnection failed"])
		}
		self.pc = pc

		// 手机是 offerer：主动建 DataChannel（ordered + reliable，与桌面 write(false,..) 对齐）。
		let dcConfig = RTCDataChannelConfiguration()
		dcConfig.isOrdered = true
		// 不设 maxRetransmits/maxPacketLifeTime = 完全可靠。
		guard let dc = pc.dataChannel(forLabel: "gwork", configuration: dcConfig) else {
			throw NSError(domain: "gwork-rtc", code: 3, userInfo: [NSLocalizedDescriptionKey: "dataChannel failed"])
		}
		dc.delegate = self
		self.dc = dc

		// createOffer 异步：这里用信号量同步等待，UTS 侧拿到的是完整 offer。
		let sem = DispatchSemaphore(value: 0)
		var offerSdp = ""
		var failure = ""
		pc.offer(for: constraints) { sdp, error in
			guard let sdp = sdp, error == nil else {
				failure = error?.localizedDescription ?? "createOffer failed"
				sem.signal()
				return
			}
			pc.setLocalDescription(sdp) { err in
				if let err = err {
					failure = err.localizedDescription
				} else {
					offerSdp = sdp.sdp
				}
				sem.signal()
			}
		}
		// 10s 是本地 SDP 生成的充裕上限（正常 <100ms）。
		if sem.wait(timeout: .now() + 10) == .timedOut {
			throw NSError(domain: "gwork-rtc", code: 4, userInfo: [NSLocalizedDescriptionKey: "createOffer timed out"])
		}
		if !failure.isEmpty || offerSdp.isEmpty {
			throw NSError(domain: "gwork-rtc", code: 5, userInfo: [NSLocalizedDescriptionKey: failure])
		}
		return offerSdp
	}

	private static var _factory: RTCPeerConnectionFactory?
	private static var factoryInitFailed = false

	/// 懒初始化工厂；失败返回 nil → 上层回落中继。
	public static var factory: RTCPeerConnectionFactory? {
		if _factory != nil { return _factory }
		if factoryInitFailed { return nil }
		// WebRTC.framework 的全局初始化（老版本需要，新版本可选）。
		RTCInitializeSSL()
		_factory = RTCPeerConnectionFactory()
		if _factory == nil { factoryInitFailed = true }
		return _factory
	}

	/// 探测能力（设置页诊断）。
	public static func probe() -> Bool {
		return factory != nil
	}

	static func parseIceServers(_ json: String) -> [RTCIceServer] {
		guard let data = json.data(using: .utf8),
			let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
		else {
			return []
		}
		var out: [RTCIceServer] = []
		for item in arr {
			var urls: [String] = []
			if let u = item["urls"] as? [String] {
				urls = u
			} else if let u = item["urls"] as? String, !u.isEmpty {
				urls = [u]
			}
			if urls.isEmpty { continue }
			let username = item["username"] as? String ?? ""
			let credential = item["credential"] as? String ?? ""
			if username.isEmpty && credential.isEmpty {
				out.append(RTCIceServer(urlStrings: urls))
			} else {
				out.append(RTCIceServer(urlStrings: urls, username: username, credential: credential))
			}
		}
		return out
	}

	public func setAnswer(_ sdp: String) throws {
		guard let pc = pc else {
			throw NSError(domain: "gwork-rtc", code: 6, userInfo: [NSLocalizedDescriptionKey: "no peer connection"])
		}
		let desc = RTCSessionDescription(type: .answer, sdp: sdp)
		let sem = DispatchSemaphore(value: 0)
		var failure = ""
		pc.setRemoteDescription(desc) { err in
			if let err = err { failure = err.localizedDescription }
			sem.signal()
		}
		if sem.wait(timeout: .now() + 10) == .timedOut {
			throw NSError(domain: "gwork-rtc", code: 7, userInfo: [NSLocalizedDescriptionKey: "setRemoteDescription timed out"])
		}
		if !failure.isEmpty {
			throw NSError(domain: "gwork-rtc", code: 8, userInfo: [NSLocalizedDescriptionKey: failure])
		}
	}

	public func addCandidate(_ candidate: String) {
		let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
		if trimmed.isEmpty { return } // end-of-candidates
		// 本项目只有一条 application m-line，sdpMid/mLineIndex 固定 0。
		pc?.add(RTCIceCandidate(sdp: trimmed, sdpMLineIndex: 0, sdpMid: "0"))
	}

	public func send(_ text: String) -> Bool {
		guard let dc = dc, dc.readyState == .open else { return false }
		guard let data = text.data(using: .utf8) else { return false }
		return dc.sendData(RTCDataBuffer(data: data, isBinary: false))
	}

	public func bufferedAmount() -> UInt64 {
		return dc?.bufferedAmount ?? 0
	}

	public func close() {
		if closed { return }
		closed = true
		dc?.delegate = nil
		dc?.close()
		pc?.close()
		pc = nil
		dc = nil
	}
}

// MARK: - RTCPeerConnectionDelegate

extension GworkRtcEngine: RTCPeerConnectionDelegate {
	public func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
		// trickle：立刻经后台信令单播给桌面（§2.5）。
		let payload: [String: Any] = [
			"candidate": candidate.sdp,
			"sdpMid": candidate.sdpMid ?? "0",
			"sdpMLineIndex": candidate.sdpMLineIndex,
		]
		if let data = try? JSONSerialization.data(withJSONObject: payload),
			let text = String(data: data, encoding: .utf8)
		{
			emit("candidate", text)
		}
	}

	public func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {
		// gathering 完成 → 补发空 candidate 作为 end-of-candidates（§2.5），
		// 让桌面停止等待，而不是干等到超时。
		if newState == .complete {
			let payload: [String: Any] = ["candidate": "", "sdpMid": "0", "sdpMLineIndex": 0]
			if let data = try? JSONSerialization.data(withJSONObject: payload),
				let text = String(data: data, encoding: .utf8)
			{
				emit("candidate", text)
			}
		}
	}

	public func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
		if newState == .failed || newState == .closed {
			emit("close", nil)
		}
	}

	public func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
		// 手机是 offerer，DataChannel 由自己创建；桌面反向创建则忽略。
	}

	public func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
	public func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
	public func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
	public func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {}
	public func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
	public func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
}

// MARK: - RTCDataChannelDelegate

extension GworkRtcEngine: RTCDataChannelDelegate {
	public func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
		switch dataChannel.readyState {
		case .open:
			emit("open", nil)
		case .closed:
			if !closed { emit("close", nil) }
		default:
			break
		}
	}

	public func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
		// 契约：TS 侧只发字符串，因此只处理非二进制帧。
		if buffer.isBinary { return }
		guard let text = String(data: buffer.data, encoding: .utf8) else { return }
		emit("message", text)
	}

	public func dataChannel(_ dataChannel: RTCDataChannel, didChangeBufferedAmount amount: UInt64) {}
}
