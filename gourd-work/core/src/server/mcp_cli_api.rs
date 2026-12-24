//! server::mcp_cli_api — CLI 形态连接器的 5 个 axum handler。
//!
//! | Method | Path                                    | 用途 |
//! |--------|-----------------------------------------|------|
//! | GET    | `/web/settings/mcp/cli/list`            | 已收录的 CLI 连接器 + 各自安装/授权态 |
//! | POST   | `/web/settings/mcp/cli/connect`         | 启动「装 CLI + 扫码授权」会话（幂等，立即返回）|
//! | GET    | `/web/settings/mcp/cli/status?id=`      | 轮询阶段 / 授权 URL / 错误 |
//! | POST   | `/web/settings/mcp/cli/cancel`          | 取消在途会话 |
//! | POST   | `/web/settings/mcp/cli/disconnect`      | 断开（删隔离 profile 与启用标记）|
//!
//! 与 `mcp_runtime_api` 同信封（`{code:200,description:"",data}` /
//! `{code:400,description}`）与同状态机范式（start 幂等 + status 轮询）。
//!
//! **为什么 CLI 形态不进 settings.json 的 mcpServers**：厂商 CLI 不是 MCP 服务，
//! 它的能力由 `mcp::featured` 在授权成功后发布 SKILL.md 暴露给模型（模型
//! 照抄绝对路径调 CLI 子命令）。所以这里只管「装 + 授权」，不写 MCP 配置。

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::AppState;
use crate::mcp::featured;
use crate::mcp::market;

#[derive(Debug, Default, Deserialize)]
pub struct IdParams {
    #[serde(default)]
    pub id: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct IdBody {
    #[serde(default)]
    pub id: String,
}

/// `toggle` 的请求体。
///
/// `enabled` **必须是 `Option`**：本仓库此前已因「缺字段 = false」栽过两次
/// （见 `skills::set_enabled` 与 MCP toggle 的同款教训）——前端某次只发了 `{id}`
/// （老前端/手写调用/字段被裁），`#[serde(default)] bool` 会把它**静默**当成
/// `false`，用户只是想点一下开关，连接器却被无声停用，且没有任何报错。
/// 缺字段一律拒绝，让调用方显式表态。
#[derive(Debug, Default, Deserialize)]
pub struct ToggleBody {
    #[serde(default)]
    pub id: String,
    /// 缺省 = `None` = 拒绝请求（见类型文档）。
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// GET /web/settings/mcp/cli/list
///
/// 返回表里所有 CLI 连接器的静态元数据 + 当前安装/授权态。前端据此渲染
/// 「企业微信 / 钉钉 / 飞书」这类卡片与按钮状态。
pub async fn mcp_cli_list(State(state): State<Arc<AppState>>) -> Json<Value> {
    // ⚠ `skill_enabled` 要读归属标记 + SKILL.md 并解析 front matter（3 次同步读盘），
    // **绝不能直接在 async 上下文里逐条调**：这里每个条目一次，三家就是 9 次同步
    // I/O 占住 tokio worker——与 `status()` 把 `idle_status` 挪进 blocking 池是同一条
    // 红线（P2-7）。一次性整批挪进 blocking 池，worker 零阻塞。
    let enabled_flags = tokio::task::spawn_blocking(move || {
        featured::CLI_CONNECTORS
            .iter()
            .map(featured::skill_enabled)
            .collect::<Vec<bool>>()
    })
    .await
    .unwrap_or_default();
    let mut items: Vec<Value> = Vec::new();
    for (i, c) in featured::CLI_CONNECTORS.iter().enumerate() {
        let st = state.cli_connectors.status(c.id).await;
        let mut item = featured::cli_list_item(c);
        if let Some(st) = st {
            item["phase"] = json!(st.phase);
            item["installed"] = json!(st.installed);
            item["authorized"] = json!(st.authorized);
            item["error"] = json!(st.error);
        }
        // 启停态与授权态**分开报**：已授权但被用户关掉的连接器仍然 authorized=true
        // （凭据在、随时可开），只有 enabled=false。合并成一个字段会让前端在
        // 「已安装」页要么把它整个藏掉、要么画出个假开关。
        item["enabled"] = json!(enabled_flags.get(i).copied().unwrap_or(false));
        // 会话选择键：前端把它原样写进 `/web/chat/mcp/select` 的 servers 数组。
        // **必须由内核下发而不是前端自己拼**：前缀（`cli:`）是内核判定
        // 「这条选择属于连接器还是 MCP 服务器」的唯一口径，前端另写一份字面量
        // 必然漂移，漂移的结果是用户勾了却永远不生效（或永远隐藏）。
        item["pick_key"] = json!(crate::skills::connector_pick_key(c.id));
        items.push(item);
    }
    Json(market::succeed(json!({"connectors": items})))
}

/// POST /web/settings/mcp/cli/connect {id:"wecom"}
pub async fn mcp_cli_connect(
    State(state): State<Arc<AppState>>,
    Json(body): Json<IdBody>,
) -> Json<Value> {
    let id = body.id.trim();
    if id.is_empty() {
        return Json(market::failure("id is required"));
    }
    match state.cli_connectors.start(id).await {
        Ok(st) => Json(market::succeed(
            serde_json::to_value(st).unwrap_or_else(|_| json!({})),
        )),
        Err(e) => Json(market::failure(e)),
    }
}

/// GET /web/settings/mcp/cli/status?id=wecom
pub async fn mcp_cli_status(
    State(state): State<Arc<AppState>>,
    Query(q): Query<IdParams>,
) -> Json<Value> {
    let id = q.id.trim();
    if id.is_empty() {
        return Json(market::failure("id is required"));
    }
    match state.cli_connectors.status(id).await {
        Some(st) => Json(market::succeed(
            serde_json::to_value(st).unwrap_or_else(|_| json!({})),
        )),
        None => Json(market::failure(format!("未知 CLI 连接器: {}", id))),
    }
}

/// POST /web/settings/mcp/cli/cancel {id:"wecom"}
pub async fn mcp_cli_cancel(
    State(state): State<Arc<AppState>>,
    Json(body): Json<IdBody>,
) -> Json<Value> {
    let id = body.id.trim();
    if id.is_empty() {
        return Json(market::failure("id is required"));
    }
    Json(market::succeed(
        json!({"cancelled": state.cli_connectors.cancel(id).await}),
    ))
}

/// POST /web/settings/mcp/cli/disconnect {id:"wecom"}
pub async fn mcp_cli_disconnect(
    State(state): State<Arc<AppState>>,
    Json(body): Json<IdBody>,
) -> Json<Value> {
    let id = body.id.trim();
    if id.is_empty() {
        return Json(market::failure("id is required"));
    }
    match state.cli_connectors.disconnect(id).await {
        Ok(()) => Json(market::succeed(json!({"ok": true}))),
        Err(e) => Json(market::failure(e)),
    }
}

/// POST /web/settings/mcp/cli/toggle {id:"wecom", enabled:false}
///
/// 启停已授权连接器：只改已发布 SKILL.md 的 front matter `enabled`，**不删**
/// `state.json` 与隔离 profile —— 关掉再打开不需要重新扫码。撤技能是 disconnect
/// 的职责，这里绝不能越界，否则「关一下」就等于「断开」。
pub async fn mcp_cli_toggle(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ToggleBody>,
) -> Json<Value> {
    let id = body.id.trim();
    if id.is_empty() {
        return Json(market::failure("id is required"));
    }
    // 缺 `enabled` 必须拒绝，不能默认 false（见 ToggleBody 文档：静默停用 = 无声破坏）。
    let Some(enabled) = body.enabled else {
        return Json(market::failure(
            "enabled is required (must be explicitly true or false)",
        ));
    };
    match state.cli_connectors.set_enabled(id, enabled).await {
        Ok(()) => Json(market::succeed(json!({"ok": true, "enabled": enabled}))),
        Err(e) => Json(market::failure(e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::featured::CliConnectorManager;

    /// 拒绝路径在触达 AppState 之前就能钉住（构造完整 AppState 需要 engine/session
    /// 等重资源）。与 `mcp_runtime_api` 的同款做法一致。
    #[test]
    fn connect_id_is_required_and_unknown_id_is_rejected() {
        assert!(featured::find("").is_none());
        assert!(featured::find("nope").is_none());
        // 用户报障「企业微信、钉钉那些咋都没有」——三家必须都能被解析到。
        for must in ["wecom", "dingtalk", "feishu"] {
            assert!(featured::find(must).is_some(), "必须收录 {}", must);
        }
    }

    #[test]
    fn manager_rejects_unknown_ids() {
        let mgr = CliConnectorManager::new();
        // status 对未知 id 返回 None（handler 据此 400）。
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        assert!(rt.block_on(mgr.status("nope")).is_none());
    }

    /// 2026-12-12 codereview 修复：`toggle` 缺 `enabled` 字段必须**拒绝**，
    /// 绝不能静默当成 `false`。否则前端任何一次只发 `{id}` 的调用（老前端 /
    /// 字段被裁 / 手写调用）都会把用户已连好的连接器**无声停用**，且不报错——
    /// 用户只是点了一下开关，连接器就消失了。
    #[test]
    fn toggle_body_requires_explicit_enabled_and_never_defaults_to_false() {
        let missing: ToggleBody = serde_json::from_str(r#"{"id":"wecom"}"#).unwrap();
        assert_eq!(missing.enabled, None, "缺字段必须解析为 None，而不是 false");
        assert!(
            serde_json::from_str::<ToggleBody>(r#"{"id":"wecom","enabled":false}"#)
                .unwrap()
                .enabled
                .is_some()
        );
        assert!(
            serde_json::from_str::<ToggleBody>(r#"{"id":"wecom","enabled":true}"#)
                .unwrap()
                .enabled
                .is_some()
        );
        // handler 侧的拒绝分支与解析口径必须一致：None 一律 400。
        let src = include_str!("mcp_cli_api.rs");
        assert!(
            src.contains("let Some(enabled) = body.enabled else"),
            "handler 必须显式拒绝缺字段请求"
        );
    }

    /// 2026-12-12 codereview 修复：`cli/list` 每条目要读归属标记 + SKILL.md 并解析
    /// front matter（3 次同步读盘），**绝不能**在 async 上下文逐条直调——三家就是
    /// 9 次同步 I/O 占住 tokio worker。与 `status()` 的 P2-7 红线同款。
    #[test]
    fn cli_list_moves_skill_enabled_reads_onto_the_blocking_pool() {
        let src = include_str!("mcp_cli_api.rs");
        let body = src
            .split("pub async fn mcp_cli_list")
            .nth(1)
            .expect("必须存在 mcp_cli_list")
            .split("pub async fn mcp_cli_connect")
            .next()
            .unwrap();
        assert!(
            body.contains("tokio::task::spawn_blocking"),
            "enabled 读盘必须整批放进 blocking 池"
        );
        assert!(
            !body.contains("json!(featured::skill_enabled(c))"),
            "不得在 async 上下文里逐条同步读盘（阻塞 tokio worker）"
        );
    }
}
