//! Exercise checklist ownership and suspension persistence through the real HTTP chat routes.

use std::{path::Path, time::Duration};

use axum::{response::IntoResponse, routing::post, Json, Router};
use gourd_work_core::{
    config::{set_harness_base, ModelConfig, Settings},
    session::SessionStore,
};
use serde_json::{json, Value};
use tokio::{net::TcpListener, sync::mpsc, task::JoinHandle};

const SESSION: &str = "work-checklist-lifecycle";
const FIRST_GOAL: &str = "Verify the pause and resume workflow";
const NEW_GOAL: &str = "Gather the separate audit facts and verify the findings";
const CHECKLIST: &str = "- [ ] Verify paused task\n";
const REMINDER: &str = "[System Notice: Planning Reminder]";
const CALIBRATION: &str = "[TODO Resume Calibration]";
const MARKER: &str = "[GWork Internal Todo Reminder State v1]";

fn messages(req: &Value) -> &[Value] {
    req["messages"].as_array().unwrap()
}

fn user_text(req: &Value, predicate: impl Fn(&str) -> bool) -> bool {
    messages(req)
        .iter()
        .any(|row| row["role"] == "user" && row["content"].as_str().is_some_and(&predicate))
}

/// Planning reminders visible in a request. A reminder stays in the history, so
/// the count in a run's LAST request is the history it inherited plus whatever
/// this run added — which is how "at most once per run" is pinned.
fn reminders(req: &Value) -> usize {
    messages(req)
        .iter()
        .filter(|row| {
            row["role"] == "user"
                && row["content"]
                    .as_str()
                    .is_some_and(|s| s.starts_with(REMINDER))
        })
        .count()
}

/// The suspension snapshot is internal bookkeeping: it may sit in the persisted
/// transcript, but it must never reach a provider in any role.
fn leaks_marker(req: &Value) -> bool {
    messages(req)
        .iter()
        .any(|row| row.to_string().contains(MARKER))
}

fn assert_no_marker_leak(reqs: &[Value], label: &str) {
    assert!(
        !reqs.iter().any(leaks_marker),
        "{label}: the resume-state marker reached the provider"
    );
}

fn tool(id: &str, name: &str, args: Value) -> String {
    let delta = json!({"choices": [{"delta": {"tool_calls": [{
        "index": 0, "id": id, "function": {"name": name, "arguments": args.to_string()}
    }]}}]});
    format!(
        "data: {delta}\n\ndata: {{\"choices\":[{{\"delta\":{{}},\"finish_reason\":\"tool_calls\"}}]}}\n\ndata: [DONE]\n\n"
    )
}

fn read_note(n: usize) -> String {
    tool(
        &format!("read-{n}"),
        "read",
        json!({"file_path": format!("note-{n}.txt")}),
    )
}

/// A second evidence tool: the complexity signal that makes the first planning
/// nudge due after three work rounds instead of six.
fn glob_note(n: usize) -> String {
    tool(
        &format!("glob-{n}"),
        "glob",
        json!({"pattern": "note-*.txt"}),
    )
}

fn scripted_reply(req: &Value) -> String {
    let count = messages(req).iter().filter(|m| m["role"] == "tool").count();
    let recap = user_text(req, |s| s.starts_with(CALIBRATION));
    if user_text(req, |s| s == NEW_GOAL) {
        if count < 3 {
            return if count == 2 {
                glob_note(count)
            } else {
                read_note(count)
            };
        }
    } else if !recap {
        match count {
            0 | 1 => return read_note(count),
            2 => {
                return tool(
                    "confirm-a",
                    "ask_user",
                    json!({"questions": [{
                        "header": "Which dataset?", "options": [{"label": "Test records"}]
                    }]}),
                );
            }
            3 => return glob_note(2),
            4 => return tool("good", "todowrite", json!({"todos": CHECKLIST})),
            5 => return tool("prose", "todowrite", json!({"todos": "Just a paragraph"})),
            6 => return tool("no-text", "todowrite", json!({"todos": "- [x]"})),
            7 => return tool("read-list", "todoread", json!({})),
            _ => {}
        }
    }
    "data: {\"choices\":[{\"delta\":{\"content\":\"Review finished.\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n".into()
}

struct Server(JoinHandle<()>);

impl Drop for Server {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Home(std::path::PathBuf);

impl Home {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("gwork-checklist-e2e-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(path.join(".gwork")).unwrap();
        Self(path)
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        set_harness_base(None);
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Kernel {
    origin: String,
    client: reqwest::Client,
    _server: Server,
}

impl Kernel {
    async fn start(workspace: &Path) -> Self {
        let port_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = port_probe.local_addr().unwrap();
        drop(port_probe);
        let workspace = workspace.to_owned();
        let server = Server(tokio::spawn(async move {
            gourd_work_core::server::serve(addr, workspace)
                .await
                .unwrap();
        }));
        let kernel = Self {
            origin: format!("http://{addr}"),
            client: reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(2))
                .build()
                .unwrap(),
            _server: server,
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if kernel
                    .client
                    .get(format!("{}/web/chat/meta", kernel.origin))
                    .send()
                    .await
                    .is_ok()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("kernel did not start");
        kernel
    }

    async fn get(&self, path: &str) -> Value {
        self.client
            .get(format!("{}{path}", self.origin))
            .query(&[("sessionId", SESSION)])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn submit(&self, payload: Value) {
        let result: Value = self
            .client
            .post(format!("{}/web/chat/input", self.origin))
            .json(&payload)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(result["code"], 200, "{result}");
        assert_ne!(result["data"], "busy", "{result}");
    }

    async fn wait_idle(&self) {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let replay = self.get("/web/chat/replay?meta=1").await;
                if replay["data"]["running"] == false {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("chat run did not reach idle");
    }
}

fn drain(rx: &mut mpsc::UnboundedReceiver<Value>) -> Vec<Value> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}

#[tokio::test]
async fn checklist_uses_the_current_goal_and_survives_question_resume_from_disk() {
    let home = Home::new();
    set_harness_base(Some(home.0.clone()));
    let workspace = home.0.join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    for n in 0..3 {
        std::fs::write(workspace.join(format!("note-{n}.txt")), "test evidence").unwrap();
    }

    let (tx, mut rx) = mpsc::unbounded_channel();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let provider = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(req): Json<Value>| {
            let tx = tx.clone();
            async move {
                let response = scripted_reply(&req);
                tx.send(req).unwrap();
                ([("content-type", "text/event-stream")], response).into_response()
            }
        }),
    );
    let _provider = Server(tokio::spawn(async move {
        axum::serve(listener, provider).await.unwrap();
    }));
    let mut settings = Settings::default();
    settings.default_model = "test-model".into();
    settings.general.auto_rethink = false;
    settings.general.memory_enabled = false;
    settings.models.insert(
        "test-model".into(),
        ModelConfig {
            name: "test-model".into(),
            model: "gpt-4o-mini".into(),
            api_url: format!("http://{addr}"),
            ..Default::default()
        },
    );
    std::fs::create_dir_all(Settings::sessions_dir()).unwrap();
    std::fs::write(
        home.0.join(".gwork/settings.json"),
        serde_json::to_vec(&settings).unwrap(),
    )
    .unwrap();
    let store = SessionStore::new();
    let todo_file = store.session_dir_pub(SESSION).join("TODO.md");

    let kernel = Kernel::start(&workspace).await;
    kernel
        .submit(json!({"sessionId": SESSION, "input": FIRST_GOAL}))
        .await;
    kernel.wait_idle().await;
    let pending = kernel.get("/web/chat/pendingQuestion").await;
    assert_eq!(pending["data"]["actionId"], "confirm-a", "{pending}");
    let before = drain(&mut rx);
    assert_eq!(before.len(), 3);
    assert!(!before
        .iter()
        .any(|req| user_text(req, |s| s.starts_with(REMINDER))));
    assert_no_marker_leak(&before, "first run");
    assert!(store
        .session_dir_pub(SESSION)
        .join("suspension.json")
        .is_file());
    drop(kernel);

    // New server has no in-memory suspension. The first work batch after the
    // answer must count together with the two successful batches before it.
    let kernel = Kernel::start(&workspace).await;
    let answer = json!({"answers": [{"text": "Test records"}]}).to_string();
    kernel
        .submit(json!({"sessionId": SESSION, "actionId": "confirm-a", "questionAnswer": answer}))
        .await;
    kernel.wait_idle().await;
    let resumed = drain(&mut rx);
    assert!(resumed.len() >= 6, "{resumed:?}");
    assert!(messages(&resumed[0])
        .iter()
        .any(|m| { m["tool_call_id"] == "confirm-a" && m["content"] == "Q1: Test records" }));
    assert!(!user_text(&resumed[0], |s| s.starts_with(REMINDER)));
    assert!(user_text(&resumed[1], |s| s.starts_with(REMINDER)));
    assert_no_marker_leak(&resumed, "resumed run");
    assert_eq!(
        reminders(resumed.last().unwrap()),
        reminders(&resumed[0]) + 1,
        "the resumed run must add exactly one planning reminder"
    );
    let last = messages(resumed.last().unwrap());
    for id in ["prose", "no-text"] {
        assert!(
            last.iter().any(|m| {
                m["tool_call_id"] == id
                    && m["content"]
                        .as_str()
                        .is_some_and(|s| s.contains("TODO not saved"))
            }),
            "invalid write was not rejected: {id}; last request: {last:?}"
        );
    }
    assert_eq!(std::fs::read_to_string(&todo_file).unwrap(), CHECKLIST);

    // Explicit continuation can use the interrupted plan; an unrelated goal
    // in the same session must neither inherit the calibration nor lose its nudge.
    store.update_context(SESSION, |ctx| ctx.interrupted = Some(true));
    kernel
        .submit(json!({"sessionId": SESSION, "input": "/continue"}))
        .await;
    kernel.wait_idle().await;
    let continued = drain(&mut rx);
    assert!(user_text(&continued[0], |s| s.starts_with(CALIBRATION)
        && s.contains("Verify paused task")));
    assert_no_marker_leak(&continued, "continued run");
    assert_eq!(
        reminders(continued.last().unwrap()),
        reminders(&continued[0]),
        "an explicit continuation already has its plan: it must not be nudged again"
    );
    store.update_context(SESSION, |ctx| ctx.interrupted = Some(true));
    kernel
        .submit(json!({"sessionId": SESSION, "input": NEW_GOAL}))
        .await;
    kernel.wait_idle().await;
    let fresh = drain(&mut rx);
    assert!(fresh.len() >= 4, "{fresh:?}");
    assert!(!fresh
        .iter()
        .any(|req| user_text(req, |s| s.starts_with(CALIBRATION))));
    assert!(!fresh[..3]
        .iter()
        .any(|req| user_text(req, |s| s.starts_with(REMINDER))));
    assert!(user_text(&fresh[3], |s| s.starts_with(REMINDER)));
    assert_no_marker_leak(&fresh, "new goal");
    assert_eq!(
        reminders(fresh.last().unwrap()),
        reminders(&fresh[0]) + 1,
        "a new goal must add exactly one planning reminder"
    );
    assert_eq!(std::fs::read_to_string(&todo_file).unwrap(), CHECKLIST);
}
