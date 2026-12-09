package uts.sdk.modules.gworkRtc

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap

/**
 * gwork-rtc Android 原生引擎（UTS 原生混编，Kotlin 直调 libwebrtc）。
 *
 * ## 为什么用混编而不是纯 UTS
 * libwebrtc 的 `PeerConnection.Observer` / `DataChannel.Observer` / `SdpObserver`
 * 都是**多方法 Java 接口**，且 `createOffer`/`setLocalDescription` 是异步回调。
 * 用 UTS implements 这些接口会在翻译层踩坑（与 gwork-speech 同一个原因），
 * Kotlin 侧直写最稳。
 *
 * ## 线程纪律
 * libwebrtc 的回调不在主线程。事件一律经 `main.post` 回到主线程再派发，
 * 因为 `__gworkRtcEmit` 最终会调用 UTS/JS 代码，而 uni 的 JS 运行时要求主线程。
 *
 * ## 事件桥
 * 统一走 `globalThis.__gworkRtcEmit(kind, sessionId, payload)`（见 interface.uts）。
 */
object GworkRtcEngine {
	private val main = Handler(Looper.getMainLooper())

	/** sessionId → 会话。ConcurrentHashMap：原生回调线程与 JS 调用线程并发读写。 */
	private val sessions = ConcurrentHashMap<String, Session>()

	private var factory: PeerConnectionFactory? = null
	private var factoryInitFailed = false

	private class Session(
		val id: String,
		val pc: PeerConnection,
		val dcProtocol: String
	) {
		@Volatile
		var dc: DataChannel? = null

		@Volatile
		var closed = false
	}

	// ─── 初始化 ────────────────────────────────────────────────────────────

	/**
	 * 懒初始化 PeerConnectionFactory。失败返回 false → 上层 `create` 抛错，
	 * P2pSession 立刻 fail 并回落中继（业务不受影响）。
	 */
	@Synchronized
	private fun ensureFactory(context: Context): Boolean {
		if (factory != null) return true
		if (factoryInitFailed) return false
		return try {
			PeerConnectionFactory.initialize(
				PeerConnectionFactory.InitializationOptions.builder(context)
					.setEnableInternalTracer(false)
					.createInitializationOptions()
			)
			factory = PeerConnectionFactory.builder()
				.setOptions(PeerConnectionFactory.Options())
				.createPeerConnectionFactory()
			factory != null
		} catch (e: Throwable) {
			factoryInitFailed = true
			false
		}
	}

	private fun emit(kind: String, sessionId: String, payload: Any?) {
		main.post {
			try {
				// 由 UTS 侧 gwork-p2p-factory 安装的全局事件桥。
				@Suppress("UNCHECKED_CAST")
				val g = globalThis
				val fn = g["__gworkRtcEmit"]
				if (fn is Function<*>) {
					(fn as (Any?, Any?, Any?) -> Unit)(kind, sessionId, payload)
				}
			} catch (_: Throwable) {
				// 事件派发失败绝不能让原生层崩掉。
			}
		}
	}

	/**
	 * 探测本机是否具备 WebRTC 能力（设置页诊断用）。
	 *
	 * 只做「能不能建 PeerConnectionFactory」这一件事：能建就说明 libwebrtc 已打进包。
	 * 探测**不缓存**失败结果（`factoryInitFailed` 已置位时也重试一次），
	 * 避免一次偶发失败让本进程永远显示「不支持」。
	 */
	@Synchronized
	fun probe(context: Context?): Boolean {
		if (context == null) return false
		if (factory != null) return true
		// 探测路径允许重试：清掉失败标记再试一次。
		factoryInitFailed = false
		return ensureFactory(context)
	}

	// ─── create ────────────────────────────────────────────────────────────

	/**
	 * 建会话 + DataChannel + 生成 offer。
	 *
	 * @param configJson 标准 RTCIceServer 数组的 JSON
	 * @param dcProtocol DataChannel protocol（契约值 gwork-v2）
	 * @return `{sessionId, sdp}`
	 */
	fun create(context: Context, configJson: String, dcProtocol: String): JSONObject {
		if (!ensureFactory(context)) {
			throw IllegalStateException("PeerConnectionFactory unavailable")
		}
		val pcFactory = factory ?: throw IllegalStateException("PeerConnectionFactory unavailable")

		val iceServers = parseIceServers(configJson)
		val rtcConfig = PeerConnection.RTCConfiguration(iceServers).apply {
			sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
			// 桌面是 answerer（被动），手机是 offerer/controlling：
			// 统一用 aggressive nomination，洞打通后立刻提名，减少等待。
			iceTransportsType = PeerConnection.IceTransportsType.ALL
			continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
		}

		val id = "rtc-" + java.util.UUID.randomUUID().toString().replace("-", "").take(16)
		val session = Session(id, pcFactory.createPeerConnection(rtcConfig, makeObserver(id))!!, dcProtocol)
		sessions[id] = session

		// 手机是 offerer：主动建 DataChannel（ordered + reliable，与桌面 write(false,..) 对齐）。
		val dcInit = DataChannel.Init().apply {
			ordered = true
			// maxRetransmits/maxRetransmitTime 都不设 = 完全可靠（Reliable）。
			protocol = dcProtocol
		}
		val dc = session.pc.createDataChannel("gwork", dcInit)
			?: throw IllegalStateException("createDataChannel failed")
		dc.registerObserver(makeDataObserver(id))
		session.dc = dc

		val result = JSONObject()
		result.put("sessionId", id)
		// createOffer 是异步的：这里用同步等待（CountDownLatch）把回调转成返回值，
		// UTS 侧拿到的是已经 setLocalDescription 之后的完整 offer。
		val latch = java.util.concurrent.CountDownLatch(1)
		var offerSdp = ""
		var failure = ""
		session.pc.createOffer(
			object : SdpObserver {
				override fun onCreateSuccess(desc: SessionDescription) {
					session.pc.setLocalDescription(
						object : SdpObserver {
							override fun onSetSuccess() {
								offerSdp = desc.description
								latch.countDown()
							}

							override fun onSetFailure(error: String) {
								failure = error
								latch.countDown()
							}

							override fun onCreateSuccess(p0: SessionDescription?) {}
							override fun onCreateFailure(p0: String?) {}
						},
						desc
					)
				}

				override fun onCreateFailure(error: String) {
					failure = error
					latch.countDown()
				}

				override fun onSetSuccess() {}
				override fun onSetFailure(p0: String?) {}
			},
			MediaConstraints()
		)
		// 10s 是 offer 生成的充裕上限（纯本地操作，正常 <100ms）。
		if (!latch.await(10, java.util.concurrent.TimeUnit.SECONDS)) {
			close(id)
			throw IllegalStateException("createOffer timed out")
		}
		if (failure.isNotEmpty() || offerSdp.isEmpty()) {
			close(id)
			throw IllegalStateException("createOffer failed: $failure")
		}
		result.put("sdp", offerSdp)
		return result
	}

	private fun parseIceServers(configJson: String): List<PeerConnection.IceServer> {
		val out = ArrayList<PeerConnection.IceServer>()
		try {
			val arr = JSONArray(configJson)
			for (i in 0 until arr.length()) {
				val o = arr.optJSONObject(i) ?: continue
				val urls = ArrayList<String>()
				val u = o.opt("urls")
				if (u is JSONArray) {
					for (k in 0 until u.length()) urls.add(u.optString(k))
				} else if (u is String && u.isNotEmpty()) {
					urls.add(u)
				}
				if (urls.isEmpty()) continue
				val username = o.optString("username", "")
				val credential = o.optString("credential", "")
				val builder = if (username.isEmpty() && credential.isEmpty()) {
					PeerConnection.IceServer.builder(urls)
				} else {
					PeerConnection.IceServer.builder(urls).setUsername(username).setPassword(credential)
				}
				out.add(builder.createIceServer())
			}
		} catch (_: Throwable) {
			// 解析失败 = 没有任何 ICE server → 仍可用 host candidate 建连（局域网直连）。
		}
		return out
	}

	private fun makeObserver(sessionId: String) = object : PeerConnection.Observer {
		override fun onIceCandidate(candidate: IceCandidate) {
			// trickle：立刻把候选经后台信令单播给桌面（§2.5）。
			val payload = JSONObject().apply {
				put("candidate", candidate.sdp)
				put("sdpMid", candidate.sdpMid)
				put("sdpMLineIndex", candidate.sdpMLineIndex)
			}
			emit("candidate", sessionId, payload.toString())
		}

		override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
			// gathering 完成时补发一次「空 candidate」作为 end-of-candidates 标记（§2.5），
			// 让桌面停止等待，而不是干等到超时。
			if (state == PeerConnection.IceGatheringState.COMPLETE) {
				val payload = JSONObject().apply {
					put("candidate", "")
					put("sdpMid", "0")
					put("sdpMLineIndex", 0)
				}
				emit("candidate", sessionId, payload.toString())
			}
		}

		override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
			if (state == PeerConnection.IceConnectionState.FAILED ||
				state == PeerConnection.IceConnectionState.CLOSED
			) {
				emit("close", sessionId, null)
			}
		}

		override fun onDataChannel(channel: DataChannel) {
			// 本项目手机是 offerer，DataChannel 由自己创建；桌面若反向创建则忽略。
		}

		override fun onSignalingChange(p0: PeerConnection.SignalingState?) {}
		override fun onIceConnectionReceivingChange(p0: Boolean) {}
		override fun onIceCandidatesRemoved(p0: Array<out IceCandidate>?) {}
		override fun onAddStream(p0: MediaStream?) {}
		override fun onRemoveStream(p0: MediaStream?) {}
		override fun onRenegotiationNeeded() {}
	}

	private fun makeDataObserver(sessionId: String) = object : DataChannel.Observer {
		override fun onBufferedAmountChange(previousAmount: Long) {}

		override fun onStateChange() {
			val s = sessions[sessionId] ?: return
			val dc = s.dc ?: return
			when (dc.state()) {
				DataChannel.State.OPEN -> emit("open", sessionId, null)
				DataChannel.State.CLOSED -> if (!s.closed) emit("close", sessionId, null)
				else -> {}
			}
		}

		override fun onMessage(buffer: DataChannel.Buffer) {
			// 契约：TS 侧只发字符串，因此这里只处理 binary=false 的文本帧。
			if (buffer.binary) return
			val data = buffer.data
			val bytes = ByteArray(data.remaining())
			data.get(bytes)
			val text = String(bytes, Charsets.UTF_8)
			emit("message", sessionId, text)
		}
	}

	// ─── 其余方法 ──────────────────────────────────────────────────────────

	fun setAnswer(sessionId: String, sdp: String) {
		val s = sessions[sessionId] ?: throw IllegalStateException("no such session")
		val latch = java.util.concurrent.CountDownLatch(1)
		var failure = ""
		s.pc.setRemoteDescription(
			object : SdpObserver {
				override fun onSetSuccess() { latch.countDown() }
				override fun onSetFailure(error: String) { failure = error; latch.countDown() }
				override fun onCreateSuccess(p0: SessionDescription?) {}
				override fun onCreateFailure(p0: String?) {}
			},
			SessionDescription(SessionDescription.Type.ANSWER, sdp)
		)
		if (!latch.await(10, java.util.concurrent.TimeUnit.SECONDS)) {
			throw IllegalStateException("setRemoteDescription timed out")
		}
		if (failure.isNotEmpty()) throw IllegalStateException("setRemoteDescription failed: $failure")
	}

	fun addCandidate(sessionId: String, candidate: String) {
		val s = sessions[sessionId] ?: return
		val trimmed = candidate.trim()
		if (trimmed.isEmpty()) return // end-of-candidates
		// 桌面发来的候选行是标准 SDP candidate 属性串；sdpMid/mLineIndex 固定 0
		// （本项目只有一条 application m-line）。
		s.pc.addIceCandidate(IceCandidate("0", 0, trimmed))
	}

	fun send(sessionId: String, text: String): Boolean {
		val s = sessions[sessionId] ?: return false
		val dc = s.dc ?: return false
		if (dc.state() != DataChannel.State.OPEN) return false
		val bytes = text.toByteArray(Charsets.UTF_8)
		// DataChannel.Buffer 持有 ByteBuffer 引用：必须是 direct 或独立数组，
		// 这里用 wrap（libwebrtc 会立即读取并入队）。
		return dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
	}

	fun bufferedAmount(sessionId: String): Long {
		val s = sessions[sessionId] ?: return 0
		return s.dc?.bufferedAmount() ?: 0
	}

	fun close(sessionId: String) {
		val s = sessions.remove(sessionId) ?: return
		s.closed = true
		try { s.dc?.unregisterObserver() } catch (_: Throwable) {}
		try { s.dc?.close() } catch (_: Throwable) {}
		try { s.pc.close() } catch (_: Throwable) {}
	}
}
