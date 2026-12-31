//! webview_present.rs —— 虚拟显示上 WebView2 合成层丢失后的重挂。
//!
//! ## 现象
//!
//! 窗口落在间接显示（网易 UU 远程 / Microsoft Remote Display Adapter、
//! MuMu、GameViewer 这类虚拟屏）上时，WebView2 的 GPU 合成层偶发整页交不出去：
//! 进程、渲染进程、DOM、自绘关闭按钮都还在，PrintWindow 也能抠出完整界面，
//! 但 DWM 只给宿主窗口留一块纯黑或纯白。关闭按钮是前端 DOM，所以会和页面一起消失。
//!
//! ## 为什么不关 GPU
//!
//! `--disable-gpu` / `--disable-gpu-compositing` 能绕开这条合成路径，但会让
//! **所有机器**的滚动、动画、图层合成改走 CPU。本模块不做这件事：物理屏上
//! 一个像素都不改，GPU 进程、显存预算、渲染线程数都保持 WebView2 默认值。
//!
//! ## 修法
//!
//! 只在窗口所在显示器是虚拟/间接显示时，把控制器的可视状态和边界按原值
//! 重放一遍，并通知父窗口位置变化。这是一次 COM 调用，不分配渲染资源、
//! 不新建进程、不常驻线程。物理屏直接返回。旧运行时没有控制器时静默跳过。
//!
//! ## 性能口径（为什么要有结论缓存）
//!
//! `Moved` / `Resized` 在拖窗口时每秒能打上百次。判定「是不是虚拟屏」要调
//! `MonitorFromWindow` + `GetMonitorInfoW` + 枚举适配器，其中还要把 UTF-16
//! 设备串转成 `String` 再 `to_ascii_uppercase`（每个事件 4 次堆分配）。
//! 所以判定结果按 **GDI 设备名**缓存：同一块显示器上只做两次 GDI 调用和一次
//! 64 字节数组比较，零堆分配；只有换了显示器或结论超过 5 秒才重新枚举。
//! 重挂本身另有 1 秒节流，拖动过程中最多每秒一次。
//!
//! ## 判定必须走「适配器」而不是「显示器」
//!
//! 【本机实测】`MONITORINFOEXW.szDevice` 是 `\\.\DISPLAY49` 这种 **GDI 适配器名**。
//! 拿它再调一次 `EnumDisplayDevicesW(szDevice, 0, …, EDD_GET_DEVICE_INTERFACE_NAME)`
//! 返回的是该适配器下的**显示器子设备**，本机实测 DeviceID =
//! `\\?\DISPLAY#Default_Monitor#1&c528b8a&0&UID256#{e6f07b5f-…}`、
//! DeviceString = `Generic PnP Monitor` —— 两者都**不含** IndirectDisplay / RdpIdd，
//! 于是虚拟屏会被判成物理屏，重挂永远不触发。
//! 真正带标记的是**适配器级**枚举 `EnumDisplayDevicesW(NULL, i, …, 0)`：
//! 本机实测 DeviceID = `RdpIdd_IndirectDisplay`、DeviceString =
//! `Microsoft Remote Display Adapter`。本模块按 DeviceName 匹配 szDevice 后取这一级。

use tauri::{AppHandle, Manager};

use crate::ipc_bridge::MAIN_WINDOW_LABEL;

/// 窗口显示、移动、缩放或 DPI 变化后调用。物理屏是空操作。
pub fn on_window_settled(app: &AppHandle) {
    #[cfg(windows)]
    {
        let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
            return;
        };
        let Ok(hwnd) = win.hwnd() else {
            return;
        };
        // 先节流（消费额度）再探测：拖窗口时 Moved/Resized 每秒能打上百次，
        // 绝大多数事件在这一行就返回。顺序反过来会让物理屏用户每次事件都白做
        // 一次 GDI 探测。额度在「判定为物理屏」时也会被消费 —— 换来的是探测 +
        // 重挂整体每 1000ms 最多一次的硬上限；代价是窗口刚从物理屏拖到虚拟屏时，
        // 重挂最多延后 1 秒，之后的 Moved 事件会补上。
        if !reattach_due() {
            return;
        }
        // 读失败按物理屏处理：宁可不修，也不在正常机器上多打一次合成。
        if !host_is_virtual_display(hwnd.0 as isize) {
            return;
        }
        let _ = win.with_webview(|platform| {
            // SAFETY: with_webview 回调在 UI 线程执行，COM 调用线程安全。
            unsafe { reattach(&platform.controller()) }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

// ─── 单调时钟 ────────────────────────────────────────────────────────────
//
// 节流不能用 SystemTime：NTP 校时把墙上时钟往回拨之后 `now - prev` 会一直
// 小于阈值，重挂被永久抑制。Instant 单调递增，且不分配。

#[cfg(any(windows, test))]
fn now_ms() -> u64 {
    use std::sync::OnceLock;
    use std::time::Instant;
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64
}

// ─── 判定结论缓存 ────────────────────────────────────────────────────────

/// 同一块显示器上，判定结论的有效期。到期重新枚举一次，防止显示拓扑变化后
/// 结论过期（设备名在同一会话内是稳定的，但适配器绑定关系可能变）。
#[cfg(any(windows, test))]
const PROBE_REFRESH_MS: u64 = 5_000;

/// 按 GDI 设备名缓存「是不是虚拟屏」。热路径（拖窗口）上只做数组比较，零分配。
#[cfg(any(windows, test))]
struct ProbeCache {
    device: [u16; 32],
    virtual_display: bool,
    checked_at_ms: u64,
}

#[cfg(any(windows, test))]
impl ProbeCache {
    const fn new() -> Self {
        // 全零设备名不可能是真实 GDI 名，首次调用必然走一次真探测。
        ProbeCache {
            device: [0; 32],
            virtual_display: false,
            checked_at_ms: 0,
        }
    }

    /// 设备名没变且结论未过期 → 直接复用，不调 `probe`（即不枚举适配器）。
    fn verdict(&mut self, device: &[u16; 32], now_ms: u64, probe: impl FnOnce() -> bool) -> bool {
        if self.device == *device
            && now_ms.saturating_sub(self.checked_at_ms) < PROBE_REFRESH_MS
        {
            return self.virtual_display;
        }
        let virtual_display = probe();
        self.device = *device;
        self.virtual_display = virtual_display;
        self.checked_at_ms = now_ms;
        virtual_display
    }
}

#[cfg(windows)]
static PROBE_CACHE: std::sync::Mutex<ProbeCache> = std::sync::Mutex::new(ProbeCache::new());

/// 丢弃判定结论缓存。窗口销毁时调用：显示拓扑可能在两个窗口之间变过，
/// 沿用旧结论会把虚拟屏判成物理屏（或反之）。不做任何 COM / GDI 调用。
pub fn forget_probe() {
    #[cfg(windows)]
    {
        let mut cache = PROBE_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *cache = ProbeCache::new();
    }
}

/// 拖窗口时 Moved 会连发。合成层重挂一次就够，1 秒内的重复事件直接丢掉。
///
/// 「额度」语义：**每次通过都消费**，不分物理屏还是虚拟屏。物理屏上因此每
/// 1000ms 最多做一次 GDI 探测（热路径只做数组比较，零堆分配），虚拟屏上每
/// 1000ms 最多重挂一次合成层。
#[cfg(windows)]
fn reattach_due() -> bool {
    use std::sync::atomic::{AtomicU64, Ordering};
    const MIN_GAP_MS: u64 = 1_000;
    static LAST_MS: AtomicU64 = AtomicU64::new(0);
    let now = now_ms();
    // CAS 而非 load+store：窗口事件都在 UI 线程派发，但托盘点击走的是
    // send_user_message 的非主线程分支，理论上可并发；CAS 保证两人同时进来
    // 只有一个拿到额度。
    let prev = LAST_MS
        .compare_exchange(0, now, Ordering::Relaxed, Ordering::Relaxed)
        .or_else(|p| {
            if now.saturating_sub(p) >= MIN_GAP_MS {
                LAST_MS.compare_exchange(p, now, Ordering::Relaxed, Ordering::Relaxed)
            } else {
                Err(p)
            }
        });
    prev.is_ok()
}

#[cfg(windows)]
unsafe fn reattach(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
) {
    use windows::Win32::Foundation::RECT;
    use windows_core::BOOL;

    // SAFETY: with_webview 回调在 UI 线程执行，COM 调用线程安全。
    // 全部按「读出现值 → 原样写回」，不改缩放、不改背景、不改 GPU 路径。
    unsafe {
        let mut visible = BOOL::default();
        if controller.IsVisible(&mut visible).is_err() {
            return;
        }
        // 窗口藏在托盘 / 最小化时不提交合成层，重挂没有意义；而且此时它处在
        // webview_mem 的 LOW 内存档，乱碰 Bounds 只会逼它重新分配渲染缓冲。
        if !visible.as_bool() {
            return;
        }
        let mut bounds = RECT::default();
        if controller.Bounds(&mut bounds).is_err() {
            return;
        }
        // 最小化 / 0 尺寸时宽高退化，扣 1 像素会得到非法矩形。
        if bounds.right - bounds.left < 2 || bounds.bottom - bounds.top < 2 {
            return;
        }
        // 同值写回不会让 DWM 重新要表面。宽高临时减 1 像素再设回，
        // 强制控制器重新提交合成层。不摘可视状态，避免闪一帧纯色。
        let mut nudged = bounds;
        nudged.right -= 1;
        let _ = controller.SetBounds(nudged);
        let _ = controller.SetBounds(bounds);
        let _ = controller.SetIsVisible(true);
        let _ = controller.NotifyParentWindowPositionChanged();
    }
}

/// 窗口所在显示器是否为间接/虚拟显示。
///
/// 只认微软间接显示设备接口和常见虚拟显示设备 ID/设备名。普通物理显卡
/// （PCI 显示器）返回 false，调用方因此不会碰合成层。
#[cfg(windows)]
fn host_is_virtual_display(hwnd: isize) -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
    };

    unsafe {
        let hwnd = hwnd as HWND;
        if hwnd.is_null() {
            return false;
        }
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if monitor.is_null() {
            return false;
        }
        let mut info: MONITORINFOEXW = std::mem::zeroed();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(monitor, &mut info.monitorInfo) == 0 {
            return false;
        }
        // 到这里只做了两次 GDI 调用、零堆分配；枚举适配器只在缓存未命中时发生。
        let mut cache = PROBE_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.verdict(&info.szDevice, now_ms(), || adapter_is_virtual(&info.szDevice))
    }
}

/// 按 GDI 适配器名找到适配器，读它的 DeviceID / DeviceString 判定是否虚拟显示。
///
/// 必须用 `lpDevice = NULL` 的**适配器级**枚举：拿 `szDevice` 再枚举一次得到的是
/// 显示器子设备，其 ID 里没有 IndirectDisplay / RdpIdd（见模块文档的本机实测）。
#[cfg(windows)]
unsafe fn adapter_is_virtual(device_name: &[u16; 32]) -> bool {
    use windows_sys::Win32::Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW};

    // 适配器数量有硬上限；给一个上界防止驱动异常时无限枚举。
    const MAX_ADAPTERS: u32 = 256;

    unsafe {
        let mut index = 0;
        while index < MAX_ADAPTERS {
            let mut adapter: DISPLAY_DEVICEW = std::mem::zeroed();
            adapter.cb = std::mem::size_of::<DISPLAY_DEVICEW>() as u32;
            if EnumDisplayDevicesW(std::ptr::null(), index, &mut adapter, 0) == 0 {
                return false;
            }
            if adapter.DeviceName == *device_name {
                return is_virtual_device_id(&utf16_prefix(&adapter.DeviceID))
                    || is_virtual_device_id(&utf16_prefix(&adapter.DeviceString));
            }
            index += 1;
        }
        false
    }
}

/// 非 Windows 目标上不参与判定，但 `is_virtual_device_id` 的单测要跑，
/// 所以它本身不门控在 `cfg(windows)` 下 —— 否则 macOS/Linux 的 `cargo test`
/// 会报「module 里没有这个函数」。
fn is_virtual_device_id(device_id: &str) -> bool {
    let id = device_id.to_ascii_uppercase();
    // Microsoft Remote Display Adapter / RDP 间接显示（本机实测 DeviceID =
    // `RdpIdd_IndirectDisplay`，PnP 侧则是 SWD\REMOTEDISPLAYENUM\…）。
    id.contains("INDIRECTDISPLAY")
        || id.contains("RDPIDD")
        || id.contains("REMOTEDISPLAYENUM")
        || id.contains("REMOTE DISPLAY ADAPTER")
        // 网易 UU 远程 / MuMu / GameViewer 的虚拟显示适配器。
        || id.contains("GAMEVIEWER")
        || id.contains("MUMU")
        || id.contains("ROOT\\DISPLAY")
        // 各类第三方虚拟屏的通用设备名。
        || id.contains("VIRTUAL DISPLAY")
}

#[cfg(windows)]
fn utf16_prefix(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

#[cfg(test)]
mod tests {
    fn src(name: &str) -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src")
            .join(name);
        std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("读取 {} 失败: {}", path.display(), e))
    }

    /// 只取**生产代码**：丢弃 `#[cfg(test)]` 之后的全部内容与所有注释行。
    ///
    /// 必须截断到 `#[cfg(test)]`：否则护栏会扫到本模块自己 —— 断言里那句
    /// 「禁止 `--disable-gpu`」的字符串字面量会被 `contains` 当成生产代码里的
    /// 违规命中（本轮实测两个护栏就是这样假失败的）。
    fn prod(name: &str) -> String {
        let raw = src(name);
        let body = match raw.find("#[cfg(test)]") {
            Some(idx) => &raw[..idx],
            None => &raw[..],
        };
        body.lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn wired_without_disabling_gpu() {
        let lib = prod("lib.rs");
        assert!(
            lib.contains("mod webview_present;"),
            "lib.rs 必须声明模块"
        );
        assert!(
            lib.contains("webview_present::on_window_settled"),
            "窗口显示与移动/缩放路径必须调用重挂"
        );
        assert!(
            lib.contains("webview_present::forget_probe"),
            "窗口销毁时必须丢弃探测结论，否则后续窗口会沿用过期判定"
        );
        let tray = prod("tray.rs");
        assert!(
            tray.contains("webview_present::on_window_settled"),
            "托盘恢复显示必须重挂：hide→show 会重建合成目标，是黑屏后最主要的恢复入口"
        );
        let present = prod("webview_present.rs");
        let gpu_off = format!("--{}{}", "disable", "-gpu");
        assert!(
            !present.contains(&gpu_off) && !present.contains("disable-features"),
            "禁止用关闭 GPU / 改浏览器特性来修合成层：会把所有机器的滚动和动画打到 CPU"
        );
        assert!(
            present.contains("host_is_virtual_display"),
            "必须先判断虚拟屏，物理屏不得进入重挂"
        );
    }

    /// 回归锁：判定必须读**适配器**级枚举，不能拿 szDevice 再枚举一次（那是显示器
    /// 子设备，DeviceID 里没有 IndirectDisplay / RdpIdd，虚拟屏会被判成物理屏）。
    #[test]
    fn probe_reads_adapter_level_not_monitor_level() {
        let present = prod("webview_present.rs");
        assert!(
            present.contains("EnumDisplayDevicesW(std::ptr::null()"),
            "必须用 lpDevice=NULL 的适配器级枚举"
        );
        assert!(
            !present.contains("info.szDevice.as_ptr()"),
            "禁止拿 szDevice 再枚举一次：返回的是显示器子设备，实测 DeviceID 为 \
             \\\\?\\DISPLAY#Default_Monitor#…，不含 IndirectDisplay，虚拟屏会被漏判"
        );
    }

    /// 回归锁：热路径（拖窗口每秒上百次事件）不得枚举适配器、不得堆分配。
    #[test]
    fn hot_path_is_cached() {
        let present = prod("webview_present.rs");
        assert!(
            present.contains("PROBE_CACHE") && present.contains("PROBE_REFRESH_MS"),
            "虚拟屏判定必须按设备名缓存，否则每次窗口事件都要枚举适配器并分配 String"
        );
        assert!(
            present.contains("adapter_is_virtual"),
            "适配器枚举必须被隔离到缓存未命中的分支里"
        );
    }

    #[test]
    fn hidden_window_is_not_poked() {
        let present = prod("webview_present.rs");
        assert!(
            present.contains("if !visible.as_bool()"),
            "窗口藏在托盘时不得改 Bounds：此时 WebView2 处在 LOW 内存档，\
             乱碰只会逼它重新分配渲染缓冲"
        );
    }

    #[test]
    fn virtual_display_id_recognition() {
        // ── 本机实测的真实 GDI 适配器串 ──
        assert!(
            super::is_virtual_device_id("RdpIdd_IndirectDisplay"),
            "Microsoft Remote Display Adapter 的适配器 DeviceID（本机实测）"
        );
        assert!(
            super::is_virtual_device_id("Microsoft Remote Display Adapter"),
            "同上，设备名兜底"
        );
        assert!(super::is_virtual_device_id(r"ROOT\DISPLAY\0000"));
        assert!(super::is_virtual_device_id("GameViewer Virtual Display Adapter"));
        assert!(super::is_virtual_device_id("MuMu Virtual Display Adapter"));
        assert!(super::is_virtual_device_id(
            r"\\?\SWD#REMOTEDISPLAYENUM#RDPIDD_INDIRECTDISPLAY&SESSIONID_0001"
        ));

        // ── 物理显卡 / 显示器子设备必须判否 ──
        assert!(
            !super::is_virtual_device_id(
                r"PCI\VEN_10DE&DEV_2786&SUBSYS_27861ED3"
            ),
            "NVIDIA 物理显卡"
        );
        assert!(
            !super::is_virtual_device_id(
                r"\\?\DISPLAY#Default_Monitor#1&c528b8a&0&UID256#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}"
            ),
            "显示器子设备的接口名（本机实测）：不含 IndirectDisplay，绝不能判成虚拟屏"
        );
        assert!(!super::is_virtual_device_id("Generic PnP Monitor"));
        assert!(!super::is_virtual_device_id(""));
    }

    #[test]
    fn probe_cache_skips_enumeration_on_hot_path() {
        use std::cell::Cell;
        let mut cache = super::ProbeCache::new();
        let dev = [b'A' as u16; 32];
        let probes = Cell::new(0);

        // 首次：必须真探测。
        assert!(cache.verdict(&dev, 1_000, || {
            probes.set(probes.get() + 1);
            true
        }));
        assert_eq!(probes.get(), 1);

        // 同一块显示器、结论未过期：零次探测。
        for t in [1_001, 2_000, 5_999] {
            assert!(cache.verdict(&dev, t, || {
                probes.set(probes.get() + 1);
                panic!("热路径不得重新枚举适配器（t={}）", t);
            }));
        }
        assert_eq!(probes.get(), 1);

        // 结论过期：重新探测。
        assert!(!cache.verdict(&dev, 6_000, || {
            probes.set(probes.get() + 1);
            false
        }));
        assert_eq!(probes.get(), 2);

        // 换了一块显示器：立即重新探测，即使结论还没过期。
        let other = [b'B' as u16; 32];
        assert!(cache.verdict(&other, 6_001, || {
            probes.set(probes.get() + 1);
            true
        }));
        assert_eq!(probes.get(), 3);
    }

    #[test]
    fn monotonic_clock_never_goes_backwards() {
        let a = super::now_ms();
        let b = super::now_ms();
        assert!(b >= a, "节流时钟必须单调，墙上时钟回拨会让重挂被永久抑制");
    }
}
