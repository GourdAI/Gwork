//! Windows 平台层：GDI 截图 + SendInput 输入 + 运行前置自检。
//!
//! 只用 `windows-sys` 直调 Win32，不引 enigo / xcap（理由见 `mod.rs`）。
//!
//! # 线程模型
//!
//! 所有入口都是 `async fn`，内部用 `spawn_blocking` 把 Win32 调用丢到阻塞池：
//! `BitBlt` 在 4K 屏上要几十毫秒、`SendInput` 在目标线程阻塞输入时会卡住——
//! 任何一个都不能占住 tokio worker。
//!
//! # DPI
//!
//! `GetSystemMetrics` / `GetCursorPos` 的返回值是虚拟化还是物理，取决于**当前
//! 线程**的 DPI 感知模式。内核进程整体不设 DPI 感知（由宿主决定），所以每次
//! 查询期间用 [`DpiGuard`] 临时把本线程切到 per-monitor aware、退出时恢复。
//! 这与 enigo 的 `ThreadDpiAwarenessGuard` 同一做法。
//!
//! # 安全桌面
//!
//! 锁屏 / UAC 弹窗 / Ctrl+Alt+Del / 登录界面都在 `winsta0\Winlogon` 桌面上，
//! 与用户桌面**内核级隔离**：读不到像素，也注入不了输入。所有主流产品
//! （ZCode / DSH / Cursor）都直接拒绝，本实现同样拒绝，但把「锁屏」与「UAC
//! 弹窗」区分开——把 UAC 报成「已锁屏」是 trycua#8804 的真实缺陷。

use std::time::Duration;

use super::geometry::{DisplayGeometry, VirtualDesktop};

/// 平台层错误。每一条都会被上层的工具层渲染成「模型能照着做」的文本。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlatformError {
    /// 当前不是用户桌面（锁屏 / UAC / Ctrl+Alt+Del）。
    SecureDesktop(String),
    /// 会话没有桌面（Session 0 / SSH / RDP 断开）。
    NoDesktopSession(String),
    /// Win32 调用失败。
    Win32 { call: &'static str, code: i32 },
    /// `SendInput` 一个事件都没插进去（UIPI 静默丢弃 / 输入被阻塞）。
    InputBlocked,
    /// 输入坐标超出虚拟桌面。
    OutOfBounds,
    /// 截图编码失败。
    Encode(String),
}

impl std::fmt::Display for PlatformError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SecureDesktop(detail) => write!(
                f,
                "The desktop is not accepting input right now ({detail}). A locked screen, a \
                 UAC prompt or Ctrl+Alt+Del blocks both screenshots and synthetic input. Ask the \
                 user to return to their normal desktop, then call `screenshot` again."
            ),
            Self::NoDesktopSession(detail) => write!(
                f,
                "This process has no interactive desktop session ({detail}). Computer control \
                 needs a signed-in, unlocked desktop session; it cannot work from a service, \
                 an SSH session, or a disconnected RDP session."
            ),
            Self::Win32 { call, code } => {
                write!(f, "{call} failed (Win32 error {code})")
            }
            Self::InputBlocked => write!(
                f,
                "No input events were accepted by the system. Either the target window runs \
                 elevated (UIPI silently discards input sent from a non-elevated process) or \
                 another thread is blocking input. Ask the user to close the elevated window \
                 or run GWork as administrator; do not retry blindly."
            ),
            Self::OutOfBounds => write!(
                f,
                "The target point lies outside the virtual desktop. Call `screenshot` again and \
                 use coordinates from that image."
            ),
            Self::Encode(detail) => write!(f, "Screenshot encoding failed: {detail}"),
        }
    }
}

impl std::error::Error for PlatformError {}

/// `spawn_blocking` 任务本身崩了（panic / 被取消）。
///
/// 这不是 Win32 失败，错误码无意义；用 -1 让日志能一眼看出「不是系统错误码」。
fn join_failed(_: tokio::task::JoinError) -> PlatformError {
    PlatformError::Win32 {
        call: "spawn_blocking",
        code: -1,
    }
}

// ───────────────────────────── DPI 守卫 ─────────────────────────────

/// 临时把**当前线程**切到 per-monitor DPI aware，drop 时恢复。
///
/// 用 `SetThreadDpiAwarenessContext`（Win10 1607+）而不是进程级
/// `SetProcessDpiAwareness`，所以不影响内核进程里其它线程与整个宿主的缩放行为。
struct DpiGuard {
    previous: isize,
}

impl DpiGuard {
    fn enter() -> Self {
        use windows_sys::Win32::UI::HiDpi::{
            GetThreadDpiAwarenessContext, SetThreadDpiAwarenessContext,
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE,
        };
        // SAFETY: 两个函数都是无状态的线程属性读写；`previous` 为 0 表示查询失败，
        // 此时 enter/exit 退化成 no-op，绝不改变既有行为。
        unsafe {
            let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE);
            let previous = if previous.is_null() {
                // 未支持该 API 的老系统：保持原样，查询结果仍是虚拟化值，
                // 由调用方在同一次调用内一并读取，误差由帧几何冻结吸收。
                0
            } else {
                let _ = GetThreadDpiAwarenessContext;
                previous as isize
            };
            Self { previous }
        }
    }
}

impl Drop for DpiGuard {
    fn drop(&mut self) {
        if self.previous == 0 {
            return;
        }
        use windows_sys::Win32::UI::HiDpi::SetThreadDpiAwarenessContext;
        // SAFETY: 恢复进入前读到的同一个上下文；值来自上面的成功返回。
        unsafe {
            SetThreadDpiAwarenessContext(self.previous as _);
        }
    }
}

// ───────────────────────────── 几何与自检 ─────────────────────────────

/// 读取虚拟桌面几何（物理像素）。
pub async fn virtual_desktop() -> Result<VirtualDesktop, PlatformError> {
    tokio::task::spawn_blocking(virtual_desktop_sync)
        .await
        .map_err(join_failed)?
}

/// 读取虚拟桌面几何（同步版本，供内部复用）。
pub fn virtual_desktop_sync() -> Result<VirtualDesktop, PlatformError> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    let _dpi = DpiGuard::enter();
    // SAFETY: 纯查询，无指针参数。
    let (x, y, w, h) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    if w <= 0 || h <= 0 {
        return Err(PlatformError::NoDesktopSession(format!(
            "virtual desktop reports {w}x{h}"
        )));
    }
    Ok(VirtualDesktop {
        origin_x: x,
        origin_y: y,
        width: w,
        height: h,
    })
}

/// 运行前置自检：当前是不是可交互的用户桌面。
///
/// 返回 `Ok(())` 表示可以截图 / 输入。
pub async fn preflight() -> Result<(), PlatformError> {
    tokio::task::spawn_blocking(preflight_sync)
        .await
        .map_err(join_failed)?
}

/// 同步自检。
pub fn preflight_sync() -> Result<(), PlatformError> {
    use windows_sys::Win32::System::StationsAndDesktops::{
        CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_READOBJECTS, UOI_NAME,
    };

    // SAFETY: `OpenInputDesktop` 返回的句柄在本函数内配对 `CloseDesktop`；
    // `GetUserObjectInformationW` 的缓冲区长度由 `needed` 回填，调用前按 256
    // 字符预留（桌面名最长远小于此），并在读取前校验 `needed`。
    unsafe {
        let desk = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desk.is_null() {
            // 拿不到输入桌面 = 没有交互桌面会话（Session 0 / SSH / RDP 断开）。
            // 与「拿到了但名字不是 Default」是两回事，必须分开报。
            return Err(PlatformError::NoDesktopSession(
                "OpenInputDesktop returned NULL".into(),
            ));
        }
        let mut buf = [0u16; 256];
        let mut needed: u32 = 0;
        let ok = GetUserObjectInformationW(
            desk,
            UOI_NAME,
            buf.as_mut_ptr() as *mut core::ffi::c_void,
            (buf.len() * 2) as u32,
            &mut needed,
        );
        let name = if ok != 0 && needed >= 2 {
            let len = ((needed as usize / 2) - 1).min(buf.len() - 1);
            String::from_utf16_lossy(&buf[..len])
        } else {
            String::new()
        };
        CloseDesktop(desk);

        if !name.is_empty() && !name.eq_ignore_ascii_case("Default") {
            // 不在用户桌面：区分锁屏与 UAC 弹窗，避免把 UAC 误报成「已锁定」。
            let what = if name.eq_ignore_ascii_case("Winlogon") {
                "the Winlogon secure desktop is active — either the screen is locked or a UAC \
                 prompt is up; both block access"
            } else {
                "the active input desktop is not \"Default\""
            };
            return Err(PlatformError::SecureDesktop(format!(
                "{what} (desktop name: {name})"
            )));
        }
    }
    // 桌面名是 Default 但虚拟桌面尺寸为 0：同样说明没有真实桌面。
    let vd = virtual_desktop_sync()?;
    if vd.width <= 0 || vd.height <= 0 {
        return Err(PlatformError::NoDesktopSession(
            "virtual desktop has no area".into(),
        ));
    }
    Ok(())
}

// ───────────────────────────── 截图 ─────────────────────────────

/// 一次截图的结果。
#[derive(Debug, Clone)]
pub struct Capture {
    /// PNG 字节。
    pub png: Vec<u8>,
    /// 返回给模型的图片尺寸。
    pub image_w: u32,
    pub image_h: u32,
    /// 捕获那一刻冻结的几何（虚拟桌面像素）。
    pub geometry: DisplayGeometry,
}

/// 截取整块虚拟桌面，并按 `max_long_edge` 降采样。
///
/// `max_long_edge` 由上层按**视觉 token 上限**算出（Anthropic standard 档是
/// `⌈w/28⌉×⌈h/28⌉ ≤ 1568`），不是按「长边 1568」这种经验值——按长边缩是坐标
/// 错位最常见的原因：长边 1568 并不等于 token 不超限。
///
/// 降采样用最近邻（box average 更慢，而截图的 token 预算是硬约束，牺牲一点
/// 画质换延迟划算）。坐标换算全部交给 `geometry` + `image_w/h`，模型不知道
/// 缩放发生过。
pub async fn capture(max_long_edge: u32) -> Result<Capture, PlatformError> {
    tokio::task::spawn_blocking(move || capture_sync(max_long_edge))
        .await
        .map_err(join_failed)?
}

/// 同步截图。
pub fn capture_sync(max_long_edge: u32) -> Result<Capture, PlatformError> {
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        SRCCOPY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::GetDesktopWindow;

    let vd = virtual_desktop_sync()?;
    let geometry = DisplayGeometry {
        origin_x: vd.origin_x,
        origin_y: vd.origin_y,
        width: vd.width,
        height: vd.height,
    };

    // SAFETY: 所有 GDI 句柄在本函数内创建并配对释放；`GetDIBits` 的缓冲区按
    // `width*height*4` 分配并以 `BITMAPINFOHEADER` 声明 32bpp top-down，
    // 长度一致。`old` 保存原选对象并原样恢复后再删位图，避免删掉仍在用的对象。
    let (width, height, rgba) = unsafe {
        let hwnd = GetDesktopWindow();
        let screen_dc = GetDC(hwnd);
        if screen_dc.is_null() {
            return Err(PlatformError::Win32 {
                call: "GetDC",
                code: 0,
            });
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(hwnd, screen_dc);
            return Err(PlatformError::Win32 {
                call: "CreateCompatibleDC",
                code: 0,
            });
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, vd.width, vd.height);
        if bitmap.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(hwnd, screen_dc);
            return Err(PlatformError::Win32 {
                call: "CreateCompatibleBitmap",
                code: 0,
            });
        }
        let old = SelectObject(mem_dc, bitmap as _);

        // CAPTUREBLT 必须带上，否则分层窗口（透明/置顶窗口）不在位图里。
        let blit = BitBlt(
            mem_dc,
            0,
            0,
            vd.width,
            vd.height,
            screen_dc,
            vd.origin_x,
            vd.origin_y,
            SRCCOPY | 0x4000_0000, // CAPTUREBLT
        );
        if blit == 0 {
            SelectObject(mem_dc, old);
            DeleteObject(bitmap as _);
            DeleteDC(mem_dc);
            ReleaseDC(hwnd, screen_dc);
            return Err(PlatformError::Win32 {
                call: "BitBlt",
                code: 0,
            });
        }

        let mut info: BITMAPINFO = core::mem::zeroed();
        info.bmiHeader.biSize = core::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = vd.width;
        info.bmiHeader.biHeight = -vd.height; // 负高度 = top-down，行序与图片一致
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;

        let mut bgra = vec![0u8; (vd.width as usize) * (vd.height as usize) * 4];
        let lines = GetDIBits(
            mem_dc,
            bitmap,
            0,
            vd.height as u32,
            bgra.as_mut_ptr() as *mut core::ffi::c_void,
            &mut info,
            DIB_RGB_COLORS,
        );

        SelectObject(mem_dc, old);
        DeleteObject(bitmap as _);
        DeleteDC(mem_dc);
        ReleaseDC(hwnd, screen_dc);

        if lines != vd.height {
            return Err(PlatformError::Win32 {
                call: "GetDIBits",
                code: lines,
            });
        }

        // BGRA → RGBA（丢弃 alpha：截图 alpha 恒为 0，直接置 255 省一次编码负担）。
        let mut rgba = bgra;
        for px in rgba.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
        (vd.width as u32, vd.height as u32, rgba)
    };

    // 降采样到 token 预算内。
    let (out_w, out_h, out_rgba) = downsample(&rgba, width, height, max_long_edge);
    let png = encode_png(&out_rgba, out_w, out_h)?;
    Ok(Capture {
        png,
        image_w: out_w,
        image_h: out_h,
        geometry,
    })
}

/// 最近邻降采样。`max_long_edge == 0` 或长边已达标时原样返回。
fn downsample(rgba: &[u8], w: u32, h: u32, max_long_edge: u32) -> (u32, u32, Vec<u8>) {
    if max_long_edge == 0 {
        return (w, h, rgba.to_vec());
    }
    let long = w.max(h);
    if long <= max_long_edge {
        return (w, h, rgba.to_vec());
    }
    let ratio = max_long_edge as f64 / long as f64;
    let nw = ((w as f64 * ratio).round() as u32).max(1);
    let nh = ((h as f64 * ratio).round() as u32).max(1);
    let mut out = Vec::with_capacity((nw as usize) * (nh as usize) * 4);
    for y in 0..nh {
        // 取源图该行区间的中心行：最近邻里最不容易引入摩尔纹的取法。
        let sy = ((y as f64 + 0.5) * (h as f64 / nh as f64)).floor() as u32;
        let sy = sy.min(h - 1);
        for x in 0..nw {
            let sx = ((x as f64 + 0.5) * (w as f64 / nw as f64)).floor() as u32;
            let sx = sx.min(w - 1);
            let i = ((sy * w + sx) as usize) * 4;
            out.extend_from_slice(&rgba[i..i + 4]);
        }
    }
    (nw, nh, out)
}

/// RGBA → PNG。
fn encode_png(rgba: &[u8], w: u32, h: u32) -> Result<Vec<u8>, PlatformError> {
    let mut buf = Vec::with_capacity((w as usize) * (h as usize) / 2);
    {
        let mut encoder = png::Encoder::new(&mut buf, w, h);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        // 截图是「先编码再进 base64 进模型」的短命数据：Balanced 档在
        // 延迟与体积之间取中，比 High 快数倍、体积只多几个百分点。
        encoder.set_compression(png::Compression::Balanced);
        let mut writer = encoder
            .write_header()
            .map_err(|e| PlatformError::Encode(e.to_string()))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| PlatformError::Encode(e.to_string()))?;
        writer
            .finish()
            .map_err(|e| PlatformError::Encode(e.to_string()))?;
    }
    Ok(buf)
}

// ───────────────────────────── 输入 ─────────────────────────────

/// 鼠标按键。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

/// 滚轮方向。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

/// 一次 `SendInput` 的返回值。
///
/// `sent < total` 时上层必须报错：UIPI 会**静默丢弃**发往管理员窗口的事件，
/// 只看返回值是否非零是不够的。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InputOutcome {
    pub sent: u32,
    pub total: u32,
}

impl InputOutcome {
    pub fn fully_sent(&self) -> bool {
        self.sent == self.total
    }
}

fn mouse_input(
    dx: i32,
    dy: i32,
    mouse_data: u32,
    flags: u32,
) -> windows_sys::Win32::UI::Input::KeyboardAndMouse::INPUT {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{INPUT, INPUT_MOUSE, MOUSEINPUT};
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: windows_sys::Win32::UI::Input::KeyboardAndMouse::INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_input(
    vk: u16,
    scan: u16,
    flags: u32,
) -> windows_sys::Win32::UI::Input::KeyboardAndMouse::INPUT {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{INPUT, INPUT_KEYBOARD, KEYBDINPUT};
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: windows_sys::Win32::UI::Input::KeyboardAndMouse::INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// 发送一批事件。任一事件没插进去就报 `InputBlocked`。
fn send(
    inputs: &[windows_sys::Win32::UI::Input::KeyboardAndMouse::INPUT],
) -> Result<InputOutcome, PlatformError> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::SendInput;
    if inputs.is_empty() {
        return Ok(InputOutcome { sent: 0, total: 0 });
    }
    // SAFETY: `inputs` 是活着的切片，长度与 `cinputs` 一致；`cbsize` 必须是
    // **单个 INPUT 的大小**而不是数组总长（windows-rs#2585：写错返回
    // ERROR_INVALID_PARAMETER(87)）。
    let sent = unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            core::mem::size_of::<windows_sys::Win32::UI::Input::KeyboardAndMouse::INPUT>() as i32,
        )
    };
    let outcome = InputOutcome {
        sent,
        total: inputs.len() as u32,
    };
    if !outcome.fully_sent() {
        return Err(PlatformError::InputBlocked);
    }
    Ok(outcome)
}

/// 把光标移到虚拟桌面上的一个点（绝对坐标）。
async fn move_pointer(vd: &VirtualDesktop, x: i32, y: i32) -> Result<(), PlatformError> {
    let (nx, ny) = vd.to_normalized(x, y);
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK,
    };
    let inputs = [mouse_input(
        nx,
        ny,
        0,
        MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE | MOUSEEVENTF_VIRTUALDESK,
    )];
    tokio::task::spawn_blocking(move || send(&inputs))
        .await
        .map_err(join_failed)??;
    Ok(())
}

/// 鼠标按键的 down / up 标志。
fn button_flags(button: MouseButton) -> (u32, u32) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    match button {
        MouseButton::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        MouseButton::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        MouseButton::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    }
}

/// 在 `(x, y)` 点击 `count` 次。
pub async fn click(
    vd: &VirtualDesktop,
    x: i32,
    y: i32,
    button: MouseButton,
    count: u32,
    modifiers: &[u16],
) -> Result<(), PlatformError> {
    preflight().await?;
    let vd = *vd;
    // 修饰键要带进阻塞闭包：引用在 async fn 里活不过 `spawn_blocking`，必须拷一份。
    let modifiers = modifiers.to_vec();
    tokio::task::spawn_blocking(move || {
        let (down, up) = button_flags(button);
        let (nx, ny) = vd.to_normalized(x, y);
        let mut inputs = Vec::new();
        inputs.extend(press_modifiers(&modifiers, true));
        inputs.push(mouse_input(
            nx,
            ny,
            0,
            MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE | MOUSEEVENTF_VIRTUALDESK,
        ));
        for _ in 0..count.max(1) {
            inputs.push(mouse_input(0, 0, 0, down));
            inputs.push(mouse_input(0, 0, 0, up));
        }
        inputs.extend(press_modifiers(&modifiers, false));
        // 修饰键必须**成对**释放：即便中间失败也要放开，否则用户键盘会卡键。
        let result = send(&inputs);
        if result.is_err() {
            let _ = send(&press_modifiers(&modifiers, false));
        }
        result
    })
    .await
    .map_err(join_failed)??;
    Ok(())
}

use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK,
};

/// 把光标移到 `(x, y)`（不按键）。
pub async fn mouse_move(vd: &VirtualDesktop, x: i32, y: i32) -> Result<(), PlatformError> {
    preflight().await?;
    move_pointer(vd, x, y).await
}

/// 按下左键 → 移到 `(x2, y2)` → 松开。
pub async fn drag(
    vd: &VirtualDesktop,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
) -> Result<(), PlatformError> {
    preflight().await?;
    let vd = *vd;
    tokio::task::spawn_blocking(move || {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        };
        let (n1x, n1y) = vd.to_normalized(x1, y1);
        let (n2x, n2y) = vd.to_normalized(x2, y2);
        let abs = MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE | MOUSEEVENTF_VIRTUALDESK;
        let inputs = [
            mouse_input(n1x, n1y, 0, abs),
            mouse_input(0, 0, 0, MOUSEEVENTF_LEFTDOWN),
            mouse_input(n2x, n2y, 0, abs),
            mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP),
        ];
        // 左键必须保证松开：中途失败会让用户的鼠标处于「按下」态。
        let result = send(&inputs);
        if result.is_err() {
            let _ = send(&[mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP)]);
        }
        result
    })
    .await
    .map_err(join_failed)??;
    Ok(())
}

/// 单独按下 / 松开鼠标左键（`left_mouse_down` / `left_mouse_up`）。
pub async fn button(down: bool) -> Result<(), PlatformError> {
    preflight().await?;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    };
    let flag = if down {
        MOUSEEVENTF_LEFTDOWN
    } else {
        MOUSEEVENTF_LEFTUP
    };
    tokio::task::spawn_blocking(move || send(&[mouse_input(0, 0, 0, flag)]))
        .await
        .map_err(join_failed)??;
    Ok(())
}

/// 滚轮。
///
/// `amount` = 滚动「格」数（Anthropic 语义），一格是 120 个 wheel delta。
pub async fn scroll(
    vd: &VirtualDesktop,
    x: i32,
    y: i32,
    direction: ScrollDirection,
    amount: u32,
) -> Result<(), PlatformError> {
    preflight().await?;
    let vd = *vd;
    tokio::task::spawn_blocking(move || {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL,
        };
        let (nx, ny) = vd.to_normalized(x, y);
        let steps = amount.clamp(1, 20);
        let delta = 120i32 * steps as i32;
        let (data, flags) = match direction {
            ScrollDirection::Up => (delta as u32, MOUSEEVENTF_WHEEL),
            ScrollDirection::Down => ((-delta) as u32, MOUSEEVENTF_WHEEL),
            ScrollDirection::Right => (delta as u32, MOUSEEVENTF_HWHEEL),
            ScrollDirection::Left => ((-delta) as u32, MOUSEEVENTF_HWHEEL),
        };
        send(&[
            mouse_input(
                nx,
                ny,
                0,
                MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE | MOUSEEVENTF_VIRTUALDESK,
            ),
            mouse_input(0, 0, data, flags),
        ])
    })
    .await
    .map_err(join_failed)??;
    Ok(())
}

/// 该虚拟键是否必须带 `KEYEVENTF_EXTENDEDKEY`。
///
/// # 为什么不能只判左右修饰键
///
/// 键盘上「扩展键」指**不占主键区**的那批键：它们与主键区的键共用扫描码前缀，
/// Windows 靠 `EXTENDEDKEY` 标志区分。漏掉标志时目标应用会把它们当成主键区的
/// 同名键处理，症状是「按了没反应」或「按出来是别的键」——而且**不报错**，
/// `SendInput` 照样返回成功。
///
/// 上一版只覆盖了 `0xA0..=0xA5 | 0x5B..=0x5C`（左右 ctrl/shift/alt 与左右 win），
/// 于是下面这些全部漏标，而它们恰恰是浏览器/编辑器里最高频的导航键：
///
/// - 方向键 `alt+left`（后退）/ `alt+right`（前进）——最典型的漏标受害者；
/// - `home` / `end` / `pageup` / `pagedown` / `insert` / `delete`；
/// - `printscreen`；
/// - 小键盘的 `/`（`VK_DIVIDE`，与主键盘 `/` 扫描码相同）。
///
/// 判定按 VK 码表逐个列出而不是用范围，避免把普通字母/数字误标成扩展键
/// （误标同样会让应用收到错误的键）。
fn is_extended_key(vk: u16) -> bool {
    matches!(
        vk,
        // 左右修饰键与左右 win
        0xA0..=0xA5 | 0x5B..=0x5C
        // Insert / Delete / Home / End / PageUp / PageDown
        | 0x2D | 0x2E | 0x24 | 0x23 | 0x21 | 0x22
        // 方向键
        | 0x25..=0x28
        // PrintScreen / NumLock（主键区没有同扫描码的兄弟键，但标志仍须带）
        | 0x2C | 0x90
        // 小键盘 /（与主键盘 / 同扫描码，必须靠标志区分）
        | 0x6F
    )
}

/// 修饰键的 down / up 事件对。
fn press_modifiers(
    keys: &[u16],
    down: bool,
) -> Vec<windows_sys::Win32::UI::Input::KeyboardAndMouse::INPUT> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        MapVirtualKeyW, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC,
    };
    keys.iter()
        .map(|&vk| {
            // SAFETY: 纯查询。
            let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
            // 扩展键必须带 EXTENDEDKEY，否则应用会把它当成主键区的同名键
            // （见 [`is_extended_key`] 的完整名单）。
            let mut flags = if down { 0 } else { KEYEVENTF_KEYUP };
            if is_extended_key(vk) {
                flags |= KEYEVENTF_EXTENDEDKEY;
            }
            key_input(vk, scan, flags)
        })
        .collect()
}

/// 输入一段文本。
///
/// 走 `KEYEVENTF_UNICODE`：绕过键盘布局与输入法，字符以 UTF-16 码元逐个注入。
/// 这是唯一能稳定打出中文/emoji 的方式（逐键 `VkKeyScan` 在非 US 布局或开着
/// 输入法时会丢字或打出别的东西）。
///
/// # 换行必须翻译成 Enter
///
/// `KEYEVENTF_UNICODE` 注入的是**字符**，不是按键。`\n` 作为一个码元发出去时，
/// 目标窗口收到的是一个 U+000A 字符而不是一次回车——绝大多数单行输入框
/// （浏览器地址栏、搜索框、聊天输入框）会直接**丢弃**它，只有少数富文本编辑器
/// 认。所以模型让「在地址栏输入 `example.com\n`」这类最典型的用法，结果是文本
/// 进去了、回车没按、页面没跳转，模型却以为已经提交。
///
/// `\r\n` 同理：拆成 Enter + Enter 会多按一次，所以整段当成**一次**回车。
/// `\t` 则按 Tab 走（同样因为「字符 Tab」在很多控件里不触发焦点移动）。
pub async fn type_text(text: &str) -> Result<(), PlatformError> {
    preflight().await?;
    let units: Vec<u16> = text.encode_utf16().collect();
    tokio::task::spawn_blocking(move || {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            MapVirtualKeyW, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC, VK_RETURN, VK_TAB,
        };
        let mut inputs = Vec::with_capacity(units.len() * 2);
        let mut i = 0usize;
        while i < units.len() {
            let unit = units[i];
            // CRLF 整体算一次回车；否则会连按两次 Enter（提交两次）。
            let is_crlf = unit == 0x000D && units.get(i + 1) == Some(&0x000A);
            if is_crlf || unit == 0x000A || unit == 0x000D {
                // SAFETY: 纯查询。
                let scan = unsafe { MapVirtualKeyW(VK_RETURN as u32, MAPVK_VK_TO_VSC) } as u16;
                inputs.push(key_input(VK_RETURN, scan, 0));
                inputs.push(key_input(VK_RETURN, scan, KEYEVENTF_KEYUP));
                i += if is_crlf { 2 } else { 1 };
                continue;
            }
            if unit == 0x0009 {
                // SAFETY: 纯查询。
                let scan = unsafe { MapVirtualKeyW(VK_TAB as u32, MAPVK_VK_TO_VSC) } as u16;
                inputs.push(key_input(VK_TAB, scan, 0));
                inputs.push(key_input(VK_TAB, scan, KEYEVENTF_KEYUP));
                i += 1;
                continue;
            }
            inputs.push(key_input(0, unit, KEYEVENTF_UNICODE));
            inputs.push(key_input(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            i += 1;
        }
        send(&inputs)
    })
    .await
    .map_err(join_failed)??;
    Ok(())
}

/// 按一次组合键（`key` / `hold_key`）。
///
/// `keys` 是**已解析**的虚拟键码序列：最后一个是主键，前面的都是修饰键。
/// 解析在工具层做（那里才有名字表），平台层只管按下顺序与成对释放。
pub async fn press_keys(keys: &[u16], hold_ms: u64) -> Result<(), PlatformError> {
    preflight().await?;
    let keys = keys.to_vec();
    tokio::task::spawn_blocking(move || {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            MapVirtualKeyW, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC,
        };
        let down: Vec<_> = keys
            .iter()
            .map(|&vk| {
                // SAFETY: 纯查询。
                let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
                key_input(
                    vk,
                    scan,
                    if is_extended_key(vk) {
                        KEYEVENTF_EXTENDEDKEY
                    } else {
                        0
                    },
                )
            })
            .collect();
        let mut up: Vec<_> = keys
            .iter()
            .rev()
            .map(|&vk| {
                // SAFETY: 纯查询。
                let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
                let mut flags = KEYEVENTF_KEYUP;
                if is_extended_key(vk) {
                    flags |= KEYEVENTF_EXTENDEDKEY;
                }
                key_input(vk, scan, flags)
            })
            .collect();

        let result = send(&down);
        if result.is_err() {
            let _ = send(&up);
            return result;
        }
        if hold_ms > 0 {
            std::thread::sleep(Duration::from_millis(hold_ms.min(10_000)));
        }
        // 松键失败同样要报：键卡住比点不到更糟。
        let released = send(&up);
        up.clear();
        released
    })
    .await
    .map_err(join_failed)??;
    Ok(())
}

/// 当前光标位置（虚拟桌面像素）。
pub async fn cursor_position() -> Result<(i32, i32), PlatformError> {
    tokio::task::spawn_blocking(|| {
        use windows_sys::Win32::Foundation::POINT;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
        let _dpi = DpiGuard::enter();
        let mut p = POINT { x: 0, y: 0 };
        // SAFETY: `p` 是有效的可写 POINT。
        let ok = unsafe { GetCursorPos(&mut p) };
        if ok == 0 {
            return Err(PlatformError::Win32 {
                call: "GetCursorPos",
                code: 0,
            });
        }
        Ok((p.x, p.y))
    })
    .await
    .map_err(join_failed)?
}

/// 紧急释放：放开所有可能卡住的键与鼠标按钮。
///
/// 供 `stop_computer_control` 与「用户点了停止」调用。失败不报——它是兜底动作，
/// 报错了也没有更好的补救。
pub async fn release_all() {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        KEYEVENTF_KEYUP, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTUP,
    };
    const HELD: [u16; 10] = [
        0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, // L/R shift, ctrl, alt
        0x5B, 0x5C, // L/R win
        0x10, 0x11, // shift / ctrl（通用键位）
    ];
    let _ = tokio::task::spawn_blocking(move || {
        let mut inputs = Vec::new();
        for vk in HELD {
            inputs.extend(press_modifiers(&[vk], false));
        }
        inputs.push(mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP));
        inputs.push(mouse_input(0, 0, 0, MOUSEEVENTF_RIGHTUP));
        inputs.push(mouse_input(0, 0, 0, MOUSEEVENTF_MIDDLEUP));
        let _ = send(&inputs);
        let _: u32 = KEYEVENTF_KEYUP;
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downsample_keeps_aspect_and_never_exceeds_the_budget() {
        let w = 3840u32;
        let h = 2160u32;
        let rgba = vec![7u8; (w * h * 4) as usize];
        let (nw, nh, out) = downsample(&rgba, w, h, 1568);
        assert!(
            nw.max(nh) <= 1568,
            "long edge must fit the budget: {nw}x{nh}"
        );
        // 宽高比误差不超过 1 像素。
        let src_ratio = w as f64 / h as f64;
        let dst_ratio = nw as f64 / nh as f64;
        assert!(
            (src_ratio - dst_ratio).abs() < 0.01,
            "{src_ratio} vs {dst_ratio}"
        );
        assert_eq!(out.len(), (nw * nh * 4) as usize);
    }

    #[test]
    fn downsample_is_a_noop_when_already_within_budget() {
        let rgba = vec![1u8; 1280 * 720 * 4];
        let (nw, nh, out) = downsample(&rgba, 1280, 720, 1568);
        assert_eq!((nw, nh), (1280, 720));
        assert_eq!(out.len(), rgba.len());
    }

    #[test]
    fn png_encoding_round_trips_dimensions() {
        let w = 4u32;
        let h = 3u32;
        let rgba = vec![200u8; (w * h * 4) as usize];
        let png = encode_png(&rgba, w, h).expect("encode");
        assert_eq!(&png[..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        let decoder = png::Decoder::new(std::io::Cursor::new(&png));
        let reader = decoder.read_info().expect("decode header");
        assert_eq!(reader.info().width, w);
        assert_eq!(reader.info().height, h);
    }

    #[test]
    fn input_blocked_message_names_uipi() {
        let msg = PlatformError::InputBlocked.to_string();
        assert!(msg.contains("UIPI"), "must name the real cause: {msg}");
        assert!(
            msg.contains("administrator"),
            "must tell the user how to fix it: {msg}"
        );
    }

    #[test]
    fn secure_desktop_message_distinguishes_lock_from_uac() {
        let msg = PlatformError::SecureDesktop("x".into()).to_string();
        assert!(msg.contains("locked"), "{msg}");
        assert!(msg.contains("UAC"), "{msg}");
    }

    /// 扩展键标志的回归钉子。
    ///
    /// 漏标的后果是**静默**的：`SendInput` 照样返回成功，但目标应用把导航键当成
    /// 主键区的同名键处理，于是 `alt+left`（浏览器后退）变成「什么都没发生」。
    /// 所以这张表必须钉死，删任何一项都会立刻红。
    #[test]
    fn navigation_keys_are_flagged_extended() {
        // 方向键（alt+left / alt+right 是最典型的受害者）。
        for vk in [0x25u16, 0x26, 0x27, 0x28] {
            assert!(
                is_extended_key(vk),
                "arrow 0x{vk:02X} must carry EXTENDEDKEY"
            );
        }
        // home/end/pageup/pagedown/insert/delete。
        for vk in [0x24u16, 0x23, 0x21, 0x22, 0x2D, 0x2E] {
            assert!(
                is_extended_key(vk),
                "nav key 0x{vk:02X} must carry EXTENDEDKEY"
            );
        }
        // 左右修饰键与 win（原实现已覆盖，必须继续覆盖）。
        for vk in [0xA0u16, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0x5B, 0x5C] {
            assert!(
                is_extended_key(vk),
                "modifier 0x{vk:02X} must carry EXTENDEDKEY"
            );
        }
        // 小键盘 / 与主键盘 / 同扫描码。
        assert!(is_extended_key(0x6F));
        assert!(is_extended_key(0x2C), "printscreen");
    }

    /// 反向钉子：普通字母/数字/功能键**不能**被误标成扩展键。
    ///
    /// 误标与漏标一样静默（应用会收到错误的键），所以两个方向都要测。
    #[test]
    fn ordinary_keys_are_not_flagged_extended() {
        for vk in [0x41u16, 0x5A, 0x30, 0x39, 0x0D, 0x09, 0x20, 0x08, 0x1B] {
            assert!(
                !is_extended_key(vk),
                "key 0x{vk:02X} must NOT carry EXTENDEDKEY"
            );
        }
        for vk in 0x70u16..=0x7B {
            assert!(
                !is_extended_key(vk),
                "F-key 0x{vk:02X} must NOT carry EXTENDEDKEY"
            );
        }
        // 小键盘数字是主键区外的键但**不是**扩展键（它们有自己的扫描码前缀）。
        for vk in 0x60u16..=0x69 {
            assert!(
                !is_extended_key(vk),
                "numpad 0x{vk:02X} must NOT carry EXTENDEDKEY"
            );
        }
    }
}

/// 真机冒烟：真实截一块屏、真实发一次输入，验证平台层不是「能编译但跑不通」。
///
/// `#[ignore]`：它会读真实屏幕、发真实输入，所以不进默认 CI。
/// 手动跑：`cargo test -p gourd-work-core --lib computer::platform::real -- --ignored --nocapture`
///
/// 刻意**不做**的事：不点任何东西、不敲任何键、不把截图落盘——只做「截一张验证
/// 尺寸与编码」和「把指针原地移回自己」两件事。后者是验证绝对坐标归一化的
/// **往返**（0..65535 映射错了会立刻表现为「移过去不在原处」），而且对用户零干扰。
#[cfg(test)]
mod real {
    use super::*;

    #[test]
    #[ignore = "reads the real screen; run manually with --ignored"]
    fn real_preflight_and_geometry() {
        preflight_sync().expect("当前必须是可交互的用户桌面");
        let vd = virtual_desktop_sync().expect("虚拟桌面几何");
        println!(
            "virtual desktop: origin=({},{}) size={}x{}",
            vd.origin_x, vd.origin_y, vd.width, vd.height
        );
        assert!(vd.width > 0 && vd.height > 0);
        // 归一化往返：屏幕最右/最下像素必须映射到 65535，最左/最上到 0。
        assert_eq!(vd.to_normalized(vd.origin_x, vd.origin_y), (0, 0));
        assert_eq!(
            vd.to_normalized(vd.origin_x + vd.width - 1, vd.origin_y + vd.height - 1),
            (65535, 65535)
        );
    }

    #[test]
    #[ignore = "captures the real screen; run manually with --ignored"]
    fn real_capture_produces_a_valid_png() {
        let vd = virtual_desktop_sync().expect("geometry");
        let budget = crate::tools::computer::max_long_edge_for(vd.width as u32, vd.height as u32);
        let cap = capture_sync(budget).expect("截图必须成功");
        println!(
            "capture: image={}x{} screen={}x{} png={} bytes (budget long edge={})",
            cap.image_w,
            cap.image_h,
            cap.geometry.width,
            cap.geometry.height,
            cap.png.len(),
            budget
        );
        assert_eq!(
            &cap.png[..8],
            &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A],
            "必须是 PNG"
        );
        // 解回来核对尺寸：光看字节数不能证明编码正确。
        // `read_info` 消费 decoder，所以要解两遍（一遍读头断言，一遍解像素）。
        let reader = png::Decoder::new(std::io::Cursor::new(&cap.png))
            .read_info()
            .expect("PNG 头必须可解");
        assert_eq!(reader.info().width, cap.image_w);
        assert_eq!(reader.info().height, cap.image_h);
        assert_eq!(
            cap.geometry.width, vd.width,
            "帧几何必须等于捕获时的虚拟桌面"
        );
        // 不是一张全黑/全白的空图：真实屏幕几乎不可能所有像素同色。
        let mut reader = png::Decoder::new(std::io::Cursor::new(&cap.png))
            .read_info()
            .expect("PNG 头必须可解");
        let size = reader
            .output_buffer_size()
            .expect("PNG 头已解出尺寸，缓冲区大小必须可算");
        let mut buf = vec![0; size];
        let info = reader.next_frame(&mut buf).expect("PNG 帧必须可解");
        let px = &buf[..info.buffer_size()];
        let (mut min, mut max) = (255u8, 0u8);
        for chunk in px.chunks_exact(4).step_by(97) {
            min = min.min(chunk[0]);
            max = max.max(chunk[0]);
        }
        println!("pixel spread: min={min} max={max}");
        assert!(max > min, "整屏单色说明截到的是黑屏/空桌面，不是真实画面");
    }

    #[tokio::test]
    #[ignore = "sends real input; run manually with --ignored"]
    async fn real_pointer_move_round_trips_to_the_same_spot() {
        let (x, y) = cursor_position().await.expect("读取光标位置");
        println!("cursor before: ({x}, {y})");
        let vd = virtual_desktop().await.expect("geometry");
        // 原地移动：验证 0..65535 归一化往返正确，且对用户零可见干扰。
        mouse_move(&vd, x, y)
            .await
            .expect("移动必须被系统接受（否则是 UIPI 或坐标算错）");
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let (x2, y2) = cursor_position().await.expect("再次读取光标位置");
        println!("cursor after:  ({x2}, {y2})");
        // 允许 1 像素误差（除法取整），不允许「移到了别处」。
        assert!(
            (x2 - x).abs() <= 1 && (y2 - y).abs() <= 1,
            "原地移动后光标跑到了 ({x2},{y2})，原为 ({x},{y})"
        );
    }
}
