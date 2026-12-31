//! procjob —— 把子进程**整棵树**收进 Windows 作业对象（Job Object）。
//!
//! ## 为什么必须做（2026-12-25 实测，不是推测）
//!
//! `npx`/`npm`/`pnpm`/`yarn` 在 Windows 上是 `.cmd` 批处理，Rust（std 与 tokio）的
//! `Command` 会把它包一层 `cmd.exe /e:ON /v:OFF /d /c`；`npx` 内部再起一层
//! `cmd.exe /d /s /c <bin>`，最后才是真正的 server node。实测（cloudbase）：
//!
//! ```text
//! cmd.exe            ← 我们 spawn 的「直接子进程」，Child::kill() 只能杀到这一层
//! ├─ conhost.exe
//! └─ node.exe npx-cli.js
//!    └─ cmd.exe /d /s /c npm-launcher …
//!       └─ node.exe …index.js
//!          └─ node.exe …cli.cjs        ← 真正的 MCP server
//! ```
//!
//! 一个「MCP 服务器」= 4~5 个进程、约 150~220 MB 常驻。而 `Child::kill()` 只杀
//! **直接子进程**（第一层 cmd.exe），孙进程立刻变孤儿继续常驻 —— 每次断开、重连、
//! 保存设置都会泄漏一整套。任务管理器里 GWork 组下 5 个 Node + 4 个命令提示符
//! 就是这么攒出来的。
//!
//! ## 为什么是作业对象，而不是 taskkill /T
//!
//! `taskkill /T /F` 依赖**父子关系**：中间那层 cmd.exe 一旦先退出（优雅关闭路径
//! 里很常见），孙进程就再也找不到根，命令静默失败。作业对象由内核维护归属：
//! 直接子进程进了作业，它**此后**派生的所有后代自动归属同一作业，与中间层是否
//! 还活着无关。配合 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，**关闭句柄即杀整棵树**
//! —— 包括我们自己的进程崩溃时由内核代为关闭句柄的场景。
//!
//! ## 已知边界（不掩盖）
//!
//! * **spawn 之后、assign 之前派生的后代不在作业里**。`std`/`tokio` 的 `Command`
//!   不暴露 `CREATE_SUSPENDED`，所以只能「先 spawn 再 `AssignProcessToJobObject`」：
//!   若直接子进程在这个窗口里已经派生了孙进程（cmd.exe 起 npx 只需几毫秒），那
//!   一代孙进程就漏在作业外。实测没有观察到漏网，但**不能声称「孤儿不可能产生」**
//!   —— 要彻底关掉这个窗口必须自己走 `CreateProcessW` 挂起再恢复。
//! * 进程已经在别的作业里且不允许嵌套（老版本 Windows / 受限宿主）时 assign 会
//!   失败，此时退回「只杀直接子进程」的旧行为并打 warn。
//!
//! ## 为什么**不**把应用自身放进作业（重要，已实测回滚）
//!
//! 把自己放进 KILL_ON_JOB_CLOSE 作业确实能「退出时杀光一切」，但它同样会杀掉
//! **必须活过应用**的进程：自动更新器拉起的安装包、以及点外链交给系统打开的
//! 浏览器。因此这里只给我们**自己派生**的子进程挂作业，句柄归本进程所有 ——
//! 进程消失（正常退出 / 崩溃 / 被强杀）句柄即关闭，整棵树随之终止，而更新器与
//! 浏览器完全不受影响。
//!
//! ## 幸存者登记处（2026-12-25，用户报障「软件退出了后台进程还在跑」）
//!
//! 「命令正常结束、它故意留下的守护进程必须活着」与「应用退出时一个都不许留」
//! 是两条同时成立的约束。前者要求**拆掉**作业（否则守护进程会被
//! `KILL_ON_JOB_CLOSE` 一起带走），后者要求进程树**始终**留在某个由本进程持有
//! 句柄的作业里。`JobHandle::release` 只满足了前者 —— 拆完之后那棵树就再也
//! 不归任何作业管，应用退出（乃至崩溃 / 被强杀）时它必然留下来（本机实测：
//! 9 个 `git fsmonitor--daemon`、合计约 506 MB，父进程全部已退出）。
//!
//! [`keep_alive_until_exit`] 是这两条约束的交点：不拆作业，把句柄**过户**给进程级
//! 登记处。守护进程继续活着（agent-browser 会话 / dev server 照常可用），句柄随
//! 本进程消失而关闭，内核随即终止整棵树。[`terminate_survivors`] /
//! [`terminate_all_survivors`] 是显式收口（Stop、删除会话、应用退出）。
//!
//! 非 Windows 平台没有作业对象，登记的是**进程组 id**（`run_command_live` 用
//! `process_group(0)` 建组）：守护进程仍可用，[`terminate_survivors`] 用
//! `kill -KILL -<pgid>` 收口，[`install_termination_hook`] 在 SIGTERM/SIGINT/
//! SIGHUP 时统一清扫（远端 / WSL 里跑的内核进程靠它）。
//!
//! ## 三种用法
//!
//! * [`JobHandle::adopt`] / [`JobHandle::adopt_std`] —— 独占作业：句柄归调用方，
//!   生命周期明确（MCP 连接、一次 bash 命令），结束即 `terminate()`；
//!   [`JobHandle::release`] 是它的例外：拆掉作业但**不**杀里面的进程，用于「命令
//!   正常结束、它故意留下的守护进程必须活着」（agent-browser 的浏览器守护进程）。
//! * [`assign_to_lifetime_job`] / [`assign_tokio_to_lifetime_job`] —— 进程级
//!   **共享**作业：给「要活过本次调用、但绝不能活过应用」的子进程用（git 拉起的
//!   fsmonitor 守护进程、用户终端里的 shell）。全局只占一个句柄，应用退出时由内核
//!   一并回收；**调用方自己结束时不得终止它**（终端面板关闭只杀 shell 本身，
//!   用户在终端里启动的浏览器 / 安装包必须活着）。
//!
//! 非 Windows 平台保持空实现（行为与改动前一致），接口跨平台统一，调用方免 cfg。

use tokio::process::Child;

/// 作业对象句柄。`Drop` 关闭句柄；因带 `KILL_ON_JOB_CLOSE`，关闭即终止整棵进程树。
pub struct JobHandle(imp::Raw);

impl JobHandle {
    /// 把已 spawn 的 tokio 子进程纳入**独占**作业。失败（极少见：权限/嵌套作业
    /// 受限）返回 `None`，调用方退回「只杀直接子进程」的旧行为，不影响功能。
    pub fn adopt(child: &Child) -> Option<JobHandle> {
        imp::adopt(child).map(JobHandle)
    }

    /// 同 [`JobHandle::adopt`]，用于 `std::process::Child`（同步调用点，如 gitops）。
    pub fn adopt_std(child: &std::process::Child) -> Option<JobHandle> {
        imp::adopt_std(child).map(JobHandle)
    }

    /// 立即终止作业内的**所有**进程（比关句柄更早一步，用于需要立刻回收的场景）。
    pub fn terminate(&self) {
        imp::terminate(self.0)
    }

    /// 拆掉作业但**不**终止其中的进程（句柄在此关闭）。
    ///
    /// 用于「命令正常结束、它故意留下的后台进程必须活着」：bash 正常退出时
    /// `agent-browser` 的浏览器守护进程、按需启动的 dev server 都必须在后续调用里
    /// 继续可用（见 `tools::builtin` 里那条「正常结束不杀树」的既有契约）。直接
    /// drop 会因 `KILL_ON_JOB_CLOSE` 把它们全杀掉，所以必须先清掉这个标志再关句柄。
    ///
    /// 返回 `false` = 没能清掉标志（极少见），此时句柄**不关**，随后的 drop 退回
    /// 「杀整棵树」的旧行为——宁可多杀，不可留下一个永远没人管的作业句柄。
    pub fn release(self) -> bool {
        if imp::release(self.0) {
            // 句柄已由 `release` 关闭（或平台无关），`Drop` 不得再关一次。
            std::mem::forget(self);
            true
        } else {
            false
        }
    }
}

/// 进程级共享作业在非 Windows 上是空实现。调用方据此决定要不要为「没挂上」报警：
/// 非 Windows 上 `assign_*` 恒返回 `false`，那是「本平台没有作业对象」，不是故障，
/// 不该每次 git / 每次开终端都刷一条 warn 把真正的 Windows 失败淹掉。
pub const LIFETIME_JOB_SUPPORTED: bool = cfg!(windows);

/// 把子进程挂进**进程级共享作业**：它可以活过本次调用（守护进程、长期 shell），
/// 但句柄只属于本进程 —— 应用退出（正常 / 崩溃 / 被强杀）时内核关闭句柄，整棵树
/// 一并终止。全局只创建一次、只占一个句柄，不会随调用次数增长。
///
/// 返回 `false` 表示没能建立（极少见），调用方继续按原方式工作即可。
pub fn assign_to_lifetime_job(child: &std::process::Child) -> bool {
    assign_raw(imp::raw_handle_std(child))
}

/// 同 [`assign_to_lifetime_job`]，用于 tokio 的 [`Child`]（终端会话等异步 spawn 点）。
pub fn assign_tokio_to_lifetime_job(child: &Child) -> bool {
    match imp::raw_handle_tokio(child) {
        Some(h) => assign_raw(h),
        None => false,
    }
}

fn assign_raw(process: imp::Raw) -> bool {
    static JOB: std::sync::Mutex<Option<JobHandle>> = std::sync::Mutex::new(None);
    let mut guard = JOB.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = imp::create().map(JobHandle);
        if guard.is_none() {
            return false;
        }
    }
    match guard.as_ref() {
        Some(job) => imp::assign(job.0, process),
        None => false,
    }
}

// ─── 幸存者登记处 ────────────────────────────────────────────────────────────
//
// 见模块文档「幸存者登记处」一节。登记处是**进程级**的：句柄只属于本进程，
// 应用退出（含崩溃 / 被强杀）时内核关闭句柄 → 整棵树终止。

struct SurvivorEntry {
    handle: imp::Survivor,
    owner: String,
}

static SURVIVORS: std::sync::Mutex<Vec<SurvivorEntry>> = std::sync::Mutex::new(Vec::new());

/// 登记处硬上限。每条登记占一个内核作业句柄；命令可以跑上千次，不能让句柄无界
/// 增长。满了就淘汰最早的一条 —— 被淘汰的树随句柄关闭而终止（宁可少留一个守护
/// 进程，也不能留下一个没人管的作业）。
const MAX_SURVIVORS: usize = 96;

fn survivors() -> std::sync::MutexGuard<'static, Vec<SurvivorEntry>> {
    SURVIVORS.lock().unwrap_or_else(|e| e.into_inner())
}

/// 把「命令正常结束后故意留下」的进程树过户给登记处：进程继续跑，但**必须**随
/// 本进程一起死。`job` 是 [`JobHandle::adopt`] 的结果，`root_pid` 是直接子进程
/// （Unix 上即进程组 id），`owner` 供 [`terminate_survivors`] 按会话 / 连接器收口。
///
/// 返回 `false` = 没有登记任何东西：作业没建起来（Windows 上意味着这棵树**不**
/// 归我们管，退出时收不回来，调用方应当记日志），或树里已经没有活进程。
pub fn keep_alive_until_exit(job: Option<JobHandle>, root_pid: Option<u32>, owner: &str) -> bool {
    let Some(root_pid) = root_pid else {
        drop(job);
        return false;
    };
    if imp::SURVIVOR_NEEDS_JOB && job.is_none() {
        // 【为什么是 debug 而不是 warn】Windows 上 `adopt` 在「子进程已经退出」时
        // 必然拿不到句柄（tokio 的 `Child::raw_handle` 对已退出的子进程返回 None，
        // `AssignProcessToJobObject` 也可能失败）—— `echo hi` 这种几毫秒就结束的命令
        // 每一条都会走到这里，warn 会把日志刷满。它们本来也没留下任何东西；真正
        // 留下守护进程却没挂上作业的，只可能是「spawn → assign」那几毫秒窗口
        // （见模块文档「已知边界」）。
        tracing::debug!(
            owner,
            "子进程没能挂进作业对象（多半是它已经退出了）：若它留下了守护进程，\
             那个守护进程不会被应用退出带走"
        );
        return false;
    }
    let Some(handle) = imp::adopt_survivor(job, root_pid) else {
        return false;
    };
    let mut guard = survivors();
    // 先清掉已经自然死光的条目：dev server 停了自己退出，句柄必须跟着回收。
    guard.retain(|e| imp::survivor_alive(&e.handle));
    if guard.len() >= MAX_SURVIVORS {
        let evicted = guard.remove(0);
        tracing::warn!(
            owner = %evicted.owner,
            limit = MAX_SURVIVORS,
            "幸存者登记处已满：淘汰最早的一条（它的进程树随之终止）"
        );
    }
    guard.push(SurvivorEntry {
        handle,
        owner: owner.to_string(),
    });
    true
}

/// 终止某个 owner 登记的全部幸存进程树，返回条数。Stop / 删除会话 / 断开连接器
/// 用它把「这个会话留下的东西」清干净。
pub fn terminate_survivors(owner: &str) -> usize {
    if owner.is_empty() {
        return 0;
    }
    let mut guard = survivors();
    let mut hit = 0usize;
    guard.retain(|e| {
        if e.owner == owner {
            imp::kill_survivor(&e.handle);
            hit += 1;
            false
        } else {
            true
        }
    });
    hit
}

/// 终止登记处里的**全部**幸存进程树，返回条数。应用退出前的显式收口（Windows 上
/// 内核本来就会做，这一步只是让日志 / 时序可控）。
pub fn terminate_all_survivors() -> usize {
    let mut guard = survivors();
    let n = guard.len();
    for e in guard.drain(..) {
        imp::kill_survivor(&e.handle);
    }
    n
}

/// 丢弃已经没有活进程的登记条目，返回清掉的条数。
pub fn prune_survivors() -> usize {
    let mut guard = survivors();
    let before = guard.len();
    guard.retain(|e| imp::survivor_alive(&e.handle));
    before - guard.len()
}

/// 当前登记条数（测试 / 诊断用）。
pub fn survivor_count() -> usize {
    survivors().len()
}

/// 测试专用：登记处是**进程级**的，`terminate_all_survivors` 会杀掉本进程里所有
/// 用例登记的树。凡是碰登记处的用例都必须先拿这把锁，否则并行跑时会互相误杀
/// （实测：一条用例的「守护进程还活着」被另一条的 `terminate_all` 打掉）。
///
/// ⚠ 这里写 `#[cfg(all(test, windows))]` 而不是裸的 test 条件属性：
/// `desktop/test/no-window-contract.test.js` 的 `stripTestModules` 只认**字面量**
/// 的 `cfg(test)` 属性（不带 all(...)），并且是「从属性往后找下一个 mod 关键字」来
/// 定切除范围 —— 挂在 use / fn / static 上的这种属性（以及注释里出现它的字面量）
/// 会让它切错位置，把本该被 `stripNonWindowsCfg` 切掉的非 Windows 分支留下来，
/// 于是 `kill` 的 spawn 被误报成裸 spawn。
#[cfg(all(test, windows))]
pub(crate) static REGISTRY_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// ─── 在途登记（仅 Unix 有意义） ──────────────────────────────────────────────
//
// Windows 上在途命令的作业句柄在调用方的栈上，进程一死内核就关句柄；Unix 上
// 只有进程组 id，所以必须自己记下来，收到 SIGTERM 时才有东西可杀。

static INFLIGHT: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());

/// 记下一个正在运行的命令（`root_pid` = 进程组 id）。Windows 上是空操作。
pub fn track_inflight(root_pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = root_pid {
        INFLIGHT.lock().unwrap_or_else(|e| e.into_inner()).push(pid);
    }
    #[cfg(not(unix))]
    let _ = root_pid;
}

/// 撤销一个在途登记（命令已结束，无论是被杀还是正常退出）。Windows 上是空操作。
pub fn untrack_inflight(root_pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = root_pid {
        INFLIGHT
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|p| *p != pid);
    }
    #[cfg(not(unix))]
    let _ = root_pid;
}

/// 退出前清扫：终止全部幸存进程树 + 仍在途的命令。Unix 的终止钩子用它。
pub fn sweep_for_exit() -> usize {
    let survivors_killed = terminate_all_survivors();
    let inflight: Vec<u32> = {
        let mut g = INFLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *g)
    };
    for pgid in inflight {
        imp::kill_process_group(pgid);
    }
    survivors_killed
}

/// 安装终止钩子（Unix：SIGTERM / SIGINT / SIGHUP 时清扫后退出；Windows：空操作
/// —— 内核在进程消失时自己会终止所有作业）。**必须在 tokio 运行时里调用**。
pub fn install_termination_hook() {
    #[cfg(unix)]
    {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            tokio::spawn(async {
                use tokio::signal::unix::{signal, SignalKind};
                let mut term = match signal(SignalKind::terminate()) {
                    Ok(s) => s,
                    Err(_) => return,
                };
                let mut int = match signal(SignalKind::interrupt()) {
                    Ok(s) => s,
                    Err(_) => return,
                };
                let mut hup = match signal(SignalKind::hangup()) {
                    Ok(s) => s,
                    Err(_) => return,
                };
                tokio::select! {
                    _ = term.recv() => {}
                    _ = int.recv() => {}
                    _ = hup.recv() => {}
                }
                let n = sweep_for_exit();
                tracing::warn!(survivors = n, "收到终止信号：已清扫登记在册的后台进程树");
                // 给内核一点时间把 SIGKILL 发出去，再以「被信号终止」的常见退出码结束。
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                std::process::exit(143);
            });
        });
    }
}

#[cfg(windows)]
mod imp {
    use super::Child;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    #[cfg(all(test, windows))]
    use windows_sys::Win32::System::JobObjects::{IsProcessInJob, JobObjectBasicProcessIdList};

    pub(super) type Raw = HANDLE;

    /// 幸存者 = 独占作业本身：句柄过户给登记处，进程继续跑，但只活到本进程消失。
    pub(super) type Survivor = super::JobHandle;

    /// Windows 上没有作业就无从谈起「退出时带走」。
    pub(super) const SURVIVOR_NEEDS_JOB: bool = true;

    // SAFETY: 作业句柄是进程级内核对象，不绑定线程；跨线程传递/共享安全。
    unsafe impl Send for super::JobHandle {}
    unsafe impl Sync for super::JobHandle {}

    impl Drop for super::JobHandle {
        fn drop(&mut self) {
            // KILL_ON_JOB_CLOSE：句柄一关，内核终止作业内全部进程。
            // SAFETY: 句柄由 CreateJobObjectW 创建且未被别处关闭。
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    /// 创建一个带 KILL_ON_JOB_CLOSE 的空作业（尚未装入任何进程）。
    pub(super) fn create() -> Option<Raw> {
        // SAFETY: 全部为 Win32 直接调用；参数为 null 或刚创建的句柄，结构体按
        // 约定零初始化后只填 LimitFlags。
        unsafe {
            let job: HANDLE = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                tracing::warn!("CreateJobObjectW 失败：子进程退回「只杀直接子进程」");
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                core::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                CloseHandle(job);
                tracing::warn!("SetInformationJobObject 失败：子进程退回「只杀直接子进程」");
                return None;
            }
            Some(job)
        }
    }

    /// 把一个进程句柄装进作业。
    pub(super) fn assign(job: Raw, process: Raw) -> bool {
        // SAFETY: 两个句柄此刻均有效。
        unsafe { AssignProcessToJobObject(job, process) != 0 }
    }

    pub(super) fn raw_handle_std(child: &std::process::Child) -> Raw {
        use std::os::windows::io::AsRawHandle;
        child.as_raw_handle() as HANDLE
    }

    /// tokio 的 Child 在 Windows 上提供 raw_handle()（子进程已被回收时为 None）。
    pub(super) fn raw_handle_tokio(child: &Child) -> Option<Raw> {
        child.raw_handle().map(|h| h as HANDLE)
    }

    pub(super) fn adopt(child: &Child) -> Option<Raw> {
        let process = match raw_handle_tokio(child) {
            Some(h) => h,
            None => {
                // 静默降级会让「整树回收」看起来仍然生效，实际只杀得到直接子进程。
                tracing::warn!("子进程句柄不可用（已被回收）：整树回收退回「只杀直接子进程」");
                return None;
            }
        };
        let job = create()?;
        if assign(job, process) {
            Some(job)
        } else {
            // SAFETY: 刚创建、尚未装入任何进程的句柄。
            unsafe { CloseHandle(job) };
            tracing::warn!("AssignProcessToJobObject 失败：子进程退回「只杀直接子进程」");
            None
        }
    }

    pub(super) fn adopt_std(child: &std::process::Child) -> Option<Raw> {
        let job = create()?;
        if assign(job, raw_handle_std(child)) {
            Some(job)
        } else {
            // SAFETY: 刚创建、尚未装入任何进程的句柄。
            unsafe { CloseHandle(job) };
            None
        }
    }

    pub(super) fn terminate(job: Raw) {
        // SAFETY: 句柄在 JobHandle 存活期间有效。
        unsafe {
            TerminateJobObject(job, 1);
        }
    }

    /// 作业里当前还有多少活进程；查询失败返回 `None`。
    pub(super) fn active_processes(job: &super::JobHandle) -> Option<u32> {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: 结构体按约定零初始化，长度按实际大小传入。
        let ok = unsafe {
            QueryInformationJobObject(
                job.0,
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut core::ffi::c_void,
                core::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            None
        } else {
            Some(info.ActiveProcesses)
        }
    }

    /// 进程是否已经在某个作业里（测试用：证明「没漏网」不是靠猜）。
    #[cfg(all(test, windows))]
    pub(super) fn is_in_job(job: &super::JobHandle, process: Raw) -> bool {
        let mut in_job: windows_sys::core::BOOL = 0;
        // SAFETY: 两个句柄此刻均有效。
        unsafe { IsProcessInJob(process, job.0, &mut in_job) != 0 && in_job != 0 }
    }

    /// 作业里当前的进程 PID 列表（测试用：只断言**自己这棵树**里的进程，不受
    /// 并行跑的其它用例影响 —— 用全局 `tasklist` 差集做断言会互相串台）。
    #[cfg(all(test, windows))]
    pub(super) fn job_pids(job: &super::JobHandle) -> Vec<u32> {
        const CAP: usize = 64;
        #[repr(C)]
        struct PidList {
            assigned: u32,
            in_list: u32,
            pids: [usize; CAP],
        }
        let mut list = PidList {
            assigned: 0,
            in_list: 0,
            pids: [0; CAP],
        };
        // SAFETY: 缓冲区按 `JOBOBJECT_BASIC_PROCESS_ID_LIST` 头部 + CAP 个 PID 分配，
        // 长度按实际大小传入。
        let ok = unsafe {
            QueryInformationJobObject(
                job.0,
                JobObjectBasicProcessIdList,
                &mut list as *mut _ as *mut core::ffi::c_void,
                core::mem::size_of::<PidList>() as u32,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Vec::new();
        }
        let n = (list.in_list as usize).min(CAP);
        list.pids[..n].iter().map(|p| *p as u32).collect()
    }

    pub(super) fn adopt_survivor(
        job: Option<super::JobHandle>,
        _root_pid: u32,
    ) -> Option<super::JobHandle> {
        let job = job?;
        match active_processes(&job) {
            // 树里已经没有活进程：直接 drop（空作业没什么可杀的），不占登记名额。
            Some(0) => None,
            // 查询失败也留着：宁可多占一个句柄，绝不放过一棵没人管的树。
            _ => Some(job),
        }
    }

    pub(super) fn kill_survivor(handle: &super::JobHandle) {
        handle.terminate();
        // 句柄随条目 drop 关闭；KILL_ON_JOB_CLOSE 保证没有漏网的。
    }

    pub(super) fn survivor_alive(handle: &super::JobHandle) -> bool {
        !matches!(active_processes(handle), Some(0))
    }

    /// Windows 上在途命令由独占作业句柄负责（进程消失即关句柄），无需按组补杀。
    pub(super) fn kill_process_group(_pgid: u32) {}

    /// 清掉 `KILL_ON_JOB_CLOSE` 后关闭句柄：作业里已存在的进程继续运行。
    /// 清标志失败则**不关**句柄（返回 `false`，由 `Drop` 兜底杀树）。
    pub(super) fn release(job: Raw) -> bool {
        // SAFETY: 全部为 Win32 直接调用；结构体零初始化后只填 LimitFlags。
        unsafe {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = 0;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                core::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                tracing::warn!("清掉 KILL_ON_JOB_CLOSE 失败：作业句柄保留，回到「结束时杀整棵树」");
                return false;
            }
            CloseHandle(job);
            true
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Child;

    /// 非 Windows 不引入进程组/会话改动，行为与改动前一致。
    pub(super) type Raw = ();

    pub(super) fn create() -> Option<Raw> {
        None
    }

    pub(super) fn assign(_job: Raw, _process: Raw) -> bool {
        false
    }

    pub(super) fn raw_handle_std(_child: &std::process::Child) -> Raw {}

    pub(super) fn raw_handle_tokio(_child: &Child) -> Option<Raw> {
        None
    }

    pub(super) fn adopt(_child: &Child) -> Option<Raw> {
        None
    }

    pub(super) fn adopt_std(_child: &std::process::Child) -> Option<Raw> {
        None
    }

    pub(super) fn terminate(_job: Raw) {}

    /// 非 Windows 没有作业对象：无事可做，恒算「已释放」。
    pub(super) fn release(_job: Raw) -> bool {
        true
    }

    /// 非 Windows 没有作业对象：幸存者 = 进程组 id（`run_command_live` 用
    /// `process_group(0)` 建组，守护进程与根 shell 同组）。
    pub(super) type Survivor = u32;

    pub(super) const SURVIVOR_NEEDS_JOB: bool = false;

    pub(super) fn adopt_survivor(job: Option<super::JobHandle>, root_pid: u32) -> Option<u32> {
        drop(job);
        Some(root_pid)
    }

    pub(super) fn kill_survivor(pgid: &u32) {
        kill_process_group(*pgid);
    }

    pub(super) fn survivor_alive(pgid: &u32) -> bool {
        run_kill(["-0", &format!("-{}", pgid)]).unwrap_or(false)
    }

    /// 杀掉整个进程组（负号 = 组）。组里可能已经没有任何进程，失败无所谓。
    pub(super) fn kill_process_group(pgid: u32) {
        let _ = run_kill(["-KILL", &format!("-{}", pgid)]);
    }

    /// `kill <args>`，返回退出码是否成功。走 `no_window` 空实现只是为了让全仓
    /// 扫描契约（desktop/test/no-window-contract.test.js，它对**非 Windows 分支
    /// 同样**要求每个 spawn 都在窗口里出现 flag / no_window）保持成立。
    fn run_kill(args: [&str; 2]) -> Option<bool> {
        let mut cmd = std::process::Command::new("kill");
        cmd.args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        no_window(&mut cmd);
        cmd.status().ok().map(|s| s.success())
    }

    /// 非 Windows 没有控制台窗口这回事：空实现。
    fn no_window(_: &mut std::process::Command) {}
}

#[cfg(all(test, windows))]
mod tests {
    use super::JobHandle;
    // 契约：内核所有子进程 spawn 都必须抑制控制台窗口（desktop/test/no-window-contract.test.js）。
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;
    use tokio::process::Command;

    fn pid_alive(pid: &str) -> bool {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {}", pid), "/FO", "CSV", "/NH"])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output()
            .expect("tasklist");
        // 【2026-12-25 修正】旧实现判 `contains("ping.exe")`：tasklist 实际输出
        // 大写的 `PING.EXE`，所以这个函数**恒为 false** —— 「进程已死」这类断言
        // 全部假通过（当初「作业对象杀掉整棵树」就是这么被证明的，其实没被证明）。
        // 改为按 CSV 第二列（PID）精确匹配：与 locale、与镜像名大小写都无关。
        String::from_utf8_lossy(&out.stdout).lines().any(|l| {
            l.split(',')
                .nth(1)
                .map(|s| s.trim_matches('"').trim() == pid)
                .unwrap_or(false)
        })
    }

    /// 回归测试：`Child::kill()` 只杀得到 cmd.exe，孙进程 ping.exe 会变孤儿；
    /// 作业对象必须把**整棵树**带走。这正是「GWork 组下攒出 5 个 Node」的那个缺陷。
    #[tokio::test]
    async fn job_terminates_the_whole_tree_not_just_the_direct_child() {
        // cmd.exe 是「直接子进程」，ping.exe 是孙进程 —— 与 npx.cmd 的形状一致。
        let mut child = Command::new("cmd.exe")
            .args(["/c", "ping", "-n", "60", "127.0.0.1"])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn cmd");
        let job = JobHandle::adopt(&child).expect("作业对象必须创建成功");

        // 等孙进程真的起来（只认**自己这棵作业树**里的 ping，不受并行用例影响）。
        let mut grandchildren: Vec<String> = Vec::new();
        for _ in 0..40 {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            grandchildren = job_ping_pids(&job);
            if !grandchildren.is_empty() {
                break;
            }
        }
        assert!(
            !grandchildren.is_empty(),
            "测试前提不成立：作业里没有观察到孙进程 ping.exe（作业进程列表 {:?}）",
            super::imp::job_pids(&job)
        );

        job.terminate();
        let _ = child.wait().await;
        for _ in 0..40 {
            if grandchildren.iter().all(|p| !pid_alive(p)) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }

        for pid in &grandchildren {
            assert!(
                !pid_alive(pid),
                "孙进程 {} 仍然存活 —— 整树回收失效（孤儿泄漏）",
                pid
            );
        }
    }

    // ── 幸存者登记处 ────────────────────────────────────────────────────────

    fn tasklist_row(pid: &str) -> String {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {}", pid), "/FO", "CSV", "/NH"])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default()
    }

    fn image_of(pid: &str) -> String {
        tasklist_row(pid)
            .split(',')
            .next()
            .unwrap_or("")
            .trim_matches('"')
            .to_ascii_uppercase()
    }

    /// 这棵作业树里的 ping.exe（守护进程本体）。
    fn job_ping_pids(job: &JobHandle) -> Vec<String> {
        super::imp::job_pids(job)
            .into_iter()
            .map(|p| p.to_string())
            .filter(|p| image_of(p).contains("PING"))
            .collect()
    }

    async fn wait_until_dead(pids: &[String]) {
        for _ in 0..40 {
            if pids.iter().all(|p| !pid_alive(p)) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    }

    fn spawn_detached_daemon(
        dir: &std::path::Path,
    ) -> (tokio::process::Child, Option<u32>, JobHandle) {
        // `start /b`：根 shell 立刻返回，内层 cmd + ping 继续跑 —— 正是「命令正常
        // 结束、它故意留下守护进程」的形状（agent-browser / dev server / nohup）。
        let mut c = Command::new("cmd.exe");
        c.args([
            "/c",
            "start",
            "/b",
            "cmd",
            "/c",
            "ping -n 60 127.0.0.1 >nul",
        ])
        .current_dir(dir)
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        let child = c.spawn().expect("spawn cmd");
        // 与生产一致：**spawn 之后立刻**挂作业。根 shell 是几毫秒就退出的进程，
        // 中间插任何一步（哪怕再 spawn 一个）都会让 assign 赶不上（实测过）。
        let job = JobHandle::adopt(&child).expect("作业对象必须创建成功");
        let pid = child.id();
        (child, pid, job)
    }

    /// 幸存者登记处的核心契约：命令正常结束、根 shell 已退出之后，它留下的守护
    /// 进程**仍在作业里**（`IsProcessInJob` + 活动进程数实测，不靠「没报错」推断），
    /// 因此应用退出时句柄一关就会被内核带走；按 owner 收口同样必须清干净。
    #[tokio::test]
    async fn kept_survivors_stay_in_a_job_the_app_owns() {
        // 登记处是进程级的：并行跑的其它用例若同时 `terminate_all_survivors` 会误杀
        // 这里登记的树，所以碰登记处的用例串行。
        let _registry = super::REGISTRY_TEST_LOCK.lock().await;
        let dir = std::env::temp_dir().join(format!("gwork-keep-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let (mut child, pid, job) = spawn_detached_daemon(&dir);
        // 根进程确实在作业里（不是「assign 返回 true 就算数」）。
        let raw = child
            .raw_handle()
            .map(|h| h as windows_sys::Win32::Foundation::HANDLE);
        assert!(
            raw.map(|h| super::imp::is_in_job(&job, h)).unwrap_or(false),
            "根进程没进作业：后续一切收口都是空话"
        );
        // 根 shell 立刻退出。
        let _ = child.wait().await;
        let mut grandchildren: Vec<String> = Vec::new();
        for _ in 0..40 {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            grandchildren = job_ping_pids(&job);
            if !grandchildren.is_empty() {
                break;
            }
        }
        assert!(
            !grandchildren.is_empty(),
            "测试前提不成立：作业里没有观察到守护进程 ping.exe（作业进程列表 {:?}）",
            super::imp::job_pids(&job)
        );
        assert!(
            matches!(super::imp::active_processes(&job), Some(n) if n > 0),
            "根 shell 退出后作业里应当仍有守护进程"
        );

        // 过户给登记处：守护进程必须**继续活着**（agent-browser 会话 / dev server
        // 靠这条），但从此只活到本进程消失为止。
        assert!(super::keep_alive_until_exit(Some(job), pid, "owner-kept"));
        assert!(super::survivor_count() >= 1);
        for g in &grandchildren {
            assert!(
                pid_alive(g),
                "登记不该杀掉守护进程 {}（agent-browser 会话会丢）",
                g
            );
        }

        // 按 owner 收口（Stop / 删除会话 / 断开连接器走这条）。
        assert_eq!(super::terminate_survivors("owner-kept"), 1);
        assert_eq!(
            super::terminate_survivors("owner-kept"),
            0,
            "重复收口必须幂等"
        );
        wait_until_dead(&grandchildren).await;
        for g in &grandchildren {
            assert!(!pid_alive(g), "按 owner 收口后守护进程 {} 仍然存活", g);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// [`terminate_all_survivors`] 必须一次清掉所有 owner 的树（应用退出前的收口）。
    #[tokio::test]
    async fn terminate_all_survivors_clears_every_owner() {
        let _registry = super::REGISTRY_TEST_LOCK.lock().await;
        let dir = std::env::temp_dir().join(format!("gwork-keepall-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let (mut c1, p1, j1) = spawn_detached_daemon(&dir);
        let (mut c2, p2, j2) = spawn_detached_daemon(&dir);
        let _ = c1.wait().await;
        let _ = c2.wait().await;
        let mut grandchildren: Vec<String> = Vec::new();
        for _ in 0..40 {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            grandchildren = job_ping_pids(&j1);
            grandchildren.extend(job_ping_pids(&j2));
            if grandchildren.len() >= 2 {
                break;
            }
        }
        assert!(
            grandchildren.len() >= 2,
            "测试前提不成立：两棵作业树里没各出现一个守护进程（{:?}）",
            grandchildren
        );
        assert!(super::keep_alive_until_exit(Some(j1), p1, "owner-a"));
        assert!(super::keep_alive_until_exit(Some(j2), p2, "owner-b"));

        assert!(super::terminate_all_survivors() >= 2);
        wait_until_dead(&grandchildren).await;
        for g in &grandchildren {
            assert!(!pid_alive(g), "terminate_all 之后守护进程 {} 仍然存活", g);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── 端到端：宿主进程消失 = 守护进程消失 ─────────────────────────────────

    const HELPER_DIR: &str = "GWORK_PROCJOB_OWNER_DIR";
    const HELPER_MODE: &str = "GWORK_PROCJOB_OWNER_MODE";
    const HELPER_TEST: &str = "mcp::procjob::tests::survivor_owner_helper";

    /// 辅助进程：扮演「应用进程」——拉起一个守护进程，然后**持有**（或故意不持有）
    /// 作业句柄，直到被测试强杀。`#[ignore]` 让它平时不跑，只有被下面的用例用
    /// `current_exe()` 拉起来时才执行。
    #[tokio::test]
    #[ignore = "helper process for survivor_owner_death_kills_the_kept_tree"]
    async fn survivor_owner_helper() {
        let Ok(dir) = std::env::var(HELPER_DIR) else {
            return;
        };
        let mode = std::env::var(HELPER_MODE).unwrap_or_default();
        let dir = std::path::PathBuf::from(dir);
        let mut c = Command::new("cmd.exe");
        c.args([
            "/c",
            "start",
            "/b",
            "cmd",
            "/c",
            "ping -n 4 127.0.0.1 >nul && echo alive > alive.txt",
        ])
        .current_dir(&dir)
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        let mut child = c.spawn().expect("spawn cmd");
        let pid = child.id();
        // 对照组**不**建作业：宿主被强杀后守护进程必须照样写标记（证明这个用例
        // 真的能观测到「宿主死了、后台还在跑」）。
        let job = if mode == "job" {
            JobHandle::adopt(&child)
        } else {
            None
        };
        let _ = child.wait().await; // 根 shell 立刻退出
        if mode == "job" {
            assert!(
                super::keep_alive_until_exit(job, pid, "helper"),
                "登记必须成功（守护进程此刻还在跑）"
            );
        }
        std::fs::write(dir.join("ready.txt"), "1").expect("write ready");
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    }

    async fn run_owner_case(mode: &str, expect_marker: bool) {
        let dir =
            std::env::temp_dir().join(format!("gwork-owner-{}-{}", mode, uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let mut helper = std::process::Command::new(std::env::current_exe().expect("current_exe"))
            .args([
                "--exact",
                HELPER_TEST,
                "--ignored",
                "--nocapture",
                "--test-threads",
                "1",
            ])
            .env(HELPER_DIR, &dir)
            .env(HELPER_MODE, mode)
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn helper");
        let ready = dir.join("ready.txt");
        let mut is_ready = false;
        for _ in 0..200 {
            if ready.is_file() {
                is_ready = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        if !is_ready {
            let _ = helper.kill();
            let _ = helper.wait();
            panic!(
                "辅助进程没起来（{} 没被跑到？）：mode={} dir={}",
                HELPER_TEST,
                mode,
                dir.display()
            );
        }
        // 强杀宿主 —— 崩溃 / 被任务管理器结束 / `taskkill /F` 都是这个形状。
        let _ = helper.kill();
        let _ = helper.wait();

        let marker = dir.join("alive.txt");
        if expect_marker {
            let mut found = false;
            for _ in 0..200 {
                if marker.is_file() {
                    found = true;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            assert!(
                found,
                "对照组失败：宿主被强杀后守护进程居然没活下来（测试观测不到泄漏，结论无意义）"
            );
        } else {
            tokio::time::sleep(std::time::Duration::from_secs(8)).await;
            assert!(
                !marker.is_file(),
                "宿主进程已死，它登记的守护进程却写出了标记 —— 应用退出后后台进程还在跑"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端证明（不是推断）：宿主进程被**强杀**时，它持有的作业句柄由内核关闭，
    /// 登记在册的守护进程树随之终止。先跑对照组（不建作业 → 守护进程活着），再跑
    /// 实验组（登记 → 守护进程必须死）。
    #[tokio::test]
    async fn survivor_owner_death_kills_the_kept_tree() {
        run_owner_case("control", true).await;
        run_owner_case("job", false).await;
    }
}
