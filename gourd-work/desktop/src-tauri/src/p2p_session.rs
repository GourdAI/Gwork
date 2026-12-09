//! p2p_session — 桌面端 WebRTC peer 的**驱动循环与信令状态机**
//! （PROTOCOL-V2-P2P §2/§3/§7）。
//!
//! `p2p.rs` 是纯逻辑（分片/重组/加解密/鉴权），本模块是把它接到真实网络上的那一层：
//!
//! ```text
//! 后台 WS 收到 p2p_hello ──► Negotiator（生成一次性 X25519 密钥对，回 p2p_accept）
//!                        ──► 收到 p2p_offer ──► 建 Rtc + UDP socket ──► 回 p2p_answer
//!                        ──► 双向 p2p_candidate ──► add_remote_candidate / trickle 发出
//!                        ──► DataChannel open ──► 驱动循环 ──► p2p_auth ──► 挂进 PeerSinks
//! ```
//!
//! ## 为什么必须自己驱动（Sans-IO）
//! str0m 的 `Rtc` **不是 async 的**。铁律是「一次 mutation → 排空 `poll_output` 到
//! `Output::Timeout` → 再等下一个事件」。本模块用一个 tokio task 把这个循环跑起来：
//! `tokio::select!` 等「socket 收包 / 超时到点 / 出站队列有数据 / 信令 / cancel」。
//!
//! ## 安全红线（与 p2p.rs 一致，这里只做接线）
//! - DataChannel `protocol` 必须是 `gwork-v2`，否则立刻断链（§3）；
//! - 首帧 `p2p_auth` 之前的一切业务帧一律断链（§3.1，由 `handle_dc_text` 强制）；
//! - **鉴权通过之前绝不把 sink 挂进 `PeerSinks`** —— 否则未鉴权的 peer 能收到
//!   内核 gate 帧（内含会话内容）。这是本模块最关键的一条。
//! - 连续 75s 无入站判死（§3.3）。

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use str0m::change::SdpOffer;
use str0m::channel::{ChannelData, ChannelId};
use str0m::net::Protocol;
use str0m::{Candidate, Event, Input, Output, Rtc};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

use crate::p2p::{
    handle_dc_text, signal_out, Authed, DcOutcome, InflightGuard, PeerState, SignalIn,
    DC_PROTOCOL, IDLE_DEAD, MAX_INFLIGHT_REQ,
};
use crate::p2p_crypto::KeyPair;

// ─── 常量 ────────────────────────────────────────────────────────────────────

/// 单个 peer 从建连到判死的总上限（协商 + 打洞）。超时即回落后台中继。
const CONNECT_DEADLINE: Duration = Duration::from_secs(30);
/// DataChannel 写入的背压阈值：缓冲超过它就先不发，等 `ChannelBufferedAmountLow`。
const BUFFER_HIGH_WATER: usize = 4 * 1024 * 1024;
/// 每 peer 最多同时存在的协商数（防手机无限发 hello 打爆桌面）。
const MAX_NEGOTIATIONS: usize = 8;
/// 出站队列长度上限（背压到不了时的兜底：写不进去就断链，绝不无限堆积）。
const OUT_QUEUE_MAX: usize = 1024;

// ─── 对外的接线接口 ──────────────────────────────────────────────────────────

/// 一次协商的入口：把后台 WS 收到的 v2 信令交给 P2P 子系统处理。
pub(crate) struct Signal {
    pub envelope: SignalIn,
    /// 回信令用的发送端（**就是后台 WS 的那个**，信令仍走后台单播）。
    pub out: mpsc::UnboundedSender<String>,
}

/// P2P 子系统的共享句柄：后台连接循环持有它，把入站信令喂进来。
///
/// 内部只做一件事——按 `peerId` 找到或创建该 peer 的 task。所有状态都在 peer task 里，
/// 这里不存任何密钥（密钥随 peer task 结束而销毁）。
#[derive(Clone)]
pub(crate) struct P2pHub {
    inner: Arc<tokio::sync::Mutex<HubInner>>,
    /// 出站扇出表：peer 鉴权通过后才把自己挂上去。
    sinks: crate::device_link::PeerSinks,
    /// 传输无关的业务处理器（与中继共用同一套白名单校验）。
    session: Arc<crate::device_link::PeerSession>,
    cancel: CancellationToken,
    /// 本机 deviceId（sessionKey 的 salt 之一，§1.1）。
    device_id: String,
    /// STUN 服务器（拿 srflx 用）。
    stun: Option<SocketAddr>,
    /// TURN 服务器（§7.2 第 3 层）。空 = 部署未配，P2P 退化为 host+srflx。
    turn: Vec<crate::p2p_turn::TurnServer>,
}

struct HubInner {
    peers: std::collections::HashMap<String, PeerHandle>,
}

struct PeerHandle {
    epoch: i64,
    /// 喂给 peer task 的信令。
    tx: mpsc::UnboundedSender<Signal>,
    task: tokio::task::JoinHandle<()>,
}

impl P2pHub {
    pub(crate) fn new(
        sinks: crate::device_link::PeerSinks,
        session: Arc<crate::device_link::PeerSession>,
        cancel: &CancellationToken,
        device_id: &str,
        stun: Option<SocketAddr>,
        turn: Vec<crate::p2p_turn::TurnServer>,
    ) -> Self {
        Self {
            inner: Arc::new(tokio::sync::Mutex::new(HubInner {
                peers: std::collections::HashMap::new(),
            })),
            sinks,
            session,
            cancel: cancel.clone(),
            device_id: device_id.to_string(),
            stun,
            turn,
        }
    }

    /// 处理一条来自后台的入站 v2 信令（`p2p_hello`/`p2p_offer`/`p2p_candidate`）。
    ///
    /// `p2p_hello` 会开一次新协商（或顶掉同 peerId 的旧协商）；
    /// 其余信封只转发给已存在的 peer task。
    pub(crate) async fn on_signal(self: &Arc<Self>, sig: Signal) {
        let peer_id = sig.envelope.peer_id.clone();
        if !valid_peer_id(&peer_id) {
            debug!(peer = %peer_id, "p2p: dropping signal with malformed peerId");
            return;
        }
        let kind = sig.envelope.kind.as_str();
        let mut g = self.inner.lock().await;

        if kind == "p2p_hello" {
            let epoch = sig.envelope.epoch;
            // 同 peerId 的旧 epoch：直接丢弃（后台已做单调校验，这里是纵深）。
            if let Some(h) = g.peers.get(&peer_id) {
                if epoch <= h.epoch {
                    debug!(peer = %peer_id, epoch, "p2p: stale hello dropped");
                    return;
                }
            }
            // 防打爆：同时协商数超限就拒。
            let live = g.peers.values().filter(|h| !h.task.is_finished()).count();
            if live >= MAX_NEGOTIATIONS {
                let _ = sig.out.send(signal_out(
                    "p2p_reject",
                    &peer_id,
                    epoch,
                    serde_json::json!({"reason":"busy"}),
                ));
                return;
            }
            // 顶掉旧协商（同 peerId 重新协商 = 旧 task 作废）。
            if let Some(old) = g.peers.remove(&peer_id) {
                old.task.abort();
            }
            let (tx, rx) = mpsc::unbounded_channel();
            let hub = self.clone();
            let pid = peer_id.clone();
            let task = tokio::spawn(async move {
                hub.run_peer(pid, rx).await;
            });
            let _ = tx.send(sig);
            g.peers.insert(
                peer_id,
                PeerHandle {
                    epoch,
                    tx,
                    task,
                },
            );
            return;
        }

        // offer / candidate：交给已存在的协商。
        match g.peers.get(&peer_id) {
            Some(h) if !h.task.is_finished() => {
                if sig.envelope.epoch < h.epoch {
                    debug!(peer = %peer_id, "p2p: stale epoch envelope dropped");
                    return;
                }
                let _ = h.tx.send(sig);
            }
            _ => {
                // 没有协商在跑（offer 早于 hello 到达，或已被拒）：回 reject，
                // 让手机立刻回落中继，而不是干等 15s 超时。
                debug!(peer = %peer_id, kind, "p2p: no negotiation for envelope");
                let _ = sig.out.send(signal_out(
                    "p2p_reject",
                    &peer_id,
                    sig.envelope.epoch,
                    serde_json::json!({"reason":"no_negotiation"}),
                ));
            }
        }
    }

    /// 结束后台连接时调用：所有 peer 随之中止（P2P 依赖后台信令建立；
    /// 已建立的直连在后台重连期间会被 `cancel` 之外的独立 token 保留——见 `run_peer`）。
    pub(crate) async fn shutdown(&self) {
        let mut g = self.inner.lock().await;
        for (_, h) in g.peers.drain() {
            h.task.abort();
        }
    }

    // ── 单 peer 的协商 + 驱动 ──

    async fn run_peer(self: Arc<Self>, peer_id: String, mut rx: mpsc::UnboundedReceiver<Signal>) {
        // peer 自己的取消令牌：与后台连接解耦——后台 WS 断了不该立刻掀掉
        // 已建立的直连；只有 link_loop 整体 cancel（或同 peerId 重新协商）才中止。
        let cancel = self.cancel.child_token();
        let result = self.negotiate_and_run(&peer_id, &mut rx, &cancel).await;
        match result {
            Ok(()) => info!(peer = %peer_id, "p2p: peer closed"),
            Err(e) => {
                debug!(peer = %peer_id, error = %e, "p2p: peer failed; mobile falls back to relay");
                // 通知手机：这条 peer 没了，别再往里发。
                // （信令已随后台连接走，直接由调用方的 sink 发；这里拿不到，
                //  依赖手机侧 75s 看门狗 + 我们主动断链即可。）
            }
        }
        let mut g = self.inner.lock().await;
        // 只摘自己（可能已被新一轮协商顶掉）。
        if g.peers.get(&peer_id).map(|h| h.task.is_finished()).unwrap_or(false) {
            g.peers.remove(&peer_id);
        }
    }

    async fn negotiate_and_run(
        self: &Arc<Self>,
        peer_id: &str,
        rx: &mut mpsc::UnboundedReceiver<Signal>,
        cancel: &CancellationToken,
    ) -> Result<(), String> {
        // ── 第 1 步：p2p_hello → 生成一次性密钥对，回 p2p_accept ──
        let hello = rx
            .recv()
            .await
            .ok_or_else(|| "signaling closed before hello".to_string())?;
        if hello.envelope.kind != "p2p_hello" {
            return Err(format!("expected p2p_hello, got {}", hello.envelope.kind));
        }
        let epoch = hello.envelope.epoch;
        let signal_out_tx = hello.out.clone();
        let kp = KeyPair::generate();
        let session_key = kp
            .derive_session_key(&hello.envelope.pk, peer_id, &self.device_id)
            .ok_or_else(|| "peer public key rejected".to_string())?;
        // §2.2：把 STUN 地址告诉手机（relay 首期不做，故只有 STUN）。
        let mut ice = serde_json::json!({"urls": []});
        if let Some(stun) = self.stun {
            ice["urls"] = serde_json::json!([format!("stun:{}", stun)]);
        }
        signal_out_tx
            .send(signal_out(
                "p2p_accept",
                peer_id,
                epoch,
                serde_json::json!({"pk": kp.public_b64(), "iceServers": [ice]}),
            ))
            .map_err(|_| "relay sink closed".to_string())?;

        // ── 第 2 步：p2p_offer → 建 Rtc + UDP socket，回 p2p_answer ──
        let offer_sig = loop {
            match tokio::time::timeout(CONNECT_DEADLINE, rx.recv()).await {
                Ok(Some(s)) if s.envelope.kind == "p2p_offer" => break s,
                Ok(Some(s)) => {
                    debug!(peer = %peer_id, kind = %s.envelope.kind, "p2p: pre-offer envelope ignored");
                }
                Ok(None) => return Err("signaling closed before offer".to_string()),
                Err(_) => return Err("timed out waiting for p2p_offer".to_string()),
            }
        };
        let offer = SdpOffer::from_sdp_string(&offer_sig.envelope.sdp)
            .map_err(|e| format!("bad offer sdp: {}", e))?;

        // 每个 peer 一条独立 UDP socket（§7.4）。
        let bind_ip = crate::p2p::discover_host_addr()
            .map(|a| a.ip())
            .unwrap_or(std::net::IpAddr::from([0, 0, 0, 0]));
        let sock = tokio::net::UdpSocket::bind(SocketAddr::new(bind_ip, 0))
            .await
            .map_err(|e| format!("udp bind: {}", e))?;
        let local = sock.local_addr().map_err(|e| format!("local_addr: {}", e))?;

        let mut rtc = Rtc::new(Instant::now());
        // host candidate（§7.2 第 1 层）。
        if let Ok(c) = Candidate::host(local, "udp") {
            rtc.add_local_candidate(c);
        }
        let answer = rtc
            .sdp_api()
            .accept_offer(offer)
            .map_err(|e| format!("accept_offer: {}", e))?;
        signal_out_tx
            .send(signal_out(
                "p2p_answer",
                peer_id,
                epoch,
                serde_json::json!({"sdp": answer.to_sdp_string(), "sdpType": "answer"}),
            ))
            .map_err(|_| "relay sink closed".to_string())?;

        // ── 第 3 步：srflx（§7.2 第 2 层）——**在 P2P 自己的 socket 上探测**，
        //     这样拿到的映射才对应这个 socket（换 socket 就换映射）。失败只用 host。
        if let Some(stun) = self.stun {
            // 探测期间不能消费掉发给 Rtc 的包：这里先只跑 STUN，
            // 期间到达的 DTLS/STUN(ICE) 包会被丢——ICE 会重传，可接受。
            if let Some(mapped) = crate::p2p::discover_srflx(&sock, stun).await {
                if let Ok(c) = Candidate::server_reflexive(mapped, local, "udp") {
                    let sdp = c.to_sdp_string();
                    rtc.add_local_candidate(c);
                    let _ = signal_out_tx.send(signal_out(
                        "p2p_candidate",
                        peer_id,
                        epoch,
                        serde_json::json!({
                            "candidate": sdp,
                            "sdpMid": "0",
                            "sdpMLineIndex": 0
                        }),
                    ));
                }
            }
        }
        // trickle 结束标记（§2.5）。
        let _ = signal_out_tx.send(signal_out(
            "p2p_candidate",
            peer_id,
            epoch,
            serde_json::json!({"candidate": "", "sdpMid": "0", "sdpMLineIndex": 0}),
        ));

        // ── 第 3.5 步：TURN relay —— 当前**不可用**，见下 ──
        //
        // 【重要 · 不要移除本段注释】
        // `p2p_turn` 已实现完整的 TURN 客户端（Allocate/CreatePermission/
        // ChannelBind/Refresh，SHA-1/MD5 均对过 RFC 向量），但 **str0m 0.26
        // 不支持 TURN**：其特性表把 `Turn` 标为 `:x:`，全库无任何 TURN 封装代码。
        //
        // 后果：即使我们申请到中继地址并作为 relay candidate 加进去，str0m
        // 只会把**裸包**直接发往该地址（它把 relay 地址当成普通 socket），
        // 而 TURN 服务器要求 ChannelData/Send-indication 封装 —— 于是该候选
        // 必然打不通，只会白白拖慢 ICE 收敛并占用公网带宽。
        //
        // 因此这里**故意不加入 relay 候选**。`self.turn` 仍被保留（凭据获取与
        // 解析链路已就绪并有测试），等换用支持 TURN 的栈（或自行在 socket 层
        // 做 ChannelData 封装）后，把下面的 `if false` 去掉即可启用。
        //
        // 现状影响：P2P 只在「至少一侧非对称 NAT」时成功，其余自动回落后台中继
        // —— 功能完全不受损，只是没省下那部分中继带宽。
        if false && !self.turn.is_empty() {
            for server in &self.turn {
                match crate::p2p_turn::allocate(&sock, server).await {
                    Ok((alloc, _realm, _nonce)) => {
                        if let Ok(c) = Candidate::relayed(alloc.relayed, local, "udp") {
                            let sdp = c.to_sdp_string();
                            rtc.add_local_candidate(c);
                            let _ = signal_out_tx.send(signal_out(
                                "p2p_candidate",
                                peer_id,
                                epoch,
                                serde_json::json!({
                                    "candidate": sdp,
                                    "sdpMid": "0",
                                    "sdpMLineIndex": 0
                                }),
                            ));
                            debug!(peer = %peer_id, lifetime = alloc.lifetime, "p2p: turn relay candidate added");
                        }
                        // 只取第一台可用的 TURN：多台竞速会额外占用公网带宽，
                        // 且 coturn 集群一般同机房，收益极小。
                        break;
                    }
                    Err(e) => {
                        // 401（凭据过期）/ 超时 / DNS 失败都只是「少一层」，
                        // 绝不因此中断 P2P —— 最差回落后台中继。
                        debug!(peer = %peer_id, err = %e, "p2p: turn allocate failed; continuing without relay");
                    }
                }
            }
        }

        // ── 第 4 步：出站通道 + 共享状态 ──
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
        let state = Arc::new(PeerState {
            peer_id: peer_id.to_string(),
            device_id: self.device_id.clone(),
            key: session_key,
            guard: tokio::sync::Mutex::new(crate::p2p_crypto::AuthReplayGuard::new()),
            tx_seq: Default::default(),
            rx_seq: Default::default(),
            frag_seq: Default::default(),
            inflight: Arc::new(AtomicUsize::new(0)),
            reassembler: tokio::sync::Mutex::new(crate::p2p::Reassembler::new()),
            out: out_tx.clone(),
        });
        let mut authed = Authed::No;
        let mut channel: Option<ChannelId> = None;
        let mut sink_id: Option<crate::device_link::SinkId> = None;
        let mut last_rx = Instant::now();
        // 【P0 · 端到端联调抓出】背压挂起队列。旧实现是 `Option<String>`（只存一片）：
        // 一条 200KB 消息分 4 片，第 1 片触发背压后第 2~4 片被 `break` 直接丢弃，
        // 对端永远收不齐 → 整条消息永久损坏（且只有大消息才炸，小消息全绿）。
        // 现在用有界队列逐片续发；仍写不进去才断链，绝不无限堆积。
        let mut pending_writes: std::collections::VecDeque<String> =
            std::collections::VecDeque::new();
        let mut buf = vec![0u8; 2048];
        let deadline = Instant::now() + CONNECT_DEADLINE;

        let result: Result<(), String> = 'drive: loop {
            // ── 排空 poll_output（Sans-IO 铁律：每次 mutation 后必须排干）──
            // poll_output 必然以 Timeout 收尾；用 Option 表达「还没排干」的中间态，
            // 避免赋一个永远会被覆盖的初值（clippy::unused_assignments）。
            let mut next_timeout: Option<Instant> = None;
            loop {
                match rtc.poll_output() {
                    Ok(Output::Timeout(t)) => {
                        next_timeout = Some(t);
                        break;
                    }
                    Ok(Output::Transmit(t)) => {
                        let contents: Vec<u8> = t.contents.into();
                        if sock.send_to(&contents, t.destination).await.is_err() {
                            break 'drive Err("udp send failed".to_string());
                        }
                    }
                    Ok(Output::Event(e)) => {
                        match e {
                            Event::ChannelOpen(id, label) => {
                                // §3：DataChannel 的 protocol 必须是 gwork-v2。
                                let proto_ok = rtc
                                    .channel(id)
                                    .and_then(|c| c.config().map(|cfg| cfg.protocol.clone()))
                                    .map(|p| p == DC_PROTOCOL)
                                    .unwrap_or(false);
                                if !proto_ok {
                                    warn!(peer = %peer_id, label = %label, "p2p: refusing datachannel with wrong protocol");
                                    break 'drive Err("datachannel protocol mismatch".to_string());
                                }
                                info!(peer = %peer_id, "p2p: datachannel open");
                                channel = Some(id);
                                if let Some(mut c) = rtc.channel(id) {
                                    c.set_buffered_amount_low_threshold(BUFFER_HIGH_WATER / 2);
                                }
                            }
                            Event::ChannelData(ChannelData { id, data, .. }) => {
                                if Some(id) != channel {
                                    continue;
                                }
                                last_rx = Instant::now();
                                let Ok(text) = std::str::from_utf8(&data) else {
                                    break 'drive Err("datachannel payload not utf8".to_string());
                                };
                                match handle_dc_text(&state, &mut authed, text).await {
                                    Err(e) => break 'drive Err(e),
                                    Ok(None) => {}
                                    Ok(Some(DcOutcome::AuthOk(reply))) => {
                                        // §3.1：鉴权通过，此刻才允许把 sink 挂进扇出表。
                                        if sink_id.is_none() {
                                            sink_id = Some(self.sinks.add(out_tx.clone()));
                                            info!(peer = %peer_id, "p2p: authenticated; direct transport active");
                                        }
                                        // 【P0 · 端到端联调抓出】p2p_auth_ok 必须**明文直写** DataChannel：
                                        // 移动端 onChannelText 先判 type===p2p_auth_ok（明文），再走 gwork_frag。
                                        // 若经 out_tx 发出会被 seal+分片，手机永远等不到鉴权确认；
                                        // 更早的实现连回发都没有 —— P2P 永远打不通（桌面却以为已就绪）。
                                        if let Some(cid) = channel {
                                            if let Some(mut c) = rtc.channel(cid) {
                                                let _ = c.write(false, reply.as_bytes());
                                            }
                                        }
                                    }
                                    Ok(Some(DcOutcome::Control(reply))) => {
                                        // §1.2 的 429 等控制信封：加密后回对端。
                                        let _ = out_tx.send(reply);
                                    }
                                    Ok(Some(DcOutcome::Business(reply))) => {
                                        // 【P0 · 端到端联调抓出】所有业务信封（含心跳 ping）都必须交给
                                        // dispatch —— 旧实现只对 req 转发、其余原样回弹，
                                        // 导致 ping 得不到 pong、手机 75s 看门狗把链路判死。
                                        let guard = InflightGuard::acquire(state.inflight.clone());
                                        let session = self.session.clone();
                                        let out = out_tx.clone();
                                        tokio::spawn(async move {
                                            let _g = guard;
                                            session.dispatch(&reply, &out);
                                        });
                                    }
                                }
                            }
                            Event::ChannelClose(_) => {
                                break 'drive Err("datachannel closed".to_string());
                            }
                            Event::ChannelBufferedAmountLow(_) => {
                                // 背压解除：把挂起的分片**全部**续发出去。
                                if let Some(cid) = channel {
                                    if let Some(mut c) = rtc.channel(cid) {
                                        while let Some(text) = pending_writes.pop_front() {
                                            if c.buffered_amount() > BUFFER_HIGH_WATER {
                                                pending_writes.push_front(text);
                                                break;
                                            }
                                            if c.write(false, text.as_bytes()).is_err() {
                                                break 'drive Err("channel write failed".to_string());
                                            }
                                        }
                                    }
                                }
                            }
                            Event::Connected => {
                                info!(peer = %peer_id, "p2p: ice+dtls connected");
                            }
                            Event::IceConnectionStateChange(st) => {
                                debug!(peer = %peer_id, state = ?st, "p2p: ice state");
                                // is 0.12 刻意没有 Failed/Closed 变体（源码注释：
                                // "The failed and closed state doesn't really have
                                // a mapping in this implementation. We never end
                                // trickle ice and it's always possible to come back"）。
                                // 因此判死只能靠 Disconnected + 我们的 75s 看门狗，
                                // 不能指望 Failed 事件——这里只记日志，绝不误判死。
                                if st.is_disconnected() {
                                    debug!(peer = %peer_id, "p2p: ice disconnected; idle watchdog will decide");
                                }
                            }
                            Event::Closed => break 'drive Err("rtc closed".to_string()),
                            _ => {} // Event 是 non_exhaustive，必须有兜底
                        }
                    }
                    Err(e) => break 'drive Err(format!("poll_output: {}", e)),
                }
            }

            // ── 等下一个事件 ──
            let now = Instant::now();
            let sleep_until = next_timeout.unwrap_or(now).min(now + Duration::from_millis(500));
            tokio::select! {
                _ = cancel.cancelled() => break 'drive Ok(()),

                // 超时：把时间推给 Rtc（Sans-IO 需要显式喂时间）
                _ = tokio::time::sleep_until(sleep_until.into()) => {
                    if now > deadline && channel.is_none() {
                        break 'drive Err("connect deadline exceeded".to_string());
                    }
                    if last_rx.elapsed() > IDLE_DEAD {
                        break 'drive Err("idle 75s; link considered dead".to_string());
                    }
                    if rtc.handle_input(Input::Timeout(now)).is_err() {
                        break 'drive Err("handle timeout failed".to_string());
                    }
                }

                // 网络收包
                got = sock.recv_from(&mut buf) => {
                    let (n, source) = match got {
                        Ok(v) => v,
                        Err(_) => break 'drive Err("udp recv failed".to_string()),
                    };
                    last_rx = Instant::now();
                    let Ok(contents) = buf[..n].try_into() else {
                        continue; // 非 WebRTC 包，忽略
                    };
                    let input = Input::Receive(
                        Instant::now(),
                        str0m::net::Receive {
                            proto: Protocol::Udp,
                            source,
                            destination: local,
                            contents,
                        },
                    );
                    if rtc.handle_input(input).is_err() {
                        break 'drive Err("handle input failed".to_string());
                    }
                }

                // 出站业务数据（扇出表 / res / pong）
                msg = out_rx.recv(), if channel.is_some() => {
                    match msg {
                        None => break 'drive Err("out channel closed".to_string()),
                        Some(text) => {
                            // 出站队列兜底：绝不让它无限堆积。
                            if state.inflight.load(Ordering::SeqCst) > MAX_INFLIGHT_REQ * 64 {
                                break 'drive Err("outbound backlog too large".to_string());
                            }
                            let Some(cid) = channel else { continue };
                            let frags = state
                                .seal_and_fragment(text.as_bytes())
                                .ok_or_else(|| "seal failed".to_string())
                                .unwrap_or_default();
                            for f in frags {
                                if let Some(mut c) = rtc.channel(cid) {
                                    if c.buffered_amount() > BUFFER_HIGH_WATER {
                                        // 背压：本片与后续片**全部**入队，等 ChannelBufferedAmountLow 续发。
                                        if pending_writes.len() >= OUT_QUEUE_MAX {
                                            break 'drive Err("outbound backlog too large".to_string());
                                        }
                                        pending_writes.push_back(f);
                                        continue;
                                    }
                                    if c.write(false, f.as_bytes()).is_err() {
                                        break 'drive Err("channel write failed".to_string());
                                    }
                                }
                            }
                        }
                    }
                }

                // 入站信令（trickle candidate）
                sig = rx.recv() => {
                    match sig {
                        None => break 'drive Err("signaling closed".to_string()),
                        Some(s) => {
                            match s.envelope.kind.as_str() {
                                "p2p_candidate" => {
                                    let c = s.envelope.candidate.trim();
                                    if c.is_empty() {
                                        continue; // end-of-candidates
                                    }
                                    match Candidate::from_sdp_string(c) {
                                        Ok(cand) => rtc.add_remote_candidate(cand),
                                        Err(e) => debug!(peer = %peer_id, error = ?e, "p2p: bad remote candidate"),
                                    }
                                }
                                other => debug!(peer = %peer_id, kind = other, "p2p: unexpected signaling"),
                            }
                        }
                    }
                }
            }
        };

        // ── 收尾：务必摘掉自己的 sink（否则内核帧会写进死通道）──
        if let Some(id) = sink_id {
            self.sinks.remove(id);
        }
        let _ = rtc.close();
        result
    }
}

/// peerId 形状校验（与后台 `ValidGworkPeerId` 同口径：`peer-` + 1..56 个
/// `[a-zA-Z0-9-_]`，总长 ≤ 64）。后台已校验一次，这里是纵深防御。
pub(crate) fn valid_peer_id(peer_id: &str) -> bool {
    let Some(rest) = peer_id.strip_prefix("peer-") else {
        return false;
    };
    if rest.is_empty() || peer_id.len() > 64 {
        return false;
    }
    rest.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 出站队列容量上限（单测断言用：证明我们不靠无限队列「解决」背压）。
#[cfg(test)]
pub(crate) const fn out_queue_cap() -> usize {
    OUT_QUEUE_MAX
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_id_shape_matches_the_backend_contract() {
        assert!(valid_peer_id("peer-1a2b3c4d"));
        assert!(valid_peer_id("peer-a_b-C9"));
        assert!(!valid_peer_id(""), "empty");
        assert!(!valid_peer_id("peer-"), "prefix only");
        assert!(!valid_peer_id("dev-12345678"), "wrong prefix");
        assert!(!valid_peer_id("peer-../../etc/passwd"), "path chars");
        assert!(!valid_peer_id("peer-空格"), "non-ascii");
        assert!(!valid_peer_id(&format!("peer-{}", "a".repeat(60))), "over 64 total");
    }

    /// 契约值回归锁：这些数字与协议文档 §3.3/§4 绑定，擅自改会让两端失配。
    #[test]
    fn contract_constants_have_their_documented_values() {
        assert_eq!(IDLE_DEAD, Duration::from_secs(75));
        assert_eq!(DC_PROTOCOL, "gwork-v2");
        assert_eq!(MAX_INFLIGHT_REQ, 32);
        assert!(out_queue_cap() > 0, "outbound queue must be bounded");
    }

    // ─── 端到端回环联调（真实 str0m + 真实 UDP socket）─────────────────────────
    //
    // 上面都是纯逻辑单测；本节把 `negotiate_and_run` 的**整条驱动循环**跑起来：
    // 一个真实的 str0m offerer（扮演手机）经内存信令通道与 `P2pHub`（桌面 answerer）
    // 完成 hello→accept→offer→answer→candidate→DTLS→SCTP→DataChannel→p2p_auth，
    // 再跑真实的 AES-GCM 分片业务帧往返。
    //
    // 这是唯一能覆盖 Sans-IO 铁律（「每次 mutation 后排干 poll_output」）的地方——
    // 该循环写错时编译期完全无感，只有真机联调才炸。
    mod e2e {
        use super::*;
        use crate::p2p::{handle_dc_text, Authed, PeerState};
        use crate::p2p_crypto::{AuthReplayGuard, KeyPair, SessionKey};
        use str0m::channel::ChannelConfig;

        const PEER: &str = "peer-e2e0001";
        const DEVICE: &str = "dev-e2e0001";

        /// 手机侧的一次性 peer 状态（与 `negotiate_and_run` 里桌面侧的对称）。
        fn phone_state(key: SessionKey) -> PeerState {
            let (tx, _rx) = mpsc::unbounded_channel();
            PeerState {
                peer_id: PEER.to_string(),
                device_id: DEVICE.to_string(),
                key,
                guard: tokio::sync::Mutex::new(AuthReplayGuard::new()),
                tx_seq: Default::default(),
                rx_seq: Default::default(),
                frag_seq: Default::default(),
                inflight: Arc::new(AtomicUsize::new(0)),
                reassembler: tokio::sync::Mutex::new(crate::p2p::Reassembler::new()),
                out: tx,
            }
        }

        /// 绑定一个 UDP socket，并返回「对端可达」的候选地址。
        ///
        /// 桌面侧 discover_host_addr() 选的是**出口网卡地址**（不是 127.0.0.1），
        /// 因此手机侧必须用同一张网卡的地址做 candidate，否则两端 candidate
        /// 互相不可达，ICE 永远连不上。
        async fn bind_reachable() -> (tokio::net::UdpSocket, SocketAddr) {
            let sock = tokio::net::UdpSocket::bind("0.0.0.0:0").await.unwrap();
            let port = sock.local_addr().unwrap().port();
            let ip = crate::p2p::discover_host_addr()
                .map(|a| a.ip())
                .unwrap_or(std::net::IpAddr::from([127, 0, 0, 1]));
            (sock, SocketAddr::new(ip, port))
        }

        /// 从一条信令文本里取字段。
        fn field<'a>(env: &'a serde_json::Value, k: &str) -> &'a str {
            env.get(k).and_then(|v| v.as_str()).unwrap_or("")
        }

        /// 驱动 offerer 直到某条件成立。`step` 返回 true 表示目标达成。
        ///
        /// `to_desktop` 是桌面侧的信令发送端（桌面发给手机的信令经它回到手机）。
        async fn drive_offerer(
            rtc: &mut Rtc,
            sock: &tokio::net::UdpSocket,
            local: SocketAddr,
            pending: &mut Vec<serde_json::Value>,
            state: &PeerState,
            authed: &mut Authed,
            want: &mut dyn FnMut(&mut Rtc, Authed, &[serde_json::Value]) -> bool,
            deadline: Duration,
        ) -> Result<(), String> {
            let end = Instant::now() + deadline;
            let mut buf = vec![0u8; 2048];
            while !want(rtc, *authed, pending) {
                if Instant::now() > end {
                    return Err("offerer drive loop timed out".into());
                }
                // 排干 poll_output（Sans-IO 铁律）
                loop {
                    match rtc.poll_output() {
                        Ok(Output::Timeout(_)) => break,
                        Ok(Output::Transmit(t)) => {
                            let c: Vec<u8> = t.contents.into();
                            sock.send_to(&c, t.destination)
                                .await
                                .map_err(|e| format!("offerer send: {}", e))?;
                        }
                        Ok(Output::Event(e)) => match e {
                            Event::ChannelData(ChannelData { data, .. }) => {
                                let text = std::str::from_utf8(&data)
                                    .map_err(|_| "dc payload not utf8".to_string())?;
                                // p2p_auth_ok 是桌面给 offerer 的**明文**确认，
                                // 桌面侧 handle_dc_text 只处理 p2p_auth/gwork_frag，
                                // 因此这里按移动端 gwork-p2p-session 的口径自行翻转状态。
                                let is_auth_ok = serde_json::from_str::<serde_json::Value>(text)
                                    .ok()
                                    .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(|t| t == "p2p_auth_ok"))
                                    .unwrap_or(false);
                                if is_auth_ok {
                                    *authed = Authed::Yes;
                                } else {
                                    match handle_dc_text(state, authed, text).await? {
                                        Some(DcOutcome::Business(reply))
                                        | Some(DcOutcome::Control(reply)) => {
                                            pending.push(serde_json::from_str(&reply).unwrap())
                                        }
                                        Some(DcOutcome::AuthOk(_)) | None => {}
                                    }
                                }
                            }
                            Event::Connected | Event::ChannelOpen(_, _) => {}
                            _ => {}
                        },
                        Err(e) => return Err(format!("offerer poll_output: {}", e)),
                    }
                }
                if want(rtc, *authed, pending) {
                    break;
                }
                let next = Instant::now() + Duration::from_millis(20);
                tokio::select! {
                    _ = tokio::time::sleep_until(next.into()) => {
                        rtc.handle_input(Input::Timeout(Instant::now()))
                            .map_err(|e| format!("offerer timeout: {}", e))?;
                    }
                    got = sock.recv_from(&mut buf) => {
                        let (n, source) = got.map_err(|e| format!("offerer recv: {}", e))?;
                        let Ok(contents) = buf[..n].try_into() else { continue };
                        rtc.handle_input(Input::Receive(
                            Instant::now(),
                            str0m::net::Receive {
                                proto: Protocol::Udp,
                                source,
                                destination: local,
                                contents,
                            },
                        ))
                        .map_err(|e| format!("offerer input: {}", e))?;
                    }
                }
            }
            Ok(())
        }

        /// 固定时长的驱动（不做谓词判定）。
        ///
        /// `drive_offerer` 的 `while !want(..)` 在 want 恒为 false 时会**立刻**退出，
        /// 用它做「写一片 → 泵一轮」会把刚写的分片卡在出站队列里发不出去。
        async fn pump(
            rtc: &mut Rtc,
            sock: &tokio::net::UdpSocket,
            local: SocketAddr,
            state: &PeerState,
            authed: &mut Authed,
            pending: &mut Vec<serde_json::Value>,
            dur: Duration,
        ) {
            let end = Instant::now() + dur;
            let mut buf = vec![0u8; 2048];
            while Instant::now() < end {
                loop {
                    match rtc.poll_output() {
                        Ok(Output::Timeout(_)) => break,
                        Ok(Output::Transmit(t)) => {
                            let c: Vec<u8> = t.contents.into();
                            if sock.send_to(&c, t.destination).await.is_err() {
                                return;
                            }
                        }
                        Ok(Output::Event(e)) => match e {
                            Event::ChannelData(ChannelData { data, .. }) => {
                                let Ok(text) = std::str::from_utf8(&data) else { continue };
                                let is_auth_ok = serde_json::from_str::<serde_json::Value>(text)
                                    .ok()
                                    .and_then(|v| {
                                        v.get("type").and_then(|t| t.as_str()).map(|t| t == "p2p_auth_ok")
                                    })
                                    .unwrap_or(false);
                                if is_auth_ok {
                                    *authed = Authed::Yes;
                                } else {
                                    match handle_dc_text(state, authed, text).await {
                                        Ok(Some(DcOutcome::Business(reply)))
                                        | Ok(Some(DcOutcome::Control(reply))) => {
                                            pending.push(serde_json::from_str(&reply).unwrap())
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            _ => {}
                        },
                        Err(_) => return,
                    }
                }
                let next = Instant::now() + Duration::from_millis(10);
                tokio::select! {
                    _ = tokio::time::sleep_until(next.into()) => {
                        let _ = rtc.handle_input(Input::Timeout(Instant::now()));
                    }
                    got = sock.recv_from(&mut buf) => {
                        let Ok((n, source)) = got else { return };
                        let Ok(contents) = buf[..n].try_into() else { continue };
                        let _ = rtc.handle_input(Input::Receive(
                            Instant::now(),
                            str0m::net::Receive {
                                proto: Protocol::Udp,
                                source,
                                destination: local,
                                contents,
                            },
                        ));
                    }
                }
            }
        }

        /// 完整跑一次：协商 → DataChannel → 鉴权 → 业务帧往返 → 断言。
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        async fn full_negotiation_auth_and_business_roundtrip() {
            let cancel = CancellationToken::new();
            let sinks = crate::device_link::PeerSinks::new();
            // 内核 origin 指向一个不存在的端口：ping 走 dispatch 的 Incoming::Ping
            // 分支，不会碰网络，因此这里可以安全地用假 origin。
            let client = reqwest::Client::new();
            let session = Arc::new(crate::device_link::PeerSession::new(
                "http://127.0.0.1:1",
                &None,
                &client,
                sinks.clone(),
                &cancel,
            ));
            let hub = Arc::new(P2pHub::new(
                sinks.clone(),
                session,
                &cancel,
                DEVICE,
                None, // 不做 STUN：回环用 host candidate 即可
                Vec::new(),
            ));

            // ── 手机：发 p2p_hello ──
            let phone_kp = KeyPair::generate();
            let (sig_tx, mut sig_rx) = mpsc::unbounded_channel::<String>();

            hub.on_signal(Signal {
                envelope: crate::p2p::SignalIn {
                    kind: "p2p_hello".into(),
                    peer_id: PEER.into(),
                    epoch: 1,
                    sdp: String::new(),
                    pk: phone_kp.public_b64(),
                    candidate: String::new(),
                    sdp_mid: String::new(),
                    sdp_mline_index: None,
                    ts: crate::p2p_crypto::now_ms(),
                },
                out: sig_tx.clone(),
            })
            .await;

            // ── 手机：收 p2p_accept ──
            let accept = tokio::time::timeout(Duration::from_secs(10), sig_rx.recv())
                .await
                .expect("accept must arrive")
                .expect("accept channel open");
            let accept_v: serde_json::Value = serde_json::from_str(&accept).unwrap();
            assert_eq!(field(&accept_v, "type"), "p2p_accept");
            let desktop_pk = field(&accept_v, "pk").to_string();
            assert!(!desktop_pk.is_empty(), "p2p_accept must carry the desktop public key");

            let key = phone_kp
                .derive_session_key(&desktop_pk, PEER, DEVICE)
                .expect("ECDH must derive a session key");

            // ── 手机：建 Rtc + socket，建 DataChannel，发 offer ──
            let (sock, local) = bind_reachable().await;
            let mut rtc = Rtc::new(Instant::now());
            rtc.add_local_candidate(Candidate::host(local, "udp").unwrap());
            let mut changes = rtc.sdp_api();
            let chan = changes.add_channel_with_config(ChannelConfig {
                label: "gwork".into(),
                ordered: true,
                reliability: Default::default(),
                negotiated: None,
                protocol: DC_PROTOCOL.into(),
            });
            let (offer, pending) = changes.apply().expect("offerer must produce an offer");

            let offer_sig = crate::p2p::signal_out(
                "p2p_offer",
                PEER,
                1,
                serde_json::json!({"sdp": offer.to_sdp_string(), "sdpType": "offer"}),
            );
            hub.on_signal(Signal {
                envelope: serde_json::from_str(&offer_sig).unwrap(),
                out: sig_tx.clone(),
            })
            .await;

            // ── 手机：收 p2p_answer ──
            let answer = tokio::time::timeout(Duration::from_secs(10), sig_rx.recv())
                .await
                .expect("answer must arrive")
                .expect("answer channel open");
            let answer_v: serde_json::Value = serde_json::from_str(&answer).unwrap();
            assert_eq!(field(&answer_v, "type"), "p2p_answer");
            let answer_sdp = str0m::change::SdpAnswer::from_sdp_string(field(&answer_v, "sdp"))
                .expect("answer sdp must parse");
            rtc.sdp_api()
                .accept_answer(pending, answer_sdp)
                .expect("accept_answer must succeed");

            // ── 手机：把桌面发来的 trickle candidate 喂进去（含 end-of-candidates）──
            while let Ok(Some(text)) = tokio::time::timeout(Duration::from_millis(300), sig_rx.recv()).await {
                let v: serde_json::Value = serde_json::from_str(&text).unwrap();
                if field(&v, "type") != "p2p_candidate" {
                    continue;
                }
                let c = field(&v, "candidate").trim().to_string();
                if c.is_empty() {
                    break; // end-of-candidates
                }
                if let Ok(cand) = Candidate::from_sdp_string(&c) {
                    rtc.add_remote_candidate(cand);
                }
            }

            // ── 手机：驱动到 DataChannel open，然后发 p2p_auth ──
            let state = phone_state(key.clone());
            let mut authed = Authed::No;
            {
                let mut want = |r: &mut Rtc, _a: Authed, _p: &[serde_json::Value]| {
                    r.channel(chan).is_some()
                };
                // DataChannel 初始未 open：先把连接打起来。
                let mut pending: Vec<serde_json::Value> = Vec::new();
                drive_offerer(
                    &mut rtc,
                    &sock,
                    local,
                    &mut pending,
                    &state,
                    &mut authed,
                    &mut want,
                    Duration::from_secs(20),
                )
                .await
                .expect("must reach DataChannel open");
            }
            assert!(
                rtc.channel(chan).is_some(),
                "desktop answerer must open the DataChannel"
            );

            // 发首帧 p2p_auth（§3.1）。
            let ts = crate::p2p_crypto::now_ms();
            let mac = key.auth_mac(PEER, DEVICE, ts);
            {
                let mut c = rtc.channel(chan).expect("channel");
                c.write(
                    false,
                    serde_json::json!({"type":"p2p_auth","peerId":PEER,"ts":ts,"mac":mac})
                        .to_string()
                        .as_bytes(),
                )
                .expect("auth write");
            }

            // 驱动到鉴权通过（桌面回 p2p_auth_ok）。
            let mut pending: Vec<serde_json::Value> = Vec::new();
            let mut auth_ok = false;
            {
                let mut want = |_r: &mut Rtc, a: Authed, _p: &[serde_json::Value]| {
                    auth_ok = a == Authed::Yes;
                    auth_ok
                };
                drive_offerer(
                    &mut rtc,
                    &sock,
                    local,
                    &mut pending,
                    &state,
                    &mut authed,
                    &mut want,
                    Duration::from_secs(20),
                )
                .await
                .expect("must reach p2p_auth_ok");
            }
            assert!(auth_ok, "desktop must accept a correctly-signed p2p_auth");
            assert_eq!(
                sinks.len(),
                1,
                "authenticated peer must be attached to the fan-out table"
            );

            // ── 业务帧往返：手机 → 桌面（ping → pong）──
            let plain = r#"{"type":"ping"}"#;
            let frags = state.seal_and_fragment(plain.as_bytes()).expect("seal");
            for f in &frags {
                let mut c = rtc.channel(chan).expect("channel");
                c.write(false, f.as_bytes()).expect("frag write");
            }

            let mut pending: Vec<serde_json::Value> = Vec::new();
            let mut got_pong = false;
            {
                let mut want = |_r: &mut Rtc, _a: Authed, p: &[serde_json::Value]| {
                    got_pong = p
                        .iter()
                        .any(|v| v.get("type").and_then(|t| t.as_str()) == Some("pong"));
                    got_pong
                };
                drive_offerer(
                    &mut rtc,
                    &sock,
                    local,
                    &mut pending,
                    &state,
                    &mut authed,
                    &mut want,
                    Duration::from_secs(20),
                )
                .await
                .expect("ping must be answered");
            }
            assert!(got_pong, "desktop must answer a business ping over the direct link");

            // ── 大负载往返（跨分片，验证桌面重组）──
            let big = format!(
                r#"{{"type":"ping","pad":"{}"}}"#,
                "z".repeat(200_000)
            );
            let frags = state.seal_and_fragment(big.as_bytes()).expect("seal big");
            assert!(frags.len() > 1, "200KB must fragment");
            // 逐片写 + 逐片排干 poll_output：一次写 5×86KB 会超出 SCTP 发送窗口，
            // 中间几片被丢弃（对端只收到首尾）。真实实现靠 bufferedAmount 背压，
            // 这里用「写一片 → 驱动一轮」等效。
            // 【测试陷阱】pump 期间收到的 pong 必须进**同一个** pending2：
            // 用临时 scratch 会让 pong 被消费掉（rx_seq 已推进），后续断言永远看不到。
            let mut pending2: Vec<serde_json::Value> = Vec::new();
            for f in &frags {
                {
                    let mut c = rtc.channel(chan).expect("channel");
                    c.write(false, f.as_bytes()).expect("frag write");
                }
                pump(
                    &mut rtc,
                    &sock,
                    local,
                    &state,
                    &mut authed,
                    &mut pending2,
                    Duration::from_millis(120),
                )
                .await;
            }
            let mut got_pong2 = false;
            {
                let mut want = |_r: &mut Rtc, _a: Authed, p: &[serde_json::Value]| {
                    got_pong2 = p
                        .iter()
                        .any(|v| v.get("type").and_then(|t| t.as_str()) == Some("pong"));
                    got_pong2
                };
                drive_offerer(
                    &mut rtc,
                    &sock,
                    local,
                    &mut pending2,
                    &state,
                    &mut authed,
                    &mut want,
                    Duration::from_secs(30),
                )
                .await
                .expect("large ping must be answered");
            }
            assert!(got_pong2, "desktop must reassemble and answer a 200KB fragmented ping");

            cancel.cancel();
        }

        /// 安全红线回归：未鉴权的 peer 发业务帧必须断链，**且绝不能**挂进扇出表。
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        async fn unauthenticated_peer_never_reaches_the_fanout_table() {
            let cancel = CancellationToken::new();
            let sinks = crate::device_link::PeerSinks::new();
            let client = reqwest::Client::new();
            let session = Arc::new(crate::device_link::PeerSession::new(
                "http://127.0.0.1:1",
                &None,
                &client,
                sinks.clone(),
                &cancel,
            ));
            let hub = Arc::new(P2pHub::new(
                sinks.clone(),
                session,
                &cancel,
                DEVICE,
                None,
                Vec::new(),
            ));

            let phone_kp = KeyPair::generate();
            let (sig_tx, mut sig_rx) = mpsc::unbounded_channel::<String>();
            hub.on_signal(Signal {
                envelope: crate::p2p::SignalIn {
                    kind: "p2p_hello".into(),
                    peer_id: PEER.into(),
                    epoch: 1,
                    sdp: String::new(),
                    pk: phone_kp.public_b64(),
                    candidate: String::new(),
                    sdp_mid: String::new(),
                    sdp_mline_index: None,
                    ts: crate::p2p_crypto::now_ms(),
                },
                out: sig_tx.clone(),
            })
            .await;

            let accept = tokio::time::timeout(Duration::from_secs(10), sig_rx.recv())
                .await
                .expect("accept must arrive")
                .expect("open");
            let accept_v: serde_json::Value = serde_json::from_str(&accept).unwrap();
            let key = phone_kp
                .derive_session_key(field(&accept_v, "pk"), PEER, DEVICE)
                .expect("derive");

            let (sock, local) = bind_reachable().await;
            let mut rtc = Rtc::new(Instant::now());
            rtc.add_local_candidate(Candidate::host(local, "udp").unwrap());
            let mut changes = rtc.sdp_api();
            let chan = changes.add_channel_with_config(ChannelConfig {
                label: "gwork".into(),
                ordered: true,
                reliability: Default::default(),
                negotiated: None,
                protocol: DC_PROTOCOL.into(),
            });
            let (offer, pending) = changes.apply().expect("offerer must produce an offer");
            let offer_sig = crate::p2p::signal_out(
                "p2p_offer",
                PEER,
                1,
                serde_json::json!({"sdp": offer.to_sdp_string(), "sdpType": "offer"}),
            );
            hub.on_signal(Signal {
                envelope: serde_json::from_str(&offer_sig).unwrap(),
                out: sig_tx.clone(),
            })
            .await;

            let answer = tokio::time::timeout(Duration::from_secs(10), sig_rx.recv())
                .await
                .expect("answer").expect("open");
            let answer_v: serde_json::Value = serde_json::from_str(&answer).unwrap();
            let answer_sdp =
                str0m::change::SdpAnswer::from_sdp_string(field(&answer_v, "sdp")).unwrap();
            rtc.sdp_api().accept_answer(pending, answer_sdp).unwrap();

            while let Ok(Some(text)) =
                tokio::time::timeout(Duration::from_millis(300), sig_rx.recv()).await
            {
                let v: serde_json::Value = serde_json::from_str(&text).unwrap();
                if field(&v, "type") != "p2p_candidate" {
                    continue;
                }
                let c = field(&v, "candidate").trim().to_string();
                if c.is_empty() {
                    break;
                }
                if let Ok(cand) = Candidate::from_sdp_string(&c) {
                    rtc.add_remote_candidate(cand);
                }
            }

            // 驱动到 channel 可用
            let state = phone_state(key.clone());
            let mut authed = Authed::No;
            let mut pending: Vec<serde_json::Value> = Vec::new();
            {
                let mut want = |r: &mut Rtc, _a: Authed, _p: &[serde_json::Value]| {
                    r.channel(chan).is_some()
                };
                drive_offerer(
                    &mut rtc,
                    &sock,
                    local,
                    &mut pending,
                    &state,
                    &mut authed,
                    &mut want,
                    Duration::from_secs(20),
                )
                .await
                .expect("must reach DataChannel open");
            }

            // ⚠️ 跳过 p2p_auth，直接发业务帧 → 桌面必须断链。
            let frags = state.seal_and_fragment(br#"{"type":"ping"}"#).expect("seal");
            for f in &frags {
                let mut c = rtc.channel(chan).expect("channel");
                let _ = c.write(false, f.as_bytes());
            }

            // 给桌面一点时间处理并断链。
            let mut pending2: Vec<serde_json::Value> = Vec::new();
            {
                let mut want = |_r: &mut Rtc, _a: Authed, _p: &[serde_json::Value]| false;
                let _ = drive_offerer(
                    &mut rtc,
                    &sock,
                    local,
                    &mut pending2,
                    &state,
                    &mut authed,
                    &mut want,
                    Duration::from_secs(3),
                )
                .await;
            }

            assert_eq!(
                sinks.len(),
                0,
                "an unauthenticated peer must NEVER be attached to the fan-out table"
            );
            assert!(
                !pending2.iter().any(|v| v.get("type").and_then(|t| t.as_str()) == Some("pong")),
                "an unauthenticated peer must not receive any business reply"
            );

            cancel.cancel();
        }
    }
}
