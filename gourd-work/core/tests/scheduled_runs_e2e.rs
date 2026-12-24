//! 端到端：定时任务「运行记录」HTTP 读路径（`/web/chat/scheduled/history` + `/web/chat/scheduled/run`）。
//!
//! 2026-12-16 用户报障：「定时任务右侧栏展示的还是任务对话那种，要改成 WorkBuddy 这种
//! 右侧展示执行记录，点开看对应的执行记录内容，且每次执行能携带上次执行的结果」。
//!
//! 本测试真起一个内核 HTTP 服务（隔离 GWORK_HOME，绝不碰开发者真实 ~/.gwork），
//! 用真实的 `ScheduledScheduler::record_run` 落两次执行记录，再走真路由验证：
//!   1. `/scheduled/history` 返回**轻量索引**（新的在前、不含答复全文、但有摘要/步骤数）；
//!   2. `/scheduled/run` 返回那一次的**完整产物**（生效指令 / 答复全文 / 工具步骤）；
//!   3. 退化路径：老记录（无 `runs/<runId>.json`）点开不该 404 / 空白；
//!   4. 入参护栏：缺 taskId → 400，未知 runId → 404，非法 sessionId → 400。

use std::net::SocketAddr;
use std::path::PathBuf;

use gourd_work_core::scheduled_task::{ScheduledRunOutcome, ScheduledScheduler, ScheduledTask};

fn scratch_home(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("gwork-e2e-{}-{}", tag, uuid::Uuid::new_v4()));
    std::fs::create_dir_all(dir.join(".gwork")).unwrap();
    dir
}

/// 真起一个内核服务，返回 `http://127.0.0.1:PORT`。
async fn spawn_kernel(home: &PathBuf) -> String {
    gourd_work_core::config::set_harness_base(Some(home.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    drop(listener);

    let workspace = home.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    tokio::spawn(async move {
        let _ = gourd_work_core::server::serve(addr, workspace).await;
    });

    let base = format!("http://{}", addr);
    for _ in 0..100 {
        if reqwest::get(format!("{}/web/chat/meta", base))
            .await
            .is_ok()
        {
            return base;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("kernel did not come up on {}", base);
}

fn outcome(run_id: &str, status: &str, answer: &str, duration_ms: i64) -> ScheduledRunOutcome {
    ScheduledRunOutcome {
        run_id: run_id.to_string(),
        status: status.to_string(),
        stop_reason: "NONE".to_string(),
        prompt: format!("【{}】生效指令（含 goal 包装）", run_id),
        answer: answer.to_string(),
        summary: String::new(), // 留空 → 由答复首行派生
        goal_achieved: false,   // true 会触发 record_run 自动删任务，这里刻意保持任务存活
        started_at: "2026-12-16T10:00:00+00:00".to_string(),
        duration_ms,
        session_id: "chat-sess-e2e".to_string(),
        model_name: Some("test-model".to_string()),
        error: if status == "error" {
            Some("模型调用失败".to_string())
        } else {
            None
        },
        steps: vec![
            serde_json::json!({"tool": "read", "ok": true, "summary": "读 a.rs"}),
            serde_json::json!({"tool": "grep", "ok": false, "summary": "grep 超时"}),
        ],
    }
}

#[tokio::test]
async fn scheduled_runs_history_and_detail_over_http() {
    let home = scratch_home("scheduled-runs");
    let workspace = home.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    // 1) 造任务 + 两次执行记录（走真实 store API，全部落盘）
    let sched = ScheduledScheduler::new(workspace.clone());
    let mut task = ScheduledTask::default();
    task.id = "scheduled-e2e".to_string();
    task.name = Some("每日代码评审".to_string());
    task.prompt = "评审当日提交".to_string();
    task.runtime_session_id = Some("sess-e2e".to_string());
    sched.add(task).await.expect("add task");

    sched
        .record_run(
            "scheduled-e2e",
            outcome(
                "run-a",
                "completed",
                "第一次执行的完整答复：发现 3 个高危问题",
                1500,
            ),
        )
        .await;
    sched
        .record_run("scheduled-e2e", outcome("run-b", "error", "", 700))
        .await;

    // 老格式记录（只有 history.json 条目、没有 runs/<runId>.json 详情）——退化路径
    let hist_path = workspace
        .join(".gwork")
        .join("scheduled")
        .join("scheduled-e2e")
        .join("history.json");
    let mut hist: Vec<serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(&hist_path).unwrap()).unwrap();
    hist.push(serde_json::json!({
        "runId": "run-legacy", "iteration": 9, "time": "2026-12-01T09:00:00+00:00",
        "startedAt": "2026-12-01T08:59:00+00:00", "durationMs": 1000, "status": "completed",
        "stopReason": "NONE", "goalAchieved": false, "completed": true,
        "sessionId": "chat-sess-legacy", "summary": "老记录的摘要", "result": "老记录塞在索引里的答复全文",
        "stepCount": 1
    }));
    std::fs::write(&hist_path, serde_json::to_string_pretty(&hist).unwrap()).unwrap();

    // 2) 真起内核（restore() 从同一 workspace 加载任务），走真路由
    let base = spawn_kernel(&home).await;

    let v: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/history?sessionId=sess-e2e&taskId=scheduled-e2e",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(v["code"], 200, "history 应返回 200: {}", v);
    assert_eq!(v["data"]["taskId"], "scheduled-e2e");
    assert_eq!(v["data"]["running"], false, "没在跑时 running 应为 false");
    assert_eq!(
        v["data"]["sessionId"], "sess-e2e",
        "应回传任务的运行时会话 id（前端「打开会话」用）"
    );
    let runs = v["data"]["runs"].as_array().expect("runs 必须是数组");
    assert_eq!(runs.len(), 3, "三次记录都应出现在列表里");
    assert_eq!(runs[0]["runId"], "run-legacy", "列表必须最新的在最上面");
    assert_eq!(runs[1]["runId"], "run-b");
    assert_eq!(runs[2]["runId"], "run-a");

    // 轻量索引：不得把答复全文塞进列表响应
    assert_eq!(
        runs[2]["result"], "",
        "新记录的索引条目 result 必须为空（正文在详情文件里）"
    );
    assert_eq!(runs[2]["status"], "completed");
    assert_eq!(runs[2]["durationMs"], 1500);
    assert_eq!(runs[2]["stepCount"], 2);
    assert!(
        runs[2]["summary"]
            .as_str()
            .unwrap()
            .contains("第一次执行的完整答复"),
        "摘要应由答复首行派生: {}",
        runs[2]["summary"]
    );
    assert_eq!(runs[1]["status"], "error", "错误态要能被界面识别");
    assert_eq!(runs[1]["error"], "模型调用失败");
    assert_eq!(
        runs[1]["stepCount"], 2,
        "错误那次也应记录已发生的工具步骤数"
    );

    // 3) 点开其中一次 → 完整产物
    let d: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/run?sessionId=sess-e2e&taskId=scheduled-e2e&runId=run-a",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(d["code"], 200, "run 详情应返回 200: {}", d);
    assert_eq!(d["data"]["runId"], "run-a");
    assert!(
        d["data"]["answer"]
            .as_str()
            .unwrap()
            .contains("发现 3 个高危问题"),
        "详情必须带答复全文: {}",
        d["data"]["answer"]
    );
    assert!(
        d["data"]["prompt"].as_str().unwrap().contains("run-a"),
        "详情必须带生效指令: {}",
        d["data"]["prompt"]
    );
    let steps = d["data"]["steps"].as_array().expect("steps 必须是数组");
    assert_eq!(steps.len(), 2);
    assert_eq!(steps[0]["tool"], "read");
    assert_eq!(steps[1]["ok"], false, "失败的工具步骤也要原样保留");

    // 4) 老记录退化路径：没有 runs/<runId>.json 也要给出可用详情，而不是 404/空白
    let legacy: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/run?sessionId=sess-e2e&taskId=scheduled-e2e&runId=run-legacy",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(legacy["code"], 200, "老记录不得 404: {}", legacy);
    assert_eq!(
        legacy["data"]["answer"], "老记录塞在索引里的答复全文",
        "老格式要从 result 回填 answer"
    );
    assert!(
        legacy["data"]["steps"].as_array().is_some(),
        "steps 至少要是空数组，前端才不会崩"
    );

    // 5) 入参护栏
    let no_task: serde_json::Value =
        reqwest::get(format!("{}/web/chat/scheduled/history?sessionId=sess-e2e", base))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
    assert_eq!(no_task["code"], 400, "缺 taskId 应 400");

    let bad_session: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/history?sessionId=../evil&taskId=scheduled-e2e",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(bad_session["code"], 400, "路径穿越风格 sessionId 应 400");

    let unknown_task: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/history?sessionId=sess-e2e&taskId=nope",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(unknown_task["code"], 404, "未知任务应 404");

    let unknown_run: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/run?sessionId=sess-e2e&taskId=scheduled-e2e&runId=nope",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(unknown_run["code"], 404, "未知 runId 应 404");

    // `/run` 与 `/history` 同口径：任务不存在直接 404 —— 这道闸同时挡住路径穿越。
    // taskId 会被拼成 `.gwork/scheduled/<taskId>/` 当目录名；不校验存在性的话
    // `taskId=..` 能让 run_detail 按 `runs/<runId>.json` 读到 scheduled 目录之外（runId
    // 已净化成只含 [A-Za-z0-9-_]，故只能命中 *.json）。
    let unknown_task_run: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/run?sessionId=sess-e2e&taskId=nope&runId=run-a",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(
        unknown_task_run["code"], 404,
        "未知任务查详情应 404（不得落到磁盘读）"
    );

    // 真的造一个「只有穿越才读得到」的文件：taskId=".." 时 scheduled_dir 落在
    // `<ws>/.gwork`，run_detail 拼出的路径正是 `<ws>/.gwork/runs/leak.json`。
    // 加了存在性闸门之后这次请求必须 404；没有这道闸就会把 marker 原样回出来。
    let leak_dir = workspace.join(".gwork").join("runs");
    std::fs::create_dir_all(&leak_dir).unwrap();
    std::fs::write(leak_dir.join("leak.json"), r#"{"marker":"穿越读到的文件"}"#).unwrap();
    let traversal: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/run?sessionId=sess-e2e&taskId=..&runId=leak",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(
        traversal["code"], 404,
        "路径穿越风格 taskId 必须被挡在 404，不得回出 scheduled 目录之外的文件: {}",
        traversal
    );
    assert!(
        !serde_json::to_string(&traversal)
            .unwrap()
            .contains("穿越读到的文件"),
        "响应体里不得出现穿越读到的内容: {}",
        traversal
    );
    // 证明上面那道闸不是摆设：store 层按这条穿越路径**确实**读得到那个文件 ——
    // 挡住它的只有 `/run` 里的存在性校验（删掉校验，上面两条断言立刻转红）。
    let store_probe = ScheduledScheduler::new(workspace.clone());
    assert!(
        store_probe.run_detail("..", "leak").await.is_some(),
        "store 层按 taskId=.. 会读到 scheduled 目录之外的文件，HTTP 层必须自己挡"
    );

    // 6) 跨轮携带的数据源：上一次执行的最终答复必须能拿到（本次执行后它就是 run-b，
    //    但 run-b 是错误态没有答复 → 应回溯到 run-legacy 的老记录答复）
    let carried = sched.last_run_answer("scheduled-e2e").await;
    assert!(
        carried.is_some(),
        "上次执行的答复必须可读，否则下一轮无法携带上次结果"
    );
    let (rid, answer) = carried.unwrap();
    assert_eq!(
        rid, "run-legacy",
        "应跳过没有答复的错误轮，回溯到上一条有正文的记录"
    );
    assert!(answer.contains("老记录塞在索引里的答复全文"));

    // 7) 手动触发：200 返回那一刻 running 必须已经为 true。
    //
    // 【codereview 2026-12-17】旧实现把 try_start 放在 spawn 出去的执行体里，而 HTTP
    // 处理器立刻就回 200 —— 界面收到 200 会马上拉一次 /scheduled/history，若那次 running 还是
    // false，右栏既不出现「运行中」占位卡、又会因为 running=false 停掉轮询，用户点了
    // 「手动触发」右栏一动不动。现在处理器先 try_start 再 spawn。
    //
    // 断言用「是运行中，或者已经落了这次记录」这个析取：两个条件都不成立才是 bug
    // （record_run 也是**先落盘、后清 running**，所以 running=false 必然已经读得到记录）。
    let trig: serde_json::Value = reqwest::Client::new()
        .post(format!("{}/web/chat/scheduled/trigger", base))
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body("sessionId=sess-e2e&taskId=scheduled-e2e")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(trig["code"], 200, "trigger 应返回 200: {}", trig);

    let after: serde_json::Value = reqwest::get(format!(
        "{}/web/chat/scheduled/history?sessionId=sess-e2e&taskId=scheduled-e2e",
        base
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    let after_runs = after["data"]["runs"].as_array().expect("runs 必须是数组");
    assert!(
        after["data"]["running"] == true || after_runs.len() > 3,
        "手动触发后立刻查 history：要么 running=true（还在跑），要么已经落了这次记录，\
         两者都不成立说明「200 → 立刻刷新右栏」这条链路是断的: {}",
        after
    );

    // 这次触发必须真的跑到收尾：running 回到 false 且落下第 4 条记录
    // （这个隔离 home 里没有任何模型，执行体走 No model configured 的错误出口）。
    // 同时验证不变式：running=false 时那次记录一定已经在索引里（先落盘、后清标记）。
    let mut final_state = after;
    for _ in 0..100 {
        if final_state["data"]["running"] == false
            && final_state["data"]["runs"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0)
                > 3
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        final_state = reqwest::get(format!(
            "{}/web/chat/scheduled/history?sessionId=sess-e2e&taskId=scheduled-e2e",
            base
        ))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    }
    assert_eq!(
        final_state["data"]["running"], false,
        "触发的执行必须收尾并复位 running: {}",
        final_state
    );
    let final_runs = final_state["data"]["runs"]
        .as_array()
        .expect("runs 必须是数组");
    assert_eq!(
        final_runs.len(),
        4,
        "触发的那一次必须落成一条新记录: {}",
        final_state
    );
    assert_eq!(
        final_runs[0]["status"], "error",
        "无模型时这次执行必须是 error 态（不是静默跳过）: {}",
        final_runs[0]
    );
}
