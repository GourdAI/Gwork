//! 端到端：定时任务**保存**（`/web/chat/scheduled/add` + `/web/chat/scheduled/update`）。
//!
//! 【2026-12-17 用户报障「定时任务都保存不了啊」· P0】
//!
//! 桌面端表单**一律**用 `FormData`（multipart/form-data）提交 —— 带附件时文件字节进不了
//! 普通表单编码，所以 `apiPostForm` 有 FormData 就统一走它。而 add / update 此前用 axum 的
//! `Form<T>`，它只认 `application/x-www-form-urlencoded`：axum-0.7.9/src/extract/raw_form.rs:49
//! 一旦 Content-Type 不是 urlencoded 就 `InvalidFormContentType`，而该拒绝的 HTTP 状态是
//! **415 Unsupported Media Type**（axum-0.7.9/src/extract/rejection.rs:60）。
//! 也就是说：**每一次**保存请求都在内核解析 body 之前就被拒了，与用户填了什么字段无关 ——
//! 这正是「都是本地的，凭什么会失败」的答案。
//!
//! 本测试真起内核、走真路由、发**真 multipart 报文**，锁死：
//!   1. 不带附件的最小表单能建出任务（最常见的一档）；
//!   2. `contextLength` 空串（= 未设置，最常见的默认态）不得让保存失败；
//!   3. 带附件：字节真的落进 `.gwork/scheduled/<taskId>/uploads/`，清单与磁盘一致；
//!   4. **3MB 附件**（超 axum 默认 2MB body 上限）能存上 —— 路由必须放开 DefaultBodyLimit；
//!   5. 报文截断（客户端传一半就断）必须回 4xx 而不是「静默建出一个少一半附件的任务」；
//!   6. update 的连接器选集 / 电脑控制 / 上下文长度真的落盘；
//!   7. 非法 `mcpServers` 回 400 而不是把「任务不存在」报给用户。

use std::net::SocketAddr;
use std::path::PathBuf;

use gourd_work_core::scheduled_task::ScheduledScheduler;

fn scratch_home(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("gwork-e2e-{}-{}", tag, uuid::Uuid::new_v4()));
    std::fs::create_dir_all(dir.join(".gwork")).unwrap();
    dir
}

async fn spawn_kernel(home: &PathBuf) -> (String, PathBuf) {
    gourd_work_core::config::set_harness_base(Some(home.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    drop(listener);

    let workspace = home.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let ws = workspace.clone();
    tokio::spawn(async move {
        let _ = gourd_work_core::server::serve(addr, ws).await;
    });

    let base = format!("http://{}", addr);
    for _ in 0..100 {
        if reqwest::get(format!("{}/web/chat/meta", base))
            .await
            .is_ok()
        {
            return (base, workspace);
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("kernel did not come up on {}", base);
}

/// 手工拼 multipart 报文（不依赖 reqwest 的 multipart feature，本仓库也没开）。
///
/// 刻意手拼而不是用库：这样测试里的**字节**与浏览器 `FormData` 产出的完全同构
/// （同样的 boundary / Content-Disposition 形态），库版本升级也不会悄悄换一套编码。
fn multipart(
    boundary: &str,
    fields: &[(&str, &str)],
    files: &[(&str, &str, &[u8])],
) -> (String, Vec<u8>) {
    let mut body: Vec<u8> = Vec::new();
    for (name, value) in fields {
        body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{}\"\r\n\r\n", name).as_bytes(),
        );
        body.extend_from_slice(value.as_bytes());
        body.extend_from_slice(b"\r\n");
    }
    for (name, file_name, bytes) in files {
        body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
        body.extend_from_slice(
            format!(
                "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\n",
                name, file_name
            )
            .as_bytes(),
        );
        body.extend_from_slice(b"Content-Type: application/octet-stream\r\n\r\n");
        body.extend_from_slice(bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{}--\r\n", boundary).as_bytes());
    (format!("multipart/form-data; boundary={}", boundary), body)
}

/// 前端 `apiPostForm` 的最小等价物：字段按前端口径发（空串照发、null 不发）。
async fn post_form(
    base: &str,
    action: &str,
    fields: &[(&str, &str)],
    files: &[(&str, &str, &[u8])],
) -> (reqwest::StatusCode, serde_json::Value) {
    let boundary = "----GWorkFormBoundary7MA4YWxkTrZu0gW";
    let (ct, body) = multipart(boundary, fields, files);
    let resp = reqwest::Client::new()
        .post(format!("{}/web/chat/scheduled/{}", base, action))
        .header("Content-Type", ct)
        .body(body)
        .send()
        .await
        .expect("request must reach the kernel");
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let json = serde_json::from_str(&text).unwrap_or_else(
        |_| serde_json::json!({"code": 0, "description": format!("non-JSON body: {}", text)}),
    );
    (status, json)
}

async fn get_task(base: &str, task_id: &str) -> serde_json::Value {
    reqwest::get(format!(
        "{}/web/chat/scheduled/get?sessionId=sess-save&taskId={}",
        base, task_id
    ))
    .await
    .unwrap()
    .json()
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn scheduled_add_and_update_over_real_multipart() {
    let home = scratch_home("scheduled-save");
    let (base, workspace) = spawn_kernel(&home).await;

    // ── 1) 最小表单（无附件）：必须建得出来 ───────────────────────────────
    let (status, v) = post_form(
        &base,
        "add",
        &[
            ("sessionId", "sess-save"),
            ("name", "每日代码评审"),
            ("prompt", "评审当日提交"),
            ("cron", "0 0 9 * * ?"),
            // 前端在「未设置」时发空串 —— 这一档必须能存，且存成「未设置」
            ("contextLength", ""),
            ("accessMode", ""),
            ("modelName", ""),
            ("thinkingDepth", "auto"),
            ("taskWorkspace", ""),
            ("computerUse", "false"),
        ],
        &[],
    )
    .await;
    assert_eq!(
        status.as_u16(),
        200,
        "multipart 保存不得被内核以 415 拒绝: {}",
        v
    );
    assert_eq!(v["code"], 200, "最小表单必须建出任务: {}", v);
    let task_id = v["data"].as_str().expect("add 必须回任务 id").to_string();

    let got = get_task(&base, &task_id).await;
    assert_eq!(got["code"], 200, "{}", got);
    assert_eq!(got["data"]["name"], "每日代码评审");
    assert_eq!(got["data"]["prompt"], "评审当日提交");
    assert!(
        got["data"]["contextLength"].is_null(),
        "空串必须存成「未设置」，不得让保存失败: {}",
        got["data"]
    );
    assert_eq!(got["data"]["computerUse"], false, "默认不得交出键鼠");

    // ── 2) 3MB 附件（超 axum 默认 2MB body 上限）：必须存得上 ───────────────
    let big = vec![b'x'; 3 * 1024 * 1024];
    let (status, v) = post_form(
        &base,
        "update",
        &[
            ("sessionId", "sess-save"),
            ("taskId", &task_id),
            // 连接器选集 / 上下文长度 / 电脑控制：编辑态必须真的落盘
            ("mcpServers", "[\"memory\",\"deepwiki\"]"),
            ("contextLength", "200000"),
            ("computerUse", "true"),
        ],
        &[("attachments", "big.bin", &big)],
    )
    .await;
    assert_eq!(
        status.as_u16(),
        200,
        "3MB 附件不得被 2MB 默认 body 上限拒掉: {}",
        v
    );
    assert_eq!(v["code"], 200, "带附件的编辑必须成功: {}", v);

    let got = get_task(&base, &task_id).await;
    let paths = got["data"]["attachmentPaths"]
        .as_array()
        .expect("附件清单必须存在");
    assert_eq!(paths.len(), 1, "传 1 个附件就必须落 1 个: {}", got["data"]);
    let rel = paths[0].as_str().unwrap();
    assert_eq!(rel, "uploads/big.bin");
    let abs = workspace
        .join(".gwork")
        .join("scheduled")
        .join(&task_id)
        .join(rel);
    let on_disk =
        std::fs::read(&abs).unwrap_or_else(|e| panic!("附件字节必须真的落盘 {:?}: {}", abs, e));
    assert_eq!(
        on_disk.len(),
        big.len(),
        "落盘字节数必须与上传一致（不得被截断）"
    );
    assert_eq!(got["data"]["attachmentTypes"][0], "file");
    assert_eq!(
        got["data"]["mcpServers"],
        serde_json::json!(["memory", "deepwiki"]),
        "编辑态改连接器必须真的落盘: {}",
        got["data"]
    );
    assert_eq!(
        got["data"]["contextLength"], 200_000,
        "编辑态改上下文长度必须落盘"
    );
    assert_eq!(got["data"]["computerUse"], true);

    // ── 3) 保留清单：编辑时不传附件不得把旧附件清掉 ─────────────────────────
    let (_, v) = post_form(
        &base,
        "update",
        &[
            ("sessionId", "sess-save"),
            ("taskId", &task_id),
            ("prompt", "只改指令"),
        ],
        &[],
    )
    .await;
    assert_eq!(v["code"], 200, "{}", v);
    let got = get_task(&base, &task_id).await;
    assert_eq!(
        got["data"]["attachmentPaths"].as_array().map(|a| a.len()),
        Some(1),
        "不带附件的编辑不得清掉旧附件: {}",
        got["data"]
    );
    assert_eq!(got["data"]["prompt"], "只改指令");

    // ── 4) 显式清空旧附件（前端发哨兵 '.'）→ 空清单 ─────────────────────────
    let (_, v) = post_form(
        &base,
        "update",
        &[
            ("sessionId", "sess-save"),
            ("taskId", &task_id),
            ("attachmentKeepPaths", "."),
        ],
        &[],
    )
    .await;
    assert_eq!(v["code"], 200, "{}", v);
    let got = get_task(&base, &task_id).await;
    assert!(
        got["data"]["attachmentPaths"].is_null(),
        "哨兵必须清空旧附件: {}",
        got["data"]
    );
    assert!(
        !abs.exists(),
        "被移除的旧附件必须连字节一起删，否则越堆越多"
    );

    // ── 5) 非法 mcpServers：必须 400，不得报成「任务不存在」 ─────────────────
    let (status, v) = post_form(
        &base,
        "update",
        &[
            ("sessionId", "sess-save"),
            ("taskId", &task_id),
            ("mcpServers", "not-json"),
        ],
        &[],
    )
    .await;
    assert_eq!(
        status.as_u16(),
        200,
        "业务拒绝走 JSON code，不是 HTTP 400: {}",
        v
    );
    assert_eq!(v["code"], 400, "非法选集必须 400: {}", v);
    assert_ne!(
        v["description"], "Task not found",
        "不得把字段错误报成任务不存在: {}",
        v
    );
    let got = get_task(&base, &task_id).await;
    assert_eq!(got["code"], 200, "任务必须还在: {}", got);

    // ── 6) 未知任务：真的 404 ────────────────────────────────────────────
    let (_, v) = post_form(
        &base,
        "update",
        &[
            ("sessionId", "sess-save"),
            ("taskId", "nope"),
            ("prompt", "x"),
        ],
        &[],
    )
    .await;
    assert_eq!(v["code"], 404, "未知任务应 404: {}", v);

    let _ = std::fs::remove_dir_all(&home);
}

/// 报文截断（客户端传一半就断）必须被**拒绝**，绝不能「静默建出一个少一半附件的任务」。
#[tokio::test(flavor = "multi_thread")]
async fn truncated_multipart_is_rejected_not_silently_accepted() {
    let home = scratch_home("scheduled-trunc");
    let (base, workspace) = spawn_kernel(&home).await;

    let boundary = "----GWorkFormBoundary7MA4YWxkTrZu0gW";
    let (_, full) = multipart(
        boundary,
        &[
            ("sessionId", "sess-save"),
            ("name", "截断测试"),
            ("prompt", "p"),
        ],
        &[("attachments", "half.bin", &[b'y'; 64 * 1024])],
    );
    // 砍掉尾部：既没有结束 boundary，附件字节也不完整 —— 旧实现会把它当成
    // 「报文读完了」，于是任务照建、附件是半截甚至空的，而接口回 200。
    let cut = &full[..full.len() * 2 / 3];

    let resp = reqwest::Client::new()
        .post(format!("{}/web/chat/scheduled/add", base))
        .header(
            "Content-Type",
            format!("multipart/form-data; boundary={}", boundary),
        )
        .body(cut.to_vec())
        .send()
        .await
        .expect("request must reach the kernel");
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let v: serde_json::Value =
        serde_json::from_str(&text).unwrap_or_else(|_| serde_json::json!({"code": 0, "raw": text}));

    assert!(
        status.as_u16() >= 400 || v["code"] == 400,
        "截断报文必须被拒绝（HTTP {} / {}）—— 静默接受会建出半截附件的任务",
        status.as_u16(),
        v
    );

    // 内核里不得留下这个任务。
    // ⚠ 必须走**真 HTTP** 查，不能 `ScheduledScheduler::new(ws)` 新造一个实例：新建的实例
    // 内存 tasks 是空的（磁盘上的任务要 restore() 才加载），那样断言恒成立、测试形同虚设。
    let list: serde_json::Value =
        reqwest::get(format!("{}/web/chat/scheduled/list?sessionId=sess-save", base))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
    let tasks = list["data"].as_array().cloned().unwrap_or_default();
    assert!(
        tasks.is_empty(),
        "被拒绝的请求不得建出任务，实际留下 {} 个: {}",
        tasks.len(),
        list
    );

    let _ = std::fs::remove_dir_all(&home);
}

/// 【2026-12-23 · fail-closed】非法 cron 表达式必须被**拒绝**，绝不静默退化成间隔模式。
///
/// 旧内核在调度时才解析 cron：解析失败就落进 `next_delay` 的间隔分支，于是写错一个字段
/// （例如 5 段的 Linux cron）的任务照样建得出来，然后每 5 分钟乱跑一次，而界面上还显示着
/// 那条根本没生效的表达式。现在保存路径就挡住（add / update 都回 400，且任务不变）。
#[tokio::test(flavor = "multi_thread")]
async fn invalid_cron_is_rejected_and_valid_cron_is_kept() {
    let home = scratch_home("scheduled-cron");
    let (base, _workspace) = spawn_kernel(&home).await;

    // ── 1) 5 段 cron（内核要 6/7 段）：必须 400，且不得建出任务 ──────────────
    let (status, v) = post_form(
        &base,
        "add",
        &[
            ("sessionId", "sess-cron"),
            ("name", "坏表达式"),
            ("prompt", "p"),
            ("cron", "0 9 * * *"),
        ],
        &[],
    )
    .await;
    assert_eq!(status.as_u16(), 200, "业务拒绝走 JSON code: {}", v);
    assert_eq!(v["code"], 400, "非法 cron 必须 400: {}", v);
    assert_ne!(
        v["description"], "Task not found",
        "不得把字段错误报成任务不存在: {}",
        v
    );

    let list: serde_json::Value =
        reqwest::get(format!("{}/web/chat/scheduled/list?sessionId=sess-cron", base))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
    assert!(
        list["data"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(false),
        "被拒绝的请求不得建出任务: {}",
        list
    );

    // ── 2) 合法表达式照常保存 ────────────────────────────────────────────
    let (_, v) = post_form(
        &base,
        "add",
        &[
            ("sessionId", "sess-cron"),
            ("name", "每天九点"),
            ("prompt", "p"),
            ("cron", "  0 0 9 ? * *  "),
        ],
        &[],
    )
    .await;
    assert_eq!(v["code"], 200, "合法 cron 必须能存: {}", v);
    let task_id = v["data"].as_str().expect("add 必须回任务 id").to_string();
    let got = get_task(&base, &task_id).await;
    assert_eq!(
        got["data"]["cron"], "0 0 9 ? * *",
        "合法值必须去空白后落盘: {}",
        got
    );

    // ── 3) 编辑成非法表达式：400，且任务一个字节都不变 ─────────────────────
    let (_, v) = post_form(
        &base,
        "update",
        &[
            ("sessionId", "sess-cron"),
            ("taskId", &task_id),
            ("cron", "0 9 * * *"),
            ("prompt", "改指令"),
        ],
        &[],
    )
    .await;
    assert_eq!(v["code"], 400, "非法 cron 编辑必须 400: {}", v);
    assert_ne!(
        v["description"], "Task not found",
        "不得把字段错误报成任务不存在: {}",
        v
    );
    let got = get_task(&base, &task_id).await;
    assert_eq!(
        got["data"]["cron"], "0 0 9 ? * *",
        "被拒的编辑不得改坏原表达式: {}",
        got
    );
    assert_eq!(
        got["data"]["prompt"], "p",
        "被拒的编辑不得半途生效: {}",
        got
    );

    // ── 4) 空串 = 清除 cron（回到纯间隔），不得原样落盘成 "" ────────────────
    let (_, v) = post_form(
        &base,
        "update",
        &[
            ("sessionId", "sess-cron"),
            ("taskId", &task_id),
            ("cron", ""),
        ],
        &[],
    )
    .await;
    assert_eq!(v["code"], 200, "空串必须能清除 cron: {}", v);
    let got = get_task(&base, &task_id).await;
    assert!(
        got["data"]["cron"].is_null(),
        "空串必须归一成「无 cron」（否则调度器既不认表达式、也不认间隔，任务永远不跑）: {}",
        got
    );

    let _ = std::fs::remove_dir_all(&home);
}
