//! webview_mem.rs —— WebView2 后台内存控制（借鉴 loopra/mygo 的常驻内存口径）。
//!
//! ## 为什么需要它
//!
//! 本壳「关窗口 = 收进托盘」，进程与 WebView2 常驻后台。WebView2 默认按前台
//! 浏览器的内存策略运行：渲染缓存、JS 堆、GPU 资源全量保留 —— 窗口藏起来后
//! 这些内存一个字节都不会还。对比项目 loopra（mygo 壳）宣传的低常驻内存，
//! 我们缺的不是框架，而是这一条 WebView2 原生能力：
//!
//! `ICoreWebView2_19::SetMemoryUsageTargetLevel(LOW)` —— 微软官方给后台/托盘
//! 应用准备的内存目标档位，触发渲染引擎激进回收（丢弃缓存、压缩 JS 堆），
//! 官方文档口径可省数百 MB；窗口回到前台时设回 `NORMAL` 即刻恢复性能。
//!
//! ## 为什么不用 TrySuspend
//!
//! `ICoreWebView2_3::TrySuspend` 能把内存压到更低，但会**冻结整个页面**：
//! 本壳的流式渲染、任务监控、设备中转心跳全都跑在页面 JS 里，托盘常驻的
//! 全部意义就是「窗口藏了任务照跑」。LOW 档只回收内存、不停脚本，是这里
//! 唯一正确的档位。
//!
//! ## 接线方式
//!
//! Tauri 没有暴露该 API，但 `WebviewWindow::with_webview` 在 Windows 上会把
//! `PlatformWebview`（含 WebView2 controller）送进回调，且回调保证在 UI 线程
//! 执行（COM 调用安全）。controller → CoreWebView2 → cast 到 _19 接口即可。
//! 旧运行时没有 _19 时 cast 失败，静默跳过（功能退化，不影响其它行为）。

use tauri::{AppHandle, Manager};

use crate::ipc_bridge::MAIN_WINDOW_LABEL;

/// 窗口收进托盘：把 WebView2 内存目标降到 LOW（激进回收，脚本照跑）。
pub fn on_hidden(app: &AppHandle) {
    set_memory_level(app, true);
}

/// 窗口回到前台：恢复 NORMAL 档，渲染性能立刻回来。
pub fn on_shown(app: &AppHandle) {
    set_memory_level(app, false);
}

fn set_memory_level(app: &AppHandle, low: bool) {
    #[cfg(windows)]
    {
        let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
            return;
        };
        let _ = win.with_webview(move |platform| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows_core::Interface;
            // SAFETY: with_webview 的回调在 UI 线程执行（tauri-runtime-wry 的
            // WithWebview 消息在事件循环内派发），COM 接口调用线程安全。
            unsafe {
                let Ok(core) = platform.controller().CoreWebView2() else {
                    return;
                };
                // 旧 WebView2 运行时没有 _19（SDK 1.0.1518.46+）：cast 失败即跳过。
                let Ok(v19) = core.cast::<ICoreWebView2_19>() else {
                    tracing::debug!("WebView2 运行时无 ICoreWebView2_19，跳过内存档位调节");
                    return;
                };
                let level = if low {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                } else {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                };
                match v19.SetMemoryUsageTargetLevel(level) {
                    Ok(()) => tracing::info!(low, "WebView2 内存档位已切换"),
                    Err(e) => tracing::warn!("SetMemoryUsageTargetLevel 失败: {}", e),
                }
            }
        });
    }
    #[cfg(not(windows))]
    {
        // macOS/WKWebView 与 Linux/WebKitGTK 无对应公开 API；进程内存由系统
        // 页面压缩/交换管理，这里保持空实现（接口跨平台统一，调用方免 cfg）。
        let _ = (app, low);
    }
}

#[cfg(test)]
mod tests {
    //! 源码级契约（与 tray.rs 的护栏同法）：内存调节必须真实接线到
    //! 「藏窗口/显窗口」两条路径，且档位语义不得颠倒。

    fn src(name: &str) -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src")
            .join(name);
        std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("读取 {} 失败: {}", path.display(), e))
    }

    fn code_only(source: &str) -> String {
        source
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn module_declared_and_wired_both_directions() {
        let lib = code_only(&src("lib.rs"));
        assert!(
            lib.contains("mod webview_mem;"),
            "lib.rs 必须声明 mod webview_mem;"
        );
        assert!(
            lib.contains("webview_mem::on_hidden"),
            "藏窗口路径（CloseRequested→hide）必须调 on_hidden 降内存"
        );
        assert!(
            lib.contains("webview_mem::on_shown"),
            "显窗口路径必须调 on_shown 恢复内存档位，否则回前台后渲染一直处在低内存档"
        );
        let tray = code_only(&src("tray.rs"));
        assert!(
            tray.contains("webview_mem::on_hidden") && tray.contains("webview_mem::on_shown"),
            "托盘左键切换显隐两条分支都必须接线内存档位"
        );
    }

    #[test]
    fn uses_low_not_suspend() {
        let mem = code_only(&src("webview_mem.rs"));
        assert!(
            mem.contains("SetMemoryUsageTargetLevel"),
            "必须走 SetMemoryUsageTargetLevel（LOW 档回收内存但脚本照跑）"
        );
        // 断言字面量拆开拼接：避免本测试自身的字符串命中扫描（tray.rs 同法）
        let forbidden_call = format!(".{}(", "TrySuspend");
        assert!(
            !mem.contains(&forbidden_call),
            "禁止 TrySuspend：会冻结页面 JS，托盘常驻期间任务监控/流式渲染全部停摆"
        );
        assert!(
            mem.contains("COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW")
                && mem.contains("COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL"),
            "LOW/NORMAL 两档都必须存在（只降不升会让前台渲染永久降级）"
        );
    }
}
