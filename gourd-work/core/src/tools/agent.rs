//! Sub-agent tools: task, multitask, await_tasks.
//!
//! These tools let the main agent delegate work to specialized sub-agents.
//! Background tasks return a token immediately; results are collected via
//! await_tasks. Foreground tasks block until completion.

use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;

use async_trait::async_trait;
use futures_util::FutureExt;
use once_cell::sync::Lazy;
use serde_json::json;
use tokio::sync::{mpsc, Mutex};
use tokio_util::sync::CancellationToken;

use super::registry::{Tool, ToolContext, ToolOutput};
use crate::agents::TaskEffort;
use crate::config::Settings;
use crate::protocol::Frame;
use crate::team::{SubAgentTask, TeamOrchestrator};
use crate::tools::ToolRegistry;

/// How long a finished background result stays collectable.
///
/// `await_tasks` removes an entry when it hands the result to the model, but a
/// result is not always collected: the task can be killed, the run can end
/// before the model asks, or the user can abandon the conversation. Nothing ever
/// evicted the leftovers, so every uncollected result — each up to a full
/// sub-agent answer — stayed in memory for the life of the process.
const BG_RESULT_TTL: std::time::Duration = std::time::Duration::from_secs(3600);

/// Hard cap on retained results, for a process that delegates faster than the
/// TTL can expire (many short tasks in one long session).
const BG_RESULT_MAX: usize = 64;
/// Maximum resident bytes occupied by background answer payloads.
const BG_RESULT_TOTAL_BYTES: usize = 16 * 1024 * 1024;
/// Answers larger than this are kept on disk instead of in `BG_RESULTS`.
const BG_RESULT_ENTRY_BYTES: usize = 2 * 1024 * 1024;

/// One finished background result.
struct BgResult {
    /// Inline answer, or empty when `spill_path` owns the payload.
    output: String,
    /// Oversized answers survive in full without occupying the memory budget.
    /// The guard lives in the cache entry, not in a short-lived conversion to
    /// PathBuf: dropping it before insertion would delete the answer at once.
    spill_path: Option<SpillFile>,
    /// When the task settled; drives [`BG_RESULT_TTL`].
    at: std::time::Instant,
    /// The conversation that started the task.
    owner: String,
}

impl BgResult {
    fn resident_bytes(&self) -> usize {
        if self.spill_path.is_some() {
            0
        } else {
            self.output.len()
        }
    }
}

// Dropping a cache entry drops its SpillFile guard, which deletes the file.
// `claim_bg_result` takes the guard out first so a collected answer survives
// until its read has completed (or the read itself is cancelled).

/// Global background task registry: token → finished result.
static BG_RESULTS: Lazy<Mutex<HashMap<String, BgResult>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Owns one temporary answer file outside `BG_RESULTS` as well as inside it.
/// In particular, cancellation while the file is written or read must not leave
/// an orphaned multi-megabyte file in the shared temp directory.
struct SpillFile(std::path::PathBuf);

impl SpillFile {
    fn new(path: std::path::PathBuf) -> Self {
        Self(path)
    }

    /// Create a private file before the first await and transfer its lifetime
    /// to the guard immediately. A cancelled write therefore cannot orphan a
    /// complete (or partially complete) answer in the shared temp directory.
    async fn create(path: std::path::PathBuf) -> std::io::Result<(Self, tokio::fs::File)> {
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&path).await?;
        Ok((Self(path), file))
    }
}

impl Drop for SpillFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn bg_results_resident_bytes(results: &HashMap<String, BgResult>) -> usize {
    results.values().map(BgResult::resident_bytes).sum()
}

/// Evict oldest-first until both entry and resident-byte budgets have room for
/// the incoming result. Dropping an entry also removes its spill file, if any.
fn enforce_bg_result_limits(results: &mut HashMap<String, BgResult>, incoming_bytes: usize) {
    let mut resident_bytes = bg_results_resident_bytes(results);
    while !results.is_empty()
        && (results.len() >= BG_RESULT_MAX
            || resident_bytes.saturating_add(incoming_bytes) > BG_RESULT_TOTAL_BYTES)
    {
        let oldest = results
            .iter()
            .min_by_key(|(_, result)| result.at)
            .map(|(token, _)| token.clone());
        let Some(oldest) = oldest else { break };
        if let Some(result) = results.remove(&oldest) {
            resident_bytes = resident_bytes.saturating_sub(result.resident_bytes());
        }
    }
}

/// Store a finished result, evicting what can no longer be collected.
///
/// Called on every completion path, so it is also the only place that ever
/// *removes* an uncollected result — that is what makes the map bounded.
async fn store_bg_result(token: &str, owner: &str, mut output: String) {
    // A task cancelled by session deletion still runs its settlement path. Its
    // answer belongs to a conversation that no longer exists and nothing can
    // ever collect it, so it must not enter the registry at all.
    if crate::react::bg_gate::is_discarded(owner).await {
        return;
    }

    let mut spill_file = None;
    if output.len() > BG_RESULT_ENTRY_BYTES {
        let path =
            std::env::temp_dir().join(format!("gwork-bg-result-{}.txt", uuid::Uuid::new_v4()));
        let write = async {
            use tokio::io::AsyncWriteExt;
            let (guard, mut file) = SpillFile::create(path).await?;
            file.write_all(output.as_bytes()).await?;
            file.flush().await?;
            Ok::<SpillFile, std::io::Error>(guard)
        };
        match write.await {
            Ok(guard) => {
                spill_file = Some(guard);
                output = String::new();
            }
            Err(error) => {
                // Disk pressure must not silently destroy the answer. Keep this
                // exceptional result inline and let the byte-budget eviction
                // below reclaim older entries instead.
                tracing::warn!(%error, "failed to spill an oversized background result; retaining the complete answer in memory");
            }
        }
    }
    let mut results = BG_RESULTS.lock().await;
    let now = std::time::Instant::now();
    results.retain(|_, r| now.duration_since(r.at) < BG_RESULT_TTL);
    // Replacement must not count both the old and new payload against a budget.
    results.remove(token);
    let result = BgResult {
        output,
        spill_path: spill_file,
        at: now,
        owner: owner.to_string(),
    };
    enforce_bg_result_limits(&mut results, result.resident_bytes());
    results.insert(token.to_string(), result);
    // `spill_file` was moved into the entry above: the registry owns cleanup
    // until claim/eviction. No temporary guard is dropped on this path.
}

/// What one attempt to collect a token found.
enum Claim {
    /// The finished inline answer, removed from the registry by this call.
    Completed(String),
    /// A full oversized answer whose ownership moved to the collector.
    Spilled(SpillFile),
    /// A result existed but is older than [`BG_RESULT_TTL`]; it has been dropped.
    Expired,
    /// Nothing to collect: never started, already collected, or evicted.
    Missing,
}

/// Take a finished result out of the registry, if there is one to take.
///
/// Reading and removing happen under **one** lock hold (the caller passes the
/// guard). The previous shape cloned the answer, released the lock and only then
/// removed the entry, so two concurrent `await_tasks` calls on the same token
/// both got the full result and the model could process one sub-agent's answer
/// twice. Expiry is enforced here as well as on write: TTL used to be applied
/// only when a *new* result arrived, so in an idle process an hour-old answer
/// stayed collectable — and resident — indefinitely.
fn claim_bg_result(results: &mut HashMap<String, BgResult>, token: &str) -> Claim {
    let now = std::time::Instant::now();
    match results.remove(token) {
        Some(mut result) if now.duration_since(result.at) < BG_RESULT_TTL => {
            if let Some(file) = result.spill_path.take() {
                Claim::Spilled(file)
            } else {
                Claim::Completed(std::mem::take(&mut result.output))
            }
        }
        Some(_) => Claim::Expired,
        None => Claim::Missing,
    }
}

/// Forget every stored result of one conversation (session deletion).
///
/// The registry is keyed by token alone and nothing else ever removes an entry
/// nobody collected, so a deleted session's full sub-agent answers would stay
/// resident until the TTL or the capacity cap happened to reach them.
pub async fn drop_results_of(owner: &str) {
    if owner.is_empty() {
        return;
    }
    BG_RESULTS.lock().await.retain(|_, r| r.owner != owner);
}

/// Global team orchestrator (lazily initialized with the default registry).
static ORCHESTRATOR: Lazy<Arc<TeamOrchestrator>> = Lazy::new(|| {
    Arc::new(TeamOrchestrator::new(Arc::new(
        ToolRegistry::default_registry(),
    )))
});

/// What a sub-agent runs on: the delegating run's own model and settings.
///
/// This replaces a `resolve_model()` that read `Settings::default_model_config()`
/// and a `Settings::load_default().unwrap_or_default()` beside it. Both ignored
/// the parent run entirely, so delegating from a conversation using model X
/// produced a sub-agent on the *global default* instead — the "sub-agent used the
/// default model, not the one I selected" defect. See [`ToolContext::model`] for
/// the full account, including the identical bug Java already fixed and warned
/// about on `TaskTalent.resolveModelOverride`.
///
/// The inheritance rule itself lives in
/// [`crate::team::resolve_subagent_model`] — a definition may name its own
/// model, otherwise it takes the delegating run's. This helper's only job is to
/// hand that function the parent's values rather than re-derived ones; feeding
/// it a global default was the whole defect, since the rule downstream was
/// already correct.
fn inherited_model_and_settings(ctx: &ToolContext) -> (crate::config::ModelConfig, Settings) {
    ((*ctx.model).clone(), (*ctx.settings).clone())
}

/// What a delegated sub-agent inherits from the run that delegated it.
///
/// Every spawn site needs the same three values, and getting one wrong is silent:
/// passing `ctx.session_id` instead of `ctx.root_session_id` would stamp frames
/// with a `sub-*` id, and the frontend — which picks the conversation to render
/// into from `chunk.sessionId` — would build the card in a session that is never
/// displayed. One helper means one place to get it right.
fn parent_run(ctx: &ToolContext) -> crate::team::ParentRun {
    parent_run_with_cancel(ctx, ctx.cancel.clone())
}

/// `cancel` is the token the sub-agent run will be a child of. Background
/// tasks pass a **per-task** child of the run token here so that
/// `bg_gate::kill(token)` cancels exactly that sub-agent (Stop on the parent
/// still propagates, because the per-task token is itself a child of it).
fn parent_run_with_cancel(ctx: &ToolContext, cancel: CancellationToken) -> crate::team::ParentRun {
    crate::team::ParentRun {
        session_id: ctx.root_session_id.clone(),
        cancel,
        thinking: ctx.thinking.clone(),
        run_id: ctx.run_id.clone(),
        change_ledger: ctx.change_ledger.clone(),
        // Conversation connector selection follows the delegation chain: a
        // sub-agent must not reach connectors the user did not pick for this
        // conversation (the definition's own mcp_allowed still applies on top).
        mcp_servers: ctx.gate.as_ref().and_then(|g| g.mcp_servers.clone()),
        // 电脑控制跟随会话开关：父 run 的 gate 说什么就是什么，子代理不能自己打开。
        computer_use: ctx
            .gate
            .as_ref()
            .map(|g| g.computer_allowed)
            .unwrap_or(false),
        // The owning session's directory, so the sub-agent's private scratch
        // checklist lives in `<session>/subagents/<run_id>/` and is removed with
        // the session. A nested delegation already carries it in
        // `root_session_dir` (its own `session_dir` is `None`); the fallback
        // covers contexts built with only `session_dir` set.
        session_dir: ctx
            .root_session_dir
            .clone()
            .or_else(|| ctx.session_dir.clone()),
        // The window the delegating run compresses against. A nested
        // delegation already carries it (the sub-agent's own ReActConfig was
        // built from its parent's), so this one copy covers every depth.
        context_length: ctx.context_length,
    }
}

/// Run a background sub-agent and settle its bookkeeping **exactly once**, on
/// every exit path — success, failure, cancellation, and panic alike.
///
/// # Why the panic arm is not optional
///
/// `tokio::spawn` turns a panic into a `JoinError` for whoever holds the handle,
/// and a background task's handle is dropped immediately by design. So a panic
/// inside `execute_task` silently killed the spawned task **before** it could
/// reach `unregister_running`: the registry kept the entry (and its kill token)
/// forever, the session's background gate stayed permanently armed, and the
/// panel row could never settle. Every later attempt to stop it either answered
/// "not found" or cancelled a token nobody was listening to — the task looked
/// alive and unstoppable while nothing was actually running, and its result was
/// never retrievable, so `await_tasks` blocked until its timeout.
///
/// Catching the unwind here keeps the invariants the registry depends on:
/// a result is published, a notice goes to the owner, and the entry is released.
async fn run_background_subagent(
    orch: Arc<TeamOrchestrator>,
    task: SubAgentTask,
    model: crate::config::ModelConfig,
    settings: Settings,
    ws: std::path::PathBuf,
    sender: mpsc::UnboundedSender<Frame>,
    parent: crate::team::ParentRun,
    token: String,
    owner: String,
    root: String,
    agent_name: String,
    description: String,
    index: Option<usize>,
) {
    let task_id = task.id.clone();
    let outcome = AssertUnwindSafe(orch.execute_task(task, model, settings, ws, sender, parent))
        .catch_unwind()
        .await;

    let (success, output) = match outcome {
        Ok(result) => {
            let meta = result.effort_line();
            let success = result.success;
            let body = if success {
                std::borrow::Cow::Borrowed(result.output.as_str())
            } else {
                std::borrow::Cow::Owned(format!("ERROR: sub-agent failed: {}", result.output))
            };
            // The resolved model and depth travel with the result, so both the
            // completion notice and `await_tasks` show what actually ran. A run
            // that never started has neither, and carries no meta line.
            (success, crate::team::join_effort_line(&meta, &body))
        }
        Err(panic) => {
            let detail = panic
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".to_string());
            tracing::error!(
                token = %token,
                agent = %agent_name,
                panic = %detail,
                "background sub-agent panicked; releasing its registry entry"
            );
            (false, format!("ERROR: sub-agent panicked: {}", detail))
        }
    };

    // The result belongs to the conversation (`root`), not to this run: a nested
    // task's owner is a synthetic `sub-*` id whose run may already be over by the
    // time anything collects it. Cap the notice before moving the full answer
    // into its single owning registry; no full-output clone is needed here.
    let summary: String = output.chars().take(600).collect();
    store_bg_result(&token, &root, output).await;
    orch.release_result(&task_id).await;
    // P3: completion notice + gate release. The notice goes to the **owner** run
    // (its gate is what has to open); `bg_gate::publish` drops it when the
    // conversation behind that run has been deleted.
    let notice = crate::react::bg_gate::render_subagent_notice(
        &token,
        index,
        &agent_name,
        &description,
        success,
        &summary,
    );
    crate::react::bg_gate::publish(&owner, &root, notice).await;
    crate::react::bg_gate::unregister_running(&token).await;
}

fn task_effort_schema() -> serde_json::Value {
    json!({
        "type": "string",
        "enum": TaskEffort::ALL.map(TaskEffort::as_str),
        "description": "Choose for this task's actual difficulty: low for focused lookups or routine operations; \
                        medium for standard tasks; high for complex multi-step diagnosis or design; \
                        xhigh for very hard reasoning; max only for exceptionally difficult tasks. \
                        Omit it to use the sub-agent definition's own level, or the kernel default when the definition has none."
    })
}

/// Read the effort of one task object, never a batch-wide setting.
///
/// `None` = the delegating agent did not choose a difficulty for this task, so
/// the definition's own `effort` (or the default difficulty) decides. An
/// explicit choice here overrides the definition.
fn task_effort(args: &serde_json::Value) -> Option<TaskEffort> {
    TaskEffort::from_arg(args["effort"].as_str())
}

// ─── task ─────────────────────────────────────────────────────────────────────

pub struct TaskTool;

#[async_trait]
impl Tool for TaskTool {
    fn name(&self) -> &str {
        "task"
    }
    fn description(&self) -> &str {
        "Delegate a single task to a specialized sub-agent. For long tasks set background=true \
         to get a token immediately; collect results later with await_tasks."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                // 【2026-12 · 精简】示例名单必须与内置花名册一致。上一版写的是
                // `'general', 'explore', 'bash'`，而 `bash` 已被精简掉——模型照着
                // 示例填 `agent_name="bash"` 会拿到一句 unknown-agent 报错再改名
                // 重试，白烧一轮完整模型往返，正是「无用操作」的一部分。
                "agent_name": {"type": "string", "description": "Sub-agent name from the <available_agents> roster (built-ins: 'explore', 'plan', 'general'). A wrong name returns the available list — pick from it rather than guessing."},
                "prompt": {"type": "string", "description": "Detailed instructions for the sub-agent"},
                "description": {"type": "string", "description": "Short label for the task"},
                "effort": task_effort_schema(),
                "background": {"type": "boolean", "description": "Run in background (default false)"}
            },
            "required": ["agent_name", "prompt", "description"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let agent_name = args["agent_name"].as_str().unwrap_or("general");
        let prompt = args["prompt"].as_str().unwrap_or_default();
        let description = args["description"].as_str().unwrap_or_default();
        let background = args["background"].as_bool().unwrap_or(false);

        if prompt.is_empty() {
            return ToolOutput::err("prompt is required");
        }

        let (model, settings) = inherited_model_and_settings(ctx);
        let task_id = uuid::Uuid::new_v4().to_string()[..8].to_string();

        // Validate the agent name before spawning anything. Without this the
        // failure surfaces only after a full sub-agent run has been stood up, and
        // a `background: true` task would burn a spawn to report an unknown name.
        if crate::team::resolve_definition(&ctx.workspace, agent_name).is_none() {
            return ToolOutput::ok(
                crate::agents::AgentManager::load(Some(&ctx.workspace))
                    .unknown_agent_message(agent_name),
            );
        }

        // Registry key is fixed here (not inside the `if background` branch)
        // so the task can carry it on its `agent_start` frame (`args.bgKey`).
        let token = format!("task-{}", task_id);
        let task = SubAgentTask {
            id: task_id.clone(),
            agent_name: agent_name.to_string(),
            description: description.to_string(),
            prompt: prompt.to_string(),
            effort: task_effort(&args),
            background,
            depth: ctx.subagent_depth,
            bg_key: if background {
                Some(token.clone())
            } else {
                None
            },
        };

        if background {
            // Spawn in background, return token immediately
            let orch = ORCHESTRATOR.clone();
            let ws = ctx.workspace.clone();
            let frame_tx = ctx.frame_tx.clone();
            // P3: register as running before the spawn (the task can finish
            // inside the yield window; a post-hoc register would leave a
            // phantom entry keeping the owner's gate armed forever).
            // Per-task child token: the UI's "terminate" button cancels exactly
            // this sub-agent via bg_gate::kill; Stop on the parent still reaches it.
            let bg_cancel = ctx.cancel.child_token();
            // Two scopes, both required (see `bg_gate`'s module docs):
            //   owner = this run — arms *its* end-of-turn gate and gets the notice;
            //   root  = the real conversation — what Stop / deletion must reach.
            // Inside a sub-agent `ctx.session_id` is a synthetic `sub-*` id, so
            // registering by that alone made a nested background task invisible
            // to both: the outer sub-agent could end while the nested task kept
            // calling the model, with no handle left on it anywhere.
            let owner = ctx.session_id.clone();
            let root = ctx.root_session_id.clone();
            // A session deleted while this tool call was in flight must not gain a
            // new sub-agent: `register_killable` answers `false` and cancels the
            // per-task token, so nothing is spawned for a conversation that is gone.
            if !crate::react::bg_gate::register_killable(&owner, &root, &token, &bg_cancel).await {
                return ToolOutput::err(
                    "The session was deleted before this background task could start; nothing was started.",
                );
            }
            // A background sub-agent outlives this tool call, so everything it
            // inherits must be owned by the spawned task: Stop on the parent
            // session still has to reach it, and its frames still have to be
            // stamped with the real conversation id.
            let parent = parent_run_with_cancel(ctx, bg_cancel);
            let agent_name = agent_name.to_string();
            let description = description.to_string();
            // Clones for the response below: the task owns the originals.
            let token_for_task = token.clone();
            let description_for_task = description.clone();
            let root_for_task = root.clone();

            tokio::spawn(async move {
                let (tx, _rx) = mpsc::unbounded_channel::<Frame>();
                // Use the provided frame_tx if available, else a dummy
                let sender = frame_tx.unwrap_or(tx);
                run_background_subagent(
                    orch,
                    task,
                    model,
                    settings,
                    ws,
                    sender,
                    parent,
                    token_for_task,
                    owner,
                    root_for_task,
                    agent_name,
                    description_for_task,
                    None,
                )
                .await;
            });

            ToolOutput::ok(format!(
                "<task_submitted background=\"true\">\n<token>{}</token>\n<description>{}</description>\n\
                 You will receive a notification when it completes, or use await_tasks to collect.\n</task_submitted>",
                token, description
            ))
        } else {
            // Foreground: block until done.
            //
            // The delegation runs on its **own task**, not inline in this future, so
            // abandoning *this* future cannot abandon the sub-agent. That distinction
            // is what makes an immediate Stop compatible with an honest sub-agent card:
            //
            //   - `react` races cancellation against the whole tool call, so a Stop
            //     during a tool abandons this future at once rather than waiting for
            //     the tool's own timeout (8 s measured, and 7.8 s of it was this call).
            //   - The sub-agent inherits the parent token via `child_token()`, so it
            //     sees the cancellation within milliseconds, exits its loop and still
            //     emits its own `agent_end` carrying `success=false` plus a summary.
            //
            // Awaiting `execute_task` inline instead lets that abort land *inside the
            // parent's* future: the sub-agent's run is cut off before it can report
            // itself, so `agent_end` never fires. Two consequences, both real:
            //   1. the work it was doing is discarded without ever being recorded;
            //   2. the card's cleanup sweep (`app-streaming.js:1112`, which turns a
            //      leftover `.agent-status-icon.loading` into **`done`**) then marks the
            //      interrupted sub-agent with a green success tick — the UI *lies* about
            //      a stopped task, with no result summary to contradict it. Same class of
            //      defect as reporting a max-turns apology as `success=true`.
            //
            // Dropping a `JoinHandle` does **not** cancel the task (tokio detaches it),
            // which is precisely the behaviour wanted here — and is why `multitask`,
            // which already spawns, needed no change.
            //
            // The frame sender is moved in, so sub-agent frames keep flowing to the UI
            // after this tool call returns.
            let (tx, _rx) = mpsc::unbounded_channel::<Frame>();
            let sender = ctx.frame_tx.clone().unwrap_or(tx);
            let orch = ORCHESTRATOR.clone();
            let ws = ctx.workspace.clone();
            let parent = parent_run(ctx);
            let handle = tokio::spawn(async move {
                let result = orch
                    .execute_task(task, model, settings, ws, sender, parent)
                    .await;
                let status = if result.success { "success" } else { "failure" };
                let output = ToolOutput::ok(format!(
                    "<task_result>\n<result_status>{}</result_status>\n{}\n</task_result>",
                    status,
                    result.with_effort_line(&result.output)
                ));
                orch.release_result(&result.task_id).await;
                output
            });
            tokio::select! {
                biased;
                r = handle => match r {
                    Ok(output) => return output,
                    // A panicked sub-agent reports failure the same way the batch form
                    // does, rather than taking the run down with it.
                    Err(e) => return ToolOutput::ok(format!(
                        "<task_result>\n<result_status>failure</result_status>\n\
                         ERROR: sub-agent task panicked: {e}\n</task_result>"
                    )),
                },
                _ = ctx.cancel.cancelled() => {
                    // Return now; the spawned sub-agent is left running and will
                    // settle itself (see above). No result to report — the run is over.
                    return ToolOutput::err("Cancelled by user");
                }
            };
        }
    }
}

// ─── multitask ────────────────────────────────────────────────────────────────

pub struct MultitaskTool;

#[async_trait]
impl Tool for MultitaskTool {
    fn name(&self) -> &str {
        "multitask"
    }
    fn description(&self) -> &str {
        "Execute multiple independent sub-agent tasks in parallel. Tasks must not depend on each other."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "tasks": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "index": {"type": "integer"},
                            // 【2026-12 · 精简】与 `task` 同口径：不点名已删除的内置
                            // 代理，改为指向花名册，否则模型会照着不存在名字重试。
                            "agent_name": {"type": "string", "description": "Sub-agent name from the <available_agents> roster (built-ins: 'explore', 'plan', 'general')"},
                            "prompt": {"type": "string"},
                            "description": {"type": "string"},
                            "effort": task_effort_schema(),
                            "background": {"type": "boolean"}
                        },
                        "required": ["index", "agent_name", "prompt", "description"]
                    }
                }
            },
            "required": ["tasks"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let tasks = args["tasks"].as_array().cloned().unwrap_or_default();
        if tasks.is_empty() {
            return ToolOutput::err("tasks array is empty");
        }

        let (model, settings) = inherited_model_and_settings(ctx);

        let mut bg_tokens: Vec<(usize, String, String)> = Vec::new(); // (index, token, description)
                                                                      // Foreground tasks run **concurrently**: the tool's own description says
                                                                      // "in parallel", and the whole point of multitask over calling `task`
                                                                      // repeatedly is to overlap independent sub-agents. The previous code
                                                                      // awaited each one inside the loop, so N tasks took the sum of their
                                                                      // durations instead of the max — serial execution wearing a parallel
                                                                      // tool's name.
                                                                      //
                                                                      // Each spawned task carries its `index` so results can be re-sorted into
                                                                      // submission order afterwards: concurrent completion must not reorder the
                                                                      // response, which the model reads positionally.
        let mut fg_handles: Vec<tokio::task::JoinHandle<(usize, String, String)>> = Vec::new();
        // Background entries whose session was deleted before they could start.
        // Reported explicitly rather than silently dropped, so the model is not
        // left waiting on tokens that were never issued.
        let mut bg_rejected: Vec<(usize, String)> = Vec::new();

        for t in &tasks {
            let index = t["index"].as_u64().unwrap_or(0) as usize;
            let agent_name = t["agent_name"].as_str().unwrap_or("general");
            let prompt = t["prompt"].as_str().unwrap_or_default();
            let description = t["description"].as_str().unwrap_or_default();
            let background = t["background"].as_bool().unwrap_or(false);

            let task_id = uuid::Uuid::new_v4().to_string()[..8].to_string();
            let token = format!("task-{}", task_id);
            let task = SubAgentTask {
                id: task_id.clone(),
                agent_name: agent_name.to_string(),
                description: description.to_string(),
                prompt: prompt.to_string(),
                effort: task_effort(t),
                background,
                depth: ctx.subagent_depth,
                bg_key: if background {
                    Some(token.clone())
                } else {
                    None
                },
            };

            if background {
                let orch = ORCHESTRATOR.clone();
                let ws = ctx.workspace.clone();
                let frame_tx = ctx.frame_tx.clone();
                let m = model.clone();
                let s = settings.clone();
                // P3: register before spawn (same ordering rule as `task`).
                // Per-task child token so the UI can terminate this one alone.
                let bg_cancel = ctx.cancel.child_token();
                // Same two-scope rule as `task`: this run for gate + notice, the
                // real conversation for Stop + deletion.
                let owner = ctx.session_id.clone();
                let root = ctx.root_session_id.clone();
                if !crate::react::bg_gate::register_killable(&owner, &root, &token, &bg_cancel)
                    .await
                {
                    // The session was deleted while this batch was being built:
                    // start nothing for a conversation that no longer exists.
                    bg_rejected.push((index, description.to_string()));
                    continue;
                }
                let parent = parent_run_with_cancel(ctx, bg_cancel);
                let agent_name = agent_name.to_string();
                let description = description.to_string();
                // Clones for the submitted-rows list below: the task owns the originals.
                let token_for_task = token.clone();
                let description_for_task = description.clone();
                let root_for_task = root.clone();

                tokio::spawn(async move {
                    let (tx, _rx) = mpsc::unbounded_channel::<Frame>();
                    let sender = frame_tx.unwrap_or(tx);
                    run_background_subagent(
                        orch,
                        task,
                        m,
                        s,
                        ws,
                        sender,
                        parent,
                        token_for_task,
                        owner,
                        root_for_task,
                        agent_name,
                        description_for_task,
                        Some(index),
                    )
                    .await;
                });
                bg_tokens.push((index, token, description));
            } else {
                let orch = ORCHESTRATOR.clone();
                let ws = ctx.workspace.clone();
                let frame_tx = ctx.frame_tx.clone();
                let m = model.clone();
                let s = settings.clone();
                let parent = parent_run(ctx);
                let desc = description.to_string();

                fg_handles.push(tokio::spawn(async move {
                    let (tx, _rx) = mpsc::unbounded_channel::<Frame>();
                    let sender = frame_tx.unwrap_or(tx);
                    let result = orch.execute_task(task, m, s, ws, sender, parent).await;
                    let output = result.with_effort_line(&result.output);
                    orch.release_result(&result.task_id).await;
                    (index, desc, output)
                }));
            }
        }

        // Await all foreground tasks, then restore submission order. A panicked
        // sub-agent becomes an error result rather than failing the whole batch.
        let mut results: Vec<(usize, String, String)> = Vec::with_capacity(fg_handles.len());
        for handle in fg_handles {
            match handle.await {
                Ok(triple) => results.push(triple),
                Err(e) => results.push((
                    usize::MAX,
                    String::new(),
                    format!("ERROR: sub-agent task panicked: {}", e),
                )),
            }
        }
        results.sort_by_key(|(index, _, _)| *index);

        // Build response
        let mut out = String::new();
        if !results.is_empty() {
            out.push_str("<multitask_results>\n");
            for (index, desc, output) in &results {
                out.push_str(&format!(
                    "<result index=\"{}\" description=\"{}\">\n{}\n</result>\n",
                    index, desc, output
                ));
            }
            out.push_str("</multitask_results>");
        }
        if !bg_tokens.is_empty() {
            out.push_str("\n<multitask_background>\n");
            for (index, token, desc) in &bg_tokens {
                out.push_str(&format!(
                    "<submitted index=\"{}\"><token>{}</token><description>{}</description></submitted>\n",
                    index, token, desc
                ));
            }
            out.push_str("</multitask_background>");
        }
        if !bg_rejected.is_empty() {
            out.push_str("\n<multitask_not_started>\n");
            for (index, desc) in &bg_rejected {
                out.push_str(&format!(
                    "<rejected index=\"{}\"><description>{}</description>reason: the session was deleted before this background task could start</rejected>\n",
                    index, desc
                ));
            }
            out.push_str("</multitask_not_started>");
        }
        ToolOutput::ok(out)
    }
}

// ─── await_tasks ──────────────────────────────────────────────────────────────

pub struct AwaitTasksTool;

#[async_trait]
impl Tool for AwaitTasksTool {
    fn name(&self) -> &str {
        "await_tasks"
    }
    fn description(&self) -> &str {
        "Wait for background sub-agent tasks to complete and return their results. \
         Pass the tokens returned by task/multitask with background=true."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "tokens": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "List of background task tokens to wait for"
                },
                "timeout_seconds": {"type": "integer", "description": "Max wait (default 300)"}
            },
            "required": ["tokens"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let tokens: Vec<String> = args["tokens"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let timeout_secs = args["timeout_seconds"].as_u64().unwrap_or(300);

        if tokens.is_empty() {
            return ToolOutput::err("tokens array is empty");
        }

        // Friendly hint: tell the UI the wait started so it can swap the
        // rotating tip for "reading task output…" instead of showing a bare
        // tool card. Paired with the `waiting:false` frame below on every
        // exit path (early-returned results included).
        let frame_tx = ctx.frame_tx.clone();
        if let Some(tx) = &frame_tx {
            let _ = tx.send(Frame::bg_polling(
                &ctx.session_id,
                &ctx.tool_call_id,
                tokens.len(),
                true,
            ));
        }
        let out = await_tokens_inner(&tokens, timeout_secs).await;
        if let Some(tx) = &frame_tx {
            let _ = tx.send(Frame::bg_polling(
                &ctx.session_id,
                &ctx.tool_call_id,
                tokens.len(),
                false,
            ));
        }
        ToolOutput::ok(out)
    }
}

/// The polling loop itself, factored out so `execute` can bracket it with the
/// `bg_polling` start/end frames without duplicating the result formatting.
async fn await_tokens_inner(tokens: &[String], timeout_secs: u64) -> String {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(timeout_secs);
    let mut out = String::from("<await_results>\n");

    for token in tokens {
        let claim = loop {
            let claim = {
                let mut results = BG_RESULTS.lock().await;
                claim_bg_result(&mut results, token)
            };
            if !matches!(claim, Claim::Missing) {
                break claim;
            }
            // Nothing to collect *yet*, or nothing to collect at all. A token is
            // registered as running before its task is spawned and stays
            // registered until after its result is stored, so "not registered and
            // no result" is final: the task was never started (the session was
            // deleted first), or its result was already collected / evicted.
            // Waiting out the full timeout on such a token only stalls the turn
            // (up to `timeout_seconds` per token) on an answer that cannot come.
            //
            // Both exits re-claim once: the task settles between the claim above
            // and this check, and reporting "unknown"/"timeout" for a result that
            // is sitting in the registry would be a lie the model acts on.
            let done = !crate::react::bg_gate::is_running(token).await;
            if done || tokio::time::Instant::now() > deadline {
                let mut results = BG_RESULTS.lock().await;
                break claim_bg_result(&mut results, token);
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        };
        match claim {
            Claim::Completed(r) => {
                out.push_str(&format!(
                    "<result token=\"{}\" status=\"completed\">\n{}\n</result>\n",
                    token, r
                ));
            }
            Claim::Spilled(file) => {
                let result = tokio::fs::read_to_string(&file.0).await;
                // Also runs implicitly on cancellation during the read. Do not
                // leave the file behind while formatting the returned answer.
                drop(file);
                let body = match result {
                    Ok(output) => output,
                    Err(error) => {
                        format!("ERROR: the spilled background result could not be read: {error}")
                    }
                };
                out.push_str(&format!(
                    "<result token=\"{}\" status=\"completed\">\n{}\n</result>\n",
                    token, body
                ));
            }
            Claim::Expired => {
                out.push_str(&format!(
                    "<result token=\"{}\" status=\"expired\">The result was discarded after {}s without being collected</result>\n",
                    token, BG_RESULT_TTL.as_secs()
                ));
            }
            Claim::Missing => {
                let still_running = crate::react::bg_gate::is_running(token).await;
                if still_running {
                    out.push_str(&format!(
                        "<result token=\"{}\" status=\"timeout\">Task did not complete within {}s</result>\n",
                        token, timeout_secs
                    ));
                } else {
                    out.push_str(&format!(
                        "<result token=\"{}\" status=\"unknown\">No such background task: it never started, or its result was already collected</result>\n",
                        token
                    ));
                }
            }
        }
    }
    out.push_str("</await_results>");
    out
}

// ─── generate ───────────────────────────────────────────────────────────

pub struct GenerateTool;

/// Win32 reserved device names. Writing `NUL.md` is silently discarded yet still
/// reports success, and `COM1.md` can block — and this product ships a Windows
/// desktop client. Mirrors Java `GenerateTalent.WIN_RESERVED_NAME`.
fn is_win_reserved_name(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    matches!(
        n.as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
}

/// Quote a scalar for the YAML front matter so `agents::split_front_matter` +
/// `unquote` read it back verbatim. Escapes `\` and `"`; newlines are folded to
/// spaces because a front-matter value must stay on one line.
fn front_matter_quote(raw: &str) -> String {
    let flat: String = raw
        .chars()
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .collect();
    let escaped = flat.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{}\"", escaped)
}

/// Render an agent definition as a markdown file with YAML front matter, in the
/// exact shape `agents::from_markdown` parses (see `definitions/explore.md`).
///
/// `tools` is written as a JSON array — `parse_tool_list` has a dedicated
/// `serde_json::from_str` branch for that, so the value round-trips without
/// depending on quoting rules. `skills` is written for cross-kernel file
/// compatibility (the Java `AgentDefinition` carries it); this kernel's loader
/// does not currently consume it, so it is data-at-rest rather than behaviour.
fn render_agent_markdown(
    name: &str,
    description: &str,
    system_prompt: &str,
    tools: &[String],
    skills: &[String],
) -> String {
    let tools_json = serde_json::to_string(tools).unwrap_or_else(|_| "[]".to_string());
    let mut fm = String::from("---\n");
    fm.push_str(&format!("name: {}\n", front_matter_quote(name)));
    fm.push_str(&format!(
        "description: {}\n",
        front_matter_quote(description)
    ));
    fm.push_str(&format!("tools: {}\n", tools_json));
    if !skills.is_empty() {
        let skills_json = serde_json::to_string(skills).unwrap_or_else(|_| "[]".to_string());
        fm.push_str(&format!("skills: {}\n", skills_json));
    }
    fm.push_str("---\n\n");
    let body = system_prompt.trim();
    if body.is_empty() {
        fm.push_str(&format!("You are the `{}` sub-agent.\n", name));
    } else {
        fm.push_str(body);
        fm.push('\n');
    }
    fm
}

#[async_trait]
impl Tool for GenerateTool {
    fn name(&self) -> &str {
        "generate"
    }
    fn description(&self) -> &str {
        "Dynamically build a sub-agent with specific expert knowledge and tool permissions. Use it to split a large complex task across domain-specific 'virtual experts'.\n- Call this tool only when no entry in the 'currently available agents' list fits.\n- Consult the relevant knowledge base and skills before creating one, so that systemPrompt is genuinely expert."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Unique English identifier of the sub-agent (e.g. code_reviewer)"},
                "description": {"type": "string", "description": "A concise description of this agent's role, so the main agent can recognize and call it later"},
                "systemPrompt": {"type": "string", "description": "The core instruction set. It must cover the role identity, skill scope, output format rules and negative constraints (no filler)"},
                // 【2026-12 · 精简】名单必须只列**本内核真实存在**的工具。上一版列了
                // `code`，而该工具早已随其它低流量工具一并移除（`expand_one` 静默丢弃
                // 它）——模型照着填 `tools: ["code"]` 会写出一个零能力代理文件。
                "tools": {"type": "array", "items": {"type": "string"}, "description": "Tool permissions granted to the sub-agent (never select everything — only what the task needs). Choose from: read/write/edit/glob/grep/list/bash/skill/todo/webfetch/websearch/codesearch/pi/*. Delegation tools (task/multitask/await_tasks) are not available to sub-agents and are dropped if listed. Names this kernel does not have are dropped too."},
                "skills": {"type": "array", "items": {"type": "string"}, "description": "Identifiers of the specific expert skills this sub-agent has"},
                "saveToFile": {"type": "boolean", "description": "Whether to persist it as a global agent reusable across projects. true=global (~/.gwork/agents, visible to every project); false=project-local (<workspace>/.gwork/agents). Defaults to false."}
            },
            "required": ["name", "description", "systemPrompt"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        // Normalize: the on-disk key and the in-memory name must correspond 1:1.
        // Windows/NTFS is case-insensitive, so letting `General` and `general`
        // coexist would make a later save silently overwrite the other's file.
        let name = args["name"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if name.is_empty() {
            return ToolOutput::err("ERROR: name must not be empty.");
        }
        if !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            || name.len() > 64
        {
            return ToolOutput::err(
                "ERROR: the name identifier is invalid; only English letters, digits, underscores and hyphens are allowed, and the length must not exceed 64.",
            );
        }
        if is_win_reserved_name(&name) {
            return ToolOutput::err(
                "ERROR: name uses a system-reserved name; pick a different identifier.",
            );
        }

        let description = args["description"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_string();
        let system_prompt = args["systemPrompt"]
            .as_str()
            .unwrap_or_default()
            .to_string();

        let tools: Vec<String> = args["tools"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        // 【2026-12 · 禁止嵌套】Strip delegation verbs before writing the file, so a
        // generated definition never advertises a capability the loader will refuse
        // to grant. `agents::expand_one` is the real choke point — it covers
        // built-ins and hand-written user files too — but a definition that lists
        // `task` and silently runs without it is a lie the next reader has to
        // discover. Filtering here also makes the "only task was requested" case a
        // clear error instead of a zero-capability agent.
        //
        // The same reasoning applies to *any* name the loader would silently drop
        // (`code`, `lsp`, …): writing them to disk produces an agent that looks
        // capable and runs with nothing. So the file gets the **loaded** whitelist,
        // not the requested one — and a definition that would load with no tools at
        // all is rejected outright rather than written.
        let requested_delegation = tools
            .iter()
            .filter(|t| crate::agents::DELEGATION_TOOLS.contains(&t.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        let requested_tools = tools.clone();
        let tools: Vec<String> = crate::agents::AgentDefinition::from_markdown(
            &render_agent_markdown(&name, &description, &system_prompt, &requested_tools, &[]),
            &name,
            crate::agents::AgentScope::Workspace,
        )
        .tools;
        // An agent with no tools can do nothing; Java rejects this too
        // (`AgentFactory` gates the whole tool-assembly block on a non-empty list).
        if tools.is_empty() {
            if !requested_delegation.is_empty() {
                return ToolOutput::err(format!(
                    "ERROR: {} cannot be granted — a sub-agent may not delegate to other sub-agents. \
                     Give it real execution tools (read/write/edit/glob/grep/list/bash/...) instead.",
                    requested_delegation.join(", ")
                ));
            }
            if !requested_tools.is_empty() {
                return ToolOutput::err(format!(
                    "ERROR: none of the requested tools ({}) exist in this kernel, so the sub-agent \
                     would have no execution capability. Choose from: read/write/edit/glob/grep/list/bash/skill/todo/webfetch/websearch/codesearch/pi/*.",
                    requested_tools.join(", ")
                ));
            }
            return ToolOutput::err(
                "ERROR: at least one tool must be specified (tools), otherwise the sub-agent has no execution capability.",
            );
        }
        let skills: Vec<String> = args["skills"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        // Never overwrite an existing agent (built-in, or one scanned from either
        // agents dir). A new definition would otherwise replace the target's tool
        // whitelist with a model-authored one — privilege erasure and identity
        // hijack in one step.
        if crate::team::resolve_definition(&ctx.workspace, &name).is_some() {
            return ToolOutput::err(format!(
                "ERROR: sub-agent '{}' already exists and cannot be overwritten; pick a different identifier.",
                name
            ));
        }

        // This kernel has no in-memory agent registry: `AgentManager::load`
        // rescans the agents directories on every delegation. So "registering" an
        // agent *is* writing its file — there is no memory-only mode. `saveToFile`
        // therefore selects the scope, not whether it persists:
        //   true  → global  (~/.gwork/agents)         reusable across projects
        //   false → workspace (<ws>/.gwork/agents)    this project only
        let save_global = args["saveToFile"].as_bool().unwrap_or(false);
        let dir = if save_global {
            crate::config::Settings::gwork_home().join("agents")
        } else {
            ctx.workspace.join(".gwork").join("agents")
        };
        let path = dir.join(format!("{}.md", name));

        let markdown = render_agent_markdown(&name, &description, &system_prompt, &tools, &skills);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            return ToolOutput::err(format!(
                "ERROR: failed to create the sub-agent (could not create the directory); see the server log for details. {}",
                e
            ));
        }
        if let Err(e) = std::fs::write(&path, &markdown) {
            return ToolOutput::err(format!(
                "ERROR: failed to create the sub-agent (could not write the definition file); see the server log for details. {}",
                e
            ));
        }

        let scope_label = if save_global {
            "global"
        } else {
            "project-local"
        };
        ToolOutput::ok(format!(
            "[OK] Sub-agent created successfully ({} scope)!\n\n**name**: {}\n**description**: {}\n\nYou can now call it with `task(agent_name=\"{}\", description=\"...\", prompt=\"...\")`.",
            scope_label, name, description, name
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ModelConfig;

    #[test]
    fn task_effort_schema_is_optional_and_shared_per_item() {
        let single = TaskTool.parameters_schema();
        let batch = MultitaskTool.parameters_schema();
        let item = &batch["properties"]["tasks"]["items"];
        for schema in [&single, item] {
            assert!(!schema["required"]
                .as_array()
                .unwrap()
                .contains(&json!("effort")));
            let effort = &schema["properties"]["effort"];
            assert_eq!(effort["type"], "string");
            assert_eq!(
                effort["enum"],
                json!(["low", "medium", "high", "xhigh", "max"])
            );
            assert!(
                effort.get("default").is_none(),
                "omitting effort must mean \"use the agent's own level\", not a declared default"
            );
        }
        assert_eq!(single["properties"]["effort"], item["properties"]["effort"]);
        assert!(batch["properties"].get("effort").is_none());
    }

    #[test]
    fn task_effort_parses_each_item_and_treats_missing_or_invalid_as_no_choice() {
        let legacy = json!({"agent_name": "general", "prompt": "same", "description": "label"});
        assert_eq!(task_effort(&legacy), None);
        let batch = json!({"tasks": [
            {"prompt": "same", "effort": "low"},
            {"prompt": "same", "effort": "high", "background": true},
            {"prompt": "same", "effort": "max"},
            {"prompt": "same", "effort": "medium"},
            {"prompt": "same"},
            {"prompt": "same", "effort": "xhigh"},
            {"prompt": "same", "effort": 42},
            {"prompt": "same", "effort": null}
        ]});
        let actual: Vec<_> = batch["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(task_effort)
            .collect();
        use TaskEffort::*;
        assert_eq!(
            actual,
            [
                Some(Low),
                Some(High),
                Some(Max),
                Some(Medium),
                None,
                Some(XHigh),
                None,
                None
            ]
        );
    }

    /// A context whose model is **not** the one `settings.defaultModel` names.
    ///
    /// The fixture has to discriminate between the two sources, otherwise these
    /// tests pass no matter which one the code reads. `assert_fixture_discriminates`
    /// below proves it does.
    fn ctx_with(model_name: &str, default_model_name: &str) -> ToolContext {
        let mut settings = Settings::default();
        settings.default_model = default_model_name.to_string();
        for n in [model_name, default_model_name] {
            settings.models.insert(
                n.to_string(),
                ModelConfig {
                    name: n.to_string(),
                    ..Default::default()
                },
            );
        }
        ToolContext {
            access_override: None,
            workspace: std::path::PathBuf::from("/kernel/workspace"),
            session_dir: None,
            root_session_dir: None,
            session_id: "work-parent".into(),
            tool_call_id: "call-1".into(),
            run_id: "run-1".into(),
            frame_tx: None,
            access_mode: "default".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: false,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-parent".into(),
            thinking: None,
            context_length: 0,
            model: Arc::new(ModelConfig {
                name: model_name.to_string(),
                ..Default::default()
            }),
            settings: Arc::new(settings),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        }
    }

    /// Guards the fixture itself: the global-default path must resolve to a
    /// *different* model than the parent run's, or the assertions below would
    /// hold for the buggy code too.
    #[test]
    fn assert_fixture_discriminates() {
        let ctx = ctx_with("picked-by-user", "cheap-fallback");
        let global_default = ctx.settings.default_model_config().cloned();
        assert_eq!(
            global_default.map(|m| m.name).as_deref(),
            Some("cheap-fallback"),
            "fixture must expose a global default distinct from the run's model"
        );
    }

    /// The reported defect, stated as an assertion.
    ///
    /// A conversation running on `picked-by-user` delegated to a sub-agent and the
    /// sub-agent answered on `cheap-fallback`, because the old `resolve_model()`
    /// read `settings.default_model_config()` and never looked at the parent run.
    #[test]
    fn inherited_model_is_the_parent_runs_selection_not_the_global_default() {
        let ctx = ctx_with("picked-by-user", "cheap-fallback");
        let (model, _) = inherited_model_and_settings(&ctx);
        assert_eq!(
            model.name, "picked-by-user",
            "a sub-agent must run on the model the conversation selected"
        );
        assert_ne!(
            model.name, ctx.settings.default_model,
            "falling back to settings.defaultModel is the bug being fixed"
        );
    }

    /// The compression window must travel with the delegation too.
    ///
    /// A 1M conversation used to spawn sub-agents with `context_length: 0`, and
    /// `CompressionConfig::for_window(0)` keeps the global default (256K). The
    /// sub-agent then compressed — and re-read every file the sweep had just
    /// replaced with a placeholder — at the 186K trigger, which is the
    /// "delegated work stalls for minutes" half of the session-window fix.
    /// Nested delegation must carry the same number: the child's own
    /// `ToolContext` was built from its parent's `ReActConfig`, so one copy
    /// here covers every depth.
    #[test]
    fn parent_run_carries_the_conversations_context_window() {
        let mut ctx = ctx_with("picked-by-user", "cheap-fallback");
        ctx.context_length = 1_000_000;
        let parent = parent_run(&ctx);
        assert_eq!(
            parent.context_length, 1_000_000,
            "a sub-agent must compress against the window the conversation picked"
        );
        assert_ne!(
            parent.context_length,
            ctx.settings.general.context_length,
            "falling back to the global 256K default is the bug being fixed"
        );

        // 0 stays 0: a caller with no session choice (CLI, ACP) must not have a
        // window invented for it here — the compressor's own fallback owns that.
        ctx.context_length = 0;
        assert_eq!(parent_run(&ctx).context_length, 0);
    }

    /// Settings must be the run's own snapshot, not a fresh disk read.
    ///
    /// The old code called `Settings::load_default().unwrap_or_default()`. A disk
    /// re-read is a different point in time than the snapshot the parent is
    /// executing against, and when the file cannot be read at all it degrades to
    /// an empty model registry — so every delegation reported "no model
    /// configured" while the parent kept running. See
    /// [`ToolContext::settings`] for the full account.
    ///
    /// The distinctive value is derived from the real default rather than
    /// hardcoded, so the test cannot silently become vacuous if that default
    /// changes to match it.
    #[test]
    fn inherited_settings_are_the_parents_live_copy_not_a_disk_reload() {
        let baseline = Settings::default().general.max_turns;
        let distinctive = baseline.wrapping_add(13);
        let mut ctx = ctx_with("picked-by-user", "cheap-fallback");
        let mut live = (*ctx.settings).clone();
        live.general.max_turns = distinctive;
        ctx.settings = Arc::new(live);

        let (_, settings) = inherited_model_and_settings(&ctx);
        assert_eq!(
            settings.general.max_turns, distinctive,
            "sub-agents must see the parent run's settings, not a re-read of disk"
        );
        assert_ne!(
            distinctive, baseline,
            "fixture must differ from the default"
        );
    }

    /// This file's production source: everything before the test module, with
    /// comment lines dropped.
    ///
    /// Both filters are load-bearing. Without the `#[cfg(test)]` cut the
    /// assertions below would match their own needles; without the comment filter
    /// they would match the doc comment that records the old behaviour by name.
    ///
    /// `include_str!` rather than a runtime path: it resolves at compile time
    /// relative to this file, so the guard cannot degrade into a silent pass
    /// because a path was computed wrong under a different working directory.
    fn production_src() -> String {
        const SRC: &str = include_str!("agent.rs");
        let cut = SRC.find("#[cfg(test)]").unwrap_or(SRC.len());
        SRC[..cut]
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Delegation must have exactly one source of model and settings: the parent
    /// run. Reaching for a global default anywhere in this file reintroduces the
    /// defect, and it is invisible at runtime — the delegation still succeeds, it
    /// is merely answered by the wrong model.
    #[test]
    fn delegation_never_reaches_for_a_global_default() {
        let src = production_src();
        for needle in ["default_model_config", "load_default"] {
            assert!(
                !src.contains(needle),
                "`{needle}` is back in tools/agent.rs: sub-agents would silently \
                 run on the global default instead of the conversation's model"
            );
        }
    }

    /// Both spawn sites must go through the one helper. When `task` and
    /// `multitask` resolved their model separately, fixing one left the other
    /// broken — which is why there is a single function rather than two inline
    /// lookups.
    #[test]
    fn both_spawn_sites_inherit_through_the_same_helper() {
        let src = production_src();
        // Per tool, not a total count. A count of two also holds when one tool
        // gained a second inheriting path while the other lost its only one —
        // precisely the "fixed one, left the other broken" shape this guards.
        for tool in ["TaskTool", "MultitaskTool"] {
            let body = src
                .split_once(&format!("impl Tool for {tool}"))
                .unwrap_or_else(|| panic!("{tool} impl present"))
                .1;
            // Stop at the next impl block so one tool cannot satisfy the other.
            let body = body.split("impl Tool for").next().unwrap_or(body);
            assert!(
                body.contains("inherited_model_and_settings(ctx)"),
                "{tool} does not inherit the run's model: its sub-agents would \
                 answer on the global default"
            );
        }
    }

    // ─── background settlement ───────────────────────────────────────────────

    /// Every background spawn must settle through [`run_background_subagent`].
    ///
    /// The inline version it replaced could only finish by reaching
    /// `unregister_running`, and a panicking `execute_task` never does — the
    /// entry (with its kill token) then stayed in the registry forever, the
    /// session's background gate stayed armed, and the row could not be stopped
    /// or collected: the "keeps running in the background and cannot be killed"
    /// report. Asserted per spawn site, since fixing one and leaving the other is
    /// exactly how this file's earlier bugs shipped.
    #[test]
    fn every_background_spawn_settles_through_the_guarded_helper() {
        let src = production_src();
        for tool in ["TaskTool", "MultitaskTool"] {
            let body = src
                .split_once(&format!("impl Tool for {tool}"))
                .unwrap_or_else(|| panic!("{tool} impl present"))
                .1;
            let body = body.split("impl Tool for").next().unwrap_or(body);
            let spawns = body.matches("run_background_subagent(").count();
            assert_eq!(
                spawns, 1,
                "{tool} must delegate its background spawn to run_background_subagent"
            );
            assert!(
                !body.contains("BG_RESULTS.lock().await.insert"),
                "{tool} must not write results inline: a panic would skip the release"
            );
        }
    }

    /// The helper must catch the unwind *and* still release the registry entry.
    /// Order matters: releasing before storing would let `await_tasks` report a
    /// timeout for a task that had in fact finished.
    #[test]
    fn the_settlement_helper_survives_a_panic_and_releases_the_entry() {
        let src = production_src();
        let body = src
            .split_once("async fn run_background_subagent(")
            .expect("helper present")
            .1
            .split_once("pub struct TaskTool;")
            .expect("helper ends before the task tool")
            .0;
        assert!(
            body.contains("catch_unwind()"),
            "a panicking sub-agent must not skip the registry release"
        );
        for needle in [
            "store_bg_result(&token",
            "publish(&owner",
            "unregister_running(&token)",
        ] {
            assert!(body.contains(needle), "settlement lost `{needle}`");
        }
        let store_at = body.find("store_bg_result(").unwrap();
        let release_at = body.find("unregister_running(").unwrap();
        assert!(
            store_at < release_at,
            "the result must be retrievable before the entry is released"
        );
    }

    /// Uncollected results must not accumulate for the life of the process.
    /// `await_tasks` only removes what it hands to the model, so a killed or
    /// abandoned task's full answer stayed in memory forever.
    #[tokio::test]
    async fn uncollected_results_are_evicted_rather_than_accumulating() {
        {
            let mut results = BG_RESULTS.lock().await;
            results.clear();
        }
        for i in 0..(BG_RESULT_MAX + 10) {
            store_bg_result(&format!("evict-{}", i), "owner-evict", "x".repeat(1024)).await;
        }
        let retained = BG_RESULTS.lock().await.len();
        assert!(
            retained <= BG_RESULT_MAX,
            "the registry must stay bounded, retained {}",
            retained
        );
        // The newest survive; the oldest are the ones dropped.
        let results = BG_RESULTS.lock().await;
        let newest = format!("evict-{}", BG_RESULT_MAX + 9);
        assert!(
            results.contains_key(&newest),
            "the newest result must survive"
        );
        assert!(
            !results.contains_key("evict-0"),
            "the oldest result must be the one evicted"
        );
        drop(results);
        BG_RESULTS.lock().await.clear();
    }

    #[tokio::test]
    async fn oversized_background_result_is_awaited_in_full_and_spill_is_deleted() {
        BG_RESULTS.lock().await.clear();
        let marker = format!("FULL-ANSWER-{}", uuid::Uuid::new_v4());
        let expected = format!(
            "begin-{marker}-{}\n{}\n-end",
            "前".repeat(BG_RESULT_ENTRY_BYTES / 2),
            "后".repeat(BG_RESULT_ENTRY_BYTES / 2)
        );
        assert!(expected.len() > BG_RESULT_ENTRY_BYTES);
        store_bg_result("spilled-token", "owner-spilled", expected.clone()).await;
        let spill_path = {
            let results = BG_RESULTS.lock().await;
            let result = results.get("spilled-token").expect("stored spill");
            assert!(result.output.is_empty());
            assert_eq!(bg_results_resident_bytes(&results), 0);
            result
                .spill_path
                .as_ref()
                .expect("large answer must spill")
                .0
                .clone()
        };
        assert_eq!(
            tokio::fs::read_to_string(&spill_path).await.unwrap(),
            expected
        );

        let actual = await_tokens_inner(&["spilled-token".to_string()], 1).await;
        let expected = format!(
            "<await_results>\n<result token=\"spilled-token\" status=\"completed\">\n{expected}\n</result>\n</await_results>"
        );
        assert_eq!(
            actual, expected,
            "await_tasks must return the whole spilled answer"
        );
        assert!(
            !spill_path.exists(),
            "collection must delete the temporary answer"
        );
        BG_RESULTS.lock().await.clear();
    }

    #[test]
    fn resident_byte_budget_evicts_oldest_results() {
        let now = std::time::Instant::now();
        let mut results = HashMap::new();
        for (index, bytes) in [(0, 6 * 1024 * 1024), (1, 6 * 1024 * 1024), (2, 1024)] {
            results.insert(
                format!("budget-{index}"),
                BgResult {
                    output: "x".repeat(bytes),
                    spill_path: None,
                    at: now + std::time::Duration::from_secs(index),
                    owner: "owner-budget".to_string(),
                },
            );
        }
        enforce_bg_result_limits(&mut results, 4 * 1024 * 1024);
        assert!(
            !results.contains_key("budget-0"),
            "oldest answer must be evicted"
        );
        assert!(results.contains_key("budget-1"));
        assert!(results.contains_key("budget-2"));
        assert!(
            bg_results_resident_bytes(&results) + 4 * 1024 * 1024 <= BG_RESULT_TOTAL_BYTES,
            "16 MiB resident byte budget must be enforced"
        );
    }

    #[test]
    fn spill_file_guard_cleans_up_cancelled_claims_and_evictions() {
        let path = std::env::temp_dir().join(format!(
            "gwork-bg-result-guard-{}.txt",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, "complete answer").unwrap();
        let result = BgResult {
            output: String::new(),
            spill_path: Some(SpillFile::new(path.clone())),
            at: std::time::Instant::now(),
            owner: "owner-guard".to_string(),
        };
        let claim = match claim_bg_result(
            &mut HashMap::from([("guarded".to_string(), result)]),
            "guarded",
        ) {
            Claim::Spilled(file) => file,
            _ => panic!("expected a spilled claim"),
        };
        drop(claim); // also the cancellation path while awaiting the file read
        assert!(!path.exists());

        std::fs::write(&path, "complete answer").unwrap();
        let result = BgResult {
            output: String::new(),
            spill_path: Some(SpillFile::new(path.clone())),
            at: std::time::Instant::now(),
            owner: "owner-guard".to_string(),
        };
        drop(result); // TTL / count / byte-budget eviction and session deletion
        assert!(!path.exists());
    }

    /// A result older than the TTL must not be handed out just because nothing
    /// new arrived to trigger a sweep. Expiry used to run only inside
    /// `store_bg_result`, so in an idle process an hour-old answer stayed both
    /// resident and collectable forever.
    #[tokio::test]
    async fn an_expired_result_is_dropped_when_it_is_asked_for() {
        {
            let mut results = BG_RESULTS.lock().await;
            results.clear();
            results.insert(
                "stale-token".to_string(),
                BgResult {
                    output: "ancient answer".to_string(),
                    spill_path: None,
                    at: std::time::Instant::now()
                        - (BG_RESULT_TTL + std::time::Duration::from_secs(1)),
                    owner: "owner-stale".to_string(),
                },
            );
        }
        let out = await_tokens_inner(&["stale-token".to_string()], 1).await;
        assert!(out.contains("status=\"expired\""), "got: {out}");
        assert!(
            !out.contains("ancient answer"),
            "an expired result must not be delivered"
        );
        assert!(
            !BG_RESULTS.lock().await.contains_key("stale-token"),
            "the expired entry must be removed, not left resident"
        );
    }

    /// Exactly one collector may take a finished result. The old shape cloned the
    /// answer under a read lock and removed the entry only afterwards, so two
    /// concurrent `await_tasks` calls on the same token both received the full
    /// answer and the model could act on one sub-agent's result twice.
    #[tokio::test]
    async fn a_finished_result_can_only_be_collected_once() {
        {
            let mut results = BG_RESULTS.lock().await;
            results.clear();
        }
        store_bg_result("once-token", "owner-once", "the answer".to_string()).await;
        let first = await_tokens_inner(&["once-token".to_string()], 1).await;
        let second = await_tokens_inner(&["once-token".to_string()], 1).await;
        assert!(first.contains("status=\"completed\""), "got: {first}");
        assert!(first.contains("the answer"));
        assert!(
            !second.contains("the answer"),
            "the second collector must not receive the same result again: {second}"
        );
        assert!(
            second.contains("status=\"unknown\""),
            "an uncollectable token must be reported as such, not as a timeout: {second}"
        );
    }

    /// A token whose task was never started must not stall the turn for the whole
    /// timeout: with nothing registered and nothing stored, no answer can ever
    /// arrive.
    #[tokio::test]
    async fn a_token_that_never_started_returns_at_once() {
        {
            let mut results = BG_RESULTS.lock().await;
            results.clear();
        }
        let started = std::time::Instant::now();
        let out = await_tokens_inner(&["never-started".to_string()], 300).await;
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "an uncollectable token must not wait out the timeout"
        );
        assert!(out.contains("status=\"unknown\""), "got: {out}");
    }

    /// A deleted session must not receive results from work it already cancelled:
    /// the settling task would otherwise insert an answer nobody can collect and
    /// publish a notice into a queue nobody will drain.
    #[tokio::test]
    async fn a_deleted_session_keeps_neither_results_nor_notices() {
        {
            let mut results = BG_RESULTS.lock().await;
            results.clear();
        }
        let root = "owner-deleted-before-settle";
        let sub = format!("sub-{}", root);
        crate::react::bg_gate::revive(root).await;
        crate::react::bg_gate::discard(root).await;

        store_bg_result("gone-token", root, "orphan answer".to_string()).await;
        assert!(
            !BG_RESULTS.lock().await.contains_key("gone-token"),
            "a deleted session's result must not enter the registry"
        );
        // A nested task settles against its own (`sub-*`) owner for the notice,
        // but the conversation behind it is gone, so that must be dropped too.
        crate::react::bg_gate::publish(&sub, root, "orphan notice".to_string()).await;
        assert!(
            crate::react::bg_gate::drain(&sub).await.is_empty(),
            "a deleted conversation must not regain a sub-run notice queue"
        );
        // A new conversation reusing the id is not the deleted one.
        crate::react::bg_gate::revive(root).await;
        store_bg_result("reborn-token", root, "fresh answer".to_string()).await;
        assert!(
            BG_RESULTS.lock().await.contains_key("reborn-token"),
            "a revived session must be able to store results again"
        );
        drop_results_of(root).await;
        assert!(
            BG_RESULTS.lock().await.is_empty(),
            "deleting a session must forget the results nobody can collect"
        );
    }

    /// Both spawn sites must register with **both** scopes. A sub-agent's own id
    /// is synthetic (`sub-*`): it has to keep arming and reporting to that run's
    /// gate, while Stop / deletion — which can only ever name the real
    /// conversation — must still reach the task. Registering by the run id alone
    /// left a nested background task unreachable by either, which is how it
    /// survived the delegation chain that started it.
    #[test]
    fn background_tasks_are_scoped_to_their_run_and_their_conversation() {
        let src = production_src();
        for tool in ["TaskTool", "MultitaskTool"] {
            let body = src
                .split_once(&format!("impl Tool for {tool}"))
                .unwrap_or_else(|| panic!("{tool} impl present"))
                .1;
            let body = body.split("impl Tool for").next().unwrap_or(body);
            assert!(
                body.contains("let owner = ctx.session_id.clone();"),
                "{tool} must keep the run as gate/notice owner"
            );
            assert!(
                body.contains("let root = ctx.root_session_id.clone();"),
                "{tool} must carry the real conversation id for Stop / deletion"
            );
            assert!(
                body.contains("register_killable(&owner, &root, &token, &bg_cancel)"),
                "{tool} must register both scopes"
            );
            assert!(
                body.contains("if !crate::react::bg_gate::register_killable("),
                "{tool} must refuse to spawn when registration is rejected (deleted session)"
            );
        }
    }

    /// A result must be attributed to the conversation, not to the (possibly
    /// synthetic `sub-*`) run that produced it: session deletion drops results by
    /// conversation, and a nested run may be over by the time anyone collects.
    #[test]
    fn results_are_stored_against_the_conversation() {
        let src = production_src();
        let body = src
            .split_once("async fn run_background_subagent(")
            .expect("helper present")
            .1
            .split_once("pub struct TaskTool;")
            .expect("helper ends before the task tool")
            .0;
        assert!(
            body.contains("store_bg_result(&token, &root,"),
            "the settlement must store the result against the conversation: {body}"
        );
        assert!(
            body.contains("publish(&owner, &root,"),
            "the notice must go to the owner run's gate, tagged with its conversation"
        );
    }

    // ─── generate ────────────────────────────────────────────────────

    fn scratch_ws(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gwork-generate-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The load-bearing property: a definition this tool writes must parse back
    /// through `agents::from_markdown` into the same name/description/prompt and
    /// an equivalent tool set. If the front matter it emits drifted from what the
    /// loader expects, `generate` would report success and then `task` could never
    /// resolve the agent — a silent dead end.
    #[test]
    fn generated_markdown_round_trips_through_from_markdown() {
        let md = render_agent_markdown(
            "code_reviewer",
            "Reviews diffs for defects",
            "You are a meticulous reviewer.\nFlag real bugs only.",
            &["read".to_string(), "grep".to_string()],
            &["rust".to_string()],
        );
        let def = crate::agents::AgentDefinition::from_markdown(
            &md,
            "code_reviewer",
            crate::agents::AgentScope::Workspace,
        );
        assert_eq!(def.name, "code_reviewer");
        assert_eq!(def.description, "Reviews diffs for defects");
        assert!(def.enabled, "a generated agent must be enabled by default");
        assert!(
            def.system_prompt.contains("meticulous reviewer"),
            "got: {:?}",
            def.system_prompt
        );
        assert!(def.tools.contains(&"read".to_string()), "{:?}", def.tools);
        assert!(def.tools.contains(&"grep".to_string()), "{:?}", def.tools);
    }

    /// Descriptions and prompts arrive from the model and routinely contain
    /// quotes, colons and newlines. A description with a `:` must not be parsed as
    /// an extra front-matter key, and embedded quotes must survive.
    #[test]
    fn front_matter_survives_quotes_colons_and_newlines() {
        let md = render_agent_markdown(
            "sql_helper",
            "writes SQL: queries, \"quoted\" bits",
            "line one\nline two",
            &["read".to_string()],
            &[],
        );
        let def = crate::agents::AgentDefinition::from_markdown(
            &md,
            "sql_helper",
            crate::agents::AgentScope::Workspace,
        );
        assert_eq!(def.name, "sql_helper");
        assert_eq!(
            def.description, "writes SQL: queries, \"quoted\" bits",
            "got: {:?}",
            def.description
        );
        // The newline in the prompt is body content, preserved (not folded, which
        // only applies to the single-line front-matter values).
        assert!(
            def.system_prompt.contains("line one\nline two"),
            "got: {:?}",
            def.system_prompt
        );
    }

    #[test]
    fn win_reserved_names_are_rejected() {
        // Case-insensitive, and independent of the .md extension.
        for bad in ["NUL", "con", "COM1", "lpt9", "aux"] {
            assert!(is_win_reserved_name(bad), "{} must be rejected", bad);
        }
        for ok in ["console", "general", "nulx", "my-com1"] {
            assert!(!is_win_reserved_name(ok), "{} is a legal name", ok);
        }
    }

    #[tokio::test]
    async fn generate_lowercases_the_name_before_writing() {
        // Windows/NTFS is case-insensitive, so `Helper.md` and `helper.md` are the
        // same file; letting a mixed-case name through would let a later save
        // silently overwrite a differently-cased agent, and the in-memory name the
        // model must pass to `task` would not match what's on disk.
        let ws = scratch_ws("lowercase");
        let mut ctx = ctx_with("m", "m");
        ctx.workspace = ws.clone();
        let out = GenerateTool
            .execute(
                serde_json::json!({"name": "MyHelper", "description": "d", "systemPrompt": "p", "tools": ["read"]}),
                &ctx,
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        // The file is named with the lowercased id, and the message tells the model
        // to call it by that same lowercased name. (No assertion that a mixed-case
        // file is absent: on Windows/NTFS `MyHelper.md` and `myhelper.md` are the
        // same file, so `.exists()` on the former is true by case-insensitivity and
        // would be a meaningless check.)
        assert!(
            ws.join(".gwork")
                .join("agents")
                .join("myhelper.md")
                .exists(),
            "must write lowercased filename"
        );
        assert!(
            out.text.contains("myhelper"),
            "the callable name must be lowercased: {}",
            out.text
        );
        // The front matter itself carries the lowercased name, so a later rescan
        // resolves the agent under exactly the id the model was told to use.
        let body =
            std::fs::read_to_string(ws.join(".gwork").join("agents").join("myhelper.md")).unwrap();
        assert!(
            body.contains("name: \"myhelper\""),
            "front matter name must be lowercased: {}",
            body
        );
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[test]
    fn generate_description_that_is_itself_quoted_round_trips_verbatim() {
        // This is the input that distinguishes proper front-matter quoting from a
        // bare value: `unquote` strips ONE layer of matching outer quotes, so a
        // description whose own text begins and ends with `"` must be escaped on the
        // way out or the loader eats the real quotes. A description with quotes only
        // in the middle does not exercise this, which is why the earlier test missed
        // it.
        let md = render_agent_markdown(
            "quoter",
            "\"fully quoted\"",
            "body",
            &["read".to_string()],
            &[],
        );
        let def = crate::agents::AgentDefinition::from_markdown(
            &md,
            "quoter",
            crate::agents::AgentScope::Workspace,
        );
        assert_eq!(
            def.description, "\"fully quoted\"",
            "the literal quotes must survive: got {:?}",
            def.description
        );
    }

    #[tokio::test]
    async fn generate_writes_to_workspace_scope_by_default() {
        let ws = scratch_ws("default-scope");
        let mut ctx = ctx_with("m", "m");
        ctx.workspace = ws.clone();

        let out = GenerateTool
            .execute(
                serde_json::json!({
                    "name": "helper", "description": "d",
                    "systemPrompt": "be helpful", "tools": ["read"]
                }),
                &ctx,
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        assert!(out.text.contains("project-local"), "{}", out.text);
        // Default scope is workspace, not global.
        assert!(ws.join(".gwork").join("agents").join("helper.md").exists());
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn generate_refuses_empty_tools_and_bad_names() {
        let ws = scratch_ws("validation");
        let mut ctx = ctx_with("m", "m");
        ctx.workspace = ws.clone();

        // No tools → a zero-capability agent, refused.
        let out = GenerateTool
            .execute(
                serde_json::json!({"name": "a", "description": "d", "systemPrompt": "p", "tools": []}),
                &ctx,
            )
            .await;
        assert!(
            out.is_error && out.text.contains("at least one tool"),
            "{}",
            out.text
        );

        // 【2026-12 · codereview】工具名全部是本内核不存在的名字时，同样必须拒绝。
        // 上一版只过滤委派动词，模型若照着旧 schema 填 `tools: ["code"]`，会写出一个
        // 看起来有能力、加载后工具池为空的代理文件——`expand_one` 对未知名字静默丢弃。
        let out = GenerateTool
            .execute(
                serde_json::json!({"name": "ghost", "description": "d", "systemPrompt": "p", "tools": ["code", "lsp"]}),
                &ctx,
            )
            .await;
        assert!(
            out.is_error,
            "a zero-capability agent must not be written: {}",
            out.text
        );
        assert!(
            out.text.contains("none of the requested tools"),
            "{}",
            out.text
        );
        assert!(
            !ws.join(".gwork").join("agents").join("ghost.md").exists(),
            "no definition file may be written for a rejected agent"
        );

        // 委派动词单独请求时必须报「不可委派」，而不是「工具不存在」——两种原因不同，
        // 模型据此给出的修正动作也不同。
        let out = GenerateTool
            .execute(
                serde_json::json!({"name": "nester", "description": "d", "systemPrompt": "p", "tools": ["task", "multitask"]}),
                &ctx,
            )
            .await;
        assert!(
            out.is_error && out.text.contains("may not delegate"),
            "{}",
            out.text
        );
        assert!(!ws.join(".gwork").join("agents").join("nester.md").exists());

        // 委派动词与真实工具混填时，真实工具必须保留、委派动词必须被剥离。
        let out = GenerateTool
            .execute(
                serde_json::json!({"name": "mixed", "description": "d", "systemPrompt": "p", "tools": ["read", "task"]}),
                &ctx,
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        let body =
            std::fs::read_to_string(ws.join(".gwork").join("agents").join("mixed.md")).unwrap();
        let def = crate::agents::AgentDefinition::from_markdown(
            &body,
            "mixed",
            crate::agents::AgentScope::Workspace,
        );
        assert!(def.tools.contains(&"read".to_string()), "{:?}", def.tools);
        assert!(
            !def.tools.contains(&"task".to_string()),
            "delegation must not survive: {:?}",
            def.tools
        );
        assert!(!def.can_delegate);

        // Illegal characters.
        let out = GenerateTool
            .execute(
                serde_json::json!({"name": "bad name!", "description": "d", "systemPrompt": "p", "tools": ["read"]}),
                &ctx,
            )
            .await;
        assert!(
            out.is_error && out.text.contains("identifier is invalid"),
            "{}",
            out.text
        );
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn generate_refuses_to_overwrite_an_existing_agent() {
        let ws = scratch_ws("no-overwrite");
        let mut ctx = ctx_with("m", "m");
        ctx.workspace = ws.clone();
        // `explore` is a built-in; generating over it must be refused. This is the
        // privilege-erasure guard: a model must not replace a shipped agent's tool
        // whitelist with one it authored.
        let out = GenerateTool
            .execute(
                serde_json::json!({"name": "explore", "description": "d", "systemPrompt": "p", "tools": ["read"]}),
                &ctx,
            )
            .await;
        assert!(
            out.is_error && out.text.contains("already exists"),
            "{}",
            out.text
        );
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn a_generated_agent_is_immediately_resolvable_by_task() {
        // End-to-end intent: after generate writes the file, the same rescan the
        // task path performs must find it. This is the property that makes
        // "no in-memory registry, write-the-file-is-registration" actually work.
        let ws = scratch_ws("resolvable");
        let mut ctx = ctx_with("m", "m");
        ctx.workspace = ws.clone();
        let out = GenerateTool
            .execute(
                serde_json::json!({"name": "fresh_agent", "description": "d", "systemPrompt": "p", "tools": ["read", "grep"]}),
                &ctx,
            )
            .await;
        assert!(!out.is_error, "{}", out.text);
        assert!(
            crate::team::resolve_definition(&ws, "fresh_agent").is_some(),
            "a just-generated agent must be resolvable without a restart"
        );
        let _ = std::fs::remove_dir_all(&ws);
    }
}
