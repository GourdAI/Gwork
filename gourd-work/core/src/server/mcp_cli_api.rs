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

/// GET /web/settings/mcp/cli/list
///
/// 返回表里所有 CLI 连接器的静态元数据 + 当前安装/授权态。前端据此渲染
/// 「企业微信 / 钉钉 / 飞书」这类卡片与按钮状态。
pub async fn mcp_cli_list(State(state): State<Arc<AppState>>) -> Json<Value> {
    let mut items: Vec<Value> = Vec::new();
    for c in featured::CLI_CONNECTORS {
        let st = state.cli_connectors.status(c.id).await;
        let mut item = featured::cli_list_item(c);
        if let Some(st) = st {
            item["phase"] = json!(st.phase);
            item["installed"] = json!(st.installed);
            item["authorized"] = json!(st.authorized);
            item["error"] = json!(st.error);
        }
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
    Json(market::succeed(json!({"cancelled": state.cli_connectors.cancel(id).await})))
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
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        assert!(rt.block_on(mgr.status("nope")).is_none());
    }
}
