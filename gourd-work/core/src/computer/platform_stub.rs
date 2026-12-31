//! 非 Windows 平台的占位实现。
//!
//! 第一版只在 Windows 落地真实能力（内核的桌面壳本身也只发 Windows 包）。
//! 但**不能因此不编译**：工具层会无条件引用 `imp::*`，缺失会导致
//! macOS / Linux 构建直接失败。
//!
//! 而且拒绝文案必须可执行：模型拿到的是「这台机器不支持，请改用其它方式」
//! 而不是 `Unknown tool`——后者会让它以为工具名写错了而反复换名字重试。

use super::geometry::{DisplayGeometry, VirtualDesktop};

/// 平台层错误（与 Windows 版同一形状，保证上层模式匹配不必 cfg）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlatformError {
    Unsupported(String),
    Win32 { call: &'static str, code: i32 },
    InputBlocked,
    OutOfBounds,
    Encode(String),
}

impl std::fmt::Display for PlatformError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unsupported(what) => write!(
                f,
                "Computer control is not implemented on this operating system ({what}); only \
                 Windows is supported. Tell the user this task cannot be done with computer \
                 control here and continue with the tools you do have."
            ),
            Self::Win32 { call, code } => write!(f, "{call} failed (error {code})"),
            Self::InputBlocked => write!(f, "No input events were accepted by the system."),
            Self::OutOfBounds => write!(f, "The target point lies outside the virtual desktop."),
            Self::Encode(detail) => write!(f, "Screenshot encoding failed: {detail}"),
        }
    }
}

impl std::error::Error for PlatformError {}

const UNSUPPORTED: &str = "current build targets a non-Windows OS";

pub async fn virtual_desktop() -> Result<VirtualDesktop, PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub fn virtual_desktop_sync() -> Result<VirtualDesktop, PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn preflight() -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub fn preflight_sync() -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowInfo {
    pub hwnd: isize,
    pub title: String,
    pub origin_x: i32,
    pub origin_y: i32,
    pub width: i32,
    pub height: i32,
    pub foreground: bool,
}

#[derive(Debug, Clone)]
pub struct Capture {
    pub png: Vec<u8>,
    pub image_w: u32,
    pub image_h: u32,
    pub geometry: DisplayGeometry,
}

pub async fn list_windows() -> Result<Vec<WindowInfo>, PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub fn list_windows_sync() -> Result<Vec<WindowInfo>, PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub fn foreground_window_sync() -> isize {
    0
}

pub async fn capture(_max_long_edge: u32) -> Result<Capture, PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub fn capture_sync(_max_long_edge: u32) -> Result<Capture, PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn capture_window(_hwnd: isize, _max_long_edge: u32) -> Result<Capture, PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub fn capture_window_sync(_hwnd: isize, _max_long_edge: u32) -> Result<Capture, PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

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

pub async fn click(
    _vd: &VirtualDesktop,
    _x: i32,
    _y: i32,
    _button: MouseButton,
    _count: u32,
    _modifiers: &[u16],
) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn mouse_move(_vd: &VirtualDesktop, _x: i32, _y: i32) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn drag(
    _vd: &VirtualDesktop,
    _x1: i32,
    _y1: i32,
    _x2: i32,
    _y2: i32,
) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn button(_down: bool) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn scroll(
    _vd: &VirtualDesktop,
    _x: i32,
    _y: i32,
    _direction: ScrollDirection,
    _amount: u32,
) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn type_text(_text: &str) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn press_keys(_keys: &[u16], _hold_ms: u64) -> Result<(), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn cursor_position() -> Result<(i32, i32), PlatformError> {
    Err(PlatformError::Unsupported(UNSUPPORTED.into()))
}

pub async fn release_all() {}
