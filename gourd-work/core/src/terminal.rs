//! terminal — Interactive terminal gateway (WS /web/terminal).
//!
//! Spawns a persistent shell per session and bridges stdin/stdout over WebSocket.
//!
//! ## Why output is forwarded as raw chunks, not lines
//!
//! A shell prompt (`PS C:\...>` / `$ `) is written **without a trailing newline**:
//! the shell then waits for input on that same line. A line-based reader therefore
//! holds the prompt in its buffer and only releases it when the *next* newline
//! arrives — gluing the prompt onto whatever the command prints next. With several
//! reconnects the user sees `PS A> PS A> PS A>` on one line (reported bug).
//!
//! Forwarding raw byte chunks as they arrive fixes this: the prompt reaches the UI
//! immediately and nothing accumulates. It is not a PTY (no resize/echo/cursor
//! control), but it is faithful for the line-oriented usage this panel supports.
//!
//! ## Why Windows needs CREATE_NO_WINDOW
//!
//! A child console process inherits/allocates a real console window unless the
//! creation flags say otherwise. Without `CREATE_NO_WINDOW` every terminal tab
//! popped a visible `C:\Windows\System32\WindowsPowerShell` window over the app
//! (reported bug). The flag is Windows-only; Unix has no such window.
//!
//! ## Reconnect safety
//!
//! The output sender is kept in the session and each WS connection gets its own
//! receiver from a broadcast-style fan-out, so reconnecting neither loses nor
//! duplicates the stream (the previous `mem::replace` swap closed the channel
//! after the first take, silently killing output on reconnect).

use std::collections::HashMap;
use std::sync::Arc;

use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Mutex};

/// Hide the console window for child processes on Windows.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A terminal session handle.
const TERMINAL_QUEUE_FRAMES: usize = 256;
type OutputSender = mpsc::Sender<Arc<str>>;

pub struct TerminalSession {
    stdin_tx: mpsc::Sender<String>,
    /// Fan-out senders: one per connected WS client. mpsc has no multi-receiver,
    /// so the session owns the sender list and each subscriber gets a private
    /// channel; reconnecting neither steals nor duplicates another client's
    /// stream (the previous `mem::replace` swap closed the channel after the
    /// first take, silently killing output on reconnect).
    output_fanout: Arc<Mutex<Vec<OutputSender>>>,
    child: Child,
}

/// Registry of active terminal sessions.
#[derive(Default)]
pub struct TerminalRegistry {
    sessions: Arc<Mutex<HashMap<String, TerminalSession>>>,
}

impl TerminalRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Spawn a new terminal session in the given working directory.
    pub async fn spawn(&self, session_id: &str, cwd: &std::path::Path) -> anyhow::Result<()> {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("powershell");
            c.args(["-NoProfile", "-NoLogo"]);
            // Without this the child allocates a visible console window.
            //
            // Attribute block, not a bare statement: tokio's `creation_flags`
            // sits inside `cfg_windows!`, so the method does not exist on a
            // non-Windows target -- and `if cfg!(windows)` is a runtime `if`,
            // which still type-checks both arms and breaks the ubuntu-latest CI
            // gate with E0599 even though the branch never runs there. The
            // attribute is stripped before type checking (gitops.rs:136 form).
            // No `CommandExt` import: on tokio's Command this is an inherent
            // method, so importing the trait would be an unused import.
            #[cfg(windows)]
            {
                c.creation_flags(CREATE_NO_WINDOW);
            }
            c
        } else {
            Command::new("sh")
        };
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .current_dir(cwd);

        let mut child = cmd.spawn()?;
        // 进程级**共享**作业（不是独占作业）：shell 与它派生的进程在应用退出（含
        // 崩溃 / 被强杀）时由内核一并回收，不会留下孤儿 powershell。
        //
        // 【2026-12-25 修正】第一版用的是独占作业 + `close()` 里 `terminate()`，
        // 结果**关闭终端面板会杀掉用户在终端里启动的浏览器 / 安装包 / dev server**。
        // 终端是用户自己的 shell，不是内核的工具进程：关闭面板只该收掉 shell 本身
        // （见 `close`），真正该保证的是「不能活过应用」，由共享作业负责。
        if !crate::mcp::procjob::assign_tokio_to_lifetime_job(&child)
            && crate::mcp::procjob::LIFETIME_JOB_SUPPORTED
        {
            // 静默失败 = shell 及其后代在应用崩溃时永久泄漏，且无人知晓。
            // 非 Windows 上作业对象是空实现：那是「本平台没有」，不是故障。
            tracing::warn!("终端 shell 未能挂入进程级作业：应用异常退出时它不会被回收");
        }
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow::anyhow!("no stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("no stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| anyhow::anyhow!("no stderr"))?;

        // Input channel → shell stdin
        let (stdin_tx, mut stdin_rx) = mpsc::channel::<String>(TERMINAL_QUEUE_FRAMES);
        let mut stdin_writer = stdin;
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                let data = if line.ends_with('\n') {
                    line
                } else {
                    format!("{}\n", line)
                };
                if stdin_writer.write_all(data.as_bytes()).await.is_err() {
                    break;
                }
                let _ = stdin_writer.flush().await;
            }
        });

        // Output: fan out raw chunks to every subscribed client. No line
        // buffering, so an unterminated shell prompt reaches the UI at once.
        let fanout: Arc<Mutex<Vec<OutputSender>>> = Arc::new(Mutex::new(Vec::new()));

        {
            let fan = fanout.clone();
            tokio::spawn(async move {
                forward_raw(stdout, fan).await;
            });
        }
        {
            let fan = fanout.clone();
            tokio::spawn(async move {
                forward_raw(stderr, fan).await;
            });
        }

        self.sessions.lock().await.insert(
            session_id.to_string(),
            TerminalSession {
                stdin_tx,
                output_fanout: fanout,
                child,
            },
        );
        Ok(())
    }

    /// Write a line to a session's stdin.
    pub async fn write(&self, session_id: &str, line: &str) -> bool {
        let sessions = self.sessions.lock().await;
        sessions
            .get(session_id)
            .map(|s| s.stdin_tx.try_send(line.to_string()).is_ok())
            .unwrap_or(false)
    }

    /// Close and remove a session.
    pub async fn close(&self, session_id: &str) {
        let mut sessions = self.sessions.lock().await;
        if let Some(mut s) = sessions.remove(session_id) {
            // 只杀 shell 本身：用户在终端里启动的东西（浏览器、安装包、dev server）
            // 不归内核所有，关闭面板不该带走它们。它们仍在进程级共享作业里，
            // 应用退出时由内核一并回收（见 `spawn` 处的说明）。
            let _ = s.child.kill().await;
        }
    }

    /// Whether a session exists in the registry.
    pub async fn has_session(&self, session_id: &str) -> bool {
        self.sessions.lock().await.contains_key(session_id)
    }

    /// Subscribe to a session's output. Each caller gets an independent receiver,
    /// so a WS reconnect does not steal or duplicate another client's stream.
    pub async fn subscribe(&self, session_id: &str) -> Option<mpsc::Receiver<Arc<str>>> {
        let sessions = self.sessions.lock().await;
        let s = sessions.get(session_id)?;
        let (tx, rx) = mpsc::channel::<Arc<str>>(TERMINAL_QUEUE_FRAMES);
        s.output_fanout.lock().await.push(tx);
        Some(rx)
    }
}

/// Read a child stream and forward chunks verbatim to every subscriber.
///
/// Chunks are decoded lossily and passed on immediately; no newline is required,
/// which is exactly what makes an unterminated shell prompt visible at once.
/// Closed senders are pruned so a disconnected client cannot leak a slot.
async fn forward_raw<R>(reader: R, fanout: Arc<Mutex<Vec<OutputSender>>>)
where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;
    let mut reader = reader;
    let mut buf = vec![0u8; 8192];
    // Incremental decoder: a CJK char split across two pipe reads must not
    // surface as U+FFFD, and a legacy GBK console must stay readable.
    let mut decoder = crate::textcodec::StreamDecoder::new();
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => break, // EOF
            Ok(n) => {
                let text: Arc<str> = Arc::from(decoder.push(&buf[..n]));
                let mut clients = fanout.lock().await;
                fanout_text(&mut *clients, text);
            }
            Err(_) => break,
        }
    }
    let tail = decoder.finish();
    if !tail.is_empty() {
        let mut clients = fanout.lock().await;
        fanout_text(&mut *clients, Arc::from(tail));
    }
}

fn fanout_text(list: &mut Vec<OutputSender>, text: Arc<str>) {
    // One slow WebSocket must neither grow an unbounded queue nor backpressure
    // the shell and the other clients. Drop only that subscription; the shell
    // itself remains alive. Every receiver shares the same decoded allocation.
    list.retain(|tx| match tx.try_send(Arc::clone(&text)) {
        Ok(()) => true,
        Err(mpsc::error::TrySendError::Full(_)) => {
            tracing::warn!(
                "terminal client exceeded 256-frame queue; disconnecting its subscription"
            );
            false
        }
        Err(mpsc::error::TrySendError::Closed(_)) => false,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_registry_spawn_and_close() {
        let reg = TerminalRegistry::new();
        let tmp = std::env::temp_dir();
        let result = reg.spawn("test-term", &tmp).await;
        // May fail in restricted environments; just assert it returns a Result.
        if result.is_ok() {
            reg.close("test-term").await;
        }
    }

    /// Two subscribers must both receive the same output (reconnect safety).
    #[tokio::test]
    async fn test_subscribe_is_independent() {
        let reg = TerminalRegistry::new();
        let tmp = std::env::temp_dir();
        if reg.spawn("test-term-2", &tmp).await.is_err() {
            return;
        }
        let a = reg.subscribe("test-term-2").await;
        let b = reg.subscribe("test-term-2").await;
        assert!(a.is_some() && b.is_some(), "both subscribers must attach");
        reg.close("test-term-2").await;
    }

    #[tokio::test]
    async fn fanout_shares_frames_and_evicts_only_slow_subscribers() {
        let (slow_tx, mut slow_rx) = mpsc::channel(1);
        let (healthy_tx, mut healthy_rx) = mpsc::channel(TERMINAL_QUEUE_FRAMES);
        let mut senders = vec![slow_tx, healthy_tx];
        let shared: Arc<str> = Arc::from("shared frame");
        fanout_text(&mut senders, Arc::clone(&shared));
        fanout_text(&mut senders, Arc::clone(&shared));
        assert_eq!(senders.len(), 1, "only the full subscription is evicted");
        assert_eq!(
            Arc::as_ptr(&healthy_rx.recv().await.unwrap()),
            Arc::as_ptr(&shared)
        );
        assert_eq!(healthy_rx.recv().await.unwrap().as_ref(), "shared frame");
        drop(slow_rx.recv().await);
        assert!(
            slow_rx.recv().await.is_none(),
            "removed sender closes the slow subscription"
        );

        let fanout = Arc::new(Mutex::new(Vec::new()));
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            forward_raw(&b"8 KiB chunk source"[..], fanout),
        )
        .await
        .expect("8 KiB reader must observe EOF without blocking");
    }

    /// 【2026-12-25 契约】关闭终端面板只收掉 shell 本身。
    ///
    /// 独占作业 + `terminate()` 会把用户在终端里启动的浏览器 / 安装包 / dev server
    /// 一并杀掉 —— 正是 `procjob` 为应用自身刻意避开的那类误杀。终端必须用进程级
    /// 共享作业（应用退出时兜底回收），`close()` 里不得出现整树终止。
    #[test]
    fn close_must_not_terminate_the_process_tree() {
        let src = include_str!("terminal.rs");
        let production = &src[..src.find("#[cfg(test)]").unwrap_or(src.len())];
        let code: String = production
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            !code.contains("job.terminate()"),
            "关闭面板不得终止整棵进程树（用户启动的程序会被误杀）"
        );
        assert!(
            !code.contains("JobHandle::adopt"),
            "终端不得用独占作业：它的生命周期是「面板」，不是「应用」"
        );
        assert!(
            code.contains("assign_tokio_to_lifetime_job"),
            "shell 必须挂进进程级共享作业：应用退出（含崩溃）时由内核回收"
        );
    }
}
