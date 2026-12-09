//! p2p — 桌面端 WebRTC answerer（PROTOCOL-V2-P2P §3/§4/§7）。
//!
//! ## 角色
//! 手机是 offerer（主动建 DataChannel），桌面是 **answerer**（被动 accept）。
//! 桌面在 NAT/防火墙后且不开端口，answerer 角色天然更容易打洞成功。
//!
//! ## 数据面
//! 业务信封（v1 的 `req`/`res`/`frame`/`ping`/`pong`）**零改动**，只是换了介质：
//! `v1 文本信封 → gwork_enc(AES-256-GCM) → gwork_frag(≤64KB 分片) → DataChannel`。
//! 收端反向：重组 → 解密 → 交给 `PeerSession::dispatch`（与中继**同一条**代码路径，
//! 因此 `ALLOWED_PATHS` / root 闸门对 P2P 完全同样生效）。
//!
//! ## 本期范围（§7.2 分阶段落地的第一期）
//! - **host candidate**：枚举本机出口网卡地址（已实现）；
//! - **srflx candidate**：自己向 STUN 发 Binding Request 拿映射地址（已实现）；
//! - **relay candidate**：**不做**（需要自己实现 TURN 客户端：分配/续租/权限/通道绑定）。
//!   因此 P2P 只在「至少一侧非对称 NAT」时成功，其余情况移动端自动回落后台中继——
//!   **功能不受损**，只是没省下中继带宽。绝不因缺少 relay 而让链路不可用。
//!
//! ## 安全红线
//! - DataChannel 必须 `protocol = "gwork-v2"`，否则拒绝（§3）；
//! - 首帧必须是 `p2p_auth` 且 HMAC 校验通过，否则立刻断链且**不发**任何失败反馈（§3.1）；
//! - **鉴权前不处理任何业务帧**（`Authed::no()` → 断链），不是「先收下再校验」；
//! - 单 peer 在途 req ≤ 32，超出回 `res status=429`（§1.2）；
//! - 接收重组同时 ≤ 4 条、合计 ≤ 64MB，超出断链（§4 内存守卫）；
//! - 重组器**按实际收到的字节**记账（不是按声明的 n 预分配），否则一条
//!   `n=4096` 的单片消息就能让对端宣称 4096 个空槽位。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;

use crate::p2p_crypto::{AuthReplayGuard, SessionKey};

// ─── 契约常量（§3/§4）────────────────────────────────────────────────────────

/// DataChannel 的 `protocol` 字段。桌面据此拒绝非本协议的连接（§3）。
pub(crate) const DC_PROTOCOL: &str = "gwork-v2";
/// §4：单个分片的**明文**上限 64KB（base64 后约 86KB，在所有平台安全区内）。
pub(crate) const FRAG_PLAINTEXT_MAX: usize = 64 * 1024;
/// §4：接收方同时重组的消息条数上限。
pub(crate) const MAX_REASSEMBLIES: usize = 4;
/// §4：接收方重组占用内存合计上限 64MB。
pub(crate) const MAX_REASSEMBLY_BYTES: usize = 64 * 1024 * 1024;
/// §1.2：单 peer 在途 req 上限。
pub(crate) const MAX_INFLIGHT_REQ: usize = 32;
/// §3.3：连续 75s 无任何入站数据判死。
pub(crate) const IDLE_DEAD: Duration = Duration::from_secs(75);
/// STUN binding 请求超时（拿 srflx 候选；失败即只用 host，不影响可用性）。
const STUN_TIMEOUT: Duration = Duration::from_secs(3);

// ─── 分片（§4）───────────────────────────────────────────────────────────────

/// 把**密文信封 JSON 字符串**切成 ≤64KB 的分片信封（§4）。
///
/// 分片在加密之后做：对 `gwork_enc` 的 JSON **文本**按字节切，每片 base64 后放进 `d`。
/// 接收端重组得到原文本，再解析 `gwork_enc`。
///
/// ⚠️ 这里切的是 `ct_b64` 所在的**整条 JSON 字符串**，不是裸 `ct_b64`——
/// 早期实现对裸 base64 字符串分片、却在接收端用 `serde_json::from_str` 解析，
/// 接收端必然失败（编译期看不出来，只有真机联调才炸）。
pub(crate) fn split_fragments(id: &str, envelope_json: &str) -> Vec<String> {
    use base64::Engine;
    let bytes = envelope_json.as_bytes();
    let n = bytes.len().div_ceil(FRAG_PLAINTEXT_MAX).max(1);
    (0..n)
        .map(|i| {
            let start = i * FRAG_PLAINTEXT_MAX;
            let end = ((i + 1) * FRAG_PLAINTEXT_MAX).min(bytes.len());
            let d = base64::engine::general_purpose::STANDARD.encode(&bytes[start..end]);
            serde_json::json!({"type":"gwork_frag","id":id,"i":i,"n":n,"d":d}).to_string()
        })
        .collect()
}

/// 分片重组器（§4 内存守卫）。乱序到达可容忍（同 id 按 i 归位），
/// 但条数与内存双超限即拒（调用方断链）。
///
/// **内存记账口径**：只统计**实际收到**的字节。`slots` 用 `Vec<Option<Vec<u8>>>`
/// 按声明的 n 分配，但 n 上限 4096 且每个 `Option` 是 24B 指针槽，
/// 单条最坏 96KB 空槽开销，4 条合计 ≤ 384KB——可接受，
/// 而声明 n 换不来内存放大（真正的放大在 data，被 64MB 预算挡住）。
#[derive(Default)]
pub(crate) struct Reassembler {
    parts: HashMap<String, (usize, Vec<Option<Vec<u8>>>, usize)>,
    total_bytes: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Reassembled {
    /// 收齐了，可以交给解密。
    Complete(Vec<u8>),
    /// 还没收齐。
    Pending,
}

impl Reassembler {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 喂入一片。`Err(())` 表示触发内存守卫或畸形分片，调用方必须断链。
    pub(crate) fn push(&mut self, id: &str, i: usize, n: usize, data: &[u8]) -> Result<Reassembled, ()> {
        if id.is_empty() || n == 0 || n > 4096 || i >= n {
            return Err(()); // 畸形分片头
        }
        // 单片不得超过上限（否则「64KB 分片」约定被对端绕过，预算形同虚设）。
        if data.len() > FRAG_PLAINTEXT_MAX {
            return Err(());
        }
        if !self.parts.contains_key(id) {
            if self.parts.len() >= MAX_REASSEMBLIES {
                return Err(());
            }
            self.parts.insert(id.to_string(), (n, vec![None; n], 0));
        }
        let entry = self.parts.get_mut(id).ok_or(())?;
        if entry.0 != n {
            return Err(()); // 同一 id 的总片数前后不一致＝对端异常
        }
        if self.total_bytes + data.len() > MAX_REASSEMBLY_BYTES {
            return Err(());
        }
        let slot = entry.1.get_mut(i).ok_or(())?;
        if slot.is_some() {
            return Err(()); // 重复片
        }
        *slot = Some(data.to_vec());
        entry.2 += 1;
        self.total_bytes += data.len();
        if entry.2 == n {
            let (_, slots, _) = self.parts.remove(id).unwrap();
            let mut whole = Vec::with_capacity(self.total_bytes);
            for s in slots {
                whole.extend_from_slice(&s.ok_or(())?);
            }
            // 【关键】整条收齐后必须把已用额度还回去，否则预算只减不增，
            // 长时间跑满 64MB 后**每一条新消息**都会误判超限而永久断链。
            self.total_bytes -= whole.len();
            return Ok(Reassembled::Complete(whole));
        }
        Ok(Reassembled::Pending)
    }

    /// 当前在重组中的消息条数（单测断言用）。
    #[cfg(test)]
    pub(crate) fn in_flight(&self) -> usize {
        self.parts.len()
    }
}

// ─── 信令（§2）───────────────────────────────────────────────────────────────

/// 手机 → 桌面 的入站信令（经后台单播转发）。
#[derive(Debug, Clone, serde::Deserialize)]
pub(crate) struct SignalIn {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "peerId", default)]
    pub peer_id: String,
    #[serde(default)]
    pub epoch: i64,
    #[serde(default)]
    pub sdp: String,
    #[serde(default)]
    pub pk: String,
    #[serde(default)]
    pub candidate: String,
    #[serde(rename = "sdpMid", default)]
    pub sdp_mid: String,
    #[serde(rename = "sdpMLineIndex", default)]
    pub sdp_mline_index: Option<u16>,
    #[serde(default)]
    pub ts: i64,
}

/// 桌面 → 手机 的出站信令（经后台单播回传）。
pub(crate) fn signal_out(kind: &str, peer_id: &str, epoch: i64, extra: serde_json::Value) -> String {
    let mut v = serde_json::json!({"type": kind, "peerId": peer_id, "epoch": epoch});
    if let Some(obj) = extra.as_object() {
        for (k, val) in obj {
            v[k.clone()] = val.clone();
        }
    }
    v.to_string()
}

// ─── 候选地址采集（§7.2）────────────────────────────────────────────────────

/// 枚举本机可用的 host 地址（仅非环回 IPv4/IPv6）。
///
/// 刻意**不**引第三方网卡枚举库：Windows 下 `GetAdaptersAddresses` 的依赖面大，
/// 而这里只需要「能连出去的本地地址」。用 `UdpSocket::bind(0.0.0.0:0)` +
/// `connect` 一个公网地址让 OS 选出**出口网卡地址**——这是最稳的「主网卡」探测，
/// 且不需要任何额外 crate（无 C 依赖，不影响 CI/云打包）。
pub(crate) fn discover_host_addr() -> Option<SocketAddr> {
    for target in ["8.8.8.8:53", "1.1.1.1:53", "223.5.5.5:53"] {
        let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
        // connect 只是设置默认目标，不会真的发包（UDP 无握手）。
        if sock.connect(target).is_ok() {
            if let Ok(local) = sock.local_addr() {
                if !local.ip().is_loopback() && !local.ip().is_unspecified() {
                    return Some(local);
                }
            }
        }
    }
    None
}

/// 向 STUN 服务器发一次 Binding Request，拿映射地址（srflx 候选）。
///
/// **必须在给定的 `local`（即 P2P 自己的 UDP socket 地址）上收发**——映射地址是
/// 「这个 socket」在 NAT 上的出口，换 socket 就换映射。早先实现自己另开一个
/// socket 探测，拿到的是**另一个端口**的映射，作为 candidate 加进去必然打不通。
///
/// 失败返回 None —— 调用方退化为「只有 host candidate」，**不算错误**。
pub(crate) async fn discover_srflx(
    sock: &tokio::net::UdpSocket,
    stun_addr: SocketAddr,
) -> Option<SocketAddr> {
    use is::stun::{StunMessage, TransId};

    let local = sock.local_addr().ok()?;
    // 纯地址探测：不带 ICE username / MESSAGE-INTEGRITY（无 ufrag 可用），
    // 多数公共 STUN（stun.l.google.com 等）对无凭据 Binding Request 正常应答。
    let req = StunMessage::binding_request("", TransId::new(), false, 0, 0, false);
    let mut out = vec![0u8; 512];
    let n = req.to_bytes(None, &mut out, |_, _| [0u8; 20]).ok()?;
    sock.send_to(&out[..n], stun_addr).await.ok()?;

    let mut buf = vec![0u8; 1500];
    let deadline = tokio::time::Instant::now() + STUN_TIMEOUT;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let got = match tokio::time::timeout(remaining, sock.recv_from(&mut buf)).await {
            Ok(Ok((n, _))) => n,
            _ => return None,
        };
        let Ok(msg) = StunMessage::parse(&buf[..got]) else {
            continue; // 非 STUN 包（ICMP 错误转发等），继续等
        };
        if msg.is_successful_binding_response() {
            if let Some(mapped) = msg.mapped_address() {
                // 只接受与 base 同 IP 版本的映射（is::Candidate::server_reflexive 要求）。
                if mapped.is_ipv4() == local.is_ipv4() {
                    return Some(mapped);
                }
            }
        }
    }
}

// ─── peer 驱动循环（Sans-IO）────────────────────────────────────────────────

/// 一条 peer 的鉴权状态（§3.1）。**未鉴权的 peer 不得处理任何业务帧**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Authed {
    Yes,
    No,
}

/// 一条已鉴权 peer 的共享状态。
pub(crate) struct PeerState {
    pub peer_id: String,
    pub device_id: String,
    pub key: SessionKey,
    pub guard: tokio::sync::Mutex<AuthReplayGuard>,
    pub tx_seq: std::sync::atomic::AtomicU64,
    pub rx_seq: std::sync::atomic::AtomicU64,
    pub frag_seq: std::sync::atomic::AtomicU64,
    pub inflight: Arc<AtomicUsize>,
    pub reassembler: tokio::sync::Mutex<Reassembler>,
    /// 该 peer 的出站通道（DataChannel 写任务）。
    pub out: mpsc::UnboundedSender<String>,
}

impl PeerState {
    /// 封装一条业务明文 → `gwork_enc` 信封 → 分片后的 JSON 文本序列（§3.2 + §4）。
    ///
    /// `gwork_enc` 的形状：`{"type":"gwork_enc","seq":N,"n":"<b64 nonce>","c":"<b64 ct>"}`。
    pub(crate) fn seal_and_fragment(&self, plaintext: &[u8]) -> Option<Vec<String>> {
        let seq = self.tx_seq.fetch_add(1, Ordering::SeqCst);
        let (nonce_b64, ct_b64) = self.key.seal(&self.peer_id, seq, plaintext)?;
        let env = serde_json::json!({
            "type": "gwork_enc",
            "seq": seq,
            "n": nonce_b64,
            "c": ct_b64,
        });
        let fid = self.frag_seq.fetch_add(1, Ordering::SeqCst);
        Some(split_fragments(&format!("f-{}", fid), &env.to_string()))
    }
}

/// `handle_dc_text` 的结果类型。
///
/// 【为什么不能只返回 String】端到端联调抓出的 P0：原先三种语义完全不同的
/// 回复（明文鉴权确认 / 自己生成的控制信封 / 解密出的业务明文）都塞进一个
/// `Option<String>`，调用方只能靠 `starts_with` 猜。后果是**非 req 的业务帧
/// （如心跳 ping）被原样回弹**而不是交给 `dispatch` —— 手机永远收不到 pong，
/// 75s 看门狗一到就把链路判死。类型化后三条路径各走各的。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DcOutcome {
    /// `p2p_auth_ok`：必须**明文直写** DataChannel（§3.1，移动端先判明文 type）。
    AuthOk(String),
    /// 本模块自己生成的控制信封（§1.2 的 429）：加密后回对端。
    Control(String),
    /// 解密出的业务明文：交给 `PeerSession::dispatch`（与中继**同一条**路径）。
    Business(String),
}

/// 处理一条来自 DataChannel 的文本。
///
/// 返回值：`Ok(Some(业务文本))` 交给 `PeerSession::dispatch`；`Ok(None)` 无需回复
/// （`p2p_auth_ok` 已由调用方写出，或仅是中间分片）。
/// `Err` 表示**必须断链**（鉴权失败 / 密文异常 / 内存守卫触发 / seq 空洞 / 未鉴权）。
pub(crate) async fn handle_dc_text(
    state: &PeerState,
    authed: &mut Authed,
    text: &str,
) -> Result<Option<DcOutcome>, String> {
    let v: serde_json::Value = serde_json::from_str(text)
        .map_err(|_| "malformed json on datachannel".to_string())?;
    match v.get("type").and_then(|t| t.as_str()) {
        Some("p2p_auth") => {
            // 重复鉴权＝对端异常（一次协商只鉴权一次），直接断链。
            if *authed == Authed::Yes {
                return Err("duplicate p2p_auth".into());
            }
            let ts = v.get("ts").and_then(|t| t.as_i64()).unwrap_or(0);
            let mac = v.get("mac").and_then(|m| m.as_str()).unwrap_or("");
            let now = crate::p2p_crypto::now_ms();
            // §3.1：校验失败直接断链，**不发** p2p_auth_fail（不给暴力破解任何反馈）。
            if !state.key.verify_auth(&state.peer_id, &state.device_id, ts, mac) {
                return Err("p2p_auth mac mismatch".into());
            }
            if !state.guard.lock().await.accept(ts, now) {
                return Err("p2p_auth replay or skew".into());
            }
            *authed = Authed::Yes;
            Ok(Some(DcOutcome::AuthOk(
                serde_json::json!({"type":"p2p_auth_ok","peerId":state.peer_id}).to_string(),
            )))
        }
        Some("gwork_frag") => {
            // §3.1：鉴权之前的一切业务帧一律断链——不能「先收下再校验」。
            if *authed != Authed::Yes {
                return Err("business frame before p2p_auth".into());
            }
            let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
            let i = v.get("i").and_then(|x| x.as_u64()).unwrap_or(u64::MAX) as usize;
            let n = v.get("n").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
            let d = v.get("d").and_then(|x| x.as_str()).unwrap_or("");
            let raw = {
                use base64::Engine;
                base64::engine::general_purpose::STANDARD
                    .decode(d)
                    .map_err(|_| "bad fragment base64".to_string())?
            };
            let mut guard = state.reassembler.lock().await;
            match guard.push(id, i, n, &raw) {
                Err(()) => Err("reassembly guard tripped".into()),
                Ok(Reassembled::Pending) => Ok(None),
                Ok(Reassembled::Complete(whole)) => {
                    drop(guard);
                    // whole 是 gwork_enc 信封 JSON 的 UTF-8 字节。
                    let ct_text = String::from_utf8(whole)
                        .map_err(|_| "reassembled payload not utf8".to_string())?;
                    let env: serde_json::Value = serde_json::from_str(&ct_text)
                        .map_err(|_| "reassembled payload not json".to_string())?;
                    let seq = env.get("seq").and_then(|x| x.as_u64()).unwrap_or(u64::MAX);
                    let nonce = env.get("n").and_then(|x| x.as_str()).unwrap_or("");
                    let c = env.get("c").and_then(|x| x.as_str()).unwrap_or("");
                    // §3.2：seq 严格连续；有序可靠通道上的空洞＝对端异常，断链。
                    let expect = state.rx_seq.load(Ordering::SeqCst);
                    if seq != expect {
                        return Err(format!("seq gap: expected {} got {}", expect, seq));
                    }
                    state.rx_seq.store(seq + 1, Ordering::SeqCst);
                    let plain = state
                        .key
                        .open(&state.peer_id, nonce, c)
                        .ok_or_else(|| "gwork_enc decrypt failed".to_string())?;
                    let text = String::from_utf8(plain)
                        .map_err(|_| "decrypted payload not utf8".to_string())?;
                    // §1.2：单 peer 在途 req 上限。超限回 429，不转发内核。
                    // 计数由调用方在真正 dispatch 前后增减（见 `InflightGuard`），
                    // 这里只做准入判定——早先实现判完就结束，计数永远不增长，限流形同虚设。
                    if is_req_text(&text) && state.inflight.load(Ordering::SeqCst) >= MAX_INFLIGHT_REQ {
                        let req_id = req_id_of(&text).unwrap_or_default();
                        return Ok(Some(DcOutcome::Control(
                            serde_json::json!({
                                "type":"res","reqId":req_id,"status":429,
                                "body":"{\"code\":429,\"description\":\"too many in-flight requests\"}"
                            })
                            .to_string(),
                        )));
                    }
                    Ok(Some(DcOutcome::Business(text))) // 交给 PeerSession::dispatch（由调用方处理）
                }
            }
        }
        _ => Ok(None), // 未知 type 丢弃（与 v1 同口径）
    }
}

/// 这段业务文本是不是 req（在途限流用）。
pub(crate) fn is_req_text(text: &str) -> bool {
    matches!(
        crate::device_link::parse_incoming(text),
        crate::device_link::Incoming::Req(_)
    )
}

/// 取业务文本里的 reqId（429 信封必须带上，否则移动端无法配对响应）。
pub(crate) fn req_id_of(text: &str) -> Option<String> {
    match crate::device_link::parse_incoming(text) {
        crate::device_link::Incoming::Req(r) => Some(r.req_id),
        _ => None,
    }
}

/// 在途 req 的 RAII 计数：dispatch 期间持有，结束（res 发出）自动归还。
///
/// 早先实现只在 `handle_dc_text` 里 `load` 判定、从不 `fetch_add`，
/// 因此 `inflight` 恒为 0，§1.2 的限流**从未生效**。
///
/// 持 `Arc<AtomicUsize>` 而非借用：计数器必须能被 move 进 `tokio::spawn` 的
/// 转发任务（dispatch 是 spawn 出去的，借用会要求 `'static`）。
pub(crate) struct InflightGuard {
    counter: Arc<AtomicUsize>,
}

impl InflightGuard {
    pub(crate) fn acquire(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self { counter }
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::SeqCst);
    }
}

// ─── 单测 ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragments_cover_the_whole_payload_and_are_within_limit() {
        let payload = "x".repeat(FRAG_PLAINTEXT_MAX * 2 + 123);
        let frags = split_fragments("f-1", &payload);
        assert_eq!(frags.len(), 3);
        for f in &frags {
            let v: serde_json::Value = serde_json::from_str(f).unwrap();
            assert_eq!(v["type"], "gwork_frag");
            assert_eq!(v["id"], "f-1");
            assert_eq!(v["n"], 3);
            let d = v["d"].as_str().unwrap();
            assert!(d.len() <= FRAG_PLAINTEXT_MAX / 3 * 4 + 8, "fragment too big: {}", d.len());
        }
    }

    /// 回归锁：分片重组后必须**逐字节**等于原 `gwork_enc` JSON 文本。
    /// 早先实现对裸 `ct_b64` 分片却用 `from_str` 解析，重组必然失败。
    #[test]
    fn fragments_reassemble_to_the_exact_envelope_text() {
        let env = serde_json::json!({
            "type":"gwork_enc","seq":7,"n":"AAAAAAAAAAAAAAAA","c":"Zm9vYmFy"
        })
        .to_string();
        let frags = split_fragments("f-9", &env);
        let mut r = Reassembler::new();
        let mut out = None;
        for f in &frags {
            let v: serde_json::Value = serde_json::from_str(f).unwrap();
            let raw = {
                use base64::Engine;
                base64::engine::general_purpose::STANDARD
                    .decode(v["d"].as_str().unwrap())
                    .unwrap()
            };
            match r.push(
                v["id"].as_str().unwrap(),
                v["i"].as_u64().unwrap() as usize,
                v["n"].as_u64().unwrap() as usize,
                &raw,
            )
            .unwrap()
            {
                Reassembled::Complete(w) => out = Some(w),
                Reassembled::Pending => {}
            }
        }
        assert_eq!(out.expect("must complete"), env.as_bytes());
    }

    #[test]
    fn empty_payload_still_yields_one_fragment() {
        let frags = split_fragments("f-x", "");
        assert_eq!(frags.len(), 1);
        let v: serde_json::Value = serde_json::from_str(&frags[0]).unwrap();
        assert_eq!(v["n"], 1);
        assert_eq!(v["i"], 0);
    }

    #[test]
    fn reassembles_in_order_and_out_of_order() {
        let mut r = Reassembler::new();
        assert_eq!(r.push("a", 0, 2, b"hel").unwrap(), Reassembled::Pending);
        match r.push("a", 1, 2, b"lo").unwrap() {
            Reassembled::Complete(v) => assert_eq!(v, b"hello"),
            Reassembled::Pending => panic!("should be complete"),
        }
        // 乱序
        let mut r2 = Reassembler::new();
        assert_eq!(r2.push("b", 1, 2, b"lo").unwrap(), Reassembled::Pending);
        match r2.push("b", 0, 2, b"hel").unwrap() {
            Reassembled::Complete(v) => assert_eq!(v, b"hello"),
            Reassembled::Pending => panic!("should be complete out-of-order"),
        }
    }

    #[test]
    fn reassembler_rejects_malformed_and_duplicate_fragments() {
        let mut r = Reassembler::new();
        assert!(r.push("a", 0, 0, b"x").is_err(), "n==0");
        assert!(r.push("a", 5, 2, b"x").is_err(), "i>=n");
        assert!(r.push("a", 0, 99999, b"x").is_err(), "absurd n");
        assert!(r.push("", 0, 1, b"x").is_err(), "empty id");
        assert!(
            r.push("a", 0, 1, &vec![0u8; FRAG_PLAINTEXT_MAX + 1]).is_err(),
            "single fragment above the 64KB contract"
        );
        r.push("a", 0, 2, b"x").unwrap();
        assert!(r.push("a", 0, 2, b"x").is_err(), "duplicate index");
        assert!(r.push("a", 1, 3, b"y").is_err(), "inconsistent n for same id");
    }

    #[test]
    fn reassembler_enforces_message_count_guard() {
        let mut r = Reassembler::new();
        for i in 0..MAX_REASSEMBLIES {
            r.push(&format!("id-{}", i), 0, 2, b"x").unwrap();
        }
        assert_eq!(r.in_flight(), MAX_REASSEMBLIES);
        assert!(
            r.push("id-overflow", 0, 2, b"x").is_err(),
            "5th concurrent reassembly must be refused"
        );
    }

    /// 字节预算：单片有 64KB 上限，所以预算只能靠**多片累计**逼近。
    /// 1024 × 64KB 恰好等于 64MB 预算（允许），第 1025 片必须被拒。
    #[test]
    fn reassembler_enforces_byte_budget() {
        let mut r = Reassembler::new();
        let chunk = vec![0u8; FRAG_PLAINTEXT_MAX];
        let n = MAX_REASSEMBLY_BYTES / FRAG_PLAINTEXT_MAX; // 1024
        for i in 0..n {
            r.push("a", i, n + 1, &chunk).unwrap_or_else(|_| panic!("chunk {} must fit", i));
        }
        assert!(
            r.push("a", n, n + 1, &chunk).is_err(),
            "one byte over the 64MB budget must be refused"
        );
    }

    /// 回归锁（真机必炸的坑）：收齐后必须归还字节额度，否则预算只减不增，
    /// 跑满一次后**每条新消息**都会误判超限，链路永久断死。
    #[test]
    fn completed_message_returns_its_byte_budget() {
        let mut r = Reassembler::new();
        for round in 0..4 {
            let id = format!("m-{}", round);
            r.push(&id, 0, 2, &vec![7u8; 1024]).unwrap();
            match r.push(&id, 1, 2, &vec![7u8; 1024]).unwrap() {
                Reassembled::Complete(v) => assert_eq!(v.len(), 2048),
                Reassembled::Pending => panic!("round {} must complete", round),
            }
            assert_eq!(r.in_flight(), 0, "round {} must not leak a slot", round);
            assert_eq!(r.total_bytes, 0, "round {} must return its byte budget", round);
        }
        // 额度已归还：跑满整个 64MB 预算仍然被接受（旧实现这里会永久拒绝）。
        let chunk = vec![0u8; FRAG_PLAINTEXT_MAX];
        let n = MAX_REASSEMBLY_BYTES / FRAG_PLAINTEXT_MAX;
        for i in 0..n {
            r.push("big", i, n, &chunk).unwrap_or_else(|_| panic!("budget was not returned (chunk {})", i));
        }
    }

    #[test]
    fn signal_out_carries_peer_and_epoch() {
        let s = signal_out("p2p_answer", "peer-1", 3, serde_json::json!({"sdp":"v=0"}));
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["type"], "p2p_answer");
        assert_eq!(v["peerId"], "peer-1");
        assert_eq!(v["epoch"], 3);
        assert_eq!(v["sdp"], "v=0");
    }

    #[test]
    fn signal_in_parses_offer_and_candidate() {
        let s: SignalIn = serde_json::from_str(
            r#"{"type":"p2p_offer","peerId":"peer-1","epoch":2,"sdp":"v=0..."}"#,
        )
        .unwrap();
        assert_eq!(s.kind, "p2p_offer");
        assert_eq!(s.epoch, 2);
        assert_eq!(s.sdp, "v=0...");
        let c: SignalIn = serde_json::from_str(
            r#"{"type":"p2p_candidate","peerId":"peer-1","epoch":2,"candidate":"candidate:1 1 udp 1 1.2.3.4 5 typ host","sdpMid":"0","sdpMLineIndex":0}"#,
        )
        .unwrap();
        assert_eq!(c.candidate, "candidate:1 1 udp 1 1.2.3.4 5 typ host");
        assert_eq!(c.sdp_mid, "0");
        assert_eq!(c.sdp_mline_index, Some(0));
        // 空 candidate = end-of-candidates
        let e: SignalIn =
            serde_json::from_str(r#"{"type":"p2p_candidate","peerId":"p","epoch":1,"candidate":""}"#)
                .unwrap();
        assert!(e.candidate.is_empty());
    }

    #[test]
    fn protocol_label_is_the_contract_value() {
        // 移动端按这个字符串建 DataChannel；改动会让 P2P 全面失配。
        assert_eq!(DC_PROTOCOL, "gwork-v2");
    }

    // ── 鉴权闸门（§3.1 安全红线）──

    fn state_for(key: SessionKey) -> PeerState {
        let (tx, _rx) = mpsc::unbounded_channel();
        PeerState {
            peer_id: "peer-1".into(),
            device_id: "dev-1".into(),
            key,
            guard: tokio::sync::Mutex::new(AuthReplayGuard::new()),
            tx_seq: Default::default(),
            rx_seq: Default::default(),
            frag_seq: Default::default(),
            inflight: Arc::new(AtomicUsize::new(0)),
            reassembler: tokio::sync::Mutex::new(Reassembler::new()),
            out: tx,
        }
    }

    /// 未鉴权时收到业务帧必须断链，且**不得**回任何内容。
    #[tokio::test]
    async fn business_frame_before_auth_is_rejected() {
        let st = state_for(SessionKey::from_raw([3u8; 32]));
        let mut authed = Authed::No;
        let frag = serde_json::json!({
            "type":"gwork_frag","id":"f-0","i":0,"n":1,"d":"e30="
        })
        .to_string();
        let err = handle_dc_text(&st, &mut authed, &frag).await.unwrap_err();
        assert!(err.contains("before p2p_auth"), "got: {}", err);
    }

    /// 鉴权通过 → 状态翻转 → 再发业务帧不再被鉴权闸门拦。
    #[tokio::test]
    async fn auth_marks_peer_authenticated_and_rejects_replay() {
        let key = SessionKey::from_raw([5u8; 32]);
        let st = state_for(key.clone());
        let ts = crate::p2p_crypto::now_ms();
        let mac = key.auth_mac("peer-1", "dev-1", ts);
        let mut authed = Authed::No;
        let good = serde_json::json!({"type":"p2p_auth","ts":ts,"mac":mac}).to_string();
        let reply = handle_dc_text(&st, &mut authed, &good).await.unwrap();
        assert!(
            matches!(reply, Some(DcOutcome::AuthOk(ref t)) if t.contains("p2p_auth_ok")),
            "a valid p2p_auth must yield a plaintext AuthOk, got {:?}",
            reply
        );
        assert_eq!(authed, Authed::Yes);

        // 同一 peer 上重放同一个 ts 必须断链（防重放是**按 peer** 记的，
        // 所以必须复用同一个 state 的 guard；全新 state 的 guard 是空的，
        // 接受同一 ts 是正确行为，不是漏洞）。
        let mut replay_authed = Authed::No;
        assert!(
            handle_dc_text(&st, &mut replay_authed, &good).await.is_err(),
            "same ts twice on one peer must be refused"
        );
        assert_eq!(replay_authed, Authed::No, "replay must not authenticate the peer");

        // 换一个新 ts 仍然可以被接受（证明上面失败确实来自重放而非时钟）。
        let ts2 = ts + 1;
        let mac2 = key.auth_mac("peer-1", "dev-1", ts2);
        let fresh = serde_json::json!({"type":"p2p_auth","ts":ts2,"mac":mac2}).to_string();
        let st_fresh = state_for(key.clone());
        let mut af = Authed::No;
        assert!(handle_dc_text(&st_fresh, &mut af, &fresh).await.is_ok());
        assert_eq!(af, Authed::Yes);

        // 错误 MAC 必须断链（且不回任何反馈）。
        let st3 = state_for(key);
        let mut a3 = Authed::No;
        let bad = serde_json::json!({"type":"p2p_auth","ts":ts,"mac":"AAAA"}).to_string();
        assert!(handle_dc_text(&st3, &mut a3, &bad).await.is_err());
        assert_eq!(a3, Authed::No);
    }

    /// 回归锁：鉴权过的 peer 再发一次 p2p_auth ＝ 对端异常，必须断链。
    #[tokio::test]
    async fn duplicate_auth_is_rejected() {
        let key = SessionKey::from_raw([5u8; 32]);
        let st = state_for(key.clone());
        let ts = crate::p2p_crypto::now_ms();
        let mac = key.auth_mac("peer-1", "dev-1", ts);
        let good = serde_json::json!({"type":"p2p_auth","ts":ts,"mac":mac}).to_string();
        let mut authed = Authed::No;
        handle_dc_text(&st, &mut authed, &good).await.unwrap();
        let err = handle_dc_text(&st, &mut authed, &good).await.unwrap_err();
        assert!(err.contains("duplicate"), "got: {}", err);
    }

    /// §1.2 限流：inflight 满 32 时 req 被 429，且在途计数能正确归还。
    #[tokio::test]
    async fn inflight_limit_returns_429_and_guard_releases() {
        let key = SessionKey::from_raw([9u8; 32]);
        let st = state_for(key);
        st.inflight.store(MAX_INFLIGHT_REQ, Ordering::SeqCst);
        let mut authed = Authed::Yes;

        // 手工造一条「已收齐」的 gwork_frag，负载是 req。
        let plain = r#"{"type":"req","reqId":"r-77","method":"GET","path":"/web/chat/meta"}"#;
        let (n_b64, c_b64) = st.key.seal("peer-1", 0, plain.as_bytes()).unwrap();
        let env = serde_json::json!({"type":"gwork_enc","seq":0,"n":n_b64,"c":c_b64}).to_string();
        let frag = serde_json::json!({
            "type":"gwork_frag","id":"f-0","i":0,"n":1,
            "d": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, env.as_bytes())
        })
        .to_string();
        let reply = handle_dc_text(&st, &mut authed, &frag).await.unwrap().unwrap();
        let reply = match reply {
            DcOutcome::Control(t) => t,
            other => panic!("over-limit req must yield Control, got {:?}", other),
        };
        let v: serde_json::Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v["type"], "res");
        assert_eq!(v["status"], 429, "over-limit req must be refused, not forwarded");
        assert_eq!(v["reqId"], "r-77", "429 must carry reqId so the phone can pair it");

        // RAII 计数归还
        {
            let _g = InflightGuard::acquire(st.inflight.clone());
            assert_eq!(st.inflight.load(Ordering::SeqCst), MAX_INFLIGHT_REQ + 1);
        }
        assert_eq!(st.inflight.load(Ordering::SeqCst), MAX_INFLIGHT_REQ);
    }

    /// seq 空洞必须断链（有序可靠通道上的空洞＝对端异常）。
    #[tokio::test]
    async fn seq_gap_breaks_the_link() {
        let key = SessionKey::from_raw([11u8; 32]);
        let st = state_for(key);
        let mut authed = Authed::Yes;
        let plain = r#"{"type":"ping"}"#;
        let (n_b64, c_b64) = st.key.seal("peer-1", 5, plain.as_bytes()).unwrap();
        let env = serde_json::json!({"type":"gwork_enc","seq":5,"n":n_b64,"c":c_b64}).to_string();
        let frag = serde_json::json!({
            "type":"gwork_frag","id":"f-0","i":0,"n":1,
            "d": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, env.as_bytes())
        })
        .to_string();
        let err = handle_dc_text(&st, &mut authed, &frag).await.unwrap_err();
        assert!(err.contains("seq gap"), "got: {}", err);
    }

    /// seal → 分片 → 重组 → open 全链路往返（与移动端契约一致）。
    #[tokio::test]
    async fn seal_fragment_reassemble_open_roundtrip() {
        let key = SessionKey::from_raw([13u8; 32]);
        let st = state_for(key);
        let mut authed = Authed::Yes;
        let plain = r#"{"type":"ping"}"#;
        let frags = st.seal_and_fragment(plain.as_bytes()).expect("seal");
        assert_eq!(frags.len(), 1, "small payload is one fragment");
        let reply = handle_dc_text(&st, &mut authed, &frags[0]).await.unwrap();
        assert_eq!(
            reply,
            Some(DcOutcome::Business(plain.to_string())),
            "decrypted plaintext must be the v1 envelope verbatim, tagged Business"
        );
    }

    /// 大负载跨多片往返（含乱序）。
    #[tokio::test]
    async fn large_payload_roundtrips_across_fragments() {
        let key = SessionKey::from_raw([17u8; 32]);
        let st = state_for(key);
        let mut authed = Authed::Yes;
        let plain = format!(r#"{{"type":"res","reqId":"r-1","status":200,"body":"{}"}}"#, "y".repeat(200_000));
        let mut frags = st.seal_and_fragment(plain.as_bytes()).expect("seal");
        assert!(frags.len() > 1, "200KB payload must be fragmented");
        frags.reverse(); // 乱序到达
        let mut out = None;
        for f in &frags {
            if let Some(DcOutcome::Business(t)) = handle_dc_text(&st, &mut authed, f).await.unwrap() {
                out = Some(t);
            }
        }
        assert_eq!(out.expect("must complete"), plain);
    }
}
