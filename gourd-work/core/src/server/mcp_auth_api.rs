//! server::mcp_auth_api — 连接器认证（MCP connector auth）的 6 个 axum handler。
//!
//! 安全边界（务必保持）：**凭据只落本机 `<home>/.gwork/mcp-credentials.json`，
//! 不进 settings.json，不返回 token 值**。本模块对 `settings.json` 只有只读访问，
//! 其中 `mcpServers[name]` 仅保存非密钥的认证声明（`authType` 与令牌弹窗文案）。
//! 静态 token 与 OAuth token 一律交给 `crate::mcp::auth::CredentialVault`；
//! 所有响应都只报告「有没有凭据」，绝不携带凭据值、`Authorization` 头值或
//! 密钥派生信息，也绝不把用户输入的 token 写回 settings.json。
//!
//! | Method | Path                                      | 用途 |
//! |--------|-------------------------------------------|------|
//! | GET    | `/web/settings/mcp/auth/state?name=`      | 认证声明 + 是否已有凭据 |
//! | POST   | `/web/settings/mcp/auth/start`            | 启动 OAuth，返回浏览器 URL |
//! | GET    | `/web/settings/mcp/auth/status?name=`     | 轮询授权会话 |
//! | POST   | `/web/settings/mcp/auth/cancel`           | 取消授权会话 |
//! | POST   | `/web/settings/mcp/auth/token`            | 保存静态 token 到本机凭据库 |
//! | POST   | `/web/settings/mcp/auth/clear`            | 清除该服务器的全部凭据 |
//!
//! 响应统一为 `Json<serde_json::Value>`，成功 `{ok:true, ...}`、失败
//! `{ok:false, error:"..."}`；不使用 HTTP 4xx/5xx 表达业务失败，与既有
//! settings 面板的 ajax 取值方式保持一致。

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::AppState;
use crate::mcp::auth::{AuthKind, AuthPhase, AuthSpec, StaticToken};
use crate::mcp::oauth::CredentialStore;
use crate::mcp::McpServerConfig;

// ─── Query / body shapes ─────────────────────────────────────────────────────

/// `GET` 端点共用的 `?name=` 查询参数。
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct NameQuery {
    pub name: String,
}

/// `POST` 端点共用的 `{"name": ...}` 请求体。
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct NameBody {
    pub name: String,
}

/// `/auth/token` 的请求体。`token` 只在本次请求的内存中存在，落盘目标是
/// 本机凭据库，settings.json 与所有响应都不含它。
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct TokenBody {
    pub name: String,
    pub token: String,
}

// ─── Pure helpers ───────────────────────────────────────────────────────────

/// 只读地取出 `settings.json` 里的 `mcpServers[name]`。
///
/// 与 `settings_api::read_settings_key` 等价的读取策略（含 BOM 剥离、缺失/损坏
/// 文件一律视为「无此连接器」），但刻意实现在本文件内：该文件由主代理并行维护，
/// 其 `read_settings_key` 是私有的，且本模块不需要任何写入路径。
async fn read_mcp_entry(name: &str) -> Option<Value> {
    let path = crate::config::Settings::gwork_home().join("settings.json");
    let text = tokio::fs::read_to_string(&path).await.ok()?;
    let trimmed = crate::config::strip_bom(&text).trim();
    if trimmed.is_empty() {
        return None;
    }
    let root: Value = serde_json::from_str(trimmed).ok()?;
    root.get("mcpServers")?.as_object()?.get(name).cloned()
}

/// 把一条 settings 记录解析成 `McpServerConfig`（带 `#[serde(default)]`）。
///
/// 只用于取 `url` 与交给 `AuthManager::start` 的连接配置；未知字段被 serde
/// 忽略，解析失败退化为默认值而不是让整个端点 500。
fn config_of(entry: &Value) -> McpServerConfig {
    serde_json::from_value::<McpServerConfig>(entry.clone()).unwrap_or_default()
}

/// `AuthSpec::from_entry` 的键名兼容层。
///
/// settings.json 里的声明是 camelCase（`authType` / `tokenLabel` /
/// `tokenHelpUrl` / ...），且可能嵌套在 `auth` 对象里，也可能是扁平的旧写法；
/// 而 `AuthSpec` 是普通 serde 结构体，字段命名策略由 `mcp::auth` 决定
/// （snake_case、camelCase、或逐字段 `alias` 都可能出现，该文件正由主代理并行维护）。
/// 因此这里构造两份**各自只含一种命名**的视图分别交给 `from_entry`，再把结果
/// 逐字段合并（非空者优先）：既能在任何命名策略下读出声明，又不会因同一视图里
/// 同时出现主名与 alias 而触发 serde 的 duplicate field 错误。
/// 优先顺序与 `from_entry` 一致：嵌套 `auth` 对象优先，外层扁平键仅作补充。
fn auth_spec_for(entry: &Value) -> AuthSpec {
    /// (camelCase, snake_case)
    const FIELDS: &[(&str, &str)] = &[
        ("authType", "auth_type"),
        ("tokenLabel", "token_label"),
        ("tokenHelpUrl", "token_help_url"),
        ("tokenHelpText", "token_help_text"),
        ("tokenHeader", "token_header"),
        ("tokenPrefix", "token_prefix"),
        ("clientId", "client_id"),
        ("authDeviceFlow", "auth_device_flow"),
        ("authQrModal", "auth_qr_modal"),
        (
            "deviceAuthorizationEndpoint",
            "device_authorization_endpoint",
        ),
        ("devicePollIntervalSecs", "device_poll_interval_secs"),
    ];

    let source = entry.get("auth").filter(|v| v.is_object()).unwrap_or(entry);
    let mut camel = serde_json::Map::new();
    let mut snake = serde_json::Map::new();
    for (c, s) in FIELDS {
        let Some(v) = source
            .get(*c)
            .or_else(|| source.get(*s))
            .or_else(|| entry.get(*c))
            .or_else(|| entry.get(*s))
            .cloned()
        else {
            continue;
        };
        camel.insert((*c).to_string(), v.clone());
        snake.insert((*s).to_string(), v);
    }
    // `scopes` 单独成第三个视图：一旦它的类型不合法（例如上游给了字符串），
    // serde 只会让这一个视图退化为默认值，不会连累 authType / 弹窗文案。
    let mut scopes_only = serde_json::Map::new();
    if let Some(v) = source
        .get("scopes")
        .or_else(|| entry.get("scopes"))
        .cloned()
    {
        scopes_only.insert("scopes".to_string(), v);
    }

    let from_camel = AuthSpec::from_entry(&Value::Object(camel));
    let from_snake = AuthSpec::from_entry(&Value::Object(snake));
    let from_scopes = AuthSpec::from_entry(&Value::Object(scopes_only));
    merge_specs(from_snake, from_camel, from_scopes.scopes)
}

/// 逐字段取「非空者优先」。用 `Default` + 赋值而非结构体字面量，
/// 上游给 `AuthSpec` 增字段时不会让本文件编译失败。
fn merge_specs(primary: AuthSpec, fallback: AuthSpec, scopes: Vec<String>) -> AuthSpec {
    fn pick(a: String, b: String) -> String {
        if a.trim().is_empty() {
            b
        } else {
            a
        }
    }
    let mut out = AuthSpec::default();
    out.auth_type = pick(primary.auth_type, fallback.auth_type);
    out.token_label = pick(primary.token_label, fallback.token_label);
    out.token_help_url = pick(primary.token_help_url, fallback.token_help_url);
    out.token_help_text = pick(primary.token_help_text, fallback.token_help_text);
    out.token_header = pick(primary.token_header, fallback.token_header);
    out.token_prefix = pick(primary.token_prefix, fallback.token_prefix);
    out.client_id = pick(primary.client_id, fallback.client_id);
    out.scopes = if primary.scopes.is_empty() {
        if fallback.scopes.is_empty() {
            scopes
        } else {
            fallback.scopes
        }
    } else {
        primary.scopes
    };
    out.auth_device_flow = primary.auth_device_flow || fallback.auth_device_flow;
    out.auth_qr_modal = primary.auth_qr_modal || fallback.auth_qr_modal;
    out.device_authorization_endpoint = pick(
        primary.device_authorization_endpoint,
        fallback.device_authorization_endpoint,
    );
    out.device_poll_interval_secs = if primary.device_poll_interval_secs > 0 {
        primary.device_poll_interval_secs
    } else {
        fallback.device_poll_interval_secs
    };
    out
}

/// `AuthPhase` 的 wire 名称。显式 match 而不是 `serde_json::to_value`：前端
/// (`app-mcp-auth.js`) 硬编码比较 `done` / `failed` / `cancelled` / `idle`，
/// 这里自己锁定 snake_case，上游 serde 策略的变化不会悄悄改掉线上契约。
fn phase_value(phase: AuthPhase) -> Value {
    match phase {
        AuthPhase::Preparing => json!("preparing"),
        AuthPhase::WaitingForBrowser => json!("waiting_for_browser"),
        AuthPhase::Exchanging => json!("exchanging"),
        AuthPhase::Done => json!("done"),
        AuthPhase::Failed => json!("failed"),
        AuthPhase::Cancelled => json!("cancelled"),
    }
}

/// 当前 epoch 秒，写入 `StaticToken::stored_at`。
fn now_epoch_secs() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 授权完成后立即重连该连接器。
///
/// 为什么必须有这一步：授权成功只是把凭据写进了本机凭据库，而**连接对象里
/// 缓存的 Authorization 头是连接建立时解析的**（`http_post_body` 只在
/// `auth_kind == Oauth` 时才逐请求重读凭据库；静态 token 与「连接期已快照的
/// 头」都不会自动更新）。不重连的话，卡片会一直停在授权前那次必然 401 留下的
/// `failed` + 红色 `last_error`，用户看到的是「已登录但连接失败」——正是这次
/// 报障的现象。
///
/// 读 entry 的写法与 `settings_api::sync_engine_outcome` 同源（`entry_to_config`
/// → `state.mcp.connect_one(name, &cfg)`）；失败只 `tracing::warn!`，**不改变
/// 任何 API 响应形状**——授权本身已经成功，重连是尽力而为的后续动作。
async fn reconnect_after_authorization(state: &Arc<AppState>, name: &str) {
    let Some(entry) = read_mcp_entry(name).await else {
        // 授权期间用户删掉了该连接器：没有可连的东西，不是错误。
        tracing::debug!(server = %name, "授权完成后未找到 settings 条目，跳过重连");
        return;
    };
    let config = config_of(&entry);
    if !config.enabled {
        tracing::debug!(server = %name, "连接器处于禁用状态，授权后不自动重连");
        return;
    }
    match state.mcp.connect_one(name, &config).await {
        Ok(tools) => tracing::info!(server = %name, tools, "授权完成后已自动重连"),
        Err(e) => tracing::warn!(
            server = %name,
            error = %e,
            "授权完成后自动重连失败（凭据已保存，可稍后手动重连）"
        ),
    }
}

/// `/auth/state` 成功响应的唯一构造器：`connected` 与 `needsAuth` 的规则
/// 只在这里定义一次，便于纯函数测试断言形状。
///
/// `credential_usable` 与 `has_credential` 的区别是这次修复的核心：
/// `has_oauth` 只判「键存在」，一个已过期 / 被吊销 / 无 refresh token / resource
/// 不匹配的凭据同样会让 `connected` 显示「已连接」——用户截图里「已登录却报
/// 连接失败」正是这个假象。因此新增 `credentialUsable` 表达「现在真的能用」，
/// 并让 `needsAuth` 以「**无可用凭据**」为准。`connected` 保持原语义不变，
/// 不破坏前端既有分支。
#[allow(clippy::too_many_arguments)]
fn state_payload(
    name: &str,
    auth_type: &str,
    has_credential: bool,
    credential_usable: bool,
    label: &str,
    help_url: &str,
    help_text: &str,
    phase: Value,
    error: Option<String>,
    device_flow: bool,
    qr_modal: bool,
) -> Value {
    json!({
        "ok": true,
        "name": name,
        "authType": auth_type,
        "connected": has_credential,
        "needsAuth": auth_type != "none" && !credential_usable,
        "hasCredential": has_credential,
        "credentialUsable": credential_usable,
        "label": label,
        "helpUrl": help_url,
        "helpText": help_text,
        "phase": phase,
        "error": error,
        // Non-secret presentation metadata for the two WorkBuddy-style flows.
        "authDeviceFlow": device_flow,
        "authQrModal": qr_modal,
    })
}

fn ok_payload() -> Value {
    json!({"ok": true})
}

fn error_payload(message: impl Into<String>) -> Value {
    json!({"ok": false, "error": message.into()})
}

// ─── Handlers ───────────────────────────────────────────────────────────────

/// `GET /web/settings/mcp/auth/state?name=` — 认证声明 + 凭据存在性。
///
/// `hasCredential` = 本机凭据库里存在该 URL 的 OAuth 凭据或静态 token；
/// `connected` 按约定简化为与 `hasCredential` 相同（保持原语义，不破坏前端）；
/// `credentialUsable` = 凭据**现在真的能用**（OAuth 未过期**或**可静默续期，且 resource 匹配）；
/// `needsAuth` 以「无可用凭据」为准 —— 旧的 `connected == has_oauth` 会让一个
/// 过期/被吊销/ resource 不匹配的凭据显示「已连接」，正是「已登录却连接失败」的
/// 假象来源。`phase` / `error` 在此固定为 `idle` / `null`：
/// 授权会话的状态由 `/auth/status` 独占轮询，避免本端点消费掉
/// `AuthManager::status` 的终态结果（Done/Failed/Cancelled）。
pub async fn mcp_auth_state(
    State(state): State<Arc<AppState>>,
    Query(q): Query<NameQuery>,
) -> Json<Value> {
    let name = q.name.trim().to_string();
    let Some(entry) = read_mcp_entry(&name).await else {
        return Json(error_payload("connector not found"));
    };

    let spec = auth_spec_for(&entry);
    let config = config_of(&entry);
    let url = config.url.trim();
    let vault = state.mcp_auth.vault();
    let has_credential =
        !url.is_empty() && (vault.has_oauth(url).await || vault.get_static(url).await.is_some());

    // 「可用」比「存在」严格，但**不是**「未过期」：access_token 过期而带 refresh
    // token 的凭据是 OAuth 常态，请求路径会在 401 时自动续期，不需要用户重授权。
    // 判据只有一处：`CredentialVault::has_usable_credential`（与安装接口同源）。
    let credential_usable = !url.is_empty() && vault.has_usable_credential(url).await;

    Json(state_payload(
        &name,
        spec.kind().as_str(),
        has_credential,
        credential_usable,
        &spec.token_label,
        &spec.token_help_url,
        &spec.token_help_text,
        json!("idle"),
        None,
        spec.auth_device_flow,
        spec.auth_qr_modal,
    ))
}

/// `POST /web/settings/mcp/auth/device/start` — RFC 8628 Device Flow.
///
/// Only for connectors declaring `authDeviceFlow: true`. Unlike `/auth/start`
/// it returns `userCode` + `verificationUri` (no system browser); the UI shows
/// a QR/code modal and the background task polls the token endpoint itself.
pub async fn mcp_auth_device_start(
    State(state): State<Arc<AppState>>,
    Json(body): Json<NameBody>,
) -> Json<Value> {
    let name = body.name.trim().to_string();
    let Some(entry) = read_mcp_entry(&name).await else {
        return Json(error_payload("connector not found"));
    };
    let spec = auth_spec_for(&entry);
    if spec.kind() != AuthKind::Oauth || !spec.auth_device_flow {
        return Json(error_payload(
            "connector does not declare authDeviceFlow with authType=oauth",
        ));
    }
    let config = config_of(&entry);
    // Honour the user's 「MCP 重试次数」 setting (default 3) as the
    // transient-failure budget for device polling, rather than hardcoding a
    // second number that would silently diverge from a knob the user can see
    // and change on the general settings page.
    //
    // Clamped here even though the settings-update path already clamps to
    // [1,10]: `Settings` deserialized straight from disk is **not** clamped
    // (see `web_tool_keys_use_java_wire_names_and_safe_defaults`), so a
    // hand-edited settings.json could otherwise ask for thousands of retries.
    // Same defence-in-depth as `web_retry::RetryPolicy::from_settings`, which
    // re-clamps at its own consumption point for the same reason.
    let transient_budget = state.settings.read().await.general.mcp_retries.clamp(1, 10);
    match state
        .mcp_auth
        .start_device(&name, &config, &spec, transient_budget)
        .await
    {
        Ok(s) => {
            // Device Flow 同样在后台轮询换 token；新凭据落盘后必须重连。
            if !config.url.trim().is_empty() {
                if let Some(generation) = state.mcp_auth.generation_of(&name).await {
                    spawn_reconnect_after_authorization(
                        state.clone(),
                        name.clone(),
                        config.url.trim().to_string(),
                        // 设备码有效期由 AS 决定（可达一小时），这里给足观察窗口。
                        s.expires_in.unwrap_or(600).max(600),
                        generation,
                    );
                }
            }
            Json(json!({
                "ok": true,
                "phase": "waiting_for_browser",
                "userCode": s.user_code,
                "verificationUri": s.verification_uri,
                "expiresIn": s.expires_in,
            }))
        }
        Err(e) => Json(error_payload(e.to_string())),
    }
}

/// 授权后台任务完成后自动重连该连接器（浏览器 OAuth / Device Flow 共用）。
///
/// 为什么不能直接挂在 `AuthManager::start` 的 Done 分支上：那个后台任务在
/// `mcp::auth` 内部（`finish` 写终态），本文件只能从 API 层观察。**绝不能**用
/// `AuthManager::status()` 去轮询——它一旦读到终态就会把会话从表里删掉，而前端
/// 正在用同一个端点轮询；谁先轮到谁消费，另一个就永远等不到 `done`（前端会
/// 一直空转到超时）。所以这里读的是 `AuthManager::outcome_of` 那份**独立留档**。
///
/// 【为什么判据不能是凭据库】早期实现用 `stored_at > baseline` 猜「新凭据落盘」，
/// 但 `with_tokens` 在**后台刷新**时同样覆写 `stored_at`（oauth.rs），授权期间
/// 恰好发生一次刷新就会被误判成「授权已完成」并提前重连；重新授权后若仍拿到旧
/// token 也会被误判成功。授权流程自己写的终态才是唯一权威信号。
///
/// 失败只 `tracing::warn!`，不改变任何 API 响应形状。
fn spawn_reconnect_after_authorization(
    state: Arc<AppState>,
    name: String,
    url: String,
    timeout_secs: u64,
    generation: u64,
) {
    tokio::spawn(async move {
        // 换 token 那一步发生在回调之后，给它留出余量。
        let deadline = tokio::time::Instant::now()
            + std::time::Duration::from_secs(timeout_secs.saturating_add(60));
        loop {
            if tokio::time::Instant::now() >= deadline {
                tracing::warn!(
                    server = %name,
                    "授权会话超时前未结束，跳过自动重连（用户可手动重连）"
                );
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(700)).await;
            match state.mcp_auth.outcome_of(&name, generation).await {
                // 授权失败 / 被取消：重连只会再拿一次必然 401 的红色状态。
                Some(false) => {
                    tracing::warn!(
                        server = %name,
                        "授权未成功（失败或被取消），跳过自动重连（用户可手动重连）"
                    );
                    return;
                }
                Some(true) => {}
                // 还没结束，或这一轮已被同名的新流程顶掉（代号对不上）。
                None => continue,
            }
            // 终态说成功，仍要确认凭据真的可用且属于本连接器：流程返回 Ok 只保证
            // 换到了 token，不保证它没在落盘后立刻过期。
            let vault = crate::mcp::auth::CredentialVault::clone(state.mcp_auth.vault());
            let Ok(Some(cred)) = vault.load(&url).await else {
                tracing::warn!(server = %name, "授权成功但读不到凭据，跳过自动重连");
                return;
            };
            let now = crate::mcp::oauth::Clock::system().now();
            if !(cred.is_valid(now) && cred.matches_resource(&url)) {
                tracing::warn!(server = %name, "授权成功但凭据不可用或不属于本连接器，跳过自动重连");
                return;
            }
            reconnect_after_authorization(&state, &name).await;
            return;
        }
    });
}

/// `POST /web/settings/mcp/auth/start` — 仅对 `authType: oauth` 启动浏览器授权。
///
/// 成功时立即返回 `authorizationUrl`（会话在后台继续完成回调与换 token）；
/// token 型连接器必须使用 `/auth/token`。
pub async fn mcp_auth_start(
    State(state): State<Arc<AppState>>,
    Json(body): Json<NameBody>,
) -> Json<Value> {
    let name = body.name.trim().to_string();
    let Some(entry) = read_mcp_entry(&name).await else {
        return Json(error_payload("connector not found"));
    };

    let spec = auth_spec_for(&entry);
    match spec.kind() {
        AuthKind::Oauth => {
            let config = config_of(&entry);
            let timeout_secs = crate::mcp::auth::AuthManager::auth_timeout_secs(&config);
            match state.mcp_auth.start(&name, &config, &spec).await {
                Ok(authorization_url) => {
                    // 授权成功后必须重连，否则卡片停在授权前那次必然 401 的红色状态。
                    // 代号按名字取（不是全局计数器）：全局计数器在这里读会被并发的另一个
                    // 连接器启动串走，观察者就会一直等一个不属于自己的终态。
                    if !config.url.trim().is_empty() {
                        if let Some(generation) = state.mcp_auth.generation_of(&name).await {
                            spawn_reconnect_after_authorization(
                                state.clone(),
                                name.clone(),
                                config.url.trim().to_string(),
                                timeout_secs,
                                generation,
                            );
                        }
                    }
                    Json(json!({
                        "ok": true,
                        "phase": "waiting_for_browser",
                        "authorizationUrl": authorization_url,
                        // The backend's actual callback budget (60..=600s, user
                        // configurable). The UI aligns its polling deadline to it
                        // instead of a hardcoded 5-minute cap that could fire
                        // while the backend was still legitimately waiting.
                        "timeoutSecs": timeout_secs,
                    }))
                }
                Err(e) => Json(error_payload(e.to_string())),
            }
        }
        AuthKind::Token => Json(error_payload("use /auth/token")),
        AuthKind::None => Json(error_payload("connector does not require authorization")),
    }
}

/// `GET /web/settings/mcp/auth/status?name=` — 轮询授权会话。
///
/// 无会话返回 `phase:"idle"`；有会话返回 snake_case 的阶段、浏览器 URL、
/// 错误信息与会话名。终态由 `AuthManager::status` 在本次轮询后清理。
pub async fn mcp_auth_status(
    State(state): State<Arc<AppState>>,
    Query(q): Query<NameQuery>,
) -> Json<Value> {
    let name = q.name.trim().to_string();
    match state.mcp_auth.status(&name).await {
        None => Json(json!({"ok": true, "phase": "idle"})),
        Some(s) => Json(json!({
            "ok": true,
            "phase": phase_value(s.phase),
            "authorizationUrl": s.authorization_url,
            "userCode": s.user_code,
            "verificationUri": s.verification_uri,
            "expiresIn": s.expires_in,
            "error": s.error,
            "name": s.name,
        })),
    }
}

/// `POST /web/settings/mcp/auth/cancel` — 取消在途授权会话。
pub async fn mcp_auth_cancel(
    State(state): State<Arc<AppState>>,
    Json(body): Json<NameBody>,
) -> Json<Value> {
    let cancelled = state.mcp_auth.cancel(body.name.trim()).await;
    Json(json!({"ok": cancelled}))
}

/// `POST /web/settings/mcp/auth/token` — 保存静态 token 到本机凭据库。
///
/// 校验顺序：token 非空 → 连接器存在 → 声明为 `authType: token` → URL 非空。
/// 只写 `CredentialVault`（键由服务器 URL 规范化），不写 settings.json，
/// 成功响应只有 `{ok:true}`。
pub async fn mcp_auth_token(
    State(state): State<Arc<AppState>>,
    Json(body): Json<TokenBody>,
) -> Json<Value> {
    let name = body.name.trim().to_string();
    // 落库的值必须 trim：请求路径用 `format!("{}{}", prefix, value)` 拼头，
    // 首尾空白会发出 `Bearer   xxx  ` 这种非法头值，服务端必然 401，而用户
    // 看到的却是「Token 被拒绝」——与真正的过期/吊销无法区分。校验用 trim 后的
    // 值、落库也用同一个值，两处口径一致（前端虽已 trim，接口直连/其它调用方
    // 不保证）。
    let token = body.token.trim().to_string();
    if token.is_empty() {
        return Json(error_payload("token is required"));
    }
    let Some(entry) = read_mcp_entry(&name).await else {
        return Json(error_payload("connector not found"));
    };

    let spec = auth_spec_for(&entry);
    if spec.kind() != AuthKind::Token {
        return Json(error_payload("connector is not authType=token"));
    }
    let config = config_of(&entry);
    if config.url.trim().is_empty() {
        return Json(error_payload("connector has no URL"));
    }

    let stored = StaticToken {
        value: token,
        header: spec.header_name(),
        prefix: spec.prefix(),
        stored_at: now_epoch_secs(),
    };
    match state.mcp_auth.vault().set_static(&config.url, stored).await {
        Ok(()) => {
            // 静态 token 落库后必须重连：连接对象里的 Authorization 头是连接建立
            // 时解析的，不会因为凭据库多了条记录而自动更新。不重连的话卡片会一直
            // 停在保存前那次必然 401 的红色状态（正是本次报障的现象）。
            // 失败只记日志，响应形状不变（token 确实已保存）。
            reconnect_after_authorization(&state, &name).await;
            Json(ok_payload())
        }
        Err(e) => Json(error_payload(e.to_string())),
    }
}

/// `POST /web/settings/mcp/auth/clear` — 清除该连接器的 OAuth 与静态凭据。
///
/// 清除成功后立即断开该服务器的活动连接：连接对象里缓存着已解析的
/// Authorization 头，只删文件不断连接的话，「登出」后的每次工具调用仍会
/// 把旧 token 发出去，直到下次重连——对被盗 token 场景这是实际安全问题。
/// 用 `forget_server`（连配置一起忘）而非 `disconnect_one`：后者保留配置，
/// `call_tool` 的自动重建会让刚登出的服务器在下一次工具调用时复活。
/// 用户重新授权后由保存/开关路径重新 connect。
pub async fn mcp_auth_clear(
    State(state): State<Arc<AppState>>,
    Json(body): Json<NameBody>,
) -> Json<Value> {
    let name = body.name.trim().to_string();
    let Some(entry) = read_mcp_entry(&name).await else {
        return Json(error_payload("connector not found"));
    };
    let config = config_of(&entry);
    match state.mcp_auth.vault().clear_all(&config.url).await {
        Ok(()) => {
            state.mcp.forget_server(&name).await;
            Json(ok_payload())
        }
        Err(e) => Json(error_payload(e.to_string())),
    }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_spec_for_reads_nested_camel_case_and_flat_legacy_declarations() {
        let nested = json!({
            "type": "streamable",
            "url": "https://mcp.example/mcp",
            "auth": {
                "authType": "token",
                "tokenLabel": "D&B Access Token",
                "tokenHelpUrl": "https://example.com/token",
                "tokenHelpText": "only stored locally",
                "tokenHeader": "X-Api-Key",
                "tokenPrefix": "none",
                "clientId": "client-1",
                "scopes": ["mcp.read"]
            }
        });
        let spec = auth_spec_for(&nested);
        assert_eq!(spec.kind(), AuthKind::Token);
        assert_eq!(spec.token_label, "D&B Access Token");
        assert_eq!(spec.token_help_url, "https://example.com/token");
        assert_eq!(spec.token_help_text, "only stored locally");
        assert_eq!(spec.header_name(), "X-Api-Key");
        assert_eq!(spec.prefix(), "");
        assert_eq!(spec.client_id, "client-1");
        assert_eq!(spec.scopes, vec!["mcp.read".to_string()]);

        let flat = json!({"authType": "oauth", "tokenLabel": "Login"});
        assert_eq!(auth_spec_for(&flat).kind(), AuthKind::Oauth);
        assert_eq!(auth_spec_for(&flat).token_label, "Login");

        // 嵌套声明优先于外层扁平的旧拼写。
        let mixed = json!({
            "authType": "token",
            "auth": {"authType": "oauth"}
        });
        assert_eq!(auth_spec_for(&mixed).kind(), AuthKind::Oauth);

        let legacy = json!({"type": "stdio", "command": "npx"});
        assert_eq!(auth_spec_for(&legacy).kind(), AuthKind::None);
        assert_eq!(auth_spec_for(&legacy).header_name(), "Authorization");
        assert_eq!(auth_spec_for(&legacy).prefix(), "Bearer ");
    }

    #[test]
    fn static_token_serialization_is_exact_and_no_response_exposes_the_secret() {
        let stored = StaticToken {
            value: "s3cr3t".to_string(),
            header: "Authorization".to_string(),
            prefix: "Bearer ".to_string(),
            stored_at: 1,
        };
        let serialized = serde_json::to_value(&stored).unwrap();
        let mut keys: Vec<&str> = serialized
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort();
        assert_eq!(keys, vec!["header", "prefix", "stored_at", "value"]);

        // 凭据库里的记录确实持有值；但任何 HTTP 响应都不能持有它。
        assert_eq!(serialized["value"], json!("s3cr3t"));
        let responses = vec![
            ok_payload(),
            error_payload("bad request"),
            state_payload(
                "svc",
                "token",
                true,
                true,
                "Access Token",
                "https://example.com/token",
                "local only",
                json!("idle"),
                None,
                false,
                false,
            ),
            json!({"ok": true, "phase": "waiting_for_browser", "authorizationUrl": "https://as.example/authorize"}),
            json!({"ok": true, "phase": "idle"}),
            json!({"ok": true, "phase": "done", "authorizationUrl": null, "error": null, "name": "svc"}),
        ];
        for response in &responses {
            let rendered = serde_json::to_string(response).unwrap();
            assert!(
                !rendered.contains("s3cr3t"),
                "response leaked the token: {rendered}"
            );
            assert!(
                response.get("token").is_none(),
                "response has a token field"
            );
            assert!(
                response.get("value").is_none(),
                "response has a value field"
            );
            assert!(response.get("authorization").is_none());
        }

        let body: TokenBody =
            serde_json::from_value(json!({"name": "svc", "token": "s3cr3t"})).unwrap();
        assert_eq!(body.name, "svc");
        assert_eq!(body.token, "s3cr3t");
    }

    #[test]
    fn state_payload_shape_and_flags_are_stable() {
        let payload = state_payload(
            "dnb",
            "oauth",
            false,
            false,
            "Token",
            "https://help",
            "local",
            json!("idle"),
            None,
            true,  // authDeviceFlow
            false, // authQrModal
        );
        let mut keys: Vec<&str> = payload
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            vec![
                "authDeviceFlow",
                "authQrModal",
                "authType",
                "connected",
                "credentialUsable",
                "error",
                "hasCredential",
                "helpText",
                "helpUrl",
                "label",
                "name",
                "needsAuth",
                "ok",
                "phase",
            ]
        );
        assert_eq!(payload["ok"], json!(true));
        assert_eq!(payload["name"], json!("dnb"));
        assert_eq!(payload["authType"], json!("oauth"));
        assert_eq!(payload["connected"], json!(false));
        assert_eq!(payload["needsAuth"], json!(true));
        assert_eq!(payload["hasCredential"], json!(false));
        assert_eq!(payload["credentialUsable"], json!(false));
        assert_eq!(payload["label"], json!("Token"));
        assert_eq!(payload["helpUrl"], json!("https://help"));
        assert_eq!(payload["helpText"], json!("local"));
        assert_eq!(payload["phase"], json!("idle"));
        assert!(payload["error"].is_null());
        assert_eq!(payload["authDeviceFlow"], json!(true));
        assert_eq!(payload["authQrModal"], json!(false));

        let with_credential = state_payload(
            "dnb",
            "token",
            true,
            true,
            "",
            "",
            "",
            json!("idle"),
            None,
            false,
            false,
        );
        assert_eq!(with_credential["connected"], json!(true));
        assert_eq!(with_credential["hasCredential"], json!(true));
        assert_eq!(with_credential["needsAuth"], json!(false));

        let none_kind = state_payload(
            "stdio",
            "none",
            false,
            false,
            "",
            "",
            "",
            json!("idle"),
            None,
            false,
            false,
        );
        assert_eq!(none_kind["needsAuth"], json!(false));

        let failed = state_payload(
            "dnb",
            "oauth",
            false,
            false,
            "",
            "",
            "",
            json!("failed"),
            Some("denied".into()),
            false,
            true,
        );
        assert_eq!(failed["phase"], json!("failed"));
        assert_eq!(failed["error"], json!("denied"));
        assert_eq!(failed["authQrModal"], json!(true));
    }

    /// 「已连接」语义收紧：凭据**存在但不可用**（过期 / 被吊销 / resource 不匹配）
    /// 时 `connected` 保持原语义（不破坏前端），但 `needsAuth` 必须为真、
    /// `credentialUsable` 必须为假 —— 用户截图里「已登录却报连接失败」的假象就来自
    /// 旧的 `connected == has_oauth`。
    #[test]
    fn state_payload_needs_auth_follows_usability_not_presence() {
        // 凭据在、但已过期/被拒：前端必须被告知「还需要授权」。
        let stale = state_payload(
            "tencent-docs",
            "oauth",
            true,  // hasCredential：键存在
            false, // credentialUsable：已过期或 resource 不匹配
            "",
            "",
            "",
            json!("idle"),
            None,
            false,
            false,
        );
        assert_eq!(
            stale["connected"],
            json!(true),
            "connected 原语义不变，不破坏前端"
        );
        assert_eq!(stale["hasCredential"], json!(true));
        assert_eq!(stale["credentialUsable"], json!(false));
        assert_eq!(stale["needsAuth"], json!(true), "无可用凭据必须 needsAuth");

        // 可用 → 不需要授权。
        let usable = state_payload(
            "dnb",
            "oauth",
            true,
            true,
            "",
            "",
            "",
            json!("idle"),
            None,
            false,
            false,
        );
        assert_eq!(usable["credentialUsable"], json!(true));
        assert_eq!(usable["needsAuth"], json!(false));

        // authType=none 永远不需要授权（与旧行为一致）。
        let none = state_payload(
            "s",
            "none",
            true,
            false,
            "",
            "",
            "",
            json!("idle"),
            None,
            false,
            false,
        );
        assert_eq!(
            none["needsAuth"],
            json!(false),
            "none 不得因为凭据不可用而要求授权"
        );
    }

    /// 授权完成后必须触发重连的**接线钉子**。
    ///
    /// 纯函数测不出「忘了调重连」：这里直接断言三个入口都真的接上了
    /// `reconnect_after_authorization` / `spawn_reconnect_after_authorization`，
    /// 且响应形状没有因此改变（重连失败只记日志）。
    #[test]
    fn authorization_success_paths_wire_an_automatic_reconnect() {
        let src = include_str!("mcp_auth_api.rs");

        let start = src
            .split("pub async fn mcp_auth_start")
            .nth(1)
            .expect("mcp_auth_start 必须存在")
            .split("\npub async fn ")
            .next()
            .unwrap()
            .to_string();
        assert!(
            start.contains("spawn_reconnect_after_authorization"),
            "/auth/start 授权成功后必须挂自动重连，否则卡片停在授权前的红色状态"
        );

        let device = src
            .split("pub async fn mcp_auth_device_start")
            .nth(1)
            .expect("mcp_auth_device_start 必须存在")
            .split("\npub async fn ")
            .next()
            .unwrap()
            .to_string();
        assert!(
            device.contains("spawn_reconnect_after_authorization"),
            "Device Flow 授权成功后同样必须重连"
        );

        let token = src
            .split("pub async fn mcp_auth_token")
            .nth(1)
            .expect("mcp_auth_token 必须存在")
            .split("\npub async fn ")
            .next()
            .unwrap()
            .to_string();
        assert!(
            token.contains("reconnect_after_authorization(&state, &name)"),
            "静态 token 保存成功后必须重连：连接对象里的头是连接建立时解析的"
        );
        assert!(
            token.contains("Json(ok_payload())"),
            "重连失败不得改变 /auth/token 的响应形状"
        );
        // 落库必须用 trim 后的值，且校验与落库用同一个变量。
        assert!(
            token.contains("let token = body.token.trim().to_string();"),
            "/auth/token 必须先把 token trim 成独立变量"
        );
        assert!(
            token.contains("value: token,"),
            "落库必须用 trim 后的 token：未 trim 的值会发出 `Bearer   xxx  ` 这种非法头值，\
             服务端必然 401，而用户看到的是「Token 被拒绝」——与真正的过期/吊销无法区分"
        );
        assert!(
            !token.contains("value: body.token"),
            "不得落库未 trim 的原始值（前端虽已 trim，接口直连/其它调用方不保证）"
        );

        // 重连必须真的走 settings → config → connect_one 这条与
        // settings_api::sync_engine_outcome 同源的链路，而不是另造一套。
        let reconnect = src
            .split("async fn reconnect_after_authorization")
            .nth(1)
            .expect("reconnect_after_authorization 必须存在")
            .split("\n/// ")
            .next()
            .unwrap()
            .to_string();
        assert!(
            reconnect.contains("read_mcp_entry(name)"),
            "必须从 settings 读 entry"
        );
        assert!(
            reconnect.contains("config_of(&entry)"),
            "必须解析成 McpServerConfig"
        );
        assert!(
            reconnect.contains("state.mcp.connect_one(name, &config)"),
            "必须复用 settings_api 同源的 connect_one"
        );
        assert!(reconnect.contains("tracing::warn!"), "失败只记日志");
    }

    #[test]
    fn phase_values_are_snake_case_strings_and_envelopes_are_exact() {
        assert_eq!(phase_value(AuthPhase::Preparing), json!("preparing"));
        assert_eq!(
            phase_value(AuthPhase::WaitingForBrowser),
            json!("waiting_for_browser")
        );
        assert_eq!(phase_value(AuthPhase::Exchanging), json!("exchanging"));
        assert_eq!(phase_value(AuthPhase::Done), json!("done"));
        assert_eq!(phase_value(AuthPhase::Failed), json!("failed"));
        assert_eq!(phase_value(AuthPhase::Cancelled), json!("cancelled"));

        let ok = ok_payload();
        assert_eq!(ok.as_object().unwrap().len(), 1);
        assert_eq!(ok["ok"], json!(true));
        let err = error_payload("boom");
        assert_eq!(err.as_object().unwrap().len(), 2);
        assert_eq!(err["ok"], json!(false));
        assert_eq!(err["error"], json!("boom"));
    }

    #[test]
    fn config_of_is_pure_and_defaults_missing_fields() {
        let entry = json!({
            "type": "streamable",
            "url": "https://mcp.example/mcp",
            "auth": {"authType": "oauth"}
        });
        let cfg = config_of(&entry);
        assert_eq!(cfg.url, "https://mcp.example/mcp");
        assert_eq!(cfg.kind, "streamable");
        // 缺省即启用：settings 里没写 enabled 的连接器仍应连线。
        assert!(cfg.enabled);
        assert!(cfg.args.is_empty());

        // 记录不是对象时退化为默认值，而不是让端点 500。
        let broken = config_of(&json!("not an object"));
        assert_eq!(broken.url, "");
        assert!(broken.headers.is_empty());

        // 扁平声明里的 scopes 也要能读到（交给 OAuth scope 协商）。
        let flat = json!({"authType": "token", "scopes": ["mcp.read", "mcp.write"]});
        let spec = auth_spec_for(&flat);
        assert_eq!(spec.kind(), AuthKind::Token);
        assert_eq!(
            spec.scopes,
            vec!["mcp.read".to_string(), "mcp.write".to_string()]
        );
    }

    /// Device Flow 的瞬时故障重试预算必须取自设置页的「MCP 重试次数」
    /// (`general.mcpRetries`)，而不是在认证模块里另写一个常量。
    ///
    /// 这条是**接线钉子**：`start_device` 需要完整的 `AppState` 才能真跑，
    /// 所以这里钉住三件必须同时成立的事——
    /// ① 端点确实从 settings 读 `mcp_retries`；
    /// ② 读到的值确实传进了 `start_device`（而不是读了不用）；
    /// ③ 消费点做了 clamp，防止手改 settings.json 绕过设置页的 [1,10] 限制。
    ///
    /// 纯文本断言是脆弱的（改排版就红），所以只钉最小必要片段；预算的
    /// 算术行为由 `mcp::oauth` 的 `device_poll_*` / `back_off_poll_interval`
    /// 行为测试保证。
    #[test]
    fn device_start_reads_its_retry_budget_from_the_mcp_retries_setting() {
        let src = include_str!("mcp_auth_api.rs");
        let handler = src
            .split("pub async fn mcp_auth_device_start")
            .nth(1)
            .expect("mcp_auth_device_start 必须存在");
        let body = handler.split("\npub async fn ").next().unwrap_or(handler);

        assert!(
            body.contains("general.mcp_retries"),
            "device start 必须从设置项 general.mcp_retries 读取重试预算，\
             不得在认证模块里另写常量（会与用户在设置页看到的「MCP 重试次数」漂移）"
        );
        assert!(
            body.contains(".clamp(1, 10)"),
            "消费点必须 clamp：Settings 直接从磁盘反序列化时不做 clamp，\
             手改 settings.json 写 mcpRetries:9999 就会重试近万次"
        );
        assert!(
            body.contains("start_device(&name, &config, &spec, transient_budget)"),
            "读到的预算必须真正传给 start_device；只读不用等于没接线"
        );

        // 对端：认证模块的签名必须接收这个预算，否则接线是假的。
        let auth_src = include_str!("../mcp/auth.rs");
        assert!(
            auth_src.contains("transient_budget: u32"),
            "AuthManager::start_device 必须接收 transient_budget 参数"
        );
        assert!(
            !auth_src.contains("MAX_CONSECUTIVE_TRANSIENT"),
            "认证模块不得再自带硬编码的重试上限常量：预算必须来自设置项"
        );
    }
}
