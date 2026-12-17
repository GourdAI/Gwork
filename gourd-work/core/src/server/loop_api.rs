//! Loop task HTTP endpoints (list/get/add/update/remove/toggle/trigger/history/run).

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::{Form, Json};

use super::AppState;
use crate::loop_task::LoopTask;

#[derive(serde::Deserialize, Default)]
pub struct LoopQuery {
    #[serde(rename = "sessionId", default)]
    pub session_id: String,
    #[serde(rename = "taskId", default)]
    pub task_id: String,
    /// 单次执行记录的 id（只有 /web/chat/loop/run 用）
    #[serde(rename = "runId", default)]
    pub run_id: String,
}

fn invalid_session() -> Json<serde_json::Value> {
    Json(serde_json::json!({"code": 400, "description": "Invalid sessionId"}))
}

fn valid_session(id: &str) -> bool {
    !id.is_empty() && !id.contains("..") && !id.contains('/') && !id.contains('\\')
}

/// GET /web/chat/loop/list
pub async fn list(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LoopQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&q.session_id) {
        return invalid_session();
    }
    let tasks = state.loop_scheduler.list_all(&q.session_id).await;
    let data: Vec<serde_json::Value> = tasks.iter().map(|t| t.to_json()).collect();
    Json(serde_json::json!({"code": 200, "data": data}))
}

/// GET /web/chat/loop/get
pub async fn get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LoopQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&q.session_id) {
        return invalid_session();
    }
    if q.task_id.is_empty() {
        return Json(serde_json::json!({"code": 400, "description": "taskId is required"}));
    }
    match state.loop_scheduler.get(&q.task_id).await {
        Some(t) => Json(serde_json::json!({"code": 200, "data": t.to_json()})),
        None => Json(serde_json::json!({"code": 404, "description": "Task not found"})),
    }
}

/// GET /web/chat/loop/history — 某任务的历次执行索引（新的在前）。
///
/// 【2026-12-16 右侧栏运行记录】返回**轻量索引**（runId / 时间 / 三档状态 / 耗时 /
/// 摘要 / 步骤数），不搬答复全文：一个任务一周能跑上百次，把每次的答复全文都塞进
/// 列表响应会直接把右栏撑爆。点开某一次再打 `/web/chat/loop/run` 取详情。
///
/// `running` 是任务当前的运行态（`LoopTask.running` 不落盘，只能从这里拿）：
/// 界面据此在列表最上面插一条「运行中」占位卡，否则刚触发的那几秒右栏看着像没反应。
pub async fn history(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LoopQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&q.session_id) {
        return invalid_session();
    }
    if q.task_id.is_empty() {
        return Json(serde_json::json!({"code": 400, "description": "taskId is required"}));
    }
    let Some(task) = state.loop_scheduler.get(&q.task_id).await else {
        return Json(serde_json::json!({"code": 404, "description": "Task not found"}));
    };
    let runs = state.loop_scheduler.history(&q.task_id).await;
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

/// GET /web/chat/loop/run — 单次执行的完整产物（生效指令 / 答复全文 / 工具步骤）。
///
/// 老记录（本版本之前落的索引条目没有 `runs/<runId>.json`）由 `run_detail` 退化成
/// 「用索引字段拼一份详情」返回，而不是 404 —— 用户点历史那一条不该看到空白。
pub async fn run(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LoopQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&q.session_id) {
        return invalid_session();
    }
    if q.task_id.is_empty() {
        return Json(serde_json::json!({"code": 400, "description": "taskId is required"}));
    }
    // 【codereview 2026-12-16】先确认任务存在，再碰磁盘。
    //
    // taskId 会被直接拼成 `<workspace>/.gwork/loops/<taskId>/` 当目录名。`run_detail`
    // 是本文件唯一一处「不经调度器、直接按 taskId 读文件」的路径：不校验存在性的话
    // `taskId=../..` 能把 `runs/<runId>.json`（runId 已净化，只可能命中 *.json）读到
    // loops 目录之外 —— 例如 `taskId=..&runId=global-loop-tasks` 命中
    // `.gwork/sessions/global-loop-tasks.json`。`/history` 一直有这道闸（它要回 running），
    // `/run` 必须同口径；顺带把「任务不存在」的语义统一成 404 而不是 404 Run not found。
    if state.loop_scheduler.get(&q.task_id).await.is_none() {
        return Json(serde_json::json!({"code": 404, "description": "Task not found"}));
    }
    match state.loop_scheduler.run_detail(&q.task_id, &q.run_id).await {
        Some(d) => Json(serde_json::json!({"code": 200, "data": d})),
        None => Json(serde_json::json!({"code": 404, "description": "Run not found"})),
    }
}

#[derive(serde::Deserialize, Default)]
pub struct LoopAddForm {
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
    pub context_length: Option<i64>,
    #[serde(rename = "accessMode", default)]
    pub access_mode: Option<String>,
    /// 连接器选集（JSON 数组字符串，与 /web/chat/mcp/servers 同格式）。
    /// 不传 / 空串 = 沿用旧行为（本次运行可达全部已启用连接器）。
    #[serde(rename = "mcpServers", default)]
    pub mcp_servers: Option<String>,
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

/// POST /web/chat/loop/add
pub async fn add(
    State(state): State<Arc<AppState>>,
    Form(form): Form<LoopAddForm>,
) -> Json<serde_json::Value> {
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    if form.prompt.trim().is_empty() {
        return Json(serde_json::json!({"code": 400, "description": "prompt is required"}));
    }
    let mut task = LoopTask::default();
    task.prompt = form.prompt;
    task.name = form.name;
    task.interval_minutes = form.interval_minutes.unwrap_or(5);
    task.cron = form.cron;
    task.goal_condition = form.goal_condition;
    task.max_iterations = form.max_iterations;
    task.run_now = form.run_now;
    task.workspace = form.task_workspace;
    task.model_name = form.model_name;
    task.thinking_depth = form.thinking_depth;
    task.context_length = form.context_length;
    task.access_mode = form.access_mode;
    task.bound_session_id = form.bound_session_id;
    // 连接器选集：必须走 JSON 数组字符串，非法输入直接 400 拒绝——静默丢成 None
    // 会让任务「看起来选了连接器」实际跑成全开（与聊天 /web/chat/mcp/servers 同口径）。
    match parse_mcp_servers_field(form.mcp_servers.as_deref()) {
        Ok(picked) => task.mcp_servers = picked,
        Err(msg) => {
            return Json(serde_json::json!({"code": 400, "description": msg}));
        }
    }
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

    match state.loop_scheduler.add(task).await {
        Ok(id) => Json(serde_json::json!({"code": 200, "data": id})),
        Err(e) => Json(serde_json::json!({"code": 400, "description": e})),
    }
}

/// `mcpServers` 表单字段 → 连接器选集（`/web/chat/mcp/servers` 同口径）。
///
///   · 字段缺失 / 空串 → `Ok(None)`：**没有选集** = 放行全部已启用连接器（历史行为）；
///   · `Ok(Some(names))`：带了选集，含空数组（= 一个连接器都不给）；
///   · 其他任何输入 → `Err(msg)`：调用方回 400。绝不静默退化 —— 丢成 `None` 会让用户
///     以为连接器选好了，实际跑成「全开」；悄悄滤成 `[]` 又会让「选了连接器」变成「一个不给」。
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
pub struct LoopUpdateForm {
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
    #[serde(rename = "accessMode", default)]
    pub access_mode: Option<String>,
    #[serde(rename = "boundSessionId", default)]
    pub bound_session_id: Option<String>,
}

/// POST /web/chat/loop/update
pub async fn update(
    State(state): State<Arc<AppState>>,
    Form(form): Form<LoopUpdateForm>,
) -> Json<serde_json::Value> {
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    let mut patch = serde_json::Map::new();
    if let Some(v) = form.prompt { patch.insert("prompt".into(), serde_json::json!(v)); }
    if let Some(v) = form.name { patch.insert("name".into(), serde_json::json!(v)); }
    if let Some(v) = form.interval_minutes { patch.insert("intervalMinutes".into(), serde_json::json!(v)); }
    if let Some(v) = form.cron { patch.insert("cron".into(), serde_json::json!(v)); }
    if let Some(v) = form.goal_condition { patch.insert("goalCondition".into(), serde_json::json!(v)); }
    if let Some(v) = form.max_iterations { patch.insert("maxIterations".into(), serde_json::json!(v)); }
    if let Some(v) = form.run_now { patch.insert("runNow".into(), serde_json::json!(v)); }
    if let Some(v) = form.model_name { patch.insert("modelName".into(), serde_json::json!(v)); }
    if let Some(v) = form.thinking_depth { patch.insert("thinkingDepth".into(), serde_json::json!(v)); }
    if let Some(v) = form.access_mode { patch.insert("accessMode".into(), serde_json::json!(v)); }
    if let Some(v) = form.bound_session_id { patch.insert("boundSessionId".into(), serde_json::json!(v)); }

    if state.loop_scheduler.update(&form.task_id, serde_json::Value::Object(patch)).await {
        Json(serde_json::json!({"code": 200}))
    } else {
        Json(serde_json::json!({"code": 404, "description": "Task not found"}))
    }
}

/// POST /web/chat/loop/remove
pub async fn remove(
    State(state): State<Arc<AppState>>,
    Form(form): Form<LoopQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    state.loop_scheduler.remove(&form.task_id).await;
    Json(serde_json::json!({"code": 200}))
}

/// POST /web/chat/loop/toggle
pub async fn toggle(
    State(state): State<Arc<AppState>>,
    Form(form): Form<LoopQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    match state.loop_scheduler.toggle(&form.task_id).await {
        Some(enabled) => Json(serde_json::json!({"code": 200, "data": {"enabled": enabled}})),
        None => Json(serde_json::json!({"code": 404, "description": "Task not found"})),
    }
}

/// POST /web/chat/loop/trigger — immediately run a task once.
pub async fn trigger(
    State(state): State<Arc<AppState>>,
    Form(form): Form<LoopQuery>,
) -> Json<serde_json::Value> {
    if !valid_session(&form.session_id) {
        return invalid_session();
    }
    let task = match state.loop_scheduler.get(&form.task_id).await {
        Some(t) => t,
        None => return Json(serde_json::json!({"code": 404, "description": "Task not found"})),
    };
    // 【codereview 2026-12-17】先在 HTTP 处理器里占住运行态，再 spawn（claimed=true）。
    //
    // WHY：spawn 出去的执行体要等调度到才 `try_start`，而这里立刻就回了 200 —— 界面
    // 收到 200 会马上拉一次 `/loop/history`。若那一刻 `running` 还是 false，右栏既不
    // 出现「运行中」占位卡、又会因为 running=false 停掉轮询，用户点了「手动触发」右栏
    // 一动不动。同步占位后，200 返回即 running=true。
    if !state.loop_scheduler.try_start(&form.task_id).await {
        // 已经在跑：不并发跑第二遍（与旧行为一致：spawn 出去的执行体也会立刻返回），照常回 200。
        return Json(serde_json::json!({"code": 200}));
    }
    // Spawn an async run
    let state_clone = state.clone();
    let task_id = form.task_id.clone();
    tokio::spawn(async move {
        super::loop_runner::execute_loop_task(state_clone, task_id, task, true).await;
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
        assert_eq!(parse_mcp_servers_field(Some("[\"\", \"  \", \"a\"]")), Ok(Some(vec!["a".to_string()])));
        assert_eq!(parse_mcp_servers_field(Some("[\"\"]")), Ok(Some(vec![])));
    }

    #[test]
    fn malformed_input_is_rejected_not_degraded() {
        for bad in ["not json", "{\"a\":1}", "\"memory\"", "null", "[\"a\",1]", "[1,2]", "[[\"a\"]]"] {
            assert!(
                parse_mcp_servers_field(Some(bad)).is_err(),
                "must reject {bad} instead of silently changing the connector selection"
            );
        }
    }
}
