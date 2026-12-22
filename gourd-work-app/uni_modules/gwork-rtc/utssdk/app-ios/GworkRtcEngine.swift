import Foundation
import CoreFoundation
import WebRTC

/// iOS WebRTC engine for the gwork-v1 reliable, ordered DataChannel.
/// All engine/session state and all UTS callbacks are serialized on the main queue.
public final class GworkRtcEngine {
	private let factory: RTCPeerConnectionFactory
	private var sessions: [String: GworkRtcSession] = [:]

	public init() {
		// Initialize WebRTC SSL once for the process lifetime. The factory is used only
		// for peer connections and does not create any audio/video source or track.
		_ = RTCInitializeSSL()
		factory = RTCPeerConnectionFactory()
	}

	/// Create an offerer and return a handle immediately. Offer and ICE events are async.
	public func rtcCreate(optionsJson: String, onEvent: @escaping (String) -> Void) -> String {
		return onMainSync {
			let handle = "gwork-rtc-\(UUID().uuidString)"
			let session = GworkRtcSession(handle: handle, engine: self, onEvent: onEvent)
			sessions[handle] = session
			do {
				try session.start(optionsJson: optionsJson, factory: factory)
			} catch {
				session.failAndClose(code: "create-failed", detail: error.localizedDescription)
			}
			return handle
		}
	}

	/// Apply a remote SDP answer or candidate. Candidates received before the answer
	/// has been applied are queued by the session and drained after setRemoteDescription.
	public func rtcSignal(handle: String, signalJson: String) {
		onMainSync {
			guard let session = sessions[handle], !session.isClosed, !session.closeScheduled else { return }
			session.applySignal(signalJson)
		}
	}

	/// Returns true only when the channel is open and WebRTC accepts the sendData call.
	public func rtcSend(handle: String, text: String) -> Bool {
		return onMainSync {
			guard let session = sessions[handle], !session.isClosed, !session.closeScheduled else { return false }
			return session.send(text: text)
		}
	}

	/// Explicit close is silent and invalidates all queued/asynchronous callbacks.
	public func rtcClose(handle: String) {
		onMainSync {
			guard let session = sessions[handle] else { return }
			remove(session)
		}
	}

	fileprivate func isCurrent(_ session: GworkRtcSession) -> Bool {
		return sessions[session.handle] === session && !session.isClosed
	}

	fileprivate func remove(_ session: GworkRtcSession) {
		guard sessions[session.handle] === session else { return }
		sessions.removeValue(forKey: session.handle)
		session.closeSilently()
	}

	private func onMainSync<T>(_ block: () -> T) -> T {
		if Thread.isMainThread {
			return block()
		}
		return DispatchQueue.main.sync(execute: block)
	}
}

/// A session is also the ObjC delegate for its peer connection and data channel.
/// RTCPeerConnectionDelegate methods below intentionally do not create or attach media.
fileprivate final class GworkRtcSession: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
	/// answer 落地前最多缓存的远端候选数（与 Android GworkRtcSession 同值）。
	static let maxPendingCandidates = 256

	let handle: String
	weak var engine: GworkRtcEngine?
	var isClosed = false

	private var onEvent: ((String) -> Void)?
	private var peerConnection: RTCPeerConnection?
	private var dataChannel: RTCDataChannel?
	private var remoteDescriptionApplied = false
	private var remoteDescriptionInFlight = false
	private var pendingRemoteCandidates: [RTCIceCandidate] = []
	private var pendingLocalCandidates: [RTCIceCandidate] = []
	private var localOfferReady = false
	private var didEmitOpen = false
	fileprivate var closeScheduled = false
	private var terminalCallbackScheduled = false

	init(handle: String, engine: GworkRtcEngine, onEvent: @escaping (String) -> Void) {
		self.handle = handle
		self.engine = engine
		self.onEvent = onEvent
		super.init()
	}

	func start(optionsJson: String, factory: RTCPeerConnectionFactory) throws {
		let iceServers = try Self.parseIceServers(optionsJson)
		let configuration = RTCConfiguration()
		configuration.iceServers = iceServers
		configuration.sdpSemantics = .unifiedPlan
		let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)

		guard let connection = factory.peerConnection(with: configuration, constraints: constraints, delegate: self) else {
			throw Self.makeError("RTCPeerConnectionFactory could not create a peer connection")
		}
		peerConnection = connection

		let channelConfiguration = RTCDataChannelConfiguration()
		channelConfiguration.isOrdered = true
		channelConfiguration.isNegotiated = false
		guard let channel = connection.dataChannel(forLabel: "gwork-v1", configuration: channelConfiguration) else {
			throw Self.makeError("Could not create the gwork-v1 data channel")
		}
		dataChannel = channel
		channel.delegate = self

		let offerConstraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
		connection.offer(for: offerConstraints) { [weak self] description, error in
			DispatchQueue.main.async {
				guard let self = self, self.isCurrent else { return }
				if let error = error {
					self.failAndClose(code: "create-offer-failed", detail: error.localizedDescription)
					return
				}
				guard let description = description else {
					self.failAndClose(code: "create-offer-failed", detail: "WebRTC returned an empty offer")
					return
				}
				connection.setLocalDescription(description) { [weak self] error in
					DispatchQueue.main.async {
						guard let self = self, self.isCurrent else { return }
						if let error = error {
							self.failAndClose(code: "set-local-description-failed", detail: error.localizedDescription)
							return
						}
						self.emit(["kind": "offer", "payload": ["sdp": description.sdp]])
						self.localOfferReady = true
						self.flushLocalCandidates()
					}
				}
			}
		}
	}

	func applySignal(_ signalJson: String) {
		guard isCurrent, !closeScheduled else { return }
		guard let data = signalJson.data(using: .utf8) else {
			emitError(code: "invalid-signal", detail: "Signal is not valid UTF-8")
			return
		}
		guard let root = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any],
			let kind = root["kind"] as? String else {
			emitError(code: "invalid-signal", detail: "Signal must be a JSON object with a kind")
			return
		}
		let payload = root["payload"] as? [String: Any] ?? root

		switch kind {
		case "answer":
			guard let sdp = payload["sdp"] as? String, !sdp.isEmpty else {
				emitError(code: "invalid-signal", detail: "Answer payload must contain a non-empty sdp")
				return
			}
			// 重复 answer 静默忽略：setRemoteDescription 第二次必失败，旧实现把失败变成
			// failAndClose，链路层（gwork-link.ts）见到 error 就整条拆掉 P2P。与 Android/
			// Harmony 的 remoteDescriptionApplied/InFlight 守卫对齐。
			if remoteDescriptionApplied || remoteDescriptionInFlight { return }
			guard let connection = peerConnection else {
				failAndClose(code: "invalid-signal", detail: "The peer connection is unavailable")
				return
			}
			remoteDescriptionInFlight = true
			let answer = RTCSessionDescription(type: .answer, sdp: sdp)
			connection.setRemoteDescription(answer) { [weak self] error in
				DispatchQueue.main.async {
					guard let self = self, self.isCurrent else { return }
					self.remoteDescriptionInFlight = false
					if let error = error {
						self.failAndClose(code: "set-remote-description-failed", detail: error.localizedDescription)
						return
					}
					self.remoteDescriptionApplied = true
					let queued = self.pendingRemoteCandidates
					self.pendingRemoteCandidates.removeAll()
					for candidate in queued {
						self.addRemoteCandidate(candidate)
					}
				}
			}

		case "candidate":
			let candidatePayload = payload["payload"] as? [String: Any] ?? payload
			guard let candidateText = candidatePayload["candidate"] as? String, !candidateText.isEmpty else {
				emitError(code: "invalid-signal", detail: "Candidate signal must contain a non-empty candidate")
				return
			}
			let mid: String?
			if let value = candidatePayload["sdpMid"], !(value is NSNull) {
				guard let stringValue = value as? String else {
					emitError(code: "invalid-signal", detail: "Candidate sdpMid must be a string or null")
					return
				}
				mid = stringValue
			} else {
				mid = nil
			}
			let lineIndex: Int32
			if let value = candidatePayload["sdpMLineIndex"], !(value is NSNull) {
				guard let number = value as? NSNumber,
					CFGetTypeID(number) != CFBooleanGetTypeID() else {
					emitError(code: "invalid-signal", detail: "Candidate sdpMLineIndex must be a number or null")
					return
				}
				let parsedValue = number.doubleValue
				guard parsedValue.isFinite && parsedValue.rounded(.towardZero) == parsedValue &&
					parsedValue >= 0 && parsedValue <= Double(Int32.max) else {
					emitError(code: "invalid-signal", detail: "Candidate sdpMLineIndex must be an in-range integer")
					return
				}
				lineIndex = Int32(parsedValue)
			} else {
				lineIndex = 0
			}
			if mid == nil && candidatePayload["sdpMLineIndex"] == nil {
				emitError(code: "invalid-signal", detail: "Candidate must include sdpMid or sdpMLineIndex")
				return
			}
			let candidate = RTCIceCandidate(sdp: candidateText, sdpMLineIndex: lineIndex, sdpMid: mid)
			if remoteDescriptionApplied {
				addRemoteCandidate(candidate)
			} else {
				// 与 Android 的 MAX_PENDING_CANDIDATES 同口径：answer 落地前对端可以无限
				// 灌候选，这里必须封顶，否则一条乱序/恶意信令流就能把内存堆满。
				guard pendingRemoteCandidates.count < GworkRtcSession.maxPendingCandidates else {
					failAndClose(code: "too-many-ice-candidates", detail: "too many ICE candidates before the remote answer")
					return
				}
				pendingRemoteCandidates.append(candidate)
			}

		default:
			emitError(code: "invalid-signal", detail: "Unsupported signal kind: \(kind)")
		}
	}

	func send(text: String) -> Bool {
		guard isCurrent, let channel = dataChannel, channel.readyState == .open,
			let bytes = text.data(using: .utf8) else { return false }
		let buffer = RTCDataBuffer(data: bytes, isBinary: false)
		return channel.sendData(buffer)
	}

	func closeSilently() {
		guard !isClosed else { return }
		isClosed = true
		onEvent = nil
		pendingRemoteCandidates.removeAll()
		pendingLocalCandidates.removeAll()
		if let channel = dataChannel {
			channel.delegate = nil
			channel.close()
		}
		dataChannel = nil
		if let connection = peerConnection {
			connection.delegate = nil
			connection.close()
		}
		peerConnection = nil
		engine = nil
	}

	private var isCurrent: Bool {
		return !isClosed && (engine?.isCurrent(self) ?? false)
	}

	private func flushLocalCandidates() {
		guard isCurrent, !closeScheduled, localOfferReady else { return }
		let candidates = pendingLocalCandidates
		pendingLocalCandidates.removeAll()
		for candidate in candidates {
			emitLocalCandidate(candidate)
		}
	}

	private func emitLocalCandidate(_ candidate: RTCIceCandidate) {
		var event: [String: Any] = [
			"kind": "candidate",
			"candidate": candidate.sdp,
			"sdpMLineIndex": Int(candidate.sdpMLineIndex)
		]
		if let mid = candidate.sdpMid {
			event["sdpMid"] = mid
		} else {
			event["sdpMid"] = NSNull()
		}
		emit(event)
	}

	private func addRemoteCandidate(_ candidate: RTCIceCandidate) {
		guard isCurrent, let connection = peerConnection else { return }
		// 【单条候选被拒绝绝不能拆会话】WebRTC 对重复候选 / ufrag 不匹配的旧代候选会让
		// add(_:) 回调一个 error，但其余候选往往仍能打通。旧实现一报错就 failAndClose，
		// 链路层（gwork-link.ts）见到 error 会整条拆掉 P2P —— 一条无关候选就能把刚建好的
		// 通道打掉。这里只丢这一条并记日志，真正的失败由 ICE 超时（链路层 15s 回落中继）裁决。
		connection.add(candidate) { error in
			guard let error = error else { return }
			NSLog("[gwork-rtc] rejected an ICE candidate: %@", error.localizedDescription)
		}
	}

	private func emit(_ event: [String: Any], allowClosing: Bool = false) {
		guard isCurrent, (!terminalCallbackScheduled || allowClosing),
			allowClosing || !closeScheduled else { return }
		let json: String
		do {
			let data = try JSONSerialization.data(withJSONObject: event, options: [])
			guard let value = String(data: data, encoding: .utf8) else {
				emitError(code: "event-serialization-failed", detail: "Could not encode event as UTF-8 JSON")
				return
			}
			json = value
		} catch {
			emitError(code: "event-serialization-failed", detail: error.localizedDescription)
			return
		}
		DispatchQueue.main.async { [weak self] in
			guard let self = self, self.isCurrent,
				(allowClosing || !self.terminalCallbackScheduled),
				allowClosing || !self.closeScheduled else { return }
			self.onEvent?(json)
			if allowClosing {
				self.engine?.remove(self)
			}
		}
	}

	private func emitError(code: String, detail: String) {
		failAndClose(code: code, detail: detail)
	}

	fileprivate func failAndClose(code: String, detail: String) {
		guard isCurrent, !closeScheduled else { return }
		// Reject new state/events immediately; the terminal callbacks remove the map entry
		// after the LAST delivery. Explicit close can cancel it by removing first.
		closeScheduled = true
		terminalCallbackScheduled = true
		// Android 与 Harmony 的终态都是 error + close 两条事件；iOS 原来只发 error，
		// 任何按 close 收敛的逻辑在 iOS 上都会漏。这里补齐，并保证只有最后一条（close）
		// 摘掉 map entry，避免重复 remove。
		emitTerminal(["kind": "error", "code": code, "detail": detail], removeAfterDelivery: false)
		emitTerminal(["kind": "close"], removeAfterDelivery: true)
	}

	/// 终态事件专用：绕过 closeScheduled/terminalCallbackScheduled 栅栏（终态本身就是
	/// 要在栅栏之后送达的那一条），并由调用方决定是否在投递后摘掉 map entry。
	private func emitTerminal(_ event: [String: Any], removeAfterDelivery: Bool) {
		guard isCurrent else { return }
		guard let data = try? JSONSerialization.data(withJSONObject: event, options: []),
			let json = String(data: data, encoding: .utf8) else { return }
		DispatchQueue.main.async { [weak self] in
			guard let self = self, self.isCurrent else { return }
			self.onEvent?(json)
			if removeAfterDelivery {
				self.engine?.remove(self)
			}
		}
	}

	private static func parseIceServers(_ optionsJson: String) throws -> [RTCIceServer] {
		guard let data = optionsJson.data(using: .utf8),
			let root = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any],
			let rawServers = root["iceServers"] as? [[String: Any]], !rawServers.isEmpty else {
			throw makeError("optionsJson must contain a non-empty iceServers array")
		}
		var result: [RTCIceServer] = []
		for raw in rawServers {
			let urls: [String]
			if let singleURL = raw["urls"] as? String, !singleURL.isEmpty {
				urls = [singleURL]
			} else if let urlArray = raw["urls"] as? [String], !urlArray.isEmpty, urlArray.allSatisfy({ !$0.isEmpty }) {
				urls = urlArray
			} else {
				throw makeError("Each ICE server must contain non-empty urls")
			}
			let username = raw["username"] as? String
			let credential = raw["credential"] as? String
			result.append(RTCIceServer(urlStrings: urls, username: username, credential: credential))
		}
		return result
	}

	private static func makeError(_ detail: String) -> NSError {
		return NSError(domain: "GworkRtcEngine", code: 1, userInfo: [NSLocalizedDescriptionKey: detail])
	}

	// MARK: RTCPeerConnectionDelegate (required Objective-C delegate selectors)

	func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}

	func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}

	func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}

	func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}

	func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
		DispatchQueue.main.async { [weak self] in
			guard let self = self, self.isCurrent, !self.closeScheduled else { return }
			if newState == .failed {
				self.failAndClose(code: "peer-connection-failed", detail: "ICE connection failed")
			} else if newState == .closed {
				self.closeScheduled = true
				self.terminalCallbackScheduled = true
				self.emit(["kind": "close"], allowClosing: true)
			}
		}
	}

	func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}

	func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
		DispatchQueue.main.async { [weak self] in
			guard let self = self, self.isCurrent, !self.closeScheduled else { return }
			if self.localOfferReady {
				self.emitLocalCandidate(candidate)
			} else {
				// 与 Android 同口径封顶：offer 落地前本地候选缓存超量说明状态异常。
				guard self.pendingLocalCandidates.count < GworkRtcSession.maxPendingCandidates else {
					self.failAndClose(code: "too-many-ice-candidates", detail: "too many ICE candidates before the local offer")
					return
				}
				self.pendingLocalCandidates.append(candidate)
			}
		}
	}

	func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}

	func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
		DispatchQueue.main.async { [weak self] in
			guard let self = self, self.isCurrent, !self.closeScheduled, dataChannel.label == "gwork-v1" else { return }
			self.dataChannel = dataChannel
			dataChannel.delegate = self
			self.announceOpenIfNeeded(dataChannel)
		}
	}

	// MARK: RTCDataChannelDelegate

	func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
		DispatchQueue.main.async { [weak self] in
			guard let self = self, self.isCurrent, !self.closeScheduled,
				let activeChannel = self.dataChannel, activeChannel === dataChannel else { return }
			switch dataChannel.readyState {
			case .open:
				self.announceOpenIfNeeded(dataChannel)
			case .closed:
				self.closeScheduled = true
				self.terminalCallbackScheduled = true
				self.emit(["kind": "close"], allowClosing: true)
			default:
				break
			}
		}
	}

	func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
		DispatchQueue.main.async { [weak self] in
			guard let self = self, self.isCurrent, !self.closeScheduled,
				let activeChannel = self.dataChannel, activeChannel === dataChannel else { return }
			guard !buffer.isBinary else {
				self.failAndClose(code: "binary-message-unsupported", detail: "gwork-v1 accepts UTF-8 text messages only")
				return
			}
			guard let text = String(data: buffer.data, encoding: .utf8) else {
				self.failAndClose(code: "invalid-message-encoding", detail: "Received DataChannel message is not valid UTF-8")
				return
			}
			self.emit(["kind": "message", "text": text])
		}
	}

	func dataChannel(_ dataChannel: RTCDataChannel, didChangeBufferedAmount amount: UInt64) {}

	private func announceOpenIfNeeded(_ channel: RTCDataChannel) {
		guard !didEmitOpen, channel.readyState == .open else { return }
		didEmitOpen = true
		emit(["kind": "open"])
	}
}
