//! auth.rs — 桌面端账号登录态（注册 / 登录 / 登出 / 会话保活）。
//!
//! 后台是 `gourd-work-admin`（QuantumNous/new-api），**唯一官方站点**
//! `https://www.gourdwork.com`（2026-12 用户决策：后续只保留一个官网，
//! 国内站 `www.gourd-ai.cn` 已下线，双站竞速探测随之移除）。
//! 账号 `/api/...` 与模型 `/v1/...` 全程共用这同一个 host（仅后缀不同）。
//! host 由 core 的 `official::OFFICIAL_HOST` 单一事实源提供，壳不维护字面量。
//!
//! ## 为什么在 Rust 侧发请求，而不是 WebView fetch
//! 页面跑在 `tauri.localhost`，直连官方站点是跨源：登录/注册路由
//! 未挂 CORS（router/api-router.go 的顺序使后置 `Use(CORS())` 不回溯），
//! 且带 HttpOnly 刷新 cookie 需要 credentials 模式 —— 浏览器层必被拦。
//! Rust 用 reqwest 直连则没有 CORS；但 `SessionCookieOriginGuard`
//! （middleware/auth_origin.go:18-35）在 `SESSION_COOKIE_SECURE=true` 时要求
//! refresh/logout 必须带**可验证的 Origin**（无 Origin/Referer 直接 403），
//! 因此这些请求显式带 `Origin: <当前锁定站点>` —— 与 request.Host
//! 同源，guard 的 `isAllowedSessionOrigin` 第一条比较即通过。
//!
//! ## 为什么手写 cookie jar
//! workspace 的 reqwest 0.12 features 只有 json/stream/rustls-tls，**没有 cookies**。
//! 我们不引新依赖，只提取 `Set-Cookie: new_api_refresh=<sid.secret>` 的 name=value
//! 段存进内存 + keyring，刷新/登出时手动拼 `Cookie` 头。cookie 的
//! Path=/api/user/auth、HttpOnly、SameSite 都是浏览器语义，原生 HTTP 客户端
//! 只需把值原样回传。
//!
//! ## 长期登录态（本次修复的核心）
//! 后端把会话 TTL 改成了「滑动 idle 窗口 + 365 天绝对上限」：每次 refresh 成功
//! 都会把 `expires_at` 推到 `now + 30 天`（不超过 created_at + 365 天）。
//! 所以桌面端只要**持续刷新就不掉线**：
//!   - access token 仅 15 分钟，登录后起一个常驻任务按 `access_expires_at`
//!     提前 60 秒自动 refresh；
//!   - 进程重启（用户关窗再打开）也算「使用」：从 keyring 恢复 refresh cookie
//!     后立即 refresh 一次，拿到新 access token，无需重新输密码；
//!   - 只有显式点「退出登录」才调用 logout 撤销会话并清 keyring。
//! 凭据只存 OS keyring（独立 service 名），绝不进 settings.json / localStorage。
//!
//! ## 官方模型源（2026-11 闭环）
//! 登录成功后由本模块**一次性**取用户自己的模型 key（普通 `tokens` 表记录，
//! 不是什么独立「官方 key」：有就取已有的，新注册用户由 admin 自动建一个），
//! 再拉一次官方 `/v1/models`，一起写进 `gourd_work_core::official` 的进程内内存。
//! 之后每次模型调用直接从内存取 key，**不再回后台**（用户明确要求别每次调用都取，
//! 性能不行）。key 不落盘、不进 WebView、不出现在任何前端响应里。
//! 退出登录 / 会话被服务端撤销时清空内存态。
//!
//! ## 参数契约（与 gourd-work-admin 对齐，2026 注册缺参修复）
//! admin 的 `POST /api/user/register` 直接解码 `model.User`：开启邮箱验证
//! （`GET /api/status` 的 `email_verification`）时**必须**带
//! `verification_code`，否则返回「Email verification is enabled...」；验证码
//! 由 `GET /api/verification?email=...` 下发。旧实现只发 username/password/
//! email，注册必失败 —— 现已补齐，并在 UI 提供「发送验证码」入口。
//! `POST /api/user/login` 在后台开启密码加密传输时只接受
//! `password_encrypted` + `encryption_key_id`（v2 信封：RSA-OAEP/SHA-256
//! label="password-v2" 包裹随机 AES-256 密钥，AES-GCM 加密密码，AAD 为
//! "password-v2:<kid>"），明文 password 会被判 Invalid parameters。
//! **是否需要加密只问 `GET /api/user/login/encryption-key` 自己的 `enabled`
//! 字段**（它就是 admin 的权威开关），不要用 `/api/status` 的
//! password_login_encryption_enabled 做前置判断：两条链路一旦有一条探测失败，
//! 就会静默退回明文并让后台报出误导性的「密码错误」。

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use rsa::pkcs8::DecodePublicKey;
use rsa::{Oaep, RsaPublicKey};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::async_runtime;

/// 唯一官方站点 host（无 `/api`、`/v1` 后缀）。直接引用 core 的单一事实源，
/// 壳不再维护 host 字面量；生产请求一律经 `AuthState::host()` 取它。
pub const AUTH_BASE_URL: &str = gourd_work_core::official::OFFICIAL_HOST;
const REFRESH_COOKIE_NAME: &str = "new_api_refresh";
const KEYRING_SERVICE: &str = "gwork-desktop-account";
const KEYRING_KEY: &str = "session";
/// access token 到期前多久发起刷新（15 分钟 TTL，留足网络抖动余量）。
const REFRESH_LEAD_SECS: i64 = 60;
/// refresh 失败后的重试间隔。
const RETRY_INTERVAL: Duration = Duration::from_secs(30);
/// 单次 HTTP 超时。
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
/// 滑块挑战 GET 的最大尝试次数（含首次）。见 `captcha_challenge` 的说明：
/// 线上 nginx 间歇性 reset 连接，零重试会让约三成登录直接失败。
/// 3 次的上限把「站点真的不可达」的最坏耗时压在 20s + 2×退避，仍在用户可接受范围。
const CAPTCHA_CHALLENGE_ATTEMPTS: usize = 3;
/// 滑块挑战重试退避：给对端一点恢复时间，同时避免连击撞上同一批连接问题。
const CAPTCHA_CHALLENGE_RETRY_BACKOFF: Duration = Duration::from_millis(400);

/// 对外暴露的登录态（不含任何凭据）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AuthStatus {
    pub signed_in: bool,
    pub username: String,
    pub display_name: String,
    pub user_id: i64,
    /// access token 的到期时间（Unix 秒），前端仅用于展示。
    pub access_expires_at: i64,
    /// 会话绝对上限到期时间（Unix 秒，来自 session.created_at + 365 天）。
    pub session_expires_at: i64,
    /// 非成功态的提示（如「后台暂不可用」），成功为空。
    pub message: String,
}

/// 内存中保存的一份会话凭据。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredSession {
    /// `sid.secret`，与 `sid` 分开存，refresh 要带 `X-Auth-Session`。
    refresh_token: String,
    sid: String,
    access_token: String,
    access_expires_at: i64,
    session_expires_at: i64,
    username: String,
    display_name: String,
    user_id: i64,
}

/// 全局会话状态。用 `std::sync::Mutex` 而非 tokio Mutex：所有临界区都极短
/// （只做 clone/赋值），网络请求在锁外进行，不会阻塞 runtime。
pub struct AuthState {
    session: Mutex<Option<StoredSession>>,
    client: reqwest::Client,
    /// 保活任务是否已启动（进程生命周期内只起一次）。
    keeper_started: Mutex<bool>,
    /// keeper 自愈用的 AppHandle（install 时写入）。refresh 成功后据此
    /// 幂等拉起 device_link —— 链路因任何原因停掉（登出竞态/会话轮换/
    /// 任务异常退出）都能在下一次成功保活时自动恢复，无需重新登录。
    keeper_app: Mutex<Option<tauri::AppHandle>>,
    /// 会话写操作互斥锁：login / refresh / logout 必须串行。
    ///
    /// 服务端 refresh 是「轮换密钥」：同一时刻两个请求若都带旧 secret，靠
    /// 30 秒 grace window 才不冲突；一旦错开超过窗口，后者会被判为 replay
    /// 并**撤销整个会话**（掉线）。保活任务、启动恢复、authorized_get、
    /// 手动刷新四路都可能同时调 refresh，因此这里串行化，并且持锁后重新
    /// snapshot —— 后一个请求会读到前一个刚轮换写入的新 secret，从而
    /// 走正常的 current→next 轮换而非 previous 分支。
    session_lock: tokio::sync::Mutex<()>,
    /// 官方站点 host。生产固定为 [`AUTH_BASE_URL`]（core 的编译期常量），
    /// **不可变**：登录 / key / 模型调用全程同一 host（只有 /api 与 /v1
    /// 后缀不同）。保留为字段而非直接读常量，是为了让单测能用
    /// `with_base_url` 注入本地 mock 服务地址。
    base_url: String,
    /// 【幂等健康检查闸门】首个网络入口前对站点做一次 `/api/status` 探测。
    /// 并发调用一起等同一个结果；探测失败**不缓存**，下一次入口会重试，
    /// 这样桌面开机早于网络就绪也不会把「离线」钉死整个进程生命周期。
    host_ready: tokio::sync::OnceCell<()>,
    /// 会话被服务端判定不可恢复（terminal）后、本地清理由后台任务异步执行
    /// 期间的标记位。keeper / 启动恢复的清理是 spawn 出去的，`status()` 在
    /// 清理落地前仍会读到旧快照而报「已登录」；UI 的登录态校验（auth_refresh）
    /// 拿到 terminal 错误后先置位本标记，让同一轮校验立刻看到 signed_in=false，
    /// 侧栏与官方模型面板得以同帧翻成未登录，而不是等下一次 60s 轮询。
    session_dead: std::sync::atomic::AtomicBool,
}
/// 站点健康探测：`GET {host}/api/status` 必须是 2xx + `success:true` +
/// 显式 bool 配置。复用 [`parse_status_config`] 的严格判据，静态站的
/// 200 HTML / 网关错误页 / 半残 JSON 都过不了（fail-closed）。
/// `/api/status` 不需要 Origin，故这里不带任何会话凭据，纯粹比连通性与正确性。
async fn probe_host(client: reqwest::Client, host: &str) -> bool {
    let url = format!("{host}/api/status");
    let Some(resp) = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .ok()
    else {
        return false;
    };
    let status = resp.status().as_u16();
    let Some(body) = resp.text().await.ok() else {
        return false;
    };
    parse_status_config(status, &body).is_some()
}

impl AuthState {
    pub fn new() -> Self {
        Self::with_base_url(AUTH_BASE_URL)
    }

    /// 测试可注入本地地址（本地服务同样需回答 `/api/status`）；生产固定官方站。
    pub fn with_base_url(base_url: impl Into<String>) -> Self {
        let client = reqwest::Client::builder()
            .timeout(HTTP_TIMEOUT)
            // 只走直连：系统代理会破坏 Origin/Host 一致性，也会让本地联调失真。
            .no_proxy()
            // 【安全】/v1/models 带 Bearer sk-<官方 key>，登录/refresh/logout
            // 带会话凭据，绝不跟随 3xx：reqwest 0.12 默认跟 10 跳，跨 host 才
            // 剥内置 Authorization，且 https→http 同端口降级不剥。账号链路全
            // 是固定 JSON API，没有需要跟随的重定向，3xx 一律当失败。
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            session: Mutex::new(None),
            client,
            keeper_started: Mutex::new(false),
            keeper_app: Mutex::new(None),
            session_lock: tokio::sync::Mutex::new(()),
            base_url: base_url.into().trim_end_matches('/').to_string(),
            host_ready: tokio::sync::OnceCell::new(),
            session_dead: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// 所有网络入口的必经闸门：对唯一官方站点做一次 `/api/status` 健康检查，
    /// 并发调用共享同一结果；返回站点 host（与 [`Self::host`] 一致）。
    ///
    /// 【健康检查失败不缓存】桌面开机往往比网络就绪更快，`get_or_try_init`
    /// 返回 Err 时 OnceCell 不会记住结果，下一次网络入口会重新探测；本次
    /// 请求仍按固定 host 发出（失败就由调用方如实报网络错误），不会把
    /// 「离线」钉死整个进程生命周期。
    pub async fn ensure_host(&self) -> String {
        if self
            .host_ready
            .get_or_try_init(|| async {
                probe_host(self.client.clone(), &self.base_url)
                    .await
                    .then_some(())
                    .ok_or("official host unreachable; will retry on next call")
            })
            .await
            .is_err()
        {
            tracing::warn!("official host /api/status probe failed; request proceeds anyway");
        }
        self.host()
    }

    /// 官方站点 host（无 `/v1`）。所有 `/api/...` 与 `/v1/...` 请求都以它为
    /// 前缀 —— 用户口径「模型调用 API 与其它 API 同源、仅后缀不同」。
    pub fn host(&self) -> String {
        self.base_url.clone()
    }

    pub fn snapshot(&self) -> Option<StoredSession> {
        self.session.lock().ok().and_then(|g| g.clone())
    }

    /// 是否持有会话凭据（不校验时效）。device_link 只需要「登录与否」这个
    /// 布尔口径，不该看见 StoredSession 里的 token —— 用本方法而非 snapshot，
    /// 避免把私有凭据类型暴露到模块外（private_interfaces）。
    pub fn is_signed_in(&self) -> bool {
        self.session
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|s| !s.access_token.is_empty()))
            .unwrap_or(false)
    }

    fn store(&self, s: Option<StoredSession>) {
        let has_session = s.is_some();
        if let Ok(mut g) = self.session.lock() {
            *g = s;
        }
        // 新会话落地（登录/refresh 成功）即解除 dead 标记：标记只对「被判定
        // 不可恢复的那一份会话」负责，不能把后续成功登录压成未登录。
        if has_session {
            self.session_dead
                .store(false, std::sync::atomic::Ordering::Release);
        }
    }
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ───────────────── 注册能力探测（GET /api/status）─────────────────
//
// 注册相关的后台开关是部署级配置，桌面端不能写死假设：渲染注册表单前用
// GET /api/status 探测一次（进程内缓存 60s）。探测失败时**不能**按「邮箱
// 可选」降级：线上后台已开启 `email_verification=true`，此时 email +
// verification_code 是硬契约，降级会让用户漏填验证码、白白撞一次后台拒绝。
// 因此探测失败必须返回 None（Tauri command 报错），UI 保持「邮箱+验证码必填」
// 的保守形态；也只有响应里显式带 `success:true` 和 bool 的
// `email_verification` 才可信（见 parse_status_config）。
//
// 注意：**登录加密不走这里**。是否需要密码加密传输，只问
// GET /api/user/login/encryption-key 自己的 enabled（见 login_encryption），
// 绝不能用 /api/status 的开关做前置判断——那条链路一旦探测失败就会静默退回
// 明文，正是本轮修掉的缺陷。因此 AuthConfig 刻意【不】承载登录加密开关。

/// `GET /api/status` 中与【注册】流程相关的开关子集。
/// 登录加密判定见 `login_encryption()`，不在此结构体内（勿在此新增）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AuthConfig {
    /// 注册时是否强制邮箱 + 验证码（admin: common.EmailVerificationEnabled）。
    pub email_verification: bool,
    /// 是否允许密码注册（admin: common.PasswordRegisterEnabled）。
    pub password_register_enabled: bool,
    /// 人机校验方式（admin: common.CaptchaProvider）：`close` / `turnstile` / `slider`。
    /// 旧后台无该字段 → `close`（不弹滑块）。桌面端只接自建滑块；turnstile 需
    /// 浏览器环境，桌面端无法嵌入，按 `close` 处理并在登录时由后台拒绝提示。
    pub captcha_provider: String,
}

/// 纯解析 `GET /api/status`：只有「HTTP 2xx + 显式 `success:true` + data 里
/// 显式带 bool 的 `email_verification`」才算探测成功。
///
/// 【codereview 修复 A】旧实现用 `StatusWire` + `#[serde(default)]` 反序列化，
/// 且只检查 `resp.status().is_success()`：200 的网关错误页 JSON、
/// `success:false` 的业务错误、或 data 里缺字段的响应，都会被静默解析成
/// `email_verification:false`。前端本轮刚改成「只有显式 false 才放开邮箱
/// 必填」，这类响应恰好会**反向降级**成可选，把 fail-closed 又打开。
/// 探测失败必须返回 None（Tauri command 报错），UI 保持「邮箱+验证码必填」。
fn parse_status_config(status: u16, body: &str) -> Option<AuthConfig> {
    if !(200..300).contains(&status) {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    if v.get("success").and_then(|x| x.as_bool()) != Some(true) {
        return None;
    }
    let data = v.get("data")?;
    // 必须显式是 bool：缺字段/被改写成字符串都不能当成「后台关闭了验证」。
    let email_verification = data.get("email_verification")?.as_bool()?;
    let password_register_enabled = data
        .get("password_register_enabled")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    // 旧后台无 captcha_provider 字段：按 close 处理，不因此判探测失败
    let captcha_provider = data
        .get("captcha_provider")
        .and_then(|x| x.as_str())
        .map(normalize_captcha_provider)
        .unwrap_or_else(|| "close".to_string());
    Some(AuthConfig {
        email_verification,
        password_register_enabled,
        captcha_provider,
    })
}

/// 归一化后台 `captcha_provider`：只有 `slider` 原样保留；`turnstile` 桌面端
/// 无法嵌入（需浏览器 JS SDK）→ 按 `close` 处理；其余（含缺省/未知）一律 `close`。
pub fn normalize_captcha_provider(raw: &str) -> String {
    match raw {
        "slider" => "slider".to_string(),
        _ => "close".to_string(),
    }
}

/// `GET /api/user/login/encryption-key` 的响应子集。
/// admin controller/user.go::GetPasswordEncryptionKey 在加密未开启时只回
/// `{enabled:false}`（不带公钥），开启时回 `{enabled:true,kid,public_key}`。
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
struct EncryptionKeyWire {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    kid: String,
    #[serde(default)]
    public_key: String,
}

/// `GET /api/user/login/encryption-key` 的判定结果。
///
/// 三态是刻意区分的，不能压成 bool：
/// - `Disabled`：后台**明确回答**加密关闭（`{success:true,enabled:false}`），
///   此时明文登录是后台认可的用法；
/// - `LegacyBackend`：后台**根本没这个端点**（404，旧版 admin）或响应无法
///   解析。这种情况下也必须回退明文 —— 否则对接旧版后台的客户端会从
///   「本来能登录」变成「硬失败」；
/// - `Required`：后台要求加密且给出了可用公钥。
///
/// 唯一**不**回退明文的是 `Unavailable`（传输失败/非 404 的服务端错误）：
/// 这时后台可能已开启加密，静默发明文会让后台回一句误导性的
/// "Invalid parameters"，用户看到的却是「密码错误」，且日志里没有任何
/// 指向真因的线索。宁可把真实故障报出来。
#[derive(Debug, Clone, PartialEq)]
enum LoginEncryption {
    /// 后台明确要求加密，公钥可用。
    Required(EncryptionKeyWire),
    /// 后台明确回答未开启加密。
    Disabled,
    /// 后台没有该端点（旧版 admin，404）或响应不是合法 JSON：按明文登录。
    LegacyBackend,
    /// 无法判定（网络失败 / 5xx / 声称开启却无公钥）：必须报错，不得发明文。
    Unavailable(String),
}

impl LoginEncryption {
    /// 是否需要走 v2 信封加密。
    fn is_required(&self) -> bool {
        matches!(self, LoginEncryption::Required(_))
    }
}

/// 纯判定函数：由 HTTP 状态码 + 响应体决定登录加密策略。
///
/// 抽成纯函数是为了让它**可以被单测直接击杀**。此前这段逻辑内联在
/// `login()` 里，护栏只能靠 `src.includes("password_encrypted")` 这类文本
/// 匹配，把 `.await?` 改成 `.await.unwrap_or_default()`（探测失败即静默
/// 发明文）都不会让任何测试变红 —— 变异测试实测该缺陷 SURVIVE。
///
/// 注意 admin 的错误响应约定：`ApiErrorT` → `ApiErrorStatus(c, http.StatusOK, ...)`，
/// 即**业务错误也是 HTTP 200** + `{success:false,message}`。因此只看状态码
/// 会漏掉「后台声称开启加密却没配好公钥」这类 200 错误，必须同时看
/// `success` 字段。
fn decide_login_encryption(status: u16, body: &str) -> LoginEncryption {
    // 旧版后台没有这个端点：路由不存在，按明文登录（该版本也不校验加密）。
    if status == 404 {
        return LoginEncryption::LegacyBackend;
    }
    let v: serde_json::Value = match serde_json::from_str(body) {
        Ok(v) => v,
        // 非 JSON（例如网关返回的 HTML 错误页）：无法判定，不猜。
        Err(e) => {
            return LoginEncryption::Unavailable(format!(
                "获取登录加密公钥失败：响应不是合法 JSON（HTTP {}，{}）",
                status, e
            ))
        }
    };
    let success = v.get("success").and_then(|x| x.as_bool()).unwrap_or(false);
    let message = || {
        v.get("message")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    // HTTP 200 + success:false 是 admin 的业务错误形态，同样不能当成功。
    if status < 200 || status >= 300 || !success {
        let msg = message();
        return LoginEncryption::Unavailable(if msg.is_empty() {
            format!("获取登录加密公钥失败（HTTP {}）", status)
        } else {
            msg
        });
    }
    let wire: EncryptionKeyWire =
        serde_json::from_value(v.get("data").cloned().unwrap_or_default()).unwrap_or_default();
    if !wire.enabled {
        return LoginEncryption::Disabled;
    }
    if wire.kid.is_empty() || wire.public_key.is_empty() {
        // 声称开启加密却给不出可用公钥：后台侧配置不一致（私钥未落库等）。
        let msg = message();
        return LoginEncryption::Unavailable(if msg.is_empty() {
            "后台已开启密码加密传输但未提供公钥，请联系管理员".to_string()
        } else {
            msg
        });
    }
    LoginEncryption::Required(wire)
}

/// 进程内能力缓存：60s TTL。Mutex 里放 (取到的时刻, 配置)。
static CONFIG_CACHE: Mutex<Option<(i64, AuthConfig)>> = Mutex::new(None);

fn config_cache_get() -> Option<AuthConfig> {
    let g = CONFIG_CACHE.lock().ok()?;
    let (at, cfg) = g.as_ref()?;
    if now_secs() - at > 60 {
        return None;
    }
    Some(cfg.clone())
}

fn config_cache_put(cfg: &AuthConfig) {
    if let Ok(mut g) = CONFIG_CACHE.lock() {
        *g = Some((now_secs(), cfg.clone()));
    }
}

/// 登录加密公钥缓存：5 分钟 TTL，与 web 端 password-encryption.ts 的
/// KEY_CACHE_TTL_MS 一致。公钥在后台侧只在重新生成密钥时变化，缓存是安全的。
static KEY_CACHE: Mutex<Option<(i64, EncryptionKeyWire)>> = Mutex::new(None);

const KEY_CACHE_TTL_SECS: i64 = 300;

fn key_cache_get() -> Option<EncryptionKeyWire> {
    let g = KEY_CACHE.lock().ok()?;
    let (at, key) = g.as_ref()?;
    if now_secs() - at > KEY_CACHE_TTL_SECS {
        return None;
    }
    Some(key.clone())
}

fn key_cache_put(key: &EncryptionKeyWire) {
    if let Ok(mut g) = KEY_CACHE.lock() {
        *g = Some((now_secs(), key.clone()));
    }
}

/// 加密密码为 admin v2 信封：
/// `v2.<base64(RSA-OAEP(aes_key, label="password-v2"))>.<base64(nonce)>.<base64(ct||tag)>`
/// AAD = "password-v2:<kid>"。与 admin common/password_crypto.go::DecryptPassword
/// 及 web 端 password-encryption.ts 逐字段对齐。
fn encrypt_password_v2(password: &str, public_key_pem: &str, kid: &str) -> Result<String, String> {
    let block = pem::parse(public_key_pem).map_err(|e| format!("后台公钥无法解析: {}", e))?;
    let public_key = RsaPublicKey::from_public_key_der(block.contents())
        .map_err(|e| format!("后台公钥格式错误: {}", e))?;
    let mut aes_key = [0u8; 32];
    let mut nonce_bytes = [0u8; 12];
    use rand::RngCore;
    rand::thread_rng().fill_bytes(&mut aes_key);
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let padding = Oaep::new_with_label::<sha2::Sha256, _>("password-v2");
    let wrapped = public_key
        .encrypt(&mut rand::thread_rng(), padding, &aes_key)
        .map_err(|e| format!("密码加密失败: {}", e))?;
    let cipher =
        Aes256Gcm::new_from_slice(&aes_key).map_err(|e| format!("密码加密初始化失败: {}", e))?;
    let aad = format!("password-v2:{}", kid);
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: password.as_bytes(),
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "密码加密失败".to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD;
    Ok(format!(
        "v2.{}.{}.{}",
        b64.encode(&wrapped),
        b64.encode(&nonce_bytes),
        b64.encode(&ct)
    ))
}

impl AuthState {
    /// 探测后台账号能力（带 60s 缓存）。失败返回 None，Tauri command 会报错，
    /// 前端因此保持「邮箱+验证码必填」的保守形态（绝不降级成可选）。
    pub async fn auth_config(&self) -> Option<AuthConfig> {
        self.ensure_host().await;
        if let Some(cfg) = config_cache_get() {
            return Some(cfg);
        }
        let url = format!("{}/api/status", self.host());
        let resp = self
            .client
            .get(&url)
            .header("Accept", "application/json")
            .send()
            .await
            .ok()?;
        let status = resp.status().as_u16();
        let body = resp.text().await.ok()?;
        // 只有真正的 success:true + 显式 bool 字段才缓存；异常 JSON 一律不缓存，
        // 避免把「探测失败」固化 60 秒，也避免反向降级邮箱验证。
        let cfg = parse_status_config(status, &body)?;
        config_cache_put(&cfg);
        Some(cfg)
    }

    /// 取登录加密策略（admin: GET /api/user/login/encryption-key）。
    ///
    /// 该端点自身就返回 `enabled`，是「登录是否需要加密传输」的**唯一真相源**：
    /// 加密关闭时 admin 回 `{enabled:false}`（不带公钥），开启时回
    /// `{enabled:true,kid,public_key}`。
    ///
    /// 【codereview 修复 1】此前 login() 先靠 `GET /api/status` 的
    /// password_login_encryption_enabled 判断，再去取公钥。/api/status 是另一条
    /// 链路，它一旦探测失败就返回 None，login 会 `.unwrap_or(false)` 静默发明文
    /// 密码，后台则对该请求判 "Invalid parameters" —— 用户看到误导性文案，日志
    /// 里也没有指向真因的线索。现在探测链路只剩一条，少一次往返，也不存在两个
    /// 开关互相矛盾的可能。
    ///
    /// 【codereview 修复 2】判定逻辑抽成纯函数 `decide_login_encryption`，并区分
    /// 「后台确认关闭」「后台没有该端点（旧版 admin，404）」与「无法判定」三态。
    /// 上一版把取公钥失败一律当致命错误，会让对接**旧版后台**（404，且该版本
    /// 根本不校验加密）的客户端从「能登录」退化成「硬失败」。
    pub async fn login_encryption(&self) -> LoginEncryption {
        self.ensure_host().await;
        if let Some(key) = key_cache_get() {
            return if key.enabled && !key.kid.is_empty() && !key.public_key.is_empty() {
                LoginEncryption::Required(key)
            } else {
                LoginEncryption::Disabled
            };
        }
        let url = format!("{}/api/user/login/encryption-key", self.host());
        let resp = match self
            .client
            .get(&url)
            .header("Origin", request_origin(&self.host()))
            .header("Accept", "application/json")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                return LoginEncryption::Unavailable(format!("无法连接后台: {}", e));
            }
        };
        let status = resp.status().as_u16();
        let body = match resp.text().await {
            Ok(b) => b,
            Err(e) => {
                return LoginEncryption::Unavailable(format!("读取响应失败: {}", e));
            }
        };
        let decision = decide_login_encryption(status, &body);
        if let LoginEncryption::Required(ref wire) = decision {
            // 公钥只在后台重新生成密钥时变化，缓存与 web 端同为 5 分钟。
            key_cache_put(wire);
        } else if matches!(decision, LoginEncryption::Disabled) {
            key_cache_put(&EncryptionKeyWire::default());
        }
        decision
    }

    /// 发送注册邮箱验证码（admin: GET /api/verification?email=...）。
    /// 返回后台的 message（成功提示或精确错误）。`captcha_ticket` 为滑块校验票据。
    pub async fn send_verification_code(
        &self,
        email: &str,
        captcha_ticket: &str,
    ) -> Result<String, String> {
        self.ensure_host().await;
        let email = email.trim();
        if email.is_empty() {
            return Err("请先填写邮箱地址".to_string());
        }
        let mut url = format!("{}/api/verification?email={}", self.host(), urlenc(email));
        if !captcha_ticket.is_empty() {
            url.push_str(&format!("&captcha_ticket={}", urlenc(captcha_ticket)));
        }
        let resp = self
            .client
            .get(&url)
            .header("Origin", request_origin(&self.host()))
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| format!("无法连接后台: {}", e))?;
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("读取响应失败: {}", e))?;
        let v: serde_json::Value = serde_json::from_str(&body)
            .map_err(|_| format!("后台返回无法解析（{}）", status.as_u16()))?;
        let msg = v
            .get("message")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        // 与 parse_api_response 一致：admin 成功响应显式带 success:true；
        // 旧实现用 == Some(false) 判失败，缺 success 字段的 200 JSON 会
        // 被当成「验证码已发送」，用户就永远等不到邮件。
        if !status.is_success() || v.get("success").and_then(|x| x.as_bool()) != Some(true) {
            return Err(if msg.is_empty() {
                format!("验证码发送失败（HTTP {}）", status.as_u16())
            } else {
                msg
            });
        }
        Ok(if msg.is_empty() {
            "验证码已发送，请查收邮箱".to_string()
        } else {
            msg
        })
    }
}

/// 拼图滑块挑战（admin: GET /api/captcha/slider 的 data）。答案坐标不下发。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaptchaChallenge {
    pub id: String,
    pub master_image: String,
    pub tile_image: String,
    pub tile_x: i64,
    pub tile_y: i64,
    pub tile_width: i64,
    pub tile_height: i64,
    pub width: i64,
    pub height: i64,
}

/// 后台 `captcha_provider` 归一化后 `== "slider"` 即需要先过滑块再提交。
pub fn slider_captcha_required(cfg: &AuthConfig) -> bool {
    cfg.captcha_provider == "slider"
}

impl AuthState {
    /// 取一次拼图滑块挑战（admin: GET /api/captcha/slider）。
    ///
    /// 【为什么必须重试】这是**幂等 GET**，重试无副作用（最坏多占一个限流名额），
    /// 而线上 nginx 存在**间歇性 TLS 连接重置**：实测同一地址连续 13 次请求里
    /// 有 4 次 `Connection was reset`（连 /api/status 这种 1.4KB 的小响应也会中），
    /// 与 Accept-Encoding / 请求头无关。旧实现零重试，于是用户点「登录」约有
    /// 30% 概率直接看到 `error sending request for url (.../api/captcha/slider)`
    /// 而无法继续 —— 这正是「PC 客户端登录有问题」的直接症状。
    ///
    /// 只重试**传输层**失败（`.send()` 报错）：一旦拿到 HTTP 响应，
    /// 业务判定（限流 / CAPTCHA_DISABLED）必须如实上报，不能被重试掩盖。
    pub async fn captcha_challenge(&self) -> Result<CaptchaChallenge, String> {
        self.ensure_host().await;
        let url = format!("{}/api/captcha/slider", self.host());
        let mut last_err = String::new();
        for attempt in 0..CAPTCHA_CHALLENGE_ATTEMPTS {
            if attempt > 0 {
                tokio::time::sleep(CAPTCHA_CHALLENGE_RETRY_BACKOFF).await;
            }
            let sent = self
                .client
                .get(&url)
                .header("Origin", request_origin(&self.host()))
                .header("Accept", "application/json")
                .send()
                .await;
            let resp = match sent {
                Ok(resp) => resp,
                Err(e) => {
                    // 传输层失败（连接重置 / 超时）：可安全重试
                    tracing::warn!(
                        "slider captcha challenge transport failure (attempt {}/{}): {}",
                        attempt + 1,
                        CAPTCHA_CHALLENGE_ATTEMPTS,
                        e
                    );
                    last_err = format!("无法连接后台: {}", e);
                    continue;
                }
            };
            let status = resp.status();
            let body = resp
                .text()
                .await
                .map_err(|e| format!("读取响应失败: {}", e))?;
            let v: serde_json::Value = serde_json::from_str(&body)
                .map_err(|_| format!("后台返回无法解析（{}）", status.as_u16()))?;
            if !status.is_success() || v.get("success").and_then(|x| x.as_bool()) != Some(true) {
                // 业务失败：限流 / 未启用等，如实上报，不重试
                let msg = v
                    .get("message")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();
                return Err(if msg.is_empty() {
                    format!("获取人机校验失败（HTTP {}）", status.as_u16())
                } else {
                    msg
                });
            }
            let data = v
                .get("data")
                .ok_or_else(|| "后台未返回人机校验数据".to_string())?;
            return serde_json::from_value::<CaptchaChallenge>(data.clone())
                .map_err(|_| "后台人机校验数据格式不正确".to_string());
        }
        Err(last_err)
    }

    /// 校验滑动坐标与拖动轨迹换取一次性 captcha_ticket（admin: POST /api/captcha/slider/verify）。
    /// 坐标必须是**原图像素**（前端按显示缩放换算后再调用）。
    ///
    /// `purpose` 与 `trail` 必传：后台行为校验会拒绝无轨迹、点数不足、耗时过短、
    /// 轨迹终点与提交坐标不一致的请求（service/slidercaptcha/behavior.go），
    /// 票据在签发时写入用途、消费时精确比对。
    pub async fn captcha_verify(
        &self,
        id: &str,
        x: i64,
        y: i64,
        purpose: &str,
        trail_t: &[i64],
        trail_x: &[i64],
    ) -> Result<String, String> {
        self.ensure_host().await;
        let url = format!("{}/api/captcha/slider/verify", self.host());
        let resp = self
            .client
            .post(&url)
            .header("Origin", request_origin(&self.host()))
            .header("Accept", "application/json")
            .json(&serde_json::json!({
                "id": id,
                "x": x,
                "y": y,
                "purpose": purpose,
                "trail_t": trail_t,
                "trail_x": trail_x,
            }))
            .send()
            .await
            .map_err(|e| format!("无法连接后台: {}", e))?;
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("读取响应失败: {}", e))?;
        let v: serde_json::Value = serde_json::from_str(&body)
            .map_err(|_| format!("后台返回无法解析（{}）", status.as_u16()))?;
        if !status.is_success() || v.get("success").and_then(|x| x.as_bool()) != Some(true) {
            let msg = v
                .get("message")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            return Err(if msg.is_empty() {
                "验证失败，请重试".to_string()
            } else {
                msg
            });
        }
        v.get("data")
            .and_then(|d| d.get("captcha_ticket"))
            .and_then(|t| t.as_str())
            .map(|t| t.to_string())
            .ok_or_else(|| "后台未返回验证票据".to_string())
    }
}

/// 把 captcha_ticket 作为 query 参数拼到 URL 后（已有 `?` 时用 `&`）。
fn with_captcha_ticket(url: &str, ticket: &str) -> String {
    if ticket.is_empty() {
        return url.to_string();
    }
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{}{}captcha_ticket={}", url, sep, urlenc(ticket))
}

/// 最小 URL 编码：邮箱只会出现 @ . _ - 与字母数字，其余按百分号编码。
fn urlenc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// 从 `Set-Cookie` 头里取指定 name 的 `name=value` 段。
/// 只取第一个 `;`，属性（Path/Expires/HttpOnly/SameSite）一概丢弃。
fn extract_set_cookie(headers: &reqwest::header::HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find_map(|raw| {
            let pair = raw.split(';').next()?.trim();
            let mut parts = pair.splitn(2, '=');
            let key = parts.next()?.trim();
            let value = parts.next()?.trim();
            if key == name && !value.is_empty() {
                Some(value.to_string())
            } else {
                None
            }
        })
}

/// keyring 是同步 API，异步上下文必须 spawn_blocking（与 remote/secrets.rs 同一纪律）。
async fn keyring_load() -> Option<StoredSession> {
    async_runtime::spawn_blocking(|| {
        let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_KEY).ok()?;
        let raw = entry.get_password().ok()?;
        serde_json::from_str::<StoredSession>(&raw).ok()
    })
    .await
    .ok()
    .flatten()
}

async fn keyring_store(s: &StoredSession) {
    let raw = match serde_json::to_string(s) {
        Ok(v) => v,
        Err(_) => return,
    };
    let _ = async_runtime::spawn_blocking(move || {
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_KEY) {
            let _ = entry.set_password(&raw);
        }
    })
    .await;
}

async fn keyring_clear() {
    let _ = async_runtime::spawn_blocking(|| {
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_KEY) {
            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(_) => {}
            }
        }
    })
    .await;
}

/// 统一解析 new-api 的响应：只有「HTTP 2xx + 显式 `success:true`」算成功。
///
/// 【codereview 修复 B】旧实现用 `success == Some(false)` 判失败：只要响应里
/// 缺 `success`（网关错误页 JSON、被改写的 200、非 JSON 之外的异常信封），
/// 就会被当成成功继续走 data 解析。admin 的所有成功响应
/// （writeLoginResponse / RefreshAuth / GetSelf）都显式带 `success:true`，
/// 因此这里与 parse_register_response 统一成 fail-closed，避免同一类漏洞
/// 在登录 / refresh / self 三条链路上各留一份。
fn api_error_string(status: reqwest::StatusCode, v: &serde_json::Value) -> String {
    // new-api 的 writeAuthSessionError 把精确原因放在 code 里，message 只是
    // HTTP StatusText（如 "Unauthorized"）。把 code 带出来，客户端才能
    // 区分「会话已撤销」与「网络/限流/后台 5xx」，避免误清用户凭据。
    let code = v
        .get("code")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let msg = v
        .get("message")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("后台返回 HTTP {}", status.as_u16()));
    if code.is_empty() {
        msg
    } else {
        format!("{} [{}]", msg, code)
    }
}

/// 订阅在线支付的成功判定。admin 的四条 pay 路由成功时写
/// `{message:"success"}` 且不带 `success` 字段；标准 `ApiSuccess` 则带
/// `success:true`。两者都算成功。`paymentError` 是 HTTP 200 +
/// `{message:"error", data:"原因"}`，不能因为状态码是 200 就放行。
fn payment_response_ok(status: reqwest::StatusCode, v: &serde_json::Value) -> bool {
    if !status.is_success() {
        return false;
    }
    if v.get("success").and_then(|x| x.as_bool()) == Some(true) {
        return true;
    }
    v.get("message").and_then(|x| x.as_str()) == Some("success")
}

fn payment_error_string(status: reqwest::StatusCode, v: &serde_json::Value) -> String {
    // paymentError 把可读原因放在 data（字符串），message 只是固定的 "error"。
    if let Some(reason) = v.get("data").and_then(|x| x.as_str()) {
        let reason = reason.trim();
        if !reason.is_empty() {
            return reason.to_string();
        }
    }
    api_error_string(status, v)
}

fn parse_api_response<T: for<'de> Deserialize<'de>>(
    status: reqwest::StatusCode,
    body: &str,
) -> Result<T, String> {
    let v: serde_json::Value = serde_json::from_str(body)
        .map_err(|_e| format!("后台返回无法解析（{}）", status.as_u16()))?;
    if !status.is_success() || v.get("success").and_then(|x| x.as_bool()) != Some(true) {
        return Err(api_error_string(status, &v));
    }
    let data = v.get("data").cloned().unwrap_or(serde_json::Value::Null);
    serde_json::from_value(data).map_err(|e| format!("后台响应字段缺失: {}", e))
}

/// 登录响应的解析：**先判业务结果，再看 Cookie**。
///
/// 【2026-11 修复】旧 `login()` 在 `resp.text()` 之前就
/// `.ok_or_else(|| "后台未返回登录会话（Set-Cookie 缺失）")`，于是
/// 静态站 404 HTML、密码错误（HTTP 200 + success:false）、限流、网关 5xx、
/// 两阶段验证 challenge 这些**本来就没有 Set-Cookie** 的响应，全被伪装成
/// 同一句会话错误，用户和日志都看不到真因。现在统一先解析响应体：
/// 错误响应原样透出后台 message/code，只有「业务成功且是标准登录 data」
/// 才有资格要求 Cookie。
fn parse_login_response(status: reqwest::StatusCode, body: &str) -> Result<AuthData, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|_| {
        // 404 + HTML 是「请求打到了静态官网/网关而非 new-api」的典型特征，
        // 给一句可执行的线索，别再让它退化成 Set-Cookie 缺失。
        if status.as_u16() == 404 {
            "后台返回 404（可能是请求被静态站/网关拦截，未到达账号服务）".to_string()
        } else {
            format!("后台返回无法解析（HTTP {}）", status.as_u16())
        }
    })?;
    let business_ok =
        status.is_success() && v.get("success").and_then(|x| x.as_bool()) == Some(true);
    if business_ok {
        let data = v.get("data").cloned().unwrap_or(serde_json::Value::Null);
        // admin `StartLoginVerification` 成功时返回 challenge（2FA / 邮箱
        // challenge），data 里没有 access_token，也不发 Cookie。桌面端暂不支持
        // 两步流程，必须明确报错而不是被当成「Set-Cookie 缺失」或解析失败。
        if data.get("require_verification").and_then(|x| x.as_bool()) == Some(true) {
            return Err("该账号需要额外验证（两步验证/邮箱验证），请先在网页端完成".to_string());
        }
    }
    // 错误分支（含 HTTP 200 + success:false、缺 success 字段的异常 JSON）
    // 复用统一解析，带出 message + code；成功分支要求显式 success:true。
    parse_api_response::<AuthData>(status, body)
}

/// 注册响应的解析。admin `Register` 成功只回
/// `{success:true,message:""}`，**没有 data、也不发 Cookie**。
///
/// 旧实现用 `success == Some(false)` 判失败：响应里缺 `success` 字段（网关
/// 错误页 JSON、被改写的响应）时会被当成注册成功并继续自动登录，属于
/// fail-open。注册接口契约明确带 `success:true`，因此这里要求显式为 true。
fn parse_register_response(status: reqwest::StatusCode, body: &str) -> Result<(), String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|_| {
        if status.as_u16() == 404 {
            "后台返回 404（可能是请求被静态站/网关拦截，未到达账号服务）".to_string()
        } else {
            format!("后台返回无法解析（HTTP {}）", status.as_u16())
        }
    })?;
    if !status.is_success() || v.get("success").and_then(|x| x.as_bool()) != Some(true) {
        let code = v
            .get("code")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        let msg = v
            .get("message")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("后台返回 HTTP {}", status.as_u16()));
        return Err(if code.is_empty() {
            msg
        } else {
            format!("{} [{}]", msg, code)
        });
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct AuthData {
    access_token: String,
    #[serde(default)]
    access_expires_at: i64,
    #[serde(default)]
    session: SessionData,
    #[serde(default)]
    user: UserData,
}

#[derive(Debug, Deserialize, Default)]
struct SessionData {
    #[serde(default)]
    sid: String,
    #[serde(default)]
    created_at: i64,
    #[serde(default)]
    expires_at: i64,
}

#[derive(Debug, Deserialize, Default)]
struct UserData {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    username: String,
    #[serde(default)]
    display_name: String,
}

/// 365 天绝对上限（与 service/auth_token.go::LoginSessionAbsoluteTTL 保持一致）。
/// 产品决策：桌面端常驻保活会把 30 天空闲窗一直往前推，硬上限放宽到一年，
/// 避免常开的桌面端每季度被强制登出；两端必须同时改，否则客户端会提前
/// 臆造一个更早的到期时间。
const ABSOLUTE_TTL_SECS: i64 = 365 * 24 * 60 * 60;

fn session_from_auth_data(
    data: AuthData,
    refresh_token: String,
    fallback: Option<&StoredSession>,
) -> StoredSession {
    let sid = if data.session.sid.is_empty() {
        // refresh 响应同样带 session.sid；万一后端省略，用旧值兜底。
        fallback.map(|s| s.sid.clone()).unwrap_or_default()
    } else {
        data.session.sid.clone()
    };
    // refresh token 里的第一段就是 sid（服务端 splitRefreshToken 的契约）。
    let sid = if sid.is_empty() {
        refresh_token.split('.').next().unwrap_or("").to_string()
    } else {
        sid
    };
    let username = if data.user.username.is_empty() {
        fallback.map(|s| s.username.clone()).unwrap_or_default()
    } else {
        data.user.username.clone()
    };
    let display_name = if data.user.display_name.is_empty() {
        username.clone()
    } else {
        data.user.display_name.clone()
    };
    let user_id = if data.user.id != 0 {
        data.user.id
    } else {
        fallback.map(|s| s.user_id).unwrap_or(0)
    };
    let session_expires_at = if data.session.created_at > 0 {
        data.session.created_at + ABSOLUTE_TTL_SECS
    } else {
        // refresh 响应带的 session.created_at 是该会话创建时刻；若缺失则
        // 用「当前 idle 到期」兜底，绝不臆造一个更早的绝对上限。
        data.session.expires_at
    };
    StoredSession {
        refresh_token,
        sid,
        access_token: data.access_token,
        access_expires_at: data.access_expires_at,
        session_expires_at,
        username,
        display_name,
        user_id,
    }
}

/// 组装会话请求公共头。
/// refresh/logout 必须带 Origin（见模块头注释）；login/register 带上也无害，
/// 且能避免 secure cookie 部署下将来给这些路由补 guard 时出现不对称。
fn request_origin(base: &str) -> String {
    // 与 request.Host 同源：base 是固定的官方站点 host。
    base.trim_end_matches('/').to_string()
}

/// 撤销被顶替旧会话的网络部分（login 内 fire-and-forget spawn 调用）。
/// 独立成自由函数是为了脱离 `&self`（AuthState 无 Clone，login 持锁时无法
/// 把整个状态借给后台任务）：只捕获 client 克隆与 host 字符串即可发请求。
///
/// 【2026-11 `Conflict [AUTH_SESSION_LIMIT]` 报障的一环】桌面端每次登录都
/// 无条件让后台签发一份新 Session，并用它覆盖内存与 keyring 里的旧凭据。
/// 旧凭据一旦被覆盖就再也拿不到 refresh token，也就永远无法登出，于是那份
/// Session 在服务端保持 `status=active` 直到 365 天绝对上限到期。反复登录
/// 同一账号、或在两个账号之间来回切换，就会攒出一堆用户既看不见（设备列表
/// 只显示当前鉴权版本）也撤不掉的僵尸行，最终把 `USER_SESSION_ACTIVE_LIMIT`
/// 占满。本机自己制造的垃圾应由本机自己清掉，不该靠服务端挤号兜底。
///
/// best-effort：失败只记日志，绝不影响刚刚成功的登录。旧凭据可能已在服务端
/// 失效（改过密码、被挤号、绝对上限到期），后台此时返回错误属于预期。
async fn revoke_superseded_session_request(
    client: reqwest::Client,
    host: &str,
    old: &StoredSession,
    new_sid: &str,
) {
    if !should_revoke_superseded(&old.sid, new_sid, &old.refresh_token) {
        return;
    }
    let url = format!("{}/api/user/auth/logout", host);
    let result = client
        .post(&url)
        .header("Origin", request_origin(host))
        .header("Accept", "application/json")
        .header("X-Auth-Session", &old.sid)
        .header(
            "Cookie",
            format!("{}={}", REFRESH_COOKIE_NAME, old.refresh_token),
        )
        .bearer_auth(&old.access_token)
        .send()
        .await;
    match result {
        Ok(resp) if resp.status().is_success() => {
            tracing::debug!(old_sid = %old.sid, "revoked superseded local session");
        }
        Ok(resp) => {
            tracing::debug!(
                status = resp.status().as_u16(),
                old_sid = %old.sid,
                "superseded session revoke rejected (likely already gone server-side); ignored"
            );
        }
        Err(e) => {
            tracing::debug!(
                error = %e,
                old_sid = %old.sid,
                "superseded session revoke failed; ignored"
            );
        }
    }
}

/// 登录态就绪后准备官方模型凭据，写入内核进程内存。
///
/// 【为什么不在 login() 里做】login/refresh 持 `session_lock`，而本函数经
/// `authorized_get()` 在 access token 临近到期时会再走 refresh（也要拿同一把
/// 锁）——在锁内调用必然死锁。因此调用点一律在 Tauri command 层 / install
/// 的 restore 之后（那时锁已释放）。
///
/// 【缓存与强制重取】用户明确「总不能每次调用都后台取，性能不好」：默认只要
/// 内核里已有同一 user_id、非空 key 且未被标记 stale 的凭据就直接返回，零网络。
/// 但服务端可以在桌面不知情的情况下改变这把 key（删/禁用/重置 token、额度
/// 变化、换账号、同账号重登、模型调用 401），因此 `force=true` 时跳过缓存
/// 直接回后台取一次。`official::is_stale()` 为真时自动按 force 处理。
///
/// 【代际复核】本函数是「读会话 → await 网络 → await /v1/models → 写」的长流程，
/// 期间用户可能已登出/切换账号/另一路 prime 先写成功。用开始时的 generation
/// 经 `set_if` 复核，过期流程写不回来（见 core/official.rs）。
///
/// 【失败不破坏缓存】取 key 失败只记 warn，绝不影响「登录成功」本身，也**不
/// 清空已有缓存**——否则一次网络抖动会把本来可用的 key 清掉、UI 误判未登录。
/// 模型列表拉取失败同样保留同一账号已有的旧列表（见函数体内的 codereview 注释）。
/// 只有「确认会话已不存在」才 clear。
///
/// 返回 [`gourd_work_core::official::WriteOutcome`]：`written` = 本次确实写入了
/// 快照（`false` = 缓存命中零网络 / 取 key 失败 / 被代际拒绝）；`waiter` 是本轮
/// 物化的等待句柄（可能为 `None`）。调用方若要在写入后立刻读模型表，必须用
/// [`official::wait_materialized`] 等它落盘，否则读到的是物化前的旧表。按值返回
/// **本轮**的句柄而非全局「最近一次」：并发下（手动刷新 + 轮询 + 登录登出）
/// 全局句柄会被别人覆盖，等错了对象。
pub async fn prime_official_credential(
    state: &AuthState,
    force: bool,
) -> gourd_work_core::official::WriteOutcome {
    use gourd_work_core::official::WriteOutcome;
    let Some(s) = state.snapshot() else {
        return gourd_work_core::official::clear();
    };
    if s.access_token.is_empty() || s.user_id <= 0 {
        return gourd_work_core::official::clear();
    }
    let force = force || gourd_work_core::official::is_stale();
    if !force {
        // 缓存命中：同一账号已注入过且未标记失效 → 不再回后台。
        if let Some(existing) = gourd_work_core::official::get() {
            if existing.user_id == s.user_id && !existing.key.is_empty() {
                return WriteOutcome::default();
            }
        }
    }
    let generation = gourd_work_core::official::generation();
    // 用户自己的普通模型 key：有就取已有的，新注册用户由 admin 自动建一个。
    let key = match state.authorized_get("/api/user/self/model-key").await {
        Ok(v) => v
            .get("key")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim()
            .trim_start_matches("sk-")
            .to_string(),
        Err(e) => {
            tracing::warn!(error = %e, "official model key unavailable; login still valid");
            return WriteOutcome::default();
        }
    };
    if key.is_empty() {
        tracing::warn!("official model key endpoint returned an empty key");
        return WriteOutcome::default();
    }
    // 官方模型列表同样区分「本次没拉到」与「后台确实零模型」。
    //
    // 【codereview 修复】旧实现在这里用 `unwrap_or_default()` 把拉取失败也压成
    // 空列表写进凭据：手动刷新按钮走的正是 `prime(force=true)`，用户多半是因为
    // 「模型没出来」才点的，一旦此刻后台恰好抖动，这一下就把**全部**官方模型从
    // settings.models 里摘掉——对话选择器里的官方模型当场消失。key 仍可用、旧列表
    // 仍有效，没有任何理由清掉。因此拉取失败时沿用同一账号已有的模型列表。
    let models = match fetch_official_models_checked(state, &key).await {
        Some(models) => models,
        None => {
            tracing::debug!(
                "official /v1/models unavailable during prime; keeping the cached model list"
            );
            gourd_work_core::official::get()
                .filter(|existing| existing.user_id == s.user_id)
                .map(|existing| existing.models)
                .unwrap_or_default()
        }
    };
    // set 前复核代际：登出/换账号期间启动的旧 prime 不能覆盖新会话的凭据。
    let outcome = gourd_work_core::official::set_if(
        generation,
        gourd_work_core::official::OfficialCredential {
            key,
            // 记录凭据是从哪个站点取的：账号链路与模型 relay 必须同一 host。
            base_url: gourd_work_core::official::base_url(),
            user_id: s.user_id,
            username: if s.display_name.is_empty() {
                s.username.clone()
            } else {
                s.display_name.clone()
            },
            models,
        },
    );
    if !outcome.written {
        tracing::warn!("official credential prime discarded: session changed during fetch");
    }
    outcome
}

/// 用用户 key 直调官方 `/v1/models`（Bearer sk-<key>），解析 OpenAI 兼容列表。
/// 这是 relay 端点，响应没有 `success:true` 信封，故不走 parse_api_response。
///
/// 【失败必须与「真的没有模型」区分开】返回 `None` = 本次没拉到（网络错误 /
/// 非 2xx / 响应不是 JSON），调用方必须**保留旧列表**；`Some(vec![])` 才是后台
/// 确实一个模型都没开。旧实现把两者都压成 `Vec::new()`，于是一次后台抖动就把
/// 官方模型整表清空、对话选择器里的官方模型全部消失。
async fn fetch_official_models_checked(
    state: &AuthState,
    key: &str,
) -> Option<Vec<gourd_work_core::official::OfficialModel>> {
    let url = format!("{}/v1/models", state.host());
    let resp = match state
        .client
        .get(&url)
        .header("Accept", "application/json")
        .bearer_auth(format!("sk-{}", key))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, "official /v1/models request failed");
            return None;
        }
    };
    if !resp.status().is_success() {
        tracing::warn!(status = %resp.status(), "official /v1/models returned non-2xx");
        return None;
    }
    let body = match resp.text().await {
        Ok(b) => b,
        Err(e) => {
            tracing::warn!(error = %e, "official /v1/models body read failed");
            return None;
        }
    };
    let v: serde_json::Value = match serde_json::from_str(&body) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "official /v1/models response is not JSON");
            return None;
        }
    };
    // 响应体必须真带 `data` 数组。缺字段（网关错误页、鉴权失败的对象）同样按
    // 「本次没拉到」处理，绝不能当成「后台有零个模型」把用户的模型全摘掉。
    let arr = v.get("data").and_then(|x| x.as_array())?.clone();
    let mut out = Vec::new();
    for item in arr {
        let id = item.get("id").and_then(|x| x.as_str()).unwrap_or("").trim();
        if id.is_empty() {
            continue;
        }
        let owned_by = item
            .get("owned_by")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        out.push(gourd_work_core::official::OfficialModel {
            id: id.to_string(),
            owned_by,
        });
    }
    Some(out)
}

impl AuthState {
    /// 登录。成功后写内存 + keyring，并启动保活任务。
    /// 后台开启密码加密传输时，自动取公钥并以 v2 信封提交
    /// （明文 password 在该配置下会被后台判 Invalid parameters）。
    pub async fn login(
        &self,
        username: &str,
        password: &str,
        captcha_ticket: &str,
    ) -> Result<AuthStatus, String> {
        self.ensure_host().await;
        let _guard = self.session_lock.lock().await;
        // 本机上一份会话的快照，必须在 self.store(Some(..)) 覆盖之前取：
        // 覆盖之后旧 refresh token 就永久丢失，那份 Session 在服务端会一直
        // active 到绝对上限到期。见 revoke_superseded_session_request。
        let superseded = self.snapshot();
        // 滑块人机校验票据作为 query 参数（中间件优先读 query）
        let url = with_captcha_ticket(&format!("{}/api/user/login", self.host()), captcha_ticket);
        let mut payload = serde_json::json!({ "username": username, "password": password });
        // 是否需要加密，只问 /api/user/login/encryption-key 这一个端点。
        // 不再依赖 /api/status 的探测结果 —— 见 login_encryption 的说明。
        match self.login_encryption().await {
            LoginEncryption::Required(key) => {
                let encrypted = encrypt_password_v2(password, &key.public_key, &key.kid)?;
                payload = serde_json::json!({
                    "username": username,
                    "password_encrypted": encrypted,
                    "encryption_key_id": key.kid,
                });
            }
            // 后台明确关闭加密，或后台是没有该端点的旧版本：明文是它认可的用法。
            LoginEncryption::Disabled | LoginEncryption::LegacyBackend => {}
            // 无法判定：绝不能静默退回明文。后台若已开启加密，明文会被判
            // "Invalid parameters"，用户只会看到误导性的「密码错误」。
            LoginEncryption::Unavailable(reason) => {
                return Err(format!(
                    "无法确认后台是否要求密码加密传输：{}（为避免用明文密码重试，已中止登录）",
                    reason
                ))
            }
        }
        let resp = self
            .client
            .post(&url)
            .header("Origin", request_origin(&self.host()))
            .header("Accept", "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("无法连接后台: {}", e))?;
        let status = resp.status();
        // `Response::text()` 会消费 resp，Cookie 头必须先取出来；但**判定顺序**
        // 不能反：只有业务成功且拿到标准登录 data 后，才检查这个 Option。
        // 旧实现先 `.ok_or_else("Set-Cookie 缺失")`，把 404 HTML、密码错误、
        // 限流、2FA challenge 这些本就不会带 Cookie 的响应全部伪装成会话错误。
        let refresh = extract_set_cookie(resp.headers(), REFRESH_COOKIE_NAME);
        let body = resp
            .text()
            .await
            .map_err(|e| format!("读取响应失败: {}", e))?;
        let data: AuthData = parse_login_response(status, &body)?;
        let refresh = refresh.ok_or_else(|| "后台未返回登录会话（Set-Cookie 缺失）".to_string())?;
        if data.access_token.is_empty() || data.session.sid.is_empty() {
            // 两阶段验证（2FA / 邮箱 challenge）会返回非标准 data，桌面端
            // 暂不支持；明确报错而不是静默当成登录成功。
            return Err("该账号需要额外验证（两步验证/邮箱验证），请先在网页端完成".to_string());
        }
        let session = session_from_auth_data(data, refresh, None);
        self.store(Some(session.clone()));
        keyring_store(&session).await;
        // 【2026-11-26 性能回归修复】撤销被顶替的旧会话绝不 await 在登录关键路径上：
        // 它是善后网络请求（慢网下数秒），旧实现持 `session_lock` 同步等它完成，
        // 直接把时延加在「点登录→进入可用状态」上。这里 fire-and-forget：
        // - 任务只捕获克隆值（client / host / StoredSession），不借用 `&self`，
        //   不受 guard 释放影响，也不取 session_lock（与 keeper 无锁竞态）；
        // - 失败只记日志，不影响刚成功的登录（原 best-effort 语义不变）；
        // - spawn 走 async_runtime，与本文件其余后台任务同一条 runtime（风格统一）；
        // - 判据在 spawn 前短路：三个跳过条件命中时不必起一个立即 return 的任务。
        if let Some(old) = superseded {
            let new_sid = session.sid.clone();
            if should_revoke_superseded(&old.sid, &new_sid, &old.refresh_token) {
                let client = self.client.clone();
                let host = self.host();
                async_runtime::spawn(async move {
                    revoke_superseded_session_request(client, &host, &old, &new_sid).await;
                });
            }
        }
        self.start_keeper();
        Ok(self.status())
    }

    /// 注册。new-api 的注册接口只返回 `{success:true}` 不发 token，因此
    /// 成功后自动用同一组凭据登录，用户无需再输一次。
    ///
    /// 参数契约（admin controller/user.go::Register）：后台开启邮箱验证时
    /// `email` 与 `verification_code` 均为必填，缺任何一个都会被拒
    /// （"Email verification is enabled, please enter email address and
    /// verification code"）。验证码先经 `send_verification_code` 下发。
    pub async fn register(
        &self,
        username: &str,
        password: &str,
        email: &str,
        verification_code: &str,
        captcha_ticket: &str,
    ) -> Result<AuthStatus, String> {
        self.ensure_host().await;
        let url = with_captcha_ticket(
            &format!("{}/api/user/register", self.host()),
            captcha_ticket,
        );
        // 与登录同一套加密判定：后台开启 PASSWORD_LOGIN_ENCRYPTION 后，注册若
        // 仍发明文 `password` 就是一条绕开加密的旁路（管理员以为「密码不再明文
        // 传输」，实际上注册请求里还是明文）。
        let mut payload = serde_json::json!({ "username": username, "password": password });
        match self.login_encryption().await {
            LoginEncryption::Required(key) => {
                let encrypted = encrypt_password_v2(password, &key.public_key, &key.kid)?;
                payload = serde_json::json!({
                    "username": username,
                    "password_encrypted": encrypted,
                    "encryption_key_id": key.kid,
                });
            }
            // 明确关闭加密 / 旧版后台（无该端点）：明文是它认可的用法。
            LoginEncryption::Disabled | LoginEncryption::LegacyBackend => {}
            // 无法判定：绝不能静默退回明文（与 login 同一理由）。
            LoginEncryption::Unavailable(reason) => {
                return Err(format!(
                    "无法确认后台是否要求密码加密传输：{}（为避免用明文密码注册，已中止）",
                    reason
                ))
            }
        }
        if !email.trim().is_empty() {
            payload["email"] = serde_json::Value::String(email.trim().to_string());
        }
        if !verification_code.trim().is_empty() {
            payload["verification_code"] =
                serde_json::Value::String(verification_code.trim().to_string());
        }
        let resp = self
            .client
            .post(&url)
            .header("Origin", request_origin(&self.host()))
            .header("Accept", "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("无法连接后台: {}", e))?;
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("读取响应失败: {}", e))?;
        // 注册响应没有 data 字段，单独按 success 判定。
        parse_register_response(status, &body)?;
        // 滑块模式下后台随成功响应下发一张短寿命 ticket，供「注册即登录」的
        // login 请求通过 CaptchaCheck（ticket 一次性；旧后台无该字段则为空串）。
        let auto_ticket = Self::register_login_ticket(&body);
        self.login(username, password, &auto_ticket).await
    }

    /// 从注册成功响应中提取后台附带的「注册即登录」captcha_ticket（无则空串）。
    fn register_login_ticket(body: &str) -> String {
        serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| {
                v.get("captcha_ticket")
                    .and_then(|t| t.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_default()
    }

    /// 刷新会话。成功后更新 access token **与** 轮换后的 refresh cookie，
    /// 后者必须写回 keyring —— 否则重启后会拿旧 secret 去 refresh，被服务端
    /// 的 replay 检测判为复用而撤销整个会话。
    pub async fn refresh(&self) -> Result<AuthStatus, String> {
        self.ensure_host().await;
        // 串行化：并发的两路 refresh 若都用旧 secret，会踩服务端的 replay
        // 检测（错开 grace window 时整个会话被撤销）。持锁后重新读取，
        // 若前一个请求已经轮换出仍然有效的新令牌，直接复用即可。
        let _guard = self.session_lock.lock().await;
        let current = self.snapshot().ok_or_else(|| "尚未登录".to_string())?;
        if current.refresh_token.is_empty() || current.sid.is_empty() {
            return Err("登录凭据不完整，请重新登录".to_string());
        }
        if current.access_expires_at > now_secs() + REFRESH_LEAD_SECS {
            // 已有有效 access token（另一路刚刷新过）：不再轮换，避免
            // 无谓消耗一次 refresh secret 并引入并发风险。
            return Ok(self.status());
        }
        let url = format!("{}/api/user/auth/refresh", self.host());
        let resp = self
            .client
            .post(&url)
            .header("Origin", request_origin(&self.host()))
            .header("Accept", "application/json")
            .header("X-Auth-Session", &current.sid)
            .header(
                "Cookie",
                format!("{}={}", REFRESH_COOKIE_NAME, current.refresh_token),
            )
            .send()
            .await
            .map_err(|e| format!("无法连接后台: {}", e))?;
        let status = resp.status();
        // 轮换后的新 cookie；服务端异常时可能没有，保留旧值以免丢会话。
        let rotated = extract_set_cookie(resp.headers(), REFRESH_COOKIE_NAME)
            .unwrap_or_else(|| current.refresh_token.clone());
        let body = resp
            .text()
            .await
            .map_err(|e| format!("读取响应失败: {}", e))?;
        let data: AuthData = parse_api_response(status, &body)?;
        if data.access_token.is_empty() {
            return Err("后台刷新未返回访问令牌".to_string());
        }
        let mut session = session_from_auth_data(data, rotated, Some(&current));
        if session.sid.is_empty() {
            session.sid = current.sid.clone();
        }
        // 绝对上限以服务端 session.created_at 为准；若 refresh 响应没带
        // created_at（旧版本后台），保留已算出的值，不要把上限拉长。
        if session.session_expires_at <= 0 {
            session.session_expires_at = current.session_expires_at;
        }
        self.store(Some(session.clone()));
        keyring_store(&session).await;
        Ok(self.status())
    }

    /// 退出登录：服务端撤销会话 + 清本地凭据。即便网络失败也必须清本地，
    /// 否则「退出」后重启又被 keyring 自动恢复成登录态。
    pub async fn logout(&self) -> Result<(), String> {
        self.ensure_host().await;
        let _guard = self.session_lock.lock().await;
        let current = self.snapshot();
        if let Some(ref s) = current {
            if !s.refresh_token.is_empty() {
                let url = format!("{}/api/user/auth/logout", self.host());
                let _ = self
                    .client
                    .post(&url)
                    .header("Origin", request_origin(&self.host()))
                    .header("Accept", "application/json")
                    .header("X-Auth-Session", &s.sid)
                    .header(
                        "Cookie",
                        format!("{}={}", REFRESH_COOKIE_NAME, s.refresh_token),
                    )
                    .bearer_auth(&s.access_token)
                    .send()
                    .await;
            }
        }
        self.store(None);
        keyring_clear().await;
        // 官方模型凭据只在进程内存：退出必须一起清，否则下个账号会误用上一个账号的 key。
        gourd_work_core::official::clear();
        Ok(())
    }

    /// 启动恢复：从 keyring 读回会话 → 立即 refresh 一次 → 启动保活。
    /// 这是「桌面端不退出就一直登录」的另一半：进程重启也算一次使用。
    pub async fn restore(&self) -> AuthStatus {
        self.ensure_host().await;
        if let Some(s) = keyring_load().await {
            self.store(Some(s));
            if let Err(e) = self.refresh().await {
                // 会话已在服务端不可恢复（绝对上限到期 / 改密码 / replay 撤销）：
                // 必须清掉 keyring 里的陈旧凭据，否则每次启动都会拿一个死会话
                // 反复重试，且「退出登录」的清除效果会被下次恢复覆盖。
                // 网络类错误保留凭据等保活任务重试，不能误清。
                if is_session_terminal_error(&e) {
                    tracing::warn!(error = %e, "stored session is no longer valid; clearing");
                    self.mark_session_dead();
                } else {
                    tracing::warn!(error = %e, "startup refresh failed (transient); will retry");
                }
            }
        }
        // restore 之后 session_lock 已释放：补一次官方凭据（有缓存则零网络）。
        if self.status().signed_in {
            prime_official_credential(self, false).await;
        }
        self.start_keeper();
        self.status()
    }

    /// 会话被服务端判定不可恢复时调用：置位 dead 标记（[`status`] 立即报
    /// 未登录）并就地清本地凭据。
    ///
    /// 内存快照 / 官方凭据 / 设备中转的清理都是同步操作，直接做；只有 keyring
    /// 的 blocking 删除 spawn 出去。调用方（keeper / authorized_get /
    /// auth_refresh）可能正持有 `session_lock`，本函数不碰它，绝不引入自锁。
    /// 标记位保证「判定」与「UI 可见」同帧，keyring 清理保证重启后不复活。
    fn mark_session_dead(&self) {
        self.session_dead
            .store(true, std::sync::atomic::Ordering::Release);
        self.store(None);
        gourd_work_core::official::clear();
        crate::device_link::stop();
        async_runtime::spawn(async { keyring_clear().await });
    }

    pub fn status(&self) -> AuthStatus {
        // 会话已被判定不可恢复但后台清理任务尚未落地：立即按未登录报，
        // 否则 UI 的校验轮（auth_refresh → status）会拿到过期的「已登录」，
        // 侧栏与官方模型面板要再等一个轮询周期才翻态。
        if self.session_dead.load(std::sync::atomic::Ordering::Acquire) {
            return AuthStatus::default();
        }
        match self.snapshot() {
            Some(s) => AuthStatus {
                signed_in: !s.access_token.is_empty() && s.access_expires_at > now_secs(),
                username: s.username,
                display_name: s.display_name,
                user_id: s.user_id,
                access_expires_at: s.access_expires_at,
                session_expires_at: s.session_expires_at,
                message: String::new(),
            },
            None => AuthStatus::default(),
        }
    }

    /// 设备中转（device_link）取连接用 access token。`force=false`：临近到期
    /// （REFRESH_LEAD_SECS 内）才 refresh，否则直接用现有 token；`force=true`：
    /// 后台判 401 后强制轮换一次再重连（§2「重连必须用新 token」）。
    ///
    /// review 修复（登出竞态）：refresh 因**网络类**错误失败时，不得把整条
    /// device_link 判死——网络抖动会让桌面端断连后拿不到新 token 而整个停止，
    /// 移动端要一直等到服务端心跳超时（~10 分钟）才判离线。现有 access token
    /// 若仍在有效期内，直接拿它重连；连上后若后台判 401，link_loop 的
    /// Unauthorized 分支会再走 force 刷新。决策由 [`refresh_failure_action`]
    /// 纯函数承载（可枚举单测）；终结性错误仍上抛由调用方停止中转。
    /// 返回的 token 绝不写日志（device_link §5 同口径）。
    pub async fn fresh_access_token(&self, force: bool) -> Result<String, String> {
        self.ensure_host().await;
        let current = self.snapshot().ok_or_else(|| "尚未登录".to_string())?;
        if current.access_token.is_empty() {
            return Err("尚未登录".to_string());
        }
        if !force && current.access_expires_at > now_secs() + REFRESH_LEAD_SECS {
            return Ok(current.access_token);
        }
        if let Err(e) = self.refresh().await {
            return match refresh_failure_action(
                current.access_expires_at - now_secs(),
                is_session_terminal_error(&e),
            ) {
                RefreshFailureAction::UseStaleToken => Ok(current.access_token),
                RefreshFailureAction::Propagate => Err(e),
            };
        }
        let s = self.snapshot().ok_or_else(|| "尚未登录".to_string())?;
        if s.access_token.is_empty() {
            return Err("后台刷新未返回访问令牌".to_string());
        }
        Ok(s.access_token)
    }

    /// 会话是否已被服务端判定不可恢复（撤销/过期/不匹配）。device_link 用它
    /// 决定「停止中转等重新登录」还是「退避后重试」。口径与 keeper 完全一致。
    pub fn session_error_is_terminal(err: &str) -> bool {
        is_session_terminal_error(err)
    }

    /// 需要鉴权的后台请求（如 /api/user/self）。access token 临近到期时先刷新。
    pub async fn authorized_get(&self, path: &str) -> Result<serde_json::Value, String> {
        let (status, body) = self.authorized_send("GET", path, None).await?;
        let result = parse_api_response(status, &body);
        if let Err(ref e) = result {
            // 任何鉴权请求若被服务端判定「会话已死」，都不能继续留着模型 key，
            // 本地登录态也必须立即翻成未登录。
            if is_session_terminal_error(e) {
                self.mark_session_dead();
            }
        }
        result
    }

    /// 需要鉴权的写请求。与 `authorized_get` 同一套临期刷新与会话判死，
    /// 只是方法换成 POST、带 JSON body。成功时解包 data（可为 null）。
    pub async fn authorized_post(
        &self,
        path: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let (status, text) = self.authorized_send("POST", path, Some(body)).await?;
        match parse_api_response(status, &text) {
            Ok(v) => Ok(v),
            Err(e) => {
                if is_session_terminal_error(&e) {
                    self.mark_session_dead();
                }
                Err(e)
            }
        }
    }

    /// 同 `authorized_post`，但保留完整信封。订阅在线支付不走 `ApiSuccess`：
    /// 成功是 `{message:"success", data}`，失败是 HTTP 200 + `{message:"error", data:原因}`，
    /// epay 的收银台地址还在顶层 `url`。只认 `success:true` 会把已创建的支付单判成失败。
    pub async fn authorized_post_raw(
        &self,
        path: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let (status, text) = self.authorized_send("POST", path, Some(body)).await?;
        let v: serde_json::Value = serde_json::from_str(&text)
            .map_err(|_| format!("后台返回无法解析（{}）", status.as_u16()))?;
        if !payment_response_ok(status, &v) {
            let err = payment_error_string(status, &v);
            if is_session_terminal_error(&err) {
                self.mark_session_dead();
            }
            return Err(err);
        }
        Ok(v)
    }

    async fn authorized_send(
        &self,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> Result<(reqwest::StatusCode, String), String> {
        self.ensure_host().await;
        if self
            .snapshot()
            .map(|s| s.access_expires_at <= now_secs() + REFRESH_LEAD_SECS)
            .unwrap_or(true)
        {
            if let Err(e) = self.refresh().await {
                if is_session_terminal_error(&e) {
                    self.mark_session_dead();
                }
                return Err(e);
            }
        }
        let s = self.snapshot().ok_or_else(|| "尚未登录".to_string())?;
        let url = format!("{}{}", self.host(), path);
        let mut req = match method {
            "POST" => self.client.post(&url),
            _ => self.client.get(&url),
        };
        req = req
            .header("Origin", request_origin(&self.host()))
            .header("Accept", "application/json")
            .bearer_auth(&s.access_token);
        if let Some(body) = body {
            req = req
                .header("Content-Type", "application/json")
                .body(body.to_string());
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("无法连接后台: {}", e))?;
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("读取响应失败: {}", e))?;
        Ok((status, text))
    }

    /// 常驻保活任务：按 access_expires_at 提前刷新；失败按固定间隔重试，
    /// 网络抖动（后台暂不可达）不会把用户踢下线。
    pub fn start_keeper(&self) {
        if let Ok(mut started) = self.keeper_started.lock() {
            if *started {
                return;
            }
            *started = true;
        }
        // 直接取 Arc<AuthState> 交给 'static 任务；KeeperState 本身是静态量，
        // 不能 clone（OnceLock 没有 Clone）。
        let Some(state) = KEEPER_STATE.get() else {
            return;
        };
        async_runtime::spawn(async move {
            loop {
                let Some(s) = state.snapshot() else {
                    // 已退出：保活空转但不清 started，重新登录后立即恢复。
                    tokio::time::sleep(RETRY_INTERVAL).await;
                    continue;
                };
                let wait = (s.access_expires_at - now_secs() - REFRESH_LEAD_SECS)
                    .max(1)
                    .min(RETRY_INTERVAL.as_secs() as i64);
                tokio::time::sleep(Duration::from_secs(wait as u64)).await;
                let ok = match state.refresh().await {
                    Ok(_) => {
                        // 自愈闭环：会话活着但中转任务可能已停（登出竞态、
                        // 会话轮换窗口误判、任务异常退出）。start 幂等——
                        // 已在跑时内部直接返回，这里每次成功保活都补拉一次。
                        if let Ok(g) = state.keeper_app.lock() {
                            if let Some(app) = g.as_ref() {
                                crate::device_link::start(app);
                            }
                        }
                        true
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, "auth keep-alive refresh failed; will retry");
                        // 会话被服务端撤销（绝对上限/改密码）时才真正清本地状态；
                        // 网络错误保留凭据，下次重试。
                        if is_session_terminal_error(&e) {
                            state.mark_session_dead();
                        }
                        false
                    }
                };
                if !ok {
                    // 关键：失败后必须退避。否则 access_expires_at 仍是过期的旧值，
                    // 循环顶部算出的 wait 会被 max(1) 压成 1 秒，于是每秒打一次
                    // refresh —— 后台暂不可达时几秒内就会撞上服务端的
                    // CriticalRateLimit（20 次 / 20 分钟）而被限流。
                    tokio::time::sleep(RETRY_INTERVAL).await;
                }
                // 成功时直接回到顶部，按新的 access_expires_at 睡到下次临期。
            }
        });
    }
}

/// 是否应在登录成功后撤销被顶替的旧会话（[`revoke_superseded_session_request`]
/// 的判据，抽成纯函数以便单测枚举真值表）。
///
/// 三种情况必须跳过，否则会主动把刚登录的用户弄掉线：
/// - 旧 sid 为空：本地从没存过会话（首次登录），无东西可撤；
/// - 旧 sid == 新 sid：后台复用了同一个 Session（refresh 语义），撤它就是撤自己；
/// - 旧 refresh token 为空：`logout` 靠 Refresh Cookie 定位会话，缺它请求必然
///   被拒，白发一次网络请求没有意义。
fn should_revoke_superseded(old_sid: &str, new_sid: &str, old_refresh_token: &str) -> bool {
    !old_sid.is_empty() && old_sid != new_sid && !old_refresh_token.is_empty()
}

/// 只有「会话已不可恢复」的错误才清本地；其余（超时/5xx/连接失败/限流/
/// TLS 或证书错误）一律保留凭据等下次重试。
///
/// 依据 service/auth_session.go::AuthSessionErrorCode 与
/// controller/auth_session.go::writeAuthSessionError：服务端把精确原因放在
/// `code`，`message` 只是 HTTP StatusText。绝不能用宽泛的 "invalid" 子串
/// 判断——TLS/响应解析错误也可能含它，那样会在网络抖动时把用户凭据清掉，
/// 直接破坏「不退出就一直登录」。
fn is_session_terminal_error(err: &str) -> bool {
    let upper = err.to_ascii_uppercase();
    const TERMINAL_CODES: &[&str] = &[
        "AUTH_SESSION_REVOKED",  // 会话被撤销 / 绝对上限到期 / 改密码
        "AUTH_UNAUTHORIZED",     // refresh token 无效或已过期
        "AUTH_TOKEN_EXPIRED",    // access token 过期且无有效会话
        "AUTH_SESSION_MISMATCH", // sid 与 cookie 不匹配
    ];
    // 注意 AUTH_ORIGIN_FORBIDDEN（部署配置问题）、限流、5xx、网络错误都
    // 不在列表里：它们不代表会话已死，清凭据会造成无谓登出。
    TERMINAL_CODES.iter().any(|c| upper.contains(c))
}

/// refresh 失败后的决策（fresh_access_token 的纯函数形态，供单测枚举真值表）。
///
/// - 终结性错误（服务端撤销/绝对上限/改密码）：一律上抛，device_link 停止中转；
/// - 网络类失败 + 旧 access token 仍在有效期：先交出去重连（连上后被判 401
///   由 link_loop 的 Unauthorized 分支再 force 刷新）—— 绝不能因后台抖动把
///   整条中转判死，否则移动端要等心跳超时（~10 分钟）才判离线；
/// - 网络类失败 + 旧 token 已过期：上抛（Transient），link_loop 退避后重试。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RefreshFailureAction {
    UseStaleToken,
    Propagate,
}

fn refresh_failure_action(
    access_token_remaining_secs: i64,
    terminal: bool,
) -> RefreshFailureAction {
    if terminal || access_token_remaining_secs <= 0 {
        RefreshFailureAction::Propagate
    } else {
        RefreshFailureAction::UseStaleToken
    }
}

/// keeper 任务需要跨 `'static` 拿到 AuthState。Tauri 的 `manage` 会把它放进
/// 全局状态，这里用一个进程级 OnceLock 存 Arc，避免给每个 command 传 State
/// 生命周期参数（async command 里 `State<'_>` 跨 await 很受限）。
struct KeeperState(std::sync::OnceLock<Arc<AuthState>>);
impl KeeperState {
    const fn new() -> Self {
        Self(std::sync::OnceLock::new())
    }
    fn install(&self, state: Arc<AuthState>) {
        let _ = self.0.set(state);
    }
    fn get(&self) -> Option<Arc<AuthState>> {
        self.0.get().cloned()
    }
}
static KEEPER_STATE: KeeperState = KeeperState::new();

/// 由 lib.rs 的 setup 调用：创建状态、恢复会话、启动保活。
pub fn install(app: &tauri::AppHandle) -> Arc<AuthState> {
    use tauri::Manager;
    let state = Arc::new(AuthState::new());
    // keeper 自愈需要 AppHandle：refresh 成功后幂等拉起 device_link。
    if let Ok(mut g) = state.keeper_app.lock() {
        *g = Some(app.clone());
    }
    KEEPER_STATE.install(state.clone());
    app.manage(state.clone());

    // 失效闭环：core 的 LlmClient 拿到 401/403 会调这个 hook，由壳异步
    // **强制**重新取一次 key（core 自身不发网络请求）。不清缓存：重取成功前
    // 保留旧 key 不会带来额外安全损失（它本来就调不通），但能避免当前 run
    // 与 UI 抖动成「请先登录」。重取成功后 official::set 会清 stale 并换新 key。
    let on_failure = state.clone();
    gourd_work_core::official::set_refresh_hook(std::sync::Arc::new(move || {
        let s = on_failure.clone();
        async_runtime::spawn(async move {
            prime_official_credential(&s, true).await;
        });
    }));

    let s = state.clone();
    let app_handle = app.clone();
    async_runtime::spawn(async move {
        // 与登录/取 key 共用同一个幂等闸门：健康检查只跑一次，restore 的
        // refresh 与随后 prime 一定用同一个 host。探测失败不阻塞启动流程。
        s.ensure_host().await;
        let status = s.restore().await;
        // 启动恢复出登录态：拉起设备中转（幂等）。app handle 由 install
        // 传入，clone 进任务即可；未登录时 start 内部直接返回。
        if status.signed_in {
            crate::device_link::start(&app_handle);
        }
    });
    // 官方模型列表轮询：后台上新模型后桌面端自动跟上，用户无需手动刷新。
    // 只在列表真的变了时才通知前端，常态零打扰；未登录时每轮空转不发请求。
    start_official_models_poller(app.clone());
    state
}

// ───────────────────────── Tauri commands ─────────────────────────

fn state_of(app: &tauri::AppHandle) -> Result<Arc<AuthState>, String> {
    use tauri::Manager;
    app.try_state::<Arc<AuthState>>()
        .map(|s| s.inner().clone())
        .ok_or_else(|| "账号模块未初始化".to_string())
}

#[tauri::command]
pub async fn auth_status(app: tauri::AppHandle) -> Result<AuthStatus, String> {
    Ok(state_of(&app)?.status())
}

#[tauri::command]
pub async fn auth_login(
    app: tauri::AppHandle,
    username: String,
    password: String,
    captcha_ticket: Option<String>,
) -> Result<AuthStatus, String> {
    let state = state_of(&app)?;
    let status = state
        .login(
            &username,
            &password,
            captcha_ticket.as_deref().unwrap_or(""),
        )
        .await?;
    // 换账号 / 同账号重登：必须先清掉旧凭据再强制重取。否则 prime 的缓存
    // 命中（同 user_id 有非空 key）会跳过服务端查询，旧 key（可能已被删/
    // 重置，或干脆属于上一个账号）会一直用下去。
    gourd_work_core::official::clear();
    prime_official_credential(&state, true).await;
    // 登录成功：启动设备中转（幂等；未登录/已在跑时内部直接返回）。
    crate::device_link::start(&app);
    Ok(status)
}

#[tauri::command]
pub async fn auth_register(
    app: tauri::AppHandle,
    username: String,
    password: String,
    email: String,
    verification_code: String,
    captcha_ticket: Option<String>,
) -> Result<AuthStatus, String> {
    let state = state_of(&app)?;
    let status = state
        .register(
            &username,
            &password,
            &email,
            &verification_code,
            captcha_ticket.as_deref().unwrap_or(""),
        )
        .await?;
    // 注册成功后 Register 内部会再 login 一次；新用户此时已有 admin 自动建的 key。
    gourd_work_core::official::clear();
    prime_official_credential(&state, true).await;
    crate::device_link::start(&app);
    Ok(status)
}

#[tauri::command]
pub async fn auth_send_code(
    app: tauri::AppHandle,
    email: String,
    captcha_ticket: Option<String>,
) -> Result<String, String> {
    state_of(&app)?
        .send_verification_code(&email, captcha_ticket.as_deref().unwrap_or(""))
        .await
}

/// 滑块人机校验：取一次拼图挑战（id/主图/滑块图/起始坐标，不含答案）。
#[tauri::command]
pub async fn auth_captcha_challenge(app: tauri::AppHandle) -> Result<CaptchaChallenge, String> {
    state_of(&app)?.captcha_challenge().await
}

/// 滑块人机校验：提交拖动终点（原图像素）+ 拖动轨迹换取一次性 captcha_ticket。
#[tauri::command]
pub async fn auth_captcha_verify(
    app: tauri::AppHandle,
    id: String,
    x: i64,
    y: i64,
    purpose: String,
    trail_t: Vec<i64>,
    trail_x: Vec<i64>,
) -> Result<String, String> {
    state_of(&app)?
        .captcha_verify(&id, x, y, &purpose, &trail_t, &trail_x)
        .await
}

/// 后台是否要求先过滑块（captcha_provider == slider）。
#[tauri::command]
pub async fn auth_captcha_required(app: tauri::AppHandle) -> Result<bool, String> {
    let cfg = state_of(&app)?
        .auth_config()
        .await
        .ok_or_else(|| "后台暂不可用，无法获取人机校验配置".to_string())?;
    Ok(slider_captcha_required(&cfg))
}

#[tauri::command]
pub async fn auth_config(app: tauri::AppHandle) -> Result<AuthConfig, String> {
    state_of(&app)?
        .auth_config()
        .await
        .ok_or_else(|| "后台暂不可用，无法获取注册配置".to_string())
}

#[tauri::command]
pub async fn auth_logout(app: tauri::AppHandle) -> Result<AuthStatus, String> {
    let state = state_of(&app)?;
    state.logout().await?;
    gourd_work_core::official::clear();
    // 登出：停掉设备中转（幂等），移动端连接由后台按设备离线处理。
    crate::device_link::stop();
    Ok(state.status())
}

/// 官方模型列表定时轮询间隔。
///
/// 用户口径：「后台上新模型后，我不用主动刷新，对话选择那也可以选到最新上线的
/// 模型」。列表只在登录/手动刷新/401 自愈时取一次的旧实现满足不了——进程启动时
/// `prime(force=false)` 命中缓存零网络，后台上新模型桌面端**永远**不会自己更新。
/// 5 分钟足够及时（模型上新是低频事件），后台请求量只有 288 次/天，且只在已登录
/// 时发。
const OFFICIAL_MODELS_POLL_INTERVAL: Duration = Duration::from_secs(300);

/// 只同步官方**模型列表**，不重取 key、不重新登录。
///
/// 复用内核进程内存里已有的 key 直调 `/v1/models`；列表有变化才写回并触发物化
/// （`official::update_models` 内部按内容比较，没变就是零副作用）。
///
/// 【失败绝不清空】`fetch_official_models_checked` 在非 2xx / 网络错误时返回
/// `None`（本次没拉到）。这里把「拉失败」与「拉成功但确实一个模型都没有」严格
/// 分开：前者直接放弃本轮，保留旧列表；只有后者才允许把列表换成空的。
/// `prime_official_credential`（手动刷新 / 登录）同样遵守这条口径。
///
/// 返回 [`gourd_work_core::official::WriteOutcome`]：`written` = 列表真的换了，
/// 调用方等 `waiter` 落盘后通知前端重载模型下拉；没换 / 拉失败 / 未登录时
/// `written == false`。
async fn sync_official_model_list(state: &AuthState) -> gourd_work_core::official::WriteOutcome {
    use gourd_work_core::official::WriteOutcome;
    let Some(snapshot) = gourd_work_core::official::get() else {
        return WriteOutcome::default(); // 未登录 / 凭据已清：没有任何 key 可用，绝不凭列表造凭据
    };
    if snapshot.key.trim().is_empty() || snapshot.user_id <= 0 {
        return WriteOutcome::default();
    }
    let models = fetch_official_models_checked(state, &snapshot.key).await;
    let Some(models) = models else {
        tracing::debug!("official model list poll failed; keeping the cached list");
        return WriteOutcome::default();
    };
    gourd_work_core::official::update_models(snapshot.user_id, models)
}

/// 启动官方模型列表轮询任务（进程生命周期内只起一次）。
///
/// 每一轮都先复核登录态：登出后 `official::get()` 为 `None`，轮询自然空转，
/// 不发任何网络请求。轮询只在列表**真的变了**时通知前端重载，因此常态下对
/// UI 零打扰。
pub fn start_official_models_poller(app: tauri::AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    async_runtime::spawn(async move {
        // 启动后先等一个完整间隔：restore 之后的 prime 已经取过一次列表，
        // 立刻再打一次后台纯属浪费。
        let mut ticker = tokio::time::interval(OFFICIAL_MODELS_POLL_INTERVAL);
        ticker.tick().await; // interval 的首个 tick 立即返回，丢弃它
        loop {
            ticker.tick().await;
            let state = match state_of(&app) {
                Ok(s) => s,
                Err(_) => continue,
            };
            if !state.status().signed_in {
                continue;
            }
            // 等的是**本轮**列表变更自己的物化句柄，不是全局「最近一次」：两步
            // 之间若登录/登出/手动刷新触发了别的物化，全局句柄已被覆盖。
            let outcome = sync_official_model_list(&state).await;
            if outcome.written {
                // 列表变了：内核物化是后台任务，这里再等它落盘，然后通知前端
                // 重载模型下拉——否则用户要手动进出模型配置页才看得到新模型。
                gourd_work_core::official::wait_materialized(outcome.waiter).await;
                crate::ipc_bridge::emit(
                    &app,
                    "official-models-changed",
                    &serde_json::json!({ "modelCount": gourd_work_core::official::models().len() }),
                );
            }
        }
    });
}

/// 官方模型凭据手动刷新（UI 刷新按钮/登录态变化）：强制重取一次。
/// 暴露给前端的 IPC 不含 key，只返回是否已就绪。
///
/// 不再「先 clear 再取」：那样一旦后台瞬时不可用，本来有效的 key 会被清掉，
/// UI 直接变成未登录。改为 force prime，成功才用 set_if 替换，失败保留旧缓存。
///
/// 【时序对齐】返回前**等物化落盘**。旧实现 set_if 之后立刻返回，前端随即读
/// `/web/settings/llm/models` 拿到的是物化前的旧表——用户看到的正是「点了刷新
/// 没反应、新模型不展示」。等的是 prime **本轮**返回的句柄，不是全局句柄。
///
/// 【事件广播】刷新成功写入后同样广播 `official-models-changed`：登录/首次 prime
/// 走的是 `set_if` 而非轮询，此前只有轮询会发这个事件，对话模型下拉在「手动刷新
/// 拉到新模型」时收不到通知。前端各处监听都是幂等重载，多发一次无副作用。
#[tauri::command]
pub async fn auth_official_refresh(app: tauri::AppHandle) -> Result<bool, String> {
    let state = state_of(&app)?;
    if !state.status().signed_in {
        let outcome = gourd_work_core::official::clear();
        gourd_work_core::official::wait_materialized(outcome.waiter).await;
        return Ok(false);
    }
    let outcome = prime_official_credential(&state, true).await;
    gourd_work_core::official::wait_materialized(outcome.waiter).await;
    let ready = gourd_work_core::official::is_ready();
    if ready {
        crate::ipc_bridge::emit(
            &app,
            "official-models-changed",
            &serde_json::json!({ "modelCount": gourd_work_core::official::models().len() }),
        );
    }
    Ok(ready)
}

#[tauri::command]
pub async fn auth_refresh(app: tauri::AppHandle) -> Result<AuthStatus, String> {
    let state = state_of(&app)?;
    match state.refresh().await {
        Ok(status) => Ok(status),
        Err(e) => {
            // 会话已被服务端判定不可恢复：模型 key 必须与会话一起失效，
            // 否则「账号已掉线但官方模型仍能用旧 key 调」的安全残留；
            // 本地登录态同步翻成未登录，侧栏不再显示假登录态。
            if is_session_terminal_error(&e) {
                state.mark_session_dead();
            }
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn auth_self(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    state_of(&app)?.authorized_get("/api/user/self").await
}

/// 订阅套餐只读：`GET /api/subscription/plans`。合规未确认时后台返回空数组，
/// 不是错误。响应信封由 `authorized_get` 解包，前端拿到的是 data 本体。
#[tauri::command]
pub async fn auth_subscription_plans(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    state_of(&app)?
        .authorized_get("/api/subscription/plans")
        .await
}

/// 当前用户订阅：`GET /api/subscription/self`。
/// data = { billing_preference, subscriptions, all_subscriptions }。
#[tauri::command]
pub async fn auth_subscription_self(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    state_of(&app)?
        .authorized_get("/api/subscription/self")
        .await
}

/// 支付方式开关：`GET /api/user/topup/info`。用于决定套餐页展示哪些在线支付。
#[tauri::command]
pub async fn auth_topup_info(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    state_of(&app)?.authorized_get("/api/user/topup/info").await
}

/// 站点公开状态（含 quota_per_unit）。余额支付扣费 = ceil(price * quota_per_unit)，
/// 必须用服务端下发的单位，客户端不得写死。
#[tauri::command]
pub async fn auth_site_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    state_of(&app)?.authorized_get("/api/status").await
}

/// 用钱包余额购买订阅：`POST /api/subscription/balance/pay`，body `{plan_id}`。
/// 成功时 data 为 null，前端只看 Result 是否 Ok。
#[tauri::command]
pub async fn auth_subscription_balance_pay(
    app: tauri::AppHandle,
    plan_id: i64,
) -> Result<serde_json::Value, String> {
    if plan_id <= 0 {
        return Err("Invalid parameters".to_string());
    }
    state_of(&app)?
        .authorized_post(
            "/api/subscription/balance/pay",
            serde_json::json!({ "plan_id": plan_id }),
        )
        .await
}

/// 创建在线支付单并返回收银台信息。provider 只允许 stripe / creem / waffo-pancake / epay，
/// 与 admin `router/api-router.go` 的四条 pay 路由一一对应；epay 必须带 payment_method。
///
/// 这四条路由都不走 `ApiSuccess`：成功体是 `{message:"success", data}`，epay 还把
/// 收银台地址放在顶层 `url`，`data` 是要 POST 过去的表单字段。统一保留原始信封，
/// 前端按 admin 购买弹窗同一规则取地址；用 `authorized_post` 解包会把
/// `message:"success"` 且没有 `success:true` 的成功响应判成失败。
#[tauri::command]
pub async fn auth_subscription_checkout(
    app: tauri::AppHandle,
    plan_id: i64,
    provider: String,
    payment_method: Option<String>,
) -> Result<serde_json::Value, String> {
    if plan_id <= 0 {
        return Err("Invalid parameters".to_string());
    }
    let path = match provider.as_str() {
        "stripe" => "/api/subscription/stripe/pay",
        "creem" => "/api/subscription/creem/pay",
        "waffo-pancake" => "/api/subscription/waffo-pancake/pay",
        "epay" => "/api/subscription/epay/pay",
        _ => return Err("Payment method does not exist".to_string()),
    };
    let mut body = serde_json::json!({ "plan_id": plan_id });
    if provider == "epay" {
        let method = payment_method.unwrap_or_default();
        if method.trim().is_empty() {
            return Err("Please select a payment method".to_string());
        }
        body["payment_method"] = serde_json::Value::String(method);
    }
    state_of(&app)?.authorized_post_raw(path, body).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 订阅收银台不走 ApiSuccess。漏认 `message:"success"` 会在订单已创建后
    /// 向用户报失败；漏拒 HTTP 200 的 `paymentError` 则会把错误页当成收银台。
    #[test]
    fn subscription_checkout_accepts_payment_envelope_and_rejects_payment_error() {
        let ok = reqwest::StatusCode::OK;
        let stripe = serde_json::json!({
            "message": "success",
            "data": { "pay_link": "https://pay.example/stripe" }
        });
        let epay = serde_json::json!({
            "message": "success",
            "url": "https://pay.example/epay",
            "data": { "pid": "1", "sign": "abc" }
        });
        let standard = serde_json::json!({ "success": true, "message": "", "data": null });
        assert!(payment_response_ok(ok, &stripe));
        assert!(payment_response_ok(ok, &epay));
        assert!(payment_response_ok(ok, &standard));

        let failed = serde_json::json!({
            "message": "error",
            "data": "Stripe is not configured or key is invalid"
        });
        assert!(!payment_response_ok(ok, &failed));
        assert_eq!(
            payment_error_string(ok, &failed),
            "Stripe is not configured or key is invalid"
        );
        assert!(!payment_response_ok(
            reqwest::StatusCode::BAD_GATEWAY,
            &stripe
        ));
    }

    /// 登录后撤销被顶替的本机会话：三种跳过条件必须逐一守住，否则会把刚登录
    /// 成功的用户自己弄掉线。真值表全部枚举，缺一条就是回归。
    #[test]
    fn revokes_superseded_session_only_when_it_is_a_distinct_usable_one() {
        // 正常情形：换账号或重复登录，后台签发了新 sid，旧的要撤掉。
        assert!(should_revoke_superseded("old-sid", "new-sid", "old-secret"));
        // 首次登录：本地从没存过会话，没有东西可撤。
        assert!(!should_revoke_superseded("", "new-sid", "old-secret"));
        assert!(!should_revoke_superseded("", "", ""));
        // 后台复用同一个 Session（refresh 语义）：撤它就是撤自己，刚登录立刻掉线。
        assert!(!should_revoke_superseded(
            "same-sid",
            "same-sid",
            "old-secret"
        ));
        // 缺 refresh token：logout 靠 Refresh Cookie 定位会话，请求必然被拒，
        // 白发一次网络没有意义。
        assert!(!should_revoke_superseded("old-sid", "new-sid", ""));
    }

    #[test]
    fn extracts_named_cookie_from_set_cookie_header() {
        let mut h = reqwest::header::HeaderMap::new();
        h.append(
            reqwest::header::SET_COOKIE,
            "new_api_has_session=1; Path=/; SameSite=Strict"
                .parse()
                .unwrap(),
        );
        h.append(
            reqwest::header::SET_COOKIE,
            "new_api_refresh=sid123.secret456; Path=/api/user/auth; HttpOnly; SameSite=Strict; Max-Age=2592000"
                .parse()
                .unwrap(),
        );
        assert_eq!(
            extract_set_cookie(&h, REFRESH_COOKIE_NAME),
            Some("sid123.secret456".to_string())
        );
        assert_eq!(extract_set_cookie(&h, "absent"), None);
    }

    #[test]
    fn session_from_login_response_derives_absolute_ceiling() {
        let data: AuthData = serde_json::from_value(serde_json::json!({
            "access_token": "jwt",
            "access_expires_at": 1700000900,
            "session": { "sid": "s1", "created_at": 1700000000, "expires_at": 1702592000 },
            "user": { "id": 7, "username": "alice", "display_name": "Alice" }
        }))
        .unwrap();
        let s = session_from_auth_data(data, "s1.secret".into(), None);
        assert_eq!(s.sid, "s1");
        assert_eq!(s.refresh_token, "s1.secret");
        assert_eq!(s.session_expires_at, 1700000000 + ABSOLUTE_TTL_SECS);
        assert_eq!(s.username, "alice");
    }

    #[test]
    fn refresh_response_without_user_keeps_identity() {
        let old = StoredSession {
            sid: "s1".into(),
            refresh_token: "old".into(),
            access_token: "old-jwt".into(),
            username: "alice".into(),
            display_name: "Alice".into(),
            user_id: 7,
            access_expires_at: 1,
            session_expires_at: 2,
        };
        let data: AuthData = serde_json::from_value(serde_json::json!({
            "access_token": "new-jwt",
            "access_expires_at": 1700001800,
            "session": { "sid": "s1", "created_at": 1700000000, "expires_at": 1702592000 }
        }))
        .unwrap();
        let s = session_from_auth_data(data, "s1.newsecret".into(), Some(&old));
        assert_eq!(s.username, "alice");
        assert_eq!(s.user_id, 7);
        assert_eq!(s.refresh_token, "s1.newsecret");
    }

    #[test]
    fn terminal_errors_are_distinguished_from_transient_errors() {
        assert!(is_session_terminal_error(
            "Unauthorized [AUTH_SESSION_REVOKED]"
        ));
        assert!(is_session_terminal_error(
            "Unauthorized [AUTH_UNAUTHORIZED]"
        ));
        assert!(!is_session_terminal_error(
            "无法连接后台: connection timed out"
        ));
        assert!(!is_session_terminal_error("后台返回 HTTP 500"));
        assert!(!is_session_terminal_error(
            "后台返回 HTTP 429 [AUTH_RATE_LIMIT]"
        ));
        assert!(!is_session_terminal_error(
            "Forbidden [AUTH_ORIGIN_FORBIDDEN]"
        ));
        // 关键回归：宽泛的 "invalid" 子串（TLS/解析错误）绝不能被当作会话已死。
        assert!(!is_session_terminal_error("invalid peer certificate"));
    }

    /// 【codereview 修复 A】旧 auth_config() 用 `StatusWire` +
    /// `#[serde(default)]` 且只看 HTTP 200：200 的异常 JSON 会被静默解析成
    /// `email_verification:false`，前端「只有显式 false 才放开」反而因此
    /// 把邮箱+验证码降级成可选。探测必须 fail-closed。
    #[test]
    fn status_config_probe_is_fail_closed() {
        let ok = r#"{"success":true,"data":{"email_verification":true,"password_register_enabled":true}}"#;
        let cfg = parse_status_config(200, ok).expect("explicit success + bool must probe");
        assert!(cfg.email_verification);
        assert!(cfg.password_register_enabled);

        // 后台明确关闭邮箱验证：唯一允许放开的情况。
        let off = r#"{"success":true,"data":{"email_verification":false}}"#;
        let cfg = parse_status_config(200, off).expect("explicit false is a valid probe");
        assert!(!cfg.email_verification);
        assert!(
            cfg.password_register_enabled,
            "missing flag defaults to allowed"
        );

        for (status, body, why) in [
            (
                200,
                r#"{"success":false,"message":"oops"}"#,
                "business error",
            ),
            (200, r#"{"message":"proxy error"}"#, "missing success"),
            (200, r#"{"success":true,"data":{}}"#, "missing flag"),
            (
                200,
                r#"{"success":true,"data":{"email_verification":"false"}}"#,
                "non-bool flag",
            ),
            (200, r#"{"success":true}"#, "missing data"),
            (200, "<html>200 ok</html>", "HTML body"),
            (404, ok, "static-site 404"),
            (500, ok, "gateway error"),
        ] {
            assert!(
                parse_status_config(status, body).is_none(),
                "{} must not be trusted as a probe: status={} body={}",
                why,
                status,
                body
            );
        }
    }

    /// 【codereview 修复 B】成功必须显式 success:true；缺字段的 200 JSON
    /// 不能被当成登录/refresh/self 成功，也不能绕过业务判定去查 Cookie。
    #[test]
    fn api_success_requires_explicit_true() {
        let ok = r#"{"success":true,"data":{"access_token":"jwt","session":{"sid":"s1"},"user":{"id":7,"username":"alice"}}}"#;
        let data = parse_login_response(reqwest::StatusCode::OK, ok).unwrap();
        assert_eq!(data.access_token, "jwt");

        for body in [
            r#"{"data":{"access_token":"jwt","session":{"sid":"s1"}}}"#,
            r#"{"message":"proxy injected 200"}"#,
            r#"{"success":"true","data":{"access_token":"jwt"}}"#,
        ] {
            let err = parse_login_response(reqwest::StatusCode::OK, body).unwrap_err();
            assert!(
                !err.contains("Set-Cookie"),
                "must fail before cookie judgment: {}",
                err
            );
        }
        assert!(parse_api_response::<AuthData>(
            reqwest::StatusCode::OK,
            r#"{"data":{"access_token":"jwt"}}"#,
        )
        .is_err());
    }

    #[test]
    fn api_error_response_is_rejected_with_message() {
        let err = parse_api_response::<AuthData>(
            reqwest::StatusCode::OK,
            r#"{"success":false,"message":"用户名或密码错误"}"#,
        )
        .unwrap_err();
        assert!(err.contains("用户名或密码错误"));
    }

    /// 【2026-11 登录全坏修复】www 静态站 404 HTML、密码错误、限流、2FA
    /// challenge 本就不会带 Set-Cookie；旧 login() 先查 Cookie 会把它们
    /// 全部伪装成「Set-Cookie 缺失」。parse_login_response 必须先把真因
    /// 透出来，只有业务成功且标准 data 才轮到检查 Cookie。
    #[test]
    fn login_response_errors_are_never_masked_as_missing_cookie() {
        let html_404 = "<html><head><title>404 Not Found</title></head></html>";
        let err = parse_login_response(reqwest::StatusCode::NOT_FOUND, html_404).unwrap_err();
        assert!(err.contains("404"), "static-site 404 must surface: {}", err);
        assert!(
            !err.contains("Set-Cookie"),
            "must not blame the cookie: {}",
            err
        );

        // admin 业务错误是 HTTP 200 + success:false（ApiErrorT）。
        let err = parse_login_response(
            reqwest::StatusCode::OK,
            r#"{"success":false,"message":"Username or password is incorrect"}"#,
        )
        .unwrap_err();
        assert!(err.contains("Username or password is incorrect"), "{}", err);
        assert!(!err.contains("Set-Cookie"));

        // 限流/网关错误带 code 时必须原样透出，便于区分会话已死与暂时失败。
        let err = parse_login_response(
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            r#"{"success":false,"message":"Too many requests","code":"AUTH_RATE_LIMIT"}"#,
        )
        .unwrap_err();
        assert!(err.contains("AUTH_RATE_LIMIT"));
    }

    #[test]
    fn login_challenge_is_reported_as_extra_verification() {
        // StartLoginVerification 成功：success:true + challenge data，无 Cookie。
        let body = serde_json::json!({
            "success": true,
            "data": {
                "require_verification": true,
                "flow_token": "f1",
                "expires_at": 1700000000i64,
                "methods": []
            }
        })
        .to_string();
        let err = parse_login_response(reqwest::StatusCode::OK, &body).unwrap_err();
        assert!(err.contains("额外验证"), "{}", err);
        assert!(
            !err.contains("Set-Cookie"),
            "must not blame the cookie: {}",
            err
        );
    }

    #[test]
    fn successful_login_payload_is_still_parsed() {
        let data = parse_login_response(
            reqwest::StatusCode::OK,
            &serde_json::json!({
                "success": true,
                "data": {
                    "access_token": "jwt",
                    "access_expires_at": 1700000900i64,
                    "session": {"sid": "s1"},
                    "user": {"id": 7, "username": "alice"}
                }
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(data.access_token, "jwt");
        assert_eq!(data.session.sid, "s1");
    }

    /// 注册成功契约：`{success:true}`；旧实现用 `!= Some(false)`，缺字段的
    /// 网关 JSON 会被当成成功并继续自动登录（fail-open）。
    #[test]
    fn register_response_is_fail_closed() {
        assert!(parse_register_response(
            reqwest::StatusCode::OK,
            r#"{"success":true,"message":""}"#
        )
        .is_ok());
        let err = parse_register_response(
            reqwest::StatusCode::OK,
            r#"{"success":false,"message":"Verification code is incorrect or has expired"}"#,
        )
        .unwrap_err();
        assert!(err.contains("Verification code is incorrect"));
        let err = parse_register_response(reqwest::StatusCode::OK, r#"{"message":"proxy error"}"#)
            .unwrap_err();
        assert!(
            err.contains("proxy error"),
            "missing success must fail: {}",
            err
        );
        let err = parse_register_response(reqwest::StatusCode::NOT_FOUND, "<html>404</html>")
            .unwrap_err();
        assert!(err.contains("404"), "static-site 404 must surface: {}", err);
    }

    /// 唯一官方站点必须是 https、无尾斜杠，且壳常量与 core 单一事实源一致。
    /// Origin 头由站点 host 派生，与 request.Host 同源。
    #[test]
    fn auth_base_url_uses_the_official_host_allowlist() {
        assert_eq!(AUTH_BASE_URL, gourd_work_core::official::OFFICIAL_HOST);
        assert_eq!(AUTH_BASE_URL, "https://www.gourdwork.com");
        assert!(AUTH_BASE_URL.starts_with("https://") && !AUTH_BASE_URL.ends_with('/'));
        // 国内旧站已下线，不得再出现在官方地址里。
        assert!(!AUTH_BASE_URL.contains("gourd-ai.cn"));
        // 壳与 core 的 relay base 必须同源，只差 /v1 后缀。
        assert_eq!(
            gourd_work_core::official::base_url(),
            format!("{AUTH_BASE_URL}/v1")
        );
        assert_eq!(request_origin(AUTH_BASE_URL), AUTH_BASE_URL);
    }

    /// v2 信封必须能被 admin 的 DecryptPassword 语义解开：结构 4 段、
    /// wrapped key 长度 = RSA 模长、nonce 12 字节、AAD 绑定 kid。
    /// 这里用 rsa 私钥自签自解，防止信封拼装顺序/标签漂移。
    #[test]
    fn v2_envelope_roundtrips_with_admin_decrypt_semantics() {
        use rsa::pkcs8::EncodePublicKey;
        use rsa::traits::PublicKeyParts;
        use rsa::RsaPrivateKey;
        let mut rng = rand::thread_rng();
        let priv_key = RsaPrivateKey::new(&mut rng, 2048).unwrap();
        let pub_pem = pem::encode(&pem::Pem::new(
            "PUBLIC KEY",
            priv_key
                .to_public_key()
                .to_public_key_der()
                .unwrap()
                .to_vec(),
        ));
        let kid = "test-kid-1";
        let envelope = encrypt_password_v2("pässwörd-中文-12345678", &pub_pem, kid).unwrap();
        let parts: Vec<&str> = envelope.split('.').collect();
        assert_eq!(parts.len(), 4);
        assert_eq!(parts[0], "v2");
        let b64 = base64::engine::general_purpose::STANDARD;
        let wrapped = b64.decode(parts[1]).unwrap();
        let nonce = b64.decode(parts[2]).unwrap();
        let ct = b64.decode(parts[3]).unwrap();
        assert_eq!(wrapped.len(), priv_key.size());
        assert_eq!(nonce.len(), 12);
        assert!(ct.len() > 16);
        // 按 admin password_crypto.go 的解密路径还原明文。
        let aes_key = rsa::Oaep::new_with_label::<sha2::Sha256, _>("password-v2");
        let key = priv_key.decrypt(aes_key, &wrapped).unwrap();
        assert_eq!(key.len(), 32);
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let aad = format!("password-v2:{}", kid);
        let plain = cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ct,
                    aad: aad.as_bytes(),
                },
            )
            .unwrap();
        assert_eq!(String::from_utf8(plain).unwrap(), "pässwörd-中文-12345678");
        // kid 不匹配（AAD 被篡改）必须解密失败。
        let bad = cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ct,
                    aad: b"password-v2:other-kid",
                },
            )
            .is_err();
        assert!(bad, "AAD must bind the key id");
    }

    #[test]
    fn urlenc_escapes_at_sign_for_query() {
        assert_eq!(urlenc("a@b.com"), "a%40b.com");
        assert_eq!(urlenc("a-b_c.d~e"), "a-b_c.d~e");
    }

    // ───── 登录加密判定（decide_login_encryption）─────
    //
    // 这组测试是 M5「探测失败即静默发明文」缺陷的真实护栏：判定被抽成纯函数
    // 后，每个分支都能被直接断言，把 `.await?` 换成 `.unwrap_or_default()`
    // 之类的降级会让 `unavailable_must_not_be_treated_as_plaintext` 变红。
    // 文本匹配（src.includes("password_encrypted")）挡不住这类变异 —— 变异
    // 测试实测其 SURVIVE。

    fn ok_body(data: serde_json::Value) -> String {
        serde_json::json!({ "success": true, "message": "", "data": data }).to_string()
    }

    #[test]
    fn encryption_enabled_with_usable_key_requires_v2_envelope() {
        let body = ok_body(serde_json::json!({
            "enabled": true,
            "kid": "abc123",
            "public_key": "-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----"
        }));
        match decide_login_encryption(200, &body) {
            LoginEncryption::Required(k) => {
                assert_eq!(k.kid, "abc123");
                assert!(k.public_key.contains("PUBLIC KEY"));
                assert!(decide_login_encryption(200, &body).is_required());
            }
            other => panic!("expected Required, got {:?}", other),
        }
    }

    #[test]
    fn backend_confirms_encryption_off_is_plaintext_login() {
        // admin GetPasswordEncryptionKey：未开启时只回 {enabled:false}
        let body = ok_body(serde_json::json!({ "enabled": false }));
        assert_eq!(
            decide_login_encryption(200, &body),
            LoginEncryption::Disabled
        );
        assert!(!decide_login_encryption(200, &body).is_required());
    }

    #[test]
    fn legacy_backend_without_the_endpoint_falls_back_to_plaintext() {
        // 旧版 admin 没有 /api/user/login/encryption-key，路由 404。
        // 该版本也不校验加密，因此必须允许明文，否则升级前能登录的部署会硬失败。
        assert_eq!(
            decide_login_encryption(404, "<html>404 page not found</html>"),
            LoginEncryption::LegacyBackend
        );
        assert_eq!(
            decide_login_encryption(404, ""),
            LoginEncryption::LegacyBackend
        );
    }

    /// admin 的 `ApiErrorT` 走 `ApiErrorStatus(c, http.StatusOK, ...)`：
    /// **业务错误的 HTTP 状态码是 200**，只靠 `status.is_success()` 判定会漏。
    /// 典型场景：后台开了加密但私钥未落库 → 200 + success:false。
    #[test]
    fn admin_business_error_carries_http_200_and_must_not_be_plaintext() {
        let body = serde_json::json!({
            "success": false,
            "message": "Database error, please contact the administrator"
        })
        .to_string();
        match decide_login_encryption(200, &body) {
            LoginEncryption::Unavailable(msg) => assert!(msg.contains("Database error")),
            other => panic!(
                "HTTP 200 + success:false must be Unavailable, got {:?}",
                other
            ),
        }
    }

    #[test]
    fn enabled_but_missing_public_key_is_unavailable_not_plaintext() {
        let body = ok_body(serde_json::json!({ "enabled": true, "kid": "k1", "public_key": "" }));
        assert!(matches!(
            decide_login_encryption(200, &body),
            LoginEncryption::Unavailable(_)
        ));
        let body2 = ok_body(serde_json::json!({ "enabled": true, "kid": "", "public_key": "pem" }));
        assert!(matches!(
            decide_login_encryption(200, &body2),
            LoginEncryption::Unavailable(_)
        ));
    }

    #[test]
    fn transport_and_parse_failures_are_unavailable() {
        assert!(matches!(
            decide_login_encryption(500, "internal error"),
            LoginEncryption::Unavailable(_)
        ));
        assert!(matches!(
            decide_login_encryption(502, "<html>Bad Gateway</html>"),
            LoginEncryption::Unavailable(_)
        ));
        // 200 但响应体不是 JSON（网关/代理插入了 HTML）
        assert!(matches!(
            decide_login_encryption(200, "<html>ok</html>"),
            LoginEncryption::Unavailable(_)
        ));
        // 200 + JSON 但没有 success 字段：不可信，按无法判定处理
        assert!(matches!(
            decide_login_encryption(200, "{\"data\":{}}"),
            LoginEncryption::Unavailable(_)
        ));
    }

    /// M5 的语义级护栏：任何「无法判定」都不得被当成「后台确认关闭」。
    /// 这条断言把三态与二值压平区分开来 —— 若有人把 Unavailable 归并进
    /// Disabled（即恢复静默发明文的老行为），此测试立即变红。
    #[test]
    fn unavailable_must_not_be_treated_as_plaintext() {
        let untrusted = [
            (500u16, "boom".to_string()),
            (
                200,
                "{\"success\":false,\"message\":\"no key\"}".to_string(),
            ),
            (200, "not json at all".to_string()),
            (
                200,
                ok_body(serde_json::json!({ "enabled": true, "kid": "k", "public_key": "" })),
            ),
        ];
        for (status, body) in untrusted {
            let d = decide_login_encryption(status, &body);
            assert!(
                matches!(d, LoginEncryption::Unavailable(_)),
                "status={} body={} must stay Unavailable, got {:?}",
                status,
                body,
                d
            );
            assert_ne!(
                d,
                LoginEncryption::Disabled,
                "must not fall back to plaintext"
            );
            assert_ne!(
                d,
                LoginEncryption::LegacyBackend,
                "must not fall back to plaintext"
            );
            assert!(!d.is_required());
        }
        // 反向对照：只有这两种才允许明文。
        assert!(matches!(
            decide_login_encryption(404, "nope"),
            LoginEncryption::LegacyBackend
        ));
        assert!(matches!(
            decide_login_encryption(200, &ok_body(serde_json::json!({"enabled": false}))),
            LoginEncryption::Disabled
        ));
    }

    // ── fresh_access_token（device_link 取 token；review 修复的决策真值表）──
    //
    // 注意：fresh_access_token 本体不做集成级单测——它入口的 ensure_host 会
    // 对真实公网官方站点做 /api/status 健康检查，mock 不了也不该让单测打生产。
    // 决策逻辑已抽成 refresh_failure_action 纯函数，在此枚举全部真值组合。

    #[test]
    fn refresh_failure_action_truth_table() {
        use RefreshFailureAction::*;
        // 终结性错误（服务端撤销/绝对上限）：无论旧 token 剩多久，一律上抛。
        assert_eq!(refresh_failure_action(3600, true), Propagate);
        assert_eq!(refresh_failure_action(0, true), Propagate);
        assert_eq!(refresh_failure_action(-10, true), Propagate);
        // 网络类失败 + 旧 token 仍有效：交旧 token 让 device_link 先重连。
        assert_eq!(refresh_failure_action(30, false), UseStaleToken);
        assert_eq!(refresh_failure_action(1, false), UseStaleToken);
        // 网络类失败 + 旧 token 已过期：上抛（Transient），退避后重试。
        assert_eq!(refresh_failure_action(0, false), Propagate);
        assert_eq!(refresh_failure_action(-5, false), Propagate);
    }

    // ── 会话判死后的即时翻态（侧栏假登录态真因的护栏）──

    fn live_session() -> StoredSession {
        StoredSession {
            sid: "s-dead".into(),
            refresh_token: "s-dead.secret".into(),
            access_token: "jwt-still-fresh".into(),
            // access token 仍在有效期内：本地 status() 单看快照会报「已登录」，
            // 这正是服务端已撤销但侧栏仍显示登录态的窗口。
            access_expires_at: now_secs() + 3600,
            session_expires_at: now_secs() + 86400,
            username: "alice".into(),
            display_name: "Alice".into(),
            user_id: 7,
        }
    }

    /// 服务端判定会话不可恢复后，status() 必须**同帧**报未登录：UI 的校验轮
    /// （auth_refresh 失败 → authStatus）就靠这一帧把侧栏翻成未登录，而不是
    /// 等 keeper 的下一轮清理或 60s 轮询。
    #[test]
    fn terminal_session_flips_status_to_signed_out_immediately() {
        let state = AuthState::with_base_url("http://127.0.0.1:1");
        state.store(Some(live_session()));
        assert!(state.status().signed_in, "fixture must start signed in");

        state.mark_session_dead();
        let s = state.status();
        assert!(
            !s.signed_in,
            "dead session must report signed_out in the same frame"
        );
        assert_eq!(s.username, "", "dead session must not leak the username");
        assert!(
            !state.is_signed_in(),
            "in-memory snapshot must be cleared too"
        );
    }

    /// dead 标记只对「被判定不可恢复的那一份会话」负责：随后的成功登录
    /// （store(Some)）必须解除标记，否则用户重新登录仍被压成未登录。
    #[test]
    fn a_successful_login_clears_the_dead_flag() {
        let state = AuthState::with_base_url("http://127.0.0.1:1");
        state.store(Some(live_session()));
        state.mark_session_dead();
        assert!(!state.status().signed_in);

        state.store(Some(live_session()));
        assert!(
            state.status().signed_in,
            "a fresh session must lift the dead flag"
        );
    }

    /// 判定口径护栏：只有服务端明确的四类会话死亡码才算 terminal；网络/
    /// 限流/5xx/Origin 配置错误一律不算——误判会在网络抖动时把用户登出。
    #[test]
    fn terminal_error_codes_are_exactly_the_server_session_death_set() {
        for code in [
            "AUTH_SESSION_REVOKED",
            "AUTH_UNAUTHORIZED",
            "AUTH_TOKEN_EXPIRED",
            "AUTH_SESSION_MISMATCH",
        ] {
            assert!(
                is_session_terminal_error(&format!("Unauthorized [{}]", code)),
                "{code} must be terminal"
            );
        }
        for benign in [
            "无法连接后台: tcp connect error",
            "后台返回 HTTP 503",
            "后台返回 HTTP 429 [AUTH_RATE_LIMITED]",
            "origin forbidden [AUTH_ORIGIN_FORBIDDEN]",
            "后台刷新未返回访问令牌",
        ] {
            assert!(
                !is_session_terminal_error(benign),
                "{benign} must NOT clear the local session"
            );
        }
    }
}
