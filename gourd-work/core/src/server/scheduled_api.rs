//! Scheduled task HTTP endpoints (list/get/add/update/remove/toggle/trigger/history/run).
//!
//! 【2026-12-17 提交通道修复 · P0】
//! 桌面端定时任务表单**一律**用 `FormData` 提交（`app-automation.js` 的 `apiPostForm`：
//! 带附件时文件字节进不了普通表单编码，所以有 FormData 就统一走它）。而 add / update
//! 此前用的是 axum 的 `Form<T>` —— 它只认 `application/x-www-form-urlencoded`，遇到
//! multipart 直接 **415 InvalidFormContentType**。表现是：界面照常走「保存成功」分支，
//! 实际请求被内核拒绝，任务根本没建 / 没改；连接器选集、电脑控制这些新字段更是从来
//! 没进过内核。
//! 现改为本文件自带的 `ScheduledPayload<T>`：JSON / urlencoded 走 `FlexBody`（三通道同一套
//! 解码口径），multipart 自己解析 —— 文本字段照旧解码，文件 part 的字节落盘到任务
//! 自己的附件目录。

use std::sync::Arc;

use axum::extract::{FromRequest, Multipart, Query, Request, State};
use axum::{Form, Json};

use super::flex_body::{FlexBody, FlexBodyRejection};
use super::AppState;
use crate::scheduled_task::ScheduledTask;

#[derive(serde::Deserialize, Default)]
pub struct ScheduledQuery {
    #[serde(rename = "sessionId", default)]
    pub session_id: String,
    #[serde(rename = "taskId", default)]
    pub task_id: String,
    /// 单次执行记录的 id（只有 /web/chat/scheduled/run 用）
    #[serde(rename = "runId", default)]
    pub run_id: String,
}

fn invalid_session() -> Json<serde_json::Value> {
    Json(serde_json::json!({"code": 400, "description": "Invalid sessionId"}))
}

fn valid_session(id: &str) -> bool {
    !id.is_empty() && !id.contains("..") && !id.contains('/') && !id.contains('\\')
}

/// `taskId` 会被直接拼成 `<workspace>/.gwork/scheduled/<taskId>/` 当目录名，且 update 的
/// 附件**先落盘再进 scheduler**（见 `save_task_attachments`）—— 不校验的话
/// `taskId=../../..` 能把上传的字节写到 `.gwork/scheduled/` 之外的任意可写目录。
/// 与 `valid_session` 同一口径（禁 `..` / `/` / `\`），外加 Windows 盘符冒号。
fn valid_task_id(id: &str) -> bool {
    !id.is_empty()
        && !id.contains("..")
        && !id.contains('/')
        && !id.contains('\\')
        && !id.contains(':')
}

/// GET /web/chat/scheduled/list
pub async fn list(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ScheduledQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&q.session_id) {
        return invalid_session();
    }
    let tasks = state.scheduled_scheduler.list_all(&q.session_id).await;
    let data: Vec<serde_json::Value> = tasks.iter().map(|t| t.to_json()).collect();
    Json(serde_json::json!({"code": 200, "data": data}))
}

/// GET /web/chat/scheduled/get
pub async fn get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ScheduledQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&q.session_id) {
        return invalid_session();
    }
    if q.task_id.is_empty() {
        return Json(serde_json::json!({"code": 400, "description": "taskId is required"}));
    }
    match state.scheduled_scheduler.get(&q.task_id).await {
        Some(t) => Json(serde_json::json!({"code": 200, "data": t.to_json()})),
        None => Json(serde_json::json!({"code": 404, "description": "Task not found"})),
    }
}

/// GET /web/chat/scheduled/history — 某任务的历次执行索引（新的在前）。
///
/// 【2026-12-16 右侧栏运行记录】返回**轻量索引**（runId / 时间 / 三档状态 / 耗时 /
/// 摘要 / 步骤数），不搬答复全文：一个任务一周能跑上百次，把每次的答复全文都塞进
/// 列表响应会直接把右栏撑爆。点开某一次再打 `/web/chat/scheduled/run` 取详情。
///
/// `running` 是任务当前的运行态（`ScheduledTask.running` 不落盘，只能从这里拿）：
/// 界面据此在列表最上面插一条「运行中」占位卡，否则刚触发的那几秒右栏看着像没反应。
pub async fn history(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ScheduledQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&q.session_id) {
        return invalid_session();
    }
    if q.task_id.is_empty() {
        return Json(serde_json::json!({"code": 400, "description": "taskId is required"}));
    }
    let Some(task) = state.scheduled_scheduler.get(&q.task_id).await else {
        return Json(serde_json::json!({"code": 404, "description": "Task not found"}));
    };
    let runs = state.scheduled_scheduler.history(&q.task_id).await;
    Json(serde_json::json!({
        "code": 200,
        "data": {
            "taskId": q.task_id,
            "running": task.running,
            "sessionId": task.runtime_session_id,
            "runs": runs,
        }
    }))
}

/// GET /web/chat/scheduled/run — 单次执行的完整产物（生效指令 / 答复全文 / 工具步骤）。
///
/// 老记录（本版本之前落的索引条目没有 `runs/<runId>.json`）由 `run_detail` 退化成
/// 「用索引字段拼一份详情」返回，而不是 404 —— 用户点历史那一条不该看到空白。
pub async fn run(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ScheduledQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&q.session_id) {
        return invalid_session();
    }
    if q.task_id.is_empty() {
        return Json(serde_json::json!({"code": 400, "description": "taskId is required"}));
    }
    // 【codereview 2026-12-16】先确认任务存在，再碰磁盘。
    //
    // taskId 会被直接拼成 `<workspace>/.gwork/scheduled/<taskId>/` 当目录名。`run_detail`
    // 是本文件唯一一处「不经调度器、直接按 taskId 读文件」的路径：不校验存在性的话
    // `taskId=../..` 能把 `runs/<runId>.json`（runId 已净化，只可能命中 *.json）读到
    // scheduled 目录之外 —— 例如 `taskId=..&runId=global-scheduled-tasks` 命中
    // `.gwork/sessions/global-scheduled-tasks.json`。`/history` 一直有这道闸（它要回 running），
    // `/run` 必须同口径；顺带把「任务不存在」的语义统一成 404 而不是 404 Run not found。
    if state.scheduled_scheduler.get(&q.task_id).await.is_none() {
        return Json(serde_json::json!({"code": 404, "description": "Task not found"}));
    }
    match state
        .scheduled_scheduler
        .run_detail(&q.task_id, &q.run_id)
        .await
    {
        Some(d) => Json(serde_json::json!({"code": 200, "data": d})),
        None => Json(serde_json::json!({"code": 404, "description": "Run not found"})),
    }
}

#[derive(serde::Deserialize, Default)]
pub struct ScheduledAddForm {
    #[serde(rename = "sessionId", default)]
    pub session_id: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(rename = "intervalMinutes", default)]
    pub interval_minutes: Option<u32>,
    #[serde(default)]
    pub cron: Option<String>,
    #[serde(rename = "goalCondition", default)]
    pub goal_condition: Option<String>,
    #[serde(rename = "maxIterations", default)]
    pub max_iterations: Option<u32>,
    #[serde(rename = "runNow", default)]
    pub run_now: Option<bool>,
    #[serde(rename = "taskWorkspace", default)]
    pub task_workspace: Option<String>,
    #[serde(rename = "modelName", default)]
    pub model_name: Option<String>,
    #[serde(rename = "thinkingDepth", default)]
    pub thinking_depth: Option<String>,
    #[serde(rename = "contextLength", default)]
    pub context_length: Option<String>,
    #[serde(rename = "accessMode", default)]
    pub access_mode: Option<String>,
    /// 连接器选集（JSON 数组字符串，与 /web/chat/mcp/servers 同格式）。
    /// 不传 / 空串 = 未设置；运行时按「一个连接器都不放行」处理（fail-closed，
    /// 见 scheduled_runner 的连接器轴 —— 2026-12-23 用户报障「创建时没选、执行时全开」）。
    #[serde(rename = "mcpServers", default)]
    pub mcp_servers: Option<String>,
    /// 电脑控制开关（任务级，与聊天输入框下方那个开关同一语义）。
    ///
    /// 缺字段 = 不交出键鼠（默认必须安全）；只有用户在风险确认框里显式同意后
    /// 前端才发 `"true"`。判定与 `/web/chat/computer/select` 逐字同口径（fail-closed）。
    #[serde(rename = "computerUse", default)]
    pub computer_use: Option<String>,
    #[serde(rename = "boundSessionId", default)]
    pub bound_session_id: Option<String>,
    /// 生效起点（RFC3339，可空）。空 = 立即生效（桌面端旧行为不变）。
    /// 移动端「新建定时任务」的有效期区间用它表达开始日期。
    #[serde(rename = "startAt", default)]
    pub start_at: Option<String>,
    /// 失效时刻（RFC3339，可空）。空 = 沿用默认 7 天有效期。
    /// 移动端传「结束日期当天 23:59:59 本地时间」对应的 UTC 时刻。
    #[serde(rename = "expireAt", default)]
    pub expire_at: Option<String>,
}

/// POST /web/chat/scheduled/add
pub async fn add(
    State(state): State<Arc<AppState>>,
    payload: ScheduledPayload<ScheduledAddForm>,
) -> Json<serde_json::Value> {
    let ScheduledPayload { form, files, .. } = payload;
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    if form.prompt.trim().is_empty() {
        return Json(serde_json::json!({"code": 400, "description": "prompt is required"}));
    }
    let mut task = ScheduledTask::default();
    task.prompt = form.prompt;
    task.name = form.name;
    task.interval_minutes = form.interval_minutes.unwrap_or(5);
    /* cron（2026-12-23 · fail-closed）：非法表达式直接 400，绝不静默退化成间隔模式。
    空串 / 纯空白 = 没有 cron（纯间隔模式）；必须在这里就归一，否则空串会原样落盘成
    `cron: ""`，调度时既不是合法表达式、也不是「无 cron」，任务会永远不跑。 */
    match crate::scheduled_task::ScheduledScheduler::normalize_cron(form.cron.as_deref()) {
        Ok(v) => task.cron = v,
        Err(msg) => return Json(serde_json::json!({"code": 400, "description": msg})),
    }
    task.goal_condition = form.goal_condition;
    task.max_iterations = form.max_iterations;
    task.run_now = form.run_now;
    task.workspace = form.task_workspace;
    task.model_name = form.model_name;
    task.thinking_depth = form.thinking_depth;
    // 空串 = 未设置（跟随默认 256K）；非法数字直接 400，不静默丢弃。
    match parse_context_length_field(form.context_length.as_deref()) {
        Ok(v) => task.context_length = v,
        Err(msg) => return Json(serde_json::json!({"code": 400, "description": msg})),
    }
    task.access_mode = form.access_mode;
    task.bound_session_id = form.bound_session_id;
    // 连接器选集：必须走 JSON 数组字符串，非法输入直接 400 拒绝——静默丢成 None
    // 会让任务「看起来选了连接器」实际跑成未设置（与聊天 /web/chat/mcp/servers 同口径）。
    match parse_mcp_servers_field(form.mcp_servers.as_deref()) {
        Ok(picked) => task.mcp_servers = picked,
        Err(msg) => {
            return Json(serde_json::json!({"code": 400, "description": msg}));
        }
    }
    // 电脑控制：缺字段 = None = 不交出键鼠；只有显式真值才开。
    task.computer_use = parse_computer_use_field(form.computer_use.as_deref());
    if let Some(v) = form.start_at {
        if !v.trim().is_empty() {
            task.start_at = v;
        }
    }
    if let Some(v) = form.expire_at {
        // 非法时间一律拒绝而不是静默丢弃：有效期是用户显式填的，
        // 悄悄按「7 天后过期」处理会让任务在用户预期之外消失。
        match chrono::DateTime::parse_from_rfc3339(v.trim()) {
            Ok(t) => task.expire_at = t.with_timezone(&chrono::Utc).to_rfc3339(),
            Err(_) => {
                return Json(serde_json::json!({
                    "code": 400,
                    "description": "expireAt must be an RFC3339 timestamp"
                }));
            }
        }
    }

    /* 附件落盘（任务自己的 uploads/）。必须**先于** scheduler.add 完成才能把路径写进任务，
    因此 add 失败时这里已经写了字节 —— 必须在 Err 分支把它们删掉（见下方）。
    【codereview 2026-12-17 · P1】任何一个 part 落盘失败都整体拒绝，不建这个任务：
    用户传了 3 个附件、只存上 2 个却回 200，比直接失败更糟（用户无从发现少了东西）。 */
    let scheduled_dir = state.scheduled_scheduler.scheduled_dir_pub(&task.id);
    let (paths, types) = match save_task_attachments(&state, &task.id, &files) {
        Ok(v) => v,
        Err(msg) => return Json(serde_json::json!({"code": 400, "description": msg})),
    };
    task.attachment_paths = paths;
    task.attachment_types = types;
    // add 失败时要删的清单必须**在 move 之前**取出来（task 整个交给 scheduler.add 了）
    let saved_paths = task.attachment_paths.clone().unwrap_or_default();

    match state.scheduled_scheduler.add(task).await {
        Ok(id) => Json(serde_json::json!({"code": 200, "data": id})),
        Err(e) => {
            // 【codereview 2026-12-17 · P1】任务没建成（唯一失败原因是超过 100 个上限），
            // 刚落盘的附件字节没有任何人引用 —— 删掉，否则 `.gwork/scheduled/<id>/uploads/`
            // 会随每次失败的创建越堆越多。
            cleanup_saved_attachments(&scheduled_dir, &saved_paths);
            Json(serde_json::json!({"code": 400, "description": e}))
        }
    }
}

/// `contextLength` 表单字段 → 任务级上下文窗口。
///
///   · 字段缺失 / 空串 → `Ok(None)`：未设置，运行时跟随默认（256K）/ 绑定会话；
///   · 合法整数 → `Ok(Some(n))`；
///   · 其它任何输入 → `Err(msg)`：调用方回 400。
///
/// 【codereview 2026-12-17 · P0】字段类型**不能**声明成 `Option<i64>`：前端在「未设置」
/// 时发的是空串，而 `serde_urlencoded` 对 `Option<T>` 一律 `visit_some` 再 `parse::<T>`，
/// 空串解析 i64 必失败 → 整个请求 400。也就是说「没设上下文长度」这个**最常见**的默认态
/// 会让保存直接失败。改成 `Option<String>` 交给这里判，非法值再显式 400。
fn parse_context_length_field(raw: Option<&str>) -> Result<Option<i64>, String> {
    const ERR: &str = "contextLength must be an integer";
    let v = raw.unwrap_or("").trim();
    if v.is_empty() {
        return Ok(None);
    }
    v.parse::<i64>().map(Some).map_err(|_| ERR.to_string())
}

/// `true` / `1` / `on` / `yes`（大小写不敏感）才算开；其余一律关。
///
/// 与 `/web/chat/computer/select` 的判定逐字同口径（见 mod.rs `chat_computer_select`）：
/// fail-closed —— 任何含糊的输入都必须落在「关」上。宁可少给能力，绝不多交出键鼠。
/// 字段缺失返回 `None`，调用方据此区分「没表态」（add → 不交出；update → 不改）。
fn parse_computer_use_field(raw: Option<&str>) -> Option<bool> {
    let v = raw?.trim().to_ascii_lowercase();
    Some(matches!(v.as_str(), "true" | "1" | "on" | "yes"))
}

/// 把 multipart 里的文件 part 存进任务自己的附件目录（`.gwork/scheduled/<taskId>/uploads/`）。
///
/// 返回 `(paths, types)`：两者按序一一对应，路径是 session-relative 的 `uploads/<name>`，
/// 与聊天附件同一套读取口径（运行时按 `resolve_attachment_path` 就能解析到）。
///
/// 【codereview 2026-12-17 · P1】用户传了 N 个文件就必须落盘 N 个 —— 一个都不能少。
/// 旧实现「单个失败不致命，continue 跳过」，于是传 3 个文件只存上 2 个时接口照样回 200，
/// 界面显示「保存成功、三个附件都在」，而任务里只有两个：这种静默丢失比直接失败更糟，
/// 因为用户无从发现。任何一个 part 落盘失败都整体拒绝（调用方回 400，任务不创建）。
/// `files` 为空 → `(None, None)`，与「没传附件」不可区分 —— 绝不能写空数组把旧附件清掉。
fn save_task_attachments(
    state: &Arc<AppState>,
    task_id: &str,
    files: &[(String, String, Vec<u8>)],
) -> Result<(Option<Vec<String>>, Option<Vec<String>>), String> {
    if files.is_empty() {
        return Ok((None, None));
    }
    let scheduled_dir = state.scheduled_scheduler.scheduled_dir_pub(task_id);
    let mut paths: Vec<String> = Vec::with_capacity(files.len());
    let mut types: Vec<String> = Vec::with_capacity(files.len());
    for (name, declared, bytes) in files {
        let safe = crate::attachments::truncate_attachment_name(name);
        let Some(saved) =
            crate::attachments::save_attachment(&scheduled_dir, &safe, declared, bytes)
        else {
            // 已落盘的前几个要清掉：否则这次被拒的请求会在任务目录里留下没人引用的孤儿文件。
            cleanup_saved_attachments(&scheduled_dir, &paths);
            return Err(format!("cannot save attachment `{}`", name));
        };
        paths.push(saved.path);
        types.push(saved.attach_type);
    }
    Ok((Some(paths), Some(types)))
}

/// 删掉本次请求刚落盘、随后因整体失败而作废的附件字节（只删本次写下的那几个）。
fn cleanup_saved_attachments(scheduled_dir: &std::path::Path, paths: &[String]) {
    for p in paths {
        if let Some(abs) = crate::attachments::resolve_attachment_path(scheduled_dir, p) {
            let _ = std::fs::remove_file(abs);
        }
    }
}

/// `mcpServers` 表单字段 → 连接器选集（`/web/chat/mcp/servers` 同口径）。
///
///   · 字段缺失 / 空串 → `Ok(None)`：**未设置**（运行时一个连接器都不放行，见 scheduled_runner）；
///   · `Ok(Some(names))`：带了选集，含空数组（= 一个连接器都不给）；
///   · 其他任何输入 → `Err(msg)`：调用方回 400。绝不静默退化 —— 丢成 `None` 会让用户
///     以为连接器选好了、实际不是他提交的那份；悄悄滤成 `[]` 又会让「选了连接器」变成「一个不给」。
fn parse_mcp_servers_field(raw: Option<&str>) -> Result<Option<Vec<String>>, String> {
    const ERR: &str = "mcpServers must be a JSON array of names";
    let v = raw.unwrap_or("").trim();
    if v.is_empty() {
        return Ok(None);
    }
    let parsed: serde_json::Value = serde_json::from_str(v).map_err(|_| ERR.to_string())?;
    let items = match parsed {
        serde_json::Value::Array(items) => items,
        _ => return Err(ERR.to_string()),
    };
    let mut names: Vec<String> = Vec::with_capacity(items.len());
    for item in &items {
        // 元素必须是字符串：`["a",1]` 靠 filter_map 悄悄丢掉 = 替用户改了他提交的选集。
        match item.as_str() {
            Some(s) => names.push(s.trim().to_string()),
            None => return Err(ERR.to_string()),
        }
    }
    // 空串不是连接器名：整条剔除（`[""]` 与 `[]` 同义 = 一个都不给）。
    names.retain(|s| !s.is_empty());
    Ok(Some(names))
}

#[derive(serde::Deserialize, Default)]
pub struct ScheduledUpdateForm {
    #[serde(rename = "sessionId", default)]
    pub session_id: String,
    #[serde(rename = "taskId", default)]
    pub task_id: String,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(rename = "intervalMinutes", default)]
    pub interval_minutes: Option<u32>,
    #[serde(default)]
    pub cron: Option<String>,
    #[serde(rename = "goalCondition", default)]
    pub goal_condition: Option<String>,
    #[serde(rename = "maxIterations", default)]
    pub max_iterations: Option<u32>,
    #[serde(rename = "runNow", default)]
    pub run_now: Option<bool>,
    #[serde(rename = "modelName", default)]
    pub model_name: Option<String>,
    #[serde(rename = "thinkingDepth", default)]
    pub thinking_depth: Option<String>,
    #[serde(rename = "contextLength", default)]
    pub context_length: Option<String>,
    #[serde(rename = "accessMode", default)]
    pub access_mode: Option<String>,
    /// 连接器选集（JSON 数组字符串）。
    ///
    /// 字段**缺失** = 不改（optional patch）；空串 = 显式清除选集（回到「未设置」，
    /// 运行时同样一个连接器都不放行）；JSON 数组 = 整体替换。
    #[serde(rename = "mcpServers", default)]
    pub mcp_servers: Option<String>,
    /// 电脑控制开关。字段缺失 = 不改；`"true"` / `"false"` = 显式设置。
    #[serde(rename = "computerUse", default)]
    pub computer_use: Option<String>,
    #[serde(rename = "boundSessionId", default)]
    pub bound_session_id: Option<String>,
    /// 生效起点（RFC3339）。缺字段 = 不改；空串 = 清除（立即生效）。
    ///
    /// 移动端编辑表单带「有效期」区间：add 侧早就支持 startAt/expireAt，但 update 侧
    /// 原先没有这两个字段 —— 用户改掉开始日期、保存成功，任务仍按旧起点跑
    /// （patch 被静默丢弃），与之前修掉的「编辑某些字段不生效」是同一类假交互。
    #[serde(rename = "startAt", default)]
    pub start_at: Option<String>,
    /// 失效时刻（RFC3339）。缺字段 = 不改；空串 = 恢复默认（now + 7 天）。
    #[serde(rename = "expireAt", default)]
    pub expire_at: Option<String>,
}

/// POST /web/chat/scheduled/update
pub async fn update(
    State(state): State<Arc<AppState>>,
    payload: ScheduledPayload<ScheduledUpdateForm>,
) -> Json<serde_json::Value> {
    let ScheduledPayload {
        form,
        files,
        keep_paths,
    } = payload;
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    /* 【codereview 2026-12-17 · P0】taskId 必须先过形态闸，再碰磁盘。
    本次新增的附件落盘发生在 `state.scheduled_scheduler.update(...)` **之前**
    （见下方 save_task_attachments），而 update 内部才按 id 找任务 —— 也就是说
    「任务不存在」这个判断来得比「字节已经写盘」晚。`taskId` 会被直接拼成
    `<workspace>/.gwork/scheduled/<taskId>/uploads/<name>`，不校验的话
    `taskId=../../../..` 能把上传内容写到 `.gwork/scheduled/` 之外的任意可写目录。
    正确性上还有第二层收益：附件落盘后若任务不存在，update 回 404，但字节已经
    留下且没有任何人引用它（孤儿文件）。 */
    if !valid_task_id(&form.task_id) {
        return Json(serde_json::json!({"code": 400, "description": "Invalid taskId"}));
    }
    // 任务必须已存在才允许落盘：否则 update 回 404 而字节已写进一个没人认领的目录。
    if state.scheduled_scheduler.get(&form.task_id).await.is_none() {
        return Json(serde_json::json!({"code": 404, "description": "Task not found"}));
    }
    let mut patch = serde_json::Map::new();
    if let Some(v) = form.prompt {
        patch.insert("prompt".into(), serde_json::json!(v));
    }
    if let Some(v) = form.name {
        patch.insert("name".into(), serde_json::json!(v));
    }
    if let Some(v) = form.interval_minutes {
        patch.insert("intervalMinutes".into(), serde_json::json!(v));
    }
    /* cron（2026-12-23 · fail-closed）：缺字段 = 不改；空串 / 纯空白 = 清除（回到纯间隔
    模式）；非法表达式 = 400。绝不静默丢弃（用户以为改成功了），也绝不退化成间隔模式
    （写错一个字段就变成每 5 分钟跑一次）。
    ⚠ 必须在这里前置校验：`scheduler.update` 只能用 `false` 表达「拒绝」，而本层把
    false 映射成 404「任务不存在」——字段错误报成任务不存在是既有 P0 教训。 */
    if form.cron.is_some() {
        match crate::scheduled_task::ScheduledScheduler::normalize_cron(form.cron.as_deref()) {
            Ok(Some(expr)) => {
                patch.insert("cron".into(), serde_json::json!(expr));
            }
            Ok(None) => {
                patch.insert("cron".into(), serde_json::Value::Null);
            }
            Err(msg) => return Json(serde_json::json!({"code": 400, "description": msg})),
        }
    }
    if let Some(v) = form.goal_condition {
        patch.insert("goalCondition".into(), serde_json::json!(v));
    }
    if let Some(v) = form.max_iterations {
        patch.insert("maxIterations".into(), serde_json::json!(v));
    }
    if let Some(v) = form.run_now {
        patch.insert("runNow".into(), serde_json::json!(v));
    }
    if let Some(v) = form.model_name {
        patch.insert("modelName".into(), serde_json::json!(v));
    }
    if let Some(v) = form.thinking_depth {
        patch.insert("thinkingDepth".into(), serde_json::json!(v));
    }
    /* 上下文窗口（2026-12-17）：字段缺失 = 不改；空串 = 显式清除（跟随默认）；
    数字 = 设置。非法值 400 —— 与 mcpServers 同口径，不静默丢弃。 */
    if form.context_length.is_some() {
        match parse_context_length_field(form.context_length.as_deref()) {
            Ok(Some(n)) => {
                patch.insert("contextLength".into(), serde_json::json!(n));
            }
            Ok(None) => {
                patch.insert("contextLength".into(), serde_json::Value::Null);
            }
            Err(msg) => return Json(serde_json::json!({"code": 400, "description": msg})),
        }
    }
    if let Some(v) = form.access_mode {
        patch.insert("accessMode".into(), serde_json::json!(v));
    }
    if let Some(v) = form.bound_session_id {
        patch.insert("boundSessionId".into(), serde_json::json!(v));
    }

    /* 有效期（2026-12-20）：此前 update 没有这两个字段，移动端编辑「有效期」区间
    等于白改 —— 保存成功、任务仍按旧起点/旧失效时刻跑（与桌面端无该表单项无关，
    移动端表单一打开就回填着这区间，用户改它天经地义）。
    缺字段 = 不改；startAt 空串 = 清除（立即生效）；expireAt 空串 = 恢复默认 7 天；
    非空值必须是 RFC3339，非法直接 400（与 add 同口径：不静默丢弃用户显式填的时间）。 */
    if let Some(v) = form.start_at {
        let raw = v.trim().to_string();
        if raw.is_empty() {
            patch.insert("startAt".into(), serde_json::json!(""));
        } else {
            match chrono::DateTime::parse_from_rfc3339(&raw) {
                Ok(t) => {
                    patch.insert(
                        "startAt".into(),
                        serde_json::json!(t.with_timezone(&chrono::Utc).to_rfc3339()),
                    );
                }
                Err(_) => {
                    return Json(serde_json::json!({
                        "code": 400,
                        "description": "startAt must be an RFC3339 timestamp"
                    }));
                }
            }
        }
    }
    if let Some(v) = form.expire_at {
        let raw = v.trim().to_string();
        if raw.is_empty() {
            // 空串 = 恢复默认有效期（与 ScheduledTask::default 同口径：now + EXPIRE_DAYS 天）
            let at =
                chrono::Utc::now() + chrono::Duration::days(crate::scheduled_task::EXPIRE_DAYS);
            patch.insert("expireAt".into(), serde_json::json!(at.to_rfc3339()));
        } else {
            match chrono::DateTime::parse_from_rfc3339(&raw) {
                Ok(t) => {
                    patch.insert(
                        "expireAt".into(),
                        serde_json::json!(t.with_timezone(&chrono::Utc).to_rfc3339()),
                    );
                }
                Err(_) => {
                    return Json(serde_json::json!({
                        "code": 400,
                        "description": "expireAt must be an RFC3339 timestamp"
                    }));
                }
            }
        }
    }

    /* 连接器选集（2026-12-17）：此前 update 完全不接这个字段，于是「编辑定时任务时
    改连接器」永远不生效（patch 被静默丢弃），用户在表单里改了选择、保存成功，
    运行时仍按旧选集跑。
    字段缺失 = 不改（optional patch）；空串 = 显式清除选集（回到「未设置」，运行时
    同样一个连接器都不放行）；JSON 数组 = 整体替换。非法输入直接 400 —— 悄悄丢掉会让用户以为改成功了。 */
    if form.mcp_servers.is_some() {
        let raw = form.mcp_servers.as_deref().unwrap_or("").trim().to_string();
        match parse_mcp_servers_field(Some(&raw)) {
            Ok(Some(names)) => {
                patch.insert("mcpServers".into(), serde_json::json!(names));
            }
            // 空串 = 显式清除：patch 里写 null，scheduler 据此把选集置回 None
            Ok(None) => {
                patch.insert("mcpServers".into(), serde_json::Value::Null);
            }
            Err(msg) => return Json(serde_json::json!({"code": 400, "description": msg})),
        }
    }
    // 电脑控制：字段缺失 = 不改（optional patch）；给了值就显式写（含显式关闭）。
    if form.computer_use.is_some() {
        let on = parse_computer_use_field(form.computer_use.as_deref()).unwrap_or(false);
        patch.insert("computerUse".into(), serde_json::json!(on));
    }

    /* 附件（编辑态）：先给「保留清单」（决定旧附件去留），再追加本次新传的。
    keep 清单缺失 = 不动既有附件；给了清单就以清单为准（前端清空时发哨兵 `'.'`，
    这里按非法名丢弃 → 空清单 = 显式清空）。
    【codereview 2026-12-17 · P1】新附件落盘失败必须整体拒绝：否则用户明明挂了文件、
    接口却回 200，任务里一个附件都没有。落盘的字节也要清掉（任务没改，字节没人引用）。 */
    if let Some(keep) = keep_paths {
        patch.insert("attachmentKeepPaths".into(), serde_json::json!(keep));
    }
    let scheduled_dir = state.scheduled_scheduler.scheduled_dir_pub(&form.task_id);
    let mut freshly_saved: Vec<String> = Vec::new();
    if !files.is_empty() {
        match save_task_attachments(&state, &form.task_id, &files) {
            Ok((Some(paths), types)) => {
                patch.insert("attachmentPaths".into(), serde_json::json!(paths));
                patch.insert(
                    "attachmentTypes".into(),
                    serde_json::json!(types.unwrap_or_default()),
                );
                freshly_saved = paths;
            }
            // save_task_attachments 对 files 非空只会返回 Some（要么全成功要么 Err）
            Ok((None, _)) => {}
            Err(msg) => {
                return Json(serde_json::json!({"code": 400, "description": msg}));
            }
        }
    }

    /* scheduler.update 返回 false 有两种原因：任务不存在（已在入口拦过）与 patch 里
    有非法字段（前置校验拒绝）。两者都意味着「任务一个字节都没改」，但上面刚落的
    附件字节已经写盘 —— 必须清掉，否则任务目录里会留下没人引用的孤儿文件。 */
    if state
        .scheduled_scheduler
        .update(&form.task_id, serde_json::Value::Object(patch))
        .await
    {
        Json(serde_json::json!({"code": 200}))
    } else {
        cleanup_saved_attachments(&scheduled_dir, &freshly_saved);
        Json(serde_json::json!({"code": 404, "description": "Task not found"}))
    }
}

/// 表单提交体：文本字段走 `FlexBody`（JSON / urlencoded / multipart 三通道同口径），
/// multipart 的**文件字节**与「保留旧附件」清单由这里自己收。
///
/// 【为什么不能只用 `FlexBody`】它的 multipart 分支刻意跳过 file part（服务的是纯文本
/// DTO），而定时任务必须把附件字节存下来；`attachmentKeepPaths` 还是同名键多次 append，
/// `serde_urlencoded` 天生建不出序列（见 `flex_body::flex_vec_string` 的说明），只能自己收。
pub struct ScheduledPayload<T> {
    form: T,
    files: Vec<(String, String, Vec<u8>)>,
    /// 编辑态「保留的旧附件」路径清单；`None` = 本次没声明（不动既有附件）。
    keep_paths: Option<Vec<String>>,
}

#[axum::async_trait]
impl<S, T> FromRequest<S> for ScheduledPayload<T>
where
    T: serde::de::DeserializeOwned + Default,
    S: Send + Sync,
{
    type Rejection = FlexBodyRejection;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let content_type = req
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();

        if !content_type.contains("multipart/form-data") {
            let FlexBody(form) = FlexBody::<T>::from_request(req, state).await?;
            return Ok(Self {
                form,
                files: Vec::new(),
                keep_paths: None,
            });
        }

        let mut pairs: Vec<(String, String)> = Vec::new();
        let mut files: Vec<(String, String, Vec<u8>)> = Vec::new();
        let mut declared_types: Vec<String> = Vec::new();
        let mut keep_paths: Option<Vec<String>> = None;
        let mut mp = Multipart::from_request(req, state)
            .await
            .map_err(|e| FlexBodyRejection(format!("multipart parse failed: {}", e)))?;
        /* 【codereview 2026-12-17 · P0】报文解析错误必须**中止**本次请求，绝不能当成
        「正常读到末尾」。旧写法是 `while let Ok(Some(field)) = mp.next_field().await`：
        · body 超限（LengthLimitError）/ 报文截断 / 客户端断连都会让 next_field 返回 Err；
        · Err 落进 `while let` 的 else 分支 = 跳出循环，与 `Ok(None)`（读完了）**完全不可区分**；
        · 结果是请求带着「只解析了一半的字段」继续往下走并回 200 —— 用户传了 3MB 的附件、
          内核只收到半截，任务照建、附件凭空消失，且界面上一切正常。
        现在任何解析错误都直接 400，让「保存失败」在界面上真的发生而不是静默成功。 */
        loop {
            let field = mp
                .next_field()
                .await
                .map_err(|e| FlexBodyRejection(format!("multipart parse failed: {}", e)))?;
            let Some(field) = field else { break };
            let name = field.name().unwrap_or_default().to_string();
            if let Some(file_name) = field.file_name().map(|s| s.to_string()) {
                /* 【codereview 2026-12-17 · P1】`unwrap_or_default()` 会把「读字节失败」
                变成「一个 0 字节的合法文件」并照常保存 —— 模型随后拿到一份空附件，
                没有任何信号表明它本来该有内容。读失败必须整体拒绝。 */
                let bytes = field
                    .bytes()
                    .await
                    .map_err(|e| FlexBodyRejection(format!("cannot read uploaded file: {}", e)))?
                    .to_vec();
                files.push((file_name, String::new(), bytes));
                continue;
            }
            if name.is_empty() {
                continue;
            }
            let value = field.text().await.map_err(|e| {
                FlexBodyRejection(format!("cannot read form field `{}`: {}", name, e))
            })?;
            match name.as_str() {
                // 与文件 part 按序一一对应，单独收（进 pairs 会被当成普通文本字段）。
                "attachmentTypes" => declared_types.push(value),
                // 同名键多次 append = 数组；serde_urlencoded 建不出序列，必须自己收。
                "attachmentKeepPaths" => keep_paths.get_or_insert_with(Vec::new).push(value),
                _ => pairs.push((name, value)),
            }
        }

        let encoded = serde_urlencoded::to_string(&pairs)
            .map_err(|e| FlexBodyRejection(format!("cannot encode form fields: {}", e)))?;
        let form = serde_urlencoded::from_str::<T>(&encoded)
            .map_err(|e| FlexBodyRejection(format!("invalid form body: {}", e)))?;
        let files = files
            .into_iter()
            .enumerate()
            .map(|(i, (name, _, bytes))| {
                let declared = declared_types
                    .get(i)
                    .cloned()
                    .unwrap_or_else(|| "file".into());
                (name, declared, bytes)
            })
            .collect();
        Ok(Self {
            form,
            files,
            keep_paths,
        })
    }
}

/// POST /web/chat/scheduled/remove
pub async fn remove(
    State(state): State<Arc<AppState>>,
    Form(form): Form<ScheduledQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    state.scheduled_scheduler.remove(&form.task_id).await;
    Json(serde_json::json!({"code": 200}))
}

/// POST /web/chat/scheduled/toggle
pub async fn toggle(
    State(state): State<Arc<AppState>>,
    Form(form): Form<ScheduledQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    match state.scheduled_scheduler.toggle(&form.task_id).await {
        Some(enabled) => Json(serde_json::json!({"code": 200, "data": {"enabled": enabled}})),
        None => Json(serde_json::json!({"code": 404, "description": "Task not found"})),
    }
}

/// POST /web/chat/scheduled/trigger — immediately run a task once.
pub async fn trigger(
    State(state): State<Arc<AppState>>,
    Form(form): Form<ScheduledQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    let task = match state.scheduled_scheduler.get(&form.task_id).await {
        Some(t) => t,
        None => return Json(serde_json::json!({"code": 404, "description": "Task not found"})),
    };
    // 【codereview 2026-12-17】先在 HTTP 处理器里占住运行态，再 spawn（claimed=true）。
    //
    // WHY：spawn 出去的执行体要等调度到才 `try_start`，而这里立刻就回了 200 —— 界面
    // 收到 200 会马上拉一次 `/scheduled/history`。若那一刻 `running` 还是 false，右栏既不
    // 出现「运行中」占位卡、又会因为 running=false 停掉轮询，用户点了「手动触发」右栏
    // 一动不动。同步占位后，200 返回即 running=true。
    if !state.scheduled_scheduler.try_start(&form.task_id).await {
        // 已经在跑：不并发跑第二遍（与旧行为一致：spawn 出去的执行体也会立刻返回），照常回 200。
        return Json(serde_json::json!({"code": 200}));
    }
    // Spawn an async run
    let state_clone = state.clone();
    let task_id = form.task_id.clone();
    tokio::spawn(async move {
        super::scheduled_runner::execute_scheduled_task(state_clone, task_id, task, true).await;
    });
    Json(serde_json::json!({"code": 200}))
}

#[cfg(test)]
mod mcp_servers_field_tests {
    use super::parse_mcp_servers_field;

    #[test]
    fn missing_or_blank_means_no_selection() {
        assert_eq!(parse_mcp_servers_field(None), Ok(None));
        assert_eq!(parse_mcp_servers_field(Some("")), Ok(None));
        assert_eq!(parse_mcp_servers_field(Some("   ")), Ok(None));
    }

    #[test]
    fn array_of_names_round_trips() {
        assert_eq!(
            parse_mcp_servers_field(Some("[\"memory\", \"deepwiki\"]")),
            Ok(Some(vec!["memory".to_string(), "deepwiki".to_string()]))
        );
        // 空数组是**显式选集**：一个连接器都不给，不能退化成 None（None = 全开）
        assert_eq!(parse_mcp_servers_field(Some("[]")), Ok(Some(vec![])));
        // 空串元素不是连接器名，整条剔除
        assert_eq!(
            parse_mcp_servers_field(Some("[\"\", \"  \", \"a\"]")),
            Ok(Some(vec!["a".to_string()]))
        );
        assert_eq!(parse_mcp_servers_field(Some("[\"\"]")), Ok(Some(vec![])));
    }

    #[test]
    fn malformed_input_is_rejected_not_degraded() {
        for bad in [
            "not json",
            "{\"a\":1}",
            "\"memory\"",
            "null",
            "[\"a\",1]",
            "[1,2]",
            "[[\"a\"]]",
        ] {
            assert!(
                parse_mcp_servers_field(Some(bad)).is_err(),
                "must reject {bad} instead of silently changing the connector selection"
            );
        }
    }
}
