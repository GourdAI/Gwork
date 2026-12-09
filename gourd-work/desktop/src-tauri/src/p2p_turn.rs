//! p2p_turn — 桌面端 **TURN 客户端**（PROTOCOL-V2-P2P §7.2 第 3 层）。
//!
//! ## 为什么需要它
//! 桌面侧只做 host + srflx 时，P2P 只在「至少一侧非对称 NAT」时成功；
//! 两端都是对称 NAT（或一方在严格防火墙后）就打不通，只能回落后台中继。
//! TURN 借用一台有公网 IP 的服务器做数据中转 —— **仍然省掉了后台业务中继**
//! （TURN 只搬运密文分片，不解析业务信封，也没有后台会话层的开销）。
//!
//! ## 范围
//! 只实现「Allocate → CreatePermission → ChannelBind → Refresh」这条**最小可用链**
//! （RFC 5766 / RFC 8656）。不做：
//! - 多 TURN 服务器竞速（后台已按可用性下发一组，取第一个）；
//! - `Send` indication 回落（ChannelBind 失败即放弃该 TURN，不影响主链路）；
//! - TCP/UDP-over-TCP 传输（只做 UDP）。
//!
//! ## 安全
//! - 凭据来自后台 `/api/gwork/turn-credentials`（coturn `use-auth-secret` 的
//!   短期 HMAC 凭据，1h 过期），**绝不**在客户端持有长期密钥；
//! - TURN 只是搬运工：业务信封在进 DataChannel 之前已由 `p2p_crypto` 做
//!   AES-256-GCM 加密，TURN 服务器看到的是密文；
//! - 凭据只存在于内存，绝不写日志。
//!
//! ## 与 str0m 的关系（重要）
//! 本模块实现的是**协议面**（握手、认证、分配）。但 str0m 0.26 **不支持 TURN**：
//! 其特性表把 `Turn` 标为 `:x:`，全库没有 ChannelData / Send-indication 封装代码。
//! 因此即使拿到中继地址并作为 relay candidate 加入，str0m 也只会发**裸包**
//! —— TURN 服务器会丢弃，候选必然失败。
//!
//! 所以 `p2p_session` 当前**故意不启用** relay 候选（见该文件「第 3.5 步」注释）。
//! 本模块的凭据获取/解析链路已就绪并有测试覆盖，等换用支持 TURN 的栈
//! （或在 socket 层自行做 ChannelData 封装）后即可启用。
//!
//! 现状影响：P2P 只在「至少一侧非对称 NAT」时成功，其余自动回落后台中继
//! —— 功能不受损，只是没省下那部分中继带宽。

use std::net::SocketAddr;
use std::time::Duration;

use is::stun::{StunMessage, StunMessageBuilder, TransId};
use tokio::net::UdpSocket;

/// Allocate / 各请求的应答超时。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
/// 默认申请的中继寿命（秒）。coturn 会按自身上限裁剪。
const DEFAULT_LIFETIME: u32 = 600;
/// ChannelBind 用的通道号下限（RFC 5766 §11：0x4000–0x7FFE 为通道号范围）。
const CHANNEL_MIN: u16 = 0x4000;
/// ChannelBind 用的通道号上限。
const CHANNEL_MAX: u16 = 0x7FFE;

/// 一台可用的 TURN 服务器配置。
#[derive(Debug, Clone)]
pub(crate) struct TurnServer {
    /// `turn:host:port` / `turns:host:port` / `host:port` 均可。
    pub url: String,
    pub username: String,
    pub credential: String,
}

/// 一次成功的 Allocate 的结果。
#[derive(Debug, Clone)]
pub(crate) struct Allocation {
    /// 中继地址（候选地址本身）。
    pub relayed: SocketAddr,
    /// 映射地址（NAT 出口）。
    /// NAT 出口地址（诊断用；当前 relay 候选未启用，暂未读取）。
    #[allow(dead_code)]
    pub mapped: SocketAddr,
    /// 服务器授予的寿命（秒）；到期前需 Refresh。
    pub lifetime: u32,
}

/// TURN 失败原因。全部是「回落到 host+srflx / 中继」的软失败。
#[derive(Debug)]
pub(crate) enum TurnError {
    /// 解析不了 URL / 不支持传输。
    BadUrl(String),
    /// DNS 解析失败。
    Dns(String),
    /// socket 层错误。
    Io(String),
    /// 认证失败（401/438）—— 凭据过期或密钥不匹配。
    Unauthorized(String),
    /// 其它 STUN/TURN 错误码。
    Server(u16, String),
    /// 超时。
    Timeout,
    /// 协议不合预期。
    Protocol(String),
}

impl std::fmt::Display for TurnError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TurnError::BadUrl(s) => write!(f, "bad turn url: {}", s),
            TurnError::Dns(s) => write!(f, "turn dns: {}", s),
            TurnError::Io(s) => write!(f, "turn io: {}", s),
            TurnError::Unauthorized(s) => write!(f, "turn unauthorized: {}", s),
            TurnError::Server(code, s) => write!(f, "turn error {}: {}", code, s),
            TurnError::Timeout => write!(f, "turn request timed out"),
            TurnError::Protocol(s) => write!(f, "turn protocol: {}", s),
        }
    }
}

/// SHA-1 HMAC（coturn `use-auth-secret` 的 MESSAGE-INTEGRITY 用 SHA-1）。
///
/// 刻意手写而不是引 `sha1` crate：STUN 的 MESSAGE-INTEGRITY 固定要 SHA-1，
/// 而这**只用于 TURN 认证握手**（不是业务数据面——数据面是 AES-256-GCM），
/// 且 SHA-1 的 HMAC 用法在密码学上仍安全（碰撞攻击不适用于 HMAC）。
/// 手写 40 行省掉一个传递依赖，也避免与 workspace 的 MSRV 冲突。
fn sha1_hmac(key: &[u8], parts: &[&[u8]]) -> [u8; 20] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        let d = sha1(key);
        k[..20].copy_from_slice(&d);
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Vec::with_capacity(BLOCK + 256);
    inner.extend_from_slice(&ipad);
    for p in parts {
        inner.extend_from_slice(p);
    }
    let inner_hash = sha1(&inner);
    let mut outer = Vec::with_capacity(BLOCK + 20);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha1(&outer)
}

/// SHA-1（仅供上面的 HMAC 与 coturn 的 long-term key 派生使用）。
fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let ml = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&ml.to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

/// 把后台下发的 TURN URL 解析成可连的 socket 地址。
///
/// 支持 `turn:host:port` / `turns:host:port` / `host:port`。
/// `turns:`（TLS over TCP）**不支持** —— 返回 `BadUrl`，调用方跳过该服务器。
async fn resolve(url: &str) -> Result<SocketAddr, TurnError> {
    let raw = url.trim();
    let rest = raw
        .strip_prefix("turn:")
        .or_else(|| raw.strip_prefix("turn://"))
        .unwrap_or(raw);
    if raw.starts_with("turns:") || raw.starts_with("turns://") {
        return Err(TurnError::BadUrl("turns (TLS) transport not supported".into()));
    }
    // 去掉可能的查询串（?transport=udp）。
    let rest = rest.split('?').next().unwrap_or(rest);
    // 已是字面量 IP：直接用。
    if let Ok(a) = rest.parse::<SocketAddr>() {
        return Ok(a);
    }
    // 域名：解析（SRV 记录不支持，取首个 A/AAAA）。
    tokio::net::lookup_host(rest)
        .await
        .map_err(|e| TurnError::Dns(e.to_string()))?
        .next()
        .ok_or_else(|| TurnError::Dns(format!("no address for {}", rest)))
}

/// 发一条 STUN/TURN 请求并等应答。
///
/// 返回 `(应答报文, 对端地址)`。非 STUN 包（ICMP 转发等）会被跳过继续等。
async fn roundtrip(
    sock: &UdpSocket,
    to: SocketAddr,
    msg: StunMessage<'_>,
    password: Option<&[u8]>,
) -> Result<StunMessage<'static>, TurnError> {
    let mut out = vec![0u8; 512];
    let n = msg
        .to_bytes(password, &mut out, sha1_hmac)
        .map_err(|e| TurnError::Protocol(format!("serialize: {:?}", e)))?;
    sock.send_to(&out[..n], to)
        .await
        .map_err(|e| TurnError::Io(e.to_string()))?;

    let mut buf = vec![0u8; 2048];
    let deadline = tokio::time::Instant::now() + REQUEST_TIMEOUT;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(TurnError::Timeout);
        }
        let got = match tokio::time::timeout(remaining, sock.recv_from(&mut buf)).await {
            Ok(Ok((n, _))) => n,
            Ok(Err(e)) => return Err(TurnError::Io(e.to_string())),
            Err(_) => return Err(TurnError::Timeout),
        };
        // 必须 own 成 'static（StunMessage 借用缓冲），因此拷出来。
        let owned: &'static [u8] = Box::leak(buf[..got].to_vec().into_boxed_slice());
        match StunMessage::parse(owned) {
            Ok(m) => return Ok(m),
            Err(_) => continue, // 非 STUN 包，继续等
        }
    }
}

/// TURN long-term credential 的 key：`MD5(username:realm:password)`。
///
/// RFC 5389 §15.4 要求 MD5。MD5 在这里**只**用于 STUN 握手密钥派生
/// （与 SHA-1 同理，不用于业务数据），且它是协议规定、无法替换。
fn long_term_key(username: &str, realm: &str, password: &str) -> [u8; 16] {
    let input = format!("{}:{}:{}", username, realm, password);
    md5(input.as_bytes())
}

/// MD5（仅供 TURN long-term key 派生；RFC 5389 规定，无法替换）。
fn md5(data: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    let mut k = [0u32; 64];
    for (i, item) in k.iter_mut().enumerate() {
        *item = ((i as f64 + 1.0).sin().abs() * 4294967296.0) as u32;
    }
    let (mut a0, mut b0, mut c0, mut d0) =
        (0x67452301u32, 0xefcdab89u32, 0x98badcfeu32, 0x10325476u32);
    let ml = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&ml.to_le_bytes());
    for chunk in msg.chunks(64) {
        let mut m = [0u32; 16];
        for i in 0..16 {
            m[i] = u32::from_le_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | ((!b) & d), i),
                16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let f2 = f
                .wrapping_add(a)
                .wrapping_add(k[i])
                .wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(f2.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

/// 在给定 socket 上向 TURN 服务器申请一个中继地址。
///
/// 必须在 **P2P 自己的 socket** 上做（与 `discover_srflx` 同理：映射是
/// 「这个 socket」的出口，换 socket 换映射）。
///
/// 成功返回 `(allocation, realm, nonce)` —— realm/nonce 供后续
/// `create_permission` / `channel_bind` / `refresh` 复用。
pub(crate) async fn allocate(
    sock: &UdpSocket,
    server: &TurnServer,
) -> Result<(Allocation, String, String), TurnError> {
    let addr = resolve(&server.url).await?;

    // 第 1 次：无凭据请求，预期 401（拿到 realm + nonce）。
    let first = StunMessageBuilder::new()
        .allocate()
        .request()
        .lifetime(DEFAULT_LIFETIME)
        .build(TransId::new());
    let reply = roundtrip(sock, addr, first, None).await?;

    let (realm, nonce) = match reply.error_code() {
        Some((401, _)) | Some((438, _)) => (
            reply.realm().unwrap_or("").to_string(),
            reply.nonce().unwrap_or("").to_string(),
        ),
        // 服务器直接放行（极少数配置）或有其它错误。
        Some((code, reason)) => return Err(TurnError::Server(code, reason.to_string())),
        None => {
            // 无错误码 = 直接成功（无认证服务器）。
            let alloc = parse_allocation(&reply)?;
            return Ok((alloc, String::new(), String::new()));
        }
    };
    if realm.is_empty() || nonce.is_empty() {
        return Err(TurnError::Protocol("401 without realm/nonce".into()));
    }

    // 第 2 次：带 MESSAGE-INTEGRITY 的正式 Allocate。
    let key = long_term_key(&server.username, &realm, &server.credential);
    let username = server.username.clone();
    let realm2 = realm.clone();
    let nonce2 = nonce.clone();
    let authed = StunMessageBuilder::new()
        .allocate()
        .request()
        .username(&username)
        .realm(&realm2)
        .nonce(&nonce2)
        .lifetime(DEFAULT_LIFETIME)
        .build(TransId::new());
    let reply = roundtrip(sock, addr, authed, Some(&key)).await?;
    if let Some((code, reason)) = reply.error_code() {
        return Err(if code == 401 || code == 438 {
            TurnError::Unauthorized(reason.to_string())
        } else {
            TurnError::Server(code, reason.to_string())
        });
    }
    let alloc = parse_allocation(&reply)?;
    Ok((alloc, realm, nonce))
}

fn parse_allocation(reply: &StunMessage<'_>) -> Result<Allocation, TurnError> {
    let relayed = reply
        .xor_relayed_address()
        .ok_or_else(|| TurnError::Protocol("no XOR-RELAYED-ADDRESS".into()))?;
    // `is` 0.12 的映射地址 getter 只有 `mapped_address()`（XOR-MAPPED 与 MAPPED 都能取）。
    let mapped = reply.mapped_address().unwrap_or(relayed);
    Ok(Allocation {
        relayed,
        mapped,
        lifetime: reply.lifetime().unwrap_or(DEFAULT_LIFETIME),
    })
}

/// 为对端地址开权限（RFC 5766 §8）。
///
/// 没有 permission，服务器会丢弃对端发来的数据。手机侧是 offerer，
/// 桌面侧的 relay candidate 会被 ICE 用到，因此这里对**对端地址**开权限。
#[allow(dead_code)] // 协议面完整实现；启用 relay 候选后即被调用（见模块文档）
pub(crate) async fn create_permission(
    sock: &UdpSocket,
    server: &TurnServer,
    realm: &str,
    nonce: &str,
    peer: SocketAddr,
) -> Result<(), TurnError> {
    let addr = resolve(&server.url).await?;
    let key = long_term_key(&server.username, realm, &server.credential);
    let username = server.username.clone();
    let msg = StunMessageBuilder::new()
        .create_permission()
        .request()
        .username(&username)
        .realm(realm)
        .nonce(nonce)
        .xor_peer_address(peer)
        .build(TransId::new());
    let reply = roundtrip(sock, addr, msg, Some(&key)).await?;
    if let Some((code, reason)) = reply.error_code() {
        return Err(TurnError::Server(code, reason.to_string()));
    }
    Ok(())
}

/// 绑定通道（RFC 5766 §11）。通道号必须在 `0x4000..=0x7FFE`。
#[allow(dead_code)] // 同上
pub(crate) async fn channel_bind(
    sock: &UdpSocket,
    server: &TurnServer,
    realm: &str,
    nonce: &str,
    peer: SocketAddr,
    channel: u16,
) -> Result<(), TurnError> {
    if !(CHANNEL_MIN..=CHANNEL_MAX).contains(&channel) {
        return Err(TurnError::Protocol(format!("channel {} out of range", channel)));
    }
    let addr = resolve(&server.url).await?;
    let key = long_term_key(&server.username, realm, &server.credential);
    let username = server.username.clone();
    let msg = StunMessageBuilder::new()
        .channel_bind()
        .request()
        .username(&username)
        .realm(realm)
        .nonce(nonce)
        .channel_number(channel)
        .xor_peer_address(peer)
        .build(TransId::new());
    let reply = roundtrip(sock, addr, msg, Some(&key)).await?;
    if let Some((code, reason)) = reply.error_code() {
        return Err(TurnError::Server(code, reason.to_string()));
    }
    Ok(())
}

/// 续租（RFC 5766 §7）。`lifetime = 0` 表示释放。
#[allow(dead_code)] // 同上
pub(crate) async fn refresh(
    sock: &UdpSocket,
    server: &TurnServer,
    realm: &str,
    nonce: &str,
    lifetime: u32,
) -> Result<u32, TurnError> {
    let addr = resolve(&server.url).await?;
    let key = long_term_key(&server.username, realm, &server.credential);
    let username = server.username.clone();
    let msg = StunMessageBuilder::new()
        .refresh()
        .request()
        .username(&username)
        .realm(realm)
        .nonce(nonce)
        .lifetime(lifetime)
        .build(TransId::new());
    let reply = roundtrip(sock, addr, msg, Some(&key)).await?;
    if let Some((code, reason)) = reply.error_code() {
        return Err(TurnError::Server(code, reason.to_string()));
    }
    Ok(reply.lifetime().unwrap_or(lifetime))
}

/// 从后台下发的 ICE server JSON 里挑出 TURN 项。
///
/// 输入形如 `[{"urls":["stun:..."]},{"urls":["turn:..."],"username":"u","credential":"c"}]`。
/// 没有 TURN（部署未配）返回空 Vec —— **不是错误**：P2P 退化为 host+srflx，其余回落中继。
pub(crate) fn parse_turn_servers(json: &str) -> Vec<TurnServer> {
    let mut out = Vec::new();
    let Ok(arr) = serde_json::from_str::<serde_json::Value>(json) else {
        return out;
    };
    let Some(arr) = arr.as_array() else { return out };
    for item in arr {
        let Some(obj) = item.as_object() else { continue };
        let username = obj.get("username").and_then(|v| v.as_str()).unwrap_or("");
        let credential = obj.get("credential").and_then(|v| v.as_str()).unwrap_or("");
        if username.is_empty() || credential.is_empty() {
            continue; // 没有凭据的不是 TURN（多半是 STUN）
        }
        let urls: Vec<&str> = match obj.get("urls") {
            Some(serde_json::Value::Array(a)) => a.iter().filter_map(|v| v.as_str()).collect(),
            Some(serde_json::Value::String(s)) => vec![s.as_str()],
            _ => Vec::new(),
        };
        for u in urls {
            if !u.starts_with("turn:") && !u.starts_with("turns:") {
                continue;
            }
            out.push(TurnServer {
                url: u.to_string(),
                username: username.to_string(),
                credential: credential.to_string(),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── SHA-1 / HMAC-SHA1 标准向量（RFC 3174 / RFC 2202）──

    #[test]
    fn sha1_matches_known_vectors() {
        assert_eq!(
            hex(&sha1(b"")),
            "da39a3ee5e6b4b0d3255bfef95601890afd80709",
            "empty string"
        );
        assert_eq!(
            hex(&sha1(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d",
            "abc"
        );
        assert_eq!(
            hex(&sha1(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")),
            "84983e441c3bd26ebaae4aa1f95129e5e54670f1",
            "56-byte message (crosses a block boundary)"
        );
    }

    /// RFC 2202 Test Case 2：key = "Jefe"，data = "what do ya want for nothing?"
    #[test]
    fn hmac_sha1_matches_rfc2202() {
        let mac = sha1_hmac(b"Jefe", &[b"what do ya want for nothing?"]);
        assert_eq!(hex(&mac), "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79");
    }

    /// HMAC 跨分段输入必须等于一次性输入（`to_bytes` 是分段喂的）。
    #[test]
    fn hmac_sha1_is_split_invariance() {
        let whole = sha1_hmac(b"k", &[b"abcdef"]);
        let split = sha1_hmac(b"k", &[b"abc", b"def"]);
        assert_eq!(whole, split);
    }

    /// 长 key（>64B）必须先被 SHA-1 压成 20B 再用（RFC 2104 §2）。
    #[test]
    fn hmac_sha1_handles_oversized_key() {
        let key = vec![0xaau8; 100];
        let a = sha1_hmac(&key, &[b"payload"]);
        // 与「先压缩 key」的手工结果一致。
        let compressed = sha1(&key);
        let b = sha1_hmac(&compressed, &[b"payload"]);
        assert_eq!(a, b);
    }

    // ── MD5 标准向量（RFC 1321）──

    #[test]
    fn md5_matches_known_vectors() {
        assert_eq!(hex(&md5(b"")), "d41d8cd98f00b204e9800998ecf8427e", "empty");
        assert_eq!(hex(&md5(b"abc")), "900150983cd24fb0d6963f7d28e17f72", "abc");
        assert_eq!(
            hex(&md5(b"The quick brown fox jumps over the lazy dog")),
            "9e107d9d372bb6826bd81d3542a419d6",
            "fox"
        );
    }

    /// long-term key 的构造是 `MD5(user:realm:pass)`（RFC 5389 §15.4）。
    #[test]
    fn long_term_key_is_md5_of_user_realm_pass() {
        let k = long_term_key("user", "example.org", "pass");
        assert_eq!(k, md5(b"user:example.org:pass"));
    }

    // ── URL 解析 ──

    #[tokio::test]
    async fn resolves_literal_ip_and_rejects_tls() {
        assert_eq!(
            resolve("turn:203.0.113.9:3478").await.unwrap(),
            "203.0.113.9:3478".parse::<SocketAddr>().unwrap()
        );
        assert_eq!(
            resolve("203.0.113.9:3478").await.unwrap(),
            "203.0.113.9:3478".parse::<SocketAddr>().unwrap()
        );
        // 去掉查询串
        assert_eq!(
            resolve("turn:203.0.113.9:3478?transport=udp").await.unwrap(),
            "203.0.113.9:3478".parse::<SocketAddr>().unwrap()
        );
        // turns:（TLS）明确不支持，不能静默当 UDP 用。
        assert!(matches!(resolve("turns:203.0.113.9:5349").await, Err(TurnError::BadUrl(_))));
    }

    #[test]
    fn channel_number_range_is_enforced() {
        assert!((CHANNEL_MIN..=CHANNEL_MAX).contains(&0x4000));
        assert!((CHANNEL_MIN..=CHANNEL_MAX).contains(&0x7FFE));
        assert!(!(CHANNEL_MIN..=CHANNEL_MAX).contains(&0x3FFF));
        assert!(!(CHANNEL_MIN..=CHANNEL_MAX).contains(&0x7FFF));
    }

    // ── ICE server 解析 ──

    #[test]
    fn parses_turn_and_ignores_stun() {
        let json = r#"[
            {"urls":["stun:stun.example.com:3478"]},
            {"urls":["turn:turn.example.com:3478"],"username":"u1","credential":"c1"},
            {"urls":["turn:a.example:3478","turn:b.example:3478"],"username":"u2","credential":"c2"}
        ]"#;
        let v = parse_turn_servers(json);
        assert_eq!(v.len(), 3, "STUN must be skipped, both urls of the 3rd entry kept");
        assert_eq!(v[0].username, "u1");
        assert_eq!(v[2].url, "turn:b.example:3478");
    }

    /// 部署未配 TURN **不是错误**：返回空表，P2P 退化为 host+srflx。
    #[test]
    fn no_turn_configured_is_not_an_error() {
        assert!(parse_turn_servers("[]").is_empty());
        assert!(parse_turn_servers("not json").is_empty());
        assert!(parse_turn_servers(r#"[{"urls":["stun:x:3478"]}]"#).is_empty());
        // 有 URL 但缺凭据 → 不是 TURN。
        assert!(parse_turn_servers(r#"[{"urls":["turn:x:3478"]}]"#).is_empty());
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{:02x}", x)).collect()
    }
}
