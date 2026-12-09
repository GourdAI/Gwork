//! Background task notice center and end-of-turn gate (Java `BackgroundNoticeCenter`
//! + `ReasonTask` bgGate, aligned 2026-10-31).
//!
//! Two cooperating halves:
//!
//! 1. **Notices** — background work (bash `run_in_background=true`, sub-agents
//!    submitted with `background=true`) publishes a completion notice to the
//!    session that started it; the react loop drains them into the message
//!    list at the top of the next reasoning turn. This turns "the model must
//!    poll bash_output" into "the kernel tells the model", saving a full LLM
//!    round-trip per poll (Java's original motivation).
//!
//! 2. **The gate** — a text-only END while background tasks are *still running*
//!    is a false promise: once the turn ends there is no executor to consume
//!    the completion notices, so "I'll get notified and continue" can never
//!    happen. The gate defers such an END (≤ [`MAX_BG_GATE_DEFERRALS`]) and
//!    injects a check prompt; the model either verifies on the spot
//!    (`bash_output` / `await_tasks`) or honestly tells the user what is still
//!    running. Java wires this at three model-driven END points (implicit /
//!    explicit Finish / fallback); this kernel has exactly one text-answer END,
//!    so one interception covers the contract.
//!
//! Ownership: the owner key is the session id of the run that *started* the
//! background work. Sub-agent runs have their own session ids, so a
//! sub-agent's background tasks report back to the sub-agent, not to its
//! parent — same isolation as Java's per-run-instance owner keys.
//!
//! Java's TTL/owner-bucket eviction is deliberately not ported: these maps are
//! keyed by session id and cleaned when a session is deleted
//! ([`discard`]); the Rust session store has no LRU reload path that could
//! orphan an owner the way Java's `LruSessionCache` can.

use std::collections::{HashMap, VecDeque};
use tokio::sync::Mutex;

/// How many times the gate may re-judge a text-only END as "keep going"
/// (Java `MAX_BG_GATE_DEFERRALS`).
///
/// One check is enough to correct a "started it, so I'm done" misjudgement;
/// if the model still insists on plain text twice, it has genuinely accounted
/// for its background work (or there is truly nothing actionable) and its
/// reply is respected. Uncapped, the gate becomes its own dead loop — the
/// model wants to stop but never can.
pub const MAX_BG_GATE_DEFERRALS: u32 = 2;

/// Per-owner notice backlog cap (Java `MAX_NOTICES_PER_OWNER`): overflow drops
/// the oldest. A session abandoned with the window closed must not grow this
/// without bound.
const MAX_NOTICES_PER_OWNER: usize = 32;

struct Center {
    /// taskKey (bash bg-xxx session / sub-agent task-N token) → owner session id.
    running: HashMap<String, String>,
    /// owner → pending notices.
    notices: HashMap<String, VecDeque<String>>,
    /// taskKey → per-task cancellation token. Populated by
    /// [`register_killable`]; lets the UI's "terminate background task" button
    /// cancel **one** task without cancelling the owning run (Stop).
    killable: HashMap<String, tokio_util::sync::CancellationToken>,
}

static CENTER: once_cell::sync::Lazy<Mutex<Center>> = once_cell::sync::Lazy::new(|| {
    Mutex::new(Center {
        running: HashMap::new(),
        notices: HashMap::new(),
        killable: HashMap::new(),
    })
});

/// Register a running background task **and** make it individually
/// terminable. The token must be a *child* of the owning run's token so that
/// Stop still reaches the task, while `kill` only reaches this one.
pub async fn register_killable(owner: &str, task_key: &str, cancel: &tokio_util::sync::CancellationToken) {
    register_running(owner, task_key).await;
    if task_key.is_empty() {
        return;
    }
    CENTER.lock().await.killable.insert(task_key.to_string(), cancel.clone());
}

/// Terminate one background task by key. Returns `false` when the key is
/// unknown (already finished / never registered) so the API can say so.
///
/// Cancellation is cooperative: the bash reader and the sub-agent loop both
/// poll their token, and both completion paths still run (notice + gate
/// release), so the gate is never left armed by a killed task.
pub async fn kill(task_key: &str) -> bool {
    let token = {
        let mut c = CENTER.lock().await;
        c.killable.remove(task_key)
    };
    match token {
        Some(t) => {
            t.cancel();
            true
        }
        None => false,
    }
}

/// Whether a task is currently registered as running (for the API's status
/// response — the kill endpoint distinguishes "killed" from "not found").
pub async fn is_running(task_key: &str) -> bool {
    CENTER.lock().await.running.contains_key(task_key)
}

/// Owner session id of a running task, for the kill endpoint's ownership
/// guard (a session may only kill tasks it started itself).
pub async fn owner_of(task_key: &str) -> Option<String> {
    CENTER.lock().await.running.get(task_key).cloned()
}

/// Unregister a background task (completion callback; idempotent by key).
/// Also drops its kill token: a finished task must not be killable.
pub async fn unregister_running(task_key: &str) {
    if !task_key.is_empty() {
        let mut c = CENTER.lock().await;
        c.running.remove(task_key);
        c.killable.remove(task_key);
    }
}

/// Register a running background task. Must be called *before* the task can
/// possibly finish (Java documents the same ordering hazard): a task that
/// completes inside the yield window would otherwise unregister first, and
/// this late registration would linger as a phantom "running" entry — and a
/// gate that never opens again.
pub async fn register_running(owner: &str, task_key: &str) {
    if owner.is_empty() || task_key.is_empty() {
        return;
    }
    CENTER.lock().await.running.insert(task_key.to_string(), owner.to_string());
}

/// Whether any background task started by this session is still running, and
/// how many (Java `hasRunning` / `runningCount`, fused because the Rust call
/// sites always want both).
pub async fn running_count(owner: &str) -> usize {
    if owner.is_empty() {
        return 0;
    }
    CENTER.lock().await.running.values().filter(|o| *o == owner).count()
}

/// Publish a completion notice (rendered text) to the owner's queue.
pub async fn publish(owner: &str, text: String) {
    if owner.is_empty() || text.is_empty() {
        return;
    }
    let mut c = CENTER.lock().await;
    let q = c.notices.entry(owner.to_string()).or_default();
    q.push_back(text);
    while q.len() > MAX_NOTICES_PER_OWNER {
        q.pop_front();
    }
}

/// Take and clear all pending notices for the owner, in publish order.
pub async fn drain(owner: &str) -> Vec<String> {
    if owner.is_empty() {
        return Vec::new();
    }
    let mut c = CENTER.lock().await;
    match c.notices.remove(owner) {
        Some(q) if !q.is_empty() => q.into_iter().collect(),
        _ => Vec::new(),
    }
}

/// Drop every trace of a session (session deletion path). Notices and running
/// entries alike: after deletion nobody will ever drain them.
pub async fn discard(owner: &str) {
    if owner.is_empty() {
        return;
    }
    let mut c = CENTER.lock().await;
    c.notices.remove(owner);
    c.running.retain(|_, o| *o != owner);
    let live: std::collections::HashSet<String> = c.running.keys().cloned().collect();
    c.killable.retain(|k, _| live.contains(k));
}

/// Gate-check prompt, injected when a text-only END is deferred. Wording kept
/// identical to Java `backgroundGatePromptFor` (this exact text has been seen
/// to change model behaviour; the two-exit structure — verify now, or account
/// honestly and stop — must be preserved verbatim).
///
/// 契约 §2.3：两出路后追加一行「已完整交代就别重复」——旧文案只给「核实/交代」
/// 两个动作，模型上一轮已如实交代过后台任务时仍会再写一遍相同内容。
pub fn background_gate_prompt(deferred: u32, running_count: usize) -> String {
    format!(
        "[System Notice: Background Task Gate]\n\
         You are about to end the turn, but this session still has {} running background task(s) (background bash commands or background sub-agents).\n\
         Once the turn ends there is no executor left to consume their completion notices, so promises like \"you will be notified automatically and I will continue\" cannot be honoured. Pick one of the two:\n\
         1. **Verify now**: use bash_output / await_tasks to query the status and result of the background tasks, and decide whether to end only after you have a conclusion;\n\
         2. **Account honestly, then end**: state clearly in the final answer which background tasks are still running and what the user should do next to let you continue (for example send \"continue\"); never imply that you will follow up automatically.\n\
         If your previous reply already covered all of the above, just end — do not output the same content again.\n\
         (check {}/{}; afterwards it is treated as an ordinary final answer)",
        running_count, deferred, MAX_BG_GATE_DEFERRALS
    )
}

/// Render a bash background completion notice (Java `Notice.renderBash`,
/// compact by design: this text is re-sent with the history every turn).
pub fn render_bash_notice(session_id: &str, command: &str, exit_code: i32, tail: &str) -> String {
    let status = if exit_code == -1 { "unknown" } else { "finished" };
    let mut s = format!(
        "[background task finished] session_id={} status={} exit_code={}\ncommand: {}\n",
        session_id, status, exit_code, command
    );
    if tail.is_empty() {
        s.push_str("(no output)\n");
    } else {
        s.push_str("tail output:\n");
        s.push_str(tail);
        if !tail.ends_with('\n') {
            s.push('\n');
        }
    }
    s.push_str("For the full output, query that session_id with bash_output.");
    s
}

/// Render a sub-agent completion notice (Java `Notice.renderSubagent`).
/// `summary` must already be truncated by the caller.
pub fn render_subagent_notice(
    token: &str,
    index: Option<usize>,
    agent_name: &str,
    description: &str,
    success: bool,
    summary: &str,
) -> String {
    let mut s = format!(
        "[background sub-agent finished] token={}{} agent_name={} status={}\n",
        token,
        index.map(|i| format!(" index={}", i)).unwrap_or_default(),
        agent_name,
        if success { "finished" } else { "failed" }
    );
    if !description.is_empty() {
        s.push_str(&format!("description: {}\n", description));
    }
    if summary.is_empty() {
        s.push_str("(no result content)\n");
    } else {
        s.push_str("result:\n");
        s.push_str(summary);
        if !summary.ends_with('\n') {
            s.push('\n');
        }
    }
    s.push_str("For the full result, pass that token to await_tasks; no polling needed.");
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(tag: &str) -> String {
        format!("owner-{}", tag)
    }

    /// Register/unregister must pair idempotently: a duplicate unregister
    /// cannot drive a count negative (or the gate would see a phantom task
    /// forever — Java documents the same hazard for count-based designs).
    #[tokio::test]
    async fn running_registration_pairs_idempotently() {
        let o = owner("pair");
        register_running(&o, "k1").await;
        register_running(&o, "k1").await; // duplicate register: same key, still one task
        assert_eq!(running_count(&o).await, 1);
        unregister_running("k1").await;
        unregister_running("k1").await; // duplicate unregister: no drift
        assert_eq!(running_count(&o).await, 0);
    }

    /// Ownership isolation: session A's tasks must not arm session B's gate.
    #[tokio::test]
    async fn running_count_is_owner_scoped() {
        let a = owner("a");
        let b = owner("b");
        register_running(&a, "ka").await;
        register_running(&b, "kb").await;
        assert_eq!(running_count(&a).await, 1);
        assert_eq!(running_count(&b).await, 1);
        unregister_running("ka").await;
        assert_eq!(running_count(&a).await, 0);
        assert_eq!(running_count(&b).await, 1, "B must be unaffected by A's completion");
        unregister_running("kb").await;
    }

    /// Notices drain in publish order and only once.
    #[tokio::test]
    async fn notices_drain_once_in_order() {
        let o = owner("drain");
        publish(&o, "n1".into()).await;
        publish(&o, "n2".into()).await;
        let got = drain(&o).await;
        assert_eq!(got, vec!["n1".to_string(), "n2".to_string()]);
        assert!(drain(&o).await.is_empty(), "second drain must be empty");
    }

    /// Overflow drops the oldest, keeping the most recent completions.
    #[tokio::test]
    async fn notice_backlog_is_capped() {
        let o = owner("cap");
        for i in 0..(MAX_NOTICES_PER_OWNER + 5) {
            publish(&o, format!("n{}", i)).await;
        }
        let got = drain(&o).await;
        assert_eq!(got.len(), MAX_NOTICES_PER_OWNER);
        assert_eq!(got[0], format!("n{}", 5), "oldest dropped");
        assert_eq!(got[got.len() - 1], format!("n{}", MAX_NOTICES_PER_OWNER + 4));
    }

    /// discard removes both notices and running entries for the session.
    #[tokio::test]
    async fn discard_clears_everything_for_the_owner() {
        let o = owner("discard");
        register_running(&o, "k").await;
        publish(&o, "n".into()).await;
        discard(&o).await;
        assert_eq!(running_count(&o).await, 0);
        assert!(drain(&o).await.is_empty());
    }

    /// Kill must reach exactly one task: the sibling and the owning run both
    /// survive, and a second kill of the same key is a no-op.
    ///
    /// Keys are unique to this test: the registry is process-global and the
    /// other tests here register/unregister `k1` concurrently.
    #[tokio::test]
    async fn kill_cancels_only_the_target() {
        let o = owner("kill");
        let parent = tokio_util::sync::CancellationToken::new();
        let k1 = parent.child_token();
        let k2 = parent.child_token();
        register_killable(&o, "kill-a", &k1).await;
        register_killable(&o, "kill-b", &k2).await;
        assert!(kill("kill-a").await);
        assert!(k1.is_cancelled(), "target must be cancelled");
        assert!(!k2.is_cancelled(), "sibling must survive");
        assert!(!parent.is_cancelled(), "owning run must survive a single kill");
        assert!(!kill("kill-a").await, "second kill of the same key is a no-op");
        assert!(!kill("nope").await);
        unregister_running("kill-a").await;
        assert_eq!(running_count(&o).await, 1);
        unregister_running("kill-b").await;
    }

    /// A finished task is no longer killable (token dropped with the entry).
    #[tokio::test]
    async fn unregister_drops_kill_token() {
        let o = owner("kdrop");
        let t = tokio_util::sync::CancellationToken::new();
        register_killable(&o, "kdrop-only", &t).await;
        assert!(is_running("kdrop-only").await);
        assert_eq!(owner_of("kdrop-only").await.as_deref(), Some(o.as_str()));
        unregister_running("kdrop-only").await;
        assert!(!kill("kdrop-only").await, "finished task must not be killable");
        assert!(owner_of("kdrop-only").await.is_none());
    }

    /// The gate prompt must keep the two-exit structure and the counter.
    #[test]
    fn gate_prompt_offers_both_exits_and_counts() {
        let p = background_gate_prompt(1, 2);
        assert!(p.contains("2 running background task(s)"));
        assert!(p.contains("Verify now"));
        assert!(p.contains("Account honestly, then end"));
        assert!(p.contains("1/2"), "must show the deferral counter");
        // 契约 §2.3：两出路后的去重行必须逐字存在。
        assert!(
            p.contains("If your previous reply already covered all of the above, just end"),
            "§2.3 anti-repeat line missing: {}",
            p
        );
    }

    /// Bash/sub-agent notices must point at the right follow-up tool.
    #[test]
    fn notice_renderers_point_at_the_right_tool() {
        let bash = render_bash_notice("bg-1", "cargo test", 0, "ok");
        assert!(bash.contains("session_id=bg-1"));
        assert!(bash.contains("bash_output"));
        let sub = render_subagent_notice("task-1", Some(2), "explore", "scan", true, "found 3");
        assert!(sub.contains("token=task-1"));
        assert!(sub.contains("index=2"));
        assert!(sub.contains("await_tasks"));
    }
}
