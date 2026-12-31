//! scheduled_driver — Background scheduler that triggers due scheduled tasks.
//!
//! Runs a tick loop (every 30s) that checks each enabled, active task and
//! triggers it when its next-run time has arrived.
//!
//! 【2026-12-23 · 定时任务「表达式执行不对」根因与修法】
//! 旧实现对**所有**任务都用同一条判据：`elapsed_since_last_trigger >= next_delay`，
//! 而 `next_delay` 对 cron 任务返回的是「距下一次触发的**剩余**时间」。剩余时间与已过
//! 时间是两个量纲不同的量，互相比较等价于 `t >= (last + T) / 2` —— 每跑一次就提前一半，
//! 在预定时刻前狂奔十几次（用户报障：每天 09:00 的任务在 15:59~16:59 连跑 7 次）。
//!
//! 现在按任务类型分流（`ScheduledScheduler::cron_tick_decision` / `next_delay`）：
//!   · **cron 任务**：唯一判据是「(上一 tick, 本 tick] 里有没有触发点」——触发点只来自
//!     表达式本身，与上次执行时刻无关，不可能提前、也不可能连跑；窗口左开右闭保证同一
//!     触发点只被一个 tick 看到（不重复）；空档超过 `MAX_CRON_WINDOW_SECS`（休眠 / 卡顿）
//!     一律不补跑，只把基线推到当前 tick。
//!   · **无 cron 的任务**：沿用间隔语义（距上次触发满 `intervalMinutes` 才再跑）。
//!   · **非法 cron 表达式**：fail-closed —— 永不调度，也**绝不退化成间隔模式**
//!     （旧实现会静默按 `intervalMinutes` 跑，界面上还显示着那条没生效的表达式）。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use tokio::sync::Mutex;
use tokio::time::{interval, Duration};

use super::AppState;
use crate::scheduled_task::ScheduledScheduler;

/// Start the scheduled scheduler driver. Spawns a background task; returns immediately.
pub fn start(state: Arc<AppState>) {
    tokio::spawn(async move {
        // 间隔模式：每个任务上次触发的时刻（进程内，不落盘）。
        let last_run: Arc<Mutex<HashMap<String, std::time::Instant>>> =
            Arc::new(Mutex::new(HashMap::new()));
        // cron 模式：每个任务**上一个 tick 的时刻**（窗口起点）。
        let cron_seen: Arc<Mutex<HashMap<String, chrono::DateTime<chrono::Utc>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        // 非法表达式只警告一次（每 30s 刷屏没有意义）。
        let invalid_warned: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));

        let mut ticker = interval(Duration::from_secs(30));
        ticker.tick().await; // skip immediate first tick
        loop {
            ticker.tick().await;
            let now = chrono::Utc::now();
            let tasks = {
                let sched = state.scheduled_scheduler.clone();
                // List all tasks across sessions (use empty session filter = all)
                sched.list_all_global().await
            };
            // 任务被删掉后，它的状态必须跟着清（否则两张表无限增长）。
            let current_ids: HashSet<String> = tasks.iter().map(|task| task.id.clone()).collect();
            last_run
                .lock()
                .await
                .retain(|id, _| current_ids.contains(id));
            cron_seen
                .lock()
                .await
                .retain(|id, _| current_ids.contains(id));
            invalid_warned
                .lock()
                .await
                .retain(|id| current_ids.contains(id));

            for task in tasks {
                let task_id = task.id.clone();
                let eligible =
                    task.enabled && task.is_active() && !task.is_max_iterations_reached();
                let cron_expr = task
                    .cron
                    .as_deref()
                    .map(str::trim)
                    .filter(|e| !e.is_empty());

                let should_run = match cron_expr {
                    Some(expr) => {
                        /* 窗口基线**每 tick 都推进**，即使任务此刻被禁用 / 未生效：
                        否则重新启用时，窗口会横跨整个禁用期，把期间错过的触发点一次性补跑。 */
                        let prev = cron_seen.lock().await.get(&task_id).copied();
                        let (due, baseline) = ScheduledScheduler::cron_tick_decision(
                            expr,
                            prev,
                            now,
                            task.run_now.unwrap_or(false),
                        );
                        cron_seen.lock().await.insert(task_id.clone(), baseline);

                        if !ScheduledScheduler::cron_is_valid(expr) {
                            // fail-closed：非法表达式不调度、不退化，只提示一次。
                            if invalid_warned.lock().await.insert(task_id.clone()) {
                                tracing::warn!(
                                    task_id = %task_id,
                                    cron = %expr,
                                    "定时任务的 cron 表达式无法解析，已停止调度（不会退化成按间隔执行）；请在任务里改正表达式"
                                );
                            }
                            false
                        } else {
                            due && eligible
                        }
                    }
                    None => {
                        if !eligible {
                            continue;
                        }
                        let delay = ScheduledScheduler::next_delay(&task);
                        let mut lr = last_run.lock().await;
                        match lr.get(&task_id) {
                            Some(last) => last.elapsed() >= delay,
                            // Never seen before: runNow=true triggers immediately;
                            // otherwise record now as the baseline so the first real
                            // run happens after one full interval (Java initialDelay).
                            None => {
                                if task.run_now.unwrap_or(false) {
                                    true
                                } else {
                                    lr.insert(task_id.clone(), std::time::Instant::now());
                                    false
                                }
                            }
                        }
                    }
                };
                if !should_run {
                    continue;
                }
                // Record trigger time
                last_run
                    .lock()
                    .await
                    .insert(task_id.clone(), std::time::Instant::now());
                // Spawn the run
                let state_clone = state.clone();
                let task_clone = task.clone();
                tokio::spawn(async move {
                    // claimed=false：占位由执行体自己做（调度器不看 running，只看间隔）
                    super::scheduled_runner::execute_scheduled_task(
                        state_clone,
                        task_id,
                        task_clone,
                        false,
                    )
                    .await;
                });
            }
        }
    });
}
