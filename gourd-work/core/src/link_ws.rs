//! link_ws — 设备中转（device_link）用的 WebSocket 传输层与重连退避。
//!
//! ## 为什么这个模块单独存在
//!
//! 这两样东西原先住在 `channels::transport` / `channels::runner` 里，是 IM 通道
//! （微信 / 飞书 / 钉钉）的实现细节。**但在 2026-12 用户拍板删除远控通道后**，
//! 桌面壳的 `device_link.rs`（移动端 ⇄ 官方后台 ⇄ 本地内核的实时代理）仍然依赖
//! 它们：
//!   · `WsTransport` / `WsPair` / `WsSink` / `WsSource` / `WsMsg`：把一条 WS 连接
//!     拆成「读半 + 写半」，调用方才能 `select!` 地同时收发心跳与取消信号；
//!   · `TungsteniteWs`：生产实现（生产用 tokio-tungstenite，测试注入脚本化假实现，
//!     因此**本模块的任何测试都不得真的联网**）；
//!   · `link_ws_config()`：设备链路自己钉的 32MB 单条消息预算（见常量上的说明）；
//!   · `redact_url()`：握手失败的报错会被写进 `~/.gwork/logs/gwork-desktop.log`，
//!     而设备链路把会话 JWT 放在 URL 查询串里（H5 无法给 WS 设 header），所以
//!     进日志前必须把凭据值抹掉；
//!   · `Backoff`：指数退避（纯状态机、无时钟，可直接断言序列）。
//!
//! 删除 channels 模块时把这三处一并删掉，桌面 crate 直接编译不过（
//! `unresolved import gourd_work_core::channels::…`）—— 它们与 IM 通道无关，
//! 是设备链路的基建，故原样搬到这里，只把名字从 `channels::` 换成中性的 `link_ws::`。

use std::time::Duration;

use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};

/// WebSocket 握手超时。Java 侧 `connectBlocking(30, TimeUnit.SECONDS)`。
pub const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// A WebSocket message, reduced to the three cases the link cares about.
///
/// `Ping`/`Pong` are intentionally absent: tungstenite answers protocol-level
/// pings on its own, and the device link implements its *application* level
/// heartbeat as a normal data frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsMsg {
    Text(String),
    Binary(Vec<u8>),
    Close,
}

/// The write half of a WebSocket connection.
#[async_trait]
pub trait WsSink: Send {
    async fn send(&mut self, msg: WsMsg) -> anyhow::Result<()>;
}

/// The read half of a WebSocket connection. `None` means "stream ended".
#[async_trait]
pub trait WsSource: Send {
    async fn next_msg(&mut self) -> Option<anyhow::Result<WsMsg>>;
}

/// A connected WebSocket, split so the link loop can `select!` over incoming
/// frames, a heartbeat timer and a cancellation token without borrow conflicts.
pub struct WsPair {
    pub sink: Box<dyn WsSink>,
    pub source: Box<dyn WsSource>,
}

/// Opens WebSocket connections.
#[async_trait]
pub trait WsTransport: Send + Sync {
    async fn connect(&self, url: &str) -> anyhow::Result<WsPair>;
}

/// Production WebSocket transport backed by `tokio-tungstenite`.
#[derive(Debug, Clone, Copy, Default)]
pub struct TungsteniteWs;

/// v1.1 device-link message cap (PROTOCOL.md §2.1): `/web/chat/input` may
/// carry inline base64 attachments (≤12MB encoded) and `res` bodies relay
/// attachment/meta dataUrl batches (≤24MB). tungstenite's 64MB default would
/// already pass those, but we pin an explicit 32MB budget so the contract is
/// enforced here rather than inherited from a library default.
pub const LINK_MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

/// WebSocket config for the device link. `max_frame_size` stays at the
/// library default: one message may span many frames, only the assembled
/// message is bounded.
pub fn link_ws_config() -> tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
    // tungstenite 0.24: builder-style fields, not methods.
    let mut cfg = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
    cfg.max_message_size = Some(LINK_MAX_MESSAGE_BYTES);
    cfg
}

#[async_trait]
impl WsTransport for TungsteniteWs {
    async fn connect(&self, url: &str) -> anyhow::Result<WsPair> {
        let connect =
            tokio_tungstenite::connect_async_with_config(url, Some(link_ws_config()), false);
        // Only the redacted form may reach an error string: the raw URL carries
        // the session token in its query and this text is written to disk.
        let shown = redact_url(url);
        let (stream, _response) = tokio::time::timeout(WS_CONNECT_TIMEOUT, connect)
            .await
            .map_err(|_| anyhow::anyhow!("WebSocket handshake timed out after 30s: {}", shown))?
            .map_err(|e| anyhow::anyhow!("WebSocket handshake failed for {}: {}", shown, e))?;

        let (sink, source) = stream.split();
        Ok(WsPair {
            sink: Box::new(TtSink(sink)),
            source: Box::new(TtSource(source)),
        })
    }
}

type TtStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct TtSink(futures_util::stream::SplitSink<TtStream, tokio_tungstenite::tungstenite::Message>);

#[async_trait]
impl WsSink for TtSink {
    async fn send(&mut self, msg: WsMsg) -> anyhow::Result<()> {
        use tokio_tungstenite::tungstenite::Message;
        let m = match msg {
            WsMsg::Text(t) => Message::Text(t.into()),
            WsMsg::Binary(b) => Message::Binary(b.into()),
            WsMsg::Close => Message::Close(None),
        };
        self.0.send(m).await?;
        Ok(())
    }
}

struct TtSource(futures_util::stream::SplitStream<TtStream>);

#[async_trait]
impl WsSource for TtSource {
    async fn next_msg(&mut self) -> Option<anyhow::Result<WsMsg>> {
        use tokio_tungstenite::tungstenite::Message;
        loop {
            match self.0.next().await {
                None => return Some(Ok(WsMsg::Close)),
                Some(Err(e)) => return Some(Err(anyhow::anyhow!(e.to_string()))),
                Some(Ok(Message::Text(t))) => return Some(Ok(WsMsg::Text(t.to_string()))),
                Some(Ok(Message::Binary(b))) => return Some(Ok(WsMsg::Binary(b.to_vec()))),
                Some(Ok(Message::Close(_))) => return Some(Ok(WsMsg::Close)),
                // Protocol-level ping/pong are handled inside tungstenite; the
                // `Frame` variant never surfaces while reading messages.
                Some(Ok(_)) => continue,
            }
        }
    }
}

/// 共享持有的一次连接工厂（设备链路把 transport 传进各重连任务）。
pub type SharedWs = std::sync::Arc<dyn WsTransport>;

/// Log-safe rendering of a URL: scheme/host/path kept verbatim, credential
/// bearing query **values** replaced with `[redacted]`.
///
/// WHY (measured, not guessed): the device-link socket carries its session JWT
/// in the query string (`?token=…`, PROTOCOL.md §0/§5 — H5 cannot set WS
/// headers). `TungsteniteWs::connect` used to interpolate the whole URL into
/// its error string, which the desktop shell writes to
/// `~/.gwork/logs/gwork-desktop.log`; a live access token then sat in a plain
/// file on disk, re-written on every reconnect. Reporting the handshake target
/// is genuinely useful for debugging, so the URL is redacted rather than
/// dropped.
pub fn redact_url(url: &str) -> String {
    let Some(qidx) = url.find('?') else {
        return url.to_string();
    };
    let (head, rest) = url.split_at(qidx);
    let mut out = String::with_capacity(url.len());
    out.push_str(head);
    out.push('?');
    for (i, pair) in rest[1..].split('&').enumerate() {
        if i > 0 {
            out.push('&');
        }
        match pair.split_once('=') {
            Some((k, _)) if is_sensitive_query_key(k) => {
                out.push_str(k);
                out.push_str("=[redacted]");
            }
            _ => out.push_str(pair),
        }
    }
    out
}

/// Query keys whose value must never reach a log file. Matched case-insensitively
/// on the whole key (plus the usual `…_token` / `…Token` suffixes) so ordinary
/// parameters such as `keyword` or `deviceId` stay readable.
fn is_sensitive_query_key(key: &str) -> bool {
    let k = key.trim().to_ascii_lowercase();
    matches!(
        k.as_str(),
        "token"
            | "access_token"
            | "refresh_token"
            | "id_token"
            | "secret"
            | "client_secret"
            | "password"
            | "api_key"
            | "apikey"
            | "key"
            | "sig"
            | "signature"
            | "auth"
            | "authorization"
            | "cookie"
    ) || k.ends_with("_token")
        || k.ends_with("_secret")
        || k.ends_with("_key")
        || k.ends_with("_password")
}

// ─── Backoff ──────────────────────────────────────────────────────────────────

/// Exponential reconnect delay: `base * 2^attempt`, capped at `max`.
///
/// Deliberately clock-free. Tests assert the *sequence* of delays, which is
/// deterministic, rather than measuring elapsed time, which on Windows is not
/// (tokio's sleep granularity there is ~15ms).
#[derive(Debug, Clone)]
pub struct Backoff {
    base: Duration,
    max: Duration,
    attempt: u32,
}

impl Backoff {
    pub fn new(base: Duration, max: Duration) -> Self {
        // A zero base would pin the loop at zero delay and spin a core; a max
        // below the base would make the cap meaningless. Clamp rather than panic:
        // this is constructed from constants, but a future caller may not be.
        let base = if base.is_zero() {
            Duration::from_millis(1)
        } else {
            base
        };
        let max = if max < base { base } else { max };
        Self {
            base,
            max,
            attempt: 0,
        }
    }

    /// Next delay, advancing the attempt counter.
    pub fn next_delay(&mut self) -> Duration {
        // Cap the shift so `1u32 << exp` cannot overflow; past 16 doublings the
        // result is above any sane `max` anyway.
        let exp = self.attempt.min(16);
        self.attempt = self.attempt.saturating_add(1);
        let grown = self.base.saturating_mul(1u32 << exp);
        if grown > self.max {
            self.max
        } else {
            grown
        }
    }

    /// Reset after a successful connection/iteration.
    pub fn reset(&mut self) {
        self.attempt = 0;
    }

    pub fn attempt(&self) -> u32 {
        self.attempt
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_then_clamps_at_max() {
        let mut b = Backoff::new(Duration::from_secs(5), Duration::from_secs(60));
        assert_eq!(b.next_delay(), Duration::from_secs(5));
        assert_eq!(b.next_delay(), Duration::from_secs(10));
        assert_eq!(b.next_delay(), Duration::from_secs(20));
        assert_eq!(b.next_delay(), Duration::from_secs(40));
        assert_eq!(b.next_delay(), Duration::from_secs(60), "must clamp at max");
        assert_eq!(b.next_delay(), Duration::from_secs(60));
        assert_eq!(b.attempt(), 6);
    }

    #[test]
    fn backoff_reset_returns_to_base() {
        let mut b = Backoff::new(Duration::from_secs(2), Duration::from_secs(60));
        b.next_delay();
        b.next_delay();
        b.reset();
        assert_eq!(b.attempt(), 0);
        assert_eq!(b.next_delay(), Duration::from_secs(2));
    }

    /// A zero base would spin; a max below the base would never cap. Both are
    /// clamped rather than producing a degenerate loop.
    #[test]
    fn backoff_clamps_degenerate_configuration() {
        let mut b = Backoff::new(Duration::ZERO, Duration::ZERO);
        assert_eq!(b.next_delay(), Duration::from_millis(1));
        let mut b2 = Backoff::new(Duration::from_secs(10), Duration::from_secs(1));
        assert_eq!(b2.next_delay(), Duration::from_secs(10));
    }

    /// Many attempts must not overflow the shift or the duration, and must cap
    /// at `max` once the exponential growth reaches it.
    #[test]
    fn backoff_survives_hundreds_of_attempts() {
        let max = Duration::from_secs(30);
        let mut b = Backoff::new(Duration::from_secs(1), max);
        let mut prev = Duration::ZERO;
        let mut reached_cap_at: Option<u32> = None;
        for i in 0..500u32 {
            let d = b.next_delay();
            assert!(
                d >= prev,
                "backoff must not shrink: attempt {} gave {:?} after {:?}",
                i,
                d,
                prev
            );
            assert!(d <= max, "backoff exceeded max at attempt {}: {:?}", i, d);
            prev = d;
            if d == max && reached_cap_at.is_none() {
                reached_cap_at = Some(i);
            }
        }
        assert!(
            b.attempt() >= 500,
            "attempt counter must not overflow/saturate early"
        );
        // base 1s doubling reaches the 30s cap at 2^5 = 32s, i.e. the 5th step.
        let cap_at = reached_cap_at.expect("backoff must reach the cap within 500 attempts");
        assert!(
            cap_at <= 6,
            "cap reached suspiciously late at attempt {}",
            cap_at
        );
        assert_eq!(prev, max, "final delay must sit at the cap");
    }

    #[test]
    fn redact_url_hides_credential_values_only() {
        let raw = "wss://h/api/gwork/device/link?token=eyJhbGciOi.eyJzdWIi.c2ln&deviceId=dev-1a2b&name=My%20PC";
        let out = redact_url(raw);
        assert!(!out.contains("eyJhbGciOi"), "token must be gone: {}", out);
        assert!(out.contains("token=[redacted]"), "{}", out);
        assert!(out.contains("deviceId=dev-1a2b"), "{}", out);
        assert!(out.contains("name=My%20PC"), "{}", out);
        assert!(out.starts_with("wss://h/api/gwork/device/link?"), "{}", out);
    }

    #[test]
    fn redact_url_keeps_urls_without_query_and_plain_keys() {
        assert_eq!(redact_url("wss://h/api/status"), "wss://h/api/status");
        let out = redact_url("wss://h/p?keyword=abc&limit=10&refresh_token=x");
        assert_eq!(
            out,
            "wss://h/p?keyword=abc&limit=10&refresh_token=[redacted]"
        );
    }

    #[test]
    fn link_ws_config_pins_the_32mb_message_budget() {
        let cfg = link_ws_config();
        assert_eq!(cfg.max_message_size, Some(LINK_MAX_MESSAGE_BYTES));
    }
}
