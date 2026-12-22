package uts.sdk.modules.gworkRtc

// Required Gradle artifact: io.github.webrtc-sdk:android:125.6422.07
import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.UUID
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask

/**
 * Android WebRTC session manager for the reliable, ordered gwork-v1 DataChannel.
 * All state, native operations and UTS callbacks are serialized on the main thread.
 */
object GworkRtcSession {
	private const val MAX_PENDING_CANDIDATES = 256
	private val main = Handler(Looper.getMainLooper())
	private val sessions = HashMap<String, Session>()
	private var generationSequence = 0L
	private var factory: PeerConnectionFactory? = null
	private var factoryInitialized = false

	private class Session(
		val handle: String,
		val generation: Long,
		var onEvent: ((String) -> Unit)?
	) {
		@Volatile var closed = false
		var terminal = false
		var localOfferReady = false
		var remoteDescriptionApplied = false
		var remoteDescriptionInFlight = false
		var didEmitOpen = false
		var peerConnection: PeerConnection? = null
		var dataChannel: DataChannel? = null
		// 远端 SDP 每条 m-line 的 a=mid，按 m-line 顺序。用于给「只带 sdpMLineIndex」
		// 的远端候选补 sdpMid —— 移动端 addIceCandidate 传 null mid 会 native abort。
		var remoteMids: List<String> = emptyList()
		val pendingLocalCandidates = ArrayList<IceCandidate>()
		// 远端候选入队时先保留原样的 (mid?, sdpMLineIndex, sdp)，等 answer 应用后再补 mid。
		val pendingRemoteCandidates = ArrayList<RemoteCandidateInput>()
	}

	/** 对端下发的原始候选。mid 可能是 null（老版本桌面端只发 sdpMLineIndex）。 */
	private data class RemoteCandidateInput(
		val mid: String?,
		val lineIndex: Int,
		val sdp: String
	)

	private data class IceServerInput(
		val urls: List<String>,
		val username: String,
		val credential: String
	)

	/** Run synchronously on main so rtcClose is a callback barrier and rtcSend reports the actual send result. */
	private fun <T> onMainSync(block: () -> T): T {
		if (Looper.myLooper() == Looper.getMainLooper()) return block()
		val task = FutureTask<T> { block() }
		if (!main.post(task)) throw IllegalStateException("main thread handler is unavailable")
		var interrupted = false
		try {
			while (true) {
				try {
					return task.get()
				} catch (_: InterruptedException) {
					// Preserve synchronous close/send semantics rather than abandoning queued main-thread work.
					interrupted = true
				} catch (error: ExecutionException) {
					throw (error.cause ?: error)
				}
			}
		} finally {
			if (interrupted) Thread.currentThread().interrupt()
		}
	}

	private fun isCurrent(session: Session, generation: Long = session.generation): Boolean {
		synchronized(sessions) {
			return !session.closed && session.generation == generation && sessions[session.handle] === session
		}
	}

	/** Immediately closes the callback gate from any thread; mutable WebRTC state is cleared on main. */
	private fun invalidate(session: Session) {
		session.closed = true
		synchronized(sessions) {
			if (sessions[session.handle] === session) sessions.remove(session.handle)
		}
	}

	private fun nextGeneration(): Long = synchronized(sessions) {
		generationSequence += 1L
		generationSequence
	}

	@JvmStatic
	fun rtcCreate(context: Context?, optionsJson: String, onEvent: (String) -> Unit): String {
		val handle = UUID.randomUUID().toString()
		val generation = nextGeneration()
		val session = Session(handle, generation, onEvent)
		synchronized(sessions) { sessions[handle] = session }
		try {
			onMainSync {
				if (!isCurrent(session, generation)) return@onMainSync
				try {
					val appContext = context?.applicationContext
						?: throw IllegalStateException("application context is unavailable")
					val servers = parseIceServers(optionsJson)
					val rtcFactory = ensureFactory(appContext)
					val connection = rtcFactory.createPeerConnection(PeerConnection.RTCConfiguration(servers), peerObserver(session))
						?: throw IllegalStateException("PeerConnectionFactory could not create a peer connection")
					session.peerConnection = connection

					// A data channel is the only local media-like object created; no media source or track is attached.
					val init = DataChannel.Init().apply { ordered = true }
					val channel = connection.createDataChannel("gwork-v1", init)
						?: throw IllegalStateException("Could not create the gwork-v1 data channel")
					session.dataChannel = channel
					channel.registerObserver(dataChannelObserver(session, channel))
					observeChannelState(session, channel)

					connection.createOffer(object : SdpObserver {
						override fun onCreateSuccess(description: SessionDescription?) {
							main.post {
								if (!isCurrent(session) || session.terminal) return@post
								if (description == null || description.description.isEmpty()) {
									terminate(session, "create-offer-failed", "WebRTC returned an empty offer")
									return@post
								}
								val pc = session.peerConnection ?: return@post
								try {
									pc.setLocalDescription(object : SdpObserver {
										override fun onCreateSuccess(value: SessionDescription?) {}
										override fun onSetSuccess() {
											main.post {
												if (!isCurrent(session) || session.terminal) return@post
												val local = try { pc.localDescription } catch (_: Throwable) { null }
												val sdp = local?.description?.takeIf { it.isNotEmpty() } ?: description.description
												if (sdp.isEmpty()) {
													terminate(session, "empty-local-offer", "setLocalDescription produced an empty SDP")
												} else {
													dispatch(session, JSONObject().put("kind", "offer").put("payload", JSONObject().put("sdp", sdp)))
													session.localOfferReady = true
													flushLocalCandidates(session)
												}
											}
										}
										override fun onCreateFailure(error: String?) {}
										override fun onSetFailure(error: String?) {
											main.post {
												if (isCurrent(session)) terminate(session, "set-local-description-failed", error ?: "setLocalDescription failed")
											}
										}
									}, description)
								} catch (error: Throwable) {
									terminate(session, "set-local-description-failed", errorMessage(error))
								}
							}
						}
						override fun onSetSuccess() {}
						override fun onCreateFailure(error: String?) {
							main.post {
								if (isCurrent(session)) terminate(session, "create-offer-failed", error ?: "createOffer failed")
							}
						}
						override fun onSetFailure(error: String?) {}
					}, MediaConstraints())
				} catch (error: Throwable) {
					terminate(session, "create-failed", errorMessage(error))
				}
			}
		} catch (error: Throwable) {
			// Preserve the UUID-returning API and keep even infrastructure failures off the caller thread.
			val eventJson = try {
				JSONObject().put("kind", "error").put("code", "create-failed").put("detail", errorMessage(error)).toString()
			} catch (_: Throwable) {
				"{\"kind\":\"error\",\"code\":\"create-failed\",\"detail\":\"native setup failed\"}"
			}
			invalidate(session)
			val delivery = Runnable {
				try { onEvent(eventJson) } catch (_: Throwable) { }
			}
			if (Looper.myLooper() == Looper.getMainLooper()) delivery.run()
			else try { main.post(delivery) } catch (_: Throwable) { }
		}
		return handle
	}

	@JvmStatic
	fun rtcSignal(handle: String, signalJson: String) {
		try {
			onMainSync {
				val session = getSession(handle) ?: return@onMainSync
				if (!isCurrent(session) || session.terminal) return@onMainSync
				try {
					applySignal(session, JSONObject(signalJson))
				} catch (error: Throwable) {
					dispatchError(session, "invalid-signal", errorMessage(error))
				}
			}
		} catch (_: Throwable) {
			// Never let a native signaling failure escape into UTS/application code.
		}
	}

	@JvmStatic
	fun rtcSend(handle: String, text: String): Boolean {
		return try {
			onMainSync {
				val session = getSession(handle) ?: return@onMainSync false
				sendOnMain(session, text)
			}
		} catch (_: Throwable) {
			false
		}
	}

	private fun sendOnMain(session: Session, text: String): Boolean {
		if (!isCurrent(session) || session.terminal) return false
		val channel = session.dataChannel ?: return false
		if (channel.state() != DataChannel.State.OPEN) return false
		return try {
			channel.send(DataChannel.Buffer(ByteBuffer.wrap(text.toByteArray(Charsets.UTF_8)), false))
		} catch (_: Throwable) {
			false
		}
	}

	@JvmStatic
	fun rtcClose(handle: String) {
		val session = getSession(handle) ?: return
		// Flip the callback gate before waiting for main. Any callback already posted by
		// WebRTC will observe the invalidated session and cannot call into UTS.
		invalidate(session)
		try {
			onMainSync { remove(session) }
		} catch (_: Throwable) {
		}
	}

	private fun getSession(handle: String): Session? = synchronized(sessions) { sessions[handle] }

	private fun ensureFactory(context: Context): PeerConnectionFactory {
		factory?.let { return it }
		if (!factoryInitialized) {
			PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions())
			factoryInitialized = true
		}
		return PeerConnectionFactory.builder().createPeerConnectionFactory().also { factory = it }
	}

	private fun parseIceServers(optionsJson: String): List<PeerConnection.IceServer> {
		val root = JSONObject(optionsJson)
		val rawServers = root.optJSONArray("iceServers") ?: throw IllegalArgumentException("optionsJson must contain an iceServers array")
		if (rawServers.length() == 0) throw IllegalArgumentException("iceServers must not be empty")
		val result = ArrayList<PeerConnection.IceServer>()
		for (index in 0 until rawServers.length()) {
			val raw = rawServers.opt(index) as? JSONObject ?: throw IllegalArgumentException("iceServers[$index] must be an object")
			val urls = ArrayList<String>()
			when (val value = raw.opt("urls")) {
				is String -> if (value.isNotEmpty()) urls.add(value)
				is JSONArray -> {
					for (urlIndex in 0 until value.length()) {
						val url = value.opt(urlIndex) as? String
							?: throw IllegalArgumentException("iceServers[$index].urls entries must be strings")
						if (url.isNotEmpty()) urls.add(url)
					}
				}
			}
			if (urls.isEmpty()) throw IllegalArgumentException("iceServers[$index].urls must contain a non-empty URL")
			val username = optionalString(raw, "username") ?: ""
			val credential = optionalString(raw, "credential") ?: ""
			if (urls.size == 1) {
				val builder = PeerConnection.IceServer.builder(urls[0])
				if (username.isNotEmpty()) builder.setUsername(username)
				if (credential.isNotEmpty()) builder.setPassword(credential)
				result.add(builder.createIceServer())
			} else {
				// The verified M125 list overload does not consistently expose auth setters;
				// duplicate this entry so each URL still receives the shared credentials.
				for (url in urls) {
					val builder = PeerConnection.IceServer.builder(url)
					if (username.isNotEmpty()) builder.setUsername(username)
					if (credential.isNotEmpty()) builder.setPassword(credential)
					result.add(builder.createIceServer())
				}
			}
		}
		return result
	}

	private fun optionalString(json: JSONObject, key: String): String? {
		val value = json.opt(key) ?: return null
		if (value == JSONObject.NULL) return null
		return value as? String ?: throw IllegalArgumentException("$key must be a string or null")
	}

	private fun peerObserver(session: Session): PeerConnection.Observer = object : PeerConnection.Observer {
		override fun onSignalingChange(state: PeerConnection.SignalingState) {}

		override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
			main.post {
				if (!isCurrent(session) || session.terminal) return@post
				if (state == PeerConnection.IceConnectionState.FAILED) terminate(session, "peer-connection-failed", "ICE connection failed")
				else if (state == PeerConnection.IceConnectionState.CLOSED) terminate(session, "", "")
			}
		}

		override fun onIceConnectionReceivingChange(receiving: Boolean) {}
		override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {}

		override fun onIceCandidate(candidate: IceCandidate) {
			main.post {
				if (!isCurrent(session) || session.terminal) return@post
				if (session.localOfferReady) emitLocalCandidate(session, candidate) else {
					if (session.pendingLocalCandidates.size >= MAX_PENDING_CANDIDATES) {
						terminate(session, "too-many-ice-candidates", "too many ICE candidates before the local offer")
						return@post
					}
					session.pendingLocalCandidates.add(candidate)
				}
			}
		}

		override fun onIceCandidatesRemoved(candidates: Array<IceCandidate>) {}
		override fun onAddStream(stream: org.webrtc.MediaStream) {}
		override fun onRemoveStream(stream: org.webrtc.MediaStream) {}

		// libwebrtc 的 PeerConnection.Observer 在部分版本把 onAddTrack 声明为抽象方法，
		// 漏实现时云端 Kotlin 编译会直接报「is not abstract and does not implement
		// abstract member: fun onAddTrack(...)」。本插件只用 DataChannel，空实现即可，
		// 但必须存在（若该版本给了默认实现，这里只是无害的覆盖）。
		override fun onAddTrack(receiver: org.webrtc.RtpReceiver, streams: Array<out org.webrtc.MediaStream>) {}

		// 125.6422.07 的 PeerConnection.Observer 把 onIceCandidateError 等声明为 Java
		// default 方法，但云端打包的 dex 里它们仍是抽象方法：不显式覆盖，运行时一触发回调就是
		// java.lang.AbstractMethodError → libwebrtc JNI `Check failed: !env->ExceptionCheck()`
		// → 进程 abort。实测 2026-12-19 18:53:05（MuMu 模拟器，0.0.45，建连后立刻闪退）。
		// 本插件只用 DataChannel，这些轨/候选相关回调一律空实现。
		override fun onStandardizedIceConnectionChange(state: PeerConnection.IceConnectionState) {}
		override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {}
		override fun onIceCandidateError(event: org.webrtc.IceCandidateErrorEvent) {}
		override fun onSelectedCandidatePairChanged(event: org.webrtc.CandidatePairChangeEvent) {}
		override fun onRemoveTrack(receiver: org.webrtc.RtpReceiver) {}
		override fun onTrack(transceiver: org.webrtc.RtpTransceiver) {}

		override fun onDataChannel(channel: DataChannel) {
			main.post {
				if (!isCurrent(session) || session.terminal) {
					closeChannel(channel)
					return@post
				}
				if (channel.label() != "gwork-v1") {
					closeChannel(channel)
					return@post
				}
				if (session.dataChannel == null) {
					session.dataChannel = channel
					try {
						channel.registerObserver(dataChannelObserver(session, channel))
						observeChannelState(session, channel)
					} catch (error: Throwable) {
						terminate(session, "data-channel-error", errorMessage(error))
					}
				} else if (session.dataChannel !== channel) {
					closeChannel(channel)
				}
			}
		}

		override fun onRenegotiationNeeded() {}
	}

	private fun dataChannelObserver(session: Session, channel: DataChannel): DataChannel.Observer = object : DataChannel.Observer {
		override fun onBufferedAmountChange(previousAmount: Long) {}

		override fun onStateChange() {
			main.post { observeChannelState(session, channel) }
		}

		override fun onMessage(buffer: DataChannel.Buffer) {
			// DataChannel.Buffer is backed by native-owned memory; copy it before callback return.
			val binary = buffer.binary
			val payload = if (binary) null else try {
				val data = buffer.data.slice()
				ByteArray(data.remaining()).also { data.get(it) }
			} catch (_: Throwable) {
				null
			}
			main.post {
				if (!isCurrent(session) || session.terminal || session.dataChannel !== channel) return@post
				if (binary) {
					terminate(session, "binary-message-unsupported", "gwork-v1 accepts UTF-8 text messages only")
					return@post
				}
				try {
					val bytes = payload ?: throw IllegalStateException("Could not copy DataChannel message")
					val text = Charsets.UTF_8.newDecoder()
						.onMalformedInput(CodingErrorAction.REPORT)
						.onUnmappableCharacter(CodingErrorAction.REPORT)
					.decode(ByteBuffer.wrap(bytes)).toString()
					dispatch(session, JSONObject().put("kind", "message").put("text", text))
				} catch (error: Throwable) {
					terminate(session, "invalid-message-encoding", errorMessage(error))
				}
			}
		}
	}

	private fun observeChannelState(session: Session, channel: DataChannel) {
		if (!isCurrent(session) || session.terminal || session.dataChannel !== channel) return
		when (channel.state()) {
			DataChannel.State.OPEN -> {
				if (!session.didEmitOpen) {
					session.didEmitOpen = true
					dispatch(session, JSONObject().put("kind", "open"))
				}
			}
			DataChannel.State.CLOSED -> terminate(session, "", "")
			else -> Unit
		}
	}

	private fun applySignal(session: Session, signal: JSONObject) {
		val kind = signal.optString("kind", "")
		val connection = session.peerConnection ?: throw IllegalStateException("PeerConnection is unavailable")
		when (kind) {
			"answer" -> {
				val payload = signal.optJSONObject("payload") ?: throw IllegalArgumentException("answer signal is missing payload")
				val sdp = payload.opt("sdp") as? String ?: throw IllegalArgumentException("answer payload.sdp must be a string")
				if (sdp.isEmpty()) throw IllegalArgumentException("answer payload.sdp must not be empty")
				if (!session.localOfferReady) throw IllegalStateException("remote answer arrived before the local offer")
				if (session.remoteDescriptionApplied || session.remoteDescriptionInFlight) throw IllegalStateException("remote answer was already applied")
				session.remoteDescriptionInFlight = true
				// 远端 SDP 的 a=mid 是补 sdpMid 的唯一可信来源（桌面端可能只发 sdpMLineIndex）。
				session.remoteMids = parseSdpMids(sdp)
				try {
					connection.setRemoteDescription(object : SdpObserver {
						override fun onCreateSuccess(value: SessionDescription?) {}
						override fun onSetSuccess() {
							main.post {
								if (!isCurrent(session) || session.terminal) return@post
								session.remoteDescriptionInFlight = false
								session.remoteDescriptionApplied = true
								flushRemoteCandidates(session)
							}
						}
						override fun onCreateFailure(error: String?) {}
						override fun onSetFailure(error: String?) {
							main.post {
								if (!isCurrent(session)) return@post
								session.remoteDescriptionInFlight = false
								terminate(session, "set-remote-description-failed", error ?: "setRemoteDescription failed")
							}
						}
					}, SessionDescription(SessionDescription.Type.ANSWER, sdp))
				} catch (error: Throwable) {
					session.remoteDescriptionInFlight = false
					terminate(session, "set-remote-description-failed", errorMessage(error))
				}
			}
			"candidate" -> {
				val payload = signal.optJSONObject("payload") ?: signal
				val candidateText = payload.opt("candidate") as? String
					?: throw IllegalArgumentException("candidate must be a string")
				if (candidateText.isEmpty()) throw IllegalArgumentException("candidate must not be empty")
				val mid = optionalString(payload, "sdpMid")?.takeIf { it.isNotEmpty() }
				val usernameFragment = optionalString(payload, "usernameFragment")
				@Suppress("UNUSED_VARIABLE")
				val ignoredUsernameFragment = usernameFragment // WebRTC M125 IceCandidate has no usernameFragment constructor argument.
				val lineValue = payload.opt("sdpMLineIndex")
				val lineIndex = when (lineValue) {
					null, JSONObject.NULL -> if (mid == null) throw IllegalArgumentException("candidate must include sdpMid or sdpMLineIndex") else 0
					is Number -> lineValue.toInt().also {
						if (it < 0 || it > 65535 || lineValue.toDouble() != it.toDouble()) throw IllegalArgumentException("sdpMLineIndex must be an integer from 0 to 65535")
					}
					else -> throw IllegalArgumentException("sdpMLineIndex must be a number or null")
				}
				// 【sdpMid 绝不能为 null】libwebrtc(Android M125) 的 addIceCandidate 在 JNI 侧
				// 直接 JniHelper.getStringBytes(sdpMid)，null 会抛 NPE，紧接着 native 的
				// CHECK(!env->ExceptionCheck()) 把整个 App abort 掉 —— 真机 logcat 实测：
				// 桌面端每条只带 sdpMLineIndex 的 trickle 候选都让移动端崩一次并反复重启。
				// 这里只把 (mid?, lineIndex, sdp) 原样入队，真正构造 IceCandidate 时再补 mid
				// （补法见 resolveRemoteMid），补不出来就丢这一条，绝不把 null 交给 native。
				val candidate = RemoteCandidateInput(mid, lineIndex, candidateText)
				if (session.remoteDescriptionApplied) addRemoteCandidate(session, candidate)
				else {
					if (session.pendingRemoteCandidates.size >= MAX_PENDING_CANDIDATES) {
						throw IllegalStateException("too many ICE candidates before the remote answer")
					}
					session.pendingRemoteCandidates.add(candidate)
				}
			}
			else -> throw IllegalArgumentException("unsupported signal kind: $kind")
		}
	}

	private fun addRemoteCandidate(session: Session, input: RemoteCandidateInput) {
		if (!isCurrent(session) || session.terminal) return
		val connection = session.peerConnection ?: return
		// 【sdpMid 不能为 null】libwebrtc 的 JNI addIceCandidate 会对 null 抛 NPE，
		// 随后 native CHECK(!env->ExceptionCheck()) 直接 abort 整个进程。对端没给 mid
		// 时，用远端 SDP 里同序 m-line 的 a=mid 补齐；补不出来就丢这条候选。
		val mid = input.mid ?: resolveRemoteMid(session, input.lineIndex)
		if (mid == null) {
			android.util.Log.w("gwork-rtc", "dropping ICE candidate: no sdpMid for m-line " + input.lineIndex)
			return
		}
		// 【单条候选被拒绝绝不能拆会话】libwebrtc 对「重复候选 / ufrag 不匹配的旧代候选 /
		// 该 m-line 不存在」都会让 addIceCandidate 返回 false 或抛错，但其余候选往往仍能
		// 打通。旧实现一失败就派发 error 事件，而链路层（gwork-link.ts）见到 error 就整条
		// 拆掉 P2P —— 一条无关候选就能把刚建好的通道打掉。这里只丢这一条并记日志，
		// 真正的失败由 ICE 超时（链路层 15s 回落中继）裁决。
		try {
			val candidate = IceCandidate(mid, input.lineIndex, input.sdp)
			if (!connection.addIceCandidate(candidate)) {
				android.util.Log.w("gwork-rtc", "PeerConnection rejected an ICE candidate; dropping it")
			}
		} catch (error: Throwable) {
			android.util.Log.w("gwork-rtc", "addIceCandidate threw: " + errorMessage(error))
		}
	}

	/** 取远端 SDP 第 lineIndex 条 m-line 的 a=mid；越界或没有就返回 null。 */
	private fun resolveRemoteMid(session: Session, lineIndex: Int): String? {
		val mids = session.remoteMids
		if (lineIndex < 0 || lineIndex >= mids.size) return null
		return mids[lineIndex].takeIf { it.isNotEmpty() }
	}

	/** 按 m-line 出现顺序解析 SDP 的 a=mid；缺 mid 的位置保留空串以维持下标对应。 */
	private fun parseSdpMids(sdp: String): List<String> {
		val mids = ArrayList<String>()
		var inMedia = false
		for (raw in sdp.split('\n')) {
			val line = raw.trimEnd('\r')
			if (line.startsWith("m=")) {
				mids.add("")
				inMedia = true
				continue
			}
			if (!inMedia) continue
			if (line.startsWith("a=mid:") && mids.isNotEmpty() && mids[mids.size - 1].isEmpty()) {
				mids[mids.size - 1] = line.substring("a=mid:".length).trim()
			}
		}
		return mids
	}

	private fun flushRemoteCandidates(session: Session) {
		if (!isCurrent(session) || session.terminal || !session.remoteDescriptionApplied) return
		val candidates = ArrayList(session.pendingRemoteCandidates)
		session.pendingRemoteCandidates.clear()
		for (candidate in candidates) {
			if (!isCurrent(session) || session.terminal) return
			addRemoteCandidate(session, candidate)
		}
	}

	private fun flushLocalCandidates(session: Session) {
		if (!isCurrent(session) || session.terminal || !session.localOfferReady) return
		val candidates = ArrayList(session.pendingLocalCandidates)
		session.pendingLocalCandidates.clear()
		for (candidate in candidates) emitLocalCandidate(session, candidate)
	}

	private fun emitLocalCandidate(session: Session, candidate: IceCandidate) {
		val event = JSONObject()
			.put("kind", "candidate")
			.put("candidate", candidate.sdp)
			.put("sdpMLineIndex", candidate.sdpMLineIndex)
		if (candidate.sdpMid == null) event.put("sdpMid", JSONObject.NULL) else event.put("sdpMid", candidate.sdpMid)
		dispatch(session, event)
	}

	private fun dispatch(session: Session, event: JSONObject, terminalEvent: Boolean = false) {
		val generation = session.generation
		val json = try { event.toString() } catch (_: Throwable) { return }
		val delivery = Runnable {
			if (!isCurrent(session, generation) || (!terminalEvent && session.terminal)) return@Runnable
			try {
				session.onEvent?.invoke(json)
			} catch (_: Throwable) {
				// Application callback failures must not escape the Android callback loop.
			}
		}
		try {
			if (Looper.myLooper() == Looper.getMainLooper()) delivery.run()
			else main.post(delivery)
		} catch (_: Throwable) {
		}
	}

	private fun dispatchError(session: Session, code: String, detail: String) {
		dispatch(session, JSONObject().put("kind", "error").put("code", code).put("detail", detail))
	}

	/** Terminal state emits error then close, releases native resources, and removes the handle. */
	private fun terminate(session: Session, code: String, detail: String) {
		if (!isCurrent(session) || session.terminal) return
		session.terminal = true
		session.pendingLocalCandidates.clear()
		session.pendingRemoteCandidates.clear()
		if (code.isNotEmpty()) dispatch(session, JSONObject().put("kind", "error").put("code", code).put("detail", detail), true)
		dispatch(session, JSONObject().put("kind", "close"), true)
		val cleanup = Runnable {
			try { remove(session) } catch (_: Throwable) { }
		}
		try {
			if (Looper.myLooper() == Looper.getMainLooper()) cleanup.run() else main.post(cleanup)
		} catch (_: Throwable) {
			try { if (Looper.myLooper() == Looper.getMainLooper()) cleanup.run() } catch (_: Throwable) { }
		}
	}

	private fun closeChannel(channel: DataChannel) {
		try {
			channel.unregisterObserver()
			channel.close()
			channel.dispose()
		} catch (_: Throwable) {
		}
	}

	private fun remove(session: Session) {
		val isRegistered = synchronized(sessions) { sessions[session.handle] === session }
		if (!isRegistered) {
			if (!session.closed) return
		} else {
			synchronized(sessions) { if (sessions[session.handle] === session) sessions.remove(session.handle) }
		}
		session.closed = true
		session.terminal = true
		session.onEvent = null
		session.pendingLocalCandidates.clear()
		session.pendingRemoteCandidates.clear()
		val channel = session.dataChannel
		session.dataChannel = null
		if (channel != null) closeChannel(channel)
		val connection = session.peerConnection
		session.peerConnection = null
		try {
			connection?.close()
			connection?.dispose()
		} catch (_: Throwable) {
		}
	}

	private fun errorMessage(error: Throwable): String = error.message?.takeIf { it.isNotEmpty() } ?: error.toString()
}
