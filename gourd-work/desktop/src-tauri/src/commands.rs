//! Tauri commands exposed to the frontend through `window.__GOURD_IPC__`.
//!
//! Only commands this kernel can genuinely honour are registered. The frontend
//! guards every call with `typeof ipc.X === 'function'`, so an absent command
//! degrades to the browser-mode path instead of failing at runtime — which is why
//! there is deliberately no `restart_backend` (the kernel is in-process).
//! `remote_*` and `updater_*` live in their own modules (`remote/`, `updater.rs`)
//! and are registered in `lib.rs`; auto-update reads the admin-uploaded latest.json.

use tauri::State;

use crate::ipc_bridge::{MAIN_WINDOW_LABEL, MAIN_WINDOW_TITLE};
use crate::AppState;

/// Get the kernel server port (frontend uses this to connect WS/HTTP).
#[tauri::command]
pub fn get_kernel_port(state: State<AppState>) -> u16 {
    state.kernel_port
}

/// Get the kernel's absolute origin, e.g. `http://127.0.0.1:51234`.
///
/// The page itself is served from `tauri.localhost`, so relative API paths cannot
/// reach the kernel; `js/kernel-bridge.js` rewrites them using this value.
#[tauri::command]
pub fn get_kernel_origin(state: State<AppState>) -> String {
    state.kernel_origin.clone()
}

/// Get the current workspace path.
#[tauri::command]
pub fn get_workspace(state: State<AppState>) -> String {
    state.workspace.to_string_lossy().to_string()
}

/// Application version, for the About panel.
#[tauri::command]
pub fn get_app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Backend readiness for the boot gate.
///
/// Returns `'ready'` / `'starting'` / `'failed'`. The frontend releases its
/// startup request queue on `'ready'`; anything else makes it wait out a 65 s
/// fallback, so this must not stay `'starting'` once the kernel is answering.
#[tauri::command]
pub fn get_backend_state(state: State<AppState>) -> &'static str {
    use std::sync::atomic::Ordering;
    if state.kernel_ready.load(Ordering::SeqCst) {
        "ready"
    } else if state
        .kernel_error
        .lock()
        .map(|e| e.is_some())
        .unwrap_or(false)
    {
        "failed"
    } else {
        "starting"
    }
}

/// Diagnostic detail shown in the boot error bar.
#[tauri::command]
pub fn get_backend_detail(state: State<AppState>) -> serde_json::Value {
    let last_error = state.kernel_error.lock().ok().and_then(|g| g.clone());
    serde_json::json!({
        "running": last_error.is_none(),
        "embedded": true,
        "port": state.kernel_port,
        "origin": state.kernel_origin,
        "workspace": state.workspace.to_string_lossy(),
        "lastError": last_error,
        "logPath": null,
    })
}

/// Set the window title (the frontend appends the active project name).
///
/// 空标题回退到 `MAIN_WINDOW_TITLE` 常量（与建窗、托盘 tooltip 同源），
/// 不再写死字面量 —— 三处各自硬编码时，改产品名会漏掉其中一两处。
#[tauri::command]
pub fn set_window_title(app: tauri::AppHandle, title: String) {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = w.set_title(if title.is_empty() {
            MAIN_WINDOW_TITLE
        } else {
            &title
        });
    }
}

/// Open a native directory picker dialog.
#[tauri::command]
pub async fn pick_directory(app: tauri::AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let result = app.dialog().file().blocking_pick_folder();
    result.and_then(|p| p.as_path().map(|path| path.to_string_lossy().to_string()))
}

/// Open a native file picker dialog.
///
/// Separate from `pick_directory` on purpose: a private key is a file, and the
/// folder picker cannot select one.
#[tauri::command]
pub async fn pick_file(app: tauri::AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let result = app.dialog().file().blocking_pick_file();
    result.and_then(|p| p.as_path().map(|path| path.to_string_lossy().to_string()))
}

/// Open a local folder in the system file manager (Explorer / Finder / xdg-open).
///
/// 侧栏项目「⋯」菜单的「打开文件夹」。与 external_link.rs 的 http(s) 守卫不同，
/// 这里的入参是文件系统路径，必须自己把住两道门：
/// 1. 拒绝空路径与含控制字符/引号的异常输入。三个平台都用 `Command::new` 直接
///    派发（explorer/open/xdg-open，参数不经 shell 解析），注入面本就很小，
///    这道校验是纵深防御：路径将来若被拼进任何 shell 形态，先在此拦截；
/// 2. 只服务**本机**路径：远端主机的工作区不在本地文件系统里，打开必然失败，
///    由前端（按 _scope 判断）负责不对远端项目渲染该项；这里再拒一次非绝对路径。
#[tauri::command]
pub fn open_local_folder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("path is empty".into());
    }
    // 控制字符（含换行）与引号不进系统 shell：cmd /c start 与 open 的参数都会因此断裂
    if path
        .chars()
        .any(|c| c.is_control() || c == '"' || c == '\'')
    {
        return Err("path contains unsupported characters".into());
    }
    if !std::path::Path::new(path).is_absolute() {
        return Err("path is not absolute".into());
    }
    if !std::path::Path::new(path).is_dir() {
        return Err("path is not an existing directory".into());
    }
    // spawn 失败必须回 Err 而不是吞掉：is_dir() 通过后、spawn 前目录仍可能被删，
    // 或 Linux 上 xdg-open 不存在。吞错误会让前端 toast 永远不出现、用户点了没反应。
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        // explorer.exe 打开目录最稳（`cmd /c start ""` 在个别系统上会弹新控制台窗）；
        // CREATE_NO_WINDOW 确保不闪黑框。
        Command::new("explorer.exe")
            .arg(path)
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| format!("failed to launch explorer: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|e| format!("failed to launch open: {e}"))?;
    }
    #[cfg(target_os = "linux")]
    {
        // xdg-open 是 freedesktop 标准；二进制不存在时 spawn 报错，原样上抛给前端 toast。
        use std::process::Command;
        Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map_err(|e| format!("failed to launch xdg-open: {e}"))?;
    }
    Ok(())
}
