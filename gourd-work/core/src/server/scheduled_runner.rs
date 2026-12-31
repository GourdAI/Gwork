//! scheduled_runner — Executes a scheduled task as a full agent run.
//!
//! Called by the scheduler tick and by /web/chat/scheduled/trigger. Runs the task's
//! effective prompt against the runtime session, captures the final answer,
//! detects [GOAL_ACHIEVED], and records the result.

use std::sync::Arc;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::AppState;
use crate::llm::ChatMessage;
use crate::protocol::Frame;
use crate::react::{ReActAgent, ReActConfig};
use crate::scheduled_task::ScheduledTask;

/// `running` 的兜底复位：本函数有「未配模型 / 提前 return / 正常结束 / 中途 panic」
/// 多条出口，正常出口由 `record_run` 清标记；其余出口（尤其是 panic —— tokio 在
/// spawn 边界吞掉 panic，`execute_scheduled_task` 之后的代码一行都不会跑）靠这个守卫兜。
/// 漏复位的后果：任务此后每次 `try_start` 都被拒（看着像「定时任务再也不跑了」），
/// 右栏「运行记录」永久停在「运行中」占位卡上。
struct RunningGuard {
    sched: Arc<crate::scheduled_task::ScheduledScheduler>,
    task_id: String,
    armed: bool,
}

impl RunningGuard {
    fn new(sched: Arc<crate::scheduled_task::ScheduledScheduler>, task_id: String) -> Self {
        Self {
            sched,
            task_id,
            armed: true,
        }
    }

    /// 正常出口已经由 `record_run` 清过标记 —— 解除守卫。
    ///
    /// 必须解除而不是「再清一次」：Drop 里的清理是 spawn 出去的异步任务，若此刻下一次
    /// 调度刚好 `try_start` 成功，晚到的清理会把新一轮的 `running` 抹掉，从而放进第二次
    /// 并发执行。
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        // Drop 里不能 await：把清理丢回运行时。拿不到运行时（进程正在关闭）就放弃，
        // 那时任务本来也不会再被调度。
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let sched = self.sched.clone();
            let task_id = self.task_id.clone();
            handle.spawn(async move {
                sched.clear_running(&task_id).await;
            });
        }
    }
}

/// Execute one iteration of a scheduled task.
///
/// `claimed = true`：调用方（`/web/chat/scheduled/trigger`）已经在 HTTP 处理器里
/// `try_start` 占住运行态，这里不再重复占位。
///
/// 【codereview 2026-12-17】WHY 要有这个参数：`trigger` 把执行体 spawn 出去就立刻回
/// 200，界面收到 200 会**马上**拉一次 `/scheduled/history`。若占位只发生在 spawn 出来的
/// 执行体里（晚一步才轮到它跑），那次查询就可能拿到 `running=false` → 右栏「运行中」
/// 占位卡不出现，而且界面见 running=false 就停掉轮询，用户点了「手动触发」右栏一动
/// 不动。在处理器里同步占位后，200 返回那一刻 running 已经是 true。
pub async fn execute_scheduled_task(
    state: Arc<AppState>,
    task_id: String,
    task: ScheduledTask,
    claimed: bool,
) {
    // Prevent re-entrancy
    if !claimed && !state.scheduled_scheduler.try_start(&task_id).await {
        return;
    }
    let mut running_guard = RunningGuard::new(state.scheduled_scheduler.clone(), task_id.clone());

    // 【2026-12-16 运行记录】一次执行 = 右侧栏「运行记录」里的一条。runId 开跑前就定下来，
    // 「未配模型 / 正常结束 / 中断」三条出口都落同一个 `runs/<runId>.json`，
    // 界面点开任一条都能看到这一次到底跑了什么。
    let run_id = format!("scheduled-{}", &uuid::Uuid::new_v4().to_string()[..8]);
    let started_at = chrono::Utc::now().to_rfc3339();
    let run_started = std::time::Instant::now();

    // Resolve runtime session
    let session_id = match state.scheduled_scheduler.runtime_session_id(&task_id).await {
        Some(sid) => sid,
        None => {
            return;
        }
    };

    /* 【2026-12-18 修复 · 用户报障「定时任务怎么在对话里面，我都选了工作空间」】
    任务在表单里选的工作空间（`task.workspace`）此前**只写不读**：scheduled_api.rs 把它
    存进 ScheduledTask，但 scheduled_runner 里没有任何消费点。于是执行会话（`work-xxxxxxxx`）
    永远不调用 `SessionRoots::bind`：
      · `store_for` 落到全局区 → 会话文件写在 `~/.gwork/sessions/` 而不是所选项目的
        `.gwork/sessions/`；
      · `/web/chat/sessions` 的全局视图按 `bound_root(id).is_none()` 过滤、给
        `projectRoot` 回空 → 前端 `buildSidebar` 把它归进「对话」（无项目会话）而不是
        「工作空间」分组；
      · 下面 `resolve_run_workspace` 拿不到绑定，工具实际跑在内核默认工作区而非用户
        选的项目里。

    ⚠ 【code review P0 · 必须先判归属再绑】
    `SessionRoots::bind` 只保证「已绑过不覆盖」，**不保证「会话还没有任何落盘内容」**。
    而 `runtime_session_id` 是任务**首次执行时**生成并持久化的 —— 本修复上线前跑过的
    老任务，会话早已在**全局区**写过 messages/stream。此时若无条件 bind：
      · `store_for` 从此指向新根 → 新帧写进项目目录，旧历史留在全局目录；
      · `store.to_chat_messages` 读的是新根下的空 store → 上下文凭空丢一截；
      · 更糟：`chat_sessions` 全局视图按 `bound_root(id).is_none()` 把它过滤掉，项目
        视图又只列项目目录 → **该会话在两个视图里都不出现，侧栏里彻底消失**。
    这正是 server/mod.rs `bind_session_cwd` 注释里记录的那个错位态（实测曾有 11 个会话
    处于该态），不能换个入口再犯一次。
    故这里复用**同一道守卫** `session_has_owner`（已绑定 **或** 任一已知位置有内容
    都算已有归属）：已有归属 → 保持原样不绑；真正首次落盘 → 才绑。 */
    if let Some(ws) = task
        .workspace
        .as_deref()
        .map(str::trim)
        .filter(|w| !w.is_empty())
    {
        // 必须是**已存在的绝对目录**才绑：与 bind_session_cwd 同一口径。绑到一个不存在的
        // 路径会让 `store_for` 返回一个空目录的 store，本次执行的历史/上下文全部写进
        // 一个永远读不回来的地方。
        let path = std::path::Path::new(ws);
        if !(path.is_absolute() && path.is_dir()) {
            tracing::warn!(
                task_id = %task_id,
                workspace = %ws,
                "scheduled task workspace is not an existing absolute directory; running in the kernel default workspace"
            );
        } else if super::session_has_owner(&state, &session_id) {
            // 已有归属：不得改绑。绑定指向别处时如实记一条（用户能据此判断「这个老任务
            // 的执行会话仍在原处」，而不是以为没生效）。
            let bound = state.session_roots.bound_root(&session_id);
            if bound.as_deref() != Some(ws) {
                tracing::warn!(
                    task_id = %task_id,
                    session_id = %session_id,
                    existing = ?bound,
                    requested = %ws,
                    "scheduled session already has an owner; keeping the existing binding instead of rebinding"
                );
            }
        } else {
            state.session_roots.bind(&session_id, ws);
        }
    }

    // Resolve model
    let settings = state.settings.read().await.clone();
    let model = task
        .model_name
        .as_ref()
        .and_then(|n| settings.get_model(n).cloned())
        .or_else(|| settings.default_model_config().cloned());
    let Some(model) = model else {
        // 没模型 = 一次失败的执行：以前只写一句 "No model configured" 进 lastResult，
        // 界面上「运行记录」里连这次执行都不存在（用户只看到「上次: 刚刚」却什么都没发生）。
        state
            .scheduled_scheduler
            .record_run(
                &task_id,
                crate::scheduled_task::ScheduledRunOutcome {
                    run_id,
                    status: "error".into(),
                    stop_reason: "ERROR".into(),
                    prompt: crate::scheduled_task::ScheduledScheduler::build_effective_prompt(
                        &task,
                    ),
                    answer: String::new(),
                    summary: "No model configured".into(),
                    goal_achieved: false,
                    started_at,
                    duration_ms: run_started.elapsed().as_millis() as i64,
                    session_id,
                    model_name: task.model_name.clone(),
                    error: Some("No model configured".into()),
                    steps: Vec::new(),
                },
            )
            .await;
        running_guard.disarm(); // record_run 已清 running
        return;
    };

    let access_mode = task.access_mode.clone().unwrap_or_else(|| "full".into());
    let prompt = crate::scheduled_task::ScheduledScheduler::build_effective_prompt(&task);
    /* 附件（2026-12-17）：任务自带的附件必须真的进这一轮 —— 此前 ScheduledTask 存了
    `attachment_paths` 却没有任何消费点，用户在定时任务表单里挂了文件，运行时模型
    完全不知道有这回事。与交互路径 `/web/chat/input` 同口径：
    · 图片 → 内联 data URL（多模态）；
    · 其它文件 → `[附件: uploads/<name>]` 文本前缀，让模型能按路径读。
    任务目录（`.gwork/scheduled/<taskId>/`）就是这份附件的根，与 HTTP 层落盘处一致。 */
    let scheduled_dir = state.scheduled_scheduler.scheduled_dir_pub(&task_id);
    let (file_refs, image_urls) = task_attachment_inputs(&task, &scheduled_dir);
    let attach_prefix = file_refs
        .iter()
        .map(|n| format!("[附件: {}]", n))
        .collect::<Vec<_>>()
        .join("\n");
    /* 【codereview 2026-12-17 · P1】附件前缀的挂法必须由**同一次解析结果**决定。
    旧实现用 `DirectSubagent::split()`（只看形态）决定「不前置，交给 with_prefix 挂」，
    而真正挂前缀的是 `parse()`（还要查花名册、要求 enabled）。指令以未注册/已停用的
    `/name` 开头时（普通词、路径、任意斜杠文本），`split` 为真而 `parse` 返回 None ——
    前缀两头都没挂上，附件**整段静默消失**，只有运行时才暴露。
    统一成：解析一次，`Some` → 前缀交给 `with_prefix`（保住行首 /agent）；
    `None` → 前缀直接前置到 prompt。
    `run_workspace` 在这里**一次算好**（后面 ReActConfig 直接拿走，不再重复解析），
    因此解析必须发生在它被 config 拿走之前 —— 下面的形状锁测试钉的就是这一点。 */
    let run_workspace = super::resolve_run_workspace(
        state.session_roots.bound_root(&session_id).as_deref(),
        &state.workspace,
    );
    let direct_subagent = crate::react::DirectSubagent::parse(&prompt, &run_workspace)
        .map(|request| request.with_prefix(&attach_prefix));
    /* 行首 /name 形态成立但解析不到（未注册 / 已停用）：这条指令会原样当普通提示词跑，
    与交互路径 `chat_input` 的 `unresolvedAgent` 同型。定时任务没有响应体可回，唯一
    可观测的落点就是这条日志 —— 否则「指令里明明写了 @x，实际一次都没委派」在服务端
    侧完全没有痕迹。 */
    if direct_subagent.is_none() {
        if let Some(name) =
            crate::react::DirectSubagent::unroutable_mention(&prompt, &run_workspace)
        {
            tracing::warn!(
                task_id = %task_id,
                session_id = %session_id,
                agent = %name,
                "scheduled prompt starts with a /agent that cannot be resolved in the run workspace; running it as an ordinary prompt"
            );
        }
    }
    let prompt = if direct_subagent.is_some() || attach_prefix.is_empty() {
        prompt
    } else {
        format!("{}\n{}", attach_prefix, prompt)
    };

    // The session's authoritative seq counter. Resolved before the first frame is
    // built, because every frame this function hands to `persist_frame` directly
    // (bypassing the forwarder) must be numbered here.
    let seq_counter = state.seq_for(&session_id).await;

    // Emit a user_input frame so the frontend renders the scheduled task's prompt bubble.
    //
    // Stamped from the session counter **before** it is persisted: this frame goes
    // straight to `persist_frame` rather than through the forwarder below, so it
    // would otherwise land in the stream file with no `eventSeq` at all — the same
    // hole that hid `hitl` / `question` / `agent_start` / `agent_end` from
    // cursor-scoped replay (`session/mod.rs` drops a frame whose seq is `None` in
    // both `After` and `Rounds{before_seq}` modes). A scheduled prompt bubble would then
    // survive a page refresh but disappear on "load earlier" and on reconnect.
    let user_frame = super::stamp_seq(
        &seq_counter,
        // root 随帧下发：桌面端 app-streaming.js 用它把这条执行记录登记到任务所属工作空间
        // 的侧栏分组（见 Frame::user_input_in）。绑定在上面的 `session_roots.bind` 里
        // 已建立，这里读回的是同一份权威值，不重复解析 task.workspace。
        Frame::user_input_in(
            &session_id,
            &prompt,
            "scheduled",
            state.session_roots.bound_root(&session_id).as_deref(),
        ),
    );
    super::persist_frame(&state, &session_id, &user_frame).await;
    super::broadcast_frame(&state, &session_id, user_frame).await;

    // Resolve the store and probe "first appearance in the sidebar" BEFORE the
    // append: the list only carries sessions that already have a USER line, so
    // this is exactly the moment a new row appears — same predicate the
    // interactive `/web/chat/input` path uses.
    let store = super::store_for(&state, &session_id);
    let is_new_session = !store.has_user_message(&session_id);

    // Persist the user message (ownership-routed)
    let _ = store.append_message(
        &session_id,
        &crate::session::StoredMessage {
            role: "USER".into(),
            content: prompt.clone(),
            blocks: Some(vec![serde_json::json!({
                "@type": "com.gourdai.ai.chat.content.TextBlock",
                "text": prompt,
            })]),
            text: None,
            created_at: chrono::Utc::now().timestamp_millis(),
            // 附件按路径计数（与交互路径同口径）：字节读不回来时也如实记「挂了几个」。
            metadata: Some(serde_json::json!({
                "source": "scheduled",
                "taskId": task_id,
                "images": image_urls.len(),
                "files": file_refs.clone(),
            })),
        },
    );
    // A scheduled task's first tick creates the runtime session's first USER line
    // without passing through `/web/chat/input`, so the Created hint must be
    // emitted here too — otherwise a task created on the PC (and whose first run
    // was triggered by the scheduler) never shows up in the mobile sidebar.
    if is_new_session {
        super::broadcast_session_list_changed(
            &state,
            super::SessionListReason::Created,
            &session_id,
        )
        .await;
    }

    // Build history
    //
    // 【2026-12-24 用户报障 · P0】定时任务每轮**只带上一轮**，不再回放整个运行时会话。
    //
    // WHY: `runtime_session_id` 是任务**首次**执行时生成并持久化的，同一 taskId 的历次执行
    // 全部追加进同一个会话文件；而旧实现每轮都 `store.to_chat_messages(session, window)`
    // （默认 window=30 ≈ 最近 15 轮的完整问答）再叠加一条「上次答复」注记 —— 也就是说喂给
    // 模型的是**该任务此前所有轮次**。跑上几个月后：token 成本线性膨胀、早期轮次的结论
    // 互相矛盾，模型跟着最旧那批结论走，主任务目标漂移。
    //
    // 用户口径：「应该是携带上一轮的结果信息然后再处理，这个和对话任务还不一样，不然定时
    // 任务执行个几个月，主任务目标就漂移了吧」。
    //
    // 落盘口径**不变**：会话里照旧追加 USER/ASSISTANT（运行记录、侧栏、回放全部照旧），
    // 收窄的只是**喂给模型的那一份**。交互路径（`/web/chat/input` → `run_react_session`）
    // 一行未动，仍按 `history_window_size` 回放整个会话。
    //
    // ⚠ 上下文里从此**没有 ASSISTANT 消息**（只有 user 角色的引擎注记 + 本轮指令）：这反而
    // 消掉了 DeepSeek thinking mode 的一个老坑 —— 带 tools 的请求里出现缺 `reasoning_content`
    // 的 assistant 消息会被官方判 400（见 `session::stored_reasoning` 的 WHY）。
    let start_seq = seq_counter.load(std::sync::atomic::Ordering::SeqCst);
    let mut history: Vec<ChatMessage> = Vec::new();
    if let Some(prev) = state
        .scheduled_scheduler
        .previous_run_detail(&task_id)
        .await
    {
        history.push(ChatMessage::user(scheduled_carry_over_note(&prev)));
    }
    // 本轮指令排在注记**之后**：注记是 user 角色的引擎文本，排在最后会被模型当成本轮要
    // 回答的问题（与交互路径「输入在边界注记之前」的次序同向）。
    history.push(ChatMessage::user(prompt.clone()));
    // 会话上下文窗口（任务级覆盖 → per-session 覆盖 → 全局默认）。技能清单预算按它算，
    // 所以必须在拼 system prompt 之前取到（原先在拼完之后才算，见下方原位置）。
    /* 【codereview 2026-12-17 · P1】任务级 `context_length` 此前**只落盘、没人读**：
    表单能选、列表卡片显示 tag、add/update 都校验并写盘，但运行器这里只取
    `store.read_context(session).context_length`（会话级）→ 用户在任务里选「512K」，
    运行时仍按会话/全局的 256K 跑（技能清单预算、压缩阈值全部按旧值）。
    优先级与 `model_name` / `thinking_depth` 一致：任务级显式设置 > 会话级 > 全局。 */
    let context_length = task
        .context_length
        .or_else(|| store.read_context(&session_id).context_length)
        .unwrap_or(settings.general.context_length);
    // ── 技能清单（2026-12-15）──
    // 【用户报障「定时任务创建面板要和输入框一样能选技能/连接器」】交互聊天一直会把
    // 技能清单（受连接器选集约束）拼进 system prompt，定时任务这条路径从来没拼过 ——
    // 于是输入框里选技能有效、定时任务里选同样的技能等于白选（模型根本不知道有这些技能）。
    // 这里按交互路径同口径补上：清单预算吃 per-session context，连接器选集吃任务自带的
    // `mcp_servers`。
    //
    // 【codereview 2026-12-15】连接器「轴」必须与工具门**逐字同义**（mod.rs 对交互路径的
    // 硬要求：清单与工具门不得对「这次能用哪些连接器」各说各话）。
    //
    // 【2026-12-23 用户报障 · P0】「创建定时任务时一个连接器都没选，执行时却把所有已启用
    // 连接器全开」—— 旧口径把「任务没带选集（`None`）」当成「放行全部已启用连接器」。
    // 这与连接器选择器的产品语义直接冲突（app-connector-picker.js 文件头：「只有勾了才生效」
    // 「不选 = 本会话没有任何连接器」），交互路径早就是 `unwrap_or_default()`（见 mod.rs
    // chat 门控），只有这条路径还留着「未设置 = 全开」。
    //   · 任务带了选集（`Some(names)`）→ 只放行这些；
    //   · 任务没带选集（`None`，历史任务 / 没传该字段的客户端）→ **一个都不放行**（fail-closed）。
    // 两条轴（技能清单 / 工具门）都吃同一个 `connector_axis`，因此不可能再各说各话。
    let project_root = super::project_root_of(&store.session_dir_pub(&session_id));
    let connector_axis: std::collections::HashSet<String> = task
        .mcp_servers
        .clone()
        .unwrap_or_default()
        .into_iter()
        .collect();
    let budget_fraction = settings.general.skill_listing_budget_fraction;
    let max_desc = settings.general.skill_listing_max_desc_chars as usize;
    let skills_summary = match &project_root {
        Some(root) => crate::skills::SkillRegistry::with_workspace(root)
            .with_connectors(Some(connector_axis.clone()))
            .prompt_summary_with_budget(Some(context_length), budget_fraction, max_desc),
        None => crate::skills::SkillRegistry::new()
            .with_connectors(Some(connector_axis.clone()))
            .prompt_summary_with_budget(Some(context_length), budget_fraction, max_desc),
    };
    let system = crate::react::prompt::build_system_prompt(
        &settings,
        &run_workspace.to_string_lossy(),
        // 契约 §1.2：规则 5 条件注入（scheduled 任务与交互 run 同一判定源）。
        crate::react::prompt::ask_user_visible(&settings.permission),
    ) + &crate::react::prompt::scratch_dir_rule(&crate::session::run_scratch_dir(
        // 定时任务是真实会话，临时文件进它自己的存储目录，收尾时与交互路径同一处清理。
        Some(&store.session_dir_pub(&session_id)),
        &run_workspace,
        &run_id,
    ))
        + &skills_summary
        + &crate::react::prompt::build_agent_roster(&state.workspace, &settings.permission);
    history.insert(0, ChatMessage::system(system));

    // Frame channel → broadcast + persist.
    //
    // Same single authoritative numbering point as the interactive run's forwarder
    // (see the long comment in `run_react_session`): every frame is re-stamped here
    // so tool-direct frames (`hitl`, `question`, `agent_start`, `agent_end`) get an
    // `eventSeq` instead of being dropped by cursor-scoped replay, and forwarded
    // sub-agent frames lose their own `start_seq: 0` numbering instead of rewinding
    // this session's sequence.
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Frame>();
    let state_fwd = state.clone();
    let sid_fwd = session_id.clone();
    let counter_fwd = seq_counter.clone();
    let fwd = tokio::spawn(async move {
        while let Some(frame) = frame_rx.recv().await {
            // Same single authoritative numbering point as the interactive run:
            // `relay_frame` stamps and persists as one step so their order cannot
            // drift. See the long comment in `run_react_session`.
            //
            // The store is resolved per frame rather than hoisted, matching what
            // `persist_frame` did internally before: session ownership can be
            // established while a run is already streaming, and a store captured at
            // spawn time would then keep writing to the wrong root.
            let frame = super::relay_frame(
                &counter_fwd,
                &super::store_for(&state_fwd, &sid_fwd),
                &sid_fwd,
                frame,
            );
            super::broadcast_frame(&state_fwd, &sid_fwd, frame).await;
        }
    });

    let session_dir = store.session_dir_pub(&session_id);
    let usage_seed = crate::session_usage::sum_usage(&session_dir.join(format!(
        "{}.stream.ndjson",
        crate::session::sanitize_id(&session_id)
    )));
    // context_length 已在拼 system prompt 之前取（技能清单预算要用），此处不再重取。
    // Same bound-project resolution as the interactive spawner
    // (`run_react_session`). A scheduled scheduled run on a session bound to an
    // external project must (a) run its tools in that project and (b) tell the
    // shared ChangeLedger the same root — otherwise the ledger keeps the
    // interactive run's registration and records before/after in a tree the
    // scheduled tools never wrote to, producing empty change cards.
    // `run_workspace` 已在上方解析 /agent 时算好，这里只登记给 ChangeLedger。
    state
        .change_ledger
        .register_run_root(&session_id, &run_workspace);
    /* 定时任务的指令区与聊天输入框共用同一个 `/` 补全：选中子代理会把 "/name " 写到
    指令行首。这条路径原先只调 `agent.run(...)`，于是行首的 /name 被当成普通提示词
    整串发给主代理 —— 界面上明明选了子代理，实际一次都没委派（与交互路径
    `chat_input` 里 `DirectSubagent::parse` 缺失时的表现同型）。这里按交互路径同口径
    解析：只认【行首】、已注册、已启用的代理，其余一律当文本（prose / 邮箱 / `/skill`）。
    【codereview 2026-12-17】解析已在上方完成（附件前缀的挂法取决于解析结果），
    这里直接复用那一份结果 —— 解析两次会让「谁决定前缀」与「谁真的委派」重新分叉。 */
    /* 工具门（2026-12-17 与聊天输入框对齐，2026-12-23 连接器改 fail-closed）：
    · 连接器选集 —— 任务自带选集时只放行这些；**没带选集（历史任务 / 没传该字段）也按
      「一个都不放行」处理**（与上方 `connector_axis` 同一份集合，见那里的报障说明）。
      旧实现这里返回 `gate: None` = 放行全部已启用连接器，正是「创建时没选、执行时全开」
      的根因。
    · 电脑控制 —— 只有用户在定时任务表单里显式打开（并过了风险确认）才交出键鼠；
      缺省 / false 一律不给（`ToolGate::from_permission` 本来就是关的，这里只是把
      任务级开关折进去）。任务跑在没人看着的时段，默认必须安全。
    · gate 必须**始终存在**：definitions（可见）与 execute（执行）共用同一个实例，
      才不会出现「模型看得见却调不动 / 调得动却看不见」的错配；顺带让全局
      `disallowedTools` 在这条路径上也真正生效（`gate: None` 时它是被绕过的）。 */
    let computer_allowed = task.computer_use.unwrap_or(false);
    let gate = Some(std::sync::Arc::new(
        crate::tools::ToolGate::from_permission(&settings.permission)
            .with_computer(computer_allowed)
            .with_mcp_servers(Some(connector_axis.clone())),
    ));
    let config = ReActConfig {
        access_override: None,
        session_id: session_id.clone(),
        workspace: run_workspace,
        // Scheduled sessions are real sessions with their own storage; route
        // per-session artefacts there just like an interactive run does.
        root_session_dir: Some(session_dir.clone()),
        // clone 而非移动：临时目录守卫还要用它（见下方 `RunScratchGuard::arm`）。
        session_dir: Some(session_dir.clone()),
        model: model.clone(),
        settings: settings.clone(),
        access_mode,
        max_turns: settings.general.max_turns,
        // runId 还要用于「运行记录」落盘，这里 clone 一份给 ReAct（config 拿走所有权）
        run_id: run_id.clone(),
        steer_runs: None,
        start_seq,
        hitl_approved: true, // scheduled tasks run without approval gates
        gate,
        change_ledger: Some(state.change_ledger.clone()),
        // Scheduled tasks are top-level runs.
        subagent_depth: 0,
        root_session_id: session_id.clone(),
        // A scheduled task carries its own thinking level (`scheduled_task.thinking_depth`),
        // set when the automation was created rather than per session.
        thinking: task.thinking_depth.clone(),
        context_length,
        turn_start_ms: chrono::Utc::now().timestamp_millis(),
        usage_seed,
        // A scheduled scheduled task has no `/compact` entry point.
        force_compact: false,
        compact_focus: None,
        resume_calibration: false,
    };
    let agent = ReActAgent::new(state.registry.clone());
    // 与交互路径同一条守卫：await 之后的删除调用覆盖不了 panic，而定时任务的
    // 执行体是 spawn 出去的，panic 在边界被吞掉，目录就会一直留在会话存储里。
    let mut scratch_guard = crate::session::RunScratchGuard::arm(
        config.session_dir.as_deref(),
        &config.workspace,
        &config.run_id,
    );
    let cancel = CancellationToken::new();
    // 图片附件作为多模态输入挂在本轮 user 消息上（与交互路径同口径）。
    let history = if image_urls.is_empty() {
        history
    } else {
        let mut out = history;
        out.push(ChatMessage::user_with_images(
            "（本轮定时任务附带的图片附件）",
            image_urls.clone(),
        ));
        out
    };
    let result = agent
        .run_with_direct_subagent(&config, history, frame_tx, cancel, direct_subagent)
        .await;

    /* 电脑控制收尾（与交互路径 `run_react_session` 同款兜底）：
    `left_mouse_down` 会让真实鼠标键跨 tool_call 保持按下，模型漏掉配对的 up /
    任务报错结束时，用户鼠标会一直处于按下状态（拖任何东西都变成拖拽）。
    定时任务几乎总是在没人看着时跑完，这个兜底比交互路径更必要。
    只在 `computer_allowed` 为真时执行：没开过电脑控制的 run 里没有任何工具能按住
    东西，而对用户的真实键盘注入一次 keyup 是有副作用的。 */
    if computer_allowed {
        crate::computer::imp::release_all().await;
    }

    // Advance the counter, never rewind it — see the matching comment in
    // `run_react_session`. `result.next_seq` counts only ReAct's own frames and is
    // blind to the forwarded sub-agent frames the forwarder above already numbered
    // out of this same counter, so a bare `store` would rewind it.
    super::advance_counter(&seq_counter, result.next_seq);
    drop(fwd);

    let answer = result.final_answer.clone();
    if !answer.is_empty() {
        // 【2026-12-08 code review P2 修复】定时任务会话同样落盘工具轨迹。
        //
        // WHY: `metadata.toolTrace` 是跨轮唯一留存的工具证据（`to_chat_messages` 会丢掉
        // 全部 tool_calls 与 tool 结果）。交互式 `run_react_session` 已写入本字段，
        // 而这里没写 —— 于是**每一条定时任务会话**的下一轮都拿不到轨迹，历史里只剩
        // 一句「已完成」，正是「多轮之后零工具却宣称完成」的结构性成因。定时任务反复
        // 在同一个会话里跑（同一 taskId），受此影响最重。
        let tool_trace = crate::session::build_tool_trace(&result.messages);
        // 【2026-12 DeepSeek】末轮 CoT 同样落盘（与交互式 `run_react_session` 同口径）。
        //
        // WHY: 官方 thinking mode 要求带 tools 的请求回传**所有先前轮次**的
        // `reasoning_content`，缺一条就 400；跨轮历史由 `to_chat_messages` 从这些行
        // 重建。定时任务反复在同一会话里跑（同一 taskId），漏写这一处等于该会话从第二
        // 轮起每次都被官方拒——与交互式路径漏写 `toolTrace` 是同一类结构性缺口。
        let mut metadata = serde_json::json!({
            "source": "scheduled",
            "taskId": task_id,
            "toolTrace": tool_trace,
        });
        if let Some(reasoning) = result.final_reasoning.as_deref().filter(|r| !r.is_empty()) {
            metadata["reasoningContent"] = serde_json::json!(reasoning);
        }
        // 【2026-12 DeepSeek】与交互式路径同一口径：内核代写的提示行必须打标，
        // 否则下一轮重放时它是一条必然缺 `reasoning_content` 的 assistant 消息
        // （带 tools 时官方 400 / 中转补空格占位 → 该轮零 CoT）。
        if super::assistant_row_is_engine_generated(&result) {
            metadata["engineGenerated"] = serde_json::json!(true);
        }
        let _ = store.append_message(
            &session_id,
            &crate::session::StoredMessage {
                role: "ASSISTANT".into(),
                // Dual-write (see StoredMessage docs): Java readers split
                // between `text` (getText) and `content` (messages endpoint).
                content: answer.clone(),
                text: Some(answer.clone()),
                blocks: None,
                created_at: chrono::Utc::now().timestamp_millis(),
                metadata: Some(metadata),
            },
        );
    }

    // Finish the change ledger run. Same `clean` rule as the interactive path:
    // a scheduled task that completed or suspended wraps up READY; one that was
    // cancelled, hit the turn ceiling or errored wraps up INCOMPLETE so the UI
    // can warn that the last writes may be untracked.
    let clean = matches!(
        result.stop_reason,
        crate::react::StopReason::Completed
            | crate::react::StopReason::SuspendedQuestion
            | crate::react::StopReason::SuspendedHitl
    );
    // 与交互路径同一处清理：定时任务的一次性文件同样进会话私有目录，收尾即删。
    // 定时任务没有挂起恢复（问用户 / HITL 在这条路径上不会续跑同一段），所以
    // 任何停机原因都是这次运行的终点。
    scratch_guard.finish();

    if let Some(summary) = state
        .change_ledger
        .finish(&session_id, &config.run_id, clean)
    {
        // Scheduled runs have no live UI stream in the common case (they are scheduled
        // headless), but the frame is still persisted so the session's history
        // shows the change card on replay — the frontend's replay path consumes
        // `file_changes` through the same handler.
        let frame = crate::protocol::Frame::file_changes(&session_id, &config.run_id, summary)
            .seq(seq_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        crate::server::persist_frame(&state, &session_id, &frame).await;
        crate::server::broadcast_frame(&state, &session_id, frame).await;
    }
    // Same orphan recovery as the interactive path: a killed scheduled run leaves a
    // ready=false manifest whose changes never got a final frame.
    for summary in state.change_ledger.finalize_orphans(&session_id) {
        let orphan_run = summary["runId"].as_str().unwrap_or("").to_string();
        if orphan_run.is_empty() {
            continue;
        }
        let frame = crate::protocol::Frame::file_changes(&session_id, &orphan_run, summary)
            .seq(seq_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        crate::server::persist_frame(&state, &session_id, &frame).await;
        crate::server::broadcast_frame(&state, &session_id, frame).await;
    }

    // Detect goal achievement
    let goal_achieved = answer.contains("[GOAL_ACHIEVED]");
    // 【2026-12-16 运行记录】把这一次执行落成「右侧栏运行记录」的一条：
    // 状态三档 / 耗时 / 工具步骤 / 生效指令 / 完整答复。此前这里只写一句 lastResult，
    // 界面无法按「每次执行」回看，只能把整个运行时会话当执行记录打开。
    let run_status = match result.stop_reason {
        crate::react::StopReason::Completed
        | crate::react::StopReason::SuspendedQuestion
        | crate::react::StopReason::SuspendedHitl => "completed",
        crate::react::StopReason::Error => "error",
        // Cancelled / MaxTurns：进程被杀、用户取消、轮次用尽 —— 都算「中断」
        _ => "interrupted",
    };
    let stop_reason_label = format!("{:?}", result.stop_reason);
    // 工具步骤：与跨轮工具记录同一抽取器（build_tool_trace），不另造一份口径。
    let steps = crate::session::build_tool_trace(&result.messages);
    state
        .scheduled_scheduler
        .record_run(
            &task_id,
            crate::scheduled_task::ScheduledRunOutcome {
                run_id,
                status: run_status.to_string(),
                stop_reason: stop_reason_label,
                prompt: prompt.clone(),
                answer: answer.clone(),
                summary: crate::scheduled_task::summarize_run_text(&answer),
                goal_achieved,
                started_at,
                duration_ms: run_started.elapsed().as_millis() as i64,
                session_id: session_id.clone(),
                model_name: Some(model.name.clone()),
                error: None,
                steps,
            },
        )
        .await;
    running_guard.disarm(); // record_run 已清 running

    // 任务收尾通知：定时任务几乎总是「用户没在看」时跑完的，这正是系统通知
    // 最大的价值场景。与交互 run 同一帧、同一口径（见 broadcast_task_finished）。
    super::broadcast_task_finished(
        &state,
        &session_id,
        &config.run_id,
        &result.stop_reason,
        &answer,
    )
    .await;
}

/// 任务自带附件 → 本轮输入（`file_refs` 走文本前缀，`image_urls` 走多模态）。
///
/// 与交互路径 `/web/chat/input` 的分类口径逐字一致：
/// · 声明为 image **且**扩展名在白名单 → 读成 data URL（超 8MB 读不回来就退化成
///   文本引用，绝不静默丢掉 —— 用户明确挂了这张图）；
/// · 其余一律作为 `[附件: uploads/<name>]` 文本引用，保留完整相对路径，模型才能
///   用 `read` 真的读到字节（只给文件名的话工作区里根本没有这个名字）。
fn task_attachment_inputs(
    task: &ScheduledTask,
    scheduled_dir: &std::path::Path,
) -> (Vec<String>, Vec<String>) {
    let paths = task.attachment_paths.clone().unwrap_or_default();
    let types = task.attachment_types.clone().unwrap_or_default();
    let mut file_refs: Vec<String> = Vec::new();
    let mut image_urls: Vec<String> = Vec::new();
    for (i, rel) in paths.iter().enumerate() {
        let declared = types.get(i).map(|s| s.as_str()).unwrap_or("file");
        let ext = crate::attachments::ext_of_name(rel);
        if declared == "image" && crate::attachments::is_image_attachment(&ext, "image") {
            match crate::attachments::read_image_data_url(scheduled_dir, rel) {
                Some(url) => image_urls.push(url),
                // 读不回来（超限 / 文件已被删）时退回文本引用，不能当它不存在。
                None => file_refs.push(rel.clone()),
            }
        } else {
            file_refs.push(rel.clone());
        }
    }
    (file_refs, image_urls)
}

/// 上一次执行结果的引擎注记（user 角色注入，与 `turn_boundary_note` 同一范式）。
///
/// 【2026-12-24】入参从 `(runId, answer)` 换成**整条 run 详情**（`previous_run_detail`）：
/// 改成「每轮只带上一轮」后，上下文里再没有其余轮次可以兜底，于是这一条必须自足 ——
/// 上一轮**中断/出错**时没有答复正文，光给一句空答复等于告诉模型「上次什么都没做」，
/// 模型无从知道「跑到哪一步断的、为什么断」。所以状态、错误原因、工具轨迹一并带上。
///
/// 工具轨迹用 `session::render_tool_trace` 渲染（与交互路径的 `tool_trace_summary`
/// 同一份实现），不再额外拼一段 `turn_boundary_note`：那条注记的作用是给「跨轮历史里的
/// 自述结论」打预防针，而这里已经没有任何 assistant 历史消息可被复述。
fn scheduled_carry_over_note(prev: &serde_json::Value) -> String {
    const MAX_CHARS: usize = 4000;
    let get = |key: &str| prev.get(key).and_then(|v| v.as_str()).unwrap_or("");
    let run_id = get("runId");
    let status = get("status");
    let stop_reason = get("stopReason");
    let error = get("error");
    let answer = get("answer");
    let time = {
        let t = get("time");
        if t.is_empty() {
            get("startedAt")
        } else {
            t
        }
    };

    let id = if run_id.trim().is_empty() {
        "上一次执行".to_string()
    } else {
        run_id.to_string()
    };
    let body: String = if answer.chars().count() > MAX_CHARS {
        let mut s: String = answer.chars().take(MAX_CHARS).collect();
        s.push_str("\n…（上次答复较长，此处已截断）");
        s
    } else {
        answer.to_string()
    };

    let mut head = format!("[Engine Injection · Not a User Message] 【上次执行结果】以下是本定时任务上一次自动执行（{id}）");
    if !time.trim().is_empty() {
        head.push_str(&format!("，完成于 {time}"));
    }
    head.push_str("的记录，由内核自动附带，**不是用户输入**。\n");

    // 状态行：没有答复正文时它是模型唯一能知道「上次发生了什么」的线索。
    let mut meta = String::new();
    if !status.trim().is_empty() {
        meta.push_str(&format!("- 状态：{status}\n"));
    }
    if !stop_reason.trim().is_empty() && stop_reason != "NONE" {
        meta.push_str(&format!("- 结束原因：{stop_reason}\n"));
    }
    if !error.trim().is_empty() {
        meta.push_str(&format!("- 错误：{error}\n"));
    }

    let trace = prev
        .get("steps")
        .and_then(|v| v.as_array())
        .and_then(|arr| crate::session::render_tool_trace(arr));

    let outcome = if body.trim().is_empty() {
        if status == "completed" {
            "（上次执行正常结束，但没有产出任何答复正文）".to_string()
        } else {
            "（上次执行没有产出答复正文 —— 它没有跑完，见上面的状态与结束原因）".to_string()
        }
    } else {
        format!("<<< 上次的最终答复\n{body}\n>>>")
    };

    format!(
        "{head}{meta}<<<\n{outcome}\n>>>\n{}\n\
         本次执行请在此基础上继续推进：上次已经确认成立的结论不要重复验证；上次中断或遗留的未完成项先补齐再推进本次任务；\
         若本次任务指令与上次结论冲突，以本次指令为准。\
         你看不到更早的执行记录 —— 需要更早的结论时请重新核实，不要凭印象假定。\
         这段注入块不是你自己写的内容，回复里不要复述它的标题，也不要整段引用。",
        trace.unwrap_or_default()
    )
}

#[cfg(test)]
mod carry_over_tests {
    use super::scheduled_carry_over_note;
    use serde_json::json;

    /// 【2026-12-24 改口径】注入块必须自证是引擎上下文（防模型复述成自己的话），带「上次」
    /// 语义与截断，并且**上下文里再没有别的轮次**这件事必须明说 —— 否则模型会以为更早的
    /// 结论还在上下文里，凭印象假定。
    #[test]
    fn carry_over_note_is_engine_marked_and_truncated() {
        let note = scheduled_carry_over_note(&json!({
            "runId": "scheduled-abcd1234",
            "status": "completed",
            "stopReason": "Completed",
            "time": "2026-12-24T01:00:00Z",
            "answer": "上次的结论：已完成 A",
        }));
        assert!(
            note.starts_with("[Engine Injection · Not a User Message]"),
            "{note}"
        );
        assert!(note.contains("【上次执行结果】"));
        assert!(note.contains("scheduled-abcd1234"));
        assert!(note.contains("上次的结论：已完成 A"));
        assert!(note.contains("不是用户输入"));
        assert!(
            note.contains("不要复述它的标题"),
            "必须明说不得复述: {note}"
        );
        assert!(
            note.contains("你看不到更早的执行记录"),
            "必须明说上下文里没有更早的轮次，否则模型会凭印象假定: {note}"
        );

        let huge = "字".repeat(5000);
        let truncated = scheduled_carry_over_note(&json!({
            "runId": "",
            "status": "completed",
            "answer": huge,
        }));
        assert!(
            truncated.contains("此处已截断"),
            "超长答复必须截断而不是整段塞进上下文"
        );
        // 注入块体积必须有界：答复正文上限 4000 字 + 固定说明文案
        assert!(
            truncated.chars().count() < 4700,
            "注入块体积必须有界: {}",
            truncated.chars().count()
        );
        assert!(truncated.contains("上一次执行"), "空 runId 要有兜底文案");
    }

    /// 【2026-12-24 P0】上一轮**中断/出错**（没有答复正文）时，注入块必须如实交代
    /// 状态 / 错误 / 工具轨迹 —— 改成「只带上一轮」后，再没有其余轮次能兜底，光给一句
    /// 空答复等于告诉模型「上次什么都没做」，模型无从知道跑到哪一步断的、为什么断。
    #[test]
    fn carry_over_note_reports_an_interrupted_previous_run() {
        let note = scheduled_carry_over_note(&json!({
            "runId": "scheduled-deadbeef",
            "status": "interrupted",
            "stopReason": "MaxTurns",
            "error": "轮次用尽",
            "answer": "",
            "steps": [
                { "tool": "bash", "ok": true, "summary": "cargo test 通过" },
                { "tool": "read", "ok": false, "summary": "文件不存在" },
            ],
        }));
        assert!(note.contains("interrupted"), "必须带状态: {note}");
        assert!(note.contains("MaxTurns"), "必须带结束原因: {note}");
        assert!(note.contains("轮次用尽"), "必须带错误原因: {note}");
        assert!(
            note.contains("没有产出答复正文"),
            "空答复要说清是「没跑完」而不是「什么都没做」: {note}"
        );
        assert!(note.contains("bash（成功）"), "必须带工具轨迹: {note}");
        assert!(note.contains("read（失败）"), "必须带失败的工具: {note}");
        assert!(
            note.contains("【上一轮实际执行的工具记录】"),
            "工具轨迹必须走与交互路径同一份渲染: {note}"
        );
    }

    /// 首轮（任务从未执行过）不该有任何注入：调度器拿不到 `previous_run_detail` 就直接
    /// 跳过，这里钉的是「真给了空详情也不会崩，且不会谎报上次执行过」。
    #[test]
    fn carry_over_note_tolerates_a_sparse_detail() {
        let note = scheduled_carry_over_note(&json!({}));
        assert!(note.contains("上一次执行"), "缺字段也要有兜底文案: {note}");
        assert!(
            !note.contains("错误："),
            "没有错误字段就不该出现错误行: {note}"
        );
    }

    /// 定时任务指令行首的 `/agent` 必须真的走直调委派，而不是被当成普通提示词。
    ///
    /// WHY: 指令区与聊天输入框共用同一个 `/` 补全，选中子代理会把 `/name ` 写到行首。
    /// 这条路径原先只调 `agent.run(...)`（永远传 `None`），于是行首的 /name 整串进了
    /// 主代理的提示词 —— 界面上明明选了子代理，实际一次都没委派。`execute_scheduled_task`
    /// 需要完整 `AppState`，行为无法在单测里跑起来，所以这里钉源码接线：解析在
    /// `run_workspace` 被 config 拿走之前，且最终调用的是 `run_with_direct_subagent`。
    ///
    /// 探针在运行时拼接：`include_str!` 会把本测试自己也读进来，写成字面量会匹配到
    /// 断言自身而永远为真（仓库里 `both_forwarders_...` 已因同样的原因踩过）。
    #[test]
    fn scheduled_prompt_routes_a_leading_agent_mention_to_direct_delegation() {
        let src = include_str!("scheduled_runner.rs");
        let body = {
            let start = src
                .find("pub async fn execute_scheduled_task(")
                .expect("execute_scheduled_task missing");
            let end = src[start..]
                .find("#[cfg(test)]")
                .map(|i| start + i)
                .unwrap_or(src.len());
            &src[start..end]
        };
        let parse_call = format!("{}::parse(&prompt, &run_workspace)", "DirectSubagent");
        let run_call = format!(
            "{}(&config, history, frame_tx, cancel, direct_subagent)",
            "run_with_direct_subagent"
        );
        let plain_run = format!("agent.run(&config, history, frame_tx, cancel)");

        assert!(
            body.contains(&parse_call),
            "scheduled must parse a leading /agent from the task prompt before the workspace moves into config"
        );
        assert!(
            body.contains(&run_call),
            "scheduled must hand the parsed route to run_with_direct_subagent"
        );
        assert!(
            !body.contains(&plain_run),
            "agent.run(..) passes None and silently drops the selected sub-agent"
        );
        assert!(
            body.find(&parse_call).unwrap() < body.find("let config = ReActConfig {").unwrap(),
            "the parse needs run_workspace, which the ReActConfig literal takes ownership of"
        );
    }

    /// 定时任务的连接器门控必须 **fail-closed**：任务没带选集时一个连接器都不放行。
    ///
    /// WHY: 旧实现把「未设置（`None`）」当成「放行全部已启用连接器」（`gate: None`），
    /// 于是用户「创建定时任务时一个连接器都没选，执行时所有已启用连接器全被选中」。
    /// `execute_scheduled_task` 需要完整 `AppState`、跑不起来，所以这里钉源码接线：
    ///   · 连接器轴用 `unwrap_or_default()` 把未设置归一成空集；
    ///   · 工具门**始终**按这条轴收窄（`with_mcp_servers(Some(..))`），不再有「没选集就
    ///     不建 gate」的分支。
    /// 探针在运行时拼接 + 去空白：源码里是折行写法，且 `include_str!` 会把本测试自己也
    /// 读进来（写成字面量会匹配到断言自身而永远为真，见上面那条测试的说明）。
    #[test]
    fn scheduled_connector_gate_is_fail_closed() {
        let src = include_str!("scheduled_runner.rs");
        let body = {
            let start = src
                .find("pub async fn execute_scheduled_task(")
                .expect("execute_scheduled_task missing");
            let end = src[start..]
                .find("#[cfg(test)]")
                .map(|i| start + i)
                .unwrap_or(src.len());
            &src[start..end]
        };
        let compact: String = body.split_whitespace().collect();
        let axis = format!("{}.{}.clone().unwrap_or_default()", "task", "mcp_servers");
        let gate = format!(".with_mcp_servers(Some({}.clone()))", "connector_axis");
        let gate_some = format!("letgate=Some(std::sync::Arc::new(");

        assert!(
            compact.contains(&axis),
            "连接器轴必须把「未设置」归一成空集（fail-closed），否则没选连接器的任务会全开"
        );
        assert!(
            compact.contains(&gate),
            "工具门必须始终按连接器轴收窄（definitions 与 execute 共用同一个 gate）"
        );
        assert!(
            compact.contains(&gate_some),
            "gate 必须始终存在：否则全局 disallowedTools 在这条路径上被绕过"
        );
        assert!(
            !compact.contains("None=>None"),
            "不得再有「没选集就不建 gate（= 放行全部已启用连接器）」的分支"
        );
    }

    /// 【2026-12-24 用户报障 · P0】定时任务每轮**只带上一轮**，不得回放整个运行时会话。
    ///
    /// WHY: `runtime_session_id` 首次执行时生成并持久化，同一 taskId 的历次执行全部追加进
    /// 同一个会话文件。旧实现每轮 `store.to_chat_messages(session, window)`（默认 30 条 ≈
    /// 最近 15 轮完整问答）→ 跑几个月后 token 线性膨胀、早期结论互相矛盾，主任务目标漂移。
    ///
    /// `execute_scheduled_task` 需要完整 `AppState`、跑不起来，所以钉源码接线：
    ///   · 历史里**不得**再出现 `to_chat_messages` / `last_tool_trace`（会话级回放）；
    ///   · 必须走 `previous_run_detail`（严格最近一次，含状态/错误/工具轨迹）；
    ///   · 本轮指令必须排在注记**之后**（注记是 user 角色引擎文本，排在最后会被当成本轮要
    ///     回答的问题）。
    /// 探针在运行时拼接 + 去空白 + **先剥掉注释**（`include_str!` 会把本测试自己也读进来，
    /// 写成字面量会匹配到断言自身而永远为真；而不剥注释的话，`execute_scheduled_task` 顶部那段
    /// 解释 WHY 的注释里就带着 `to_chat_messages` 字样，反例锁会被注释误触发）。
    #[test]
    fn scheduled_history_carries_only_the_previous_run() {
        let src = include_str!("scheduled_runner.rs");
        let body = {
            let start = src
                .find("pub async fn execute_scheduled_task(")
                .expect("execute_scheduled_task missing");
            let end = src[start..]
                .find("#[cfg(test)]")
                .map(|i| start + i)
                .unwrap_or(src.len());
            &src[start..end]
        };
        // 剥掉 `//` 行注释与 `/* … */` 块注释，只留真实代码。
        let mut code = String::with_capacity(body.len());
        let mut rest = body;
        while let Some(open) = rest.find("/*") {
            code.push_str(&rest[..open]);
            match rest[open + 2..].find("*/") {
                Some(close) => rest = &rest[open + 2 + close + 2..],
                None => {
                    rest = "";
                    break;
                }
            }
        }
        code.push_str(rest);
        let code: String = code
            .lines()
            .map(|l| match l.find("//") {
                Some(i) => &l[..i],
                None => l,
            })
            .collect::<Vec<_>>()
            .join("\n");
        let compact: String = code.split_whitespace().collect();

        // 反例锁：会话级回放一旦回来就红。
        let replay_all = format!("{}.{}(", "store", "to_chat_messages");
        assert!(
            !compact.contains(&replay_all),
            "定时任务不得再回放整个运行时会话历史（那正是目标漂移的根因）"
        );
        let session_trace = format!("{}.{}(", "store", "last_tool_trace");
        assert!(
            !compact.contains(&session_trace),
            "会话级「最后一条 ASSISTANT 的工具轨迹」不得再用：它取的是窗口里最近一条，不是上一轮"
        );
        let legacy = format!("{}(&task_id)", "last_run_answer");
        assert!(
            !compact.contains(&legacy),
            "旧口径会跳过没有正文的中断轮回溯到更早一轮；只带上一轮时必须严格取最近一次"
        );

        // 正例锁：必须走 previous_run_detail，且注记排在本轮指令之前。
        let prev_detail = format!(
            "{}.{}(&task_id)",
            "scheduled_scheduler", "previous_run_detail"
        );
        assert!(
            compact.contains(&prev_detail),
            "必须走 previous_run_detail（严格最近一次，带状态/错误/工具轨迹）"
        );
        let note_push = "history.push(ChatMessage::user(scheduled_carry_over_note(&prev)))";
        let prompt_push = "history.push(ChatMessage::user(prompt.clone()))";
        let note_at = compact.find(note_push).expect("必须注入上一轮结果注记");
        let prompt_at = compact.find(prompt_push).expect("必须把本轮指令放进历史");
        assert!(
            note_at < prompt_at,
            "上一轮注记必须排在**本轮指令之前**：排在最后会被模型当成本轮要回答的问题"
        );
    }
}
