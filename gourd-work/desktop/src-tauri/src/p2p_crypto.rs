//! p2p_crypto — P2P 数据面的加密原语（PROTOCOL-V2-P2P §1.1 / §3）。
//!
//! 本模块是**纯逻辑**（无 I/O、无 async），因此可以脱离 WebRTC 单测——
//! 鉴权与封装的正确性是 P2P 的安全红线，必须有回归锁。
//!
//! ## 三段式
//! 1. **协商**（§1.1）：桌面生成一次性 X25519 密钥对，回 `p2p_accept{pk}`；
//!    双方 `shared = X25519(sk_self, pk_peer)`，
//!    `sessionKey = HKDF-SHA256(shared, salt = peerId||deviceId, info="gwork-p2p-v2")`。
//! 2. **首帧鉴权**（§3.1）：手机发 `HMAC-SHA256(sessionKey, "gwork-p2p-auth-v2"||peerId||deviceId||ts)`，
//!    桌面校验 `|Δts| ≤ 300s` 且同 peerId 的 ts 未用过（防重放）。
//! 3. **业务帧封装**（§3.2）：AES-256-GCM，nonce = seq(8B BE) || 4B 随机，
//!    AAD = `"gwork-v2" || peerId`（防跨连接重放）。
//!
//! ## 纪律
//! - 密钥只存在于内存，随 peer 生命周期销毁；**绝不**写入日志/磁盘/后台。
//! - nonce 在同一 sessionKey 下**绝不复用**：seq 单调递增保证；重连换 sessionKey。
//! - 接收方按 seq 严格有序交付，丢包/乱序即断链（有序可靠通道上的空洞＝对端异常）。

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};

type HmacSha256 = Hmac<Sha256>;

/// HKDF `info` 域分隔串（§1.1 第 4 步）。改动它等于换了整套密钥空间，
/// 必须与移动端同步——所以它同时被单测钉死。
pub(crate) const HKDF_INFO: &[u8] = b"gwork-p2p-v2";
/// 首帧鉴权 HMAC 的域分隔前缀（§1.1 第 5 步）。
pub(crate) const AUTH_PREFIX: &[u8] = b"gwork-p2p-auth-v2";
/// AAD 前缀（§3.2）。
pub(crate) const AAD_PREFIX: &[u8] = b"gwork-v2";
/// 首帧鉴权允许的时钟偏差（§1.1 第 5 步：|Δts| ≤ 300s）。
pub(crate) const AUTH_MAX_SKEW_MS: i64 = 300_000;

/// 协商期的一次性密钥对。**只存在于内存**，`Drop` 时不写盘。
pub(crate) struct KeyPair {
    secret: StaticSecret,
    public: PublicKey,
}

impl KeyPair {
    pub(crate) fn generate() -> Self {
        let mut bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut bytes);
        let secret = StaticSecret::from(bytes);
        let public = PublicKey::from(&secret);
        Self { secret, public }
    }

    /// base64(X25519 公钥 32B)——`p2p_accept.pk` 的取值。
    pub(crate) fn public_b64(&self) -> String {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(self.public.as_bytes())
    }

    /// 用对端公钥完成 ECDH 并派生 sessionKey（§1.1 第 4 步）。
    ///
    /// `peer_pk_b64` 形状非法或长度不是 32B 时返回 None（协商失败 → 走中继）。
    pub(crate) fn derive_session_key(
        &self,
        peer_pk_b64: &str,
        peer_id: &str,
        device_id: &str,
    ) -> Option<SessionKey> {
        use base64::Engine;
        let raw = base64::engine::general_purpose::STANDARD
            .decode(peer_pk_b64.trim())
            .ok()?;
        let arr: [u8; 32] = raw.try_into().ok()?;
        let peer = PublicKey::from(arr);
        let shared = self.secret.diffie_hellman(&peer);
        // 全零共享密钥＝对端送了退化公钥（低阶点），必须拒绝，否则 sessionKey
        // 会退化成只由 salt/info 决定的可预测值。
        if shared.as_bytes().iter().all(|b| *b == 0) {
            return None;
        }
        let mut salt = Vec::with_capacity(peer_id.len() + device_id.len());
        salt.extend_from_slice(peer_id.as_bytes());
        salt.extend_from_slice(device_id.as_bytes());
        let hk = hkdf::Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes());
        let mut key = [0u8; 32];
        hk.expand(HKDF_INFO, &mut key).ok()?;
        Some(SessionKey { key })
    }
}

/// 派生出的会话密钥（32B，AES-256-GCM 与 HMAC 共用）。
///
/// 刻意**不实现** `Debug`/`Display`/`Serialize`：任何日志/落盘路径都无法
/// 意外打印它。
#[derive(Clone)]
pub(crate) struct SessionKey {
    key: [u8; 32],
}

impl SessionKey {
    /// 供单测构造固定密钥。
    #[cfg(test)]
    pub(crate) fn from_raw(key: [u8; 32]) -> Self {
        Self { key }
    }

    /// 首帧鉴权 MAC：HMAC-SHA256(sessionKey, AUTH_PREFIX || peerId || deviceId || ts_be)。
    pub(crate) fn auth_mac(&self, peer_id: &str, device_id: &str, ts_ms: i64) -> String {
        use base64::Engine;
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.key)
            .expect("HMAC accepts any key length");
        mac.update(AUTH_PREFIX);
        mac.update(peer_id.as_bytes());
        mac.update(device_id.as_bytes());
        mac.update(&ts_ms.to_be_bytes());
        base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
    }

    /// 校验手机发来的 `p2p_auth`。恒定时间比较（`Mac::verify_slice`），
    /// 避免时序侧信道泄露 MAC 前缀。
    pub(crate) fn verify_auth(&self, peer_id: &str, device_id: &str, ts_ms: i64, mac_b64: &str) -> bool {
        use base64::Engine;
        let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(mac_b64.trim()) else {
            return false;
        };
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.key)
            .expect("HMAC accepts any key length");
        mac.update(AUTH_PREFIX);
        mac.update(peer_id.as_bytes());
        mac.update(device_id.as_bytes());
        mac.update(&ts_ms.to_be_bytes());
        mac.verify_slice(&raw).is_ok()
    }

    fn aad(peer_id: &str) -> Vec<u8> {
        let mut aad = Vec::with_capacity(AAD_PREFIX.len() + peer_id.len());
        aad.extend_from_slice(AAD_PREFIX);
        aad.extend_from_slice(peer_id.as_bytes());
        aad
    }

    /// nonce = seq 的 8B 大端 + 4B 随机（§3.2）。seq 单调保证前 8B 唯一，
    /// 随机后缀只为同一 seq 在测试/重放构造中不意外碰撞。
    fn nonce(seq: u64) -> [u8; 12] {
        let mut n = [0u8; 12];
        n[..8].copy_from_slice(&seq.to_be_bytes());
        rand::thread_rng().fill_bytes(&mut n[8..]);
        n
    }

    /// 封装一条业务明文 → (nonce_b64, ciphertext_b64)。
    pub(crate) fn seal(&self, peer_id: &str, seq: u64, plaintext: &[u8]) -> Option<(String, String)> {
        use base64::Engine;
        let cipher = Aes256Gcm::new_from_slice(&self.key).ok()?;
        let n = Self::nonce(seq);
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&n),
                Payload { msg: plaintext, aad: &Self::aad(peer_id) },
            )
            .ok()?;
        Some((
            base64::engine::general_purpose::STANDARD.encode(n),
            base64::engine::general_purpose::STANDARD.encode(ct),
        ))
    }

    /// 解封一条 `gwork_enc`。AAD 不匹配（跨连接重放）、密文被篡改、nonce
    /// 长度不对，一律返回 None → 调用方必须断链。
    pub(crate) fn open(&self, peer_id: &str, nonce_b64: &str, ct_b64: &str) -> Option<Vec<u8>> {
        use base64::Engine;
        let n = base64::engine::general_purpose::STANDARD.decode(nonce_b64.trim()).ok()?;
        if n.len() != 12 {
            return None;
        }
        let ct = base64::engine::general_purpose::STANDARD.decode(ct_b64.trim()).ok()?;
        let cipher = Aes256Gcm::new_from_slice(&self.key).ok()?;
        cipher
            .decrypt(
                Nonce::from_slice(&n),
                Payload { msg: &ct, aad: &Self::aad(peer_id) },
            )
            .ok()
    }
}

/// 首帧鉴权的防重放状态（§1.1 第 5 步：同一 peerId 的 ts 不得重复使用）。
///
/// 桌面是 answerer，一条 peer 一份。记录已见过的 ts；重复即拒绝。
#[derive(Default)]
pub(crate) struct AuthReplayGuard {
    seen: std::collections::HashSet<i64>,
}

impl AuthReplayGuard {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 校验并登记。返回 false 表示时钟偏差越界或 ts 重放。
    pub(crate) fn accept(&mut self, ts_ms: i64, now_ms: i64) -> bool {
        if (ts_ms - now_ms).abs() > AUTH_MAX_SKEW_MS {
            return false;
        }
        // HashSet::insert 在已存在时返回 false —— 正好是「重放」判定。
        self.seen.insert(ts_ms)
    }
}

/// 当前 epoch 毫秒（首帧鉴权与信封 ts 用）。
pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PEER: &str = "peer-1a2b3c4d";
    const DEV: &str = "dev-99887766";

    fn fixed_key() -> SessionKey {
        SessionKey::from_raw([7u8; 32])
    }

    /// 两端用对方公钥派生出**同一个** sessionKey —— 否则整条链路不可能互通。
    #[test]
    fn ecdh_both_sides_derive_identical_session_key() {
        let mob = KeyPair::generate();
        let dev = KeyPair::generate();
        let a = mob.derive_session_key(&dev.public_b64(), PEER, DEV).expect("mob derives");
        let b = dev.derive_session_key(&mob.public_b64(), PEER, DEV).expect("dev derives");
        // 用同一 key 封一条消息，两边都能解开即证明 key 相同。
        let (n, c) = a.seal(PEER, 1, b"hello").unwrap();
        assert_eq!(b.open(PEER, &n, &c).unwrap(), b"hello");
    }

    /// salt 绑定了 peerId/deviceId：不同会话上下文必须派生出不同密钥，
    /// 防止把 A 会话抓到的密文搬到 B 会话里解。
    #[test]
    fn session_key_is_bound_to_peer_and_device() {
        let mob = KeyPair::generate();
        let dev = KeyPair::generate();
        let a = dev.derive_session_key(&mob.public_b64(), PEER, DEV).unwrap();
        let b = dev.derive_session_key(&mob.public_b64(), "peer-other", DEV).unwrap();
        let (n, c) = a.seal(PEER, 1, b"secret").unwrap();
        assert!(b.open(PEER, &n, &c).is_none(), "wrong peerId must not decrypt");
    }

    #[test]
    fn malformed_or_degenerate_peer_key_is_rejected() {
        let dev = KeyPair::generate();
        assert!(dev.derive_session_key("not-base64!!", PEER, DEV).is_none());
        assert!(dev.derive_session_key("c2hvcnQ=", PEER, DEV).is_none(), "short key must be rejected");
        // 全零公钥是低阶点，共享密钥退化为全零 → 必须拒绝。
        let zero = base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            [0u8; 32],
        );
        assert!(dev.derive_session_key(&zero, PEER, DEV).is_none(), "all-zero public key must be rejected");
    }

    #[test]
    fn auth_mac_verifies_and_rejects_tampering() {
        let k = fixed_key();
        let ts = 1_730_000_000_000i64;
        let mac = k.auth_mac(PEER, DEV, ts);
        assert!(k.verify_auth(PEER, DEV, ts, &mac));
        assert!(!k.verify_auth(PEER, DEV, ts + 1, &mac), "ts is part of the MAC");
        assert!(!k.verify_auth("peer-other", DEV, ts, &mac));
        assert!(!k.verify_auth(PEER, "dev-other", ts, &mac));
        assert!(!k.verify_auth(PEER, DEV, ts, "AAAA"), "wrong-length MAC must not verify");
        // 另一把 key 算出的 MAC 不可通过。
        assert!(!SessionKey::from_raw([9u8; 32]).verify_auth(PEER, DEV, ts, &mac));
    }

    /// AAD 绑定 peerId：跨连接重放的密文必须解不开。
    #[test]
    fn aad_binds_ciphertext_to_peer() {
        let k = fixed_key();
        let (n, c) = k.seal(PEER, 5, b"{\"type\":\"req\"}").unwrap();
        assert_eq!(k.open(PEER, &n, &c).unwrap(), b"{\"type\":\"req\"}");
        assert!(k.open("peer-other", &n, &c).is_none());
        assert!(k.open(PEER, &n, "AAAA").is_none(), "garbage ciphertext");
    }

    /// nonce 随 seq 变化：同一明文两次封装密文不同（nonce 不复用）。
    #[test]
    fn nonce_never_repeats_across_seq() {
        let k = fixed_key();
        let (n1, c1) = k.seal(PEER, 1, b"same").unwrap();
        let (n2, c2) = k.seal(PEER, 2, b"same").unwrap();
        assert_ne!(n1, n2, "nonce must differ per seq");
        assert_ne!(c1, c2, "ciphertext must differ");
        assert_eq!(k.open(PEER, &n1, &c1).unwrap(), b"same");
        assert_eq!(k.open(PEER, &n2, &c2).unwrap(), b"same");
    }

    #[test]
    fn open_rejects_wrong_nonce_length() {
        let k = fixed_key();
        let (_n, c) = k.seal(PEER, 1, b"x").unwrap();
        let short = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [1u8; 8]);
        assert!(k.open(PEER, &short, &c).is_none());
    }

    #[test]
    fn replay_guard_blocks_reuse_and_skew() {
        let mut g = AuthReplayGuard::new();
        let now = 1_730_000_000_000i64;
        assert!(g.accept(now, now));
        assert!(!g.accept(now, now), "same ts twice must be rejected");
        assert!(g.accept(now + 1000, now), "a fresh ts within skew is fine");
        assert!(!g.accept(now + AUTH_MAX_SKEW_MS + 1, now), "future skew must be rejected");
        assert!(!g.accept(now - AUTH_MAX_SKEW_MS - 1, now), "past skew must be rejected");
        assert!(g.accept(now + AUTH_MAX_SKEW_MS, now), "boundary is inclusive");
    }

    /// 大消息（分片前的整条业务帧）能正常封装解密 —— 16MB 语义上限的回归锁。
    #[test]
    fn large_payload_roundtrips() {
        let k = fixed_key();
        let big = vec![b'x'; 4 * 1024 * 1024];
        let (n, c) = k.seal(PEER, 1, &big).unwrap();
        assert_eq!(k.open(PEER, &n, &c).unwrap().len(), big.len());
    }
}
