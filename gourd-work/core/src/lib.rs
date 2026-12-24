//! gourd-work-core — GWork Rust-native agent kernel.
//!
//! Modules:
//! - `config`   : settings.json compatible configuration loading
//! - `llm`      : OpenAI-compatible streaming LLM client
//! - `protocol` : WebSocket streaming frame protocol (frontend-compatible)
//! - `tools`    : Tool registry and built-in tool implementations
//! - `react`    : ReAct (Reason+Act) agent loop
//! - `session`  : Session management and ndjson persistence
//! - `memory`   : Long/short-term memory system
//! - `skills`   : Skill marketplace integration
//! - `mcp`      : Model Context Protocol client
//! - `team`     : Multi-agent team orchestration
//! - `agents`   : Sub-agent definitions (built-ins + user directories)
//! - `server`   : HTTP + WebSocket server (/web/chat/* + /web/gate)
//! - `official` : process-memory-only official model credential (never persisted)

pub mod agents;
pub mod config;
pub mod llm;
pub mod mcp;
pub mod memory;
/// 官方模型源凭据：只存在于进程内存，供 Tauri 壳 `official::set` 直接写入。
pub mod official;
pub mod protocol;
pub mod react;
pub mod server;
pub mod session;
pub mod session_usage;
pub mod skills;
pub mod team;
pub mod tools;

// ── Phase modules (post-v1 feature parity with the Java kernel) ──────────────
pub mod acp;
pub mod attachments;
pub mod changes;
pub mod compress;
pub mod computer;
pub mod ephemeral;
pub mod filer;
pub mod gitops;
pub mod hitl;
/// 设备中转（device_link）的 WS 传输层 + 重连退避：原住在已删除的
/// `channels`（IM 通道）模块里，但桌面壳 device_link.rs 依赖它。
pub mod link_ws;
pub mod scheduled_task;
pub mod projects;
pub mod queue;
pub mod reasoning;
pub mod remote;
pub mod terminal;
pub mod textcodec;
pub mod todo;
pub mod usage;
pub mod usage_ledger;
pub mod watcher;
