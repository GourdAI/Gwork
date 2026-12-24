//! Exercise the real ReAct loop, tool registry and HTTP wire with a scripted provider.

use std::{path::PathBuf, sync::Arc, time::Duration};

use axum::{response::IntoResponse, routing::post, Json, Router};
use gourd_work_core::{
    config::ModelConfig,
    llm::ChatMessage,
    react::{ReActAgent, ReActConfig, ReActResult, StopReason},
    session::todo_path,
    tools::ToolRegistry,
};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("gwork-planning-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn config(&self, port: u16) -> ReActConfig {
        let session = self.0.join("session");
        std::fs::create_dir_all(&session).unwrap();
        let id = format!("work-{}", uuid::Uuid::new_v4());
        let mut config = ReActConfig {
            model: ModelConfig {
                model: "deepseek-v4-pro".into(),
                api_url: format!("http://127.0.0.1:{port}"),
                ..Default::default()
            },
            workspace: self.0.clone(),
            root_session_dir: Some(session.clone()),
            session_dir: Some(session),
            session_id: id.clone(),
            root_session_id: id.clone(),
            run_id: id,
            max_turns: 12,
            thinking: Some("max".into()),
            access_mode: "full".into(),
            ..Default::default()
        };
        config.settings.general.auto_rethink = false;
        config
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn run_mock(
    workspace: &Workspace,
    reply: impl Fn(&Value) -> String + Send + Sync + 'static,
    input: &str,
) -> (ReActResult, Vec<Value>, ReActConfig) {
    let (seen, mut requests) = mpsc::unbounded_channel();
    let reply = Arc::new(reply);
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let reply = reply.clone();
            let seen = seen.clone();
            async move {
                let response = reply(&body);
                seen.send(body).unwrap();
                ([("content-type", "text/event-stream")], response).into_response()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = workspace.config(listener.local_addr().unwrap().port());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let agent = ReActAgent::new(Arc::new(ToolRegistry::default_registry()));
    let (frames, _rx) = mpsc::unbounded_channel();
    let result = tokio::time::timeout(
        Duration::from_secs(15),
        agent.run(
            &config,
            vec![ChatMessage::system("Test"), ChatMessage::user(input)],
            frames,
            CancellationToken::new(),
        ),
    )
    .await;
    server.abort();
    let mut captured = Vec::new();
    while let Ok(req) = requests.try_recv() {
        captured.push(req);
    }
    (result.expect("mock run timed out"), captured, config)
}

fn sse(delta: Value, finish: &str) -> String {
    format!(
        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
        json!({"choices": [{"delta": delta}]}),
        json!({"choices": [{"delta": {}, "finish_reason": finish}]})
    )
}

fn tool(id: &str, name: &str, args: Value) -> String {
    sse(
        json!({"reasoning_content": "scripted", "tool_calls": [{
            "index": 0, "id": id, "function": {"name": name, "arguments": args.to_string()}
        }]}),
        "tool_calls",
    )
}

fn messages(req: &Value) -> &[Value] {
    req["messages"].as_array().unwrap()
}

fn result_count(req: &Value) -> usize {
    messages(req).iter().filter(|m| m["role"] == "tool").count()
}

#[tokio::test]
async fn multitask_uses_item_effort_and_leaves_the_parent_on_max() {
    let ws = Workspace::new();
    let (result, requests, _) = run_mock(
        &ws,
        |req| {
            if !messages(req).iter().any(|m| m["content"] == "Parent request") {
                return sse(json!({"content": "Child report"}), "stop");
            }
            match result_count(req) {
                0 => tool("task-first", "task", json!({
                    "agent_name": "explore", "prompt": "Default single", "description": "Lookup"
                })),
                1 => tool("task-group", "multitask", json!({"tasks": [
                    {"index": 0, "agent_name": "explore", "prompt": "Simple item", "description": "Lookup", "effort": "low"},
                    {"index": 1, "agent_name": "explore", "prompt": "Complex item", "description": "Diagnosis", "effort": "high"},
                    {"index": 2, "agent_name": "explore", "prompt": "Hardest item", "description": "Architecture", "effort": "max"}
                ]})),
                _ => sse(json!({"content": "Parent report"}), "stop"),
            }
        },
        "Parent request",
    )
    .await;
    assert_eq!(result.stop_reason, StopReason::Completed);
    assert_eq!(result.final_answer, "Parent report");
    assert_eq!(requests.len(), 7);
    for (prompt, effort, expected_requests) in [
        ("Parent request", "max", 3),
        ("Default single", "low", 1),
        ("Simple item", "low", 1),
        ("Complex item", "high", 1),
        ("Hardest item", "max", 1),
    ] {
        let matching: Vec<_> = requests
            .iter()
            .filter(|req| messages(req).iter().any(|m| m["content"] == prompt))
            .collect();
        assert_eq!(matching.len(), expected_requests, "{prompt}");
        for req in matching {
            assert_eq!(req["reasoning_effort"], effort, "{prompt}");
            assert_eq!(req["thinking"]["type"], "enabled", "{prompt}");
        }
    }
}

#[tokio::test]
async fn missing_checklist_is_nudged_after_work_and_saved_to_the_session() {
    let ws = Workspace::new();
    for i in 0..3 {
        std::fs::write(ws.0.join(format!("note-{i}.txt")), "evidence").unwrap();
    }
    let (result, requests, config) = run_mock(
        &ws,
        |req| match result_count(req) {
            n @ 0..=1 => tool(
                &format!("read-{n}"),
                "read",
                json!({"file_path": format!("note-{n}.txt")}),
            ),
            // A second evidence tool is the complexity signal that makes the
            // first planning nudge due after three work rounds.
            2 => tool("glob-2", "glob", json!({"pattern": "note-*.txt"})),
            3 => tool(
                "persist-todo",
                "todowrite",
                json!({"todos": [{"content": "Check the results", "status": "in_progress"}]}),
            ),
            _ => sse(json!({"content": "Results and next step"}), "stop"),
        },
        "Investigate the records and verify the findings",
    )
    .await;
    assert_eq!(result.stop_reason, StopReason::Completed);
    assert_eq!(requests.len(), 5);
    let count_nudges = |req: &Value| {
        messages(req)
            .iter()
            .filter(|m| {
                m["role"] == "user"
                    && m["content"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("[System Notice: Planning Reminder]"))
            })
            .count()
    };
    assert_eq!(
        requests.iter().map(count_nudges).collect::<Vec<_>>(),
        [0, 0, 0, 1, 1]
    );
    let sent = messages(&requests[3]);
    assert_eq!(sent[sent.len() - 2]["tool_call_id"], "glob-2");
    assert_eq!(sent[sent.len() - 1]["role"], "user");
    let file = todo_path(config.session_dir.as_deref(), &config.workspace);
    assert_eq!(
        std::fs::read_to_string(file).unwrap(),
        "- [/] Check the results\n"
    );
}

/// Contents of every `<root>/<run>/TODO.md` directly under `root` (empty when
/// `root` is absent).
fn lists_under(root: &std::path::Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        if let Ok(body) = std::fs::read_to_string(entry.path().join("TODO.md")) {
            out.push(body);
        }
    }
    out.sort();
    out
}

/// A delegated run's checklist must land **inside the owning session's
/// directory** and be removed when the run ends. Under `<workspace>/.gwork/` an
/// abnormally ended run would leave a directory that nothing ever cleans up.
#[tokio::test]
async fn a_delegated_runs_checklist_lives_in_the_session_and_is_removed_with_the_run() {
    let ws = Workspace::new();
    let session = ws.0.join("session");
    let workspace_scratch = ws.0.join(".gwork").join("subagents");
    let observed: Arc<std::sync::Mutex<Vec<(Vec<String>, Vec<String>)>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = observed.clone();
    // The closure owns copies; the originals are asserted on after the run.
    let child_session = session.clone();
    let child_workspace_scratch = workspace_scratch.clone();
    let (result, requests, _config) = run_mock(
        &ws,
        move |req| {
            if messages(req).iter().any(|m| m["content"] == "Child work") {
                if result_count(req) == 0 {
                    return tool(
                        "child-todo",
                        "todowrite",
                        json!({"todos": [{"content": "Child step", "status": "in_progress"}]}),
                    );
                }
                // Second turn of the delegated run: its checklist is on disk.
                sink.lock().unwrap().push((
                    lists_under(&child_session.join("subagents")),
                    lists_under(&child_workspace_scratch),
                ));
                return sse(json!({"content": "Child report"}), "stop");
            }
            match result_count(req) {
                0 => tool(
                    "task-1",
                    "task",
                    json!({
                        "agent_name": "general",
                        "prompt": "Child work",
                        "description": "Do it"
                    }),
                ),
                _ => sse(json!({"content": "Parent report"}), "stop"),
            }
        },
        "Parent request",
    )
    .await;

    assert_eq!(result.stop_reason, StopReason::Completed);
    assert_eq!(requests.len(), 4, "two parent turns and two child turns");
    let seen = observed.lock().unwrap().clone();
    assert_eq!(
        seen,
        vec![(vec!["- [/] Child step\n".to_string()], Vec::new())],
        "the child's checklist must be inside the session, never under the workspace"
    );
    assert!(
        !session.join("subagents").exists(),
        "the scratch directory is removed with the run"
    );
    assert!(
        !workspace_scratch.exists(),
        "nothing may be left in the workspace"
    );
    assert!(
        !session.join("TODO.md").exists(),
        "a sub-agent must never touch the orchestrator's own checklist"
    );
}
