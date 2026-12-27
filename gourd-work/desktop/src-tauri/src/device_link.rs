//! device_link — 设备中转：登录后经 WSS 常连官方后台，把同账号手机的请求
//! 转发给本地内核，并把内核响应与流帧回传（契约：.gwork/mobile-link/PROTOCOL.md）。
//!
//! ## 拓扑
//! ```text
//! 手机 ──WS──> 官方后台 ──WS(/api/gwork/device/link)──> 本模块 ──HTTP──> 127.0.0.1:<kernel_port>
//!                │                                        └──WS(/web/gate?sessionId=)──> 内核流帧
//!                └─ frame 信封广播给同账号同设备的所有移动连接
//! ```
//!
//! ## 关键纪律
//! - 后台是无状态转发器：本模块只做「信封 ⇄ 内核 HTTP/WS」的机械翻译，
//!   不理解业务帧；path 白名单由后台强制（§2.1），设备侧再校验一次纵深防御。
//! - 转发一律打 `127.0.0.1:<port>`，带内核 Basic Auth（若配置）；不透传
//!   移动端任何头（除 percent-encode 后的 `X-Session-Cwd`，§5）。
//! - token 只走 query（§0/§5）；日志绝不打印 token / 含 token 的 URL。
//! - 连接循环复用 core 的 `Backoff`（纯状态机、可单测）；401 先强制 refresh
//!   再重试；会话终结错误停止（auth keeper 也会兜底 stop）。
//! - 每 25s 应用层 `{"type":"ping"}`，60s 无帧判死重连（§2.4）；协议层
//!   Ping 由 tungstenite 自动回 Pong，这里也显式处理以防库行为差异。
//! - gate 订阅按 sessionId 一条内核 WS，`done`/`error` 帧后保留 60s 再关
//!   （迟续帧，§2.3）；后台重连后清空订阅表，移动端靠 replay 补帧。
//!
//! ## 生命周期
//! `start(app)` 幂等（进程级 OnceLock<Mutex<Option<Handle>>>）：
//! auth_login / auth_register 命令尾部、restore() 成功后调用；
//! `stop()`：auth_logout、keeper 判定会话终结、本模块自身拿到终结错误。
//! - 启动任务先等 `AppState.kernel_ready`（内核健康探针通过才转发）；
//!   backend_ready watch 只作快速唤醒，atomic 轮询兜底，避免广播丢失时卡死。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

use gourd_work_core::link_ws::Backoff;
use gourd_work_core::link_ws::{WsMsg, WsPair, WsTransport};

// ─── 常量（契约值）───────────────────────────────────────────────────────────

/// §2.4：设备每 25s 发应用层 ping。
const PING_INTERVAL: Duration = Duration::from_secs(25);
/// §2.4：60s 未收到任何帧判死重连。
const FRAME_DEAD_TIMEOUT: Duration = Duration::from_secs(60);
/// §2.2：内核请求 30s 超时回 502 信封。
const KERNEL_REQ_TIMEOUT: Duration = Duration::from_secs(30);
/// §2.3：done/error 帧后保留 gate 订阅 60s（迟续帧）。
const GATE_LINGER: Duration = Duration::from_secs(60);
/// WS 握手超时（与 core transport 同口径）。
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// gate 断线后的重连间隔（订阅存续期内）。
const GATE_RETRY_INTERVAL: Duration = Duration::from_secs(2);
/// 重连退避：1s 起 ×2 封顶 60s。
const BACKOFF_BASE: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(60);

/// §2.1 path 白名单（后台强制校验；设备侧再校验一次，防旧版/被改写的后台）。
const ALLOWED_PATHS: &[&str] = &[
    "/web/chat/meta",
    "/web/chat/sessions",
    "/web/chat/messages",
    "/web/chat/replay",
    "/web/chat/input",
    "/web/chat/interrupt",
    // v1.3：后台任务面板行级「终止」。与 interrupt（取消整轮 run）不同，只取消
    // 单个 bg-xxxx / task-xxxx 的子 token；内核按 owner 会话校验归属（403），
    // 这里的 sessionId 即转发上下文的会话，移动端无法替别的会话杀任务。
    "/web/chat/bg/kill",
    "/web/chat/models",
    "/web/chat/models/select",
    "/web/chat/thinking/select",
    "/web/chat/context/select",
    "/web/chat/access/select",
    "/web/chat/todos",
    "/web/chat/pendingQuestion",
    "/web/chat/sessions/delete",
    "/web/chat/sessions/rename",
    "/web/chat/projects",
    // v1.1：技能/连接器选择器与附件缩略图回显。刻意不含 attachment/upload——
    // multipart 过不了字符串信封，移动端附件走 /web/chat/input 内联 base64。
    "/web/chat/mcp/select",
    "/web/chat/attachment/meta",
    // 电脑控制（Computer Use）会话级开关。内核侧路由早已存在
    // （`POST /web/chat/computer/select`，与 mcp/access 同一套 form + 归属口径），
    // 但此前不在白名单里 —— 移动端即使做出开关，请求也会在设备侧被这道闸门 403，
    // 表现为「手机上根本选不了电脑控制」。
    //
    // 放行口径：与 `/web/chat/access/select` 同级 —— 账号 token 即授权凭据，
    // 能力范围不超过桌面端输入框下方那个开关本身（会话级布尔、内核 fail-closed
    // 解析、关闭时释放所有按住的键鼠并清截图注册表）。这里放行的**只有开关**，
    // 没有任何能直接驱动键鼠的端点：截图与输入注入只能由内核的工具调用发起，
    // 且仍然受 `ToolGate::computer_allowed` 双端门控。
    "/web/chat/computer/select",
    // v1.2：会话产物流（移动端「全部产物」弹层与桌面任务监控「产出」区同源）。
    // changes/session 是只读的跨 run 合并清单；filer/read 用于产物文本详情预览。
    // 刻意不含 changes/undo/*、changes/reapply/*、filer/write：移动端不提供任何
    // 改写产物的入口；也刻意不含 filer/raw——它是字节流端点（Java `ctx.output(bytes)`，
    // 二进制过不了字符串信封），且 `resolveForRaw` 允许 50MB，放行只有流量与内存风险，
    // 而移动端详情对图片走「请在桌面端查看」（见 app-artifact-sheet.openDetail）。
    // filer/read 另受 ROOT_SCOPED_PATHS 的 root 闸门约束（见 query_root_of/root_scope_allowed）。
    "/web/chat/changes/session",
    "/web/chat/filer/read",
    "/web/settings/skills/installed",
    "/web/settings/mcp/servers",
    // ── 定时任务（Scheduled）────────────────────────────────────────────────────
    // 任务本身是全局的（持久化在 workspace/.gwork/sessions/global-scheduled-tasks.json），
    // sessionId 仅作内核合法性校验；移动端取当前活跃会话 id 传入（无会话时用固定
    // 占位 id，只创建/操作「无绑定」的全局任务——list_all 对无绑定任务不按会话过滤）。
    // 2026-12-13：移动端「新建定时任务」上线，放行 scheduled/add。
    // 2026-12-20：用户报障「移动端定时任务不能编辑和启用」—— 移动端卡片 ⋯ 菜单只有
    // 「立即执行 / 运行记录 / 删除」；scheduled/toggle 早就放行却没人调（死代码），
    // scheduled/update 则两头都不在：设备侧白名单刻意不含它，移动端也没有封装。
    // 现已补齐：卡片菜单加「编辑 / 启用·停用」，编辑走 /web/chat/scheduled/update。
    // 放行口径与 scheduled/add 同级：账号 token 即授权凭据，任务仍是全局任务；
    // 字段由内核 ScheduledUpdateForm 全量显式校验（非法值 400，不静默丢弃）。
    "/web/chat/scheduled/list",
    "/web/chat/scheduled/add",
    "/web/chat/scheduled/update",
    "/web/chat/scheduled/toggle",
    "/web/chat/scheduled/remove",
    "/web/chat/scheduled/trigger",
    // 2026-12-17：内核把「一次执行的运行记录」从 `lastResult` 单句升级成
    // history 索引 + run 详情两个端点（桌面端右栏「运行记录」）。移动端定时任务页
    // 要展示执行记录、点开看这次跑的是哪条指令/答复/工具步骤，必须经过这两条；
    // 不放行的话移动端请求在设备侧就 403，根本到不了内核。
    // 两者都是按 taskId/runId 读 `.gwork/scheduled/<taskId>/` 下的只读 JSON：
    // 内核 `scheduled_api::run` 先校验 taskId 存在性（防 `taskId=..` 穿越），runId 又经
    // `sanitize_run_id` 净化，因此不需要 ROOT_SCOPED_PATHS 的 root 闸门。
    "/web/chat/scheduled/history",
    "/web/chat/scheduled/run",
    // ── 技能市场（发现页）──────────────────────────────────────────────────
    // 市场类 GET 都是只读代理（内核代抓上游，移动端不直连外网市场）。
    "/web/settings/skills/markets",
    "/web/settings/skills/proxy",
    "/web/settings/skills/detail",
    "/web/settings/skills/categories",
    // icon 是字节流端点，转发链路只回字符串信封——但转发层是原样透传响应
    // 文本的（resp.text()），图片字节经 UTS 字符串会乱码，移动端技能卡因此
    // 用首字母色块兜底。此处仍放行只读代理语义（无副作用、有 SSRF 门禁：
    // fetch_icon 逐跳校验非私网地址），为将来移动端接图留口。
    "/web/settings/skills/icon",
    // 安装/卸载/启停是写操作，但语义与桌面端「技能管理」一致（装到全局
    // ~/.gwork/skills，不触任意路径）；放行口径 = 移动端具备与桌面端同级的
    // 技能管理能力，账号 token 即授权凭据。
    "/web/settings/skills/install",
    "/web/settings/skills/uninstall",
    "/web/settings/skills/toggle",
    // ── 连接器市场（发现页）────────────────────────────────────────────────
    "/web/settings/mcp/market/servers",
    "/web/settings/mcp/market/detail",
    "/web/settings/mcp/market/categories",
    "/web/settings/mcp/market/install",
    // CLI 形态连接器（企微/钉钉/飞书）：列表 + 启停。刻意不含 connect/auth/*：
    // 扫码授权是桌面端原生流程，移动端只展示状态与启停。
    "/web/settings/mcp/cli/list",
    "/web/settings/mcp/cli/toggle",
    // 已安装 MCP 的删除/启停（发现页「已安装」卡的操作位）。add/update 不放行：
    // 新增一律走市场 install（带目录元数据），手填命令行的入口留给桌面端。
    "/web/settings/mcp/servers/toggle",
    "/web/settings/mcp/servers/remove",
    // ── 连接器授权配置（移动端「连接器详情 → 授权」）─────────────────────────
    // 语义 = 桌面端「连接器设置 → 授权」同一套能力（authType=token 填接口令牌 /
    // authType=oauth 起浏览器或设备码授权 / 清除凭据）。凭据只落**桌面端**的本机
    // 凭据库 `<home>/.gwork/mcp-credentials.json`，不进 settings.json，任何响应都
    // 不回传 token 值（见 server/mcp_auth_api.rs 顶部安全边界）。放行口径与
    // skills/install、mcp/market/install 一致：账号 token 即授权凭据，移动端具备
    // 与桌面端同级的连接器授权能力。
    "/web/settings/mcp/auth/state",
    "/web/settings/mcp/auth/start",
    "/web/settings/mcp/auth/device/start",
    "/web/settings/mcp/auth/status",
    "/web/settings/mcp/auth/cancel",
    "/web/settings/mcp/auth/token",
    "/web/settings/mcp/auth/clear",
];

/// 需要额外校验 `root` 查询参数的路径（在 ALLOWED_PATHS 之外的第二道闸门）。
///
/// **Why this exists**：内核 `filer/read` 的契约是「`path` 必须落在 `root` 之内」，
/// 而 `root` 本身**由调用方任意给出**（`FileService.resolveRoot` 只做
/// `toAbsolutePath().normalize()`，不做注册校验；Rust `effective_root` 只要求绝对路径）。
/// 也就是说 `root=C:\Users\me&path=.ssh/id_rsa` 能读到任意文件。桌面端可以直接这样做
/// 是因为请求就发在用户自己的本机环回口上；但一旦这条路径进了设备链路白名单，
/// 任何持有效移动端 token 的调用方（或被改写的后台）就获得了**远程任意文件读取**。
/// 设备侧因此要求：`root` 要么为空（→ 内核自身 workspace），要么等于
/// `projects.json` 里注册过的项目根——与移动端 UI 的唯一来源（/web/chat/projects）同口径。
const ROOT_SCOPED_PATHS: &[&str] = &[
    "/web/chat/filer/read",
    "/web/chat/filer/raw",
    "/web/chat/changes/session",
];

/// 从 query 串里取 `root` 参数（percent-decode 后 trim）。无该键返回 None。
///
/// 注意 `root=`（空值）与「没有 root 键」都表示「用内核自身 workspace」，两者都放行；
/// 只有非空值才进注册校验。
pub(crate) fn query_root_of(query: &str) -> Option<String> {
    for pair in query.trim_start_matches('?').split('&') {
        let mut kv = pair.splitn(2, '=');
        if kv.next() == Some("root") {
            let raw = kv.next().unwrap_or("");
            return Some(percent_decode(raw).trim().to_string());
        }
    }
    None
}

/// 路径归一化比较（`normalize_path` 消掉 `.`/`..`/相对前缀，Windows 再忽略大小写与尾分隔符）。
fn same_root_path(a: &str, b: &str) -> bool {
    let norm = |s: &str| {
        let n = gourd_work_core::projects::normalize_path(std::path::Path::new(s));
        let n = n
            .to_string_lossy()
            .trim_end_matches(['/', '\\'])
            .to_string();
        if cfg!(windows) {
            n.to_lowercase()
        } else {
            n
        }
    };
    norm(a) == norm(b)
}

/// root 闸门：空 → 放行（内核 workspace）；非空 → 必须是 `projects.json` 注册的项目根。
///
/// **性能取舍**：`load_projects()` 每次都读一遍 `projects.json`（几 KB 的小文件）。
/// 这里刻意不缓存：注册表随时会被桌面端增删项目，缓存就得处理失效，而这条路径
/// 只由用户主动点产物卡片/打开弹层触发（不是轮询、不是每帧），一次小文件同步读
/// 的代价远小于「用了过期白名单把合法根拒掉」或「放过已移除的根」的风险。
/// 若将来这里被改成高频调用，再引入带 mtime 校验的缓存。
pub(crate) fn root_scope_allowed(root: &str) -> bool {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return true;
    }
    gourd_work_core::projects::load_projects()
        .iter()
        .any(|p| !p.path.trim().is_empty() && same_root_path(&p.path, trimmed))
}

// ─── 信封（§2）───────────────────────────────────────────────────────────────

/// 后台 → 设备的请求信封（§2.1）。`from` 只作路由标识，设备侧不回传。
#[derive(Debug, Clone, serde::Deserialize)]
pub(crate) struct ReqEnvelope {
    #[serde(rename = "reqId", default)]
    pub req_id: String,
    #[serde(default)]
    pub method: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub body: String,
    #[serde(rename = "contentType", default)]
    pub content_type: String,
    /// v1.4 §2.2：发起方**声明**自己能解压 `bodyGz`。
    ///
    /// 【为什么必须是显式声明】压缩是 opt-in 的：老版本移动端只认 `res.body`，
    /// 若设备端无条件把 body 换成 `bodyGz`，旧手机会拿到空 body 而整条链路
    /// 「成功但没数据」。因此只有带 `acceptGz: true` 的请求才可能被压缩应答，
    /// 其余一律按老契约原样回明文 body（默认 false = 旧行为，零影响）。
    #[serde(rename = "acceptGz", default)]
    pub accept_gz: bool,
}

/// 设备 → 后台的 HTTP 响应信封（§2.2）。
///
/// v1.4：可选的 `bodyGz` —— gzip 压缩后的 `body` 的标准 base64。**成对出现**：
/// `bodyGz` 存在时 `body` 恒为空串，移动端解压后即得原 body；不存在时 `body`
/// 即原 body（v1 行为）。`skip_serializing_if` 保证未压缩时线上形态与 v1 逐字节相同，
/// 后台（纯字节转发）与旧移动端都看不到任何差异。
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub(crate) struct ResEnvelope {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "reqId")]
    pub req_id: String,
    pub status: u16,
    pub body: String,
    #[serde(rename = "bodyGz", default, skip_serializing_if = "Option::is_none")]
    pub body_gz: Option<String>,
}

impl ResEnvelope {
    pub fn new(req_id: impl Into<String>, status: u16, body: impl Into<String>) -> Self {
        Self {
            kind: "res".into(),
            req_id: req_id.into(),
            status,
            body: body.into(),
            body_gz: None,
        }
    }
}

/// v1.4 §2.2：响应体超过该字节数才压缩。
///
/// 【为什么不无脑全压】小响应（如 `{"code":200,"data":{"sessionId":"work-1"}}`）
/// gzip 头部本身要 18+ 字节，再叠一层 base64 的 33% 膨胀，压缩后只会**更大**，
/// 还白付一次解压 CPU。实测真实流 gzip L1 约 11x，阈值取 4KB：低于它压缩收益
/// 基本被固定开销吃掉，高于它才是纯赚。
pub(crate) const GZ_MIN_BODY_BYTES: usize = 4 * 1024;

/// 纯计算部分：压出 base64；`None` = 不该压/压不动/压完没变小。
///
/// 拆出来是为了让 async 侧只把**字节串**搬进 blocking 池，`ResEnvelope` 本身留在
/// 调用方手里 —— `spawn_blocking` 的 `JoinError`（runtime 关闭/任务被取消）就只会
/// 丢掉一次压缩，绝不会连带丢掉这次响应的 `reqId`/`status`/明文 body。
fn gzip_base64(body: &str) -> Option<String> {
    use base64::Engine as _;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;

    let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(body.as_bytes()).ok()?;
    let gz = enc.finish().ok()?;
    // gzip 头 10B + CRC/长度 8B + deflate 块，base64 再 ×4/3：只有在明显变小
    // 时才值得切到压缩形态。
    if gz.len() * 4 >= body.len() * 3 {
        return None;
    }
    Some(base64::engine::general_purpose::STANDARD.encode(&gz))
}

/// 同步入口（单测/无 runtime 场景）：等价于 `maybe_compress_body(...).await`。
pub(crate) fn maybe_compress_body_blocking(res: ResEnvelope, accept_gz: bool) -> ResEnvelope {
    if !accept_gz || res.body.len() < GZ_MIN_BODY_BYTES {
        return res;
    }
    match gzip_base64(&res.body) {
        Some(b64) => ResEnvelope {
            body: String::new(),
            body_gz: Some(b64),
            ..res
        },
        None => res,
    }
}

/// async 侧入口：把压缩放到 blocking 池，绝不占用 tokio worker。
///
/// 失败（`spawn_blocking` 被取消 / runtime 关闭 / 压缩出错）一律**退回明文**，
/// 而不是让这次请求彻底没有响应 —— 明文 body 旧手机也能正常解析，压缩只是优化项。
pub(crate) async fn maybe_compress_body(res: ResEnvelope, accept_gz: bool) -> ResEnvelope {
    if !accept_gz || res.body.len() < GZ_MIN_BODY_BYTES {
        return res;
    }
    let body = res.body.clone();
    match tokio::task::spawn_blocking(move || gzip_base64(&body)).await {
        Ok(Some(b64)) => ResEnvelope {
            body: String::new(),
            body_gz: Some(b64),
            ..res
        },
        // Ok(None) = 压不动/没变小；Err = blocking 任务没跑成。两者都是「按 v1 原样回」。
        _ => res,
    }
}

/// §2.2：内核不可达/超时的固定 502 信封。
pub(crate) fn kernel_unreachable_res(req_id: &str) -> ResEnvelope {
    ResEnvelope::new(
        req_id,
        502,
        r#"{"code":502,"description":"kernel unreachable"}"#,
    )
}

/// §2.1 白名单外的请求直接拒（res status=403），不转发（§5）。
fn forbidden_res(req_id: &str) -> ResEnvelope {
    ResEnvelope::new(
        req_id,
        403,
        r#"{"code":403,"description":"path not allowed"}"#,
    )
}

/// 后台 → 设备的入站信封分类。未知类型忽略（向前兼容）。
#[derive(Debug)]
pub(crate) enum Incoming {
    Req(ReqEnvelope),
    Ping,
    Pong,
    Other,
}

pub(crate) fn parse_incoming(text: &str) -> Incoming {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(text) else {
        return Incoming::Other;
    };
    match v.get("type").and_then(|t| t.as_str()) {
        Some("req") => match serde_json::from_value::<ReqEnvelope>(v) {
            // reqId/path 缺失的畸形 req 不受理（无法回 res / 无法路由）。
            Ok(r) if !r.req_id.is_empty() && !r.path.is_empty() => Incoming::Req(r),
            _ => Incoming::Other,
        },
        Some("ping") => Incoming::Ping,
        Some("pong") => Incoming::Pong,
        _ => Incoming::Other,
    }
}

/// §2.3：把内核 gate 的每一帧原文包进 frame 信封。
pub(crate) fn frame_envelope(session_id: &str, payload: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "type": "frame", "sessionId": session_id, "payload": payload })
}

/// §3.5：会话列表变更提示帧的类型名（内核 `server::SESSION_LIST_CHANGED`）。
/// 内核在新建/改名/删除会话与项目注册表变化时，经 `*` 通道（会话无关订阅）广播。
pub(crate) const SESSION_LIST_CHANGED: &str = "session_list_changed";

/// 任务收尾通知帧的类型名（内核 `protocol::TASK_FINISHED`）。一次 run 到终态时经
/// `*` 通道广播，移动端据此在后台/非当前会话时弹系统通知栏。
/// 【为什么必须走这条通道】`done` 帧只发给订阅了该会话的客户端；手机不在该会话
/// 页面时根本没订阅，这就是「任务完成后状态栏没有通知」的真因。
pub(crate) const TASK_FINISHED: &str = "session_task_finished";

/// `*` 通道的帧是否需要下发移动端。只有列表变更提示与任务收尾通知；`filer_change`
/// 等其余系统级广播移动端没有消费者，透传只会白耗手机流量与解析。
pub(crate) fn is_session_list_hint(payload: &serde_json::Value) -> bool {
    matches!(
        payload.get("type").and_then(|t| t.as_str()),
        Some(SESSION_LIST_CHANGED) | Some(TASK_FINISHED)
    )
}

/// §3.5：列表变更提示帧的移动端信封。`sessionId` 可为空（项目注册表变化
/// 不属于任何会话），移动端按 `type` 分发，不按 sessionId 订阅。
/// 任务收尾通知帧复用同一信封：带 sessionId 但同样按 `type` 分发——移动端不
/// 订阅该会话也要能收到，这正是它与 `done` 的区别。
pub(crate) fn list_hint_envelope(payload: &serde_json::Value) -> serde_json::Value {
    let sid = payload
        .get("sessionId")
        .and_then(|s| s.as_str())
        .unwrap_or("");
    frame_envelope(sid, payload.clone())
}

/// §4：`POST /web/chat/input` 成功响应 `data:{sessionId}`；忙时 `data:"busy"`
/// （字符串，不订阅）。请求自带 sessionId 时由调用方另行 ensure。
pub(crate) fn input_session_from_res(body: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    if v.get("code").and_then(|c| c.as_u64()) != Some(200) {
        return None;
    }
    let sid = v.get("data")?.get("sessionId")?.as_str()?.trim();
    if sid.is_empty() || !valid_session_id(sid) {
        return None;
    }
    Some(sid.to_string())
}

/// query 串里的 sessionId（percent-decode 后 trim）。无该键返回 None。
///
/// 【为什么 GET 也要取 · 2026-11-24 用户报障「移动端看运行中任务一直卡住不动」】
/// 移动端打开会话走 `GET /web/chat/replay?sessionId=…`（body 恒空），旧实现只认
/// POST body 里的 sessionId → 手机查看他端（PC）发起的运行中任务时，gate 订阅
/// 从未建立，内核流帧（含 done/error）一帧都到不了手机：占位永久「思考中」。
/// 白名单内的会话级 GET（replay/messages/pendingQuestion 等）同样要 ensure。
pub(crate) fn query_session_of(query: &str) -> Option<String> {
    for pair in query.trim_start_matches('?').split('&') {
        let mut kv = pair.splitn(2, '=');
        if kv.next() == Some("sessionId") {
            let raw = kv.next().unwrap_or("");
            let sid = percent_decode(raw).trim().to_string();
            if !sid.is_empty() && valid_session_id(&sid) {
                return Some(sid);
            }
            return None;
        }
    }
    None
}

/// 请求体里自带的 sessionId（续聊场景：input/interrupt 等都带）。
fn session_from_req_body(req: &ReqEnvelope) -> Option<String> {
    if req.content_type.contains("json") {
        let v: serde_json::Value = serde_json::from_str(&req.body).ok()?;
        let sid = v.get("sessionId")?.as_str()?.trim();
        if !sid.is_empty() && valid_session_id(sid) {
            return Some(sid.to_string());
        }
        return None;
    }
    // form：sessionId=...&runId=...
    for pair in req.body.split('&') {
        let mut kv = pair.splitn(2, '=');
        if kv.next() == Some("sessionId") {
            let raw = kv.next().unwrap_or("");
            let sid = percent_decode(raw).trim().to_string();
            if !sid.is_empty() && valid_session_id(&sid) {
                return Some(sid);
            }
        }
    }
    None
}

/// sessionId 合法性（与内核 SessionStore::is_valid_id 同口径的保守子集）。
fn valid_session_id(sid: &str) -> bool {
    !sid.is_empty()
        && sid.len() <= 128
        && !sid.contains("..")
        && !sid.contains('/')
        && !sid.contains('\\')
        && !sid.chars().any(|c| c.is_control() || c.is_whitespace())
}

// ─── percent 编解码（手写 UTF-8，与内核 server/mod.rs::percent_decode 互逆）───

/// RFC 3986 unreserved 之外全部按 UTF-8 字节百分号编码。
/// `X-Session-Cwd` 契约：percent-encoded 绝对路径原文上桥（内核侧解码一次）。
pub(crate) fn percent_encode(s: &str) -> String {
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

/// 与内核一致的宽松解码：非法转义原样透传，'+' 还原为空格（form 兼容）。
pub(crate) fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(h), Some(l)) = (hi, lo) {
                    out.push((h * 16 + l) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

// ─── 设备身份（§1.1）─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub(crate) struct DeviceIdentity {
    #[serde(rename = "deviceId")]
    pub device_id: String,
}

/// 读或建 `<home>/device.json`。写入失败（只读 home 等）仍返回内存 id：
/// 本次连接可用，下次启动会重新生成 —— 可接受的降级，不值得为此拒绝登录。
pub(crate) fn load_or_create_identity_at(path: &std::path::Path) -> DeviceIdentity {
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(id) = serde_json::from_str::<DeviceIdentity>(&raw) {
            if id.device_id.starts_with("dev-") && id.device_id.len() > 4 {
                return id;
            }
        }
    }
    let uuid8: String = uuid::Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .take(8)
        .collect();
    let id = DeviceIdentity {
        device_id: format!("dev-{}", uuid8),
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&id) {
        if let Err(e) = std::fs::write(path, json) {
            warn!(error = %e, "device.json write failed; identity is volatile this run");
        }
    }
    id
}

fn load_or_create_identity() -> DeviceIdentity {
    load_or_create_identity_at(&gourd_work_core::config::Settings::gwork_home().join("device.json"))
}

/// 主机名：env COMPUTERNAME（Windows）/ HOSTNAME（Unix）+ fallback。
/// 不引 hostname crate（任务约束：别引新 crate）。
pub(crate) fn device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "GWork Desktop".to_string())
}

/// §1.1：platform = windows|macos|linux。
pub(crate) fn device_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    }
}

pub(crate) fn app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// 判断 `http://` 之后的 `host[:port][/path]` 是否指向本机回环。
///
/// 明文 `ws://` 只在开发态（内核/后台都在 127.0.0.1）成立；对外部主机必须用
/// https，否则 query 里的会话 token 会在网络上明文传输（见 `link_url`）。
pub(crate) fn is_loopback_host(host_and_rest: &str) -> bool {
    let authority = host_and_rest.split('/').next().unwrap_or("");
    // Strip the port, keeping IPv6 brackets intact: `[::1]:3000` → `[::1]`.
    let host = if let Some(rest) = authority.strip_prefix('[') {
        match rest.split_once(']') {
            Some((inner, _)) => inner,
            None => return false,
        }
    } else {
        authority.split(':').next().unwrap_or("")
    };
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

/// §2：`{base}/api/gwork/device/link?token=..&deviceId=..&name=..&platform=..&appVersion=..`
/// host http→ws / https→wss。
///
/// **明文 `ws://` 只允许回环**：token 走 query（H5 无法设 WS header），若把
/// `http://` 基址无条件下折成 `ws://`，任何自建或经环境变量改成 http 的部署都会
/// 把会话凭据明文发到网络上。开发态 loopback 基址（127.0.0.1/localhost/[::1]）
/// 仍然映射成 `ws://`，其余一律拒绝并要求 https。
pub(crate) fn link_url(
    base: &str,
    token: &str,
    id: &DeviceIdentity,
    name: &str,
    platform: &str,
    version: &str,
) -> Result<String, String> {
    let base = base.trim_end_matches('/');
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{}", rest)
    } else if let Some(rest) = base.strip_prefix("http://") {
        if !is_loopback_host(rest) {
            return Err(format!(
                "refusing plaintext ws:// for non-loopback account base (use https): {}",
                base
            ));
        }
        format!("ws://{}", rest)
    } else {
        return Err(format!("account base has no http(s) scheme: {}", base));
    };
    Ok(format!(
        "{}/api/gwork/device/link?token={}&deviceId={}&name={}&platform={}&appVersion={}",
        ws_base,
        percent_encode(token),
        percent_encode(&id.device_id),
        percent_encode(name),
        percent_encode(platform),
        percent_encode(version),
    ))
}

// ─── 内核 Basic Auth（guard.rs 契约：env 注入优先，其次 settings.json）────────

/// 读本地 settings.json 拿 webAuthUser/webAuthPass（桌面与内核同机同 home）。
/// 解析失败视为无鉴权（与内核「半配置=未启用」口径一致，绝不因此拒绝转发）。
/// `GWORK_WEB_AUTH` 注入优先（远程部署路径，与 guard.rs::BasicAuth::from_env 同源）。
pub(crate) fn kernel_basic_auth() -> Option<(String, String)> {
    if let Ok(raw) = std::env::var("GWORK_WEB_AUTH") {
        if let Some(idx) = raw.trim().find(':') {
            let raw = raw.trim();
            let (u, p) = (&raw[..idx], &raw[idx + 1..]);
            if !u.is_empty() && !p.is_empty() {
                return Some((u.to_string(), p.to_string()));
            }
        }
    }
    let settings = gourd_work_core::config::Settings::load_default().ok()?;
    let user = settings.general.web_auth_user.unwrap_or_default();
    let pass = settings.general.web_auth_pass.unwrap_or_default();
    if user.trim().is_empty() || pass.trim().is_empty() {
        return None;
    }
    Some((user, pass))
}

fn basic_auth_header(auth: &Option<(String, String)>) -> Option<String> {
    use base64::Engine as _;
    auth.as_ref().map(|(u, p)| {
        format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", u, p))
        )
    })
}

// ─── req → 内核请求构造与执行（§2.1/§2.2/§4）─────────────────────────────────

/// 内置连接器 PNG（桌面 UI 资源，移动端不打包）。
///
/// 路径相对本文件：`src-tauri/src/` → `desktop/ui/img/connectors/`。
/// 只收录 PNG：App 端 `<image>` 渲染不了 SVG，那些条目移动端退回字母，不在这里假装能显示。
fn builtin_png(name: &str) -> Option<&'static [u8]> {
    Some(match name {
        "alibaba-mail.png" => include_bytes!("../../ui/img/connectors/alibaba-mail.png"),
        "baidu-netdisk.png" => include_bytes!("../../ui/img/connectors/baidu-netdisk.png"),
        "dingtalk.png" => include_bytes!("../../ui/img/connectors/dingtalk.png"),
        "figma.png" => include_bytes!("../../ui/img/connectors/figma.png"),
        "gmail.png" => include_bytes!("../../ui/img/connectors/gmail.png"),
        "jira.png" => include_bytes!("../../ui/img/connectors/jira.png"),
        "kling-ai-plugin.png" => include_bytes!("../../ui/img/connectors/kling-ai-plugin.png"),
        "lexiang.png" => include_bytes!("../../ui/img/connectors/lexiang.png"),
        "linear.png" => include_bytes!("../../ui/img/connectors/linear.png"),
        "mastergo.png" => include_bytes!("../../ui/img/connectors/mastergo.png"),
        "netease-mail.png" => include_bytes!("../../ui/img/connectors/netease-mail.png"),
        "outlook.png" => include_bytes!("../../ui/img/connectors/outlook.png"),
        "qq-mail.png" => include_bytes!("../../ui/img/connectors/qq-mail.png"),
        "tapd.png" => include_bytes!("../../ui/img/connectors/tapd.png"),
        "teambition.png" => include_bytes!("../../ui/img/connectors/teambition.png"),
        "tencent-docs.png" => include_bytes!("../../ui/img/connectors/tencent-docs.png"),
        "tencent-maps.png" => include_bytes!("../../ui/img/connectors/tencent-maps.png"),
        "tencent-survey.png" => include_bytes!("../../ui/img/connectors/tencent-survey.png"),
        "trello.png" => include_bytes!("../../ui/img/connectors/trello.png"),
        "wecom.png" => include_bytes!("../../ui/img/connectors/wecom.png"),
        _ => return None,
    })
}

/// 从 query 取出 `file`，只接受安全的 PNG 文件名。
///
/// 允许 `wecom.png` 或 `img/connectors/wecom.png`（内核落盘的原样地址）。
/// 含 `..`、反斜杠、多余斜杠、非 png、非 `[a-z0-9.-]` 一律拒绝——这是移动端
/// 经设备链路打过来的字符串，不能当成路径去读盘。
fn builtin_icon_file(query: &str) -> Option<&str> {
    let mut file = "";
    for part in query.split('&') {
        let part = part.trim().trim_start_matches('?');
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        if k == "file" {
            file = v;
            break;
        }
    }
    let file = file.trim();
    if file.is_empty() || file.contains("..") || file.contains('\\') || file.contains('%') {
        return None;
    }
    let name = file.strip_prefix("img/connectors/").unwrap_or(file);
    if name.contains('/') || !name.ends_with(".png") || name.len() > 64 {
        return None;
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
    {
        return None;
    }
    Some(name)
}

/// `GET /web/settings/mcp/builtin-icon?file=wecom.png`
///
/// 桌面进程直接回答，不转内核：内核没有 UI 资源，而图标字节也过不了
/// `resp.text()` 的字符串信封。这里回 JSON + base64，移动端解出来写本地缓存
/// 或直接当 data URI 用。未知文件名 404，不读任意路径。
pub(crate) fn builtin_connector_icon_res(req_id: &str, query: &str) -> ResEnvelope {
    let Some(name) = builtin_icon_file(query) else {
        return ResEnvelope::new(
            req_id,
            404,
            r#"{"code":404,"description":"icon not found"}"#,
        );
    };
    let Some(bytes) = builtin_png(name) else {
        return ResEnvelope::new(
            req_id,
            404,
            r#"{"code":404,"description":"icon not found"}"#,
        );
    };
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    let body = serde_json::json!({
        "code": 200,
        "data": { "mime": "image/png", "b64": b64 }
    });
    ResEnvelope::new(req_id, 200, body.to_string())
}

/// 纯函数：目标 URL。path 已由调用方做白名单校验；query 原样拼接
/// （后台/移动端发来的就是内核要的编码形态，不再二次编码）。
pub(crate) fn kernel_url(origin: &str, req: &ReqEnvelope) -> String {
    let mut url = format!("{}{}", origin.trim_end_matches('/'), req.path);
    if !req.query.is_empty() {
        url.push('?');
        url.push_str(req.query.trim_start_matches('?'));
    }
    url
}

/// 组装并发送一条内核请求，返回 res 信封。30s 超时/不可达 → 502（§2.2）。
/// 抽成独立函数供单测用本地假内核直接击杀（path/query/cwd 头/Basic Auth/超时）。
pub(crate) async fn forward_to_kernel(
    client: &reqwest::Client,
    origin: &str,
    auth: &Option<(String, String)>,
    req: &ReqEnvelope,
) -> ResEnvelope {
    forward_to_kernel_with_timeout(client, origin, auth, req, KERNEL_REQ_TIMEOUT).await
}

/// 同上，超时参数化（单测用短超时验证「超时 → 502」真实路径，不必等 30s）。
pub(crate) async fn forward_to_kernel_with_timeout(
    client: &reqwest::Client,
    origin: &str,
    auth: &Option<(String, String)>,
    req: &ReqEnvelope,
    timeout: Duration,
) -> ResEnvelope {
    if !ALLOWED_PATHS.contains(&req.path.as_str()) {
        return forbidden_res(&req.req_id);
    }
    // 第二道闸门：根目录类端点必须指向已注册项目根（否则等于远程任意文件读取）。
    // query 的 `root` 与 `cwd`（→ X-Session-Cwd 头）都能决定内核的解析根，两者都要过闸；
    // Java 的 resolveChangeRoot 虽然自己对 headerCwd 也做注册校验，但设备侧不能依赖
    // 「另一侧恰好也校验了」——旧版/异构内核未必有那层。
    if ROOT_SCOPED_PATHS.contains(&req.path.as_str()) {
        if let Some(root) = query_root_of(&req.query) {
            if !root_scope_allowed(&root) {
                return forbidden_res(&req.req_id);
            }
        }
        if !root_scope_allowed(&req.cwd) {
            return forbidden_res(&req.req_id);
        }
    }
    let method = match req.method.to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        // §2.1：method 只有 GET/POST。其它一律拒，不猜语义。
        _ => {
            return ResEnvelope::new(
                &req.req_id,
                403,
                r#"{"code":403,"description":"method not allowed"}"#,
            )
        }
    };
    let is_post = method == reqwest::Method::POST;
    let mut builder = client
        .request(method, kernel_url(origin, req))
        .timeout(timeout);
    if !req.cwd.trim().is_empty() {
        // §2.1：cwd 非空 → X-Session-Cwd（percent-encode 后原文上桥）。
        // 不透传移动端任何其它头（§5）。
        builder = builder.header("X-Session-Cwd", percent_encode(req.cwd.trim()));
    }
    if let Some(h) = basic_auth_header(auth) {
        builder = builder.header(reqwest::header::AUTHORIZATION, h);
    }
    if is_post {
        let ct = if req.content_type.trim().is_empty() {
            "application/json"
        } else {
            req.content_type.trim()
        };
        builder = builder
            .header(reqwest::header::CONTENT_TYPE, ct)
            .body(req.body.clone());
    }
    match builder.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            ResEnvelope::new(&req.req_id, status, body)
        }
        Err(e) => {
            warn!(error = %e, path = %req.path, "kernel request failed; replying 502");
            kernel_unreachable_res(&req.req_id)
        }
    }
}

/// 转发用的 HTTP client：loopback 直连（系统代理会吞 127.0.0.1）、禁重定向
/// （内核 API 无 3xx，跟随只会把 Basic Auth 带去别处）、超时按请求给。
fn kernel_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

// ─── 出站扇出表 ─────────────────────────────────────────────────────────────

/// 传输无关的出站 sink 注册表：内核 gate 帧 / 列表提示 / req 响应都经它**扇出**
/// 给当前所有可用传输，而不是绑死「这条后台连接」。
///
/// 语义：一条 gate 订阅对应一个 sessionId，重复 ensure 幂等；
/// 订阅任务持有 sink 表的 `Arc` 克隆，因此**sink 的增减不影响已建订阅**
/// （手机重连后新 sink 自动拿到后续帧，无需重建订阅）。
///
/// 发送失败的 sink 会被就地剔除（对端已死），全部剔除后 `send_all` 返回 false，
/// 调用方据此结束订阅任务。
#[derive(Clone, Default)]
pub(crate) struct PeerSinks {
    inner: Arc<Mutex<Vec<Sink>>>,
    next_id: Arc<std::sync::atomic::AtomicU64>,
}

/// 一条出站通道。`id` 由 `PeerSinks::add` 分配，用于 `remove` 精确摘除
/// （只摘自己，不会误伤其它 sink）。
pub(crate) struct Sink {
    id: u64,
    tx: SinkSender,
}

enum SinkSender {
    Unbounded(tokio::sync::mpsc::UnboundedSender<String>),
    Bounded(tokio::sync::mpsc::Sender<String>),
}

/// `PeerSinks::add` 返回的句柄；Drop 时不自动摘除（摘除是显式的，见 `remove`），
/// 因为 sink 的生命周期由「写任务退出 / peer 断开」决定，不由句柄作用域决定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SinkId(u64);

impl PeerSinks {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 注册一条出站通道。
    pub(crate) fn add(&self, tx: tokio::sync::mpsc::UnboundedSender<String>) -> SinkId {
        let id = self
            .next_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Ok(mut g) = self.inner.lock() {
            g.push(Sink {
                id,
                tx: SinkSender::Unbounded(tx),
            });
        }
        SinkId(id)
    }

    /// 注册一条有界通道；RTC peers 必须使用它防止扇出队列无界增长。
    pub(crate) fn add_bounded(&self, tx: tokio::sync::mpsc::Sender<String>) -> SinkId {
        let id = self
            .next_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Ok(mut g) = self.inner.lock() {
            g.push(Sink {
                id,
                tx: SinkSender::Bounded(tx),
            });
        }
        SinkId(id)
    }

    /// 精确摘除一条通道（幂等：已被剔除则无事发生）。
    pub(crate) fn remove(&self, id: SinkId) {
        if let Ok(mut g) = self.inner.lock() {
            g.retain(|s| s.id != id.0);
        }
    }

    /// 当前存活通道数（单测断言用）。
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.inner.lock().map(|g| g.len()).unwrap_or(0)
    }

    /// 把一条文本扇出给所有存活通道。
    ///
    /// 返回 `false` 表示**已无任何存活通道**（调用方应结束自己的循环）。
    /// 单条 sink 写失败只剔除它自己，不影响其余通道。
    ///
    /// 【有界通道满 ≠ 通道已死】`Bounded` 只在 `Closed` 时才剔除：队列满时丢这一帧
    /// 而已。旧实现用 `try_send(...).is_ok()` 做 retain，一次 `Full` 就把 sink 永久
    /// 摘掉，而 P2P peer 的 sink 由 `run_peer` 注册后**永不重新注册**（SinkGuard 只
    /// 负责 remove），于是 gate 帧/列表提示只要突发两帧，该手机在这条 DataChannel 上
    /// 就永久收不到任何流帧，且完全静默。
    pub(crate) fn send_all(&self, text: &str) -> bool {
        let Ok(mut g) = self.inner.lock() else {
            return false;
        };
        g.retain(|s| match &s.tx {
            SinkSender::Unbounded(tx) => tx.send(text.to_string()).is_ok(),
            SinkSender::Bounded(tx) => !matches!(
                tx.try_send(text.to_string()),
                Err(tokio::sync::mpsc::error::TrySendError::Closed(_))
            ),
        });
        !g.is_empty()
    }
}

// ─── gate 订阅表（§2.3）──────────────────────────────────────────────────────

/// 每条后台连接一份订阅表；连接结束（重连/登出）整表 abort ——
/// 「设备重连后无需恢复订阅，移动端靠 replay 补」（§2.3）。
pub(crate) struct GateSubs {
    map: HashMap<String, tokio::task::JoinHandle<()>>,
}

impl GateSubs {
    fn new() -> Self {
        Self {
            map: HashMap::new(),
        }
    }

    /// 确保 sessionId 的 gate 订阅存在（幂等：已有活跃订阅则不动）。
    fn ensure(
        &mut self,
        session_id: &str,
        kernel_origin: &str,
        auth: &Option<(String, String)>,
        sinks: &PeerSinks,
        cancel: &CancellationToken,
    ) {
        if !valid_session_id(session_id) {
            return;
        }
        if let Some(h) = self.map.get(session_id) {
            if !h.is_finished() {
                return;
            }
            self.map.remove(session_id);
        }
        let url = format!(
            "{}/web/gate?sessionId={}",
            kernel_origin
                .trim_end_matches('/')
                .replace("http://", "ws://")
                .replace("https://", "wss://"),
            percent_encode(session_id)
        );
        let sid = session_id.to_string();
        let auth = auth.clone();
        let sinks = sinks.clone();
        let cancel = cancel.clone();
        let handle = tokio::spawn(async move {
            gate_subscription(url, sid, auth, sinks, cancel).await;
        });
        self.map.insert(session_id.to_string(), handle);
    }

    fn abort_all(&mut self) {
        for (_, h) in self.map.drain() {
            h.abort();
        }
    }
}

impl Drop for GateSubs {
    fn drop(&mut self) {
        self.abort_all();
    }
}

/// 单会话的 gate 订阅循环：连内核 WS，每帧包 frame 信封经共享 sink 发后台；
/// done/error 后保留 60s 再关；期间再来 input 会被 ensure 幂等命中（不重开）。
/// 内核侧断线（如内核重启）在订阅存续期内按 2s 重试。
async fn gate_subscription(
    url: String,
    session_id: String,
    auth: Option<(String, String)>,
    sinks: PeerSinks,
    cancel: CancellationToken,
) {
    let transport = gourd_work_core::link_ws::TungsteniteWs;
    // 内核 Basic Auth 经握手请求头带上（axum 的 guard 对 WS upgrade 同样校验）。
    let auth_header = basic_auth_header(&auth);
    let mut linger_deadline: Option<tokio::time::Instant> = None;
    loop {
        if cancel.is_cancelled() {
            return;
        }
        if let Some(dl) = linger_deadline {
            if tokio::time::Instant::now() >= dl {
                debug!(session = %session_id, "gate subscription linger expired; closing");
                return;
            }
        }
        let connect = async {
            match &auth_header {
                Some(h) => {
                    // 带 Authorization 头的握手：先用 IntoClientRequest 生成
                    // 完整 WS 握手请求（Host/Upgrade/Sec-WebSocket-Key 等），
                    // 再插入 Basic Auth —— 内核 guard 对 WS upgrade 同样校验。
                    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
                    let mut req = url
                        .as_str()
                        .into_client_request()
                        .map_err(|e| anyhow::anyhow!("gate request: {}", e))?;
                    let value = tokio_tungstenite::tungstenite::http::HeaderValue::from_str(h)
                        .map_err(|e| anyhow::anyhow!("gate auth header: {}", e))?;
                    req.headers_mut().insert("Authorization", value);
                    let (stream, _resp) = tokio_tungstenite::connect_async(req)
                        .await
                        .map_err(|e| anyhow::anyhow!("gate connect: {}", e))?;
                    let (sink, source) = stream.split();
                    Ok(WsPair {
                        sink: Box::new(CoreSink(sink)),
                        source: Box::new(CoreSource(source)),
                    })
                }
                None => transport.connect(&url).await,
            }
        };
        let pair = match tokio::time::timeout(WS_CONNECT_TIMEOUT, connect).await {
            Ok(Ok(p)) => p,
            Ok(Err(e)) => {
                debug!(session = %session_id, error = %e, "gate connect failed; retrying");
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = tokio::time::sleep(GATE_RETRY_INTERVAL) => continue,
                }
            }
            Err(_) => {
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = tokio::time::sleep(GATE_RETRY_INTERVAL) => continue,
                }
            }
        };
        let mut source = pair.source;
        // sink 半闲置（内核 gate 只下行），保活由内核/OS 层负责；持有防 half-close。
        let _sink_keepalive = pair.sink;
        loop {
            let wait = match linger_deadline {
                Some(dl) => dl.saturating_duration_since(tokio::time::Instant::now()),
                None => Duration::from_secs(3600),
            };
            let msg = tokio::select! {
                _ = cancel.cancelled() => return,
                m = source.next_msg() => m,
                _ = tokio::time::sleep(wait), if linger_deadline.is_some() => {
                    debug!(session = %session_id, "gate linger expired; closing");
                    return;
                }
            };
            match msg {
                Some(Ok(WsMsg::Text(text))) => {
                    let Ok(payload) = serde_json::from_str::<serde_json::Value>(&text) else {
                        continue; // 内核 gate 每帧一条 JSON 文本；非 JSON 丢弃
                    };
                    let is_terminal_frame = matches!(
                        payload.get("type").and_then(|t| t.as_str()),
                        Some("done") | Some("error")
                    );
                    let envelope = frame_envelope(&session_id, payload);
                    if !sinks.send_all(&envelope.to_string()) {
                        return; // 已无任何存活 sink
                    }
                    if is_terminal_frame {
                        // §2.3：done/error 后保留 60s（迟续帧），再关。
                        linger_deadline = Some(tokio::time::Instant::now() + GATE_LINGER);
                    } else if linger_deadline.is_some() {
                        // 迟续帧期间又来新活动（如续聊）：取消关闭倒计时。
                        linger_deadline = None;
                    }
                }
                Some(Ok(WsMsg::Close)) | None => break,
                Some(Ok(WsMsg::Binary(_))) => continue,
                Some(Err(e)) => {
                    debug!(session = %session_id, error = %e, "gate stream error; reconnecting");
                    break;
                }
            }
        }
        if let Some(dl) = linger_deadline {
            if tokio::time::Instant::now() >= dl {
                return;
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(GATE_RETRY_INTERVAL) => {}
        }
    }
}

// 复用 core transport 的 tungstenite 适配（带自定义握手头时 core 的
// TungsteniteWs::connect 不收 headers，这里薄包一层同构实现）。
type CoreStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct CoreSink(
    futures_util::stream::SplitSink<CoreStream, tokio_tungstenite::tungstenite::Message>,
);

#[async_trait::async_trait]
impl gourd_work_core::link_ws::WsSink for CoreSink {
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

struct CoreSource(futures_util::stream::SplitStream<CoreStream>);

#[async_trait::async_trait]
impl gourd_work_core::link_ws::WsSource for CoreSource {
    async fn next_msg(&mut self) -> Option<anyhow::Result<WsMsg>> {
        use tokio_tungstenite::tungstenite::Message;
        loop {
            match self.0.next().await {
                None => return Some(Ok(WsMsg::Close)),
                Some(Err(e)) => return Some(Err(anyhow::anyhow!(e.to_string()))),
                Some(Ok(Message::Text(t))) => return Some(Ok(WsMsg::Text(t.to_string()))),
                Some(Ok(Message::Binary(b))) => return Some(Ok(WsMsg::Binary(b.to_vec()))),
                Some(Ok(Message::Close(_))) => return Some(Ok(WsMsg::Close)),
                Some(Ok(_)) => continue,
            }
        }
    }
}

// ─── 后台连接循环 ────────────────────────────────────────────────────────────

/// §3.5：会话无关（`*`）通道的常驻订阅——只把列表变更提示帧包信封下发。
///
/// 每条后台连接 spawn 一份，随 cancel 结束。内核侧断线（重启）按 2s 重试，
/// 不做 linger：它不是会话流，没有 done/error 收尾。
async fn list_hint_subscription(
    kernel_origin: &str,
    auth: &Option<(String, String)>,
    sinks: PeerSinks,
    cancel: CancellationToken,
) {
    let url = format!(
        "{}/web/gate",
        kernel_origin
            .trim_end_matches('/')
            .replace("http://", "ws://")
            .replace("https://", "wss://"),
    );
    let auth_header = basic_auth_header(auth);
    loop {
        if cancel.is_cancelled() {
            return;
        }
        let connect = async {
            match &auth_header {
                Some(h) => {
                    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
                    let mut req = url
                        .as_str()
                        .into_client_request()
                        .map_err(|e| anyhow::anyhow!("gate request: {}", e))?;
                    let value = tokio_tungstenite::tungstenite::http::HeaderValue::from_str(h)
                        .map_err(|e| anyhow::anyhow!("gate auth header: {}", e))?;
                    req.headers_mut().insert("Authorization", value);
                    let (stream, _resp) = tokio_tungstenite::connect_async(req)
                        .await
                        .map_err(|e| anyhow::anyhow!("gate connect: {}", e))?;
                    let (sink, source) = stream.split();
                    Ok(WsPair {
                        sink: Box::new(CoreSink(sink)),
                        source: Box::new(CoreSource(source)),
                    })
                }
                None => gourd_work_core::link_ws::TungsteniteWs.connect(&url).await,
            }
        };
        let pair = match tokio::time::timeout(WS_CONNECT_TIMEOUT, connect).await {
            Ok(Ok(p)) => p,
            _ => {
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = tokio::time::sleep(GATE_RETRY_INTERVAL) => continue,
                }
            }
        };
        let mut source = pair.source;
        let _sink_keepalive = pair.sink;
        loop {
            let msg = tokio::select! {
                _ = cancel.cancelled() => return,
                m = source.next_msg() => m,
            };
            match msg {
                Some(Ok(WsMsg::Text(text))) => {
                    let Ok(payload) = serde_json::from_str::<serde_json::Value>(&text) else {
                        continue;
                    };
                    if !is_session_list_hint(&payload) {
                        continue; // filer_change 等：移动端无消费者
                    }
                    let envelope = list_hint_envelope(&payload);
                    if !sinks.send_all(&envelope.to_string()) {
                        return; // 已无任何存活 sink
                    }
                }
                Some(Ok(WsMsg::Close)) | None => break,
                Some(Ok(WsMsg::Binary(_))) => continue,
                Some(Err(_)) => break,
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(GATE_RETRY_INTERVAL) => {}
        }
    }
}

/// 连接失败的分类：决定「退避重试 / 先 refresh 再重试 / 彻底停止」。
enum LinkError {
    /// 网络/握手/心跳超时等：指数退避后重试。
    Transient(String),
    /// upgrade 被后台判 401：先强制 refresh 拿新 token 再重试（§2）。
    Unauthorized,
    /// 会话已不可恢复：停止整个中转（等下次登录再 start）。
    Terminal(String),
}

/// 传输无关的会话处理器。
///
/// 「解析信封 → 转发内核 → 回 res」抽成独立对象，因此入站是一条已解封的文本，
/// 出站 `reply` 是**该条传输自己的**发送端 —— `res` 必须只回到发请求的那台手机，
/// 绝不能扇出（扇出只用于 gate 帧/列表提示，见 `PeerSinks`）。
///
/// 安全红线：`forward_to_kernel` 内部强制 `ALLOWED_PATHS` / `ROOT_SCOPED_PATHS`
/// / `root_scope_allowed`，任何传输来的 req 都走**完全相同**的校验函数。
#[derive(Clone)]
pub(crate) struct PeerSession {
    client: reqwest::Client,
    kernel_origin: String,
    kernel_auth: Option<(String, String)>,
    subs: Arc<Mutex<GateSubs>>,
    sinks: PeerSinks,
    cancel: CancellationToken,
    /// Bound concurrent forwarded reqs; essential when a DataChannel maps its
    /// replies through the legacy unbounded `reply` trait.
    inflight: Arc<tokio::sync::Semaphore>,
}

impl PeerSession {
    pub(crate) fn new(
        kernel_origin: &str,
        kernel_auth: &Option<(String, String)>,
        client: &reqwest::Client,
        sinks: PeerSinks,
        cancel: &CancellationToken,
    ) -> Self {
        Self {
            client: client.clone(),
            kernel_origin: kernel_origin.to_string(),
            kernel_auth: kernel_auth.clone(),
            subs: Arc::new(Mutex::new(GateSubs::new())),
            sinks,
            cancel: cancel.clone(),
            inflight: Arc::new(tokio::sync::Semaphore::new(64)),
        }
    }

    /// 处理一条入站业务信封。`reply` 是**本条传输**的发送端（res 只回给它）。
    pub(crate) fn dispatch(&self, text: &str, reply: &tokio::sync::mpsc::UnboundedSender<String>) {
        match parse_incoming(text) {
            Incoming::Ping => {
                let _ = reply.send(r#"{"type":"pong"}"#.to_string());
            }
            Incoming::Pong | Incoming::Other => {}
            Incoming::Req(req) => {
                let client = self.client.clone();
                let origin = self.kernel_origin.clone();
                let kauth = self.kernel_auth.clone();
                let out = reply.clone();
                // gate 订阅的帧要扇出给**所有**传输，所以传 sinks；
                // 而 res 只回到发起请求的这条传输（下面用 out 单播）。
                let sinks = self.sinks.clone();
                let subs = self.subs.clone();
                let cancel2 = self.cancel.clone();
                let inflight = self.inflight.clone();
                tokio::spawn(async move {
                    let Ok(_permit) = inflight.acquire_owned().await else {
                        return;
                    };
                    let is_input = req.path == "/web/chat/input";
                    // 请求自带 sessionId（续聊 POST body / 会话级
                    // GET query）：先确保订阅，内核开始跑时帧才
                    // 不会漏（§2.3）。GET replay 也 ensure——移动端
                    // 打开他端运行中的会话全靠这条路径建 gate 订阅
                    // （ensure 幂等，重复 GET 不会叠连接）。
                    let sid = session_from_req_body(&req).or_else(|| query_session_of(&req.query));
                    if let Some(sid) = sid {
                        if let Ok(mut g) = subs.lock() {
                            g.ensure(&sid, &origin, &kauth, &sinks, &cancel2);
                        }
                    }
                    // 内置连接器图标由桌面进程直接回答（见 builtin_connector_icon_res）。
                    // 不进 ALLOWED_PATHS：转内核既没有文件，字节也过不了字符串信封。
                    let res = if req.path == "/web/settings/mcp/builtin-icon" {
                        builtin_connector_icon_res(&req.req_id, &req.query)
                    } else {
                        forward_to_kernel(&client, &origin, &kauth, &req).await
                    };
                    open_auth_url_on_desktop(&req.path, res.status, &res.body);
                    // 新任务：input 成功响应的 data.sessionId
                    // 才是权威 id（请求可能没带）。
                    if is_input && res.status == 200 {
                        if let Some(sid) = input_session_from_res(&res.body) {
                            if let Ok(mut g) = subs.lock() {
                                g.ensure(&sid, &origin, &kauth, &sinks, &cancel2);
                            }
                        }
                    }
                    // v1.4：必须在读完成明文 body 之后才压缩 —— 压缩会把 body
                    // 换成空串 + bodyGz，上面那次解析就再也取不到 sessionId 了。
                    // 压缩是纯 CPU 活，必须走 blocking 池（见 maybe_compress_body）：
                    // 在 async 任务里直接 deflate 几 MB 会占住一个 runtime worker，
                    // 同 worker 上的 gate 帧扇出/心跳/其它手机的 res 全部跟着卡。
                    let res = maybe_compress_body(res, req.accept_gz).await;
                    let _ = out.send(serde_json::to_string(&res).unwrap_or_default());
                });
            }
        }
    }

    /// 连接结束：整表 abort（重连后移动端靠 replay 补帧，§2.3）。
    fn shutdown(&self) {
        if let Ok(mut g) = self.subs.lock() {
            g.abort_all();
        }
    }
}

/// 一次连接从建立到断开的完整服务。返回 Err 交给外层退避。
///
/// 并发模型：
/// - 读：本循环独占 source；
/// - 写：单写任务独占 sink，所有出站文本经 unbounded mpsc 串行化
///   （tungstenite 不允许并发写 SplitSink）；
/// - req：每条 spawn 一个转发任务（30s 超时互不阻塞）；
/// - gate 订阅表：Arc<Mutex<GateSubs>>，由转发任务在拿到 sessionId 后 ensure。
async fn serve_connection(
    pair: WsPair,
    kernel_origin: &str,
    kernel_auth: &Option<(String, String)>,
    client: &reqwest::Client,
    sinks: &PeerSinks,
    cancel: &CancellationToken,
) -> Result<(), LinkError> {
    let WsPair {
        mut sink,
        mut source,
    } = pair;
    let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let writer_cancel = cancel.clone();
    let writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = writer_cancel.cancelled() => break,
                msg = out_rx.recv() => match msg {
                    Some(text) => {
                        if sink.send(WsMsg::Text(text)).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                },
            }
        }
        let _ = sink.send(WsMsg::Close).await;
    });

    // 本条后台连接在扇出表里注册为一个 sink：gate 帧与列表提示经它下发。
    let relay_sink = sinks.add(out_tx.clone());
    let session = Arc::new(PeerSession::new(
        kernel_origin,
        kernel_auth,
        client,
        sinks.clone(),
        cancel,
    ));
    let p2p = crate::p2p::P2pHub::new((*session).clone(), sinks.clone(), cancel.clone());
    // Drop runs on normal return and task abort: an RTC child must never outlive WSS auth.
    let _p2p_lifecycle = p2p.lifecycle_guard();
    // §3.5：会话无关通道——列表变更提示（新建/改名/删除/项目注册表）下发移动端，
    // 手机侧栏据此重拉。随本条后台连接存活，断开由 cancel 收尾。
    let hint_cancel = cancel.clone();
    let hint_sinks = sinks.clone();
    let hint_origin = kernel_origin.to_string();
    let hint_auth = kernel_auth.clone();
    let hint_task = tokio::spawn(async move {
        list_hint_subscription(&hint_origin, &hint_auth, hint_sinks, hint_cancel).await;
    });
    let mut ping_tick = tokio::time::interval(PING_INTERVAL);
    ping_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_tick.tick().await; // 立即完成第一拍，之后每 25s
    let mut last_frame = tokio::time::Instant::now();
    let result: Result<(), LinkError> = loop {
        tokio::select! {
            _ = cancel.cancelled() => break Ok(()),
            _ = ping_tick.tick() => {
                if last_frame.elapsed() > FRAME_DEAD_TIMEOUT {
                    break Err(LinkError::Transient("no frame from backend for 60s".into()));
                }
                if out_tx.send(r#"{"type":"ping"}"#.to_string()).is_err() {
                    break Err(LinkError::Transient("writer closed".into()));
                }
            }
            msg = source.next_msg() => {
                match msg {
                    Some(Ok(WsMsg::Text(text))) => {
                        last_frame = tokio::time::Instant::now();
                        // 后台下发移动端 ICE 参数（后台来源是 admin，不采纳手机自带的 STUN 地址）。
                        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                            if v.get("type").and_then(|x| x.as_str()) == Some("ready") {
                                if let Some(mut config) = v.get("rtc").cloned().and_then(|v| serde_json::from_value::<crate::p2p::IceConfig>(v).ok()) {
                                    config.received_at_unix = unix_now();
                                    p2p.update_config(config);
                                }
                            } else if v.get("type").and_then(|x| x.as_str()) == Some("rtc_config") {
                                let config_value = v.get("config").cloned().unwrap_or_else(|| serde_json::json!({
                                    "enabled": v.get("enabled").cloned().unwrap_or(serde_json::Value::Bool(false)),
                                    "iceServers": v.get("iceServers").cloned().unwrap_or(serde_json::Value::Array(vec![])),
                                    "expiresAt": v.get("expiresAt").cloned().unwrap_or(serde_json::Value::from(0)),
                                }));
                                if let Ok(mut config) = serde_json::from_value::<crate::p2p::IceConfig>(config_value) {
                                    config.received_at_unix = unix_now();
                                    p2p.update_config(config);
                                }
                            } else if v.get("type").and_then(|x| x.as_str()) == Some("rtc") {
                                p2p.dispatch(&text, &out_tx);
                            } else {
                                // 入站业务信封交给传输无关的 PeerSession 处理。
                                session.dispatch(&text, &out_tx);
                            }
                        } else {
                            session.dispatch(&text, &out_tx);
                        }
                    }
                    Some(Ok(WsMsg::Close)) | None => {
                        break Err(LinkError::Transient("backend closed connection".into()));
                    }
                    Some(Ok(WsMsg::Binary(_))) => { last_frame = tokio::time::Instant::now(); }
                    Some(Err(e)) => break Err(LinkError::Transient(e.to_string())),
                }
            }
        }
    };
    // 连接结束：整表 abort（重连后移动端靠 replay 补帧，§2.3），并摘掉本连接的 sink。
    hint_task.abort();
    p2p.close_all();
    session.shutdown();
    sinks.remove(relay_sink);
    writer.abort();
    result
}

/// 就绪闸门的纯判定，供 link_loop 轮询使用（不依赖 watch 通知）。
///
/// 优先级：已就绪 > 启动失败 > 继续等。`ready` 为真时即便 `kernel_error`
/// 也被置过（就绪后转发失败是另一回事，会回 502 信封），仍应放行。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KernelGate {
    Ready,
    Failed,
    Wait,
}

fn kernel_gate(ready: bool, failed: bool) -> KernelGate {
    if ready {
        KernelGate::Ready
    } else if failed {
        KernelGate::Failed
    } else {
        KernelGate::Wait
    }
}

/// 外层监督循环：等内核就绪 → ensure_host → 取 token → 连 WSS → 服务 → 退避。
async fn link_loop(
    app: tauri::AppHandle,
    auth: Arc<crate::auth::AuthState>,
    cancel: CancellationToken,
) {
    use tauri::Manager;
    // 等内核就绪。以 AppState.kernel_ready 这个 atomic 为**唯一真值源**，
    // backend_ready watch 只当「快速唤醒」信号，绝不能当唯一判据：
    //
    // tokio::sync::watch::Sender::send(true) 在没有任何 receiver 时返回 Err
    // 且**不写入新值**（1.54.1 源码：receiver_count()==0 直接 return Err）。
    // 健康探针通常 ~100ms 就完成，而 auth::install 的 restore 要先跨公网
    // 做站点健康检查再决定拉起 device_link —— 几乎必然晚于那次就绪广播。于是广播
    // 被静默丢弃，随后 subscribe() 只看到 false，旧实现就永远等一次不会再来
    // 的 changed()：一次 WSS 都不发，后台 gwork_devices 表始终为空；更糟的是
    // 任务 alive 仍为 true，keeper 的幂等 start() 也不会重启它（生产事故）。
    //
    // 修复：启动广播改用 send_replace（见 lib.rs），本闸门再加 250ms 轮询兜底
    // 读 atomic；即使广播彻底丢失，循环第一次迭代就能读到 ready=true 直接放行。
    // 内核启动失败的判定放进同一循环，避免失败时永久占着单例槽。
    //
    // 就绪闸门本身**有界**：最多等 120s，超时视为内核探测挂起（wait_for_kernel
    // 没有任何超时保护），主动放弃并释放单例槽，让 keeper 下次保活还能 start()
    // 重试 —— 无限等待会在这种异常启动下把 device_link 永久堵死（review 发现）。
    let Some(state) = app.try_state::<crate::AppState>() else {
        warn!("device_link: AppState missing; not starting");
        return;
    };
    let kernel_origin = state.kernel_origin.clone();
    let mut ready_rx = state.backend_ready.subscribe();
    drop(state);
    let mut watch_alive = true;
    let gate_deadline = tokio::time::Instant::now() + Duration::from_secs(120);
    loop {
        let (ready, failed) = app
            .try_state::<crate::AppState>()
            .map(|st| {
                (
                    st.kernel_ready.load(std::sync::atomic::Ordering::SeqCst),
                    st.kernel_error.lock().map(|e| e.is_some()).unwrap_or(false),
                )
            })
            .unwrap_or((false, false));
        match kernel_gate(ready, failed) {
            KernelGate::Ready => break,
            KernelGate::Failed => {
                warn!("device_link: kernel failed to start; not linking");
                return;
            }
            KernelGate::Wait => {}
        }
        if tokio::time::Instant::now() >= gate_deadline {
            warn!("device_link: kernel readiness wait timed out; giving up this attempt");
            return;
        }
        tokio::select! {
            _ = cancel.cancelled() => return,
            r = ready_rx.changed(), if watch_alive => {
                // channel 关闭后禁用该分支，否则 changed() 立刻返回 Err 会让
                // select 空转成 busy loop；此时只靠 250ms 轮询即可。
                if r.is_err() {
                    watch_alive = false;
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
    info!("device link: kernel ready; entering connect loop");

    let identity = load_or_create_identity();
    let name = device_name();
    let platform = device_platform().to_string();
    let version = app_version().to_string();
    let client = kernel_client();
    let transport = gourd_work_core::link_ws::TungsteniteWs;
    let mut backoff = Backoff::new(BACKOFF_BASE, BACKOFF_MAX);
    // 跨后台重连**共享**的出站扇出表：连接结束由各自 owner 负责 remove。
    let sinks = PeerSinks::new();
    // 连续失败计数：debug 级不落盘会让「一直连不上」在日志里完全隐形
    // （生产事故教训）。第 3 次起升 warn，此后每 10 次再报一次，避免刷屏。
    let mut consecutive_failures: u32 = 0;
    info!(device = %identity.device_id, "device link starting");

    loop {
        if cancel.is_cancelled() {
            return;
        }
        // 未登录（登出竞态/会话被清）：不重试打后台，直接结束任务。
        if !auth.is_signed_in() {
            info!("device link: signed out; stopping");
            return;
        }
        let attempt = async {
            let base = auth.ensure_host().await;
            let token = auth
                .fresh_access_token(false)
                .await
                .map_err(|e| classify_auth_error(&e))?;
            let url = link_url(&base, &token, &identity, &name, &platform, &version)
                .map_err(LinkError::Transient)?;
            // 日志绝不带 token（§5）：只打 host 部分。
            debug!(base = %base, "device link connecting");
            let pair = tokio::time::timeout(WS_CONNECT_TIMEOUT, transport.connect(&url))
                .await
                .map_err(|_| LinkError::Transient("ws handshake timeout".into()))?
                .map_err(|e| classify_ws_error(&e))?;
            Ok::<WsPair, LinkError>(pair)
        };
        match attempt.await {
            Ok(pair) => {
                backoff.reset();
                consecutive_failures = 0;
                info!(base = %auth.host(), "device link connected");
                let kernel_auth = kernel_basic_auth();
                match serve_connection(pair, &kernel_origin, &kernel_auth, &client, &sinks, &cancel)
                    .await
                {
                    Ok(()) => return, // cancel
                    Err(LinkError::Terminal(e)) => {
                        warn!(error = %e, "device link: session terminal; stopping");
                        return;
                    }
                    Err(LinkError::Unauthorized) => {
                        // 连接期间被后台踢（token 失效/同 deviceId 重连踢旧）：
                        // 强制 refresh 后走退避重试。
                        if let Err(e) = auth.fresh_access_token(true).await {
                            if crate::auth::AuthState::session_error_is_terminal(&e) {
                                warn!(error = %e, "device link: refresh terminal; stopping");
                                return;
                            }
                        }
                    }
                    Err(LinkError::Transient(e)) => {
                        consecutive_failures += 1;
                        if consecutive_failures == 3 || consecutive_failures % 10 == 0 {
                            warn!(error = %e, fails = consecutive_failures, "device link dropped repeatedly; reconnecting");
                        } else {
                            debug!(error = %e, "device link dropped; reconnecting");
                        }
                    }
                }
            }
            Err(LinkError::Terminal(e)) => {
                warn!(error = %e, "device link: session terminal; stopping");
                return;
            }
            Err(LinkError::Unauthorized) => {
                // upgrade 401：先强制 refresh 再重试（§2「重连必须用新 token」）。
                if let Err(e) = auth.fresh_access_token(true).await {
                    if crate::auth::AuthState::session_error_is_terminal(&e) {
                        warn!(error = %e, "device link: refresh terminal; stopping");
                        return;
                    }
                }
            }
            Err(LinkError::Transient(e)) => {
                consecutive_failures += 1;
                if consecutive_failures == 3 || consecutive_failures % 10 == 0 {
                    warn!(error = %e, fails = consecutive_failures, "device link connect failing repeatedly; backing off");
                } else {
                    debug!(error = %e, "device link connect failed; backing off");
                }
            }
        }
        if cancel.is_cancelled() {
            return;
        }
        let delay = backoff.next_delay();
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(delay) => {}
        }
    }
}

/// reqwest/anyhow 错误 → 连接错误分类。tungstenite 的 Http(401) 单独识别。
/// 匹配带上下文的 "401"（HTTP error: 401 / status code 401），避免 URL 端口号
/// 之类裸数字误判；宁可漏判成 Transient（退避后仍会带新 token 重连）。
fn classify_ws_error(e: &anyhow::Error) -> LinkError {
    let s = e.to_string();
    if s.contains("HTTP error: 401")
        || s.contains("status code 401")
        || s.contains("401 Unauthorized")
    {
        LinkError::Unauthorized
    } else {
        LinkError::Transient(s)
    }
}

fn classify_auth_error(e: &str) -> LinkError {
    if crate::auth::AuthState::session_error_is_terminal(e) {
        LinkError::Terminal(e.to_string())
    } else if e.contains("尚未登录") {
        LinkError::Terminal(e.to_string())
    } else {
        LinkError::Transient(e.to_string())
    }
}

// ─── 生命周期（进程级单例）───────────────────────────────────────────────────

struct LinkHandle {
    cancel: CancellationToken,
    task: tauri::async_runtime::JoinHandle<()>,
    /// link_loop 退出时置位（tauri 的 JoinHandle 是枚举，无 is_finished；
    /// 用共享标志判断任务是否仍活跃，避免给 enum 做模式匹配）。
    alive: Arc<std::sync::atomic::AtomicBool>,
}

static LINK: OnceLock<Mutex<Option<LinkHandle>>> = OnceLock::new();

/// 桌面端 AppHandle（`start(app)` 时写入一次）。
///
/// 【为什么需要它】手机端「连接器 → 登录授权」调 /web/settings/mcp/auth/start 后，
/// 内核返回 authorizationUrl，而 OAuth 回调落在**桌面内核**的 127.0.0.1 回环端口上
/// （见 core/src/mcp/oauth.rs `CallbackListener::redirect_uri`）。手机即使自己
/// 打开授权页，第三方重定向也只会打到手机自己的回环地址 —— 授权永远完不成。
/// 桌面端本来就在点击时 `openBrowser(url)` 开系统浏览器，而手机这条链路没有桌面 UI
/// 参与，所以只能由设备侧代开。未登录 / 未启动时是 None（不动作）。
static DESKTOP_APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// 从 /auth/start 的成功响应里取授权页地址（**只认 https**）。
///
/// 纵深防御：内核 `build_authorization_url` 已经校验过授权端点（https + 非
/// localhost 仿冒写法），这里再卡一次 scheme，避免把任意协议交给系统浏览器。
pub(crate) fn oauth_url_from_res(body: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
        return None;
    }
    let raw = v.get("authorizationUrl")?.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    if !raw.to_ascii_lowercase().starts_with("https://") {
        return None;
    }
    Some(raw.to_string())
}

/// 手机发起连接器 OAuth：把内核返回的授权页在**桌面端系统浏览器**打开。
///
/// 只在 /web/settings/mcp/auth/start 的 200 响应上触发；其它路径一律不碰。
fn open_auth_url_on_desktop(path: &str, res_status: u16, res_body: &str) {
    if path != "/web/settings/mcp/auth/start" || res_status != 200 {
        return;
    }
    let Some(raw) = oauth_url_from_res(res_body) else {
        return;
    };
    let Some(app) = DESKTOP_APP.get() else {
        warn!("auth/start from mobile but no desktop app handle; cannot open browser");
        return;
    };
    // 日志绝不打印完整授权链接（可能带 state / PKCE，且是第三方 URL）：只打 host。
    match tauri::Url::parse(&raw) {
        Ok(u) => {
            info!(
                host = u.host_str().unwrap_or_default(),
                "opening connector auth page in system browser"
            );
            crate::external_link::open_external(app, &u);
        }
        Err(e) => warn!(error = %e, "authorizationUrl parse failed"),
    }
}

fn link_slot() -> &'static Mutex<Option<LinkHandle>> {
    LINK.get_or_init(|| Mutex::new(None))
}

/// 幂等启动。登录成功（auth_login/auth_register/restore）后调用。
/// 用 tauri::async_runtime::spawn：setup 阶段可能尚未进入 tokio reactor。
pub fn start(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(auth) = app
        .try_state::<Arc<crate::auth::AuthState>>()
        .map(|s| s.inner().clone())
    else {
        return;
    };
    if !auth.is_signed_in() {
        return; // 未登录不启动
    }
    let _ = DESKTOP_APP.set(app.clone());
    let Ok(mut slot) = link_slot().lock() else {
        return;
    };
    if let Some(h) = slot.as_ref() {
        if h.alive.load(std::sync::atomic::Ordering::SeqCst) {
            return; // 已在跑
        }
    }
    let cancel = CancellationToken::new();
    let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let app2 = app.clone();
    let cancel2 = cancel.clone();
    let alive2 = alive.clone();
    let task = tauri::async_runtime::spawn(async move {
        link_loop(app2, auth, cancel2).await;
        alive2.store(false, std::sync::atomic::Ordering::SeqCst);
    });
    *slot = Some(LinkHandle {
        cancel,
        task,
        alive,
    });
}

/// 停止并清理（登出/会话终结/进程退出）。幂等。
pub fn stop() {
    let Ok(mut slot) = link_slot().lock() else {
        return;
    };
    if let Some(h) = slot.take() {
        h.cancel.cancel();
        h.task.abort();
    }
}

/// 当前是否有一条活跃的中转任务（不保证此刻 WS 已连上，v1 展示口径）。
fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn is_running() -> bool {
    link_slot()
        .lock()
        .ok()
        .and_then(|g| {
            g.as_ref()
                .map(|h| h.alive.load(std::sync::atomic::Ordering::SeqCst))
        })
        .unwrap_or(false)
}

// ─── Tauri command（§3 状态查询；v1 无 UI，只注册命令）────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct DeviceLinkStatus {
    pub connected: bool,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "deviceName")]
    pub device_name: String,
}

#[tauri::command]
pub async fn device_link_status() -> Result<DeviceLinkStatus, String> {
    let identity = load_or_create_identity();
    Ok(DeviceLinkStatus {
        connected: is_running(),
        device_id: identity.device_id,
        device_name: device_name(),
    })
}

// ─── 单测 ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    // ── 信封编解码 ──

    #[test]
    fn req_envelope_roundtrip_and_defaults() {
        let raw = r#"{"type":"req","reqId":"r-1","from":"mob-abc","method":"GET",
            "path":"/web/chat/sessions","query":"root=","cwd":"C:\\proj",
            "body":"","contentType":"application/json"}"#;
        match parse_incoming(raw) {
            Incoming::Req(r) => {
                assert_eq!(r.req_id, "r-1");
                assert_eq!(r.method, "GET");
                assert_eq!(r.path, "/web/chat/sessions");
                assert_eq!(r.query, "root=");
                assert_eq!(r.cwd, "C:\\proj");
            }
            other => panic!("expected req, got {:?}", other),
        }
        // 缺省字段全部可空（后台可能省略）。
        match parse_incoming(r#"{"type":"req","reqId":"r-2","path":"/web/chat/meta"}"#) {
            Incoming::Req(r) => {
                assert_eq!(r.req_id, "r-2");
                assert!(r.body.is_empty() && r.cwd.is_empty() && r.query.is_empty());
            }
            other => panic!("expected req, got {:?}", other),
        }
    }

    #[test]
    fn ping_pong_and_unknown_types_are_classified() {
        assert!(matches!(
            parse_incoming(r#"{"type":"ping"}"#),
            Incoming::Ping
        ));
        assert!(matches!(
            parse_incoming(r#"{"type":"pong"}"#),
            Incoming::Pong
        ));
        assert!(matches!(
            parse_incoming(r#"{"type":"device_offline"}"#),
            Incoming::Other
        ));
        assert!(matches!(parse_incoming("not json"), Incoming::Other));
        assert!(matches!(
            parse_incoming(r#"{"type":"req"}"#),
            Incoming::Other
        ));
    }

    #[test]
    fn res_envelope_matches_protocol_wire_names() {
        let res = kernel_unreachable_res("r-9");
        let v: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&res).unwrap()).unwrap();
        assert_eq!(v["type"], "res");
        assert_eq!(v["reqId"], "r-9");
        assert_eq!(v["status"], 502);
        assert_eq!(
            v["body"],
            r#"{"code":502,"description":"kernel unreachable"}"#
        );
        // 未压缩时线上形态必须与 v1 逐字节相同：多出 bodyGz 字段会让后台的
        // 「纯字节转发」前提失效，也会让任何按固定字段集校验的旧端误判。
        assert!(
            v.get("bodyGz").is_none(),
            "uncompressed res must not carry bodyGz"
        );
    }

    // ── v1.4：res body 压缩（§2.2）──

    /// 解出 `bodyGz` 还原成原 body（与移动端 inflate 同口径：gzip + 标准 base64）。
    fn gunzip_body_gz(b64: &str) -> String {
        use base64::Engine as _;
        use flate2::read::GzDecoder;
        use std::io::Read;
        let raw = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        let mut out = String::new();
        GzDecoder::new(&raw[..]).read_to_string(&mut out).unwrap();
        out
    }

    /// 真实形态的 replay 响应体：大量重复键，压缩收益高。
    fn big_json_body() -> String {
        let events: Vec<serde_json::Value> = (0..400)
            .map(|i| {
                serde_json::json!({
                    "type": "text", "sessionId": "work-1", "runId": "run-1",
                    "eventSeq": i, "phase": "answer", "text": "这是一段中文正文增量，用于验证压缩后的还原逐字节一致。"
                })
            })
            .collect();
        serde_json::json!({ "code": 200, "data": { "events": events, "running": false } })
            .to_string()
    }

    #[test]
    fn large_body_is_gzipped_only_when_the_requester_declares_support() {
        let body = big_json_body();
        assert!(
            body.len() > GZ_MIN_BODY_BYTES,
            "fixture must exceed the threshold"
        );

        // 1) 声明支持 → 压缩：body 置空、bodyGz 可还原出逐字节相同的原文。
        let res = maybe_compress_body_blocking(ResEnvelope::new("r-1", 200, body.clone()), true);
        let gz = res
            .body_gz
            .clone()
            .expect("declared acceptGz must produce bodyGz");
        assert!(
            res.body.is_empty(),
            "compressed res must blank the plain body"
        );
        assert_eq!(gunzip_body_gz(&gz), body);
        // 确实省了字节（否则没有切压缩形态的意义）。
        assert!(
            gz.len() * 4 < body.len() * 3,
            "compressed form must be smaller"
        );

        // 2) 未声明（旧手机）→ 逐字节不变，bodyGz 不存在。
        let plain = maybe_compress_body_blocking(ResEnvelope::new("r-1", 200, body.clone()), false);
        assert_eq!(plain.body, body);
        assert!(
            plain.body_gz.is_none(),
            "undeclared clients must never receive bodyGz"
        );
    }

    /// async 入口必须与同步入口产出**逐字节相同**的结果：它只是把同一段 CPU 活
    /// 挪进 blocking 池，语义不许有任何漂移（否则线上和单测验证的不是同一件事）。
    #[tokio::test]
    async fn async_entry_matches_blocking_entry_byte_for_byte() {
        let body = big_json_body();
        let sync = maybe_compress_body_blocking(ResEnvelope::new("r-7", 200, body.clone()), true);
        let asyn = maybe_compress_body(ResEnvelope::new("r-7", 200, body.clone()), true).await;
        assert_eq!(
            sync.body_gz, asyn.body_gz,
            "spawn_blocking path must not change the payload"
        );
        assert_eq!(asyn.body, "", "compressed res must blank the plain body");
        assert_eq!(asyn.req_id, "r-7", "reqId must survive the blocking hop");
        assert_eq!(asyn.status, 200, "status must survive the blocking hop");

        // 未声明 / 小响应：async 入口同样原样返回。
        let plain = maybe_compress_body(ResEnvelope::new("r-8", 200, body.clone()), false).await;
        assert_eq!(plain.body, body);
        assert!(plain.body_gz.is_none());
        let small = r#"{"code":200,"data":{"sessionId":"work-1"}}"#.to_string();
        let small_res =
            maybe_compress_body(ResEnvelope::new("r-9", 200, small.clone()), true).await;
        assert_eq!(small_res.body, small);
        assert!(small_res.body_gz.is_none());
    }

    #[test]
    fn small_or_incompressible_bodies_stay_plain() {
        // 小响应：gzip 头 + base64 膨胀只会更大，必须原样回明文。
        let small = r#"{"code":200,"data":{"sessionId":"work-1"}}"#.to_string();
        let res = maybe_compress_body_blocking(ResEnvelope::new("r-2", 200, small.clone()), true);
        assert_eq!(res.body, small);
        assert!(res.body_gz.is_none());

        // 不可压内容（高熵字节）：压完反而变大，同样退回明文。
        let noise: String = (0..8000u32)
            .map(|i| char::from(b'a' + (i % 26) as u8))
            .collect();
        let res2 = maybe_compress_body_blocking(ResEnvelope::new("r-3", 200, noise.clone()), true);
        assert!(res2.body_gz.is_none() || gunzip_body_gz(res2.body_gz.as_ref().unwrap()) == noise);
    }

    #[test]
    fn req_envelope_reads_accept_gz_and_defaults_to_false() {
        match parse_incoming(
            r#"{"type":"req","reqId":"r-1","path":"/web/chat/replay","acceptGz":true}"#,
        ) {
            Incoming::Req(r) => assert!(r.accept_gz, "acceptGz:true must be parsed"),
            other => panic!("expected req, got {:?}", other),
        }
        // 老客户端不带该字段 → false（= v1 行为，绝不压缩）。
        match parse_incoming(r#"{"type":"req","reqId":"r-2","path":"/web/chat/replay"}"#) {
            Incoming::Req(r) => assert!(!r.accept_gz, "absent acceptGz must default to false"),
            other => panic!("expected req, got {:?}", other),
        }
    }

    #[test]
    fn frame_envelope_wraps_payload_verbatim() {
        let payload =
            serde_json::json!({"type":"text","sessionId":"work-1","eventSeq":3,"text":"hi"});
        let env = frame_envelope("work-1", payload.clone());
        assert_eq!(env["type"], "frame");
        assert_eq!(env["sessionId"], "work-1");
        assert_eq!(env["payload"], payload);
    }

    /// §3.5 回归锁：`*` 通道只放行列表变更提示与任务收尾通知，其余系统级广播不下发。
    /// 用户报障「电脑新建任务，手机侧栏不刷新」的修复面就在这里——若把过滤
    /// 放宽成「所有无 sessionId 的帧都透传」，filer_change 会随每次保存
    /// 涌向手机；若收窄成只认 `reason` 某值，改名/删除就不触发刷新。
    /// 「移动端任务完成后状态栏没有通知」的修复面也在这里：任务收尾帧带
    /// sessionId，但移动端不订阅该会话——必须和列表提示一样按 type 放行。
    #[test]
    fn list_hint_filter_and_envelope() {
        let created = serde_json::json!({"type":"session_list_changed","reason":"created","sessionId":"work-1","createdAt":1});
        let project =
            serde_json::json!({"type":"session_list_changed","reason":"project","createdAt":2});
        let filer = serde_json::json!({"type":"filer_change","path":"src/a.rs","createdAt":3});
        let finished = serde_json::json!({"type":"session_task_finished","sessionId":"work-1","runId":"run-1","status":"completed","title":"t","preview":"p","createdAt":4});
        assert!(is_session_list_hint(&created));
        assert!(is_session_list_hint(&project));
        assert!(
            is_session_list_hint(&finished),
            "task_finished must reach mobile even without a session subscription"
        );
        assert!(
            !is_session_list_hint(&filer),
            "filer_change must not reach mobile"
        );
        // 信封沿用 frame 形态；项目变更无归属会话 → sessionId 为空串而不是 null
        // （移动端 handleEnvelope 对 sessionId 走 fieldString）。
        let env = list_hint_envelope(&created);
        assert_eq!(env["type"], "frame");
        assert_eq!(env["sessionId"], "work-1");
        assert_eq!(env["payload"]["type"], "session_list_changed");
        assert_eq!(env["payload"]["reason"], "created");
        let env2 = list_hint_envelope(&project);
        assert_eq!(env2["sessionId"], "");
        assert_eq!(env2["payload"]["reason"], "project");
        // 任务收尾帧原样透传：status/title/preview 一个不少，通知文案全靠它们。
        let env3 = list_hint_envelope(&finished);
        assert_eq!(env3["type"], "frame");
        assert_eq!(env3["sessionId"], "work-1");
        assert_eq!(env3["payload"]["status"], "completed");
        assert_eq!(env3["payload"]["title"], "t");
        assert_eq!(env3["payload"]["preview"], "p");
    }

    /// 起一个假 `*` gate：先推一帧 filer_change（应被过滤），再推列表变更提示，
    /// 最后推一帧任务收尾通知（第二个合法透传类型）。
    async fn fake_star_gate() -> (String, tokio::task::JoinHandle<()>) {
        use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
        use axum::routing::get;
        let app = axum::Router::new().route(
            "/web/gate",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut socket: WebSocket| async move {
                    let _ = socket
                        .send(Message::Text(
                            r#"{"type":"filer_change","path":"src/a.rs","createdAt":1}"#.into(),
                        ))
                        .await;
                    let _ = socket
                        .send(Message::Text(
                            r#"{"type":"session_list_changed","reason":"created","sessionId":"work-9f","createdAt":2}"#.into(),
                        ))
                        .await;
                    let _ = socket
                        .send(Message::Text(
                            r#"{"type":"session_task_finished","sessionId":"work-9f","runId":"run-1","status":"hitl","title":"修复登录","preview":"","createdAt":3}"#.into(),
                        ))
                        .await;
                    while let Some(Ok(_)) = socket.recv().await {}
                })
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (origin, task)
    }

    #[tokio::test]
    async fn list_hint_subscription_forwards_only_list_changes() {
        let (origin, server) = fake_star_gate().await;
        let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let sinks = PeerSinks::new();
        sinks.add(out_tx);
        let cancel = CancellationToken::new();
        let task_cancel = cancel.clone();
        // tokio::spawn 要求 'static：把 origin / auth 搬进 async 块，而不是借用局部变量。
        let auth: Option<(String, String)> = None;
        let sub = tokio::spawn(async move {
            list_hint_subscription(&origin, &auth, sinks, task_cancel).await
        });
        let first = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
            .await
            .expect("hint timeout")
            .expect("channel closed");
        let v: serde_json::Value = serde_json::from_str(&first).unwrap();
        assert_eq!(v["type"], "frame");
        assert_eq!(
            v["payload"]["type"], "session_list_changed",
            "filer_change must be filtered out"
        );
        assert_eq!(v["sessionId"], "work-9f");
        // 任务收尾通知紧随其后到达，且 status/title 原样可读。
        let second = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
            .await
            .expect("task_finished timeout")
            .expect("channel closed");
        let v2: serde_json::Value = serde_json::from_str(&second).unwrap();
        assert_eq!(v2["type"], "frame");
        assert_eq!(v2["payload"]["type"], "session_task_finished");
        assert_eq!(v2["sessionId"], "work-9f");
        assert_eq!(v2["payload"]["status"], "hitl");
        assert_eq!(v2["payload"]["title"], "修复登录");
        // 之后不再有帧：filer_change 已被吃掉，不是排在后面。
        assert!(
            tokio::time::timeout(Duration::from_millis(300), out_rx.recv())
                .await
                .is_err()
        );
        cancel.cancel();
        let _ = sub.await;
        server.abort();
    }

    #[test]
    fn input_session_extraction_handles_busy_and_errors() {
        assert_eq!(
            input_session_from_res(r#"{"code":200,"data":{"sessionId":"work-ab12cd34"}}"#),
            Some("work-ab12cd34".into())
        );
        assert_eq!(
            input_session_from_res(r#"{"code":200,"data":"busy"}"#),
            None
        );
        assert_eq!(
            input_session_from_res(r#"{"code":500,"description":"x"}"#),
            None
        );
        assert_eq!(input_session_from_res("not json"), None);
        // 非法 sessionId 不订阅（防路径注入）。
        assert_eq!(
            input_session_from_res(r#"{"code":200,"data":{"sessionId":"../evil"}}"#),
            None
        );
    }

    #[test]
    fn query_session_of_reads_and_decodes_the_session_param() {
        // 移动端打开会话的真实形态：GET replay，sessionId 在 query，body 恒空。
        // 旧实现只认 POST body → 手机看他端运行中任务永远收不到 gate 帧（卡死真因）。
        assert_eq!(
            query_session_of("sessionId=work-ab12cd34&rounds=10"),
            Some("work-ab12cd34".into())
        );
        assert_eq!(
            query_session_of("?sessionId=work-1&afterSeq=42&limit=500"),
            Some("work-1".into())
        );
        assert_eq!(query_session_of("root="), None);
        assert_eq!(query_session_of("sessionId="), None);
        // 非法 id 不建订阅（与 body 路径同口径防注入）。
        assert_eq!(query_session_of("sessionId=..%2Fevil"), None);
        assert_eq!(query_session_of("sessionId=work%2F1"), None);
    }

    #[test]
    fn query_session_of_edge_forms_and_injection_guards() {
        // review 补充边界（2026-11-24 二轮）：
        // 键位置无关：sessionId 在中间/末尾同样命中。
        assert_eq!(
            query_session_of("rounds=10&sessionId=work-mid&beforeSeq=99"),
            Some("work-mid".into())
        );
        assert_eq!(
            query_session_of("root=x&sessionId=work-tail"),
            Some("work-tail".into())
        );
        // 首个 sessionId 非法即拒绝，绝不回退扫描后续重复键（防「合法键掩护注入键」）。
        assert_eq!(
            query_session_of("sessionId=..%2Fevil&sessionId=work-ok"),
            None
        );
        // 反斜杠 / 控制字符 / 空白（percent 编码后）同样拒绝。
        assert_eq!(query_session_of("sessionId=work%5C1"), None);
        assert_eq!(query_session_of("sessionId=work%0A1"), None);
        assert_eq!(query_session_of("sessionId=work%201"), None);
        // 超长 id（>128）拒绝：防订阅表被恶意撑爆。
        let long = "a".repeat(129);
        assert_eq!(query_session_of(&format!("sessionId={}", long)), None);
        // 空 query / 无键 / 只有 '?'。
        assert_eq!(query_session_of(""), None);
        assert_eq!(query_session_of("?"), None);
        // 相似键不误命中（xsessionId / sessionId2）。
        assert_eq!(query_session_of("xsessionId=work-1"), None);
        assert_eq!(query_session_of("sessionId2=work-1"), None);
    }

    #[test]
    fn session_from_req_body_json_and_form() {
        let mut req = ReqEnvelope {
            req_id: "r".into(),
            method: "POST".into(),
            path: "/web/chat/input".into(),
            query: String::new(),
            cwd: String::new(),
            body: r#"{"sessionId":"work-1","input":"hi"}"#.into(),
            content_type: "application/json".into(),
            accept_gz: false,
        };
        assert_eq!(session_from_req_body(&req), Some("work-1".into()));
        req.content_type = "application/x-www-form-urlencoded".into();
        req.body = "sessionId=work-2&runId=r1".into();
        assert_eq!(session_from_req_body(&req), Some("work-2".into()));
        req.body = "input=hi".into();
        assert_eq!(session_from_req_body(&req), None);
    }

    // ── percent 编解码 ──

    #[test]
    fn percent_encode_utf8_and_roundtrip() {
        assert_eq!(
            percent_encode("C:\\proj a\\中文"),
            "C%3A%5Cproj%20a%5C%E4%B8%AD%E6%96%87"
        );
        assert_eq!(
            percent_decode(&percent_encode("C:\\proj a\\中文")),
            "C:\\proj a\\中文"
        );
        assert_eq!(percent_encode("a-b_c.d~e"), "a-b_c.d~e");
        // 非法转义原样透传（与内核 percent_decode 同口径）。
        assert_eq!(percent_decode("%zz"), "%zz");
    }

    // ── 设备身份 ──

    fn scratch(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gwork-devlink-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn device_identity_is_persisted_and_idempotent() {
        let dir = scratch("identity");
        let path = dir.join("device.json");
        let a = load_or_create_identity_at(&path);
        assert!(a.device_id.starts_with("dev-"));
        assert_eq!(a.device_id.len(), 4 + 8);
        assert!(path.exists());
        let b = load_or_create_identity_at(&path);
        assert_eq!(
            a.device_id, b.device_id,
            "second load must reuse the persisted id"
        );
        // 损坏文件 → 重新生成并落盘，不 panic。
        std::fs::write(&path, "{corrupt").unwrap();
        let c = load_or_create_identity_at(&path);
        assert!(c.device_id.starts_with("dev-"));
        let d = load_or_create_identity_at(&path);
        assert_eq!(c.device_id, d.device_id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn platform_and_name_are_sane() {
        assert!(["windows", "macos", "linux"].contains(&device_platform()));
        assert!(!device_name().is_empty());
        assert!(!app_version().is_empty());
    }

    // ── URL 构造 ──

    fn link_url_maps_scheme_and_encodes_query() {
        let id = DeviceIdentity {
            device_id: "dev-ab12cd34".into(),
        };
        let u = link_url(
            "https://www.gourdwork.com",
            "jwt.tok+en/x",
            &id,
            "MY PC",
            "windows",
            "0.3.0",
        )
        .unwrap();
        assert!(u.starts_with("wss://www.gourdwork.com/api/gwork/device/link?"));
        assert!(u.contains("token=jwt.tok%2Ben%2Fx"));
        assert!(u.contains("deviceId=dev-ab12cd34"));
        assert!(u.contains("name=MY%20PC"));
        assert!(u.contains("platform=windows"));
        assert!(u.contains("appVersion=0.3.0"));
        // 开发态 loopback http → ws。
        let d = link_url("http://127.0.0.1:3000/", "t", &id, "n", "windows", "0.3.0").unwrap();
        assert!(d.starts_with("ws://127.0.0.1:3000/api/gwork/device/link?"));
        assert!(link_url("ftp://x", "t", &id, "n", "windows", "0").is_err());
    }

    #[test]
    fn plaintext_ws_is_refused_outside_loopback() {
        // The session token rides in the query (H5 cannot set WS headers), so a
        // non-loopback http base would put a live credential on the wire in the
        // clear. Only 127.0.0.1 / localhost / [::1] may degrade to ws://.
        let id = DeviceIdentity {
            device_id: "dev-ab12cd34".into(),
        };
        for base in [
            "http://example.com",
            "http://192.168.1.10:3000",
            "http://10.0.0.5",
            "http://127.0.0.1.evil.com",
        ] {
            let err = link_url(base, "t", &id, "n", "windows", "0").unwrap_err();
            assert!(
                err.contains("refusing plaintext ws://"),
                "{} → {}",
                base,
                err
            );
        }
        for base in [
            "http://localhost:3000",
            "http://[::1]:3000",
            "http://127.0.0.1",
        ] {
            assert!(
                link_url(base, "t", &id, "n", "windows", "0")
                    .unwrap()
                    .starts_with("ws://"),
                "{} must stay reachable for local dev",
                base
            );
        }
    }

    #[test]
    fn kernel_url_joins_path_and_query_verbatim() {
        let req = ReqEnvelope {
            req_id: "r".into(),
            method: "GET".into(),
            path: "/web/chat/sessions".into(),
            query: "root=C%3A%5Cproj".into(),
            cwd: String::new(),
            body: String::new(),
            content_type: String::new(),
            accept_gz: false,
        };
        assert_eq!(
            kernel_url("http://127.0.0.1:9/", &req),
            "http://127.0.0.1:9/web/chat/sessions?root=C%3A%5Cproj"
        );
    }

    // ── 退避序列（复用 core Backoff，契约 1s×2 封顶 60s）──

    #[test]
    fn backoff_sequence_doubles_and_caps_at_60s() {
        let mut b = Backoff::new(BACKOFF_BASE, BACKOFF_MAX);
        let seq: Vec<u64> = (0..9).map(|_| b.next_delay().as_secs()).collect();
        assert_eq!(seq, vec![1, 2, 4, 8, 16, 32, 60, 60, 60]);
        b.reset();
        assert_eq!(b.next_delay().as_secs(), 1);
    }

    // ── req → 内核转发（本地假内核，不出外网）──

    /// 起一个临时 axum 假内核：回显 method/path/query/关键头/body。
    async fn fake_kernel(delay: Duration) -> (String, tokio::task::JoinHandle<()>) {
        use axum::extract::Request;
        use axum::routing::any;
        let app = axum::Router::new().fallback(any(move |req: Request| async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let headers = req.headers();
            let echo = serde_json::json!({
                "method": req.method().as_str(),
                "path": req.uri().path(),
                "query": req.uri().query().unwrap_or(""),
                "cwd": headers.get("x-session-cwd").and_then(|v| v.to_str().ok()).unwrap_or(""),
                "auth": headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or(""),
                "contentType": headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or(""),
                "body": String::from_utf8_lossy(
                    &axum::body::to_bytes(req.into_body(), 1024 * 1024).await.unwrap_or_default()
                ),
            });
            axum::Json(echo)
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (origin, task)
    }

    #[test]
    fn builtin_connector_icon_serves_png_and_rejects_traversal() {
        let ok = builtin_connector_icon_res("r-icon", "file=wecom.png");
        assert_eq!(ok.status, 200);
        let body: serde_json::Value = serde_json::from_str(&ok.body).unwrap();
        assert_eq!(body["code"], 200);
        assert_eq!(body["data"]["mime"], "image/png");
        let b64 = body["data"]["b64"].as_str().unwrap();
        assert!(b64.len() > 100, "wecom.png must come back as base64");
        // 也接受内核落盘的原样相对路径。
        let prefixed = builtin_connector_icon_res("r-icon", "file=img/connectors/wecom.png");
        assert_eq!(prefixed.status, 200);

        for q in [
            "file=../wecom.png",
            "file=img/connectors/../../secret.png",
            "file=wecom.svg",
            "file=Wecom.png",
            "file=wecom.png%00.png",
            "",
        ] {
            let denied = builtin_connector_icon_res("r-icon", q);
            assert_eq!(denied.status, 404, "must refuse {q}");
        }
    }

    fn req(path: &str) -> ReqEnvelope {
        ReqEnvelope {
            req_id: "r-1".into(),
            method: "GET".into(),
            path: path.into(),
            query: String::new(),
            cwd: String::new(),
            body: String::new(),
            content_type: String::new(),
            accept_gz: false,
        }
    }

    #[tokio::test]
    async fn forward_get_carries_path_query_cwd_and_basic_auth() {
        let (origin, server) = fake_kernel(Duration::ZERO).await;
        let client = kernel_client();
        let mut r = req("/web/chat/sessions");
        r.query = "root=".into();
        r.cwd = "C:\\proj 中文".into();
        let auth = Some(("admin".to_string(), "s3cret".to_string()));
        let res = forward_to_kernel(&client, &origin, &auth, &r).await;
        assert_eq!(res.status, 200);
        let echo: serde_json::Value = serde_json::from_str(&res.body).unwrap();
        assert_eq!(echo["method"], "GET");
        assert_eq!(echo["path"], "/web/chat/sessions");
        assert_eq!(echo["query"], "root=");
        assert_eq!(echo["cwd"], percent_encode("C:\\proj 中文"));
        assert_eq!(echo["auth"], basic_auth_header(&auth).unwrap());
        server.abort();
    }

    #[tokio::test]
    async fn forward_post_passes_body_and_content_type_verbatim() {
        let (origin, server) = fake_kernel(Duration::ZERO).await;
        let client = kernel_client();
        let mut r = req("/web/chat/input");
        r.method = "POST".into();
        r.body = r#"{"sessionId":"work-1","input":"你好"}"#.into();
        r.content_type = "application/json".into();
        let res = forward_to_kernel(&client, &origin, &None, &r).await;
        assert_eq!(res.status, 200);
        let echo: serde_json::Value = serde_json::from_str(&res.body).unwrap();
        assert_eq!(echo["method"], "POST");
        assert_eq!(echo["body"], r.body);
        assert_eq!(echo["contentType"], "application/json");
        // 未配置 Basic Auth / cwd 时不得出现对应头。
        assert_eq!(echo["auth"], "");
        assert_eq!(echo["cwd"], "");
        // form 路径同样原样透传。
        r.path = "/web/chat/interrupt".into();
        r.body = "sessionId=work-1&runId=r1".into();
        r.content_type = "application/x-www-form-urlencoded".into();
        let res = forward_to_kernel(&client, &origin, &None, &r).await;
        let echo: serde_json::Value = serde_json::from_str(&res.body).unwrap();
        assert_eq!(echo["contentType"], "application/x-www-form-urlencoded");
        assert_eq!(echo["body"], "sessionId=work-1&runId=r1");
        server.abort();
    }

    #[tokio::test]
    async fn forward_rejects_non_whitelisted_path_and_method() {
        let (origin, server) = fake_kernel(Duration::ZERO).await;
        let client = kernel_client();
        let res = forward_to_kernel(&client, &origin, &None, &req("/web/terminal")).await;
        assert_eq!(res.status, 403);
        let mut r = req("/web/chat/meta");
        r.method = "DELETE".into();
        let res = forward_to_kernel(&client, &origin, &None, &r).await;
        assert_eq!(res.status, 403);
        server.abort();
    }

    // ── 根目录闸门（防远程任意文件读取）──

    #[test]
    fn query_root_of_reads_and_decodes_the_root_param() {
        assert_eq!(query_root_of("root="), Some(String::new()));
        assert_eq!(query_root_of("root"), Some(String::new()));
        assert_eq!(query_root_of("sessionId=work-1"), None);
        assert_eq!(
            query_root_of("sessionId=w&root=C%3A%5Cproj%20x"),
            Some("C:\\proj x".to_string())
        );
        // 前导 ? 与参数顺序都不影响
        assert_eq!(
            query_root_of("?a=1&root=D%3A%2Fwork&b=2"),
            Some("D:/work".to_string())
        );
    }

    #[tokio::test]
    async fn root_scoped_paths_reject_unregistered_roots() {
        // 空 root / 无 root 键 = 用内核自身 workspace，放行
        assert!(root_scope_allowed(""));
        assert!(root_scope_allowed("   "));
        // 未注册的绝对路径必须被拒——这正是「远程任意文件读取」的入口形态
        assert!(!root_scope_allowed("C:\\Windows\\System32"));
        assert!(!root_scope_allowed("/etc"));

        let (origin, server) = fake_kernel(Duration::ZERO).await;
        let client = kernel_client();
        // query root 越权 → 403，且不得打到内核
        let mut r = req("/web/chat/filer/read");
        r.query = "path=.ssh%2Fid_rsa&root=C%3A%5CWindows".into();
        assert_eq!(
            forward_to_kernel(&client, &origin, &None, &r).await.status,
            403
        );
        // cwd 头同样能改解析根，也要拦
        let mut r2 = req("/web/chat/filer/read");
        r2.query = "path=.ssh%2Fid_rsa".into();
        r2.cwd = "C:\\Windows".into();
        assert_eq!(
            forward_to_kernel(&client, &origin, &None, &r2).await.status,
            403
        );
        // 空 root 的合法请求照常转发
        let mut ok = req("/web/chat/filer/read");
        ok.query = "path=README.md&root=".into();
        let res = forward_to_kernel(&client, &origin, &None, &ok).await;
        assert_eq!(res.status, 200);
        server.abort();
    }

    #[test]
    fn filer_raw_is_not_allowlisted() {
        // 字节流端点过不了字符串信封，且上限 50MB；移动端从不调用它。
        assert!(!ALLOWED_PATHS.contains(&"/web/chat/filer/raw"));
        assert!(!ALLOWED_PATHS.contains(&"/web/chat/filer/write"));
        assert!(!ALLOWED_PATHS.contains(&"/web/chat/changes/undo/file"));
    }

    #[tokio::test]
    async fn forward_unreachable_kernel_is_502_envelope() {
        // 绑定后立即释放端口：几乎必然无人监听（loopback 拒绝连接）。
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let client = kernel_client();
        let res = forward_to_kernel(&client, &origin, &None, &req("/web/chat/meta")).await;
        assert_eq!(res.status, 502);
        assert_eq!(
            res.body,
            r#"{"code":502,"description":"kernel unreachable"}"#
        );
        assert_eq!(res.req_id, "r-1");
    }

    #[tokio::test]
    async fn forward_timeout_is_502() {
        // 生产契约：30s（常量断言防漂移）。真实超时路径用参数化超时击杀：
        // 假内核睡 5s，请求超时 300ms → 必须走 Err 分支回 502 信封。
        assert_eq!(KERNEL_REQ_TIMEOUT, Duration::from_secs(30));
        let (origin, server) = fake_kernel(Duration::from_secs(5)).await;
        let client = kernel_client();
        let res = forward_to_kernel_with_timeout(
            &client,
            &origin,
            &None,
            &req("/web/chat/meta"),
            Duration::from_millis(300),
        )
        .await;
        assert_eq!(res.status, 502);
        assert_eq!(
            res.body,
            r#"{"code":502,"description":"kernel unreachable"}"#
        );
        assert_eq!(res.req_id, "r-1");
        server.abort();
    }

    // ── gate 订阅表 ──

    /// 起一个假 gate WS：升级后推两帧（text + done），随后保持连接。
    async fn fake_gate() -> (String, tokio::task::JoinHandle<()>) {
        use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
        use axum::routing::get;
        let app = axum::Router::new().route(
            "/web/gate",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut socket: WebSocket| async move {
                    let _ = socket
                        .send(Message::Text(
                            r#"{"type":"text","sessionId":"work-1","eventSeq":1,"text":"hi"}"#
                                .into(),
                        ))
                        .await;
                    let _ = socket
                        .send(Message::Text(
                            r#"{"type":"done","sessionId":"work-1","phase":"done"}"#.into(),
                        ))
                        .await;
                    // 保持连接直到对端关闭（linger 语义由订阅侧负责）。
                    while let Some(Ok(_)) = socket.recv().await {}
                })
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (origin, task)
    }

    #[tokio::test]
    async fn gate_subscription_forwards_frames_in_envelopes() {
        let (origin, server) = fake_gate().await;
        let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let sinks = PeerSinks::new();
        sinks.add(out_tx.clone());
        let cancel = CancellationToken::new();
        let mut subs = GateSubs::new();
        subs.ensure("work-1", &origin, &None, &sinks, &cancel);
        let first = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
            .await
            .expect("frame timeout")
            .expect("channel closed");
        let v: serde_json::Value = serde_json::from_str(&first).unwrap();
        assert_eq!(v["type"], "frame");
        assert_eq!(v["sessionId"], "work-1");
        assert_eq!(v["payload"]["type"], "text");
        assert_eq!(v["payload"]["text"], "hi");
        let second = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
            .await
            .expect("done frame timeout")
            .expect("channel closed");
        let v: serde_json::Value = serde_json::from_str(&second).unwrap();
        assert_eq!(v["payload"]["type"], "done");
        // done 后订阅仍在（60s linger），ensure 幂等命中不重开。
        assert_eq!(subs.map.len(), 1);
        subs.abort_all();
        cancel.cancel();
        server.abort();
    }

    #[tokio::test]
    async fn gate_subs_are_idempotent_and_abort_all_clears() {
        let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let sinks = PeerSinks::new();
        sinks.add(out_tx.clone());
        let cancel = CancellationToken::new();
        let mut subs = GateSubs::new();
        // 指向一个不存在的内核端口：订阅任务会进入重试循环但不 panic。
        subs.ensure("work-1", "http://127.0.0.1:1", &None, &sinks, &cancel);
        assert_eq!(subs.map.len(), 1);
        subs.ensure("work-1", "http://127.0.0.1:1", &None, &sinks, &cancel);
        assert_eq!(subs.map.len(), 1, "ensure must be idempotent");
        // 非法 sessionId 不建订阅。
        subs.ensure("../evil", "http://127.0.0.1:1", &None, &sinks, &cancel);
        assert_eq!(subs.map.len(), 1);
        subs.abort_all();
        assert!(subs.map.is_empty());
        cancel.cancel();
        // v2：`sinks` 自己也持有 sender 克隆，因此单靠 drop(out_tx) 通道不会关闭。
        // 这里断言的是「订阅表已清空、没有任何存活订阅再往这条通道写帧」——
        // 用 try_recv 立即取，通道里不该再有东西，且绝不能 await（会永久挂起）。
        assert!(
            out_rx.try_recv().is_err(),
            "no subscription may still be writing frames"
        );
    }

    // ── 出站扇出回归锁 ──
    //
    // 这组测试锁的是「多条 sink 并存时各自收到一份」以及
    // 「单条 sink 死掉只剔除它自己」——若实现退化成单一 out_tx，
    // 多传输并存时内核帧就会漏发（或把一条传输的帧灌进另一条）。

    #[test]
    fn fan_out_delivers_to_every_registered_sink() {
        let sinks = PeerSinks::new();
        let (a_tx, mut a_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (b_tx, mut b_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        sinks.add(a_tx);
        sinks.add(b_tx);
        assert_eq!(sinks.len(), 2);
        assert!(sinks.send_all("{\"type\":\"frame\"}"));
        assert_eq!(a_rx.try_recv().unwrap(), "{\"type\":\"frame\"}");
        assert_eq!(
            b_rx.try_recv().unwrap(),
            "{\"type\":\"frame\"}",
            "every sink must get the frame"
        );
    }

    #[test]
    fn dead_sink_is_dropped_without_affecting_the_others() {
        let sinks = PeerSinks::new();
        let (live_tx, mut live_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (dead_tx, dead_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        sinks.add(dead_tx);
        sinks.add(live_tx);
        drop(dead_rx); // 对端接收端消失
        assert!(sinks.send_all("x"), "live sink remains");
        assert_eq!(sinks.len(), 1, "dead sink must be evicted");
        assert_eq!(live_rx.try_recv().unwrap(), "x");
    }

    #[test]
    fn remove_evicts_exactly_one_sink_and_is_idempotent() {
        let sinks = PeerSinks::new();
        let (a_tx, mut a_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (b_tx, mut b_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let a = sinks.add(a_tx);
        let b = sinks.add(b_tx);
        sinks.remove(a);
        sinks.remove(a); // 幂等
        assert_eq!(sinks.len(), 1);
        assert!(sinks.send_all("y"));
        assert!(a_rx.try_recv().is_err(), "removed sink must not receive");
        assert_eq!(b_rx.try_recv().unwrap(), "y");
        sinks.remove(b);
        assert!(
            !sinks.send_all("z"),
            "no sink left → send_all reports false"
        );
    }

    #[test]
    fn send_all_reports_false_when_no_sink_survives() {
        let sinks = PeerSinks::new();
        assert!(!sinks.send_all("nobody"), "empty table must report false");
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        sinks.add(tx);
        drop(rx);
        assert!(!sinks.send_all("gone"));
        assert_eq!(sinks.len(), 0);
    }

    /// req 必须走 `PeerSession` 的同一套白名单校验，
    /// 且 `res` 只回到发请求的那条传输——**绝不**扇出给其它 sink。
    #[tokio::test]
    async fn res_replies_only_to_the_originating_transport() {
        let session = PeerSession::new(
            "http://127.0.0.1:1",
            &None,
            &kernel_client(),
            PeerSinks::new(),
            &CancellationToken::new(),
        );
        let (own_tx, mut own_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (_other_tx, mut other_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        // 白名单外的路径：应回 403，且只回到发起方。
        session.dispatch(
            r#"{"type":"req","reqId":"r-1","method":"GET","path":"/web/chat/filer/raw"}"#,
            &own_tx,
        );
        let res = tokio::time::timeout(Duration::from_secs(5), own_rx.recv())
            .await
            .expect("res timeout")
            .expect("channel closed");
        let v: serde_json::Value = serde_json::from_str(&res).unwrap();
        assert_eq!(v["type"], "res");
        assert_eq!(v["reqId"], "r-1");
        assert_eq!(v["status"], 403, "non-whitelisted path must be refused");
        assert!(
            other_rx.try_recv().is_err(),
            "res must not fan out to other transports"
        );
    }

    // ── 移动端连接器 OAuth：桌面端代开系统浏览器 ──

    /// 只有 /auth/start 的成功响应里带 https 授权页地址时才取 URL；
    /// 其余形态（ok:false / 缺字段 / 非 https）一律 None —— 绝不把任意链接
    /// 交给系统浏览器打开。
    #[test]
    fn oauth_url_from_res_accepts_only_https_success() {
        // 成功响应：取到 https 授权页
        assert_eq!(
            oauth_url_from_res(
                r#"{"ok":true,"authorizationUrl":"https://auth.example.com/authorize?state=abc"}"#
            )
            .as_deref(),
            Some("https://auth.example.com/authorize?state=abc")
        );
        // ok:false（内核业务失败）→ 不开浏览器
        assert!(oauth_url_from_res(r#"{"ok":false,"error":"no auth declared"}"#).is_none());
        // 缺 authorizationUrl / 空串 → 不动作
        assert!(oauth_url_from_res(r#"{"ok":true}"#).is_none());
        assert!(oauth_url_from_res(r#"{"ok":true,"authorizationUrl":"   "}"#).is_none());
        // 非 https（http / javascript: / file:）→ 拒绝，纵深防御
        assert!(oauth_url_from_res(
            r#"{"ok":true,"authorizationUrl":"http://auth.example.com/a"}"#
        )
        .is_none());
        assert!(
            oauth_url_from_res(r#"{"ok":true,"authorizationUrl":"javascript:alert(1)"}"#).is_none()
        );
        assert!(oauth_url_from_res(
            r#"{"ok":true,"authorizationUrl":"file:///C:/Windows/System32/calc.exe"}"#
        )
        .is_none());
        // 非 JSON（内核 502 信封等）→ 不崩溃、不动作
        assert!(oauth_url_from_res(r#"{"code":502,"description":"kernel unreachable"}"#).is_none());
        assert!(oauth_url_from_res("not json").is_none());
    }

    #[tokio::test]
    async fn ping_is_answered_on_the_same_transport() {
        let session = PeerSession::new(
            "http://127.0.0.1:1",
            &None,
            &kernel_client(),
            PeerSinks::new(),
            &CancellationToken::new(),
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        session.dispatch(r#"{"type":"ping"}"#, &tx);
        assert_eq!(rx.recv().await.unwrap(), r#"{"type":"pong"}"#);
    }

    // ── 错误分类 ──

    // ── 启动就绪闸门（生产事故回归）──
    //
    // 事故：backend_ready 用 send(true) 广播，device_link 晚于广播 subscribe，
    // 通知被 tokio watch 静默丢弃，link_loop 永久卡在闸门 → 设备表始终为空。

    #[test]
    fn kernel_gate_truth_table() {
        assert_eq!(kernel_gate(true, false), KernelGate::Ready);
        // 就绪后转发失败属于另一回事（回 502），优先级必须高于 failed。
        assert_eq!(kernel_gate(true, true), KernelGate::Ready);
        assert_eq!(kernel_gate(false, true), KernelGate::Failed);
        assert_eq!(kernel_gate(false, false), KernelGate::Wait);
    }

    #[test]
    fn watch_send_without_receiver_drops_value_but_send_replace_keeps_it() {
        // 复刻 lib.rs 修复前的竞速：广播时还没有任何订阅者。
        let (tx, _rx) = tokio::sync::watch::channel(false);
        // 把初始 receiver 丢掉，模拟 device_link 尚未被拉起。
        drop(_rx);
        assert!(
            tx.send(true).is_err(),
            "send() must fail with zero receivers"
        );
        assert!(
            !*tx.borrow(),
            "failed send() must NOT update the watched value"
        );
        // 晚到的订阅者只看到 false —— 这正是旧实现永久卡死的根因。
        let late = tx.subscribe();
        assert!(!*late.borrow());

        // 修复口径：send_replace 无论有无 receiver 都写入，晚到订阅者立刻见 true。
        let (tx2, rx2) = tokio::sync::watch::channel(false);
        drop(rx2);
        tx2.send_replace(true);
        let late2 = tx2.subscribe();
        assert!(
            *late2.borrow(),
            "late subscriber must see the ready broadcast"
        );
    }

    #[test]
    fn auth_errors_are_classified_for_the_link_loop() {
        assert!(matches!(
            classify_auth_error("Unauthorized [AUTH_SESSION_REVOKED]"),
            LinkError::Terminal(_)
        ));
        assert!(matches!(
            classify_auth_error("尚未登录"),
            LinkError::Terminal(_)
        ));
        assert!(matches!(
            classify_auth_error("无法连接后台: timeout"),
            LinkError::Transient(_)
        ));
        let e = anyhow::anyhow!("WebSocket handshake failed: HTTP error: 401 Unauthorized");
        assert!(matches!(classify_ws_error(&e), LinkError::Unauthorized));
        let e = anyhow::anyhow!("connection reset");
        assert!(matches!(classify_ws_error(&e), LinkError::Transient(_)));
    }
}
