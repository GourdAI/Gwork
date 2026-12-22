//! notify.rs — 任务收尾的系统通知（Windows Toast / macOS Notification Center / Linux
//! freedesktop）。
//!
//! 前端在 `session_task_finished` 帧到达且**窗口未聚焦**时，经 `__GOURD_IPC__.notifyTaskFinished`
//! 调用本模块的 [`notify_task_finished`] 命令；文案由前端按 status + i18n 组好（内核帧只带
//! `status` / `title` / `preview`），本模块只负责把它交给操作系统。
//!
//! 【为什么不直接用 `tauri-plugin-notification` 的 JS 包】UI 是 ES5 + 无打包器，所有原生
//! 能力都经 `ipc_bridge.rs` 的 `__GOURD_IPC__` 桥接为命令（`pickDirectory` 等同款），
//! 多引一个 npm 包只会多一条 CSP/打包链路。
//!
//! 【点击通知的行为】不在此处理：三平台点击回调差异大（Windows 需要注册 AUMID /
//! 激活器），本轮只做「提醒」，点击由用户切回窗口完成。窗口标题的未读计数由前端
//! `app-task-notify.js` 维护，用户回到窗口即清零。

use tauri::AppHandle;
use tracing::debug;

/// 前端传入的通知请求（`__GOURD_IPC__.notifyTaskFinished({ title, body })`）。
///
/// 字段都是展示文案；`session_id` 仅用于日志关联。
#[derive(Debug, serde::Deserialize)]
pub struct NotifyRequest {
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default, rename = "sessionId")]
    pub session_id: String,
}

/// 纯函数：把请求裁成操作系统通知能接受的长度。
///
/// Windows Toast 的 body 超过 ~4 行会被截断成省略号且不可控；Linux 的 notify-send 对
/// 超长 body 直接丢字符。内核已把 preview 截到 80 字，但 title（会话标题）在极端情况下
/// 可达 30+ 字符 × 多字节，这里再兜一道：title 120 字符、body 200 字符。
pub(crate) fn clamp_for_os(req: &NotifyRequest) -> (String, String) {
    let cut = |s: &str, n: usize| -> String {
        let mut out: String = s.chars().take(n).collect();
        if s.chars().count() > n {
            out.push('…');
        }
        out
    };
    let title = cut(req.title.trim(), 120);
    let body = cut(req.body.trim(), 200);
    (title, body)
}

/// `notify_task_finished` 命令：弹一条系统通知。失败不 panic（通知只是提醒，不能
/// 因为系统通知服务不可用而影响任务流），错误原样返回给前端打 console。
#[tauri::command]
pub fn notify_task_finished(app: AppHandle, req: NotifyRequest) -> Result<(), String> {
    if req.title.trim().is_empty() {
        return Err("title is empty".into());
    }
    let (title, body) = clamp_for_os(&req);
    debug!(session = %req.session_id, title = %title, "task-finished notification");
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| format!("notification show failed: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(title: &str, body: &str) -> NotifyRequest {
        NotifyRequest {
            title: title.into(),
            body: body.into(),
            session_id: "work-1".into(),
        }
    }

    /// 中文按字符而非字节裁剪：按字节会把一个汉字劈成乱码，Toast 上显示为问号。
    #[test]
    fn clamp_counts_characters_not_bytes() {
        let (t, b) = clamp_for_os(&req("标题", &"字".repeat(250)));
        assert_eq!(t, "标题");
        assert_eq!(b.chars().count(), 201);
        assert!(b.ends_with('…'));
        let (t2, b2) = clamp_for_os(&req("  修复登录  ", "  正文  "));
        assert_eq!(t2, "修复登录");
        assert_eq!(b2, "正文", "short text must not get an ellipsis");
    }

    /// 反序列化契约：前端桥接传 `{title, body, sessionId}`，缺 body/sessionId 合法。
    #[test]
    fn request_deserializes_from_bridge_payload() {
        let v: NotifyRequest =
            serde_json::from_str(r#"{"title":"任务已完成","body":"预览","sessionId":"work-9f"}"#)
                .unwrap();
        assert_eq!(v.title, "任务已完成");
        assert_eq!(v.body, "预览");
        assert_eq!(v.session_id, "work-9f");
        let min: NotifyRequest = serde_json::from_str(r#"{"title":"t"}"#).unwrap();
        assert_eq!(min.body, "");
        assert_eq!(min.session_id, "");
        assert!(serde_json::from_str::<NotifyRequest>(r#"{"body":"no title"}"#).is_err());
    }
}
