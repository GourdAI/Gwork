//! Desktop WebRTC DataChannel transport, driven by str0m's sans-IO API.
//! Each peer is authorized by a mobile offer relayed over the authenticated WSS;
//! its task and sinks are strictly children of that WSS connection.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use futures_util::{stream::FuturesUnordered, StreamExt};
use serde::{Deserialize, Serialize};
use str0m::change::{SdpAnswer, SdpOffer};
use str0m::channel::{ChannelConfig, ChannelId};
use str0m::net::{Protocol, Receive, Transmit};
use str0m::{Candidate, Event, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::debug;

use crate::device_link::{PeerSession, PeerSinks, SinkId};

const CHANNEL_LABEL: &str = "gwork-v1";
const MAX_PEERS: usize = 8;
const MAX_CANDIDATES: usize = 64;
const MAX_ID_BYTES: usize = 64;
const MAX_SDP_BYTES: usize = 128 * 1024;
const MAX_CANDIDATE_BYTES: usize = 4 * 1024;
const MAX_DIRECT_TEXT_BYTES: usize = 12 * 1024;
const MAX_CHUNK_CHARS: usize = 2048;
const MAX_CHUNKS: usize = 8192;
const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_REASSEMBLIES: usize = 4;
const REASSEMBLY_TTL: Duration = Duration::from_secs(30);
const MAX_OUTBOX_MESSAGES: usize = 4096;
/// P2P peer 的 sink 队列容量。必须远大于 1：gate 订阅与列表提示会在同一个事件循环
/// 迭代里连发多帧，容量 1 时第二帧就会 `Full`（配合 send_all 的「满只丢帧」不会摘
/// sink，但帧会丢），因此按 gate 突发量级给足。
const PEER_SINK_CAPACITY: usize = 256;
const MAX_CHUNK_TRANSMIT_BATCH: usize = 8;
const MAX_OUTBOX_BYTES: usize = 32 * 1024 * 1024;
const MAX_CHANNEL_MESSAGE_BYTES: usize = 16 * 1024;
const NEGOTIATION_TIMEOUT: Duration = Duration::from_secs(15);
const STUN_TIMEOUT: Duration = Duration::from_millis(1200);

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IceConfig {
    pub enabled: bool,
    #[serde(default)]
    pub ice_servers: Vec<IceServer>,
    #[serde(default)]
    pub expires_at: i64,
    #[serde(default)]
    pub received_at_unix: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IceServer {
    pub urls: Vec<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub credential: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RtcSignal {
    #[serde(rename = "type")]
    envelope_type: String,
    peer_id: String,
    session_id: String,
    kind: String,
    #[serde(default)]
    payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OutSignal<'a> {
    #[serde(rename = "type")]
    envelope_type: &'static str,
    peer_id: &'a str,
    session_id: &'a str,
    kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    payload: Option<serde_json::Value>,
}

#[derive(Clone)]
pub(crate) struct P2pHub {
    inner: Arc<HubInner>,
}

struct HubInner {
    state: Mutex<HashMap<String, PeerTask>>,
    session: PeerSession,
    sinks: PeerSinks,
    cancel: CancellationToken,
    ice_config: Mutex<Option<IceConfig>>,
}

pub(crate) struct P2pLifecycleGuard(P2pHub);

impl Drop for P2pLifecycleGuard {
    fn drop(&mut self) {
        self.0.close_all();
    }
}

struct PeerTask {
    session_id: String,
    cancel: CancellationToken,
    handle: JoinHandle<()>,
    sink_id: SinkId,
    command: mpsc::Sender<PeerCommand>,
    candidate_count: usize,
}

impl P2pHub {
    pub(crate) fn new(session: PeerSession, sinks: PeerSinks, cancel: CancellationToken) -> Self {
        Self {
            inner: Arc::new(HubInner {
                state: Mutex::new(HashMap::new()),
                session,
                sinks,
                cancel,
                ice_config: Mutex::new(None),
            }),
        }
    }

    /// Revokes peer sessions even if the enclosing WSS future is aborted.
    pub(crate) fn lifecycle_guard(&self) -> P2pLifecycleGuard {
        P2pLifecycleGuard(self.clone())
    }

    /// Signals reaching this method have already passed the authenticated WSS
    /// relay. Mobile-originated peerId is assigned/overwritten by admin.
    pub(crate) fn dispatch(&self, text: &str, relay_out: &mpsc::UnboundedSender<String>) {
        if text.len() > MAX_SDP_BYTES + 1024 {
            return;
        }
        // 后台判定该会话非法（并发上限 / 过期 / 重复 answer / 非法候选）时下发
        // rtc_error，且只带 sessionId。不回收的话桌面端会一直持有 str0m 会话直到
        // ICE 超时，手机侧则在等自己的协商超时。
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(text) {
            if value.get("type").and_then(|v| v.as_str()) == Some("rtc_error") {
                if let Some(session_id) = value.get("sessionId").and_then(|v| v.as_str()) {
                    if valid_id(session_id, MAX_ID_BYTES) {
                        self.close_session(session_id, relay_out);
                    }
                }
                return;
            }
        }
        let Ok(signal) = serde_json::from_str::<RtcSignal>(text) else {
            return;
        };
        if signal.envelope_type != "rtc"
            || !valid_id(&signal.peer_id, MAX_ID_BYTES)
            || !valid_id(&signal.session_id, MAX_ID_BYTES)
            || signal.kind == "offer"
                && signal
                    .payload
                    .as_ref()
                    .and_then(|p| p.get("sdp"))
                    .and_then(serde_json::Value::as_str)
                    .map(|s| s.len() > MAX_SDP_BYTES)
                    .unwrap_or(false)
            || signal.kind == "candidate"
                && signal
                    .payload
                    .as_ref()
                    .and_then(|p| p.get("candidate"))
                    .and_then(serde_json::Value::as_str)
                    .map(|s| s.len() > MAX_CANDIDATE_BYTES)
                    .unwrap_or(false)
        {
            return;
        }
        match signal.kind.as_str() {
            "offer" => self.start_offer(signal, relay_out),
            "candidate" => self.add_candidate(signal),
            "close" => self.close_peer(&signal.peer_id, &signal.session_id, relay_out),
            _ => {} // Desktop never accepts answer from mobile.
        }
    }

    pub(crate) fn update_config(&self, config: IceConfig) {
        let now = unix_now();
        let disable = !config.enabled || config.expires_at <= 0;
        if config.expires_at > now.saturating_add(24 * 60 * 60)
            || config.ice_servers.len() > 16
            || config.ice_servers.iter().any(|server| {
                server.urls.is_empty()
                    || server.urls.len() > 16
                    || server.urls.iter().any(|url| !valid_admin_ice_url(url))
                    || server
                        .username
                        .as_ref()
                        .map(|s| s.len() > 512)
                        .unwrap_or(false)
                    || server
                        .credential
                        .as_ref()
                        .map(|s| s.len() > 512)
                        .unwrap_or(false)
            })
        {
            return;
        }
        if let Ok(mut slot) = self.inner.ice_config.lock() {
            *slot = Some(config);
        }
        if disable {
            self.close_all();
        }
    }

    /// Called before WSS writer/task shutdown; this revokes every RTC task and sink.
    pub(crate) fn close_all(&self) {
        let peers = self
            .inner
            .state
            .lock()
            .map(|mut g| g.drain().map(|(_, p)| p).collect::<Vec<_>>())
            .unwrap_or_default();
        for peer in peers {
            peer.cancel.cancel();
            peer.handle.abort();
            // Sink cleanup is explicit below; aborting drops a task's future without
            // executing its async tail.
            self.inner.sinks.remove(peer.sink_id);
        }
    }

    fn start_offer(&self, signal: RtcSignal, relay_out: &mpsc::UnboundedSender<String>) {
        let Some(payload) = signal.payload.as_ref() else {
            return;
        };
        let Some(fields) = payload.as_object() else {
            return;
        };
        if fields.len() != 1 || !fields.contains_key("sdp") {
            return;
        }
        let Some(sdp) = payload.get("sdp").and_then(|v| v.as_str()) else {
            return;
        };
        if sdp.is_empty() || sdp.len() > MAX_SDP_BYTES {
            return;
        }
        let initial_candidate_count = sdp
            .lines()
            .filter(|line| line.starts_with("a=candidate:"))
            .count();
        if initial_candidate_count > MAX_CANDIDATES {
            return;
        }

        let config = self.inner.ice_config.lock().ok().and_then(|g| g.clone());
        let Some(config) = config else { return }; // Fail closed until admin config is received.
        if !config.enabled
            || config.expires_at <= 0
            || config.expires_at > config.received_at_unix.saturating_add(24 * 60 * 60)
            || config.expires_at <= config.received_at_unix
            || unix_now().saturating_sub(config.received_at_unix)
                >= config.expires_at.saturating_sub(config.received_at_unix)
        {
            self.close_all();
            return;
        }
        let key = signal.peer_id.clone(); // At most one RTC session per mobile peerId.
        let mut state = match self.inner.state.lock() {
            Ok(s) => s,
            Err(_) => return,
        };
        if state.contains_key(&key) || state.len() >= MAX_PEERS {
            return;
        }

        let cancel = self.inner.cancel.child_token();
        let (command_tx, command_rx) = mpsc::channel(128);
        let (sink_tx, sink_rx) = mpsc::channel(PEER_SINK_CAPACITY);
        let sink_id = self.inner.sinks.add_bounded(sink_tx);
        let context = PeerContext {
            peer_id: signal.peer_id.clone(),
            session_id: signal.session_id.clone(),
            offer_sdp: sdp.to_owned(),
            relay_out: relay_out.clone(),
            cancel: cancel.clone(),
            command_rx,
            command_tx: command_tx.clone(),
            sink_rx,
            sink_guard: SinkGuard {
                sinks: self.inner.sinks.clone(),
                id: Some(sink_id),
            },
            session: self.inner.session.clone(),
            ice_config: config,
            hub: Arc::downgrade(&self.inner),
            key: key.clone(),
        };
        let handle = tokio::spawn(run_peer(context));
        state.insert(
            key,
            PeerTask {
                session_id: signal.session_id,
                cancel,
                handle,
                sink_id,
                command: command_tx,
                candidate_count: initial_candidate_count,
            },
        );
    }

    fn add_candidate(&self, signal: RtcSignal) {
        let Some(payload) = signal.payload else {
            return;
        };
        let Some(fields) = payload.as_object() else {
            return;
        };
        if fields.keys().any(|k| {
            !matches!(
                k.as_str(),
                "candidate" | "sdpMid" | "sdpMLineIndex" | "usernameFragment"
            )
        }) {
            return;
        }
        for (key, value) in fields {
            match key.as_str() {
                "candidate" => {
                    if !value.is_string()
                        || value
                            .as_str()
                            .map(|s| s.is_empty() || s.len() > MAX_CANDIDATE_BYTES)
                            .unwrap_or(true)
                    {
                        return;
                    }
                }
                "sdpMid" | "usernameFragment" => {
                    if !value.is_null()
                        && (!value.is_string()
                            || value.as_str().map(|s| s.len() > 256).unwrap_or(true))
                    {
                        return;
                    }
                }
                "sdpMLineIndex" => {
                    // 后台契约允许 null（表示「未提供」，由 sdpMid 承担关联）；只有给了
                    // 非整数或超范围的值才丢整条候选。
                    if !value.is_null()
                        && value.as_u64().map(|v| v > u16::MAX as u64).unwrap_or(true)
                    {
                        return;
                    }
                }
                _ => return,
            }
        }
        let Some(raw) = payload.get("candidate").and_then(|v| v.as_str()) else {
            return;
        };
        if raw.starts_with("a=candidate:") || !raw.starts_with("candidate:") {
            return;
        }
        let has_mline_association = fields
            .get("sdpMid")
            .is_some_and(|value| value.as_str().is_some_and(|mid| !mid.is_empty()))
            || fields
                .get("sdpMLineIndex")
                .is_some_and(|value| value.as_u64().is_some());
        if !has_mline_association {
            return;
        }
        if raw
            .split_whitespace()
            .nth(2)
            .map(|p| !p.eq_ignore_ascii_case("udp"))
            .unwrap_or(true)
        {
            return;
        }
        let candidate: Candidate = match serde_json::from_value(payload) {
            Ok(c) => c,
            Err(_) => return,
        };
        if candidate.proto() != Protocol::Udp {
            return;
        }
        let mut state = match self.inner.state.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let Some(peer) = state.get_mut(&signal.peer_id) else {
            return;
        };
        if peer.session_id != signal.session_id || peer.candidate_count >= MAX_CANDIDATES {
            return;
        }
        peer.candidate_count += 1;
        if peer
            .command
            .try_send(PeerCommand::Candidate(candidate))
            .is_err()
        {
            peer.cancel.cancel();
        }
    }

    fn close_peer(
        &self,
        peer_id: &str,
        session_id: &str,
        relay_out: &mpsc::UnboundedSender<String>,
    ) {
        let mut state = match self.inner.state.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if state.get(peer_id).map(|p| p.session_id.as_str()) != Some(session_id) {
            return;
        }
        if let Some(peer) = state.remove(peer_id) {
            peer.cancel.cancel();
            peer.handle.abort();
            self.inner.sinks.remove(peer.sink_id);
        }
        send_signal(relay_out, peer_id, session_id, "close", None);
    }

    /// 后台 `rtc_error` 只带 sessionId（没有 peerId），按会话回收所有匹配的 peer。
    /// 先收集再逐个 close_peer：close_peer 自己也要抢 state 锁，不能持锁调用。
    fn close_session(&self, session_id: &str, relay_out: &mpsc::UnboundedSender<String>) {
        let peers: Vec<String> = match self.inner.state.lock() {
            Ok(g) => g
                .iter()
                .filter(|(_, peer)| peer.session_id == session_id)
                .map(|(peer_id, _)| peer_id.clone())
                .collect(),
            Err(_) => return,
        };
        for peer_id in peers {
            self.close_peer(&peer_id, session_id, relay_out);
        }
    }
}

struct SinkGuard {
    sinks: PeerSinks,
    id: Option<SinkId>,
}
impl Drop for SinkGuard {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            self.sinks.remove(id);
        }
    }
}

fn valid_id(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn valid_admin_ice_url(url: &str) -> bool {
    if url.is_empty() || url.len() > 2048 || url.chars().any(char::is_control) {
        return false;
    }
    let Some((scheme, authority)) = url.split_once(':') else {
        return false;
    };
    let scheme = scheme.to_ascii_lowercase();
    if !matches!(scheme.as_str(), "stun" | "stuns" | "turn" | "turns") {
        return false;
    }
    if authority.is_empty()
        || authority.starts_with('/')
        || authority.contains('@')
        || authority.contains('\\')
        || authority.contains('#')
        || authority.contains(' ')
        || authority.contains('"')
        || authority.contains('\'')
    {
        return false;
    }
    let target = authority.split('?').next().unwrap_or("");
    !target.is_empty() && target.parse::<SocketAddr>().is_ok()
        || !target.is_empty()
            && target
                .split(':')
                .next()
                .map(|host| {
                    !host.is_empty()
                        && host
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
                })
                .unwrap_or(false)
}
fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
fn send_signal(
    out: &mpsc::UnboundedSender<String>,
    peer: &str,
    session: &str,
    kind: &str,
    payload: Option<serde_json::Value>,
) {
    let wire = OutSignal {
        envelope_type: "rtc",
        peer_id: peer,
        session_id: session,
        kind,
        payload,
    };
    if let Ok(text) = serde_json::to_string(&wire) {
        let _ = out.send(text);
    }
}

#[derive(Debug, Serialize)]
struct Chunk<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    id: &'a str,
    part: usize,
    parts: usize,
    data: &'a str,
}
#[derive(Debug, Deserialize)]
struct ChunkOwned {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    part: usize,
    parts: usize,
    data: String,
}
struct Assembly {
    parts: Vec<Option<String>>,
    received: usize,
    bytes: usize,
    updated: Instant,
}
#[derive(Default)]
struct Reassembler {
    active: HashMap<String, Assembly>,
}
impl Reassembler {
    fn expire(&mut self, now: Instant) {
        self.active
            .retain(|_, a| now.saturating_duration_since(a.updated) < REASSEMBLY_TTL);
    }
    fn push(&mut self, chunk: ChunkOwned, now: Instant) -> Result<Option<String>, &'static str> {
        self.expire(now);
        if chunk.kind != "rtc_chunk"
            || !valid_id(&chunk.id, MAX_ID_BYTES)
            || chunk.parts == 0
            || chunk.parts > MAX_CHUNKS
            || chunk.part >= chunk.parts
            || chunk.data.is_empty()
            || chunk.data.chars().count() > MAX_CHUNK_CHARS
        {
            return Err("invalid chunk fields");
        }
        if !self.active.contains_key(&chunk.id) {
            if self.active.len() >= MAX_REASSEMBLIES {
                return Err("too many partial messages");
            }
            if chunk.part != 0 {
                return Err("out-of-order chunk");
            }
            self.active.insert(
                chunk.id.clone(),
                Assembly {
                    parts: (0..chunk.parts).map(|_| None).collect(),
                    received: 0,
                    bytes: 0,
                    updated: now,
                },
            );
        }
        let a = self
            .active
            .get_mut(&chunk.id)
            .ok_or("missing chunk state")?;
        if a.parts.len() != chunk.parts || chunk.part != a.received || a.parts[chunk.part].is_some()
        {
            return Err("duplicate or out-of-order chunk");
        }
        a.bytes = a
            .bytes
            .checked_add(chunk.data.len())
            .ok_or("message too large")?;
        let json_data_bytes = serde_json::to_vec(&chunk.data)
            .map_err(|_| "invalid chunk data")?
            .len()
            .saturating_sub(2);
        if a.bytes > MAX_MESSAGE_BYTES
            || json_data_bytes.saturating_add(256) > MAX_CHANNEL_MESSAGE_BYTES
            || chunk.parts > MAX_MESSAGE_BYTES.saturating_add(MAX_CHUNK_CHARS - 1) / MAX_CHUNK_CHARS
        {
            return Err("message exceeds 16 MiB or has impossible part count");
        }
        a.parts[chunk.part] = Some(chunk.data);
        a.received += 1;
        a.updated = now;
        if a.received < a.parts.len() {
            return Ok(None);
        }
        let mut text = String::with_capacity(a.bytes);
        for part in &a.parts {
            text.push_str(part.as_deref().ok_or("missing chunk")?);
        }
        self.active.remove(&chunk.id);
        if text.len() > MAX_MESSAGE_BYTES {
            return Err("message exceeds 16 MiB");
        }
        Ok(Some(text))
    }
}

fn encode_messages(text: &str, id: &str) -> Result<Vec<String>, &'static str> {
    if text.len() <= MAX_DIRECT_TEXT_BYTES {
        return Ok(vec![text.to_owned()]);
    }
    if text.len() > MAX_MESSAGE_BYTES || !valid_id(id, MAX_ID_BYTES) {
        return Err("message too large or invalid id");
    }
    if text.chars().any(|c| (c as u32) < 0x20) {
        return Err("control characters exceed bounded JSON frame size");
    }
    let chars: Vec<char> = text.chars().collect();
    let parts = (chars.len() + MAX_CHUNK_CHARS - 1) / MAX_CHUNK_CHARS;
    if parts == 0 || parts > MAX_CHUNKS {
        return Err("too many chunks");
    }
    let mut out = Vec::with_capacity(parts);
    for (part, slice) in chars.chunks(MAX_CHUNK_CHARS).enumerate() {
        let data: String = slice.iter().collect();
        out.push(
            serde_json::to_string(&Chunk {
                kind: "rtc_chunk",
                id,
                part,
                parts,
                data: &data,
            })
            .map_err(|_| "chunk serialize failed")?,
        );
    }
    Ok(out)
}

fn local_ipv4_addrs() -> Vec<IpAddr> {
    let mut ips = if_addrs::get_if_addrs().map(|interfaces| interfaces.into_iter()
        .filter(|i| !i.is_loopback()).map(|i| i.ip())
        .filter(|ip| matches!(ip, IpAddr::V4(v4) if !v4.is_unspecified() && !v4.is_loopback() && !v4.is_multicast()))
        .collect::<Vec<_>>()).unwrap_or_default();
    ips.sort();
    ips.dedup();
    ips
}

fn stun_target(url: &str) -> Option<(String, u16)> {
    let value = url.strip_prefix("stun:")?; // str0m UDP implementation supports STUN, not STUNS/TURN.
    let authority = value.split('?').next()?.trim_matches('/');
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    if let Ok(addr) = authority.parse::<SocketAddr>() {
        return Some((addr.ip().to_string(), addr.port()));
    }
    if let Some((host, port)) = authority.rsplit_once(':') {
        if !host.contains(']') {
            return Some((host.to_owned(), port.parse().ok()?));
        }
    }
    Some((authority.to_owned(), 3478))
}

/// Probe one admin-configured STUN server before RTC begins receiving on the same socket.
/// This is STUN discovery only; it is not a TURN client.
async fn probe_stun(
    socket: &UdpSocket,
    server: SocketAddr,
    cancel: &CancellationToken,
) -> Option<SocketAddr> {
    let transaction = is::stun::TransId::new();
    let request = is::stun::StunMessageBuilder::new()
        .binding()
        .request()
        .build(transaction);
    let mut packet = [0u8; 256];
    let len = request.to_bytes(None, &mut packet, |_, _| [0; 20]).ok()?;
    let transaction_bytes: [u8; 12] = packet[8..20].try_into().ok()?;
    socket.send_to(&packet[..len], server).await.ok()?;
    let deadline = tokio::time::Instant::now() + STUN_TIMEOUT;
    let mut buf = [0u8; 512];
    loop {
        tokio::select! {
            _ = cancel.cancelled() => return None,
            _ = tokio::time::sleep_until(deadline) => return None,
            result = socket.recv_from(&mut buf) => {
                let (n, source) = result.ok()?;
                if source != server { continue; }
                if let Some(addr) = decode_stun_mapping(&buf[..n], transaction_bytes) { return Some(addr); }
            }
        }
    }
}

/// Decode a standard unauthenticated Binding Success response. `is::stun::parse`
/// requires MESSAGE-INTEGRITY on responses, while public STUN replies need not have it.
fn decode_stun_mapping(packet: &[u8], transaction: [u8; 12]) -> Option<SocketAddr> {
    if packet.len() < 20
        || packet[0] != 0x01
        || packet[1] != 0x01
        || u16::from_be_bytes([packet[2], packet[3]]) as usize + 20 != packet.len()
        || packet[4..8] != [0x21, 0x12, 0xa4, 0x42]
    {
        return None;
    }
    if packet[8..20] != transaction {
        return None;
    }
    let cookie = [0x21, 0x12, 0xa4, 0x42];
    let mut i = 20;
    while i + 4 <= packet.len() {
        let typ = u16::from_be_bytes([packet[i], packet[i + 1]]);
        let len = u16::from_be_bytes([packet[i + 2], packet[i + 3]]) as usize;
        let start = i + 4;
        let end = start.checked_add(len)?;
        if end > packet.len() {
            return None;
        }
        if typ == 0x0020 && len >= 8 {
            let family = packet[start + 1];
            let port = u16::from_be_bytes([packet[start + 2], packet[start + 3]]) ^ 0x2112;
            match family {
                0x01 if len == 8 => {
                    let ip = [
                        packet[start + 4] ^ cookie[0],
                        packet[start + 5] ^ cookie[1],
                        packet[start + 6] ^ cookie[2],
                        packet[start + 7] ^ cookie[3],
                    ];
                    return Some(SocketAddr::from((ip, port)));
                }
                0x02 if len == 20 => {
                    let mut ip = [0u8; 16];
                    for n in 0..16 {
                        ip[n] = packet[start + 4 + n]
                            ^ if n < 4 { cookie[n] } else { packet[8 + n - 4] };
                    }
                    return Some(SocketAddr::from((ip, port)));
                }
                _ => return None,
            }
        }
        i = start + ((len + 3) & !3);
    }
    None
}

struct PeerContext {
    peer_id: String,
    session_id: String,
    offer_sdp: String,
    relay_out: mpsc::UnboundedSender<String>,
    cancel: CancellationToken,
    command_rx: mpsc::Receiver<PeerCommand>,
    command_tx: mpsc::Sender<PeerCommand>,
    sink_rx: mpsc::Receiver<String>,
    sink_guard: SinkGuard,
    session: PeerSession,
    ice_config: IceConfig,
    hub: Weak<HubInner>,
    key: String,
}
enum PeerCommand {
    Candidate(Candidate),
    Close,
}

async fn run_peer(context: PeerContext) {
    let PeerContext {
        peer_id,
        session_id,
        offer_sdp,
        relay_out,
        cancel,
        mut command_rx,
        command_tx: _command_tx,
        mut sink_rx,
        sink_guard,
        session,
        ice_config,
        hub,
        key,
    } = context;
    let result = run_peer_io(
        &peer_id,
        &session_id,
        &offer_sdp,
        &relay_out,
        &cancel,
        &mut command_rx,
        &mut sink_rx,
        &session,
        &ice_config,
    )
    .await;
    if let Err(error) = result {
        debug!(peer=%peer_id, %error, "RTC peer ended");
    }
    drop(sink_guard);
    if let Some(inner) = hub.upgrade() {
        if let Ok(mut state) = inner.state.lock() {
            if state.get(&key).map(|p| p.session_id.as_str()) == Some(session_id.as_str()) {
                state.remove(&key);
            }
        }
    }
    if !cancel.is_cancelled() {
        send_signal(&relay_out, &peer_id, &session_id, "close", None);
    }
}

async fn run_peer_io(
    peer_id: &str,
    session_id: &str,
    offer_sdp: &str,
    relay_out: &mpsc::UnboundedSender<String>,
    cancel: &CancellationToken,
    command_rx: &mut mpsc::Receiver<PeerCommand>,
    sink_rx: &mut mpsc::Receiver<String>,
    session: &PeerSession,
    config: &IceConfig,
) -> Result<(), String> {
    let start = Instant::now();
    let ips = local_ipv4_addrs();
    if ips.is_empty() {
        return Err("no advertisable non-loopback IPv4 interface".into());
    }
    let mut sockets: Vec<Arc<UdpSocket>> = Vec::new();
    let mut addrs = Vec::new();
    for ip in ips.into_iter().take(16) {
        if let Ok(socket) = UdpSocket::bind(SocketAddr::new(ip, 0)).await {
            if let Ok(addr) = socket.local_addr() {
                addrs.push(addr);
                sockets.push(Arc::new(socket));
            }
        }
    }
    if sockets.is_empty() {
        return Err("no usable desktop UDP interface".into());
    }

    let mut local_candidates: Vec<(Candidate, SocketAddr)> = addrs
        .iter()
        .filter_map(|a| {
            Candidate::host(*a, Protocol::Udp)
                .ok()
                .map(|candidate| (candidate, *a))
        })
        .collect();
    let host_candidate_count = local_candidates.len();
    let stun_urls: Vec<String> = config
        .ice_servers
        .iter()
        .flat_map(|server| server.urls.iter())
        .filter(|url| url.starts_with("stun:"))
        .cloned()
        .take(16)
        .collect();
    'stun: for stun_url in stun_urls {
        // 整个探测阶段受协商截止约束：超时就不再探，直接用已拿到的 host 候选继续协商
        // （拖满 16 URL × 8 地址 × 1.2s 最坏要 100s+，手机侧早就超时回落中继了）。
        if start.elapsed() >= NEGOTIATION_TIMEOUT {
            break 'stun;
        }
        if let Some((host, port)) = stun_target(&stun_url) {
            let resolution = tokio::time::timeout(
                Duration::from_secs(2),
                tokio::net::lookup_host((host.as_str(), port)),
            )
            .await;
            if let Ok(Ok(resolved)) = resolution {
                // 只探 IPv4：sockets[0] 是 IPv4 绑定，send_to 一个 IPv6 地址必然失败，
                // 而 DNS 返回顺序不保证 A 记录在前，8 次尝试会被 AAAA 耗尽。
                for server in resolved.filter(|addr| addr.is_ipv4()).take(8) {
                    if start.elapsed() >= NEGOTIATION_TIMEOUT {
                        break 'stun;
                    }
                    if let Some(mapped) = probe_stun(&sockets[0], server, cancel).await {
                        if let Ok(candidate) =
                            Candidate::server_reflexive(mapped, addrs[0], Protocol::Udp)
                        {
                            if !local_candidates.iter().any(|(c, _)| {
                                c.addr() == candidate.addr() && c.proto() == candidate.proto()
                            }) {
                                local_candidates.push((candidate, addrs[0]));
                            }
                            break 'stun;
                        }
                    }
                }
            }
        }
    }
    // 【STUN 超时不再等于协商失败】探测阶段已经被上面的截止约束截断，host 候选也已
    // 就位；继续协商（失败仍有 WSS 兜底）比直接回 close 好。
    if local_candidates.is_empty() {
        return Err("no usable candidate after discovery".into());
    }

    let mut rtc = Rtc::builder()
        .set_ice_lite(false)
        .set_sctp_max_message_size(MAX_CHANNEL_MESSAGE_BYTES as u32)
        .set_sctp_max_buffered_amount(MAX_OUTBOX_BYTES)
        .build(Instant::now());

    // STUN discovery above runs on the selected NIC socket before the first
    // str0m mutation. Advertise the first host candidate in SDP; later candidates
    // trickle. Each candidate is a separate mutation, immediately followed by
    // draining poll_output().
    //
    // 【不要再把第一个候选当 trickle 补发】str0m 的 `as_sdp` 会把 accept_offer 之前
    // 已加入的本地候选写进 answer 的 m-line 0（change/sdp.rs：include_candidates =
    // m.index() == 0）。旧实现把同一个候选既放进 answer 又单独发一条 candidate 信令，
    // 手机侧会对同一候选调用两次 addIceCandidate：Android 的 addIceCandidate 返回
    // false、iOS/Harmony 的完成回调报错时，gwork-rtc 会派发 error 事件，而链路层
    // 见到 error 就整条拆掉 P2P —— 表现为「刚连上就被自己人打掉」。这里只 trickle
    // answer 之后才加入的候选（下面 skip(1)）。
    let (first, _first_base) = local_candidates
        .first()
        .cloned()
        .ok_or("no valid host candidate")?;
    if rtc.add_local_candidate(first).is_none() {
        return Err("str0m rejected local candidate".into());
    }
    let mut pending_transmits = Vec::new();
    let mut rtc_events = VecDeque::new();
    drain_rtc(&mut rtc, &mut pending_transmits, &mut rtc_events)?;
    send_transmits(&sockets, &addrs, std::mem::take(&mut pending_transmits)).await?;

    // 【非 UDP 候选不能整份拒绝】libwebrtc 在部分平台会在 offer 里带 TCP host candidate
    // （tcptype passive）。桌面端只用 UDP（host + srflx），trickle 侧对非 UDP 也是直接
    // 丢弃；这里保持同一口径：把这些行从 SDP 里剔掉后继续协商（str0m 的 add_ice_details
    // 会自动把 SDP 里的候选加进 ICE，所以必须先剔）。旧实现整份 offer 拒绝，会让这些
    // 平台上的 P2P 直接不可用且没有任何降级日志。
    let filtered_offer: String = offer_sdp
        .lines()
        .filter(|line| {
            !line.starts_with("a=candidate:")
                || line
                    .split_whitespace()
                    .nth(2)
                    .is_some_and(|proto| proto.eq_ignore_ascii_case("udp"))
        })
        .collect::<Vec<_>>()
        .join("\r\n")
        + "\r\n";
    let candidate_lines: Vec<_> = filtered_offer
        .lines()
        .filter(|line| line.starts_with("a=candidate:"))
        .collect();
    if candidate_lines.len() + host_candidate_count > MAX_CANDIDATES {
        return Err("candidate limit exceeded across offer and desktop hosts".into());
    }

    // accept_offer is a second, distinct mutation; drain immediately after it.
    let offer = SdpOffer::from_sdp_string(&filtered_offer).map_err(|e| e.to_string())?;

    let answer = rtc
        .sdp_api()
        .accept_offer(offer)
        .map_err(|e| e.to_string())?;

    let answer_sdp = answer.to_sdp_string();
    // 【trickle 候选必须带 sdpMid】libwebrtc(Android) 的 addIceCandidate 在 JNI 侧
    // 直接 `JniHelper.getStringBytes(sdpMid)`，拿到 null 就是一次 NPE，随后 native 的
    // `CHECK(!env->ExceptionCheck())` 直接把整个 App abort 掉——对端收一条候选崩一次。
    // mid 不在 str0m 的 Candidate 序列化结果里（is/src/candidate.rs 固定写 sdpMid:null），
    // 只能从本端 answer SDP 对应 m-line 的 `a=mid:` 取（DataChannel-only 协商只有一条
    // m-line，即 index 0）。answer 里拿不到时退回对端 offer 的 mid。
    let mline_mid =
        sdp_mid_for_line(&answer_sdp, 0).or_else(|| sdp_mid_for_line(&filtered_offer, 0));
    if mline_mid.is_none() {
        eprintln!("[p2p] answer/offer 中都没有 a=mid，trickle 候选将不带 sdpMid");
    }
    // str0m's sans-IO ICE engine is UDP/STUN only. It cannot perform a TURN
    // allocation or maintain ChannelBind/Refresh, so do not advertise a
    // fabricated relay candidate. The mobile side still has TURN configured;
    // WSS remains the deterministic final fallback when this desktop peer is
    // behind a network that requires TURN on both sides.
    drain_rtc(&mut rtc, &mut pending_transmits, &mut rtc_events)?;
    send_transmits(&sockets, &addrs, std::mem::take(&mut pending_transmits)).await?;
    send_signal(
        relay_out,
        peer_id,
        session_id,
        "answer",
        Some(serde_json::json!({"sdp": answer_sdp})),
    );
    // 第一个本地候选已经随 answer SDP 下发（见上面注释），这里只 trickle 其余候选。
    for (candidate, _base) in local_candidates.into_iter().skip(1) {
        let Some(wire) = rtc
            .add_local_candidate(candidate)
            .map(|c| c.to_sdp_string())
        else {
            continue;
        };
        drain_rtc(&mut rtc, &mut pending_transmits, &mut rtc_events)?;
        send_transmits(&sockets, &addrs, std::mem::take(&mut pending_transmits)).await?;
        if let Some(payload) = candidate_payload(&wire, mline_mid.as_deref()) {
            send_signal(relay_out, peer_id, session_id, "candidate", Some(payload));
        }
    }

    let (reply_tx, mut reply_rx) = mpsc::unbounded_channel::<String>();
    let mut data_channel: Option<ChannelId> = None;
    let mut reassembler = Reassembler::default();
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut queued_bytes = 0usize;
    let timer_deadline = tokio::time::Instant::from_std(start + NEGOTIATION_TIMEOUT);
    let mut negotiation_complete = false;
    loop {
        // Drain all outputs after every RTC mutation before waiting on I/O.
        while let Some(event) = rtc_events.pop_front() {
            match event {
                Event::ChannelOpen(id, label) => {
                    if label != CHANNEL_LABEL {
                        return Err(format!("unexpected data channel label {label}"));
                    }
                    data_channel = Some(id);
                    // ChannelOpen does not mutate the RTC engine; no extra poll is needed here.
                }
                Event::ChannelClose(id) if data_channel == Some(id) => data_channel = None,
                Event::ChannelData(data) => {
                    // 【帧级错误只丢帧，绝不拆会话】这条 DataChannel 已经过 WSS 鉴权，
                    // 单帧畸形（外来通道/二进制/非法 UTF-8/非法 JSON/超限）只说明这一帧
                    // 有问题。旧实现一律 `return Err` 把整个 peer 任务杀掉并回 close，
                    // 移动端恰好落在 12–16 KiB 窗口（原生 rtcSend 成功、这里判超限）时
                    // 表现为「一条大消息把整条 P2P 打掉」。
                    if data_channel != Some(data.id) || data.binary {
                        continue;
                    }
                    if data.data.len() > MAX_CHANNEL_MESSAGE_BYTES {
                        continue;
                    }
                    let Ok(text) = std::str::from_utf8(&data.data) else {
                        continue;
                    };
                    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
                        continue;
                    };
                    if value.get("type").and_then(|v| v.as_str()) == Some("rtc_chunk") {
                        let Ok(chunk) = serde_json::from_value::<ChunkOwned>(value) else {
                            continue;
                        };
                        match reassembler.push(chunk, Instant::now()) {
                            Ok(Some(message)) => session.dispatch(&message, &reply_tx),
                            Ok(None) => {}
                            // 分片非法（重复/乱序/超限）只丢这一片，会话继续；重组器
                            // 自身有 TTL 与条数上限，不会无限堆积。
                            Err(_) => {}
                        }
                    } else {
                        if data.data.len() > MAX_DIRECT_TEXT_BYTES {
                            continue;
                        }
                        session.dispatch(text, &reply_tx);
                    }
                }
                Event::Connected => negotiation_complete = true,
                Event::IceConnectionStateChange(str0m::IceConnectionState::Completed) => {
                    negotiation_complete = true;
                }
                Event::Closed => return Ok(()),
                _ => {}
            }
        }

        while let Ok(text) = reply_rx.try_recv() {
            enqueue_message(&mut queue, &mut queued_bytes, &text)?;
        }
        while let Ok(text) = sink_rx.try_recv() {
            enqueue_message(&mut queue, &mut queued_bytes, &text)?;
        }

        if let Some(channel_id) = data_channel {
            let mut written = 0usize;
            while written < MAX_CHUNK_TRANSMIT_BATCH {
                let Some(next) = queue.front() else { break };
                let accepted = if let Some(mut channel) = rtc.channel(channel_id) {
                    channel
                        .write(false, next.as_bytes())
                        .map_err(|e| e.to_string())?
                } else {
                    false
                };
                if !accepted {
                    break;
                }
                let sent = queue.pop_front().expect("front exists");
                queued_bytes -= sent.len();
                written += 1;
            }
            // Every accepted write is followed by poll_output below before waiting.
        }
        if !negotiation_complete && tokio::time::Instant::now() >= timer_deadline {
            return Err("15 second ICE negotiation timeout".into());
        }
        let timeout = poll_deadline(&mut rtc, &mut rtc_events, &mut pending_transmits)?;
        send_transmits(&sockets, &addrs, std::mem::take(&mut pending_transmits)).await?;
        if !rtc.is_alive() {
            return Ok(());
        }

        tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(timeout)) => {
                rtc.handle_input(Input::Timeout(Instant::now())).map_err(|e|e.to_string())?;
                drain_rtc(&mut rtc, &mut pending_transmits, &mut rtc_events)?;
                send_transmits(&sockets, &addrs, std::mem::take(&mut pending_transmits)).await?;
            }
            packet = receive_any(&sockets, &addrs) => {
                if let Some((bytes, source, destination)) = packet {
                    if let Ok(receive) = Receive::new(Protocol::Udp, source, destination, &bytes) {
                        let input = Input::Receive(Instant::now(), receive);
                        if rtc.accepts(&input) { rtc.handle_input(input).map_err(|e|e.to_string())?; }
                        drain_rtc(&mut rtc, &mut pending_transmits, &mut rtc_events)?;
                        send_transmits(&sockets, &addrs, std::mem::take(&mut pending_transmits)).await?;
                    }
                }
            }
            command = command_rx.recv() => match command {
                Some(PeerCommand::Candidate(candidate)) => {
                    rtc.add_remote_candidate(candidate);
                    drain_rtc(&mut rtc, &mut pending_transmits, &mut rtc_events)?;
                    send_transmits(&sockets, &addrs, std::mem::take(&mut pending_transmits)).await?;
                }
                Some(PeerCommand::Close) | None => { rtc.close().map_err(|e|e.to_string())?; drain_rtc(&mut rtc,&mut pending_transmits,&mut rtc_events)?; return Ok(()); }
            },
            text = sink_rx.recv() => if let Some(text) = text { enqueue_message(&mut queue,&mut queued_bytes,&text)?; },
            text = reply_rx.recv() => if let Some(text) = text { enqueue_message(&mut queue,&mut queued_bytes,&text)?; },
            _ = tokio::time::sleep(Duration::from_secs(1)) => { reassembler.expire(Instant::now()); }
        }
    }
}

/// 取 SDP 中第 `index` 条 m-line 的 `a=mid:` 值。
///
/// 【为什么必须带 sdpMid 走出去】libwebrtc(Android M125) 的 `PeerConnection.addIceCandidate`
/// 在 JNI 侧对 `sdpMid` 不做判空：`JniHelper.getStringBytes(null)` 抛 NPE，紧接着 native
/// `CHECK(!env->ExceptionCheck())` 直接 abort 整个进程。旧实现只发 `sdpMLineIndex` 不带
/// `sdpMid`，移动端就是「每收到一条桌面端 trickle 候选就崩一次、整个 App 被杀重启」，
/// P2P 永远走不到 ICE 连通。
///
/// 【为什么从 SDP 里读】mid 不在 str0m 的候选序列化里（`is` crate 固定输出
/// `sdpMid: null`），而 str0m 生成的 SDP 一定会写 `a=mid:`，所以从本端 answer
/// （退一步用对端 offer）的对应 m-line 取即可。DataChannel-only 协商只有一条 m-line。
fn sdp_mid_for_line(sdp: &str, index: usize) -> Option<String> {
    let mut current: Option<usize> = None;
    for raw in sdp.lines() {
        let line = raw.trim_end_matches('\r');
        if line.starts_with("m=") {
            current = Some(current.map_or(0, |i| i + 1));
            continue;
        }
        if current == Some(index) {
            if let Some(mid) = line.strip_prefix("a=mid:") {
                let mid = mid.trim();
                if !mid.is_empty() {
                    return Some(mid.to_owned());
                }
            }
        }
    }
    None
}

fn candidate_payload(candidate: &str, mid: Option<&str>) -> Option<serde_json::Value> {
    // str0m's candidate SDP includes the application m-line. Only one DataChannel
    // m-line is negotiated, so the line index is always 0; the mid must come from
    // the negotiated SDP because libwebrtc on Android aborts on a null sdpMid.
    let mut payload = serde_json::json!({
        "candidate": candidate,
        "sdpMLineIndex": 0,
    });
    if let Some(mid) = mid.filter(|m| !m.is_empty()) {
        payload["sdpMid"] = serde_json::Value::String(mid.to_owned());
    }
    Some(payload)
}
fn enqueue_message(
    queue: &mut VecDeque<String>,
    bytes: &mut usize,
    text: &str,
) -> Result<(), String> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let messages = encode_messages(text, &id).map_err(str::to_owned)?;
    let amount = messages.iter().map(String::len).sum::<usize>();
    if queue.len().saturating_add(messages.len()) > MAX_OUTBOX_MESSAGES
        || bytes.saturating_add(amount) > MAX_OUTBOX_BYTES
    {
        return Err("P2P bounded send queue full".into());
    }
    *bytes += amount;
    queue.extend(messages);
    Ok(())
}

fn drain_rtc(
    rtc: &mut Rtc,
    transmits: &mut Vec<Transmit>,
    events: &mut VecDeque<Event>,
) -> Result<(), String> {
    loop {
        match rtc.poll_output().map_err(|e| e.to_string())? {
            Output::Timeout(_) => return Ok(()),
            Output::Transmit(tx) => transmits.push(tx),
            Output::Event(event) => events.push_back(event),
        }
    }
}
fn poll_deadline(
    rtc: &mut Rtc,
    events: &mut VecDeque<Event>,
    transmits: &mut Vec<Transmit>,
) -> Result<Instant, String> {
    loop {
        match rtc.poll_output().map_err(|e| e.to_string())? {
            Output::Timeout(at) => return Ok(at),
            Output::Transmit(tx) => transmits.push(tx),
            Output::Event(event) => events.push_back(event),
        }
    }
}
async fn send_transmits(
    sockets: &[Arc<UdpSocket>],
    addrs: &[SocketAddr],
    transmits: Vec<Transmit>,
) -> Result<(), String> {
    for tx in transmits {
        let index = addrs
            .iter()
            .position(|addr| *addr == tx.source)
            .ok_or_else(|| format!("no UDP socket for source {}", tx.source))?;
        sockets[index]
            .send_to(&tx.contents, tx.destination)
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
async fn receive_any(
    sockets: &[Arc<UdpSocket>],
    addrs: &[SocketAddr],
) -> Option<(Vec<u8>, SocketAddr, SocketAddr)> {
    let mut reads = FuturesUnordered::new();
    for (socket, local) in sockets.iter().zip(addrs.iter()) {
        reads.push(async move {
            let mut buffer = vec![0u8; 65535];
            let (n, source) = socket.recv_from(&mut buffer).await.ok()?;

            buffer.truncate(n);
            Some((buffer, source, *local))
        });
    }
    reads.next().await.flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unicode_chunk_roundtrip_and_limits() {
        let body = "🧑🏽‍💻e\u{301}中".repeat(25_000);
        let frames = encode_messages(&body, "abc123").unwrap();
        assert!(frames.len() > 1);
        let mut reassembler = Reassembler::default();
        let now = Instant::now();
        let mut result = None;
        for frame in frames {
            let chunk: ChunkOwned = serde_json::from_str(&frame).unwrap();
            assert!(chunk.data.chars().count() <= MAX_CHUNK_CHARS);
            result = reassembler.push(chunk, now).unwrap().or(result);
        }
        assert_eq!(result.as_deref(), Some(body.as_str()));
        assert!(encode_messages(&"x".repeat(MAX_MESSAGE_BYTES + 1), "too-big").is_err());
        assert!(
            encode_messages(&"x".repeat(MAX_CHUNK_CHARS * MAX_CHUNKS + 1), "too-many").is_err()
        );
    }

    #[test]
    fn chunk_reassembly_rejects_invalid_json_shape_and_impossible_part_count() {
        let mut r = Reassembler::default();
        let now = Instant::now();
        let excessive_parts = ChunkOwned {
            kind: "rtc_chunk".into(),
            id: "a".into(),
            part: 0,
            parts: MAX_CHUNKS + 1,
            data: "x".into(),
        };
        assert_eq!(r.push(excessive_parts, now), Err("invalid chunk fields"));
        let empty = ChunkOwned {
            kind: "rtc_chunk".into(),
            id: "b".into(),
            part: 0,
            parts: 1,
            data: String::new(),
        };
        assert_eq!(r.push(empty, now), Err("invalid chunk fields"));
    }

    #[test]
    fn duplicate_out_of_order_and_expired_chunks_are_rejected_or_cleared() {
        let mut r = Reassembler::default();
        let now = Instant::now();
        let chunk = |part, data: &str| ChunkOwned {
            kind: "rtc_chunk".into(),
            id: "abc".into(),
            part,
            parts: 2,
            data: data.into(),
        };
        assert_eq!(r.push(chunk(1, "b"), now), Err("out-of-order chunk"));
        assert_eq!(r.push(chunk(0, "a"), now), Ok(None));
        assert_eq!(
            r.push(chunk(0, "a"), now),
            Err("duplicate or out-of-order chunk")
        );
        r.expire(now + REASSEMBLY_TTL + Duration::from_millis(1));
        assert!(r.active.is_empty());
    }

    #[test]
    fn only_small_payloads_are_sent_without_chunks() {
        assert_eq!(
            encode_messages(&"x".repeat(MAX_DIRECT_TEXT_BYTES), "a")
                .unwrap()
                .len(),
            1
        );
        let frames = encode_messages(&"x".repeat(MAX_DIRECT_TEXT_BYTES + 1), "a").unwrap();
        assert!(frames.len() > 1);
        let too_many = "x".repeat(MAX_CHUNK_CHARS * MAX_CHUNKS + 1);
        assert_eq!(
            encode_messages(&too_many, "a"),
            Err("message too large or invalid id")
        );
    }

    #[test]
    fn stuns_and_turn_urls_are_not_treated_as_udp_stun() {
        assert_eq!(
            stun_target("stun:stun.example.com:3478"),
            Some(("stun.example.com".into(), 3478))
        );
        assert_eq!(
            stun_target("stun:stun.example.com"),
            Some(("stun.example.com".into(), 3478))
        );
        assert_eq!(stun_target("stuns:stun.example.com"), None);
        assert_eq!(stun_target("turn:turn.example.com:3478"), None);
    }

    #[test]
    fn answer_sdp_carries_candidates_added_before_accept_offer() {
        // 回归：run_peer_io 只把「accept_offer 之前加入的第一个本地候选」放进 answer，
        // 其余候选才走 trickle。若 str0m 哪天不再把候选写进 answer，这条断言会先失败，
        // 提醒我们把第一个候选的 trickle 补回去（否则手机一个候选都收不到）。
        let mut offerer = Rtc::builder().build(Instant::now());
        let mut answerer = Rtc::builder().build(Instant::now());
        let addr: SocketAddr = "192.0.2.10:5000".parse().unwrap();
        assert!(answerer
            .add_local_candidate(Candidate::host(addr, Protocol::Udp).unwrap())
            .is_some());
        let (offer, _pending) = {
            let mut api = offerer.sdp_api();
            api.add_channel_with_config(ChannelConfig {
                label: CHANNEL_LABEL.into(),
                ordered: true,
                ..Default::default()
            });
            api.apply().unwrap()
        };
        let answer = answerer
            .sdp_api()
            .accept_offer(SdpOffer::from_sdp_string(&offer.to_sdp_string()).unwrap())
            .unwrap();
        let sdp = answer.to_sdp_string();
        assert!(
            sdp.lines()
                .any(|line| line.starts_with("a=candidate:") && line.contains("192.0.2.10")),
            "answer must carry the local candidate added before accept_offer, got:\n{sdp}"
        );
    }

    #[test]
    fn trickle_candidate_payload_carries_sdp_mid_from_answer_sdp() {
        // 回归：移动端 libwebrtc 的 addIceCandidate 对 sdpMid=null 直接 NPE→native abort。
        // 桌面端 trickle 出去的每条 candidate 都必须带 answer SDP 里那条 m-line 的 mid。
        let mut offerer = Rtc::builder().build(Instant::now());
        let mut answerer = Rtc::builder().build(Instant::now());
        let addr: SocketAddr = "192.0.2.10:5000".parse().unwrap();
        assert!(answerer
            .add_local_candidate(Candidate::host(addr, Protocol::Udp).unwrap())
            .is_some());
        let (offer, _pending) = {
            let mut api = offerer.sdp_api();
            api.add_channel_with_config(ChannelConfig {
                label: CHANNEL_LABEL.into(),
                ordered: true,
                ..Default::default()
            });
            api.apply().unwrap()
        };
        let offer_sdp = offer.to_sdp_string();
        let answer = answerer
            .sdp_api()
            .accept_offer(SdpOffer::from_sdp_string(&offer_sdp).unwrap())
            .unwrap();
        let answer_sdp = answer.to_sdp_string();
        let offer_mid = sdp_mid_for_line(&offer_sdp, 0)
            .unwrap_or_else(|| panic!("offer must carry a=mid, got:\n{offer_sdp}"));
        let answer_mid = sdp_mid_for_line(&answer_sdp, 0)
            .unwrap_or_else(|| panic!("answer must carry a=mid, got:\n{answer_sdp}"));
        assert_eq!(answer_mid, offer_mid, "answer must echo the offer mid");

        let payload = candidate_payload(
            "candidate:1 1 udp 2122260223 192.0.2.10 5000 typ host",
            Some(&answer_mid),
        )
        .unwrap();
        assert_eq!(payload["sdpMid"], serde_json::Value::String(answer_mid));
        assert_eq!(payload["sdpMLineIndex"], serde_json::json!(0));
        // 未提供 mid 时也不能写出 null：null 正是移动端崩溃的输入。
        let without_mid =
            candidate_payload("candidate:1 1 udp 1 192.0.2.10 5000 typ host", None).unwrap();
        assert!(without_mid.get("sdpMid").is_none());
    }

    #[test]
    fn server_reflexive_stun_decode_checks_transaction_and_xor_address() {
        let transaction = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let ip = [203, 0, 113, 42];
        let port = 45678u16;
        let cookie = [0x21, 0x12, 0xa4, 0x42];
        let mut packet = vec![0u8; 32];
        packet[0..2].copy_from_slice(&[0x01, 0x01]);
        packet[2..4].copy_from_slice(&12u16.to_be_bytes());
        packet[4..8].copy_from_slice(&cookie);
        packet[8..20].copy_from_slice(&transaction);
        packet[20..22].copy_from_slice(&0x0020u16.to_be_bytes());
        packet[22..24].copy_from_slice(&8u16.to_be_bytes());
        packet[25] = 0x01;
        packet[26..28].copy_from_slice(&(port ^ 0x2112).to_be_bytes());
        for i in 0..4 {
            packet[28 + i] = ip[i] ^ cookie[i];
        }
        assert_eq!(
            decode_stun_mapping(&packet, transaction),
            Some(SocketAddr::from((ip, port)))
        );
        assert_eq!(decode_stun_mapping(&packet, [0; 12]), None);
    }

    #[tokio::test]
    async fn str0m_loopback_sdp_ice_datachannel_business_echo() {
        let a_socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let b_socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let a_addr = a_socket.local_addr().unwrap();
        let b_addr = b_socket.local_addr().unwrap();
        let mut a = Rtc::builder().build(Instant::now());
        let mut b = Rtc::builder().set_ice_lite(true).build(Instant::now());
        let a_candidate = a
            .add_local_candidate(Candidate::host(a_addr, Protocol::Udp).unwrap())
            .unwrap()
            .clone();
        let mut txa = Vec::new();
        let mut eva = VecDeque::new();
        drain_rtc(&mut a, &mut txa, &mut eva).unwrap();
        let b_candidate = b
            .add_local_candidate(Candidate::host(b_addr, Protocol::Udp).unwrap())
            .unwrap()
            .clone();
        a.add_remote_candidate(b_candidate);
        b.add_remote_candidate(a_candidate);
        let mut txb = Vec::new();
        let mut evb = VecDeque::new();
        drain_rtc(&mut b, &mut txb, &mut evb).unwrap();
        let (offer, pending) = {
            let mut api = a.sdp_api();
            api.add_channel_with_config(ChannelConfig {
                label: CHANNEL_LABEL.into(),
                ordered: true,
                ..Default::default()
            });
            api.apply().unwrap()
        };
        drain_rtc(&mut a, &mut txa, &mut eva).unwrap();
        let answer = b
            .sdp_api()
            .accept_offer(SdpOffer::from_sdp_string(&offer.to_sdp_string()).unwrap())
            .unwrap();
        drain_rtc(&mut b, &mut txb, &mut evb).unwrap();
        a.sdp_api()
            .accept_answer(
                pending,
                SdpAnswer::from_sdp_string(&answer.to_sdp_string()).unwrap(),
            )
            .unwrap();
        drain_rtc(&mut a, &mut txa, &mut eva).unwrap();

        let mut a_open = None;
        let mut b_open = None;
        let mut sent = false;
        let mut echoed = false;
        let mut a_buf = vec![0u8; 65535];
        let mut b_buf = vec![0u8; 65535];
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            while let Some(event) = eva.pop_front() {
                match event {
                    Event::ChannelOpen(id, label) => {
                        assert_eq!(label, CHANNEL_LABEL);
                        a_open = Some(id);
                    }
                    Event::ChannelData(data) => {
                        assert!(!data.binary);
                        let response: serde_json::Value =
                            serde_json::from_slice(&data.data).unwrap();
                        assert_eq!(response["reqId"], "loopback-1");
                        assert_eq!(response["body"], "loopback echo");
                        echoed = true;
                    }
                    _ => {}
                }
            }
            while let Some(event) = evb.pop_front() {
                match event {
                    Event::ChannelOpen(id, label) => {
                        assert_eq!(label, CHANNEL_LABEL);
                        b_open = Some(id);
                    }
                    Event::ChannelData(data) => {
                        assert!(!data.binary);
                        let request: serde_json::Value =
                            serde_json::from_slice(&data.data).unwrap();
                        assert_eq!(request["type"], "req");
                        let response=serde_json::json!({"type":"res","reqId":request["reqId"],"status":200,"body":"loopback echo"}).to_string();
                        assert!(b
                            .channel(data.id)
                            .unwrap()
                            .write(false, response.as_bytes())
                            .unwrap());
                        drain_rtc(&mut b, &mut txb, &mut evb).unwrap();
                    }
                    _ => {}
                }
            }
            if let (Some(id), false) = (a_open, sent) {
                // Write after the next loop drains the initial ChannelOpen events,
                // then poll_output before processing packets or waiting.
                let request =
                    r#"{"type":"req","reqId":"loopback-1","method":"GET","path":"/web/chat/meta"}"#;
                assert!(a
                    .channel(id)
                    .unwrap()
                    .write(false, request.as_bytes())
                    .unwrap());
                sent = true;
                drain_rtc(&mut a, &mut txa, &mut eva).unwrap();
            }
            while let Some(event) = eva.pop_front() {
                if let Event::ChannelData(data) = event {
                    let response: serde_json::Value = serde_json::from_slice(&data.data).unwrap();
                    assert_eq!(response["reqId"], "loopback-1");
                    assert_eq!(response["body"], "loopback echo");
                    echoed = true;
                }
            }
            if echoed {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!(
                    "str0m DataChannel loopback timed out; a_open={a_open:?}, b_open={b_open:?}"
                );
            }
            send_loopback(&a_socket, &b_addr, std::mem::take(&mut txa)).await;
            send_loopback(&b_socket, &a_addr, std::mem::take(&mut txb)).await;
            tokio::select! {
                r=a_socket.recv_from(&mut a_buf)=>{let(n,source)=r.unwrap();let input=Input::Receive(Instant::now(),Receive::new(Protocol::Udp,source,a_addr,&a_buf[..n]).unwrap());if a.accepts(&input){a.handle_input(input).unwrap();}drain_rtc(&mut a,&mut txa,&mut eva).unwrap();}
                r=b_socket.recv_from(&mut b_buf)=>{let(n,source)=r.unwrap();let input=Input::Receive(Instant::now(),Receive::new(Protocol::Udp,source,b_addr,&b_buf[..n]).unwrap());if b.accepts(&input){b.handle_input(input).unwrap();}drain_rtc(&mut b,&mut txb,&mut evb).unwrap();}
                _=tokio::time::sleep(Duration::from_millis(10))=>{
                    let now = Instant::now();
                    a.handle_input(Input::Timeout(now)).unwrap();
                    b.handle_input(Input::Timeout(now)).unwrap();
                    drain_rtc(&mut a,&mut txa,&mut eva).unwrap();
                    drain_rtc(&mut b,&mut txb,&mut evb).unwrap();
                }
            }
        }
    }

    async fn send_loopback(socket: &UdpSocket, dest: &SocketAddr, transmits: Vec<Transmit>) {
        for tx in transmits {
            let _ = socket
                .send_to(
                    &tx.contents,
                    if tx.destination == *dest {
                        *dest
                    } else {
                        tx.destination
                    },
                )
                .await;
        }
    }
}
