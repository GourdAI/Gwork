//! 官方模型源凭据与模型列表缓存：**只内存、不落盘、不进 WebView**。
//!
//! 桌面 Tauri 壳与 `server::serve` 跑在同一进程（见跨模块契约
//! `.gwork/PLAN-official-model-key.md` B 节）。壳登录成功后直接调用
//! [`set`] 把用户自己的普通 48 位模型 key 与一次性拉取的 `/v1/models`
//! 列表写入这里；登出调用 [`clear`]。core 不主动发网络请求，也不把这个
//! 结构体序列化到 `settings.json`、日志或任何 HTTP 响应体。
//!
//! 不变量：
//! - [`OfficialCredential`] **没有** `Serialize`/`Deserialize`，因此不能被
//!   `Json(...)`、`serde_json::to_string(&settings)` 之类的路径带出去；
//! - 这个模块不读写磁盘，`key` 只经 [`key`] 返回给同进程的
//!   `LlmClient::with_retries` 注入请求头；
//! - HTTP 端点只能使用 `is_ready` / `models` 与不含凭据的快照字段，
//!   且必须经过手工白名单构造响应（见 `server::official_api`）。
//!
//! ## 失效闭环（2026-11 codereview 补强）
//! 服务端可以在桌面进程毫不知情的情况下改变这把 key：用户删/禁用/重置
//! token、额度耗尽、管理员改状态、换账号登录、同账号重登。`LlmClient`
//! 拿到 401/403 时调 [`report_auth_failure`]，这里会：
//!   1. 把快照标记为 stale（**不清空**，避免当前 run 与 UI 抖动成「请先登录」）；
//!   2. 触发壳注册的 [`set_refresh_hook`] 回调，由壳异步强制重新取一次 key
//!      并 [`set`] 回来（core 自身绝不发网络请求）；
//!   3. 用 10 秒节流避免同一波重试风暴里 spawn 一堆重取任务。
//! 模型调用重试循环每次都会重读 [`key`]，重取成功后下一次 attempt 就用新
//! key 重建请求头，实现「当前 run 内自愈」。
//!
//! [`generation`] / [`set_if`] 防止 in-flight 的旧会话 prime 在用户切换账号
//! 或登出后把旧凭据写回：任何 `set`/`clear` 都推进代际，prime 结束前用
//! `set_if(开始时代际)` 复核。
//!
//! 明确登出 / 会话被服务端判定 terminal 仍走 [`clear`]（立即清空、推进代际）。

use serde::{Deserialize, Serialize};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// 虚拟服务商条目的固定名称。C 节要求 providers 读写端点统一识别它。
pub const OFFICIAL_PROVIDER_NAME: &str = "GWork 官方";

/// 官方唯一站点（2026-12 用户决策：后续只保留一个官网 gourdwork.com，
/// 国内站 `www.gourd-ai.cn` 已下线，不再做双站竞速探测）。
/// 用户口径：「模型调用的 API 地址和别的 API 地址只有后缀名是不同的」——
/// 同一 host 下账号链路走 `{host}/api/...`，模型链路走 `{host}/v1/...`。
pub const OFFICIAL_HOST: &str = "https://www.gourdwork.com";
/// 模型 relay 的 base（带 `/v1`）。
pub const OFFICIAL_BASE_URL: &str = "https://www.gourdwork.com/v1";

/// 官方 host（无 `/v1`）。单一编译期常量，不再有运行时选路：模型调用
/// (`LlmClient`)、账号链路与取 key 都固定发往这一个 host，任何配置都改不了
/// 用户 key 的目的地。
pub fn host() -> &'static str {
    OFFICIAL_HOST
}

/// 模型 relay 的 base（带 `/v1`）。`Dialect::OpenAiChat` 会据此拼出
/// `{host}/v1/chat/completions`；账号侧的 `/v1/models` 由桌面壳用
/// [`host`] + 自己的后缀拼接，两处各拼一次，**不会**出现 `/v1/v1/...`。
/// 官方源不是可配置自定义地址（契约 C/D 节）。
pub fn base_url() -> String {
    OFFICIAL_BASE_URL.to_string()
}

/// 两次 auth failure 触发重取之间的最小间隔（秒）。重取本身要发网络请求，
/// 不加节流的话一次 401 的 modelRetries 重试（最多 10 次 × 并发 run）会
/// 瞬间 spawn 出成片的重取任务。
const FAILURE_REFRESH_THROTTLE_SECS: u64 = 10;

/// 连续「重取后 key 没变」达到此值即熔断，停止自动重取。
///
/// 【codereview 修复】401 并不总是「用户 key 失效」：admin relay 在**上游渠道**
/// 没有可用 key 时同样回 401（`service/relay_error_test.go:109` 的
/// `ErrorCodeChannelNoAvailableKey` + `http.StatusUnauthorized`），账号被封时
/// `TokenAuth` 也回 401。这些情况重取 `/api/user/self/model-key` 只会拿回
/// **同一把本来就合格**的 key，永远治不好。
///
/// 而 `set()` 会把节流时间戳清零（新 key 到位后必须允许下一次真实失效立即
/// 触发重取），于是「401 → 重取 → key 没变 → 节流清零 → 下一次 401 → 重取」
/// 变成一个**没有上限**的循环：单次 run 的每个 attempt 都会打两个后台请求
/// （其中 `ensureUserModelKey` 还带事务与行锁），并发 run 下直接压垮 admin。
///
/// 判据用「key 是否真的换了」而非计数时间窗：token 被删/禁用/额度归零时
/// `ensureUserModelKey` 会新建一把，key 必然变化 → 计数归零 → 自愈继续有效；
/// 只有服务端坚持返回同一把 key（说明它认为这把 key 没问题）才熔断。
const UNCHANGED_REFRESH_CIRCUIT_LIMIT: u32 = 2;

/// `/v1/models` 的单个条目。仅 `id` / `owned_by` 是非敏感展示字段。
///
/// `PartialEq` 只服务 [`update_models_if`] 的「列表没变就不写盘」判定：轮询每
/// 几分钟跑一次，内容相同时必须零副作用，否则每次都触发一次 settings.json
/// 读写与内存回读。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OfficialModel {
    pub id: String,
    pub owned_by: String,
}

/// 登录后由壳写入的进程内快照。
///
/// 故意不派生序列化 trait，也**不派生 `Debug`**：一条 `{:?}` 日志就足以
/// 把 key 打印出去。模型调用只通过 [`key`] 取凭据，零网络开销。
#[derive(Clone)]
pub struct OfficialCredential {
    /// 用户自己 `tokens` 表里的裸 48 位 base62 key（不带 `sk-`）。
    pub key: String,
    pub base_url: String,
    pub user_id: i64,
    pub username: String,
    pub models: Vec<OfficialModel>,
}

/// 进程级状态。除凭据本身外还带代际、stale 标记与上报节流时间戳。
struct OfficialState {
    credential: Option<OfficialCredential>,
    /// 每次 `set`/`clear` 递增，供 in-flight prime 用 `set_if` 复核。
    generation: u64,
    /// 最近一次模型调用被判定为鉴权失败（key 可能已失效）。
    stale: bool,
    last_failure_report: u64,
    /// 「重取后 key 没变」的连续次数，实现自动重取的熔断。
    /// 见 [`UNCHANGED_REFRESH_CIRCUIT_LIMIT`]。
    unchanged_refreshes: u32,
}

/// 壳注册的「强制重新取 key」回调。必须是 `Fn()`（同步）：真正的网络请求
/// 由回调内部 `async_runtime::spawn` 发起，core 不引入任何异步运行时依赖。
type RefreshHook = Arc<dyn Fn() + Send + Sync + 'static>;

/// 「官方模型快照变化」回调：由 HTTP 内核（`server::serve_with_static`）注册，
/// 把内存模型列表物化进 `settings.models`（`official: true`、不带凭据），
/// 聊天/自动化/ACP 的模型下拉与模型管理页因此能看到官方模型。
/// 同样是同步 `Fn()`：注册方内部自行 spawn 异步任务。
///
/// 注册方可返回「物化任务已完成」的等待句柄（[`MaterializeWaiter`]），调用方
/// **持有自己这一轮的句柄**等到落盘之后再通知前端重载；返回 `None` 时无物化
/// 可等。
type ChangeHook = Arc<dyn Fn() -> Option<MaterializeWaiter> + Send + Sync + 'static>;

/// 「物化已完成」的一次性等待句柄：注册方在 spawn 出的任务结束时 `notify`，
/// 等待方 `wait` 到通知即返回。core 只用它做时序对齐，不持有任何凭据。
pub type MaterializeWaiter = Arc<tokio::sync::Notify>;

/// `set` / `set_if` / `update_models*` / `clear` 的写入结果。
///
/// 【为什么拆成两个字段】「是否写进了内存」与「有没有物化可等」是两件事：
/// 未注册 change hook（单测、或内核尚未启动）时写入成功但 `waiter` 为 `None`；
/// 若把两者压进同一个 `Option`，调用方就无法区分「被代际拒绝」与「写入成功但
/// 无需等待」，`prime` 会把成功写入误报成「session changed during fetch」。
#[derive(Debug, Default, Clone)]
pub struct WriteOutcome {
    /// 快照确实被改写（代际/账号复核通过、内容有变化）。
    pub written: bool,
    /// 本轮物化的等待句柄；`None` = 没有物化可等（未注册 hook / 注册方未给句柄）。
    pub waiter: Option<MaterializeWaiter>,
}

impl WriteOutcome {
    fn rejected() -> Self {
        Self {
            written: false,
            waiter: None,
        }
    }
}

static STATE: OnceLock<RwLock<OfficialState>> = OnceLock::new();
static REFRESH_HOOK: OnceLock<RwLock<Option<RefreshHook>>> = OnceLock::new();
static CHANGE_HOOK: OnceLock<RwLock<Option<ChangeHook>>> = OnceLock::new();
/// 最近一次 `set`/`clear`/`update_models_if` 触发物化时注册方给出的等待句柄。
///
/// 【codereview 修复】这只是一个**兜底**：多路并发（手动刷新、轮询、登录登出）
/// 会互相覆盖它，拿它等可能等的是别人的物化。正式调用方应当用 `set` /
/// `set_if` / `update_models` / `update_models_if` / `clear` 的**返回值**——那是
/// 本轮自己的句柄。[`wait_materialized`] 只读它、**绝不重新触发 hook**——否则
/// 等待本身会再排一次物化，形成自我喂养的循环。
static LAST_WAITER: OnceLock<RwLock<Option<MaterializeWaiter>>> = OnceLock::new();

fn last_waiter_slot() -> &'static RwLock<Option<MaterializeWaiter>> {
    LAST_WAITER.get_or_init(|| RwLock::new(None))
}

/// 等待**本轮**物化落盘（不触发新的物化）。
///
/// 【为什么需要】change hook 走的是 `handle.spawn(...)` 的后台任务：调用方
/// （壳的 `prime` / 手动刷新 / 模型列表轮询）在 `set` 返回时物化**还没开始**。
/// 旧实现据此立刻去读模型表，读到的是旧内容——「点了刷新没反应、新模型不展示」
/// 的直接原因。HTTP 侧的等价物是 `/web/settings/official/sync` 端点（前端自己
/// 调它等落盘）；壳没有 HTTP 客户端可达的等待点，因此走这个句柄。
///
/// `None`（未注册 hook、注册方未给句柄）表示「没有需要等待的物化」，立即返回。
///
/// 【为什么按值传句柄】旧实现从全局 `LAST_WAITER` 里取「最近一次」的句柄：
/// 壳的轮询是 `update_models()` → **然后**才 `wait_materialized()`，两步之间
/// 若登录/登出/另一路刷新触发了新的物化，`LAST_WAITER` 已被覆盖，轮询等的是
/// 别人的物化；自己的物化若已经完成，又会被后来者的新句柄多挂一轮。按值
/// 返回本轮句柄后这两个问题都不存在。
pub async fn wait_materialized(waiter: Option<MaterializeWaiter>) {
    let Some(waiter) = waiter else {
        return;
    };
    // 先建 future 再被 notify 也安全：Notify 会记住一次许可，不会丢信号。
    waiter.notified().await;
}

/// 等待**最近一次**物化落盘（不触发新的物化）。兼容入口：只在没有本轮句柄
/// 可用时使用（例如调用方拿不到 `set` 系列函数的返回值）。多路并发下可能等
/// 到别人的物化，正式路径请改用 [`wait_materialized`] + 本轮句柄。
pub async fn wait_last_materialized() {
    let waiter = match last_waiter_slot().read() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    };
    wait_materialized(waiter).await;
}

/// 快照写入/清空后通知内核重新物化官方模型。持锁外调用，回调内部不得
/// 再回头读写本模块的锁（注册方只应 spawn 异步任务）。返回注册方给出的等待
/// 句柄（可能为 `None`），同时记进 [`LAST_WAITER`] 供兜底等待。
fn fire_change_hook() -> Option<MaterializeWaiter> {
    let hook = match change_hook_slot().read() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    };
    let waiter = hook.and_then(|h| h());
    match last_waiter_slot().write() {
        Ok(mut guard) => *guard = waiter.clone(),
        Err(poisoned) => *poisoned.into_inner() = waiter.clone(),
    }
    waiter
}

fn slot() -> &'static RwLock<OfficialState> {
    STATE.get_or_init(|| {
        RwLock::new(OfficialState {
            credential: None,
            generation: 0,
            stale: false,
            last_failure_report: 0,
            unchanged_refreshes: 0,
        })
    })
}

/// 写入快照的共用实现：推进代际、清 stale，并维护「重取后 key 没变」的
/// 熔断计数。key 变化（token 被删/禁用/额度归零后新建）说明这次重取确实
/// 拿到了新凭据，计数归零；key 没变说明服务端认为它本来就好使，累加计数。
/// `clear()` 之后 credential 为 None，视为全新登录，计数同样归零。
fn apply_credential(guard: &mut OfficialState, c: OfficialCredential) {
    let unchanged = guard
        .credential
        .as_ref()
        .map(|old| !old.key.is_empty() && old.key == c.key)
        .unwrap_or(false);
    guard.unchanged_refreshes = if unchanged {
        guard.unchanged_refreshes.saturating_add(1)
    } else {
        0
    };
    guard.generation = guard.generation.wrapping_add(1);
    guard.credential = Some(c);
    guard.stale = false;
    // 新 key 到位后允许下一次真实失效立即触发重取，不被旧节流窗口吞掉。
    guard.last_failure_report = 0;
}

fn hook_slot() -> &'static RwLock<Option<RefreshHook>> {
    REFRESH_HOOK.get_or_init(|| RwLock::new(None))
}

fn change_hook_slot() -> &'static RwLock<Option<ChangeHook>> {
    CHANGE_HOOK.get_or_init(|| RwLock::new(None))
}

/// 内核注册「官方模型快照变化」回调（登录/登出/刷新模型列表后触发）。
/// 生产环境只调用一次；测试可重复覆盖。
pub fn set_change_hook(hook: ChangeHook) {
    match change_hook_slot().write() {
        Ok(mut guard) => *guard = Some(hook),
        Err(poisoned) => *poisoned.into_inner() = Some(hook),
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 桌面壳在 `install()` 时注册一次：模型调用遇到 401/403 时由本模块回调，
/// 壳负责异步重新拉 `/api/user/self/model-key` + `/v1/models` 并 `set` 回来。
/// 生产环境只调用一次；测试可重复覆盖。
pub fn set_refresh_hook(hook: RefreshHook) {
    match hook_slot().write() {
        Ok(mut guard) => *guard = Some(hook),
        Err(poisoned) => *poisoned.into_inner() = Some(hook),
    }
}

/// 写入/替换整份内存快照。壳登录/重取成功后调用；重复 set 是覆盖语义，
/// 同时清掉 stale 并推进代际。
///
/// 返回 [`WriteOutcome`]：`written` 恒为 true，`waiter` 是本轮物化的等待句柄
/// （未注册 hook 时为 `None`）。调用方用 [`wait_materialized`] 等到落盘后再读
/// 模型表 / 通知前端。
pub fn set(c: OfficialCredential) -> WriteOutcome {
    match slot().write() {
        Ok(mut guard) => apply_credential(&mut guard, c),
        // 别的线程在持写锁期间 panic 不应让后续登录永久失效。
        Err(poisoned) => apply_credential(&mut poisoned.into_inner(), c),
    }
    WriteOutcome {
        written: true,
        waiter: fire_change_hook(),
    }
}

/// 条件写入：仅当代际仍等于 `expected` 时才写。
///
/// 壳的 prime 是「读会话 → await 网络 → await /v1/models → 写」的长流程；
/// 期间用户可能已经切换账号、登出、或另一路 prime 先写成功。用开始时的
/// 代际复核，避免过期流程把旧账号凭据覆盖回来。
///
/// `written == false` 表示代际不符被拒绝（此时 `waiter` 必为 `None`）。
pub fn set_if(expected: u64, c: OfficialCredential) -> WriteOutcome {
    let written = match slot().write() {
        Ok(mut guard) => {
            if guard.generation != expected {
                return WriteOutcome::rejected();
            }
            apply_credential(&mut guard, c);
            true
        }
        Err(poisoned) => {
            let mut guard = poisoned.into_inner();
            if guard.generation != expected {
                return WriteOutcome::rejected();
            }
            apply_credential(&mut guard, c);
            true
        }
    };
    debug_assert!(written, "set_if reaches here only after a successful write");
    WriteOutcome {
        written,
        waiter: fire_change_hook(),
    }
}

/// 只替换内存快照里的**模型列表**，不碰 key、不推进代际、不动失效闭环计数。
///
/// 【为什么需要】后台上新模型后，桌面端必须能在不重新登录、不重取 key 的前提
/// 下把新列表同步进来（用户口径：「不用主动刷新也能选到最新模型」）。走
/// [`set`] 会把整份凭据重写一遍：既要求调用方持有 key（模型列表轮询没有），
/// 又会推进代际作废并发的 prime、还会误累加「重取后 key 没变」的熔断计数。
///
/// 【安全边界】
/// - 快照不存在（未登录）时**直接返回 false**，绝不凭一个模型列表凭空造出凭据；
/// - `expected_generation` 复核：轮询期间用户可能登出/换账号/另一路 prime 先
///   写入。代际不符就丢弃，避免把旧账号的模型列表盖到新账号的凭据上；
/// - `user_id` 再复核一次：代际相同但账号已换（理论上不会同时成立，双保险）；
/// - 列表内容没变就不触发物化回调，避免每轮轮询都引发一次 settings.json 读写。
///
/// 返回 [`WriteOutcome`]：`written` = 列表真的换了并已触发物化；未登录 / 代际或
/// 账号不符 / 列表没变时 `written == false` 且零副作用。调用方用
/// [`wait_materialized`] 等落盘。
pub fn update_models_if(
    expected_generation: u64,
    user_id: i64,
    models: Vec<OfficialModel>,
) -> WriteOutcome {
    let changed = match slot().write() {
        Ok(mut guard) => apply_models(&mut guard, expected_generation, user_id, models),
        Err(poisoned) => apply_models(
            &mut poisoned.into_inner(),
            expected_generation,
            user_id,
            models,
        ),
    };
    if changed {
        WriteOutcome {
            written: true,
            waiter: fire_change_hook(),
        }
    } else {
        WriteOutcome::rejected()
    }
}

/// [`update_models_if`] 的判定与写入。持写锁调用。
fn apply_models(
    guard: &mut OfficialState,
    expected_generation: u64,
    user_id: i64,
    models: Vec<OfficialModel>,
) -> bool {
    if guard.generation != expected_generation {
        return false;
    }
    let Some(credential) = guard.credential.as_mut() else {
        return false;
    };
    if credential.user_id != user_id {
        return false;
    }
    if credential.models == models {
        return false;
    }
    credential.models = models;
    // key 没动：stale 与熔断计数一律保持原样，这里既不清也不加。
    true
}

/// 供壳的模型列表轮询使用的入口：自动取当前代际。
///
/// `written == false` = 未登录（无快照）或列表没变，与 [`update_models_if`] 的
/// 安全边界一致。
pub fn update_models(user_id: i64, models: Vec<OfficialModel>) -> WriteOutcome {
    let generation = generation();
    update_models_if(generation, user_id, models)
}

/// 取一份克隆快照；未登录返回 `None`。返回的是副本，调用方持有它不会
/// 阻塞后续 `set`/`clear`。注意快照含 key：生产调用方只应用来核对用户身份，
/// 不要打印/序列化/放进 HTTP 响应。
pub fn get() -> Option<OfficialCredential> {
    match slot().read() {
        Ok(guard) => guard.credential.clone(),
        Err(poisoned) => poisoned.into_inner().credential.clone(),
    }
}

/// 登出 / 会话被撤销时清空。推进代际以作废所有 in-flight prime，
/// 并复位熔断计数：新登录应当重新获得完整的自愈机会。
///
/// 返回 [`WriteOutcome`]（登出后内核要把官方模型从 settings.models 里摘掉，
/// `waiter` 可用来等这一步落盘）。
pub fn clear() -> WriteOutcome {
    match slot().write() {
        Ok(mut guard) => {
            guard.generation = guard.generation.wrapping_add(1);
            guard.credential = None;
            guard.stale = false;
            guard.unchanged_refreshes = 0;
        }
        Err(poisoned) => {
            let mut guard = poisoned.into_inner();
            guard.generation = guard.generation.wrapping_add(1);
            guard.credential = None;
            guard.stale = false;
            guard.unchanged_refreshes = 0;
        }
    }
    // 登出/撤销后内核必须把官方模型从 settings.models 里摘掉，否则聊天
    // 下拉会继续展示调不通的模型。
    WriteOutcome {
        written: true,
        waiter: fire_change_hook(),
    }
}

/// 当前代际，供 prime 开始时记录、结束前 `set_if` 复核。
pub fn generation() -> u64 {
    match slot().read() {
        Ok(guard) => guard.generation,
        Err(poisoned) => poisoned.into_inner().generation,
    }
}

/// 最近一次模型调用是否判定过 key 失效（壳据此决定强制重取）。
pub fn is_stale() -> bool {
    match slot().read() {
        Ok(guard) => guard.stale,
        Err(poisoned) => poisoned.into_inner().stale,
    }
}

/// 模型调用拿到 401/403（疑似 key 失效）时上报。
///
/// 只标记 stale + 节流触发壳的重取回调，**不清空**凭据：清空会让正在重试
/// 的 run 与 UI 立刻抖成「请先登录」，而保留一把已判失效的 key 没有额外
/// 安全损失（它本来就调不通了）。重取成功后 `set` 会清 stale 并换上新 key。
///
/// 【熔断】连续 [`UNCHANGED_REFRESH_CIRCUIT_LIMIT`] 次重取都拿回同一把 key，
/// 就停止自动触发回调：说明服务端认为这把 key 本来就好使，401 的真因在上游
/// 渠道（relay 对「渠道无可用 key」同样回 401）或账号被封，重取治不好，
/// 继续自动重取只会变成无上限的后台压力。此时仍保留 stale 标记，用户点
/// 「刷新」或重新登录（走 `clear()` 复位计数）依然能强制重取一次。
pub fn report_auth_failure() {
    let now = now_secs();
    let should_fire = {
        match slot().write() {
            Ok(mut guard) => decide_refresh(&mut guard, now),
            Err(poisoned) => decide_refresh(&mut poisoned.into_inner(), now),
        }
    };
    if should_fire {
        let hook = match hook_slot().read() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        if let Some(h) = hook {
            h();
        }
    }
}

/// 熔断已打开（自动重取已停止，需要用户手动刷新或重新登录）。
pub fn refresh_circuit_open() -> bool {
    match slot().read() {
        Ok(guard) => guard.unchanged_refreshes >= UNCHANGED_REFRESH_CIRCUIT_LIMIT,
        Err(poisoned) => {
            poisoned.into_inner().unchanged_refreshes >= UNCHANGED_REFRESH_CIRCUIT_LIMIT
        }
    }
}

/// 节流 + 熔断判定。持写锁调用；返回是否应当触发壳的重取回调。
fn decide_refresh(guard: &mut OfficialState, now: u64) -> bool {
    // 无论本次是否触发回调，都把快照标记为「可疑」：壳后续的 prime 看到
    // stale 会强制重取，不会命中缓存跳过。这样即便 hook 那一路 prime 因
    // 时序/网络没跑成，仍有兜底自愈机会。
    guard.stale = true;
    if guard.unchanged_refreshes >= UNCHANGED_REFRESH_CIRCUIT_LIMIT {
        return false;
    }
    let elapsed = now.saturating_sub(guard.last_failure_report);
    if elapsed < FAILURE_REFRESH_THROTTLE_SECS {
        return false;
    }
    guard.last_failure_report = now;
    true
}

/// 模型调用唯一取 key 的入口。空白 key 视为未登录。
/// 返回进程内存里的**裸** key（不带 `sk-`）；只有 [`bearer_key`] 才用于上线路。
pub fn key() -> Option<String> {
    get().and_then(|c| {
        if c.key.trim().is_empty() {
            None
        } else {
            Some(c.key)
        }
    })
}

/// 实际放进 `Authorization: Bearer` / `x-api-key` 的凭据形态。
///
/// 上线形态统一为 `sk-<48 位>`：relay 与 `/v1/models` 探测都接受它，
/// admin 后台的令牌列表也按这个形态展示。
///
/// 【codereview 更正】内存里存的**始终是裸 key**：admin 的
/// `token.GetFullKey()` 实测就是 `return token.Key`（`model/token.go:80`），
/// 并不带 `sk-` 前缀 —— 早前一版注释把它记成「`sk-<48 位>`」是错的，
/// `controller/user_model_key.go` 里的 `TrimPrefix(key, "sk-")` 因此是防御性
/// 死代码（无害，但说明那个认知偏差已经扩散到了 Go 侧）。
///
/// 历史实现里模型调用发裸 key、探测发 `sk-` key，虽然 relay 会
/// `TrimPrefix("sk-")` 因而都能通过，但**两种形态会让按 `sk-` 前缀扫描
/// 日志/响应体的护栏漏报**。统一到本函数，脱敏与审计才有单一基准。
pub fn bearer_key() -> Option<String> {
    key().map(|k| {
        if k.starts_with("sk-") {
            k
        } else {
            format!("sk-{}", k)
        }
    })
}

/// 是否已缓存可用凭据。HTTP 只读端点与虚拟 provider 只暴露这个布尔值。
pub fn is_ready() -> bool {
    key().is_some()
}

/// 内存里的官方模型列表快照；未登录返回空数组。
pub fn models() -> Vec<OfficialModel> {
    get().map(|c| c.models).unwrap_or_default()
}

/// 不含凭据的状态字段（供 HTTP 端点使用）。`baseUrl` 一律取编译期固定的官方
/// relay base，任何情况下都不返回 key；壳写入的 `c.base_url` 只作内部记录，
/// 绝不透出给 WebView —— 否则一个被改写过的配置就能诱导 UI 把凭据发到
/// 第三方 host。
pub fn status() -> (bool, String, usize, String) {
    let base_url = base_url();
    match get() {
        Some(c) => (
            !c.key.trim().is_empty(),
            c.username,
            c.models.len(),
            base_url,
        ),
        None => (false, String::new(), 0, base_url),
    }
}

/// 同一 crate 的单测共用它串行化对这个进程级全局的读写，避免并行测试
/// 互相 clear 掉别人的 fixture。生产构建不含此符号。
#[cfg(test)]
pub(crate) fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 把 change hook 复位成空。
///
/// 【必须】hook 是**进程级**全局，而单测默认多线程并行。任何一个测试注册的
/// hook 都会留在进程里，被**后续无关测试**的 `set`/`clear` 触发。注册了
/// `tokio::spawn` 的 hook 落进普通 `#[test]`（无 reactor）里就会 panic
/// 「there is no reactor running」。所以凡是注册过 hook 的测试，结束前必须
/// 复位——否则失败的不是它自己，而是排在后面的无辜测试。
#[cfg(test)]
pub(crate) fn reset_change_hook() {
    match change_hook_slot().write() {
        Ok(mut guard) => *guard = None,
        Err(poisoned) => *poisoned.into_inner() = None,
    }
    match last_waiter_slot().write() {
        Ok(mut guard) => *guard = None,
        Err(poisoned) => *poisoned.into_inner() = None,
    }
}

#[cfg(test)]
fn fixture(key: &str) -> OfficialCredential {
    OfficialCredential {
        key: key.to_string(),
        base_url: OFFICIAL_BASE_URL.to_string(),
        user_id: 42,
        username: "alice".to_string(),
        models: vec![OfficialModel {
            id: "gpt-official".to_string(),
            owned_by: "gwork".to_string(),
        }],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 官方只有一个站点：host 决定进程内存里的用户 key 发往哪里，必须是
    /// https、无尾斜杠、且与 relay base 一致，绝不出现 /v1/v1。
    #[test]
    fn official_host_is_single_fixed_and_https() {
        assert_eq!(host(), "https://www.gourdwork.com");
        assert!(OFFICIAL_HOST.starts_with("https://") && !OFFICIAL_HOST.ends_with('/'));
        assert_eq!(base_url(), OFFICIAL_BASE_URL);
        assert_eq!(base_url(), format!("{}/v1", host()));
        // 账号 /api 与模型 /v1 只差后缀，绝不出现 /v1/v1。
        assert!(!base_url().contains("/v1/v1"));
        // 国内旧站已下线，绝不能再出现在官方地址里。
        assert!(!OFFICIAL_HOST.contains("gourd-ai.cn"));
    }

    /// 同一凭据形态：裸 key、sk-key、Bearer 都得能被脱敏/审计统一识别。
    #[test]
    fn bearer_key_is_the_single_wire_form() {
        let _guard = test_lock();
        clear();
        set(fixture("abcdef0123456789"));
        assert_eq!(key().as_deref(), Some("abcdef0123456789"));
        assert_eq!(bearer_key().as_deref(), Some("sk-abcdef0123456789"));
        // 已经带前缀的历史数据不重复加。
        set(fixture("sk-abcdef0123456789"));
        assert_eq!(bearer_key().as_deref(), Some("sk-abcdef0123456789"));
        clear();
    }

    #[test]
    fn official_set_get_clear_roundtrip() {
        let _guard = test_lock();
        clear();
        assert!(get().is_none());
        assert!(key().is_none());
        assert!(!is_ready());
        assert!(models().is_empty());

        set(fixture(
            "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN",
        ));
        let c = get().expect("snapshot must survive in process memory");
        assert_eq!(c.user_id, 42);
        assert_eq!(c.username, "alice");
        assert_eq!(c.base_url, OFFICIAL_BASE_URL);
        assert_eq!(c.models.len(), 1);
        assert_eq!(c.models[0].id, "gpt-official");
        assert_eq!(
            key().as_deref(),
            Some("abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN")
        );
        assert!(is_ready());
        assert_eq!(models().len(), 1);
        assert_eq!(status(), (true, "alice".to_string(), 1, base_url()));

        clear();
        assert!(get().is_none());
        assert!(key().is_none());
        assert!(!is_ready());
        assert!(models().is_empty());
    }

    #[test]
    fn official_key_is_none_when_unset() {
        let _guard = test_lock();
        clear();
        assert!(key().is_none(), "no credential in memory means no key");
        assert_eq!(status().0, false);
    }

    #[test]
    fn official_blank_key_is_not_ready() {
        let _guard = test_lock();
        set(fixture("   "));
        assert!(key().is_none());
        assert!(!is_ready());
        clear();
    }

    #[test]
    fn official_concurrent_set_does_not_panic() {
        let _guard = test_lock();
        clear();
        let mut handles = Vec::new();
        for i in 0..8 {
            handles.push(std::thread::spawn(move || {
                let mut c = fixture(&format!("concurrent-key-{i}"));
                c.user_id = i as i64;
                set(c);
                let _ = get();
                let _ = key();
                let _ = models();
            }));
        }
        for h in handles {
            h.join().expect("concurrent set must not panic");
        }
        assert!(is_ready(), "one of the concurrent snapshots must remain");
        assert_eq!(models().len(), 1);
        clear();
    }

    // ── 失效闭环回归 ────────────────────────────────────────────────

    #[test]
    fn set_if_rejects_write_after_generation_changed() {
        let _guard = test_lock();
        clear();
        let gen = generation();
        // 模拟「prime 期间用户登出」：clear 推进代际，旧 prime 的写入必须被拒。
        clear();
        assert!(!set_if(gen, fixture("stale-session-key")).written);
        assert!(get().is_none(), "stale prime must not write back");
        // 代际未变时正常写入并清 stale。
        let gen2 = generation();
        assert!(set_if(gen2, fixture("fresh-key")).written);
        assert_eq!(key().as_deref(), Some("fresh-key"));
        clear();
    }

    #[test]
    fn report_auth_failure_marks_stale_and_fires_hook_once() {
        let _guard = test_lock();
        clear();
        set(fixture("about-to-be-revoked"));
        assert!(!is_stale());

        let fires = Arc::new(AtomicUsize::new(0));
        let counter = fires.clone();
        set_refresh_hook(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        }));

        report_auth_failure();
        assert!(is_stale(), "auth failure must mark the credential stale");
        assert_eq!(fires.load(Ordering::SeqCst), 1, "hook fires once");
        // 凭据不清空：当前 run 与 UI 不抖动，重取成功前仍可用旧 key 发请求。
        assert_eq!(key().as_deref(), Some("about-to-be-revoked"));

        // 节流窗口内连续 401 不重复 spawn 重取。
        report_auth_failure();
        report_auth_failure();
        assert_eq!(
            fires.load(Ordering::SeqCst),
            1,
            "throttle suppresses repeat refresh"
        );

        // 重取成功 → set 清 stale 并换上新 key。
        set(fixture("rotated-key"));
        assert!(!is_stale());
        assert_eq!(key().as_deref(), Some("rotated-key"));
        clear();
    }

    /// 熔断：relay 对「上游渠道无可用 key」同样回 401（admin
    /// `service/relay_error_test.go` 的 ErrorCodeChannelNoAvailableKey +
    /// StatusUnauthorized），这种 401 重取只会拿回**同一把合格 key**，
    /// 永远治不好；而 `set` 会清零节流时间戳，于是「401→重取→key没变→
    /// 节流清零→401→重取」会变成无上限循环，每个 attempt 打两个后台请求
    /// （其中 ensureUserModelKey 还带事务与行锁）。连续重取拿回同一把 key
    /// 必须熔断。
    #[test]
    fn unchanged_refetch_circuit_breaks_the_refresh_loop() {
        let _guard = test_lock();
        clear();
        assert!(!refresh_circuit_open());

        let fires = Arc::new(AtomicUsize::new(0));
        let counter = fires.clone();
        set_refresh_hook(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        }));

        set(fixture("same-key-forever"));
        // 每次 set 都会清零节流，模拟「重取成功但 key 没变」的真实循环。
        // 前两次仍触发重取（unchanged_refreshes 0→1→2），第三次熔断打开。
        for expected in [1usize, 2, 2] {
            report_auth_failure();
            assert_eq!(
                fires.load(Ordering::SeqCst),
                expected,
                "fires until the circuit opens"
            );
            set(fixture("same-key-forever"));
        }
        assert!(
            refresh_circuit_open(),
            "circuit must open after repeated unchanged refetch"
        );
        // 熔断后即使节流被清零也不再触发回调，后台不会被无限打。
        report_auth_failure();
        report_auth_failure();
        assert_eq!(
            fires.load(Ordering::SeqCst),
            2,
            "circuit stops further refetch"
        );
        // stale 仍保留：手动刷新/重新登录这条路不能被熔断堵死。
        assert!(is_stale());
        clear();
    }

    /// 熔断必须只对「key 没变」生效：token 被删/禁用/额度归零时
    /// ensureUserModelKey 会新建一把，key 变化说明重取真的拿到了新凭据，
    /// 计数归零、自愈继续有效。
    #[test]
    fn a_rotated_key_resets_the_circuit() {
        let _guard = test_lock();
        clear();
        let fires = Arc::new(AtomicUsize::new(0));
        let counter = fires.clone();
        set_refresh_hook(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        }));

        set(fixture("rotating-1"));
        for i in 0..4 {
            report_auth_failure();
            set(fixture(&format!("rotating-{}", i + 2)));
        }
        assert!(
            !refresh_circuit_open(),
            "a genuinely rotating key must never trip the circuit"
        );
        assert_eq!(
            fires.load(Ordering::SeqCst),
            4,
            "every real rotation refetches"
        );

        // clear()（重新登录）复位熔断，新会话重新获得完整自愈机会。
        set(fixture("stuck-key"));
        report_auth_failure();
        set(fixture("stuck-key"));
        report_auth_failure();
        set(fixture("stuck-key"));
        assert!(refresh_circuit_open());
        clear();
        assert!(!refresh_circuit_open(), "logout/login resets the circuit");
        clear();
    }

    #[test]
    fn clear_advances_generation_and_resets_stale() {
        let _guard = test_lock();
        clear();
        set(fixture("k"));
        let gen = generation();
        // 人为置 stale（经上报），clear 必须同时复位。
        let counter = Arc::new(AtomicUsize::new(0));
        let c = counter.clone();
        set_refresh_hook(Arc::new(move || {
            c.fetch_add(1, Ordering::SeqCst);
        }));
        report_auth_failure();
        assert!(is_stale());
        clear();
        assert!(!is_stale());
        assert!(generation() > gen);
        assert!(get().is_none());
    }

    // ── 模型列表增量同步（后台上新模型 → 桌面端自动跟上）────────────

    fn model(id: &str) -> OfficialModel {
        OfficialModel {
            id: id.to_string(),
            owned_by: "gwork".to_string(),
        }
    }

    /// 轮询到的列表变了：key 不动、代际不动、物化回调触发一次，
    /// 且**返回的句柄就是本轮 hook 给出的那个**（不是全局「最近一次」）。
    #[test]
    fn update_models_swaps_only_the_list_and_fires_hook() {
        let _guard = test_lock();
        clear();
        let fires = Arc::new(AtomicUsize::new(0));
        let last_waiter: Arc<std::sync::Mutex<Option<MaterializeWaiter>>> =
            Arc::new(std::sync::Mutex::new(None));
        let counter = fires.clone();
        let seen = last_waiter.clone();
        set_change_hook(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            let w: MaterializeWaiter = Arc::new(tokio::sync::Notify::new());
            *seen.lock().unwrap() = Some(w.clone());
            Some(w)
        }));
        set(fixture("stable-key"));
        let gen = generation();
        fires.store(0, Ordering::SeqCst);

        let outcome = update_models(42, vec![model("gpt-official"), model("brand-new")]);
        assert!(outcome.written, "a changed list must be written");
        let waiter = outcome
            .waiter
            .expect("the hook hands back a waiter for this materialization");
        let hook_waiter = last_waiter
            .lock()
            .unwrap()
            .clone()
            .expect("hook must have been called");
        assert!(
            Arc::ptr_eq(&waiter, &hook_waiter),
            "the returned waiter must be the one this very materialization handed out"
        );
        assert_eq!(
            fires.load(Ordering::SeqCst),
            1,
            "a changed list must re-materialize once"
        );
        assert_eq!(
            generation(),
            gen,
            "list swap must not advance the generation"
        );
        assert_eq!(
            key().as_deref(),
            Some("stable-key"),
            "key must be untouched"
        );
        let ids: Vec<String> = models().into_iter().map(|m| m.id).collect();
        assert_eq!(
            ids,
            vec!["gpt-official".to_string(), "brand-new".to_string()]
        );
        clear();
        reset_change_hook();
    }

    /// 列表没变不得有任何副作用：轮询多数轮次都落在这里。
    #[test]
    fn update_models_with_identical_list_is_a_noop() {
        let _guard = test_lock();
        clear();
        let fires = Arc::new(AtomicUsize::new(0));
        let counter = fires.clone();
        set_change_hook(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            None
        }));
        set(fixture("stable-key"));
        fires.store(0, Ordering::SeqCst);

        assert!(!update_models(42, vec![model("gpt-official")]).written);
        assert_eq!(
            fires.load(Ordering::SeqCst),
            0,
            "unchanged list must not rewrite settings.json"
        );
        clear();
        reset_change_hook();
    }

    /// 未登录时绝不能凭一个模型列表凭空造出凭据。
    #[test]
    fn update_models_refuses_when_signed_out() {
        let _guard = test_lock();
        clear();
        assert!(!update_models(42, vec![model("ghost")]).written);
        assert!(
            get().is_none(),
            "a model list alone must never create a credential"
        );
        assert!(!is_ready());
        assert!(models().is_empty());
    }

    /// 轮询期间账号换了：旧列表不得盖到新账号上。
    #[test]
    fn update_models_rejects_a_different_account_or_generation() {
        let _guard = test_lock();
        clear();
        set(fixture("key-of-42"));
        let gen = generation();
        assert!(
            !update_models_if(gen, 7, vec![model("other-account")]).written,
            "wrong user must be refused"
        );
        assert!(
            !update_models_if(gen + 1, 42, vec![model("stale-gen")]).written,
            "stale generation must be refused"
        );
        assert_eq!(models().len(), 1);
        assert_eq!(models()[0].id, "gpt-official");
        clear();
    }

    /// 列表轮询不得干扰失效闭环：stale 标记与熔断计数都必须原样保留。
    #[test]
    fn update_models_never_touches_the_failure_circuit() {
        let _guard = test_lock();
        clear();
        set(fixture("same-key-forever"));
        report_auth_failure();
        assert!(is_stale());
        assert!(!refresh_circuit_open());

        assert!(update_models(42, vec![model("a"), model("b")]).written);
        assert!(
            is_stale(),
            "a list swap must not silently clear the stale flag"
        );
        assert!(
            !refresh_circuit_open(),
            "and must not move the circuit counter either"
        );
        clear();
    }

    /// `wait_materialized` 必须等物化任务真正结束，而不是 hook 返回就放行。
    ///
    /// 这是「点了刷新没反应」那条竞态的护栏：壳在 `set`/`update_models` 之后
    /// 立刻读模型表就会读到旧内容。用一个慢物化 + 计数验证等待确实卡到了
    /// notify 之后，且**等待本身不得再触发一次物化**（否则自我喂养）。
    #[tokio::test]
    async fn wait_materialized_blocks_until_the_hook_task_finishes() {
        let _guard = test_lock();
        clear();
        let fires = Arc::new(AtomicUsize::new(0));
        let finished = Arc::new(AtomicUsize::new(0));
        let (f, done) = (fires.clone(), finished.clone());
        set_change_hook(Arc::new(move || {
            f.fetch_add(1, Ordering::SeqCst);
            let waiter: MaterializeWaiter = Arc::new(tokio::sync::Notify::new());
            let notify = waiter.clone();
            let done = done.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                done.fetch_add(1, Ordering::SeqCst);
                notify.notify_one();
            });
            Some(waiter)
        }));

        let waiter = set(fixture("k"))
            .waiter
            .expect("set must hand back this materialization's waiter");
        assert_eq!(fires.load(Ordering::SeqCst), 1);
        assert_eq!(
            finished.load(Ordering::SeqCst),
            0,
            "materialization is still in flight"
        );

        wait_materialized(Some(waiter)).await;
        assert_eq!(
            finished.load(Ordering::SeqCst),
            1,
            "wait must return only after the task ended"
        );
        assert_eq!(
            fires.load(Ordering::SeqCst),
            1,
            "waiting must not enqueue another materialization"
        );
        clear();
        reset_change_hook();
    }

    /// 【codereview 回归】并发下 `LAST_WAITER` 会被别人覆盖：A 轮 `set` 之后、
    /// 等待之前，B 轮又 `set` 了一次且 B 的物化**故意永不完成**。按值传 A 自己的
    /// 句柄必须照样等到 A 落盘；若错拿全局「最近一次」（B 的句柄）就会挂到超时。
    #[tokio::test]
    async fn wait_materialized_ignores_a_later_materialization_from_another_writer() {
        let _guard = test_lock();
        clear();
        let fires = Arc::new(AtomicUsize::new(0));
        let (f,) = (fires.clone(),);
        set_change_hook(Arc::new(move || {
            let n = f.fetch_add(1, Ordering::SeqCst);
            let waiter: MaterializeWaiter = Arc::new(tokio::sync::Notify::new());
            let notify = waiter.clone();
            tokio::spawn(async move {
                if n == 0 {
                    // A 轮：很快完成。
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    notify.notify_one();
                } else {
                    // B 轮：故意不 notify，模拟物化卡住。
                }
            });
            Some(waiter)
        }));

        let waiter_a = set(fixture("k")).waiter.expect("A must hand back a waiter");
        let _waiter_b = set(fixture("k-2"))
            .waiter
            .expect("B must hand back a waiter");
        assert_eq!(
            fires.load(Ordering::SeqCst),
            2,
            "both writers fired the hook"
        );

        tokio::time::timeout(
            std::time::Duration::from_millis(500),
            wait_materialized(Some(waiter_a)),
        )
        .await
        .expect("A must wait on ITS OWN waiter, not on the later one that never completes");
        clear();
        reset_change_hook();
    }

    /// 迟到的等待方（物化早已结束）必须立刻返回，绝不能永久挂住。
    /// 这正是 `notify_waiters` 会踩的坑：它只唤醒当下已在等的 future。
    #[tokio::test]
    async fn wait_materialized_returns_immediately_when_already_done() {
        let _guard = test_lock();
        clear();
        let waiter: MaterializeWaiter = Arc::new(tokio::sync::Notify::new());
        let ready = waiter.clone();
        set_change_hook(Arc::new(move || {
            ready.notify_one();
            Some(ready.clone())
        }));
        let returned = set(fixture("k")).waiter.expect("hook hands back a waiter");

        // 任务早已同步 notify；这里必须立即返回而不是等一个不会来的信号。
        tokio::time::timeout(
            std::time::Duration::from_millis(500),
            wait_materialized(Some(returned)),
        )
        .await
        .expect("a late waiter must not hang");
        clear();
        reset_change_hook();
    }

    /// 没有任何待等待的物化（hook 未注册 / 注册方不给句柄）时立即返回。
    /// 同时验证 `WriteOutcome` 的两字段独立性：**写入成功**不等于**有物化可等**。
    #[tokio::test]
    async fn wait_materialized_is_a_noop_without_a_waiter() {
        let _guard = test_lock();
        clear();
        set_change_hook(Arc::new(|| None));
        let outcome = set(fixture("k"));
        assert!(
            outcome.written,
            "the snapshot is written even when nothing is materialized"
        );
        assert!(
            outcome.waiter.is_none(),
            "a hook returning None must yield no waiter"
        );
        tokio::time::timeout(
            std::time::Duration::from_millis(500),
            wait_materialized(outcome.waiter),
        )
        .await
        .expect("no waiter means nothing to wait for");
        clear();
        reset_change_hook();
    }
}
