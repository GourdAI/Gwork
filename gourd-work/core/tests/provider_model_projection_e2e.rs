//! 端到端：供应商清单 → 运行时模型表（真实 HTTP 路由 + 真实 settings.json）。
//!
//! 2026-12 用户报障：「重装后第三方模型能拉下来，但没有『已同步』标签，消息框里
//! 选不到模型」。磁盘形态是 `providers` 有清单、`models` 表被清空。
//!
//! 本测试在**隔离的全局区**（`GWORK_HOME` 指向临时目录）里真起一个内核 HTTP 服务，
//! 走真实路由验证三件事：
//!   1. `providers/add` 之后聊天下拉（`/web/chat/models`）与模型管理页
//!      （`/web/settings/llm/models`）**立刻**能看到模型 —— 不需要前端再补发
//!      一次 `sync-models`，那次请求过去一旦失败就被静默吞掉；
//!   2. 只写清单、不调 `sync-models`（模拟前端那次补偿请求丢失）也不会退化成
//!      「配了模型却选不到」；
//!   3. 启动自愈：`models` 表被清空后重启内核，模型必须按 `providers` 补回来。
//!
//! 绝不碰开发者真实的 `~/.gwork`：`GWORK_HOME` 只对本测试进程生效。

use std::net::SocketAddr;
use std::path::PathBuf;

fn scratch_home(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("gwork-e2e-{}-{}", tag, uuid::Uuid::new_v4()));
    std::fs::create_dir_all(dir.join(".gwork")).unwrap();
    dir
}

/// 真起一个内核服务，返回 `http://127.0.0.1:PORT`。
///
/// **三个场景必须串行**：`harness_base()` 是进程级 memoized 的，并行启动的内核会
/// 互相把全局区指向别的临时目录（表现为 add 写在 A、update 读的是 B →
/// 「Provider not found」）。因此本文件只保留**一个** `#[tokio::test]`，内部顺序
/// 跑完全部场景；跨 await 持有 `std::sync::Mutex` 会卡住 runtime，故不用锁。
async fn spawn_kernel(home: &PathBuf) -> String {
    // `harness_base()` 是进程级 memoized 的，启动前设置一次即可。
    gourd_work_core::config::set_harness_base(Some(home.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    drop(listener);

    let workspace = home.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    tokio::spawn(async move {
        let _ = gourd_work_core::server::serve(addr, workspace).await;
    });

    // 等端口可连。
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

fn settings_file(home: &PathBuf) -> PathBuf {
    home.join(".gwork").join("settings.json")
}

async fn chat_models(base: &str) -> Vec<String> {
    let v: serde_json::Value = reqwest::get(format!("{}/web/chat/models", base))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    v["data"]["list"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|m| m["name"].as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

async fn llm_models(base: &str) -> Vec<String> {
    let v: serde_json::Value = reqwest::get(format!("{}/web/settings/llm/models", base))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    v["data"]["list"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|m| m["name"].as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// 报障现场：`providers` 里配着两个模型，而 `models` 表是空的。
fn broken_settings() -> String {
    serde_json::json!({
        "models": {},
        "providers": {
            "ThirdParty": {
                "name": "ThirdParty",
                "apiUrl": "https://api.example.com/v1",
                "apiKey": "sk-third-party",
                "enabled": true,
                "timeout": "120s",
                "models": [
                    {"id": "model-a", "standard": "openai", "enabled": true},
                    {"id": "model-b", "standard": "openai", "enabled": true}
                ]
            }
        },
        "general": {"acpModel": "keep-me"}
    })
    .to_string()
}

async fn scenario_add() {
    let home = scratch_home("add");
    let base = spawn_kernel(&home).await;

    let body = serde_json::json!({
        "name": "NewProv",
        "apiUrl": "https://api.new.example/v1",
        "apiKey": "sk-new",
        "models": [{"id": "m-1", "standard": "openai", "enabled": true}],
    });
    let res: serde_json::Value = reqwest::Client::new()
        .post(format!("{}/web/settings/providers/add", base))
        .json(&body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(res["code"], 200, "add 失败: {}", res);

    // 不补发 sync-models：聊天下拉与模型管理页必须已经能看到这条模型。
    let chat = chat_models(&base).await;
    assert!(
        chat.iter().any(|n| n == "NewProv-m-1"),
        "新增供应商后消息框必须能选到模型，实际: {:?}",
        chat
    );
    assert!(
        llm_models(&base).await.iter().any(|n| n == "NewProv-m-1"),
        "模型管理页必须出现该模型（否则界面不显示『已同步』标签）"
    );
}

/// 前端那次 `sync-models` 补偿请求丢失/失败时，配置也不能退化成「选不到模型」。
async fn scenario_update() {
    let home = scratch_home("update");
    let base = spawn_kernel(&home).await;

    let add: serde_json::Value = reqwest::Client::new()
        .post(format!("{}/web/settings/providers/add", base))
        .json(&serde_json::json!({
            "name": "P", "apiUrl": "https://p.example/v1", "apiKey": "sk-p",
            "models": [{"id": "first", "standard": "openai", "enabled": true}],
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(add["code"], 200, "{}", add);

    // 模拟「用户又拉了一批模型」，只走 update，不走 sync-models。
    let upd: serde_json::Value = reqwest::Client::new()
        .post(format!("{}/web/settings/providers/update", base))
        .json(&serde_json::json!({
            "name": "P", "originalName": "P",
            "models": [
                {"id": "first", "standard": "openai", "enabled": true},
                {"id": "second", "standard": "openai", "enabled": true}
            ],
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(upd["code"], 200, "{}", upd);

    let chat = chat_models(&base).await;
    assert!(
        chat.iter().any(|n| n == "P-first"),
        "原有模型不得消失: {:?}",
        chat
    );
    assert!(
        chat.iter().any(|n| n == "P-second"),
        "新模型必须可选: {:?}",
        chat
    );
}

/// 重启自愈：磁盘上 `models` 空、`providers` 有清单 → 启动后模型必须回来。
async fn scenario_restart_repair() {
    let home = scratch_home("repair");
    std::fs::write(settings_file(&home), broken_settings()).unwrap();
    let base = spawn_kernel(&home).await;

    // 自愈是后台任务：等它落盘（最多 5 秒）。
    let mut chat = Vec::new();
    for _ in 0..100 {
        chat = chat_models(&base).await;
        if chat.iter().any(|n| n == "ThirdParty-model-a") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        chat.iter().any(|n| n == "ThirdParty-model-a")
            && chat.iter().any(|n| n == "ThirdParty-model-b"),
        "重启后模型必须按 providers 补回消息框选择器，实际: {:?}",
        chat
    );

    // 磁盘也必须真的补上（否则下次 `persist_settings` 会把内存表写回去）。
    let on_disk: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(settings_file(&home)).unwrap()).unwrap();
    assert!(
        on_disk["models"]["ThirdParty-model-a"]["apiKey"] == "sk-third-party",
        "运行时条目必须带连接凭据: {}",
        on_disk["models"]
    );
    assert_eq!(
        on_disk["general"]["acpModel"], "keep-me",
        "无关 section 必须保留"
    );

    // 其它 section 与凭据不得被这次修复改动出界。
    assert_eq!(
        on_disk["providers"]["ThirdParty"]["models"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

/// 唯一入口：顺序执行全部场景（原因见 `spawn_kernel`）。
#[tokio::test(flavor = "multi_thread")]
async fn provider_models_reach_the_chat_picker_end_to_end() {
    scenario_add().await;
    scenario_update().await;
    scenario_restart_repair().await;
}
