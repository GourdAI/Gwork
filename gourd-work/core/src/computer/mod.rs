//! `computer` — 电脑控制（Computer Use）的平台层。
//!
//! 本模块只负责**把动作落到真实桌面**与**把桌面读成图片**，不含任何模型
//! 面向的语义（工具 schema、坐标契约、审批策略都在 `tools/computer.rs`）。
//!
//! # 为什么自己调 Win32 而不用 enigo / xcap
//!
//! 1. 本仓库是 `x86_64-pc-windows-gnu` 工具链，enigo/xcap 的依赖链在这里没有
//!    验证过；`windows-sys` 与 `png` 已在 `Cargo.lock` 里，零新增下载，离线可构建。
//! 2. 真正要判错的点，现成库恰恰不给判定结果：
//!    - UIPI：中等完整性进程向管理员窗口 `SendInput` 会被**内核静默丢弃**，
//!      返回 0 且不报错。必须自己检查插入数量并抛错，而不是假装成功。
//!    - 安全桌面（锁屏 / UAC 弹窗 / Ctrl+Alt+Del）：与用户桌面内核级隔离，
//!      既读不到像素也注入不了输入。必须用 `OpenInputDesktop` 主动判别，
//!      并把「锁屏」与「UAC 弹窗」区分开（把 UAC 报成锁屏是 trycua#8804 的真 bug）。
//!    - 高 DPI：`GetSystemMetrics` / `GetCursorPos` 返回虚拟化值还是物理值，
//!      取决于线程 DPI 感知模式；查询期间必须临时切到 per-monitor aware 并恢复。
//!
//! # 非 Windows 平台
//!
//! 平台层整体 `#[cfg(windows)]`；其它平台提供返回明确拒绝的同名入口，
//! 这样上层工具代码不需要到处 `cfg`，模型拿到的是一句可执行的拒绝而不是
//! 「Unknown tool」。

pub mod frame;
pub mod geometry;

#[cfg(windows)]
pub mod platform;

#[cfg(not(windows))]
pub mod platform_stub;

#[cfg(windows)]
pub use platform as imp;
#[cfg(not(windows))]
pub use platform_stub as imp;

pub use frame::{Frame, FrameRegistry, FRAME_TTL_MS, MAX_FRAMES_PER_SESSION};
pub use geometry::{DisplayGeometry, VirtualDesktop};
