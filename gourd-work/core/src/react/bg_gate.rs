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
//! Ownership has two scopes, deliberately kept apart:
//!
//! * **run** (`owner`) — gate + notice scope. A sub-agent's own background work
//!   arms *its* end-of-turn gate and reports back to it, not to its parent.
//! * **conversation** (`root`) — lifecycle scope. Stop and session deletion must
//!   reach the whole delegation tree; the user can only ever press Stop on the
//!   real session, so a nested task registered under a synthetic `sub-*` id
//!   would otherwise outlive every handle on it and keep calling the model.
//!
//! Java's TTL/owner-bucket eviction is deliberately not ported: these maps are
//! keyed by session id and cleaned when a session is deleted
//! ([`discard`]); the Rust session store has no LRU reload path that could
//! orphan an owner the way Java's `LruSessionCache` can.

use std::collections::{HashMap, HashSet, VecDeque};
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

/// One registered background task.
struct TaskEntry {
    /// The run that started it. Gate and notice scope: a sub-agent's own
    /// background work must arm *its* end-of-turn gate and report back to it.
    owner: String,
    /// The real conversation the run belongs to. Lifecycle scope: Stop and
    /// session deletion must reach the whole delegation tree, including work a
    /// sub-agent started under its synthetic `sub-*` id — otherwise a nested
    /// background task outlives every handle on it and keeps calling the model.
    root: String,
}

struct Center {
    /// taskKey (bash bg-xxx session / sub-agent task-N token) → entry.
    running: HashMap<String, TaskEntry>,
    /// owner → pending notices.
    notices: HashMap<String, VecDeque<String>>,
    /// taskKey → per-task cancellation token. Populated by
    /// [`register_killable`]; lets the UI's "terminate background task" button
    /// cancel **one** task without cancelling the owning run (Stop).
    killable: HashMap<String, tokio_util::sync::CancellationToken>,
    /// Conversations whose session has been **deleted** ([`discard`]). A
    /// tombstone, not a leak: it exists so that work which was already in flight
    /// when the session went away cannot re-enter the registry afterwards.
    ///
    /// Without it the delete/registration race is silent and expensive: a tool
    /// call that had already passed its cancellation check registers *after*
    /// `discard` finished, so the task is neither cancelled nor owned by anyone —
    /// it runs to completion calling the model for a conversation that no longer
    /// exists, and its notice/result land in maps nobody will ever drain.
    /// [`revive`] clears it when a session with that id is legitimately started
    /// again.
    discarded: HashSet<String>,
    /// owner → root, for owners that are sub-runs (`sub-*`). Recorded by
    /// [`publish`] (and by [`register_killable`]), so a session delete can also
    /// clear the notice queues of sub-runs whose tasks already settled — those
    /// owners are no longer in `running`, so nothing else maps them back to the
    /// conversation they belonged to. Pruned by [`drain`] and [`revive`].
    owner_root: HashMap<String, String>,
}

static CENTER: once_cell::sync::Lazy<Mutex<Center>> = once_cell::sync::Lazy::new(|| {
    Mutex::new(Center {
        running: HashMap::new(),
        notices: HashMap::new(),
        killable: HashMap::new(),
        discarded: HashSet::new(),
        owner_root: HashMap::new(),
    })
});

/// Register a running background task **and** make it individually
/// terminable. The token must be a *child* of the owning run's token so that
/// Stop still reaches the task, while `kill` only reaches this one.
///
/// `owner` is the run that starts the task (gate + notice scope); `root` is the
/// real conversation id (Stop + deletion scope). They differ only inside a
/// sub-agent, whose own id is synthetic.
///
/// Returns `false` when the task must **not** be started: an empty key/owner, or
/// a conversation whose session has already been deleted. In that case the token
/// is cancelled before returning, so a caller that ignores the answer still
/// cannot run. Registration of the bookkeeping and of the kill token happens
/// under **one** lock — the two-step version let a concurrent [`discard`] land
/// between them and orphan the token.
pub async fn register_killable(
    owner: &str,
    root: &str,
    task_key: &str,
    cancel: &tokio_util::sync::CancellationToken,
) -> bool {
    if owner.is_empty() || task_key.is_empty() {
        cancel.cancel();
        return false;
    }
    let root = if root.is_empty() { owner } else { root };
    let rejected = {
        let mut c = CENTER.lock().await;
        if c.discarded.contains(root) {
            true
        } else {
            c.running.insert(
                task_key.to_string(),
                TaskEntry {
                    owner: owner.to_string(),
                    root: root.to_string(),
                },
            );
            c.killable.insert(task_key.to_string(), cancel.clone());
            if owner != root {
                c.owner_root.insert(owner.to_string(), root.to_string());
            }
            false
        }
    };
    if rejected {
        // Cancel outside the lock: `cancel()` wakes waiters, and one of them may
        // be holding (or about to take) this same mutex.
        cancel.cancel();
        return false;
    }
    true
}

/// Clear the tombstone [`discard`] left for a deleted session, so a session that
/// is legitimately started again under the same id may register background work.
///
/// Called from the run-start path only: a run that begins *after* the delete is
/// a new conversation, not a survivor of the deleted one. Sub-run mappings left
/// by the deleted conversation are dropped with it — its delegation tree is
/// gone, and a new run builds its own.
pub async fn revive(root: &str) {
    if root.is_empty() {
        return;
    }
    let mut c = CENTER.lock().await;
    c.discarded.remove(root);
    let stale: Vec<String> = c
        .owner_root
        .iter()
        .filter(|(_, r)| r.as_str() == root)
        .map(|(o, _)| o.clone())
        .collect();
    for o in stale {
        c.owner_root.remove(&o);
    }
}

/// Whether the conversation's session has been deleted and not started again.
pub async fn is_discarded(root: &str) -> bool {
    if root.is_empty() {
        return false;
    }
    CENTER.lock().await.discarded.contains(root)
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

/// Owner run id of a running task, for the kill endpoint's ownership guard (a
/// session may only kill tasks it started itself).
pub async fn owner_of(task_key: &str) -> Option<String> {
    CENTER
        .lock()
        .await
        .running
        .get(task_key)
        .map(|e| e.owner.clone())
}

/// Root conversation id of a running task.
pub async fn root_of(task_key: &str) -> Option<String> {
    CENTER
        .lock()
        .await
        .running
        .get(task_key)
        .map(|e| e.root.clone())
}

/// Terminate **every** background task started anywhere in this conversation,
/// returning how many were actually cancelled.
///
/// # Why this exists
///
/// A background sub-agent / bash job is spawned on a **child** of the run's
/// cancellation token, and a run's token is dropped — never cancelled — when
/// the run ends normally. So once the delegating turn is over, the only handle
/// left on that work is the exact registry key, reachable from the UI only
/// while its panel row still exists. Stop (`/web/chat/interrupt`) cancelled the
/// *current* run's token and nothing else, so pressing it after the turn ended
/// answered `not_running` while the sub-agent kept calling the model — the
/// "cannot stop it, my whole quota is gone" report.
///
/// Matching is by **conversation** (`root`), not by the run that started the
/// task: a sub-agent's own background work is registered under its synthetic
/// `sub-*` owner, and the user can only ever press Stop on the real session.
/// Matching by owner alone left exactly those tasks running.
///
/// `running` bookkeeping is deliberately left alone: like [`kill`], this only
/// cancels, and each task's own completion path still publishes its notice and
/// unregisters itself, so the gate is never left armed by a task that is
/// already settling.
pub async fn kill_owner(root: &str) -> usize {
    if root.is_empty() {
        return 0;
    }
    let tokens: Vec<tokio_util::sync::CancellationToken> = {
        let mut c = CENTER.lock().await;
        let keys: Vec<String> = c
            .running
            .iter()
            .filter(|(_, e)| e.root == root)
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|k| c.killable.remove(&k))
            .collect()
    };
    let n = tokens.len();
    for t in tokens {
        t.cancel();
    }
    n
}

/// Unregister a background task (completion callback; idempotent by key).
/// Also drops its kill token: a finished task must not be killable.
///
/// The sub-run → conversation mapping is deliberately **not** pruned here: a
/// settling task publishes its notice before unregistering, and that notice may
/// still be sitting undrained in the sub-run's queue. [`drain`] and [`discard`]
/// prune it once the queue is actually gone.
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
///
/// Test helper for the bookkeeping invariants; production registers through
/// [`register_killable`], which also installs the per-task kill token.
#[cfg(test)]
pub async fn register_running(owner: &str, task_key: &str) {
    if owner.is_empty() || task_key.is_empty() {
        return;
    }
    CENTER.lock().await.running.insert(
        task_key.to_string(),
        TaskEntry {
            owner: owner.to_string(),
            root: owner.to_string(),
        },
    );
}

/// Whether any background task started by this run is still running, and how
/// many (Java `hasRunning` / `runningCount`, fused because the Rust call sites
/// always want both). Scoped to the run: a sub-agent's end-of-turn gate must
/// account for its own background work, not the conversation's.
pub async fn running_count(owner: &str) -> usize {
    if owner.is_empty() {
        return 0;
    }
    CENTER
        .lock()
        .await
        .running
        .values()
        .filter(|e| e.owner == owner)
        .count()
}

/// Publish a completion notice (rendered text) to the owner's queue.
///
/// `root` is the conversation the owner belongs to, and it is what makes the
/// deletion tombstone work for **nested** tasks: a sub-agent's owner id is
/// synthetic, so a settling task that only named its owner could not be matched
/// against the deleted conversation — and it would re-create the queue it was
/// cancelled for. The mapping is remembered so [`discard`] can also clear
/// queues of sub-runs whose tasks already settled.
pub async fn publish(owner: &str, root: &str, text: String) {
    if owner.is_empty() || text.is_empty() {
        return;
    }
    let root = if root.is_empty() { owner } else { root };
    let mut c = CENTER.lock().await;
    // A task cancelled by session deletion still runs its completion path. Its
    // notice belongs to a conversation that no longer exists, so re-creating the
    // queue here would only strand the text (and grow the map) forever.
    if c.discarded.contains(root) || c.discarded.contains(owner) {
        return;
    }
    if owner != root {
        c.owner_root.insert(owner.to_string(), root.to_string());
    }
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
    let drained = match c.notices.remove(owner) {
        Some(q) if !q.is_empty() => q.into_iter().collect(),
        _ => Vec::new(),
    };
    // The queue is gone now, so a sub-run that has no task left and nothing to
    // report no longer needs its conversation mapping. Keeps `owner_root` from
    // growing by one entry per delegation in a long-lived kernel.
    if !c.running.values().any(|e| e.owner == owner) {
        c.owner_root.remove(owner);
    }
    drained
}

/// Drop every trace of a conversation (session deletion path). Notices and
/// running entries alike: after deletion nobody will ever drain them.
///
/// Cancellation is **part** of the deletion, not a separate step the caller has
/// to remember. A background sub-agent outlives its delegating tool call, and
/// the session that owned it is about to stop existing — if its token is not
/// cancelled here, the sub-agent keeps calling the model with nobody left to
/// receive its result, burning quota for a conversation that is already gone.
/// Every task in the conversation's delegation tree is cancelled, not only the
/// ones the top-level run started itself.
///
/// The tombstone is taken in the **same** critical section as the bookkeeping
/// wipe, and it is what closes the two leaks a delete would otherwise leave:
/// a tool call registering after this point is refused (and cancelled) by
/// [`register_killable`], and a task already settling can no longer re-create a
/// notice queue via [`publish`]. [`revive`] lifts it when the session id is
/// legitimately used again.
pub async fn discard(root: &str) {
    if root.is_empty() {
        return;
    }
    let tokens: Vec<tokio_util::sync::CancellationToken> = {
        let mut c = CENTER.lock().await;
        let keys: Vec<String> = c
            .running
            .iter()
            .filter(|(_, e)| e.root == root)
            .map(|(k, _)| k.clone())
            .collect();
        let tokens: Vec<_> = keys
            .into_iter()
            .filter_map(|k| c.killable.remove(&k))
            .collect();
        c.notices.remove(root);
        // Sub-run notice queues: a settled nested task's notice has nobody left
        // to read it, and its owner is no longer in `running`.
        let sub_owners: Vec<String> = c
            .owner_root
            .iter()
            .filter(|(_, r)| r.as_str() == root)
            .map(|(o, _)| o.clone())
            .collect();
        for o in sub_owners {
            c.notices.remove(&o);
        }
        c.running.retain(|_, e| e.root != root);
        let live: HashSet<String> = c.running.keys().cloned().collect();
        c.killable.retain(|k, _| live.contains(k));
        // The mapping itself is kept on purpose: a task cancelled above is about
        // to run its completion path, and `publish` must still be able to tell
        // that this owner belonged to the deleted conversation. `revive` drops
        // the mappings again once the id is legitimately in use.
        c.discarded.insert(root.to_string());
        tokens
    };
    // Outside the lock: `cancel()` wakes the tasks, and their completion paths
    // take this same mutex.
    for t in tokens {
        t.cancel();
    }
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
    let status = if exit_code == -1 {
        "unknown"
    } else {
        "finished"
    };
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
        assert_eq!(
            running_count(&b).await,
            1,
            "B must be unaffected by A's completion"
        );
        unregister_running("kb").await;
    }

    /// Notices drain in publish order and only once.
    #[tokio::test]
    async fn notices_drain_once_in_order() {
        let o = owner("drain");
        publish(&o, &o, "n1".into()).await;
        publish(&o, &o, "n2".into()).await;
        let got = drain(&o).await;
        assert_eq!(got, vec!["n1".to_string(), "n2".to_string()]);
        assert!(drain(&o).await.is_empty(), "second drain must be empty");
    }

    /// Overflow drops the oldest, keeping the most recent completions.
    #[tokio::test]
    async fn notice_backlog_is_capped() {
        let o = owner("cap");
        for i in 0..(MAX_NOTICES_PER_OWNER + 5) {
            publish(&o, &o, format!("n{}", i)).await;
        }
        let got = drain(&o).await;
        assert_eq!(got.len(), MAX_NOTICES_PER_OWNER);
        assert_eq!(got[0], format!("n{}", 5), "oldest dropped");
        assert_eq!(
            got[got.len() - 1],
            format!("n{}", MAX_NOTICES_PER_OWNER + 4)
        );
    }

    /// discard removes both notices and running entries for the session.
    #[tokio::test]
    async fn discard_clears_everything_for_the_owner() {
        let o = owner("discard");
        register_running(&o, "k").await;
        publish(&o, &o, "n".into()).await;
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
        assert!(register_killable(&o, &o, "kill-a", &k1).await);
        assert!(register_killable(&o, &o, "kill-b", &k2).await);
        assert!(kill("kill-a").await);
        assert!(k1.is_cancelled(), "target must be cancelled");
        assert!(!k2.is_cancelled(), "sibling must survive");
        assert!(
            !parent.is_cancelled(),
            "owning run must survive a single kill"
        );
        assert!(
            !kill("kill-a").await,
            "second kill of the same key is a no-op"
        );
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
        assert!(register_killable(&o, &o, "kdrop-only", &t).await);
        assert!(is_running("kdrop-only").await);
        assert_eq!(owner_of("kdrop-only").await.as_deref(), Some(o.as_str()));
        unregister_running("kdrop-only").await;
        assert!(
            !kill("kdrop-only").await,
            "finished task must not be killable"
        );
        assert!(owner_of("kdrop-only").await.is_none());
    }

    /// 【2026-12-25 契约】run 结束**不得**收口它起的后台任务。
    ///
    /// 后台任务的定义就是「活过本轮」：完成通知在下一轮开头由 [`drain`] 投递
    /// （见模块文档）。曾经有一版在 run 结束处按 owner 收口，于是模型如实交代
    /// 「还有任务在跑」并给出最终答案（`Completed`）的同一瞬间，任务被杀、通知
    /// 永远不会来。这里钉住令牌语义：run 正常结束 = 令牌被 drop、从不 cancel，
    /// 任务必须仍在册且未被取消；Stop / 单条终止仍然够得着它。
    #[tokio::test]
    async fn a_run_ending_never_cancels_its_own_background_tasks() {
        let o = owner("runend");
        let run_token = tokio_util::sync::CancellationToken::new();
        let task_token = run_token.child_token();
        assert!(register_killable(&o, &o, "runend-bg", &task_token).await);

        // run 正常结束：令牌只是被 drop（`kill_owner` 的说明里写明了这一点）。
        drop(run_token);

        assert!(is_running("runend-bg").await, "任务必须活过本轮");
        assert!(
            !task_token.is_cancelled(),
            "run 结束不得取消它起的后台任务"
        );
        assert_eq!(running_count(&o).await, 1, "门禁仍须知道它没跑完");
        assert!(kill("runend-bg").await, "面板的单条终止仍然够得着");
        assert!(task_token.is_cancelled());
        unregister_running("runend-bg").await;
    }

    /// Stop must reach background work the conversation started **earlier**, not
    /// just the run that happens to be in flight. Before [`kill_owner`] existed
    /// the only handle on an orphan was its registry key, so a session whose turn
    /// had already ended answered "nothing is running" while its sub-agents kept
    /// calling the model — the reported quota drain.
    #[tokio::test]
    async fn kill_owner_cancels_every_task_of_that_conversation_only() {
        let a = owner("killowner-a");
        let b = owner("killowner-b");
        let parent = tokio_util::sync::CancellationToken::new();
        let a1 = parent.child_token();
        let a2 = parent.child_token();
        let b1 = parent.child_token();
        assert!(register_killable(&a, &a, "ko-a1", &a1).await);
        assert!(register_killable(&a, &a, "ko-a2", &a2).await);
        assert!(register_killable(&b, &b, "ko-b1", &b1).await);

        assert_eq!(
            kill_owner(&a).await,
            2,
            "both of A's tasks must be cancelled"
        );
        assert!(
            a1.is_cancelled() && a2.is_cancelled(),
            "every task of the owner must die"
        );
        assert!(!b1.is_cancelled(), "another session's task must survive");
        assert!(
            !parent.is_cancelled(),
            "the owning run is not cancelled by this"
        );
        // Idempotent: the tokens are taken out of the registry, so a second Stop
        // reports nothing left rather than double-cancelling.
        assert_eq!(kill_owner(&a).await, 0);
        assert_eq!(kill_owner("").await, 0);

        unregister_running("ko-a1").await;
        unregister_running("ko-a2").await;
        unregister_running("ko-b1").await;
    }

    /// A sub-agent's nested background task must be reachable from the **real**
    /// conversation, while still arming and reporting to the sub-agent's own
    /// gate. Registering it under the synthetic `sub-*` owner alone is what let a
    /// nested task outlive every handle: the outer sub-agent could end while the
    /// nested task kept calling the model, and neither Stop nor deletion could
    /// find it.
    #[tokio::test]
    async fn a_nested_task_is_scoped_to_its_run_but_stoppable_from_the_conversation() {
        let root = owner("nested-root");
        let sub = format!("sub-{}", root);
        let other = owner("nested-other");
        let nested = tokio_util::sync::CancellationToken::new();
        let other_task = tokio_util::sync::CancellationToken::new();
        assert!(register_killable(&sub, &root, "nested-1", &nested).await);
        assert!(register_killable(&other, &other, "nested-2", &other_task).await);

        assert_eq!(
            running_count(&sub).await,
            1,
            "the sub-agent's own gate must see it"
        );
        assert_eq!(
            running_count(&root).await,
            0,
            "the parent's gate must not see it"
        );
        assert_eq!(owner_of("nested-1").await.as_deref(), Some(sub.as_str()));
        assert_eq!(root_of("nested-1").await.as_deref(), Some(root.as_str()));

        assert_eq!(
            kill_owner(&root).await,
            1,
            "Stop on the conversation must reach the nested task"
        );
        assert!(nested.is_cancelled());
        assert!(
            !other_task.is_cancelled(),
            "another conversation must be untouched"
        );
        unregister_running("nested-1").await;
        unregister_running("nested-2").await;
    }

    /// Bookkeeping must survive a kill: the task's own completion path still
    /// has to release the entry, or the owner's gate stays armed forever.
    #[tokio::test]
    async fn kill_owner_leaves_the_entries_for_the_tasks_own_cleanup() {
        let o = owner("killowner-keep");
        let t = tokio_util::sync::CancellationToken::new();
        assert!(register_killable(&o, &o, "ko-keep", &t).await);
        kill_owner(&o).await;
        assert!(t.is_cancelled());
        assert!(
            is_running("ko-keep").await,
            "the task releases its own entry"
        );
        unregister_running("ko-keep").await;
        assert_eq!(running_count(&o).await, 0);
    }

    /// Deleting a session must cancel its background work, not merely forget it.
    /// `discard` used to drop the bookkeeping and leave the tokens alive, so a
    /// deleted conversation's sub-agents kept running with nobody to report to.
    #[tokio::test]
    async fn discard_cancels_the_owners_tasks_before_forgetting_them() {
        let o = owner("discard-kill");
        let other = owner("discard-other");
        let t = tokio_util::sync::CancellationToken::new();
        let t2 = tokio_util::sync::CancellationToken::new();
        assert!(register_killable(&o, &o, "dk-1", &t).await);
        assert!(register_killable(&other, &other, "dk-2", &t2).await);

        discard(&o).await;
        assert!(
            t.is_cancelled(),
            "a deleted session's background task must stop"
        );
        assert!(!t2.is_cancelled(), "another session's task must survive");
        assert_eq!(running_count(&o).await, 0);

        unregister_running("dk-2").await;
        revive(&o).await;
    }

    /// The delete/registration race. A tool call that already passed its
    /// cancellation check must not start work for a session that was deleted
    /// while it was in flight: registration after `discard` is refused, and the
    /// per-task token is cancelled so even a caller that ignores the answer
    /// cannot run.
    #[tokio::test]
    async fn registration_after_session_deletion_is_refused_and_cancelled() {
        let o = owner("tombstone");
        discard(&o).await;
        assert!(is_discarded(&o).await);

        let t = tokio_util::sync::CancellationToken::new();
        assert!(
            !register_killable(&o, &o, "tomb-1", &t).await,
            "a deleted session must not gain new background work"
        );
        assert!(
            t.is_cancelled(),
            "the refused task must be cancelled, not left runnable"
        );
        assert!(
            !is_running("tomb-1").await,
            "nothing may be registered for a deleted session"
        );

        // A settled task must not resurrect the deleted conversation's queue.
        publish(&o, &o, "late notice".into()).await;
        assert!(drain(&o).await.is_empty());

        // A run legitimately started under the same id is a new conversation.
        revive(&o).await;
        assert!(!is_discarded(&o).await);
        let t2 = tokio_util::sync::CancellationToken::new();
        assert!(register_killable(&o, &o, "tomb-2", &t2).await);
        assert!(!t2.is_cancelled());
        unregister_running("tomb-2").await;
    }

    /// A sub-agent's settled notice belongs to its own queue, but deleting the
    /// conversation must clear it too: nobody is left to read it.
    #[tokio::test]
    async fn deleting_a_conversation_clears_its_sub_runs_notice_queues() {
        let root = owner("notice-root");
        let sub = format!("sub-{}", root);
        let t = tokio_util::sync::CancellationToken::new();
        assert!(register_killable(&sub, &root, "notice-1", &t).await);
        publish(&sub, &root, "nested done".into()).await;
        unregister_running("notice-1").await;
        assert_eq!(drain(&sub).await, vec!["nested done".to_string()]);

        assert!(register_killable(&sub, &root, "notice-2", &t).await);
        publish(&sub, &root, "nested done again".into()).await;
        discard(&root).await;
        assert!(
            drain(&sub).await.is_empty(),
            "a deleted conversation must not keep sub-run notices"
        );
        revive(&root).await;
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
