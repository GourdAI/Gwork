//! Explicit, one-shot delegation selected by a fresh user submission.

use super::{ChatMessage, ReActConfig, StopReason, ToolContext, ToolRegistry};
use crate::agents::AgentManager;
use crate::llm::{FunctionCall, ToolCall};
use crate::protocol::Frame;
use crate::tools::ToolOutput;
use std::path::Path;

/// Only line-leading, valid, registered `/agent` mentions are routable. Hidden but
/// registered agents remain explicitly selectable; visibility only controls the
/// model-facing roster, not a user's deliberate composer choice.
#[derive(Debug)]
pub struct DirectSubagent {
    pub(super) agent_name: String,
    pub(super) prompt: String,
}

impl DirectSubagent {
    /// Only the first token of a fresh input can select a registered agent.
    /// Do not trim the input or scan later lines: prose and paths are text.
    pub fn parse(input: &str, workspace: &Path) -> Option<Self> {
        let (name, prompt) = Self::split(input)?;
        if Self::is_reserved_command(name) {
            return None;
        }
        Self::from_roster(name, prompt, &AgentManager::load(Some(workspace)))
    }

    /// 只做**形态**判定（行首 `/name` + 空白 + 非空正文），不查花名册也不查命令表。
    ///
    /// `pub(crate)`：定时任务路径要在**不解析路由**的前提下判断「这条指令有没有行首
    /// /agent」，好决定附件前缀能不能前置（前置会把 `/name` 挤出首位 → 委派静默失效）。
    /// 判定口径必须与 [`Self::parse`] 逐字同源，所以复用这一个函数而不是在调用方另写一份。
    ///
    /// 【2026-12 用户拍板】唤醒符由 `@` 改为 `/`，与技能、内建命令共用同一个入口，`@`
    /// 彻底移除。名字字符集 `[A-Za-z0-9_-]` 与 agent 定义文件的命名口径同源，因此
    /// `/design/lanhu`（两级技能名）与 `/usr/bin/env`（路径）都必然落在形态之外。
    pub(crate) fn split(input: &str) -> Option<(&str, &str)> {
        let rest = input.strip_prefix('/')?;
        let end = rest.find(char::is_whitespace)?;
        let name = &rest[..end];
        if name.is_empty()
            || !name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        {
            return None;
        }
        let prompt = rest[end..].trim_start();
        if prompt.is_empty() {
            return None;
        }
        Some((name, prompt))
    }

    /// 内建命令优先：名字落在 `/web/chat/input` 的命令表里时，不得被当作子代理。
    ///
    /// 口径与 `commands::parse` 一致（先小写再查表），否则 `/Clear x` 会被同名子代理
    /// 吃掉，而 `/clear x` 走命令 —— 同一个名字两种结果。
    pub(crate) fn is_reserved_command(name: &str) -> bool {
        crate::server::commands::is_supported(&name.to_lowercase())
    }

    /// 形态像子代理选择、但**没有**解析成功的名字。
    ///
    /// 只在 [`Self::parse`] 返回 `None` 之后调用：那一刻「行首 `/name` + 空白 + 非空正文」
    /// 已经成立。名字交还给调用方，「用户明明选了子代理却静默降级成普通提示词」就能变成
    /// 一句可见的提示。**不阻断发送**：行首 `/word` 也可能是普通正文或路径。
    ///
    /// 两个**已知会被其它机制消费**的前缀必须排除，否则每挂一个技能都会误报「未找到
    /// 子代理」：
    /// * 内建命令 —— 由 `handle_slash_command` 处理；
    /// * 已存在的技能（含停用）—— 定时任务页的技能就是以 `/id ` **文本**形态留在指令里的
    ///   （`app-automation.js`），它永远到不了子代理路由。
    pub(crate) fn unroutable_mention<'a>(input: &'a str, workspace: &Path) -> Option<&'a str> {
        let (name, _) = Self::split(input)?;
        if Self::is_reserved_command(name) {
            return None;
        }
        if crate::skills::SkillRegistry::with_workspace(workspace)
            .load_all()
            .iter()
            .any(|s| s.name == name)
        {
            return None;
        }
        Some(name)
    }

    pub(super) fn from_roster(name: &str, prompt: &str, agents: &AgentManager) -> Option<Self> {
        let def = agents.get(name)?;
        if def.enabled {
            Some(Self {
                agent_name: name.to_owned(),
                prompt: prompt.to_owned(),
            })
        } else {
            None
        }
    }

    /// Keep attachment context outside the routing token; never remove `/skill-id`.
    pub(crate) fn with_prefix(mut self, prefix: &str) -> Self {
        if !prefix.is_empty() {
            self.prompt = format!("{prefix}\n{}", self.prompt);
        }
        self
    }
}

/// Runs before the first model request, outside the ReAct/retry loop. All execution
/// still goes through the registry and the ordinary run's ToolContext/gate.
pub(super) async fn execute(
    registry: &ToolRegistry,
    request: DirectSubagent,
    config: &ReActConfig,
    ctx: &ToolContext,
    messages: &mut Vec<ChatMessage>,
    seq: &mut i64,
) -> Result<(), (StopReason, String)> {
    if ctx.cancel.is_cancelled() {
        return Err((StopReason::Cancelled, String::new()));
    }
    let emit = |frame: Frame, seq: &mut i64| {
        let frame = frame.run(&ctx.run_id).seq(*seq);
        *seq += 1;
        if let Some(tx) = &ctx.frame_tx {
            let _ = tx.send(frame);
        }
    };
    let agent_name = request.agent_name.clone();
    let args = serde_json::json!({
        "agent_name": agent_name,
        "prompt": request.prompt,
        "description": format!("用户选择 /{}", request.agent_name),
        "background": false,
    });
    let call = ToolCall {
        id: ctx.tool_call_id.clone(),
        call_type: "function".into(),
        thought_signature: None,
        function: FunctionCall {
            name: "task".into(),
            arguments: args.to_string(),
        },
    };
    messages.push(ChatMessage::assistant_with_tools(vec![call]));
    emit(
        Frame::action_start(&ctx.session_id, "task", &ctx.tool_call_id, args.clone()),
        seq,
    );

    // PermissionSettings allowlist filters definitions only. Check it explicitly
    // before the registry call (which enforces the per-run ToolGate) so selecting
    // /agent cannot turn a hidden `task` tool into an available capability.
    let mut output = if !registry.is_allowed("task", &config.settings.permission) {
        ToolOutput::err("当前权限不允许 task 工具，无法执行所选子代理。")
    } else {
        tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => ToolOutput::err("Cancelled by user"),
            output = registry.execute("task", args, ctx) => output,
        }
    };
    // The shipped foreground task tool never suspends. Fail closed if a replacement
    // violates that contract; do not treat a pending operation as a successful result.
    if output.suspend.is_some() {
        output = ToolOutput::err("task 工具未完成初始化委派：不支持的挂起结果。");
    }
    let cancelled = ctx.cancel.is_cancelled();
    let preview: String = output.text.chars().take(600).collect();
    emit(
        if cancelled || output.is_error {
            Frame::action_end_failed(&ctx.session_id, "task", &ctx.tool_call_id, &preview)
        } else {
            Frame::action_end(&ctx.session_id, "task", &ctx.tool_call_id, &preview)
        },
        seq,
    );
    messages.push(ChatMessage::tool_result_with_images(
        &ctx.tool_call_id,
        &output.text,
        output.image_urls,
    ));
    if cancelled {
        return Err((StopReason::Cancelled, String::new()));
    }
    if output.is_error {
        return Err((
            StopReason::Error,
            format!(
                "无法执行所选子代理 @{}（task）：{}",
                request.agent_name, output.text
            ),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ModelConfig, PermissionSettings, Settings};
    use crate::tools::registry::Tool;
    use crate::tools::{ToolOutput, ToolRegistry};
    use async_trait::async_trait;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct MockTask {
        calls: Arc<AtomicUsize>,
        outcome: MockOutcome,
    }

    enum MockOutcome {
        Success,
        Failure,
        Pending,
    }

    #[async_trait]
    impl Tool for MockTask {
        fn name(&self) -> &str {
            "task"
        }
        fn description(&self) -> &str {
            "mock task"
        }
        fn parameters_schema(&self) -> serde_json::Value {
            serde_json::json!({"type":"object"})
        }

        async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
            self.calls.fetch_add(1, Ordering::SeqCst);
            assert_eq!(args["agent_name"], "explore");
            assert_eq!(args["background"], false);
            assert_eq!(ctx.run_id, "run-direct-test");
            assert!(ctx.gate.as_ref().unwrap().allows("task", false));
            match self.outcome {
                MockOutcome::Success => ToolOutput::ok("mock sub-agent result"),
                MockOutcome::Failure => ToolOutput::err("mock task failure"),
                MockOutcome::Pending => std::future::pending().await,
            }
        }
    }

    async fn mock_model() -> (
        u16,
        tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (seen_tx, seen_rx) = tokio::sync::mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = Vec::new();
                let mut buf = [0u8; 16 * 1024];
                for _ in 0..64 {
                    match tokio::time::timeout(
                        std::time::Duration::from_millis(100),
                        socket.read(&mut buf),
                    )
                    .await
                    {
                        Ok(Ok(n)) if n > 0 => request.extend_from_slice(&buf[..n]),
                        _ => break,
                    }
                    if let Some(header_end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..header_end]);
                        let body_len = headers
                            .lines()
                            .find_map(|line| {
                                let (key, value) = line.split_once(':')?;
                                key.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        if request.len() >= header_end + 4 + body_len {
                            break;
                        }
                    }
                }
                let _ = seen_tx.send(request);
                let body = concat!(
                    "HTTP/1.1 200 OK\r\n",
                    "Content-Type: text/event-stream\r\n",
                    "Connection: close\r\n\r\n",
                    "data: {\"choices\":[{\"delta\":{\"content\":\"main summary\"}}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                    "data: [DONE]\n\n",
                );
                let _ = socket.write_all(body.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        (port, seen_rx, server)
    }

    fn config(
        port: u16,
        outcome: MockOutcome,
        allow_task: bool,
    ) -> (ReActConfig, Arc<AtomicUsize>, Arc<ToolRegistry>) {
        let calls = Arc::new(AtomicUsize::new(0));
        let mut settings = Settings::default();
        if !allow_task {
            settings.permission = PermissionSettings {
                tools: vec!["read".into()],
                ..PermissionSettings::default()
            };
        }
        let config = ReActConfig {
            session_id: "work-direct-test".into(),
            run_id: "run-direct-test".into(),
            model: ModelConfig {
                name: "mock".into(),
                standard: "openai".into(),
                api_url: format!("http://127.0.0.1:{port}"),
                api_key: "test".into(),
                model: "mock".into(),
                ..Default::default()
            },
            settings,
            max_turns: 3,
            ..ReActConfig::default()
        };
        let mut registry = ToolRegistry::new();
        registry.register(Arc::new(MockTask {
            calls: calls.clone(),
            outcome,
        }));
        (config, calls, Arc::new(registry))
    }

    fn direct_request(prompt: &str) -> DirectSubagent {
        DirectSubagent {
            agent_name: "explore".into(),
            prompt: prompt.into(),
        }
    }

    fn history() -> Vec<ChatMessage> {
        vec![
            ChatMessage::system("system"),
            ChatMessage::user("/explore /audit inspect"),
        ]
    }

    #[tokio::test]
    async fn selected_task_executes_once_before_llm_and_records_real_tool_pair() {
        let (port, mut requests, server) = mock_model().await;
        let (config, calls, registry) = config(port, MockOutcome::Success, true);
        let agent = super::super::ReActAgent::new(registry);
        let (tx, mut frames) = tokio::sync::mpsc::unbounded_channel();
        let result = agent
            .run_with_direct_subagent(
                &config,
                history(),
                tx,
                tokio_util::sync::CancellationToken::new(),
                Some(direct_request("/audit inspect")),
            )
            .await;
        assert_eq!(
            result.stop_reason,
            StopReason::Completed,
            "{}",
            result.final_answer
        );
        assert_eq!(result.final_answer, "main summary");
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "direct route must invoke task exactly once"
        );
        let request = requests
            .try_recv()
            .expect("main model should be called after the task");
        let request = String::from_utf8_lossy(&request);
        let body: serde_json::Value =
            serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        let messages = body["messages"].as_array().unwrap();
        let assistant_call = messages
            .iter()
            .find(|m| m["role"] == "assistant" && m["tool_calls"].is_array())
            .unwrap();
        assert_eq!(assistant_call["tool_calls"][0]["function"]["name"], "task");
        let call_id = assistant_call["tool_calls"][0]["id"].as_str().unwrap();
        let result_message = messages
            .iter()
            .find(|m| m["role"] == "tool" && m["tool_call_id"] == call_id)
            .unwrap();
        assert!(result_message["content"]
            .as_str()
            .unwrap()
            .contains("mock sub-agent result"));
        assert!(
            messages.iter().any(|m| m["role"] == "user"
                && m["content"].as_str().unwrap().contains("/audit inspect")),
            "skill command remains user context"
        );
        let frame_types: Vec<_> = std::iter::from_fn(|| frames.try_recv().ok())
            .map(|f| f.frame_type)
            .collect();
        assert!(frame_types.iter().any(|t| t == "action_start"));
        assert!(frame_types.iter().any(|t| t == "action_end"));
        server.abort();
    }

    #[tokio::test]
    async fn selected_task_failure_is_reported_without_a_model_call() {
        let (port, mut requests, server) = mock_model().await;
        let (config, calls, registry) = config(port, MockOutcome::Failure, true);
        let agent = super::super::ReActAgent::new(registry);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let result = agent
            .run_with_direct_subagent(
                &config,
                history(),
                tx,
                tokio_util::sync::CancellationToken::new(),
                Some(direct_request("do work")),
            )
            .await;
        assert_eq!(result.stop_reason, StopReason::Error);
        assert!(result.final_answer.contains("mock task failure"));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(
            requests.try_recv().is_err(),
            "failed task must not ask the model to pretend it ran"
        );
        let call_id = result
            .messages
            .iter()
            .find_map(|m| m.tool_calls.as_ref()?.first().map(|c| c.id.as_str()))
            .unwrap();
        assert!(
            result
                .messages
                .iter()
                .any(|m| m.tool_call_id.as_deref() == Some(call_id)),
            "failure still persists the actual tool result"
        );
        server.abort();
    }

    #[tokio::test]
    async fn cancellation_during_selected_task_stops_before_model_call() {
        let (port, mut requests, server) = mock_model().await;
        let (config, calls, registry) = config(port, MockOutcome::Pending, true);
        let agent = Arc::new(super::super::ReActAgent::new(registry));
        let cancel = tokio_util::sync::CancellationToken::new();
        let cancel_later = cancel.clone();
        let trigger = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            cancel_later.cancel();
        });
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let result = agent
            .run_with_direct_subagent(
                &config,
                history(),
                tx,
                cancel,
                Some(direct_request("do work")),
            )
            .await;
        trigger.await.unwrap();
        assert_eq!(result.stop_reason, StopReason::Cancelled);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(
            requests.try_recv().is_err(),
            "cancelled direct task must not reach the model"
        );
        server.abort();
    }

    #[tokio::test]
    async fn task_permission_denial_is_explicit_and_does_not_call_registry_tool_or_model() {
        let (port, mut requests, server) = mock_model().await;
        let (config, calls, registry) = config(port, MockOutcome::Success, false);
        let agent = super::super::ReActAgent::new(registry);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let result = agent
            .run_with_direct_subagent(
                &config,
                history(),
                tx,
                tokio_util::sync::CancellationToken::new(),
                Some(direct_request("do work")),
            )
            .await;
        assert_eq!(result.stop_reason, StopReason::Error);
        assert!(result.final_answer.contains("权限不允许 task"));
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "permission check must happen before registry execution"
        );
        assert!(
            requests.try_recv().is_err(),
            "permission refusal must not fall through to model delegation"
        );
        server.abort();
    }
}
