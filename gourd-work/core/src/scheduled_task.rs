//! scheduled_task — Scheduled (scheduled/recurring) task system.
//!
//! Mirrors the Java kernel's ScheduledScheduler/ScheduledTask/ScheduledStateManager.
//! - Tasks persist to `<workspace>/.gwork/sessions/global-scheduled-tasks.json`.
//! - Per-task state lives in `<workspace>/.gwork/scheduled/<taskId>/` with history.json
//!   and attachments/.
//! - Three trigger modes: interval (fixedDelay minutes), cron, and goal
//!   (goalCondition + [GOAL_ACHIEVED] detection).
//! - Tasks expire after 7 days (EXPIRE_DAYS).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Timelike;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

pub(crate) const EXPIRE_DAYS: i64 = 7;
const MAX_TASKS: usize = 100;
const TASKS_FILE: &str = "global-scheduled-tasks.json";
/// history.json 只保留最近这么多次执行索引；被挤出去的 `runs/<runId>.json`
/// 详情文件由 `prune_run_details` 同步删除（索引多大，详情就多大）。
const MAX_RUN_HISTORY: usize = 200;

/// 调度器相邻两次 tick 之间允许的最大 cron 判定窗口（秒）。
///
/// 正常 tick 间隔是 30s；窗口超过这个上限说明进程被挂起 / 机器休眠过 —— 这期间的
/// 触发点一律**不补跑**（只把窗口基线推到当前 tick）。否则「每天 09:00」的任务会在
/// 下午开机时突然补跑一次，用户看到的是「它怎么在这个点自己跑了」。
pub const MAX_CRON_WINDOW_SECS: i64 = 300;

/// 一次执行的三档结论（UI 的「运行记录」按它上色）。
const RUN_STATUS_COMPLETED: &str = "completed";
const RUN_STATUS_INTERRUPTED: &str = "interrupted";
const RUN_STATUS_ERROR: &str = "error";

/// 归一次执行状态：只认三档，其它输入一律当「中断」。
fn normalize_run_status(raw: &str) -> &'static str {
    match raw.trim() {
        RUN_STATUS_COMPLETED | "success" | "ok" => RUN_STATUS_COMPLETED,
        RUN_STATUS_ERROR | "failed" | "failure" => RUN_STATUS_ERROR,
        _ => RUN_STATUS_INTERRUPTED,
    }
}

/// runId 会直接当文件名用（`runs/<runId>.json`）：只留字母数字与 `-_`，
/// 空串 / `..` / 斜杠全部替换掉，杜绝路径穿越。
fn sanitize_run_id(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "run".to_string()
    } else {
        cleaned
    }
}

/// 原子写 JSON（tmp + rename）。
///
/// history.json 一旦被中途崩溃截断，`from_str` 失败会退化成空列表 —— 该任务的
/// **全部**运行记录就此消失（比这次没写更糟）。与任务列表 `persist_blocking` 同口径。
fn write_json_atomic(path: &Path, body: &str) {
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, body).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// 删掉 `runs/` 下不再被索引引用的详情文件。
///
/// 【codereview 2026-12-16】`history.json` 有上限（MAX_RUN_HISTORY），详情文件原先
/// 没有：被挤出索引的那些执行，答案正文仍原封不动躺在 `runs/` 里，界面上再也
/// 看不到、却永远不删。每 5 分钟跑一次的定时任务一年能攒十万个文件、数百 MB。
/// 索引裁到什么，详情就跟着裁到什么（保留集就是当前索引里的 runId）。
fn prune_run_details(dir: &Path, history: &[serde_json::Value]) {
    let runs_dir = dir.join("runs");
    let Ok(entries) = std::fs::read_dir(&runs_dir) else {
        return;
    };
    let keep: std::collections::HashSet<String> = history
        .iter()
        .filter_map(|e| e.get("runId").and_then(|v| v.as_str()))
        .filter(|id| !id.trim().is_empty())
        .map(sanitize_run_id)
        .collect();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if !keep.contains(stem) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// 列表用的一句话摘要：压掉换行、折叠空白，超长截断。
/// 空答复（中断 / 出错）返回空串，由调用方决定兜底文案。
pub fn summarize_run_text(text: &str) -> String {
    const MAX: usize = 160;
    let flat: String = text
        .replace('\r', "")
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = flat.trim();
    if trimmed.chars().count() <= MAX {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(MAX).collect();
    out.push('…');
    out
}

/// 一次执行的轻量索引（`history.json` 的每一条）。
///
/// 键名刻意与前端 / 旧格式对齐：`time` 是完成时刻（旧字段）、`result` 是老格式
/// 落在这里的完整答复（新记录留空，正文进 `runs/<runId>.json`）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ScheduledRunRecord {
    #[serde(rename = "runId")]
    pub run_id: String,
    pub iteration: u32,
    pub time: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    #[serde(rename = "durationMs")]
    pub duration_ms: i64,
    /// completed | interrupted | error
    pub status: String,
    #[serde(rename = "stopReason")]
    pub stop_reason: String,
    #[serde(rename = "goalAchieved")]
    pub goal_achieved: bool,
    pub completed: bool,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "modelName", skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub summary: String,
    pub result: String,
    #[serde(rename = "stepCount")]
    pub step_count: usize,
}

/// 一次执行的完整产物（由 `record_run` 写进 `runs/<runId>.json`）。
#[derive(Debug, Clone, Default)]
pub struct ScheduledRunOutcome {
    pub run_id: String,
    /// completed | interrupted | error
    pub status: String,
    pub stop_reason: String,
    /// 生效指令（含 goal 包装后的文本）
    pub prompt: String,
    /// 最终答复全文
    pub answer: String,
    /// 一句话摘要（空则从答复首行派生）
    pub summary: String,
    pub goal_achieved: bool,
    pub started_at: String,
    pub duration_ms: i64,
    pub session_id: String,
    pub model_name: Option<String>,
    pub error: Option<String>,
    /// 工具步骤：[{tool, ok, summary}]
    pub steps: Vec<serde_json::Value>,
}

/// A scheduled task definition (serializable, persisted).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ScheduledTask {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub prompt: String,
    #[serde(rename = "intervalMinutes")]
    pub interval_minutes: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "expireAt")]
    pub expire_at: String,
    pub cancelled: bool,
    pub enabled: bool,
    #[serde(rename = "lastResult", skip_serializing_if = "Option::is_none")]
    pub last_result: Option<String>,
    #[serde(rename = "lastExecutedAt", skip_serializing_if = "Option::is_none")]
    pub last_executed_at: Option<String>,
    #[serde(rename = "currentIteration")]
    pub current_iteration: u32,
    #[serde(rename = "runtimeSessionId", skip_serializing_if = "Option::is_none")]
    pub runtime_session_id: Option<String>,
    #[serde(rename = "goalCondition", skip_serializing_if = "Option::is_none")]
    pub goal_condition: Option<String>,
    #[serde(rename = "maxIterations", skip_serializing_if = "Option::is_none")]
    pub max_iterations: Option<u32>,
    #[serde(rename = "runNow", skip_serializing_if = "Option::is_none")]
    pub run_now: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(rename = "modelName", skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(rename = "thinkingDepth", skip_serializing_if = "Option::is_none")]
    pub thinking_depth: Option<String>,
    #[serde(rename = "contextLength", skip_serializing_if = "Option::is_none")]
    pub context_length: Option<i64>,
    #[serde(rename = "accessMode", skip_serializing_if = "Option::is_none")]
    pub access_mode: Option<String>,
    /// 连接器选集（与聊天输入框的「+ 面板 → 连接器」同一语义）。
    ///
    /// `Some(list)` = 只放行 list 里的连接器（空表 = 一个都不放行）。
    /// 缺省（`None`，历史任务 / 没传该字段的客户端）**同样按「一个都不放行」执行** ——
    /// 见 `server/scheduled_runner.rs` 的连接器轴（2026-12-23 用户报障「创建时一个都没选、
    /// 执行时全部已启用连接器全开」）。落盘格式不变：老任务反序列化仍是 `None`，无需迁移。
    #[serde(rename = "mcpServers", skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<String>>,
    /// 电脑控制开关（与聊天输入框下方那个开关同一语义，任务级）。
    ///
    /// 缺省 / `Some(false)` = 本任务**不交出键鼠**（默认必须安全）；
    /// 只有用户在定时任务表单里显式打开（并过了风险确认）才是 `Some(true)`。
    /// 旧任务反序列化时由 `#[serde(default)]` 补 `None`，行为不变。
    #[serde(rename = "computerUse", skip_serializing_if = "Option::is_none")]
    pub computer_use: Option<bool>,
    #[serde(rename = "boundSessionId", skip_serializing_if = "Option::is_none")]
    pub bound_session_id: Option<String>,
    /// 任务生效起点（RFC3339）。缺省 = 创建时刻，语义与旧行为完全一致。
    ///
    /// 移动端「新建定时任务」的有效期区间用它表达：开始日期选未来某天时，
    /// 任务在那天之前不触发（`is_active` 判 false），到点后按 cron/间隔照常跑。
    /// 桌面端不传此字段，历史任务反序列化时 `#[serde(default)]` 补空串。
    #[serde(rename = "startAt", default)]
    pub start_at: String,
    #[serde(rename = "attachmentPaths", skip_serializing_if = "Option::is_none")]
    pub attachment_paths: Option<Vec<String>>,
    #[serde(rename = "attachmentTypes", skip_serializing_if = "Option::is_none")]
    pub attachment_types: Option<Vec<String>>,
    /// Transient: whether a run is currently in progress (not persisted meaningfully).
    #[serde(default, skip_serializing)]
    pub running: bool,
}

impl Default for ScheduledTask {
    fn default() -> Self {
        let now = chrono::Utc::now();
        Self {
            id: uuid::Uuid::new_v4().to_string()[..8].to_string(),
            name: None,
            prompt: String::new(),
            interval_minutes: 5,
            cron: None,
            created_at: now.to_rfc3339(),
            expire_at: (now + chrono::Duration::days(EXPIRE_DAYS)).to_rfc3339(),
            cancelled: false,
            enabled: true,
            last_result: None,
            last_executed_at: None,
            current_iteration: 0,
            runtime_session_id: None,
            goal_condition: None,
            max_iterations: None,
            run_now: None,
            workspace: None,
            model_name: None,
            thinking_depth: None,
            context_length: None,
            access_mode: None,
            mcp_servers: None,
            computer_use: None,
            bound_session_id: None,
            start_at: String::new(),
            attachment_paths: None,
            attachment_types: None,
            running: false,
        }
    }
}

impl ScheduledTask {
    pub fn is_expired(&self) -> bool {
        chrono::DateTime::parse_from_rfc3339(&self.expire_at)
            .map(|t| chrono::Utc::now() > t.with_timezone(&chrono::Utc))
            .unwrap_or(false)
    }

    /// 生效起点是否已到。空串 / 非法时间 = 立即生效（历史任务与桌面端创建的
    /// 任务都不带 `startAt`，必须保持「建了就跑」的旧行为）。
    pub fn is_started(&self) -> bool {
        if self.start_at.trim().is_empty() {
            return true;
        }
        chrono::DateTime::parse_from_rfc3339(&self.start_at)
            .map(|t| chrono::Utc::now() >= t.with_timezone(&chrono::Utc))
            .unwrap_or(true)
    }

    pub fn is_active(&self) -> bool {
        !self.cancelled && !self.is_expired() && self.is_started()
    }

    pub fn is_max_iterations_reached(&self) -> bool {
        self.max_iterations
            .map(|m| m > 0 && self.current_iteration >= m)
            .unwrap_or(false)
    }

    /// Serialize to the frontend-facing JSON map (scheduled/list shape).
    ///
    /// 【codereview 2026-12-17】`running` 在 derive 上是 `skip_serializing`（瞬态字段，
    /// 不落盘），于是 serde 这条路把它整个丢掉 → 前端 `x.running` 恒为 `undefined`：
    /// `taskCardHtml` 的「运行中」状态、`.auto-task-dot.running` / `.auto-task-status.running`
    /// 两条 CSS 全是死分支 —— 右侧栏正在显示「运行中」占位卡，旁边那张任务卡却写着
    /// 「就绪」。面向界面的 JSON 在这里把 `running` 补回来（落盘仍走 serde，磁盘格式不变）。
    pub fn to_json(&self) -> serde_json::Value {
        let mut v = serde_json::to_value(self).unwrap_or(serde_json::json!({}));
        if let serde_json::Value::Object(ref mut map) = v {
            map.insert("running".into(), serde_json::json!(self.running));
        }
        v
    }
}

/// Scheduled scheduler: owns the task list and drives execution.
pub struct ScheduledScheduler {
    workspace: PathBuf,
    tasks: Arc<Mutex<Vec<ScheduledTask>>>,
}

impl ScheduledScheduler {
    pub fn new(workspace: PathBuf) -> Self {
        let sched = Self {
            workspace,
            tasks: Arc::new(Mutex::new(Vec::new())),
        };
        sched
    }

    fn tasks_file(&self) -> PathBuf {
        self.workspace
            .join(".gwork")
            .join("sessions")
            .join(TASKS_FILE)
    }

    fn scheduled_dir(&self, task_id: &str) -> PathBuf {
        self.workspace
            .join(".gwork")
            .join("scheduled")
            .join(task_id)
    }

    /// 任务自己的状态/附件目录（`.gwork/scheduled/<taskId>/`）。
    ///
    /// 附件落盘与运行时读取都走这一处：此前只有本模块内部用，HTTP 层要存附件时
    /// 只能自己拼一遍路径 —— 两处拼法一旦漂移，任务建好了附件却读不到。
    pub fn scheduled_dir_pub(&self, task_id: &str) -> PathBuf {
        self.scheduled_dir(task_id)
    }

    /// Load tasks from disk (called on startup).
    pub async fn restore(&self) {
        let path = self.tasks_file();
        let Ok(content) = std::fs::read_to_string(&path) else {
            return;
        };
        let Ok(list) = serde_json::from_str::<Vec<ScheduledTask>>(&content) else {
            return;
        };
        let mut tasks = self.tasks.lock().await;
        // Filter expired/cancelled, dedupe by id, keep only enabled for scheduling
        let mut seen = std::collections::HashSet::new();
        for t in list {
            if t.is_expired() || t.cancelled {
                continue;
            }
            if seen.insert(t.id.clone()) {
                tasks.push(t);
            }
        }
    }

    fn persist_blocking(&self, tasks: &[ScheduledTask]) {
        let path = self.tasks_file();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(tasks) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }

    pub async fn persist(&self) {
        let tasks = self.tasks.lock().await.clone();
        self.persist_blocking(&tasks);
    }

    /// List all tasks regardless of session binding (for the scheduler driver).
    pub async fn list_all_global(&self) -> Vec<ScheduledTask> {
        self.tasks.lock().await.clone()
    }

    /// List all tasks (including disabled), optionally filtered by bound session.
    ///
    /// 【2026-12-13 code review P0 修复】`runtime_session_id` **不得**参与过滤。
    ///
    /// 旧实现把「已有 runtimeSessionId」的任务排除在「无绑定」之外，于是
    /// **任何任务一旦被调度器跑过一次**（`runtime_session_id()` 在首次执行时
    /// 自动生成 `work-xxxx`），它就同时不满足三条判据、从 `scheduled/list` 里彻底消失：
    ///   · boundSessionId == sessionId → 否（移动端建的任务刻意不绑定）
    ///   · runtimeSessionId == sessionId → 否（`work-xxxx` 永远不等于调用方的会话 id）
    ///   · 两者皆 None → 否（runtime 已被填上）
    /// 移动端「新建定时任务」因此是「建完能看见，一执行就消失」；桌面端
    /// `app-automation.js` 的 `sid()` 同样传当前会话 id，症状一致。
    ///
    /// 语义上 `runtime_session_id` 是**执行产物**（内核自己生成的运行会话），不是
    /// 归属声明；真正表达「这个任务属于某个会话」的是 `bound_session_id`（用户在
    /// 桌面端显式绑定）。因此过滤只看 `bound_session_id`：
    ///   · 显式绑定到别的会话 → 不返回（桌面端按会话隔离的行为保持不变）；
    ///   · 未绑定 → 全局任务，一律返回（与 `app-automation.js` 里
    ///     「定时任务是全局的，sessionId 仅用于后端校验」的注释同一口径）。
    pub async fn list_all(&self, session_id: &str) -> Vec<ScheduledTask> {
        let tasks = self.tasks.lock().await;
        tasks
            .iter()
            .filter(|t| match t.bound_session_id.as_deref() {
                Some(bound) => bound == session_id,
                None => true,
            })
            .cloned()
            .collect()
    }

    pub async fn get(&self, task_id: &str) -> Option<ScheduledTask> {
        self.tasks
            .lock()
            .await
            .iter()
            .find(|t| t.id == task_id)
            .cloned()
    }

    /// Add a new task. Returns the task id or an error message.
    pub async fn add(&self, task: ScheduledTask) -> Result<String, String> {
        /* 【2026-12-23 · fail-closed】cron 先归一 + 校验，非法表达式**不建任务**。
        旧实现只在调度时「解析失败就退化成间隔」，于是写错一个字段的任务照样建得出来，
        然后每 5 分钟乱跑一次；现在在建任务这一关就挡住（HTTP 层把 Err 回成 400）。 */
        let mut task = task;
        task.cron = Self::normalize_cron(task.cron.as_deref())?;
        let mut tasks = self.tasks.lock().await;
        if tasks.len() >= MAX_TASKS {
            return Err(format!("Scheduled task limit reached ({})", MAX_TASKS));
        }
        // Initialize state dir + history.json
        let state_dir = self.scheduled_dir(&task.id);
        let _ = std::fs::create_dir_all(&state_dir);
        let history = state_dir.join("history.json");
        if !history.exists() {
            let _ = std::fs::write(&history, "[]");
        }
        let id = task.id.clone();
        tasks.push(task);
        let snapshot = tasks.clone();
        drop(tasks);
        self.persist_blocking(&snapshot);
        Ok(id)
    }

    /// Update an existing task's mutable fields.
    pub async fn update(&self, task_id: &str, patch: serde_json::Value) -> bool {
        /* 【codereview 2026-12-17 · P0 半应用】非法字段的校验必须**全部前置**。
        旧实现是「边改边校验」：prompt 等字段已经写进内存里的 task，之后遇到非法的
        `mcpServers` / `contextLength` 才 `return false`。那一刻内存中的任务停在
        「改了一半」的状态（重启前一直生效），磁盘上却是旧值；而 HTTP 层拿到 false
        会回 404「任务不存在」—— 用户看到的是「任务没了」，实际是提交了一个格式
        错误的字段。先校验、后应用，保证失败时任务一个字节都不变。 */
        let next_mcp_servers = match patch.get("mcpServers") {
            None => None,
            Some(serde_json::Value::Null) => Some(None),
            Some(v) => match serde_json::from_value::<Option<Vec<String>>>(v.clone()) {
                Ok(names) => Some(names),
                Err(_) => return false,
            },
        };
        let next_context_length = match patch.get("contextLength") {
            None => None,
            Some(serde_json::Value::Null) => Some(None),
            Some(v) => match v.as_i64() {
                Some(n) => Some(Some(n)),
                None => return false,
            },
        };
        /* cron（2026-12-23）：与上面两个字段同口径 —— **先校验、后应用**。
        · 缺字段 = 不改；空串 / null = 显式清除（回到纯间隔模式）；
        · 非法表达式 = 整个 patch 拒绝（任务一个字节都不变），绝不静默丢弃、
          也绝不退化成间隔模式；
        · 非字符串（数字 / 数组）同样拒绝，而不是悄悄当成「没传」。 */
        let next_cron: Option<Option<String>> = match patch.get("cron") {
            None => None,
            Some(serde_json::Value::Null) => Some(None),
            Some(v) => match v.as_str() {
                Some(raw) => match Self::normalize_cron(Some(raw)) {
                    Ok(norm) => Some(norm),
                    Err(_) => return false,
                },
                None => return false,
            },
        };

        let mut tasks = self.tasks.lock().await;
        let Some(task) = tasks.iter_mut().find(|t| t.id == task_id) else {
            return false;
        };
        if let Some(v) = patch.get("prompt").and_then(|v| v.as_str()) {
            task.prompt = v.to_string();
        }
        if let Some(v) = patch.get("name").and_then(|v| v.as_str()) {
            task.name = Some(v.to_string());
        }
        if let Some(v) = patch.get("intervalMinutes").and_then(|v| v.as_u64()) {
            task.interval_minutes = v as u32;
        }
        if let Some(v) = next_cron {
            task.cron = v;
        }
        if let Some(v) = patch.get("goalCondition").and_then(|v| v.as_str()) {
            task.goal_condition = Some(v.to_string());
        }
        if let Some(v) = patch.get("maxIterations").and_then(|v| v.as_u64()) {
            task.max_iterations = Some(v as u32);
        }
        if let Some(v) = patch.get("runNow").and_then(|v| v.as_bool()) {
            task.run_now = Some(v);
        }
        if let Some(v) = patch.get("modelName").and_then(|v| v.as_str()) {
            task.model_name = Some(v.to_string());
        }
        if let Some(v) = patch.get("thinkingDepth").and_then(|v| v.as_str()) {
            task.thinking_depth = Some(v.to_string());
        }
        /* 上下文窗口（2026-12-17）：此前 `ScheduledUpdateForm` 收了这个字段、scheduled_api 也把它
        写进了 patch，但这里**没有对应分支** —— patch 被静默丢弃，「编辑定时任务时改
        上下文长度」永远不生效（用户改了、保存成功、运行时仍按旧值）。
        `null` = 显式清除（回到「跟随默认 256K」）；缺字段 = 不改。值已在上方校验。 */
        if let Some(v) = next_context_length {
            task.context_length = v;
        }
        if let Some(v) = patch.get("accessMode").and_then(|v| v.as_str()) {
            task.access_mode = Some(v.to_string());
        }
        if let Some(v) = patch.get("boundSessionId").and_then(|v| v.as_str()) {
            task.bound_session_id = Some(v.to_string());
        }
        /* 有效期（2026-12-20）：此前 update 只落 add 的两个有效期字段，编辑时不生效 ——
        移动端编辑表单里改「开始日期 / 结束日期」保存成功，任务仍按旧窗口跑。
        两个字段都是**显式设置**语义（api 层已把空串归一成「清除/恢复默认」），
        缺字段 = 不改（patch 里没有这两个键）。 */
        if let Some(v) = patch.get("startAt").and_then(|v| v.as_str()) {
            task.start_at = v.to_string();
        }
        if let Some(v) = patch.get("expireAt").and_then(|v| v.as_str()) {
            task.expire_at = v.to_string();
        }
        /* 连接器选集 / 电脑控制开关（2026-12-17）：此前 update 一律不接这两个字段，
        于是「编辑定时任务时改连接器」永远不生效（patch 被静默丢弃），用户在
        表单里改了选择、保存成功，运行时仍按旧选集跑。这里与 add 同口径：
        · `mcpServers` 必须是 JSON 数组（`null` = 清除选集 = 回到「全开」历史行为）；
        · `computerUse` 是 bool，缺字段 = 不改（optional patch）。
        非法输入在上方前置校验里直接拒绝 —— 悄悄丢掉会让用户以为改成功了。 */
        if let Some(v) = next_mcp_servers {
            task.mcp_servers = v;
        }
        if let Some(v) = patch.get("computerUse").and_then(|v| v.as_bool()) {
            task.computer_use = Some(v);
        }

        /* 附件（2026-12-17）：编辑态的语义是「保留清单 + 新增」——
        · `attachmentKeepPaths` 缺失 = 不动既有附件；给了清单（可为空数组）就以清单为准，
          被移除的旧附件连字节一起删（否则任务目录里会越堆越多没人读的孤儿文件）；
        · `attachmentPaths` / `attachmentTypes` 是本次新传的，**追加**在保留清单之后。
        前端在「清空全部旧附件」时发哨兵 `'.'` —— 这里按非法路径丢弃，得到空清单 = 显式清空。

        ⚠ 【codereview 2026-12-17 · P0 数据丢失】新附件的字节是在 HTTP 层**先落盘**
        （`scheduled_api::save_task_attachments`）、之后才进到这里的。若新文件与「被移除的旧
        文件」同名，落盘已经**覆盖**了旧字节，而下面的删除又按旧清单把它删掉 —— 结果
        `attachment_paths` 里留着一条指向**已删除文件**的记录，任务运行时读不到任何字节，
        且界面上仍显示该附件。删除前必须先排除本次新传的同名路径。 */
        let incoming_paths: Vec<String> = patch
            .get("attachmentPaths")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        if let Some(keep) = patch.get("attachmentKeepPaths").and_then(|v| v.as_array()) {
            let kept: Vec<String> = keep
                .iter()
                .filter_map(|v| v.as_str())
                .filter_map(|p| {
                    crate::attachments::resolve_attachment_path(&self.scheduled_dir(task_id), p)
                })
                .filter_map(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| format!("{}/{}", crate::attachments::UPLOADS_DIR, n))
                })
                .collect();
            let mut types: Vec<String> = Vec::with_capacity(kept.len());
            for p in &kept {
                let ext = crate::attachments::ext_of_name(p);
                let declared = task
                    .attachment_types
                    .as_ref()
                    .and_then(|old| {
                        task.attachment_paths
                            .as_ref()
                            .and_then(|paths| paths.iter().position(|x| x == p))
                            .and_then(|i| old.get(i).cloned())
                    })
                    .unwrap_or_else(|| "file".into());
                types.push(
                    if crate::attachments::is_image_attachment(&ext, &declared) {
                        "image".into()
                    } else {
                        "file".into()
                    },
                );
            }
            // 不在保留清单里的旧附件：连字节一起删（只删能解析回本任务 uploads/ 的）。
            // ⚠ 本次新传的同名路径必须跳过：新字节已覆盖旧字节，删它等于删掉刚上传的文件。
            /* 【codereview 2026-12-17 · P1】同名判定必须按**文件系统**的等价口径，不能按
            字节串相等：NTFS/APFS 大小写不敏感（`Report.txt` 与 `report.txt` 是同一个
            文件），Windows 还会在解析时丢掉尾随的点与空格（`a.txt.` → `a.txt`）。
            旧写法 `n == &p` 在这些情况下判不等 → 旧记录 `uploads/Report.txt` 被
            `remove_file` 删掉，而新传的 `uploads/report.txt` 在 NTFS 上正是同一个文件 ——
            结果 `attachment_paths` 留着一条指向**已删除文件**的记录，界面仍显示该附件，
            运行时读不到任何字节。 */
            let same_path = |a: &str, b: &str| -> bool {
                if a == b {
                    return true;
                }
                #[cfg(windows)]
                {
                    // Windows：大小写不敏感 + 尾随点/空格被解析时丢弃
                    let norm = |s: &str| s.trim_end_matches(['.', ' ']).to_lowercase();
                    norm(a) == norm(b)
                }
                #[cfg(not(windows))]
                {
                    let _ = (a, b);
                    false
                }
            };
            if let Some(old_paths) = task.attachment_paths.clone() {
                for p in old_paths {
                    if kept.iter().any(|k| same_path(k, &p)) {
                        continue;
                    }
                    if incoming_paths.iter().any(|n| same_path(n, &p)) {
                        continue;
                    }
                    if let Some(abs) = crate::attachments::resolve_attachment_path(
                        &self.scheduled_dir(task_id),
                        &p,
                    ) {
                        let _ = std::fs::remove_file(abs);
                    }
                }
            }
            task.attachment_paths = if kept.is_empty() { None } else { Some(kept) };
            task.attachment_types = if types.is_empty() { None } else { Some(types) };
        }
        if let Some(new_paths) = patch.get("attachmentPaths").and_then(|v| v.as_array()) {
            let new_types: Vec<String> = patch
                .get("attachmentTypes")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let mut paths = task.attachment_paths.take().unwrap_or_default();
            let mut types = task.attachment_types.take().unwrap_or_default();
            for (i, v) in new_paths.iter().enumerate() {
                let Some(p) = v.as_str() else { continue };
                // 同名覆盖：重传同名文件不该堆出两条指向同一份字节的记录。
                // （Windows 下同样按文件系统等价口径判同名，否则会堆出两条指向同一文件的记录）
                let existing = paths.iter().position(|x| {
                    x == p || {
                        #[cfg(windows)]
                        {
                            x.trim_end_matches(['.', ' '])
                                .eq_ignore_ascii_case(p.trim_end_matches(['.', ' ']))
                        }
                        #[cfg(not(windows))]
                        {
                            false
                        }
                    }
                });
                if let Some(pos) = existing {
                    if let Some(t) = new_types.get(i) {
                        types[pos] = t.clone();
                    }
                    continue;
                }
                paths.push(p.to_string());
                types.push(new_types.get(i).cloned().unwrap_or_else(|| "file".into()));
            }
            task.attachment_paths = if paths.is_empty() { None } else { Some(paths) };
            task.attachment_types = if types.is_empty() { None } else { Some(types) };
        }

        let snapshot = tasks.clone();
        drop(tasks);
        self.persist_blocking(&snapshot);
        true
    }

    /// Remove (cancel) a task and clean its state dir + attachments.
    pub async fn remove(&self, task_id: &str) -> bool {
        let mut tasks = self.tasks.lock().await;
        let before = tasks.len();
        tasks.retain(|t| t.id != task_id);
        let removed = tasks.len() < before;
        let snapshot = tasks.clone();
        drop(tasks);
        if removed {
            self.persist_blocking(&snapshot);
            let _ = std::fs::remove_dir_all(self.scheduled_dir(task_id));
        }
        removed
    }

    /// Toggle enabled state.
    pub async fn toggle(&self, task_id: &str) -> Option<bool> {
        let mut tasks = self.tasks.lock().await;
        let task = tasks.iter_mut().find(|t| t.id == task_id)?;
        task.enabled = !task.enabled;
        let new_state = task.enabled;
        let snapshot = tasks.clone();
        drop(tasks);
        self.persist_blocking(&snapshot);
        Some(new_state)
    }

    /// Record one completed/failed run.
    ///
    /// 【2026-12-16 运行记录】旧 `record_result(task_id, answer, goal)` 只留了一句
    /// `result`：桌面端右侧栏既拿不到「这次任务分别跑过哪几次」，也拿不到状态 /
    /// 耗时 / 工具步骤 —— 于是界面只能把整个运行时**会话**当执行记录打开，同一任务
    /// 的历次执行全挤在同一个会话内容区里（用户报障原话：「所有会话展示在一个会话
    /// 内容区」）。这里把一次执行落成两份数据：
    ///   · `history.json` 追加一条**轻量索引**（runId / 时间 / 状态 / 耗时 / 摘要）；
    ///   · `runs/<runId>.json` 落**完整产物**（生效指令 + 完整答复 + 工具步骤）。
    /// 列表接口只搬索引，点开某一次才读详情，答复再长也不会把列表接口撑爆。
    pub async fn record_run(&self, task_id: &str, run: ScheduledRunOutcome) {
        let mut tasks = self.tasks.lock().await;
        // 【codereview 2026-12-17】任务在运行途中被删掉了（`remove()` 已经
        // `remove_dir_all` 掉 `.gwork/scheduled/<taskId>/`）：这里必须立刻收手。否则下面那行
        // `create_dir_all` 会把刚删掉的目录原地复活 —— 列表里已经没有这个任务，
        // `/history`、`/run` 都够不着它（两个入口都先查存在性），盘上却留下一份永远
        // 没人读、也没人会删的 history.json + runs/。
        if !tasks.iter().any(|t| t.id == task_id) {
            return;
        }
        if let Some(task) = tasks.iter_mut().find(|t| t.id == task_id) {
            task.current_iteration += 1;
            // 【codereview 2026-12-17】`lastResult` 必须沿用旧口径（答复正文前 500 字），
            // 不能换成 `summary`（折叠空白后只留 160 字）。两处界面直接吃这个字段：
            //   · 移动端「结果」页签整段渲染它（原来能看到 500 字，换成摘要只剩 160 字）；
            //   · 桌面端任务卡靠 `lastResult.indexOf('[GOAL_ACHIEVED]')` 上色 —— 目标标记
            //     出现在第 160 字之后时就会漏判（原来是 500 字）。
            // 答复为空（中断 / 出错）时退回 `summary`：错误原因（如「未配模型」）本来就
            // 只在 summary 里，旧实现也是把那句原因写进 lastResult 的。
            let last_result_text = if run.answer.trim().is_empty() {
                run.summary.clone()
            } else {
                run.answer.clone()
            };
            task.last_result = Some(last_result_text.chars().take(500).collect());
            task.last_executed_at = Some(chrono::Utc::now().to_rfc3339());
        }
        let snapshot = tasks.clone();
        drop(tasks);
        self.persist_blocking(&snapshot);

        let iteration = snapshot
            .iter()
            .find(|t| t.id == task_id)
            .map(|t| t.current_iteration)
            .unwrap_or(0);
        let goal_achieved = run.goal_achieved;
        let finished_at = chrono::Utc::now().to_rfc3339();
        let status = normalize_run_status(&run.status);
        let record = ScheduledRunRecord {
            run_id: run.run_id.clone(),
            iteration,
            time: finished_at.clone(),
            started_at: run.started_at.clone(),
            duration_ms: run.duration_ms.max(0),
            status: status.to_string(),
            stop_reason: if run.stop_reason.is_empty() {
                "NONE".to_string()
            } else {
                run.stop_reason.clone()
            },
            goal_achieved,
            completed: status == RUN_STATUS_COMPLETED,
            session_id: run.session_id.clone(),
            model_name: run.model_name.clone(),
            error: run.error.clone(),
            // 摘要缺省由答复派生（错误/中断时答复为空，摘要也空 → 由界面按状态兜底文案）
            summary: if run.summary.trim().is_empty() {
                summarize_run_text(&run.answer)
            } else {
                run.summary.clone()
            },
            // 新记录不再把整段答复塞进索引（正文在 runs/<runId>.json）：旧格式的
            // `result` 键仍保留，读老记录时不至于缺字段。
            result: String::new(),
            step_count: run.steps.len(),
        };

        let dir = self.scheduled_dir(task_id);
        let history_path = dir.join("history.json");
        let mut history: Vec<serde_json::Value> = std::fs::read_to_string(&history_path)
            .ok()
            .and_then(|c| serde_json::from_str(&c).ok())
            .unwrap_or_default();
        if let Ok(v) = serde_json::to_value(&record) {
            history.push(v);
        }
        // 只留最近 MAX_RUN_HISTORY 条：定时任务一周能跑上百次，索引文件不能无限长。
        if history.len() > MAX_RUN_HISTORY {
            let drop_n = history.len() - MAX_RUN_HISTORY;
            history.drain(..drop_n);
        }
        if let Some(parent) = history_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        write_json_atomic(
            &history_path,
            &serde_json::to_string_pretty(&history).unwrap_or_default(),
        );

        // 单次执行的完整产物（列表接口不读它，只在这个 run 被点开时才读）
        if !run.run_id.is_empty() {
            let runs_dir = dir.join("runs");
            let _ = std::fs::create_dir_all(&runs_dir);
            let mut detail =
                serde_json::to_value(&record).unwrap_or_else(|_| serde_json::json!({}));
            if let serde_json::Value::Object(ref mut map) = detail {
                map.insert("prompt".into(), serde_json::json!(run.prompt));
                map.insert("answer".into(), serde_json::json!(run.answer));
                map.insert("steps".into(), serde_json::json!(run.steps));
            }
            write_json_atomic(
                &runs_dir.join(format!("{}.json", sanitize_run_id(&run.run_id))),
                &serde_json::to_string_pretty(&detail).unwrap_or_default(),
            );
        }
        // 索引裁到 MAX_RUN_HISTORY 条之后，被挤出去的详情文件同步删除（否则 runs/ 无上限增长）
        prune_run_details(&dir, &history);

        // 【codereview 2026-12-17】`running` 必须在记录落盘**之后**才清。
        //
        // 界面靠「running=false」判定「跑完了，把刚写的那条刷出来」，并据此停掉轮询。
        // 原先在函数开头就清标记，于是存在一个窗口：写盘还没完成、`running` 已经是
        // false → 这一次轮询拿到的仍是旧列表，并且因为 running=false **停掉轮询** ——
        // 刚跑完的那次执行就再也刷不出来了（要等用户手动再点一次任务卡）。
        // 反过来（先落盘、后清标记）保证不变式：看到 running=false 就一定读得到这条记录。
        {
            let mut tasks = self.tasks.lock().await;
            if let Some(t) = tasks.iter_mut().find(|t| t.id == task_id) {
                t.running = false;
            }
        }

        // If goal achieved or max iterations reached, auto-remove
        let should_remove = goal_achieved
            || snapshot
                .iter()
                .find(|t| t.id == task_id)
                .map(|t| t.is_max_iterations_reached())
                .unwrap_or(false);
        if should_remove {
            self.remove(task_id).await;
        }
    }

    /// 某任务的历次执行索引（新的在前）。
    ///
    /// 索引文件按「追加」写（老在前），这里反转成「最新在前」给界面用 ——
    /// 右侧栏要的是「最近一次在最上面」，与 WorkBuddy 的运行记录同序。
    pub async fn history(&self, task_id: &str) -> Vec<serde_json::Value> {
        let history_path = self.scheduled_dir(task_id).join("history.json");
        let mut list: Vec<serde_json::Value> = std::fs::read_to_string(&history_path)
            .ok()
            .and_then(|c| serde_json::from_str(&c).ok())
            .unwrap_or_default();
        list.reverse();
        list
    }

    /// 读取一次执行的完整产物。
    ///
    /// 老记录（本版本之前落的 history.json 条目：只有 `result`，没有 `runs/` 详情）
    /// 退化成「用索引字段拼一份详情」，而不是返回 404 —— 用户点历史那一条不该看到空白。
    pub async fn run_detail(&self, task_id: &str, run_id: &str) -> Option<serde_json::Value> {
        let dir = self.scheduled_dir(task_id);
        if !run_id.is_empty() {
            let detail_path = dir
                .join("runs")
                .join(format!("{}.json", sanitize_run_id(run_id)));
            if let Some(v) = std::fs::read_to_string(&detail_path)
                .ok()
                .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            {
                return Some(v);
            }
        }
        // 退化路径：从索引里找这一条
        let history: Vec<serde_json::Value> = std::fs::read_to_string(dir.join("history.json"))
            .ok()
            .and_then(|c| serde_json::from_str(&c).ok())?;
        let entry = history.into_iter().rev().find(|e| {
            if run_id.is_empty() {
                true
            } else {
                e.get("runId").and_then(|v| v.as_str()) == Some(run_id)
            }
        })?;
        let answer = entry
            .get("result")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut detail = entry.clone();
        if let serde_json::Value::Object(ref mut map) = detail {
            map.entry("answer".to_string())
                .or_insert_with(|| serde_json::json!(answer));
            map.entry("steps".to_string())
                .or_insert_with(|| serde_json::json!([]));
            map.entry("prompt".to_string())
                .or_insert_with(|| serde_json::json!(""));
        }
        Some(detail)
    }

    /// 【2026-12-16 跨轮携带】上一次执行的最终答复（`(runId, answer)`）。
    ///
    /// 定时任务每次跑完会落一次结果；WorkBuddy 那边的行为是「每次执行带上上次的
    /// 结果」。运行时**会话**里虽然已经留着上一次的问答，但那是 `history_window_size`
    /// 截断过的（默认 30 条）、也会被压缩吃掉；一旦上一次的答复被挤掉，或上次是
    /// 中断（没有正文），这一轮就完全看不见上一轮做到哪儿了。所以这里给出「上一次
    /// 的最终答复」本身，由运行器决定要不要补注入（历史里已经有的不重复注入）。
    pub async fn last_run_answer(&self, task_id: &str) -> Option<(String, String)> {
        let history_path = self.scheduled_dir(task_id).join("history.json");
        let history: Vec<serde_json::Value> = std::fs::read_to_string(&history_path)
            .ok()
            .and_then(|c| serde_json::from_str(&c).ok())
            .unwrap_or_default();
        for entry in history.iter().rev() {
            let run_id = entry
                .get("runId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            // 优先读详情文件里的 `answer`（新格式），退回索引里的 `result`（老格式）
            let mut answer = String::new();
            if !run_id.is_empty() {
                let detail_path = self
                    .scheduled_dir(task_id)
                    .join("runs")
                    .join(format!("{}.json", sanitize_run_id(&run_id)));
                if let Some(v) = std::fs::read_to_string(&detail_path)
                    .ok()
                    .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
                {
                    answer = v
                        .get("answer")
                        .and_then(|a| a.as_str())
                        .unwrap_or("")
                        .to_string();
                }
            }
            if answer.trim().is_empty() {
                answer = entry
                    .get("result")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
            }
            if !answer.trim().is_empty() {
                return Some((run_id, answer));
            }
        }
        None
    }

    /// 【2026-12-24 用户报障 · P0】上一次执行（**严格最近一次**）的完整记录。
    ///
    /// 与 [`Self::last_run_answer`] 的差别必须讲清楚：
    /// · `last_run_answer` 返回「最近一次**有正文**的执行」——上一轮中断/出错（没有正文）
    ///   时它会继续往前回溯。那是**会话历史还带着其余轮次**时的正确口径：其余轮次本来
    ///   就在上下文里，回溯只是补一条「结论没被挤掉」的保险。
    /// · 本方法返回 `history.json` 的**最后一条**，不管它有没有正文。定时任务改成
    ///   「每轮只带上一轮」之后，上下文里**只有**这一条记录 —— 此时再跳过中断的那一轮，
    ///   模型就完全不知道「上一轮跑了一半就断了、为什么断、跑到哪一步」，反而拿到更早
    ///   某一轮的结论当作「上次的结果」。所以这里必须严格取最后一条，
    ///   并把状态 / 错误原因 / 工具步骤一并带上。
    ///
    /// 返回值是 `runs/<runId>.json` 的完整详情（读不到详情文件时由 `run_detail` 退化成
    /// 用索引条目拼一份），因此字段口径与右栏点开某一条完全一致。
    pub async fn previous_run_detail(&self, task_id: &str) -> Option<serde_json::Value> {
        let history_path = self.scheduled_dir(task_id).join("history.json");
        let history: Vec<serde_json::Value> = std::fs::read_to_string(&history_path)
            .ok()
            .and_then(|c| serde_json::from_str(&c).ok())?;
        let last = history.last()?;
        let run_id = last
            .get("runId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        // run_detail 对空 runId 的口径是「取最新一条」，正好等价于 `last`；
        // 对非空 runId 则优先读详情文件、读不到再从索引里拼。两种情况都不会 404。
        self.run_detail(task_id, &run_id)
            .await
            .or(Some(last.clone()))
    }

    /// Mark a task as running (returns false if already running).
    pub async fn try_start(&self, task_id: &str) -> bool {
        let mut tasks = self.tasks.lock().await;
        let Some(task) = tasks.iter_mut().find(|t| t.id == task_id) else {
            return false;
        };
        if task.running {
            return false;
        }
        task.running = true;
        true
    }

    /// 复位运行态标记（幂等；`running` 不落盘，故无需 persist）。
    ///
    /// 【codereview 2026-12-16】`running` 一旦漏复位，该任务此后每次 `try_start` 都被
    /// 拒（调度器看着像「任务再也不跑了」），右侧栏也会永久停在「运行中」占位卡上。
    /// 正常出口由 `record_run` 清；提前 return / panic 两条出口由 `scheduled_runner` 的
    /// Drop 守卫走这里兜底。
    pub async fn clear_running(&self, task_id: &str) -> bool {
        let mut tasks = self.tasks.lock().await;
        match tasks.iter_mut().find(|t| t.id == task_id) {
            Some(t) => {
                let was = t.running;
                t.running = false;
                was
            }
            None => false,
        }
    }

    /// Get the runtime session id for a task (creating one if needed).
    pub async fn runtime_session_id(&self, task_id: &str) -> Option<String> {
        let mut tasks = self.tasks.lock().await;
        let task = tasks.iter_mut().find(|t| t.id == task_id)?;
        if task.runtime_session_id.is_none() {
            task.runtime_session_id =
                Some(format!("work-{}", &uuid::Uuid::new_v4().to_string()[..8]));
        }
        let sid = task.runtime_session_id.clone();
        let snapshot = tasks.clone();
        drop(tasks);
        self.persist_blocking(&snapshot);
        sid
    }

    /// Build the effective prompt for a run (injects goal context if goal mode).
    pub fn build_effective_prompt(task: &ScheduledTask) -> String {
        let Some(goal) = &task.goal_condition else {
            return task.prompt.clone();
        };
        let max = task
            .max_iterations
            .map(|m| m.to_string())
            .unwrap_or_else(|| "∞".into());
        format!(
            "{}\n\n--- 目标（持久目标） ---\n<objective>{}</objective>\n进度：第 {}/{} 次迭代\n如果目标已达成，请回复 [GOAL_ACHIEVED]。",
            task.prompt,
            goal,
            task.current_iteration + 1,
            max
        )
    }

    /// 间隔模式（**没有 cron** 的任务）下，距上次触发要等多久才该再跑。
    ///
    /// ⚠ 只对无 cron 的任务有意义，调用方必须先分流（见 `scheduled_driver`）。
    ///
    /// 【2026-12-23 用户报障「每天 09:00，15:59~16:59 连跑 7 次」· 根因就在这里】
    /// 旧实现里本函数对 cron 任务返回的是「**距下一次触发的剩余时间**」
    /// （`schedule.upcoming(Utc).next() - now`），而调度器拿它去和
    /// 「距上次触发已过多久」比：`elapsed >= next_delay`。
    /// 判据于是变成 `t - last >= T - t`，即 `t >= (last + T) / 2` —— 每跑一次就提前一半，
    /// 间隔逐次折半，在预定时刻前狂奔十几次（真实落盘任务 `0 0 9 ? * *` 复算出的序列
    /// 15:59→16:30→16:45→16:52→16:56→16:58→16:59 与用户截图逐条吻合）。
    /// 「剩余时间」与「已过时间」是两个量纲不同的东西，绝不能互相比较；cron 的判定
    /// 改走 `cron_due_in_window`（只看窗口里有没有触发点，与上次执行时刻无关）。
    pub fn next_delay(task: &ScheduledTask) -> std::time::Duration {
        std::time::Duration::from_secs((task.interval_minutes.max(1) as u64) * 60)
    }

    /// cron 表达式能否被内核解析。
    ///
    /// 【fail-closed】不合法就是 false，调用方据此**拒绝保存 / 不调度**。
    /// 旧实现遇到不合法表达式会静默退化成「按 intervalMinutes 跑」（默认 5 分钟）：
    /// 用户在「Cron 表达式」里写错一个字段，任务就变成每 5 分钟跑一次、界面上还显示
    /// 着那条根本没生效的表达式 —— 比直接报错危险得多。
    pub fn cron_is_valid(expr: &str) -> bool {
        expr.trim().parse::<cron::Schedule>().is_ok()
    }

    /// `(window_start, window_end]` 这段时间里是否存在 cron 触发点。
    ///
    /// 这是 cron 模式**唯一**的触发判据：触发点只来自表达式本身，与「上次什么时候跑过」
    /// 无关，所以不可能提前、更不可能连跑；窗口左开右闭保证同一个触发点不会被两个
    /// tick 看到两次（不重复执行）；`window_start` 之前错过的触发点不补跑（不搞补跑风暴）。
    ///
    /// 非法表达式 / 时间倒流（`window_end <= window_start`）一律 false —— 宁可少跑，
    /// 不可乱跑。
    pub fn cron_due_in_window(
        expr: &str,
        window_start: chrono::DateTime<chrono::Utc>,
        window_end: chrono::DateTime<chrono::Utc>,
    ) -> bool {
        if window_end <= window_start {
            return false;
        }
        let Ok(schedule) = expr.trim().parse::<cron::Schedule>() else {
            return false;
        };
        // cron crate 的 `after` 语义是「严格晚于 after（+1s）」。触发点恒为整秒，
        // 把窗口起点抹掉亚秒部分与之完全等价（整秒 S > start ⟺ S >= floor(start)+1s），
        // 却能避免「上一 tick 落在 08:59:59.5 时把 09:00:00 这个触发点漏掉」的边界丢点。
        let start = window_start.with_nanosecond(0).unwrap_or(window_start);
        match schedule.after(&start).next() {
            Some(next) => next <= window_end,
            None => false,
        }
    }

    /// 归一 cron 字段（保存路径的唯一入口口径）。
    ///
    ///   · 缺字段 / 空串 / 纯空白 → `Ok(None)`：**纯间隔模式**（按 `intervalMinutes` 跑）；
    ///   · 合法 → `Ok(Some(去掉首尾空白的表达式))`；
    ///   · 非法 → `Err(可读原因)` —— 调用方必须**拒绝**（保存回 400 / 不建任务），
    ///     绝不能静默退化成间隔模式。
    ///
    /// 【为什么必须 fail-closed】旧实现遇到解析失败会落进 `next_delay` 的间隔分支：
    /// 用户在「Cron 表达式」里写错一个字段（例如写成 5 段的 Linux cron），任务就变成
    /// 每 5 分钟跑一次，界面上还显示着那条根本没生效的表达式 —— 比直接报错危险得多。
    pub fn normalize_cron(raw: Option<&str>) -> Result<Option<String>, String> {
        let Some(raw) = raw else {
            return Ok(None);
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        match trimmed.parse::<cron::Schedule>() {
            Ok(_) => Ok(Some(trimmed.to_string())),
            Err(e) => Err(format!(
                "cron 表达式非法（需 6 或 7 段：秒 分 时 日 月 星期 [年]）：{}（{}）",
                trimmed, e
            )),
        }
    }

    /// 调度器每 tick 调一次：给定「上一次 tick 的时刻」与「现在」，判断该不该跑。
    ///
    /// 返回 `(是否触发, 新的窗口基线)`。基线**永远**是 `now` —— 窗口恒为
    /// `(上一 tick, 本 tick]`，左开右闭把时间轴切成互不重叠的段，于是
    ///   · 同一个触发点只会落进一个窗口（**不重复执行**）；
    ///   · 触发点只来自表达式本身，与「上次什么时候跑过」无关（**不可能提前 / 连跑**）。
    ///
    /// 三条硬约束（都有回归锁，见本文件 tests）：
    ///   1. 非法表达式 → 永不触发（不静默退化成间隔），即使 `run_now` 也不跑；
    ///   2. 首次见到这个任务 → 只有 `run_now` 才立刻跑，否则只记基线（不补跑历史触发点）；
    ///   3. 空档超过 [`MAX_CRON_WINDOW_SECS`] / 时间倒流 → 不补跑，只把基线推到当前 tick。
    pub fn cron_tick_decision(
        expr: &str,
        last_seen: Option<chrono::DateTime<chrono::Utc>>,
        now: chrono::DateTime<chrono::Utc>,
        run_now: bool,
    ) -> (bool, chrono::DateTime<chrono::Utc>) {
        if !Self::cron_is_valid(expr) {
            return (false, now);
        }
        let Some(prev) = last_seen else {
            return (run_now, now);
        };
        if now <= prev {
            return (false, now);
        }
        if (now - prev).num_seconds() > MAX_CRON_WINDOW_SECS {
            return (false, now);
        }
        (Self::cron_due_in_window(expr, prev, now), now)
    }

    pub fn workspace(&self) -> &Path {
        &self.workspace
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_task_defaults_and_expiry() {
        let t = ScheduledTask::default();
        assert!(!t.is_expired());
        assert!(t.is_active());
        assert!(!t.is_max_iterations_reached());
        assert_eq!(t.interval_minutes, 5);
    }

    /// 连接器选集（2026-12-15）：JSON 键名 `mcpServers`，与聊天门同口径。
    /// 老任务（没有该键）反序列化必须是 None —— **落盘格式不能迁移**（补成 Some(vec![])
    /// 会让「未设置」与「显式空集」在磁盘上不可区分）。运行时语义已改为 fail-closed：
    /// None 与 Some(vec![]) 同样「一个连接器都不放行」（见 scheduled_runner 的连接器轴）。
    #[test]
    fn test_mcp_servers_round_trip_and_legacy_default() {
        let legacy: ScheduledTask = serde_json::from_str(r#"{"id":"a","prompt":"p"}"#).unwrap();
        assert!(
            legacy.mcp_servers.is_none(),
            "legacy tasks must stay unset on disk (no migration)"
        );

        let mut t = ScheduledTask::default();
        t.mcp_servers = Some(vec!["memory".into(), "deepwiki".into()]);
        let json = serde_json::to_string(&t).unwrap();
        assert!(
            json.contains("\"mcpServers\":[\"memory\",\"deepwiki\"]"),
            "{}",
            json
        );
        let back: ScheduledTask = serde_json::from_str(&json).unwrap();
        assert_eq!(
            back.mcp_servers,
            Some(vec!["memory".to_string(), "deepwiki".to_string()])
        );

        // 显式空表 = 明确「一个都不放行」，必须与 None 区分开
        let mut none_allowed = ScheduledTask::default();
        none_allowed.mcp_servers = Some(vec![]);
        let round: ScheduledTask =
            serde_json::from_str(&serde_json::to_string(&none_allowed).unwrap()).unwrap();
        assert_eq!(round.mcp_servers, Some(vec![]));
    }

    /// 电脑控制开关（2026-12-17）：老任务必须默认关闭，序列化键名 `computerUse`。
    #[test]
    fn test_computer_use_legacy_defaults_off() {
        let legacy: ScheduledTask = serde_json::from_str(r#"{"id":"a","prompt":"p"}"#).unwrap();
        assert_eq!(legacy.computer_use, None, "老任务不得默认交出键鼠");

        let mut t = ScheduledTask::default();
        t.computer_use = Some(true);
        let json = serde_json::to_string(&t).unwrap();
        assert!(json.contains("\"computerUse\":true"), "{}", json);
        let back: ScheduledTask = serde_json::from_str(&json).unwrap();
        assert_eq!(back.computer_use, Some(true));
    }

    #[test]
    fn test_max_iterations() {
        let mut t = ScheduledTask::default();
        t.max_iterations = Some(3);
        t.current_iteration = 3;
        assert!(t.is_max_iterations_reached());
        t.current_iteration = 2;
        assert!(!t.is_max_iterations_reached());
    }

    #[test]
    fn test_effective_prompt_goal() {
        let mut t = ScheduledTask::default();
        t.prompt = "check status".into();
        t.goal_condition = Some("all tests pass".into());
        let p = ScheduledScheduler::build_effective_prompt(&t);
        assert!(p.contains("[GOAL_ACHIEVED]"));
        assert!(p.contains("all tests pass"));
    }

    #[test]
    fn test_next_delay_interval() {
        let mut t = ScheduledTask::default();
        t.interval_minutes = 10;
        assert_eq!(
            ScheduledScheduler::next_delay(&t),
            std::time::Duration::from_secs(600)
        );
    }

    /// 移动端「有效期」起点：未来某天开始的任务在那天之前不触发。
    #[test]
    fn test_start_at_gates_activation() {
        let mut t = ScheduledTask::default();
        // 历史任务 / 桌面端建的任务不带 startAt：必须保持「建了就跑」
        assert!(
            t.is_started(),
            "empty start_at must stay immediately active"
        );
        assert!(t.is_active());

        t.start_at = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
        assert!(!t.is_started(), "a future start_at must hold the task back");
        assert!(!t.is_active());

        t.start_at = (chrono::Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
        assert!(t.is_started());
        assert!(t.is_active());
    }

    /// 非法 start_at 不能把任务永久卡死：解析失败一律按「立即生效」处理。
    #[test]
    fn test_invalid_start_at_is_treated_as_started() {
        let mut t = ScheduledTask::default();
        t.start_at = "not-a-timestamp".into();
        assert!(t.is_started());
        assert!(t.is_active());
    }

    /// 旧任务落盘文件没有 start_at 字段：反序列化必须成功且默认立即生效。
    #[test]
    fn test_legacy_task_without_start_at_deserializes() {
        let legacy = serde_json::json!({
            "id": "abc12345",
            "prompt": "check status",
            "intervalMinutes": 5,
            "createdAt": "2026-01-01T00:00:00Z",
            "expireAt": "2099-01-01T00:00:00Z",
            "cancelled": false,
            "enabled": true,
            "currentIteration": 0
        });
        let t: ScheduledTask =
            serde_json::from_value(legacy).expect("legacy task must deserialize");
        assert_eq!(t.start_at, "");
        assert!(t.is_active());
    }

    /// 【P0 回归锁】任务一旦执行过（内核自动生成 `runtimeSessionId`）必须仍在
    /// `scheduled/list` 里可见。
    ///
    /// 用户侧症状：移动端新建的定时任务「建完能看见，一执行就消失」。旧 `list_all`
    /// 把 `runtime_session_id` 当归属判据，而它对**任何**调用方 sessionId 都匹配不上，
    /// 于是任务跑完一次就三条判据全不满足、被过滤掉。
    #[tokio::test]
    async fn executed_task_stays_visible_in_list() {
        let dir = std::env::temp_dir().join(format!("gwork-scheduled-list-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sched = ScheduledScheduler::new(dir.clone());

        let mut task = ScheduledTask::default();
        task.prompt = "daily report".into();
        let id = sched.add(task).await.unwrap();

        // 新建、未执行：对任意会话可见
        assert_eq!(
            sched.list_all("any-session").await.len(),
            1,
            "新建任务必须可见"
        );
        assert_eq!(
            sched.list_all("gwork-mobile").await.len(),
            1,
            "移动端占位 sid 也必须可见"
        );

        // 调度器首次执行会生成 runtimeSessionId（work-xxxx）
        let runtime = sched
            .runtime_session_id(&id)
            .await
            .expect("runtime session must be assigned");
        assert!(
            runtime.starts_with("work-"),
            "runtime id 由内核生成，不是调用方会话"
        );

        // 【核心断言】执行过之后仍然可见 —— 旧实现在这里返回空
        assert_eq!(
            sched.list_all("any-session").await.len(),
            1,
            "执行过一次的任务不得从 scheduled/list 消失（runtime_session_id 不是归属判据）"
        );
        assert_eq!(
            sched.list_all("gwork-mobile").await.len(),
            1,
            "移动端建的任务执行后必须仍可见"
        );

        // 显式绑定的任务仍按会话隔离（桌面端行为不变）
        let mut bound = ScheduledTask::default();
        bound.prompt = "bound".into();
        bound.bound_session_id = Some("sess-A".into());
        sched.add(bound).await.unwrap();
        assert_eq!(
            sched.list_all("sess-A").await.len(),
            2,
            "绑定到本会话的任务可见"
        );
        assert_eq!(
            sched.list_all("sess-B").await.len(),
            1,
            "绑定到别的会话的任务不可见（保持隔离）"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /* ───────────── 运行记录（右侧栏）契约 ───────────── */

    fn tmp_scheduled_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gwork-scheduled-runs-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn outcome(run_id: &str, answer: &str, status: &str) -> ScheduledRunOutcome {
        ScheduledRunOutcome {
            run_id: run_id.to_string(),
            status: status.to_string(),
            stop_reason: "Completed".into(),
            prompt: "daily review".into(),
            answer: answer.to_string(),
            summary: summarize_run_text(answer),
            goal_achieved: false,
            started_at: "2026-12-16T10:00:00Z".into(),
            duration_ms: 1234,
            session_id: "work-abc12345".into(),
            model_name: Some("m".into()),
            error: None,
            steps: vec![serde_json::json!({"tool":"bash","ok":true,"summary":"ls"})],
        }
    }

    /// 【2026-12-16】一次执行必须落成「索引 + 详情」两份：右侧栏列表读索引（新的在前），
    /// 点开某一次才读详情（含答复全文与工具步骤）。
    #[tokio::test]
    async fn run_history_index_and_detail_round_trip() {
        let dir = tmp_scheduled_dir("roundtrip");
        let sched = ScheduledScheduler::new(dir.clone());
        let mut task = ScheduledTask::default();
        task.prompt = "daily review".into();
        let id = sched.add(task).await.unwrap();

        sched
            .record_run(
                &id,
                outcome("scheduled-aaaa1111", "第一次答复", "completed"),
            )
            .await;
        sched
            .record_run(
                &id,
                outcome("scheduled-bbbb2222", "第二次答复", "interrupted"),
            )
            .await;

        let runs = sched.history(&id).await;
        assert_eq!(runs.len(), 2, "两次执行 = 两条索引");
        assert_eq!(
            runs[0]["runId"], "scheduled-bbbb2222",
            "最新一条必须在最前面"
        );
        assert_eq!(runs[1]["runId"], "scheduled-aaaa1111");
        // 索引只留摘要，不再搬答复全文（列表接口不能被长答复撑爆）
        assert_eq!(runs[0]["result"], "", "索引不带答复全文");
        assert_eq!(runs[0]["status"], "interrupted");
        assert_eq!(runs[1]["status"], "completed");
        assert_eq!(runs[0]["summary"], "第二次答复");
        assert_eq!(runs[0]["stepCount"], 1);
        assert_eq!(runs[0]["durationMs"], 1234);
        assert_eq!(runs[0]["iteration"], 2);
        assert_eq!(runs[0]["sessionId"], "work-abc12345");

        let detail = sched
            .run_detail(&id, "scheduled-aaaa1111")
            .await
            .expect("详情必须能读");
        assert_eq!(detail["answer"], "第一次答复");
        assert_eq!(detail["prompt"], "daily review");
        assert_eq!(detail["steps"][0]["tool"], "bash");

        // 不存在的 runId → None（接口据此回 404，而不是编一条空的）
        assert!(sched.run_detail(&id, "scheduled-nope").await.is_none());

        // 任务级 last_result / 迭代计数照旧更新
        let t = sched.get(&id).await.unwrap();
        assert_eq!(t.current_iteration, 2);
        assert_eq!(t.last_result.as_deref(), Some("第二次答复"));
        assert!(
            !t.running,
            "跑完必须清掉 running，否则右侧栏会一直显示「运行中」"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 老格式（本版本之前落的 history.json 条目：只有 `result`、没有 runId / runs 目录）
    /// 点开必须仍然有内容 —— 退化拼详情，而不是 404 空白。
    #[tokio::test]
    async fn legacy_history_entry_degrades_to_detail() {
        let dir = tmp_scheduled_dir("legacy");
        let sched = ScheduledScheduler::new(dir.clone());
        let task = ScheduledTask::default();
        let id = sched.add(task).await.unwrap();

        let legacy = serde_json::json!([{
            "iteration": 1,
            "time": "2026-12-01T10:00:00Z",
            "result": "老记录的答复",
            "completed": true,
            "goalAchieved": false,
            "stopReason": "NONE"
        }]);
        std::fs::write(
            dir.join(".gwork")
                .join("scheduled")
                .join(&id)
                .join("history.json"),
            serde_json::to_string(&legacy).unwrap(),
        )
        .unwrap();

        let runs = sched.history(&id).await;
        assert_eq!(runs.len(), 1);
        let detail = sched.run_detail(&id, "").await.expect("老记录也要能点开");
        assert_eq!(detail["answer"], "老记录的答复");
        assert_eq!(detail["steps"], serde_json::json!([]));
        // 跨轮携带用得到：老记录同样要能取到上次答复
        let (_, answer) = sched.last_run_answer(&id).await.expect("老记录也要能携带");
        assert_eq!(answer, "老记录的答复");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 跨轮携带取「最近一次有正文的答复」：中断/出错那次没有正文时不能把携带断掉。
    #[tokio::test]
    async fn last_run_answer_skips_empty_runs() {
        let dir = tmp_scheduled_dir("carry");
        let sched = ScheduledScheduler::new(dir.clone());
        let id = sched.add(ScheduledTask::default()).await.unwrap();

        sched
            .record_run(
                &id,
                outcome("scheduled-11111111", "上一轮的结论", "completed"),
            )
            .await;
        // 这一轮中断（没有答复正文）
        sched
            .record_run(&id, outcome("scheduled-22222222", "", "interrupted"))
            .await;

        let (run_id, answer) = sched
            .last_run_answer(&id)
            .await
            .expect("必须跳到有正文的那次");
        assert_eq!(run_id, "scheduled-11111111");
        assert_eq!(answer, "上一轮的结论");

        // 一次都没跑过 → None（首轮不该注入「上次执行结果」）
        let fresh = sched.add(ScheduledTask::default()).await.unwrap();
        assert!(sched.last_run_answer(&fresh).await.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 摘要：折叠换行/多空白并截断；runId 当文件名，必须挡路径穿越。
    #[test]
    fn summary_and_run_id_sanitize() {
        assert_eq!(
            summarize_run_text("  第一行\n\n  第二行  "),
            "第一行 第二行"
        );
        let long = "字".repeat(300);
        let s = summarize_run_text(&long);
        assert!(s.chars().count() <= 161, "{}", s.chars().count());
        assert!(s.ends_with('…'));
        assert_eq!(summarize_run_text("   "), "");

        assert_eq!(sanitize_run_id("../../etc/passwd"), "______etc_passwd");
        assert_eq!(sanitize_run_id("scheduled-ab12"), "scheduled-ab12");
        assert_eq!(sanitize_run_id(""), "run");
    }

    /// 索引有上限：跑了很多次也不能让 history.json 无限长（最新的一定留下）。
    #[tokio::test]
    async fn run_history_is_capped() {
        let dir = tmp_scheduled_dir("cap");
        let sched = ScheduledScheduler::new(dir.clone());
        let id = sched.add(ScheduledTask::default()).await.unwrap();

        for i in 0..(MAX_RUN_HISTORY + 5) {
            let rid = format!("scheduled-{:08}", i);
            sched.record_run(&id, outcome(&rid, "x", "completed")).await;
        }
        let runs = sched.history(&id).await;
        assert_eq!(runs.len(), MAX_RUN_HISTORY);
        assert_eq!(
            runs[0]["runId"],
            format!("scheduled-{:08}", MAX_RUN_HISTORY + 4),
            "最新的必须还在"
        );

        // 【codereview 2026-12-16】详情文件必须跟着索引一起裁：被挤出索引的那几次
        // 界面上再也看不到，文件却会永远留在 runs/ 里（无上限增长）。
        let runs_dir = dir.join(".gwork").join("scheduled").join(&id).join("runs");
        let files: Vec<String> = std::fs::read_dir(&runs_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(
            files.len(),
            MAX_RUN_HISTORY,
            "runs/ 必须与索引同宽，实际 {} 个文件",
            files.len()
        );
        assert!(
            !files.contains(&"scheduled-00000000.json".to_string()),
            "被挤出索引的那一次详情必须删掉"
        );
        // 留下的每一条都还能点开（保留集 = 当前索引）
        assert!(
            sched.run_detail(&id, "scheduled-00000000").await.is_none(),
            "删掉的 runId 必须查不到"
        );
        assert_eq!(
            sched
                .run_detail(&id, &format!("scheduled-{:08}", MAX_RUN_HISTORY + 4))
                .await
                .unwrap()["answer"],
            "x",
            "最新那条的详情必须还在"
        );
        // 原子写不留中间文件
        assert!(
            std::fs::read_dir(dir.join(".gwork").join("scheduled").join(&id))
                .unwrap()
                .flatten()
                .all(|e| !e.file_name().to_string_lossy().ends_with(".tmp")),
            "原子写（tmp + rename）不得留下 .tmp 残留"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 【codereview 2026-12-17】`to_json` 必须带上 `running`（derive 上它是 `skip_serializing`）。
    ///
    /// 少了它前端 `x.running` 恒为 `undefined`：任务卡的「运行中」状态与两条 CSS
    /// 都是死分支，右栏正显示「运行中」占位卡、旁边的任务卡却写着「就绪」。
    #[tokio::test]
    async fn list_json_exposes_running_flag() {
        let dir = tmp_scheduled_dir("runningjson");
        let sched = ScheduledScheduler::new(dir.clone());
        let id = sched.add(ScheduledTask::default()).await.unwrap();

        assert_eq!(
            sched.list_all("any").await[0].to_json()["running"],
            false,
            "空闲时也要显式给 false（键必须在，前端才不用猜）"
        );

        assert!(sched.try_start(&id).await);
        assert_eq!(
            sched.list_all("any").await[0].to_json()["running"],
            true,
            "运行中的任务卡必须拿得到 running（否则「运行中」状态是死分支）"
        );
        assert_eq!(
            sched.get(&id).await.unwrap().to_json()["running"],
            true,
            "scheduled/get 同口径"
        );

        // 落盘格式不得跟着变：running 仍是瞬态字段，不进 global-scheduled-tasks.json
        sched.persist().await;
        let disk = std::fs::read_to_string(
            dir.join(".gwork")
                .join("sessions")
                .join("global-scheduled-tasks.json"),
        )
        .unwrap();
        assert!(!disk.contains("\"running\""), "running 不得落盘: {}", disk);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 【codereview 2026-12-17】`record_run` 的两条不变式：
    ///   1) 记录**落盘之后**才清 `running` —— 界面见 running=false 就会把这一轮刷出来的
    ///      列表当最终态并停掉轮询，若那时记录还没落盘，这次执行就再也刷不出来；
    ///   2) 任务已被删除时，迟到的收尾不得把 `.gwork/scheduled/<taskId>/` 在磁盘上复活。
    #[tokio::test]
    async fn record_run_clears_running_after_write_and_never_resurrects_removed_task() {
        let dir = tmp_scheduled_dir("recordrunorder");
        let sched = ScheduledScheduler::new(dir.clone());
        let id = sched.add(ScheduledTask::default()).await.unwrap();
        assert!(sched.try_start(&id).await);

        sched
            .record_run(&id, outcome("scheduled-order", "x", "completed"))
            .await;
        assert!(
            !sched.get(&id).await.unwrap().running,
            "record_run 收尾必须清 running"
        );
        assert_eq!(sched.history(&id).await.len(), 1, "记录必须已经落盘");

        // 运行途中被删：remove() 已经把目录删掉，迟到的 record_run 不得再写回来
        assert!(sched.remove(&id).await);
        let scheduled_dir = dir.join(".gwork").join("scheduled").join(&id);
        assert!(!scheduled_dir.exists(), "remove 之后状态目录应已删除");
        sched
            .record_run(&id, outcome("scheduled-late", "迟到的一次", "completed"))
            .await;
        assert!(
            !scheduled_dir.exists(),
            "已删除任务的迟到收尾不得把状态目录复活（盘上会留下一份永远没人读的 history.json + runs/）: {:?}",
            scheduled_dir
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 【codereview 2026-12-16】`clear_running` 必须幂等且只影响目标任务：
    /// 它是 `running` 漏复位（提前 return / panic）时的兜底复位入口。
    #[tokio::test]
    async fn clear_running_resets_only_the_target_task() {
        let dir = tmp_scheduled_dir("clearrunning");
        let sched = ScheduledScheduler::new(dir.clone());
        let a = sched.add(ScheduledTask::default()).await.unwrap();
        let b = sched.add(ScheduledTask::default()).await.unwrap();

        assert!(sched.try_start(&a).await, "首次占用必须成功");
        assert!(!sched.try_start(&a).await, "运行中不得二次进入");
        assert!(sched.try_start(&b).await);

        assert!(sched.clear_running(&a).await, "返回「之前确实是 running」");
        assert!(!sched.clear_running(&a).await, "重复调用幂等");
        assert!(
            sched.try_start(&a).await,
            "复位后必须能再次启动（否则任务永远不再跑）"
        );
        assert!(sched.get(&b).await.unwrap().running, "不得误清别的任务");
        assert!(
            !sched.clear_running("no-such-task").await,
            "不存在的任务返回 false 而不是 panic"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 【codereview 2026-12-17】`lastResult` 必须保持旧口径（答复正文前 500 字），不得换成摘要。
    ///
    /// 改用 `summary` 会同时打坏两处界面：移动端「结果」页签整段渲染它（500 字 → 160 字），
    /// 桌面端任务卡靠 `indexOf('[GOAL_ACHIEVED]')` 上色（标记在 160 字之后就会漏判）。
    #[tokio::test]
    async fn last_result_keeps_the_answer_body_not_the_summary() {
        let dir = tmp_scheduled_dir("lastresult");
        let sched = ScheduledScheduler::new(dir.clone());
        let id = sched.add(ScheduledTask::default()).await.unwrap();

        // 答复比 lastResult 上限（500 字）长，且目标标记落在摘要上限（160 字）之后
        let mut answer = "字".repeat(300);
        answer.push_str("[GOAL_ACHIEVED]");
        answer.push_str(&"尾".repeat(300));
        sched
            .record_run(&id, outcome("scheduled-lastresult", &answer, "completed"))
            .await;

        let t = sched.get(&id).await.unwrap();
        let last = t.last_result.expect("lastResult 必须写");
        assert_eq!(
            last.chars().count(),
            500,
            "仍是答复正文前 500 字（旧口径）: {}",
            last.chars().count()
        );
        assert!(
            last.contains("[GOAL_ACHIEVED]"),
            "任务卡靠这个标记上色：标记在第 160 字之后时不得被摘要口径吞掉"
        );
        // 索引里的摘要仍是 160 字上限（列表只搬摘要，两条口径互不影响）
        assert!(
            sched.history(&id).await[0]["summary"]
                .as_str()
                .unwrap()
                .chars()
                .count()
                <= 161
        );

        // 答复为空（中断 / 出错）时退回 summary：错误原因只写在 summary 里
        let mut failed = outcome("scheduled-noresult", "", "error");
        failed.summary = "No model configured".into();
        sched.record_run(&id, failed).await;
        assert_eq!(
            sched.get(&id).await.unwrap().last_result.as_deref(),
            Some("No model configured"),
            "没有正文时必须把错误原因写进 lastResult（否则界面上这次执行一片空白）"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 【codereview 2026-12-17 · P0 数据丢失】新附件同名覆盖旧字节后，不得被 keep 清单删除。
    ///
    /// 缺陷机制：新字节在 HTTP 层**先落盘**（覆盖同名旧文件），随后 update 才按
    /// `attachmentKeepPaths` 清理「被移除的旧附件」。若两者同名，删除会命中刚写入的
    /// 新字节 —— `attachment_paths` 留着一条指向**已删除文件**的记录，运行时读不到
    /// 任何内容，而界面仍显示该附件。
    #[tokio::test]
    async fn incoming_attachment_survives_keep_list_cleanup() {
        let dir = tmp_scheduled_dir("attach-collision");
        let sched = ScheduledScheduler::new(dir.clone());

        let mut task = ScheduledTask::default();
        task.prompt = "p".into();
        task.attachment_paths = Some(vec!["uploads/a.txt".into(), "uploads/old.txt".into()]);
        task.attachment_types = Some(vec!["file".into(), "file".into()]);
        let id = sched.add(task).await.unwrap();

        let uploads = sched.scheduled_dir_pub(&id).join("uploads");
        std::fs::create_dir_all(&uploads).unwrap();
        std::fs::write(uploads.join("a.txt"), b"OLD").unwrap();
        std::fs::write(uploads.join("old.txt"), b"OLD").unwrap();

        // 模拟 HTTP 层已把新字节覆盖到同名路径（a.txt = NEW）。
        std::fs::write(uploads.join("a.txt"), b"NEW").unwrap();

        // 用户移除了旧附件 old.txt，且重传了同名 a.txt（keep 清单里没有它）。
        let patch = serde_json::json!({
            "attachmentKeepPaths": [],
            "attachmentPaths": ["uploads/a.txt"],
            "attachmentTypes": ["file"],
        });
        assert!(sched.update(&id, patch).await);

        assert!(
            uploads.join("a.txt").is_file(),
            "本次新传的同名附件不得被 keep 清理误删（否则任务指向不存在的文件）"
        );
        assert_eq!(
            std::fs::read(uploads.join("a.txt")).unwrap(),
            b"NEW",
            "留下必须是刚上传的新字节"
        );
        assert!(
            !uploads.join("old.txt").exists(),
            "被移除的旧附件仍应连字节一起删"
        );
        assert_eq!(
            sched.get(&id).await.unwrap().attachment_paths,
            Some(vec!["uploads/a.txt".to_string()]),
            "清单必须与磁盘上真实存在的字节一致"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 【codereview 2026-12-17 · P0】编辑态改上下文长度必须真的落盘。
    ///
    /// 缺陷机制：`ScheduledUpdateForm` 收了 `contextLength`、scheduled_api 也写进了 patch，
    /// 但 update 此前**没有对应分支** —— patch 被静默丢弃，用户改了、保存成功、
    /// 运行时仍按旧值。`null` = 显式清除（跟随默认），缺字段 = 不改。
    #[tokio::test]
    async fn update_applies_and_clears_context_length() {
        let dir = tmp_scheduled_dir("ctxlen");
        let sched = ScheduledScheduler::new(dir.clone());
        let mut task = ScheduledTask::default();
        task.prompt = "p".into();
        task.context_length = Some(128_000);
        let id = sched.add(task).await.unwrap();

        assert!(
            sched
                .update(&id, serde_json::json!({"contextLength": 200_000}))
                .await
        );
        assert_eq!(
            sched.get(&id).await.unwrap().context_length,
            Some(200_000),
            "显式值必须落盘"
        );

        assert!(
            sched
                .update(&id, serde_json::json!({"contextLength": null}))
                .await
        );
        assert_eq!(
            sched.get(&id).await.unwrap().context_length,
            None,
            "null = 显式清除"
        );

        assert!(sched.update(&id, serde_json::json!({"prompt": "q"})).await);
        assert_eq!(
            sched.get(&id).await.unwrap().context_length,
            None,
            "缺字段 = 不改"
        );

        // 非法值必须拒绝整个 patch，而不是静默丢弃（与 mcpServers 同口径）
        assert!(
            !sched
                .update(&id, serde_json::json!({"contextLength": "abc"}))
                .await
        );
        assert_eq!(
            sched.get(&id).await.unwrap().prompt,
            "q",
            "非法 patch 不得半途生效"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 【2026-12-20 移动端编辑】有效期（startAt / expireAt）必须能通过 update 改。
    ///
    /// 缺陷机制：`scheduled_api::add` 早就收了这两个字段，但 `ScheduledUpdateForm` 没有它们、
    /// update 的 patch 也没有对应分支 —— 移动端编辑「有效期」区间保存成功后任务仍按
    /// 旧窗口跑（panel 上明明改过）。空串语义见 scheduled_api::update 的注释。
    #[tokio::test]
    async fn update_applies_start_and_expire_at() {
        let dir = tmp_scheduled_dir("validity");
        let sched = ScheduledScheduler::new(dir.clone());
        let mut task = ScheduledTask::default();
        task.prompt = "p".into();
        let id = sched.add(task).await.unwrap();

        assert!(
            sched
                .update(&id, serde_json::json!({"startAt": "2030-01-01T00:00:00Z"}))
                .await
        );
        assert_eq!(
            sched.get(&id).await.unwrap().start_at,
            "2030-01-01T00:00:00Z"
        );
        assert!(sched.update(&id, serde_json::json!({"startAt": ""})).await);
        assert_eq!(
            sched.get(&id).await.unwrap().start_at,
            "",
            "空串 = 清除起点（立即生效）"
        );

        assert!(
            sched
                .update(&id, serde_json::json!({"expireAt": "2030-12-31T15:59:59Z"}))
                .await
        );
        assert_eq!(
            sched.get(&id).await.unwrap().expire_at,
            "2030-12-31T15:59:59Z"
        );

        // 缺字段 = 不改（optional patch）
        assert!(sched.update(&id, serde_json::json!({"name": "n"})).await);
        assert_eq!(
            sched.get(&id).await.unwrap().expire_at,
            "2030-12-31T15:59:59Z"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 【codereview 2026-12-17 · P0】非法 `mcpServers` 不得让整个 patch 静默消失。
    ///
    /// 旧实现返回 `false`，HTTP 层据此回 **404「任务不存在」** —— 用户看到的是「任务没了」，
    /// 而实际是提交了一个格式错误的字段（真正的 404 语义应是任务不存在）。
    #[tokio::test]
    async fn invalid_mcp_servers_rejects_without_half_applying() {
        let dir = tmp_scheduled_dir("mcp-invalid");
        let sched = ScheduledScheduler::new(dir.clone());
        let mut task = ScheduledTask::default();
        task.prompt = "p".into();
        let id = sched.add(task).await.unwrap();

        assert!(
            !sched
                .update(&id, serde_json::json!({"prompt": "q", "mcpServers": 123}))
                .await
        );
        assert_eq!(
            sched.get(&id).await.unwrap().prompt,
            "p",
            "非法 patch 不得半途生效"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /* ───────────── cron 调度（2026-12-23 用户报障「表达式执行不对」） ───────────── */

    use chrono::{Datelike, TimeZone};

    fn utc(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> chrono::DateTime<chrono::Utc> {
        chrono::Utc
            .with_ymd_and_hms(y, mo, d, h, mi, s)
            .single()
            .expect("测试用的 UTC 时刻必须合法")
    }

    fn secs(n: i64) -> chrono::Duration {
        chrono::Duration::seconds(n)
    }

    /// 窗口判据真值表：只有 `(start, end]` 里真的存在触发点才算「该跑」。
    #[test]
    fn cron_window_fires_only_when_a_trigger_point_falls_inside() {
        let expr = "0 0 9 ? * *";
        let fire = utc(2026, 12, 23, 9, 0, 0);

        // 右闭：触发点正好落在窗口末尾 → 算
        assert!(ScheduledScheduler::cron_due_in_window(
            expr,
            fire - secs(30),
            fire
        ));
        // 左开：窗口从触发点这一秒开始 → 不算（否则会被两个 tick 各看一次）
        assert!(!ScheduledScheduler::cron_due_in_window(
            expr,
            fire,
            fire + secs(30)
        ));
        // 窗口完全在触发点之前 / 之后
        assert!(!ScheduledScheduler::cron_due_in_window(
            expr,
            fire - secs(60),
            fire - secs(1)
        ));
        assert!(!ScheduledScheduler::cron_due_in_window(
            expr,
            fire + secs(1),
            fire + secs(60)
        ));
        // 亚秒：上一 tick 落在 08:59:59.5 时，09:00:00 仍必须被看见（不能因为抹掉亚秒漏点）
        assert!(ScheduledScheduler::cron_due_in_window(
            expr,
            fire - chrono::Duration::milliseconds(500),
            fire + chrono::Duration::milliseconds(200)
        ));
        // 时间倒流 / 空窗口：一律不跑
        assert!(!ScheduledScheduler::cron_due_in_window(expr, fire, fire));
        assert!(!ScheduledScheduler::cron_due_in_window(
            expr,
            fire,
            fire - secs(30)
        ));
        // 非法表达式：绝不触发
        assert!(!ScheduledScheduler::cron_due_in_window(
            "0 9 * * *",
            fire - secs(30),
            fire
        ));
    }

    /// 【P0 回归锁】每天 09:00 的任务，整段时间里**只允许触发一次**，且只能在 09:00 之后。
    ///
    /// 旧实现把「距下次触发的剩余时间」拿去和「距上次触发已过时间」比，判据退化成
    /// `t >= (last + T) / 2` —— 每跑一次提前一半，在预定时刻前狂奔十几次
    /// （用户报障：每天 09:00 的任务在 15:59~16:59 连跑 7 次）。
    #[test]
    fn cron_never_storms_before_the_scheduled_time() {
        let expr = "0 0 9 ? * *";
        let mut prev: Option<chrono::DateTime<chrono::Utc>> = None;
        let mut fired: Vec<chrono::DateTime<chrono::Utc>> = Vec::new();
        let mut t = utc(2026, 12, 23, 8, 0, 0);
        let end = utc(2026, 12, 23, 10, 0, 0);
        while t <= end {
            let (due, baseline) = ScheduledScheduler::cron_tick_decision(expr, prev, t, false);
            assert_eq!(
                baseline, t,
                "窗口基线必须永远推进到本 tick（否则窗口会重叠）"
            );
            if due {
                fired.push(t);
            }
            prev = Some(baseline);
            t += secs(30);
        }
        assert_eq!(fired.len(), 1, "两小时里只允许触发一次，实际: {:?}", fired);
        let at = fired[0];
        assert!(
            at >= utc(2026, 12, 23, 9, 0, 0) && at <= utc(2026, 12, 23, 9, 0, 30),
            "触发必须落在 09:00:00~09:00:30（一个 tick 之内），实际 {:?}",
            at
        );
    }

    /// 同一个触发点不得被两个 tick 各看一次（窗口左开右闭把时间轴切成互不重叠的段）。
    #[test]
    fn cron_does_not_double_fire_the_same_trigger_point() {
        let expr = "0 0 9 ? * *";
        let fire = utc(2026, 12, 23, 9, 0, 0);
        let (due1, baseline1) =
            ScheduledScheduler::cron_tick_decision(expr, Some(fire - secs(30)), fire, false);
        assert!(due1, "触发点落在窗口内必须触发");
        let (due2, _) =
            ScheduledScheduler::cron_tick_decision(expr, Some(baseline1), fire + secs(30), false);
        assert!(!due2, "同一个触发点不得被第二个 tick 再算一次");
    }

    /// 进程被挂起 / 机器休眠后的长空档**不补跑**：只把基线推到当前 tick。
    #[test]
    fn cron_does_not_catch_up_after_a_long_gap() {
        let expr = "0 0 9 ? * *";
        let fire = utc(2026, 12, 23, 9, 0, 0);

        // 空档 1.5 小时（休眠）：窗口里有 09:00 也不补跑
        let (due, baseline) = ScheduledScheduler::cron_tick_decision(
            expr,
            Some(utc(2026, 12, 23, 8, 0, 0)),
            fire + secs(30),
            false,
        );
        assert!(!due, "休眠期间错过的触发点不得补跑");
        assert_eq!(baseline, fire + secs(30), "基线必须推到当前 tick");

        // 边界：恰好等于上限仍按正常窗口判定；超过 1 秒就不补跑
        let (due, _) = ScheduledScheduler::cron_tick_decision(
            expr,
            Some(fire - secs(MAX_CRON_WINDOW_SECS)),
            fire,
            false,
        );
        assert!(due, "恰好等于上限的窗口必须正常判定");
        let (due, _) = ScheduledScheduler::cron_tick_decision(
            expr,
            Some(fire - secs(MAX_CRON_WINDOW_SECS + 1)),
            fire,
            false,
        );
        assert!(!due, "超过上限的窗口一律不补跑");

        // 时间倒流（系统时钟被往回调）：不得触发
        let (due, baseline) =
            ScheduledScheduler::cron_tick_decision(expr, Some(fire), fire - secs(30), false);
        assert!(!due, "时间倒流不得触发");
        assert_eq!(baseline, fire - secs(30));
    }

    /// 首次被调度器看到：只有 `runNow` 才立刻跑；`runNow` 不会让任务每 tick 都跑。
    #[test]
    fn cron_first_sight_only_runs_on_run_now() {
        let expr = "0 0 9 ? * *";
        let t = utc(2026, 12, 23, 8, 0, 0);

        let (due, baseline) = ScheduledScheduler::cron_tick_decision(expr, None, t, false);
        assert!(!due, "首次见到只记基线，不补跑历史触发点");
        assert_eq!(baseline, t);

        let (due, baseline) = ScheduledScheduler::cron_tick_decision(expr, None, t, true);
        assert!(due, "runNow 任务首次被看到时立刻跑一次");
        assert_eq!(baseline, t);

        let (due, _) = ScheduledScheduler::cron_tick_decision(expr, Some(t), t + secs(30), true);
        assert!(!due, "runNow 只在首次生效，不得让任务每 tick 都跑");
    }

    /// 非法表达式：fail-closed —— 永不调度，即使 `runNow` 也不跑（绝不退化成间隔模式）。
    #[test]
    fn invalid_cron_never_schedules_even_with_run_now() {
        let now = utc(2026, 12, 23, 9, 0, 0);
        for bad in [
            "",
            "   ",
            "0 9 * * *",
            "not a cron",
            "0 0 9 ? * 8",
            "99 0 9 ? * *",
        ] {
            assert!(
                !ScheduledScheduler::cron_is_valid(bad),
                "必须判非法: {:?}",
                bad
            );
            let (due, baseline) = ScheduledScheduler::cron_tick_decision(bad, None, now, true);
            assert!(!due, "非法表达式不得调度: {:?}", bad);
            assert_eq!(baseline, now);
            let (due, _) =
                ScheduledScheduler::cron_tick_decision(bad, Some(now - secs(30)), now, false);
            assert!(!due, "非法表达式不得调度: {:?}", bad);
        }
        // 合法表达式必须仍然可用（别把 fail-closed 写成 fail-everything）
        assert!(ScheduledScheduler::cron_is_valid("0 0 9 ? * *"));
        assert!(ScheduledScheduler::cron_is_valid("0 */5 * ? * *"));
    }

    /// 星期字段沿用 Quartz 编号（1=SUN .. 7=SAT）—— 桌面端 / 移动端的 buildCron 都按它拼，
    /// 内核若换口径，「每周一」会变成「每周二」执行。
    #[test]
    fn cron_day_of_week_uses_quartz_numbering() {
        let monday = utc(2026, 12, 21, 9, 0, 0);
        let tuesday = utc(2026, 12, 22, 9, 0, 0);
        let friday = utc(2026, 12, 25, 9, 0, 0);
        let sunday = utc(2026, 12, 20, 9, 0, 0);
        assert_eq!(monday.weekday(), chrono::Weekday::Mon, "基准日期必须是周一");
        assert_eq!(tuesday.weekday(), chrono::Weekday::Tue);
        assert_eq!(friday.weekday(), chrono::Weekday::Fri);
        assert_eq!(sunday.weekday(), chrono::Weekday::Sun);

        assert!(
            ScheduledScheduler::cron_due_in_window("0 0 9 ? * 2", monday - secs(30), monday),
            "Quartz 2 = 周一"
        );
        assert!(
            !ScheduledScheduler::cron_due_in_window("0 0 9 ? * 2", tuesday - secs(30), tuesday),
            "周二不得被 2 命中"
        );
        assert!(
            ScheduledScheduler::cron_due_in_window("0 0 9 ? * 6", friday - secs(30), friday),
            "Quartz 6 = 周五"
        );
        assert!(
            ScheduledScheduler::cron_due_in_window("0 0 9 ? * 1", sunday - secs(30), sunday),
            "Quartz 1 = 周日"
        );
        // 工作日模板（桌面端模板用的就是 2,3,4,5,6）
        assert!(ScheduledScheduler::cron_due_in_window(
            "0 0 9 ? * 2,3,4,5,6",
            monday - secs(30),
            monday
        ));
        assert!(!ScheduledScheduler::cron_due_in_window(
            "0 0 9 ? * 2,3,4,5,6",
            sunday - secs(30),
            sunday
        ));
    }

    /// 间隔模式的 cron（桌面端 / 移动端的间隔页签拼的是 `0 */N * ? * DOW`）：
    /// 只在整 N 分钟的刻度上触发，刻度之间不触发。
    #[test]
    fn interval_style_cron_fires_on_its_minute_marks() {
        let expr = "0 */5 * ? * *";
        assert!(ScheduledScheduler::cron_due_in_window(
            expr,
            utc(2026, 12, 23, 9, 4, 30),
            utc(2026, 12, 23, 9, 5, 0)
        ));
        assert!(!ScheduledScheduler::cron_due_in_window(
            expr,
            utc(2026, 12, 23, 9, 5, 0),
            utc(2026, 12, 23, 9, 5, 30)
        ));
        assert!(ScheduledScheduler::cron_due_in_window(
            expr,
            utc(2026, 12, 23, 9, 9, 30),
            utc(2026, 12, 23, 9, 10, 0)
        ));
        assert!(!ScheduledScheduler::cron_due_in_window(
            expr,
            utc(2026, 12, 23, 9, 6, 0),
            utc(2026, 12, 23, 9, 9, 59)
        ));
    }

    /// `next_delay` 只表达**间隔**语义：cron 任务必须走 `cron_tick_decision`，
    /// 调度器不得再把 cron 塞回这条判据（那正是「连跑」的根因）。
    #[test]
    fn next_delay_is_interval_only() {
        let mut t = ScheduledTask::default();
        t.cron = Some("0 0 9 ? * *".into());
        t.interval_minutes = 7;
        assert_eq!(
            ScheduledScheduler::next_delay(&t),
            std::time::Duration::from_secs(420),
            "next_delay 不得再对 cron 返回「距下次触发的剩余时间」"
        );
    }

    /// 保存路径 fail-closed：非法 cron 不建任务；空白 = 纯间隔；合法值去掉首尾空白。
    #[tokio::test]
    async fn add_rejects_invalid_cron_and_normalizes_blank() {
        let dir = tmp_scheduled_dir("cron-add");
        let sched = ScheduledScheduler::new(dir.clone());

        let mut bad = ScheduledTask::default();
        bad.prompt = "p".into();
        bad.cron = Some("0 9 * * *".into());
        assert!(
            sched.add(bad).await.is_err(),
            "非法 cron 必须拒绝建任务（不得静默按间隔跑）"
        );
        assert!(
            sched.list_all("any").await.is_empty(),
            "被拒绝的任务不得进列表"
        );

        let mut blank = ScheduledTask::default();
        blank.prompt = "p".into();
        blank.cron = Some("   ".into());
        let id = sched.add(blank).await.unwrap();
        assert_eq!(
            sched.get(&id).await.unwrap().cron,
            None,
            "空白 cron = 纯间隔模式"
        );

        let mut ok = ScheduledTask::default();
        ok.prompt = "p".into();
        ok.cron = Some("  0 0 9 ? * *  ".into());
        let id2 = sched.add(ok).await.unwrap();
        assert_eq!(
            sched.get(&id2).await.unwrap().cron.as_deref(),
            Some("0 0 9 ? * *"),
            "合法表达式必须去掉首尾空白"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 编辑路径 fail-closed：非法 cron 拒绝**整个** patch（不半途生效）；空串 / null = 清除；
    /// 缺字段 = 不改；非字符串不得被当成「没传」。
    #[tokio::test]
    async fn update_validates_cron_before_applying_anything() {
        let dir = tmp_scheduled_dir("cron-update");
        let sched = ScheduledScheduler::new(dir.clone());
        let mut task = ScheduledTask::default();
        task.prompt = "p".into();
        task.cron = Some("0 0 9 ? * *".into());
        let id = sched.add(task).await.unwrap();

        assert!(
            !sched
                .update(&id, serde_json::json!({"prompt": "q", "cron": "0 9 * * *"}))
                .await
        );
        let t = sched.get(&id).await.unwrap();
        assert_eq!(t.prompt, "p", "非法 patch 不得半途生效");
        assert_eq!(t.cron.as_deref(), Some("0 0 9 ? * *"), "原表达式不得被改坏");

        assert!(
            !sched.update(&id, serde_json::json!({"cron": 123})).await,
            "非字符串必须拒绝"
        );

        assert!(
            sched
                .update(&id, serde_json::json!({"cron": " 0 30 8 ? * 2,3,4,5,6 "}))
                .await
        );
        assert_eq!(
            sched.get(&id).await.unwrap().cron.as_deref(),
            Some("0 30 8 ? * 2,3,4,5,6"),
            "合法值必须落盘且去空白"
        );

        assert!(sched.update(&id, serde_json::json!({"cron": ""})).await);
        assert_eq!(
            sched.get(&id).await.unwrap().cron,
            None,
            "空串 = 清除 cron（回到纯间隔）"
        );

        assert!(
            sched
                .update(&id, serde_json::json!({"cron": "0 0 9 ? * *"}))
                .await
        );
        assert!(sched.update(&id, serde_json::json!({"cron": null})).await);
        assert_eq!(sched.get(&id).await.unwrap().cron, None, "null = 清除 cron");

        assert!(sched.update(&id, serde_json::json!({"prompt": "r"})).await);
        assert_eq!(sched.get(&id).await.unwrap().cron, None, "缺字段 = 不改");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
