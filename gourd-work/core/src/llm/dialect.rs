//! dialect — per-protocol request building and stream parsing.
//!
//! The kernel speaks one internal representation ([`ChatMessage`] in,
//! [`StreamEvent`] out) and this module translates at the edges. That split is
//! what makes multiple wire protocols affordable: `react/mod.rs` never learns
//! which provider it is talking to, so adding a dialect cannot change agent
//! behaviour.
//!
//! # Why this existed as a single hard-coded protocol
//!
//! `ModelConfig` has always carried a `standard` field, and the settings UI
//! offers four choices (`app-model-settings.js` `STANDARD_OPTIONS`:
//! openai / openai-responses / anthropic / gemini). But `LlmClient`
//! built a `ChatCompletionRequest` unconditionally and derived the URL with
//! `completions_url()`, which appends `/v1/chat/completions` no matter what.
//! `standard` was read only for *display* (the model list, and
//! `reasoning::selectable_codes`). So a user who picked "Anthropic (Messages)"
//! got a request POSTed to `/v1/chat/completions` with an OpenAI body and a
//! `Bearer` header — a guaranteed 404 or 400, with nothing in the UI explaining
//! that the choice was decorative.
//!
//! Java routes through `ChatDialectManager` over `ChatDialects` constants; the
//! dialect names and wire shapes below are taken from those implementations.

use serde_json::{json, Value};

use super::types::*;
use crate::config::ModelConfig;

/// Which wire protocol a model speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    /// OpenAI `/v1/chat/completions` — also the shape most proxies speak.
    OpenAiChat,
    /// OpenAI `/v1/responses`.
    OpenAiResponses,
    /// Anthropic `/v1/messages`.
    AnthropicMessages,
    /// Google `:generateContent` / `:streamGenerateContent`.
    GeminiGenerate,
}

/// The protocol a model configuration actually speaks on the wire.
///
/// The request builder and every "what can this model express?" decision must
/// agree on this. Resolving it twice in two places is how the two drift, and a
/// drift means a capability check reasons about one protocol while the request
/// is built for another — a level that is then silently dropped, or a 400.
pub fn effective_dialect(model: &ModelConfig) -> Dialect {
    if model.official {
        // 官方模型：按用户显式选的协议走四值白名单，不走 Dialect::resolve 的
        // 模型名/URL 启发式（那会让「claude-x 模型 + 用户选的 openai 协议」被静默
        // 改写成 anthropic）。与 `client::with_retries` 写入的归一值保持一致。
        match model.standard.trim().to_ascii_lowercase().as_str() {
            "openai-responses" => Dialect::OpenAiResponses,
            "anthropic" => Dialect::AnthropicMessages,
            "gemini" => Dialect::GeminiGenerate,
            _ => Dialect::OpenAiChat,
        }
    } else {
        Dialect::resolve(model)
    }
}

impl Dialect {
    /// Resolve the dialect for a model configuration.
    ///
    /// Mirrors the `supports()` predicates in Java's dialect classes, including
    /// their URL-based fallbacks: a user who leaves `standard` blank but points
    /// `apiUrl` at `…/v1/messages` or `…/api/chat` still gets the right protocol.
    /// Guessing from the URL is what makes the "decorative dropdown" failure mode
    /// recoverable rather than fatal.
    pub fn resolve(model: &ModelConfig) -> Self {
        let std = model.standard_or_provider().to_ascii_lowercase();
        let url = normalise_url(&model.api_url);
        let m = model.model.to_ascii_lowercase();

        // Explicit standard wins.
        if std.contains("openai-responses") || std.contains("responses") {
            return Dialect::OpenAiResponses;
        }
        if std.contains("anthropic") || std.contains("claude") || std.contains("messages") {
            return Dialect::AnthropicMessages;
        }
        if std.contains("gemini") || std.contains("google") || std.contains("interactions") {
            return Dialect::GeminiGenerate;
        }
        // URL-based fallbacks (Java applies the same, e.g.
        // `GeminiChatDialect`: `apiUrl.contains(":generateContent")`).
        if url.contains(":generatecontent") || url.contains(":streamgeneratecontent") {
            return Dialect::GeminiGenerate;
        }
        if url.ends_with("/v1/messages") || url.contains("/v1/messages") {
            return Dialect::AnthropicMessages;
        }
        if url.ends_with("/responses") || url.contains("/v1/responses") {
            return Dialect::OpenAiResponses;
        }
        // Model-name heuristic, last resort. Java's `AbstractChatDialect` does the
        // same for Gemini (`containsAny(model, "gemini")`).
        if m.contains("gemini") {
            return Dialect::GeminiGenerate;
        }
        if m.starts_with("claude") || m.contains("claude-") {
            return Dialect::AnthropicMessages;
        }

        Dialect::OpenAiChat
    }

    /// The URL to POST to.
    ///
    /// Respects an `apiUrl` that already names the endpoint — users routinely paste
    /// a full URL, and appending a path to it produces a 404 that looks like a
    /// provider outage.
    pub fn endpoint(&self, model: &ModelConfig, stream: bool) -> String {
        let base = model.api_url.trim().trim_end_matches('/').to_string();
        let lower = base.to_ascii_lowercase();

        match self {
            Dialect::OpenAiChat => {
                if lower.ends_with("/chat/completions") {
                    base
                } else if lower.ends_with("/v1") {
                    format!("{}/chat/completions", base)
                } else if lower.contains("/chat/completions") {
                    base
                } else {
                    format!("{}/v1/chat/completions", base)
                }
            }
            Dialect::OpenAiResponses => {
                if lower.ends_with("/responses") {
                    base
                } else if lower.ends_with("/v1") {
                    format!("{}/responses", base)
                } else {
                    format!("{}/v1/responses", base)
                }
            }
            Dialect::AnthropicMessages => {
                if lower.ends_with("/messages") {
                    base
                } else if lower.ends_with("/v1") {
                    format!("{}/messages", base)
                } else {
                    // Java: `path.endsWith("/") ? path + "v1/messages" : path + "/v1/messages"`
                    format!("{}/v1/messages", base)
                }
            }
            Dialect::GeminiGenerate => {
                let model_id = &model.model;
                // Already a full endpoint: just flip the streaming verb.
                if lower.contains(":streamgeneratecontent") || lower.contains(":generatecontent") {
                    let normalised = base
                        .replace(":streamGenerateContent", ":generateContent")
                        .replace(":generatecontent", ":generateContent");
                    let verb = if stream {
                        ":streamGenerateContent"
                    } else {
                        ":generateContent"
                    };
                    let swapped = normalised.replace(":generateContent", verb);
                    return if stream {
                        with_sse_flag(&swapped)
                    } else {
                        swapped
                    };
                }
                let root = if lower.ends_with("/v1beta") || lower.ends_with("/v1") {
                    base.clone()
                } else {
                    format!("{}/v1beta", base)
                };
                let url = format!(
                    "{}/models/{}:{}",
                    root,
                    model_id,
                    if stream {
                        "streamGenerateContent"
                    } else {
                        "generateContent"
                    }
                );
                if stream {
                    with_sse_flag(&url)
                } else {
                    url
                }
            }
        }
    }

    /// Auth headers for this protocol.
    ///
    /// Each provider authenticates differently, and getting this wrong is the
    /// single most common cause of a 401 that looks like a bad key:
    /// - Anthropic wants `x-api-key` and a pinned `anthropic-version`;
    /// - Gemini wants `x-goog-api-key`;
    /// - OpenAI (both) wants `Authorization: Bearer`.
    pub fn auth_headers(&self, model: &ModelConfig) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let key = model.api_key.trim();
        match self {
            Dialect::AnthropicMessages => {
                if !key.is_empty() {
                    out.push(("x-api-key".into(), key.to_string()));
                }
                // Java pins this literal; without it the API rejects the request.
                out.push(("anthropic-version".into(), "2023-06-01".into()));
            }
            Dialect::GeminiGenerate => {
                if !key.is_empty() {
                    out.push(("x-goog-api-key".into(), key.to_string()));
                }
            }
            Dialect::OpenAiChat | Dialect::OpenAiResponses => {
                if !key.is_empty() {
                    out.push(("Authorization".into(), format!("Bearer {}", key)));
                }
            }
        }
        out
    }

    /// Build the request body.
    pub fn request_body(&self, req: &DialectRequest) -> Value {
        match self {
            Dialect::OpenAiChat => openai_chat_body(req),
            Dialect::OpenAiResponses => openai_responses_body(req),
            Dialect::AnthropicMessages => anthropic_body(req),
            Dialect::GeminiGenerate => gemini_body(req),
        }
    }

    /// A fresh stream parser for one request.
    pub fn parser(&self) -> Box<dyn StreamParser> {
        match self {
            Dialect::OpenAiChat => Box::new(OpenAiChatParser::default()),
            Dialect::OpenAiResponses => Box::new(ResponsesParser::default()),
            Dialect::AnthropicMessages => Box::new(AnthropicParser::default()),
            Dialect::GeminiGenerate => Box::new(GeminiParser::default()),
        }
    }

    /// Whether this dialect's stream is SSE (`data:` framed).
    ///
    /// All supported protocols stream SSE (Gemini via `?alt=sse`). Kept as a
    /// method so the transport can branch without matching on every variant.
    pub fn is_sse(&self) -> bool {
        true
    }
}

/// Strip a trailing slash and lowercase-host normalise for `endsWith` checks.
///
/// Java's `OpenaiDialectSupport.normalizeApiUrl` exists for the same reason: a
/// user pasting `https://host/v1/responses/?x=1` must still match.
fn normalise_url(url: &str) -> String {
    let u = url.trim().trim_end_matches('/');
    // Drop query/fragment for suffix matching.
    let u = u.split(['?', '#']).next().unwrap_or(u);
    u.to_ascii_lowercase()
}

/// Append `?alt=sse` so Gemini streams Server-Sent Events rather than a JSON array.
fn with_sse_flag(url: &str) -> String {
    if url.contains("alt=sse") {
        return url.to_string();
    }
    if url.contains('?') {
        format!("{}&alt=sse", url)
    } else {
        format!("{}?alt=sse", url)
    }
}

// ─── Request ──────────────────────────────────────────────────────────────────

/// Everything a dialect needs to build one request.
#[derive(Debug, Clone, Default)]
pub struct DialectRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub tools: Vec<ToolDefinition>,
    pub stream: bool,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    /// Thinking/reasoning level (`reasoning::selectable_codes` vocabulary), or
    /// `None` to let the provider default.
    pub thinking: Option<String>,
}

/// Anthropic requires `max_tokens`; there is no "unlimited". This is the value
/// Java's builder falls back to when the caller did not set one
/// (`AnthropicRequestBuilder` line 255 and `resolveMaxTokens` line 1228 both use
/// 32000).
///
/// This was 8192, which is a hard divergence from Java and an independent cause
/// of "Model output was truncated mid tool-call arguments": a single large
/// `write`/`edit` (its `old_str`/`new_str` inlined as JSON) can exceed 8192
/// output tokens, so Anthropic ends the stream with `finish_reason=max_tokens`
/// (→ `length`) *mid-argument*. The accumulated JSON is then incomplete, the
/// react loop's `broken_argument_calls` rejects it, and the turn aborts blaming
/// the model for a cap we imposed. Java never hits this because it asks for 4×
/// the budget.
const ANTHROPIC_DEFAULT_MAX_TOKENS: u32 = 32000;

/// Filler for an Anthropic assistant turn that carries neither text nor tool
/// use (e.g. a round whose entire output was `reasoning_content`).
///
/// It must be **non-whitespace**: Anthropic rejects an empty `text` block
/// ("text content blocks must contain non-whitespace text"), which is the same
/// rejection the image-only user message used to trigger. A gateway in front of
/// Anthropic reports both as MiniMax MaaS `400001 invalid_request_error`.
const ANTHROPIC_EMPTY_ASSISTANT_FILLER: &str = "(no answer was produced for this turn)";

/// How a Claude model wants its thinking parameter shaped.
///
/// Anthropic split its thinking API in two, and the two halves are mutually
/// exclusive — sending the wrong one is a hard 400, not a degraded mode:
///
/// - **Legacy** (Claude 4.5 and earlier, plus Mythos Preview): `thinking:
///   {type:"enabled", budget_tokens:N}`. `adaptive` is a 400 here.
/// - **Adaptive** (Claude 4.7 and later, i.e. 4.7/4.8/5.x): `thinking:
///   {type:"adaptive"}` plus `output_config:{effort}`. `type:"enabled"` is a
///   400 here — exactly the error this kernel was reporting on
///   `claude-opus-5-5`:
///   `claude-opus-5-5 requires adaptive thinking; omit thinking or use
///   thinking.type=adaptive and output_config.effort`.
///
/// 4.6 sits on the boundary: it accepts both, with `budget_tokens`
/// deprecated. It is classified adaptive so newer models are never sent a
/// shape they reject; the deprecated shape still works there, so nothing
/// breaks for 4.6 users.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnthropicThinkingMode {
    /// `thinking:{type:"enabled", budget_tokens:N}`.
    BudgetTokens,
    /// `thinking:{type:"adaptive"}` + `output_config:{effort}`.
    Adaptive,
    /// MiniMax M4 / M3.1-Flash: `thinking:{type:"adaptive"}` +
    /// `output_config:{effort}` (`low/medium/high/xhigh/max`, default `max`).
    MiniMaxEffort,
    /// DeepSeek (Anthropic format): `thinking:{type:"enabled"|"disabled"}` +
    /// `output_config:{effort}` (`none/low/high/max`).
    DeepSeekEffort,
    /// 国内厂商的 Anthropic 兼容端点（Qwen / GLM / 混元 / Kimi / 豆包 / 阶跃）：
    /// 字段名与合法值逐家不同，全部由 `reasoning::anthropic_wire` 决定。
    VendorWire,
    /// The vendor takes no thinking control this kernel can send; emit nothing.
    Omit,
}

/// Which vendor's reasoning vocabulary a model id belongs to.
///
/// The wire shape of the thinking parameter is per-vendor, not per-protocol:
/// all three below speak the Anthropic Messages protocol yet none of them
/// accepts Anthropic's `budget_tokens`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EffortVendor {
    Claude,
    MiniMax,
    DeepSeek,
}

fn effort_vendor(model: &str) -> EffortVendor {
    let m = model.to_ascii_lowercase();
    if m.contains("deepseek") {
        EffortVendor::DeepSeek
    } else if m.contains("minimax") {
        EffortVendor::MiniMax
    } else {
        EffortVendor::Claude
    }
}

/// MiniMax models that tune thinking depth through `output_config.effort`.
///
/// 【原厂参数】M4 / M4-Highspeed / M3.1-Flash support it; MiniMax-M3 "does not
/// support tuning thinking depth and ignores output_config.effort".
fn minimax_supports_effort(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    m.contains("minimax-m4") || m.contains("minimax-m3.1-flash") || m.contains("minimax-m3-1-flash")
}

/// Decide which thinking shape a model accepts.
///
/// An unparsable model id deliberately falls back to [`BudgetTokens`] rather
/// than guessing adaptive: `type:"enabled"` is what this kernel sent for every
/// Claude model until now, so a proxy or an aliased id that the version parser
/// cannot read keeps working instead of silently changing wire shape.
pub fn anthropic_thinking_mode(model: &str) -> AnthropicThinkingMode {
    // 国内厂商的 Anthropic 兼容端点（百炼 / 智谱 / TokenHub / 方舟 / Kimi / 阶跃）
    // 各有自己的字段组合，必须先于 Claude 家族兜底拦下——它们全都说 Anthropic
    // Messages，但没有一个认 `budget_tokens`。
    if crate::reasoning::is_domestic(model) {
        return AnthropicThinkingMode::VendorWire;
    }
    match crate::reasoning::vendor_of(model) {
        // 文心的 Anthropic 兼容端点没有公开的思考字段：凭空发
        // `budget_tokens` 正是 MiniMax 那起报障的形态，宁可什么都不发。
        crate::reasoning::Vendor::Ernie => AnthropicThinkingMode::Omit,
        // Grok 的 Messages 端点收 `output_config.effort`（词表与 chat 的
        // reasoning_effort 相同），字段由 `reasoning::anthropic_wire` 决定。
        // 不拦下来就会掉进 Claude 的 budget_tokens 兜底，发出一个它不认的字段。
        crate::reasoning::Vendor::Grok => AnthropicThinkingMode::VendorWire,
        _ => match effort_vendor(model) {
            // DeepSeek's Anthropic-format toggle is `thinking.type`, and its depth
            // control is `output_config.effort` — `budget_tokens` is not a thing
            // there at all.
            EffortVendor::DeepSeek => AnthropicThinkingMode::DeepSeekEffort,
            EffortVendor::MiniMax => {
                if minimax_supports_effort(model) {
                    AnthropicThinkingMode::MiniMaxEffort
                } else {
                    // M3 ignores effort entirely; sending a budget it does not
                    // document would be an invented wire field.
                    AnthropicThinkingMode::Omit
                }
            }
            EffortVendor::Claude => match crate::reasoning::claude_version(model) {
                Some((major, minor)) if major > 4 || (major == 4 && minor >= 6) => {
                    AnthropicThinkingMode::Adaptive
                }
                _ => AnthropicThinkingMode::BudgetTokens,
            },
        },
    }
}

/// Map a thinking level onto an adaptive-mode `output_config.effort`.
///
/// These five values are exactly what the Effort docs list as valid; anything
/// outside them is rejected, so an unknown level yields `None` (omit the field
/// and let the model default) rather than forwarding a literal the API
/// refuses. `auto`/blank are already `None` by the time they reach a dialect.
fn anthropic_effort(level: &str) -> Option<&'static str> {
    match level.to_ascii_lowercase().as_str() {
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" => Some("xhigh"),
        "max" => Some("max"),
        _ => None,
    }
}

/// MiniMax's `output_config.effort` ladder: `low/medium/high/xhigh/max`.
///
/// 【原厂参数】MiniMax models do not accept `none`; M4 answers
/// `thinking.type="disabled"` (including `reasoning.effort=none`) with a hard
/// 2013 error, so an unknown/`none` level is omitted and MiniMax's own default
/// (`max`) applies.
fn minimax_effort(level: &str) -> Option<&'static str> {
    anthropic_effort(level)
}

/// DeepSeek's effort vocabulary: `none/low/high/max` only.
///
/// 【原厂参数 · api-docs.deepseek.com/guides/thinking_mode】官方映射表把
/// minimal→low、medium→high、xhigh→high、ultra→max 折叠掉。这里按同一张表映射，
/// 而不是原样透传：透传 `medium`/`xhigh` 这类 DeepSeek 不认的字面量，要么被
/// 拒，要么落到 high——两者都让用户以为选了更强的档位。
fn deepseek_effort(level: &str) -> Option<&'static str> {
    match level.to_ascii_lowercase().as_str() {
        "none" => Some("none"),
        "minimal" | "low" => Some("low"),
        "medium" | "high" | "xhigh" => Some("high"),
        "max" | "ultra" => Some("max"),
        _ => None,
    }
}

/// Map a thinking level onto Anthropic's `budget_tokens`.
///
/// Anthropic expresses reasoning as a token budget, not a level, so the mapping
/// has to invent one. These are deliberately conservative: too large a budget
/// makes the model spend its whole `max_tokens` on thinking and return nothing.
fn anthropic_thinking_budget(level: &str) -> u32 {
    match level.to_ascii_lowercase().as_str() {
        "minimal" => 1024,
        "low" => 2048,
        "medium" => 4096,
        "high" => 8192,
        "xhigh" => 16384,
        // 【报障同族】`max` 此前没有分支，落到 `_ => 4096`——与 `medium` 完全同值。
        // 档位表（`reasoning::selectable_codes`）给 legacy Claude 与所有走 anthropic
        // 协议壳的未知别名都发了五档 ladder，用户选「最高档」实际发出去的是 medium，
        // 与 MiniMax 那起「选 max 实际发 4096」是同一个根因。
        //
        // 取 24576 而非继续翻倍的 32768：Anthropic 默认 `max_tokens` 是 32000，调用处
        // 只按 `budget.min(max_tokens - 1)` 钳制——那只是防 400，挡不住「思考吃光预算、
        // 正文为空」这条失败模式（本函数上方注释明确警告过）。32768 在默认配置下会被钳成
        // 31999，只给正文留 1 个 token。24576 在默认配置下留出约 7.4k 给正文，同时仍
        // 高于 xhigh，档位可区分。
        "max" => 24576,
        _ => 4096,
    }
}

// ─── OpenAI chat completions ──────────────────────────────────────────────────

fn openai_chat_body(req: &DialectRequest) -> Value {
    let mut body = json!({
        "model": req.model,
        // 【2026-12-25 修正】带 tools 时 `reasoning_content` 字段的处理分两档
        // （见 [`reasoning_field_mode`]）：DeepSeek 厂商的请求**每一条** assistant
        // 消息都必须带字段（内容恒为占位符）；其它厂商只在**本来就有**思维链的
        // 轮次上带字段。思考一律不回放（见 [`REASONING_REPLAY_PLACEHOLDER`]）。
        "messages": openai_chat_messages(&req.messages, reasoning_field_mode(req)),
        "stream": req.stream,
    });
    let obj = body.as_object_mut().unwrap();
    if !req.tools.is_empty() {
        obj.insert("tools".into(), json!(req.tools));
    }
    if let Some(t) = req.temperature {
        obj.insert("temperature".into(), json!(t));
    }
    if let Some(m) = req.max_tokens {
        // `max_tokens` is **deprecated** on chat completions and explicitly "not
        // compatible with o-series models"; `max_completion_tokens` is the
        // current field and also bounds reasoning tokens. Sending the deprecated
        // name is what makes reasoning models reject the request.
        obj.insert("max_completion_tokens".into(), json!(m));
    }
    // Reasoning effort. Sent only when the user picked a level: an explicit
    // `reasoning_effort` on a non-reasoning model is a 400 on most providers,
    // and `reasoning::selectable_codes` already returns an empty list for models
    // that have no levels to pick.
    //
    // 【原厂参数】DeepSeek speaks the OpenAI chat shape but not OpenAI's effort
    // enum: it takes `reasoning_effort` over `low/high/max` only, plus a separate
    // `thinking` toggle (which must be passed through `extra_body`, i.e. as a
    // top-level body field). Forwarding this kernel's OpenAI ladder verbatim
    // would send `medium`/`xhigh` — literals DeepSeek does not accept as distinct
    // levels — and would never turn thinking off for `none`.
    //
    // 【原厂参数】国内厂商（Qwen / GLM / 混元 / Kimi / 豆包 / 阶跃）也说 OpenAI
    // chat 形状，但它们各自只认自己的字面量子集：GLM-5.3 收到 `medium` 直接报错，
    // 混元 hy4 收到 `low` 是无效值，豆包按模型把 xhigh 折叠成 high。把 OpenAI 的
    // 七值枚举原样透传过去，用户选的最强档有一半概率在线上变成另一档。
    //
    // 折叠规则集中放在 `reasoning::chat_wire`，与档位表共用同一份厂商知识。
    // 没选档位（auto）时**一个字段都不发**：各家默认值不同（GLM-5.4 默认 max、
    // qwen4-max 默认 high、qwen-plus 默认关闭思考），注入任何东西都会改掉
    // 「跟随模型默认」的语义。
    if let Some(level) = req.thinking.as_deref() {
        if let Some(w) = crate::reasoning::chat_wire(&req.model, level) {
            if let Some(on) = w.enable_thinking {
                obj.insert("enable_thinking".into(), json!(on));
            }
            if let Some(t) = w.thinking_type {
                obj.insert("thinking".into(), json!({ "type": t }));
            }
            if let Some(e) = w.effort {
                obj.insert("reasoning_effort".into(), json!(e));
            }
        } else if effort_vendor(&req.model) == EffortVendor::DeepSeek {
            match deepseek_effort(level) {
                Some("none") => {
                    obj.insert("thinking".into(), json!({ "type": "disabled" }));
                }
                Some(effort) => {
                    obj.insert("thinking".into(), json!({ "type": "enabled" }));
                    obj.insert("reasoning_effort".into(), json!(effort));
                }
                None => {}
            }
        } else if let Some(level) = openai_reasoning_effort(Some(level)) {
            obj.insert("reasoning_effort".into(), json!(level));
        }
    }
    if req.stream {
        // Without this the final chunk carries no usage, so the context meter and
        // the compression calibrator would never see real token counts.
        obj.insert("stream_options".into(), json!({ "include_usage": true }));
    }
    body
}

/// OpenAI's reasoning-effort enum is
/// `none|minimal|low|medium|high|xhigh|max` (official `ReasoningEffort`,
/// shared by chat completions' `reasoning_effort` and Responses'
/// `reasoning.effort`). All seven values are forwarded verbatim — the previous
/// mapping clamped `xhigh`→`high` and silently dropped `max`, so a user who
/// picked "max" on a model whose ladder offers it got the provider default
/// instead (the picker showed a level that never reached the wire).
///
/// "auto"/"" mean "provider default" and are omitted entirely: an explicit
/// effort on a model without reasoning levels is a 400.
fn openai_reasoning_effort(level: Option<&str>) -> Option<&'static str> {
    match level?.to_ascii_lowercase().as_str() {
        "none" => Some("none"),
        "minimal" => Some("minimal"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" => Some("xhigh"),
        "max" => Some("max"),
        _ => None,
    }
}

/// Build the `messages` array for chat completions.
///
/// The array used to be serialised straight from `Vec<ChatMessage>`, which has
/// two consequences the official schema does not allow:
///  1. `ChatCompletionRequestToolMessage.content` is
///     `string | array of {type:"text"}` — **only** text parts are supported.
///     A tool result carrying images (read 磁盘图片) therefore serialised an
///     `image_url` part inside a tool message, which the API rejects with 400
///     ("Invalid type for 'messages[N].content...': only `text` is supported").
///     The images are moved onto a follow-up **user** message, which is the
///     documented multimodal shape and keeps the vision channel intact.
///  2. `content: null` is emitted for an assistant turn that only carries
///     `tool_calls`; that is legal, but an empty-string content on an otherwise
///     empty message is not, so empty parts are normalised away.
/// Emit one user message carrying every image deferred by the tool run that just
/// ended, then clear the queue.
///
/// The images are borrowed straight off `messages[idx]` — they are NOT cloned
/// into an intermediate `Vec<String>` first. A `read` of a disk image carries its
/// whole base64 payload there, and that payload is replayed in the history on
/// every subsequent request, so an extra copy would raise the peak memory of each
/// request body for no benefit.
fn flush_tool_images(out: &mut Vec<Value>, messages: &[ChatMessage], pending: &mut Vec<usize>) {
    if pending.is_empty() {
        return;
    }
    let mut parts = vec![json!({
        "type": "text",
        "text": "The tool output above includes the following image(s):",
    })];
    for idx in pending.drain(..) {
        if let Some(MessageContent::Parts(content_parts)) = &messages[idx].content {
            for p in content_parts {
                if let ContentPart::ImageUrl { image_url } = p {
                    parts.push(json!({
                        "type": "image_url",
                        "image_url": { "url": image_url.url },
                    }));
                }
            }
        }
    }
    out.push(json!({ "role": "user", "content": parts }));
}

/// 思考**不回放**：带 tools 的请求里，assistant 的 `reasoning_content` 内容恒为
/// 这一个空格占位符（字段在不在由 [`reasoning_field_mode`] 决定）。
///
/// 【为什么字段必须在】DeepSeek thinking mode 的硬规则：带 tools 的请求里，assistant
/// 消息缺 `reasoning_content` 直接 400（`The reasoning_content in the thinking mode
/// must be passed back to the API`），**「包括那些模型没有调用工具的轮次」**。服务端
/// 是无状态的，只能校验字段在不在。
///
/// 【为什么内容必须是占位符】把真实思维链回放给模型，等于把每一轮的思考原样堆进
/// 后续**每一个**请求的上下文：报障会话 `work-my2ulv0t`（deepseek-v4.1-flash）实测
/// 累计思考 118,977 字符，最终请求 input 148,227 / cache_read 145,920；用户截图的
/// 101,252 / 2,084（缓存 94,592）与 107,895 / 1,603（缓存 89,984）就是该会话第
/// 29、30 轮。官方文档对回放的措辞是 "should be passed back"，而协议层真正强制的
/// 只有「字段存在且非空」——中转侧早已按同一结论只补占位符
/// （`gourd-work-admin/relay/channel/deepseek/chat_reasoning.go` 的
/// `chatReasoningPlaceholder`，2026-10-28 对官方端点实测：空串被拒、空格通过）。
/// 内核此前把真实 CoT 逐字/裁剪回放，中转见到非空字段就原样透传，于是思考被真的
/// 带了过去，输入与缓存一起膨胀。
///
/// 一个空格而不是空串：官方端点拒绝空串、接受空格（见上面那条实测），所以占位符
/// 必须非空。占位符**永远不是重建出来的模型思考**，模型看到的是那一轮「没有思考」。
pub const REASONING_REPLAY_PLACEHOLDER: &str = " ";

/// 带 tools 的请求里 assistant 消息的 `reasoning_content` 字段怎么发。
///
/// 【为什么分两档】官方规则针对的是 **DeepSeek 自己的端点**，而内核的
/// [`DialectRequest`] 只有模型名、没有 base_url，无法区分「直连官方端点」与
/// 「第三方网关」。所以判据退到**厂商**（`reasoning::vendor_of`）：
///
/// * DeepSeek 厂商的请求——字段必须**每一条** assistant 都在。只给「本来就有 CoT」
///   的轮次补字段是不够的：`/agent` 直连（`react/direct.rs` 内核自己合成的
///   assistant+tool_calls）、关闭思考的轮次、网关用 `reasoning` 键的轮次、跨轮
///   历史里没有 `metadata.reasoningContent` 的行，全都会缺字段 → 官方 400。
/// * 其它厂商——**绝不凭空塞字段**。给一个 schema 里没有 `reasoning_content` 的
///   provider 多发未知字段，正是把原本正常的模型弄成 400 的路径。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReasoningFieldMode {
    /// 不带 tools：整字段剥离（官方说那一侧会被忽略）。
    Strip,
    /// 带 tools、非 DeepSeek：只有本来就有思维链的轮次带字段，内容恒为占位符。
    PlaceholderIfPresent,
    /// 带 tools + DeepSeek 厂商（思考未关）：每一条 assistant 消息都带字段。
    PlaceholderAlways,
}

/// 本请求的字段形态（见 [`ReasoningFieldMode`]）。
fn reasoning_field_mode(req: &DialectRequest) -> ReasoningFieldMode {
    if req.tools.is_empty() {
        return ReasoningFieldMode::Strip;
    }
    if crate::reasoning::vendor_of(&req.model) == crate::reasoning::Vendor::DeepSeek
        && !deepseek_thinking_disabled(&req.model, req.thinking.as_deref())
    {
        return ReasoningFieldMode::PlaceholderAlways;
    }
    ReasoningFieldMode::PlaceholderIfPresent
}

/// 本请求是否会发出「思考关闭」的控制参数。
///
/// 与 [`openai_chat_body`] 里那段发出逻辑**逐条镜像**：先问
/// `reasoning::chat_wire`（它不认识 DeepSeek，恒 `None`），再落到
/// `effort_vendor` / `deepseek_effort` 的 `none → thinking.type=disabled`。
/// 中转侧同样在 `thinking.type=disabled` 时直接放行、不补占位符
/// （`FinalizeChatRequest`）：思考关掉就没有 thinking mode 要满足。
fn deepseek_thinking_disabled(model: &str, level: Option<&str>) -> bool {
    let Some(level) = level else {
        // 没选档位 = 跟随模型默认；DeepSeek 默认开思考。
        return false;
    };
    if let Some(w) = crate::reasoning::chat_wire(model, level) {
        return w.thinking_type == Some("disabled") || w.enable_thinking == Some(false);
    }
    if effort_vendor(model) == EffortVendor::DeepSeek {
        return deepseek_effort(level) == Some("none");
    }
    false
}

fn openai_chat_messages(messages: &[ChatMessage], mode: ReasoningFieldMode) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    // Indices of the tool messages in the **current contiguous run** that carry
    // images. Flushed only once that run ends — see the contract note above.
    let mut pending_images: Vec<usize> = Vec::new();
    for (i, m) in messages.iter().enumerate() {
        match m.role {
            Role::Tool => {
                let has_images = m.content.as_ref().map(|c| c.has_images()).unwrap_or(false);
                let mut tool_msg = json!({
                    "role": "tool",
                    "tool_call_id": m.tool_call_id.clone().unwrap_or_default(),
                    "content": m.content_text(),
                });
                if let Some(name) = &m.name {
                    tool_msg["name"] = json!(name);
                }
                out.push(tool_msg);
                if has_images {
                    pending_images.push(i);
                }
            }
            _ => {
                // The tool run is over: its images must land **before** this
                // message, never between two tool results.
                flush_tool_images(&mut out, messages, &mut pending_images);
                let mut msg = serde_json::to_value(m).unwrap_or(Value::Null);
                // 改写与剥离都在序列化后的 `Value` 上做，而不是先 clone `ChatMessage`
                // 再置 None：工具消息里的磁盘图片 base64 会被整段重放，克隆一次等于把
                // 每次请求的峰值内存翻倍。历史里的原文与显示层都不受影响。
                if let Some(obj) = msg.as_object_mut() {
                    let is_assistant = m.role == Role::Assistant;
                    match mode {
                        // 不带 tools：官方说那一侧会被忽略；OpenAI 生态里严格按 schema
                        // 校验的网关会把 assistant 上的未知字段判 400，剥掉是零风险那一侧。
                        ReasoningFieldMode::Strip => {
                            obj.remove("reasoning_content");
                        }
                        // DeepSeek + 带 tools：字段必须每一条 assistant 都在。缺字段与
                        // 空串都直接 400，这两种形态一律改成占位符。
                        ReasoningFieldMode::PlaceholderAlways if is_assistant => {
                            obj.insert(
                                "reasoning_content".into(),
                                json!(REASONING_REPLAY_PLACEHOLDER),
                            );
                        }
                        // 与 `PlaceholderAlways` 同一口径：**只动 assistant**。
                        // user / system 行上的同名字段只可能来自外部快照，改写它等于
                        // 凭空改一条不是模型产出的消息。
                        ReasoningFieldMode::PlaceholderIfPresent if is_assistant => {
                            match obj.get("reasoning_content").map(|v| v.as_str()) {
                                // 只替换**本来就有**思维链的轮次：上游没产出过 CoT 的
                                // 模型，wire 上逐字节零变化（绝不凭空塞一个字段）。
                                Some(Some(s)) if !s.is_empty() => {
                                    obj.insert(
                                        "reasoning_content".into(),
                                        json!(REASONING_REPLAY_PLACEHOLDER),
                                    );
                                }
                                // 空串按「没有」处理：官方端点拒空串，而构造器与重建侧
                                // 本来就过滤空串，wire 层再兜一次（外部快照可能带空串）。
                                Some(Some(_)) => {
                                    obj.remove("reasoning_content");
                                }
                                // 字段缺失 / 非字符串：不动，wire 逐字节零变化。
                                _ => {}
                            }
                        }
                        // 非 assistant（user / system）一律原样通过。
                        ReasoningFieldMode::PlaceholderAlways
                        | ReasoningFieldMode::PlaceholderIfPresent => {}
                    }
                    // 【Gemini 专有字段不得外泄】这一条消息是 `to_value(m)` 整体序列化
                    // 的，所以 `ToolCall::thought_signature` 会跟着 `tool_calls` 一起
                    // 落到 OpenAI chat 的 wire 上——那是 Gemini 的 part 级协议状态，
                    // OpenAI 生态里严格按 schema 校验的网关会把未知字段判 400。
                    // 剥掉它（Responses / Anthropic / Gemini 手工构建，本来就不带）。
                    if let Some(calls) = obj.get_mut("tool_calls").and_then(|v| v.as_array_mut()) {
                        for call in calls {
                            if let Some(c) = call.as_object_mut() {
                                c.remove("thought_signature");
                            }
                        }
                    }
                }
                out.push(msg);
            }
        }
    }
    flush_tool_images(&mut out, messages, &mut pending_images);
    out
}

// ─── OpenAI Responses ─────────────────────────────────────────────────────────

/// Responses uses a flat tool shape (`{type,name,description,parameters}`) rather
/// than chat completions' `{type,function:{…}}` nesting.
///
/// Official `FunctionToolParam` requires only `name` + `type`; `description`,
/// `parameters` and `strict` are optional, and `parameters` is nullable. So:
///   * an empty description is **omitted** rather than sent as `""` (some
///     gateways reject an empty description with 400);
///   * `strict: false` is stated explicitly. Official Responses semantics:
///     "If omitted, Responses attempts to use strict validation when the schema
///     is compatible, and falls back to non-strict validation otherwise."
///     Leaving it out therefore makes the *server* silently upgrade our tool
///     schemas to strict mode, which rejects any schema it cannot express
///     (e.g. `additionalProperties`, optional fields) — a 400 on every request.
///     These schemas come from MCP servers and are not strict-compatible.
fn responses_tool(def: &ToolDefinition) -> Value {
    let mut tool = json!({
        "type": "function",
        "name": def.function.name,
        "parameters": def.function.parameters,
        "strict": false,
    });
    if !def.function.description.is_empty() {
        tool["description"] = json!(def.function.description);
    }
    tool
}

fn openai_responses_body(req: &DialectRequest) -> Value {
    // The system prompt becomes `instructions`, not an input item.
    let mut instructions = String::new();
    let mut input: Vec<Value> = Vec::new();
    for m in req.messages.iter() {
        match m.role {
            Role::System => {
                if !instructions.is_empty() {
                    instructions.push('\n');
                }
                instructions.push_str(&m.content_text());
            }
            Role::User => input.push(responses_user_item(m)),
            Role::Assistant => {
                if let Some(calls) = &m.tool_calls {
                    for c in calls {
                        // `arguments` is a JSON **string** on the wire, in BOTH
                        // chat completions and Responses
                        // (`FunctionToolCall.arguments: type: string`, required).
                        // This used to send the *parsed object*, and the API
                        // answered 400: "Invalid type for 'input[N].arguments':
                        // expected a string, but got an object instead."
                        //
                        // The string is forwarded **verbatim** (never re-encoded
                        // from a parsed value): re-encoding would silently
                        // normalise a model's own argument bytes, and an
                        // unparseable payload (the model is not guaranteed to
                        // emit valid JSON) must still be transmitted as-is
                        // rather than replaced by `{}` — dropping the arguments
                        // would turn a recoverable call into a wrong one.
                        // An empty string is the wire form of "no arguments".
                        let args = if c.function.arguments.is_empty() {
                            "{}"
                        } else {
                            c.function.arguments.as_str()
                        };
                        input.push(json!({
                            "type": "function_call",
                            "call_id": c.id,
                            "name": c.function.name,
                            "arguments": args,
                        }));
                    }
                }
                let text = m.content_text();
                if !text.is_empty() {
                    // An assistant turn replayed as input is an
                    // `EasyInputMessage` (`role` + `content`); an
                    // `output_text` content part is only legal on a
                    // `ResponseOutputMessage`, which additionally **requires**
                    // `id` and `status` and which we do not carry. So the
                    // replayed turn must use `input_text` — `output_text`
                    // without `id`/`status` is a 400.
                    input.push(json!({
                        "role": "assistant",
                        "type": "message",
                        "content": [{ "type": "input_text", "text": text }],
                    }));
                }
            }
            Role::Tool => {
                // `FunctionCallOutputItemParam.output` is
                // `oneOf: [string, array of InputText/InputImage/InputFile]`.
                // The text branch must therefore stay a **string**: the old code
                // ran `serde_json::from_str` over the observation and sent the
                // parsed value, so any tool result that happened to be valid
                // JSON (an object, an array, a bare number/boolean) was
                // transmitted as a JSON object and rejected with 400. The raw
                // text is what the tool actually produced and what the spec
                // asks for.
                //
                // 视觉通道：工具消息携带图片（read 磁盘图片）时，走 content parts
                // 数组分支，图片以 input_image 形式携带（该分支要求每个 part 都是
                // InputText/InputImage/InputFile，所以文本 part 用 input_text）。
                let output: Value = match m.content.as_ref() {
                    Some(MessageContent::Parts(parts))
                        if parts
                            .iter()
                            .any(|p| matches!(p, ContentPart::ImageUrl { .. })) =>
                    {
                        let items: Vec<Value> = parts
                            .iter()
                            .filter_map(|p| match p {
                                ContentPart::Text { text } => {
                                    if text.is_empty() {
                                        None
                                    } else {
                                        Some(json!({ "type": "input_text", "text": text }))
                                    }
                                }
                                ContentPart::ImageUrl { image_url } => {
                                    Some(json!({
                                        "type": "input_image",
                                        "image_url": image_url.url,
                                        // `detail` is required on `InputImageContent`
                                        // and defaults to `auto` server-side; send it
                                        // explicitly so proxies that validate the
                                        // required list do not 400.
                                        "detail": "auto",
                                    }))
                                }
                            })
                            .collect();
                        Value::Array(items)
                    }
                    _ => Value::String(m.content_text()),
                };
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": m.tool_call_id.clone().unwrap_or_default(),
                    "output": output,
                }));
            }
        }
    }

    // 【2026-12-25 · DeepSeek Responses 占位符】在**已构建好的 wire `input`** 上补，
    // 而不是按消息位置猜——中转 `normalizeResponsesReasoningReplay` 也是在 `input`
    // 数组上按「一组连续 step item」分组，两侧同一份语义，结果逐条一致
    // （见 [`insert_responses_reasoning_placeholders`] 的三处偏差说明）。
    if responses_deepseek_reasoning_placeholder_needed(req) {
        insert_responses_reasoning_placeholders(&mut input);
    }

    let mut body = json!({
        "model": req.model,
        "input": input,
        "stream": req.stream,
    });
    let obj = body.as_object_mut().unwrap();
    if !instructions.is_empty() {
        obj.insert("instructions".into(), json!(instructions));
    }
    if !req.tools.is_empty() {
        obj.insert(
            "tools".into(),
            json!(req.tools.iter().map(responses_tool).collect::<Vec<_>>()),
        );
    }
    if let Some(t) = req.temperature {
        obj.insert("temperature".into(), json!(t));
    }
    if let Some(m) = req.max_tokens {
        obj.insert("max_output_tokens".into(), json!(m));
    }
    // 【原厂参数】On the Responses API DeepSeek uses `reasoning.effort` over
    // `none/low/high/max`, where `none` disables thinking mode — the same folded
    // vocabulary as its chat shape, not OpenAI's seven-value enum.
    //
    // 国内厂商的 Responses 端点同样只认自己的词表（Qwen 官方：建议改用
    // `reasoning.effort`；混元：`none` / `no_think` 关闭推理），因此与 chat 共用
    // 同一张折叠表，只换字段名。
    if let Some(level) = req.thinking.as_deref() {
        if crate::reasoning::is_domestic(&req.model)
            || crate::reasoning::vendor_of(&req.model) == crate::reasoning::Vendor::Grok
        {
            // Grok 与国内厂商一样只认自己的词表，且初代 grok-4 传了
            // reasoning.effort 直接 400。responses_effort 对它返回 None，
            // 这里必须拦在 OpenAI 七值透传之前，否则「选了档」就会发出去。
            if let Some(effort) = crate::reasoning::responses_effort(&req.model, level) {
                obj.insert("reasoning".into(), json!({ "effort": effort }));
            }
        } else if effort_vendor(&req.model) == EffortVendor::DeepSeek {
            if let Some(effort) = deepseek_effort(level) {
                obj.insert("reasoning".into(), json!({ "effort": effort }));
            }
        } else if let Some(level) = openai_reasoning_effort(Some(level)) {
            obj.insert("reasoning".into(), json!({ "effort": level }));
        }
    }
    body
}

/// DeepSeek 的 Responses 端点要求「工具步骤之前必须有一条明文 reasoning item，含工具
/// 结果之后恢复的那一步」（缺了即 400，2026-10-28 对官方端点实测），但内容只校验非空。
/// 内核要不要自己发这条占位符？
///
/// * 只对 DeepSeek 厂商生效（`DialectRequest` 没有 base_url，判据只能退到厂商名，
///   与 chat 路径的 `reasoning_field_mode` 同一取舍）；
/// * 思考关掉（`reasoning.effort=none`）就不发——那时没有 thinking mode 要满足，
///   中转 `FinalizeResponsesBody` 同样直接放行。判据与本函数末尾发出 `reasoning` 字段
///   的那段**逐条镜像**：`deepseek_effort(level) == Some("none")` 正是 wire 上
///   `reasoning.effort == "none"` 的充要条件。
fn responses_deepseek_reasoning_placeholder_needed(req: &DialectRequest) -> bool {
    if effort_vendor(&req.model) != EffortVendor::DeepSeek {
        return false;
    }
    deepseek_effort(req.thinking.as_deref().unwrap_or("")) != Some("none")
}

/// 单空格占位符 item，形状与中转 `normalizeResponsesReasoningReplay` 的 placeholder
/// 逐字一致（`{"type":"reasoning","summary":[],"content":[{"type":"reasoning_text",
/// "text":" "}]}`）。占位符**永远不是重建出来的模型思考**。
fn responses_reasoning_placeholder_item() -> Value {
    json!({
        "type": "reasoning",
        "summary": [],
        "content": [{
            "type": "reasoning_text",
            "text": REASONING_REPLAY_PLACEHOLDER,
        }],
    })
}

/// 在已构建好的 wire `input` 上补 reasoning 占位符，**分组语义与中转
/// `normalizeResponsesReasoningReplay` 逐条一致**：
///
/// * 一个「组」= 极大的一段连续 step item（`function_call` / `custom_tool_call` /
///   assistant `message`）。任何其它 item（user 消息、`function_call_output`）都断组。
/// * 组需要 reasoning 当且仅当：组里有工具调用，**或**（紧邻的前一个非 step item 是
///   工具结果 **且** 组里有 assistant 正文）。
/// * 需要时在**组首**放一条占位符，一条组只放一条。
/// * `after_tool` 只由紧邻的前一个非 step item 决定，组结束后清零。
///
/// 【为什么必须在 wire 上做，不能按消息位置猜】内核按消息猜会与中转分叉，三种真实
/// 偏差：① 空 assistant 轮（无正文、无工具调用）不产生任何 item，按消息补会留下一个
/// 孤立 reasoning item；② 连续 assistant 轮同属一组，按消息会补出两条（官方只认组首
/// 一条）；③ `Role::System` 只进 `instructions`、不产生 item，它**不隔断**工具结果与
/// 恢复轮——按消息把它当隔断会漏补，直连官方即 400。
///
/// 【为什么不会有重复】本构建器从不发 reasoning item（`ChatMessage::reasoning_content`
/// 根本不进这个 body），所以没有「已有的那条要挪到组首 / 其余丢弃」的活可干；一旦将来
/// 有路径往这里加 reasoning item，`debug_assert!` 会在测试里炸出来，而不是线上悄悄发出
/// 一个中转会丢弃、官方会拒的重复 item。
///
/// item 一律**移动**（`mem::take` + `append`）而不是克隆：工具结果里可能带着整张磁盘
/// 图片的 base64，克隆一次等于把每次请求的峰值内存翻倍。
fn insert_responses_reasoning_placeholders(items: &mut Vec<Value>) {
    fn flush_group(
        out: &mut Vec<Value>,
        group: &mut Vec<Value>,
        has_call: &mut bool,
        has_message: &mut bool,
        after_tool: &mut bool,
    ) {
        if group.is_empty() {
            return;
        }
        if *has_call || (*after_tool && *has_message) {
            out.push(responses_reasoning_placeholder_item());
        }
        out.append(group);
        *has_call = false;
        *has_message = false;
        *after_tool = false;
    }

    let mut out: Vec<Value> = Vec::new();
    let mut group: Vec<Value> = Vec::new();
    let mut has_call = false;
    let mut has_message = false;
    let mut after_tool = false;
    for item in std::mem::take(items) {
        let kind = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let role = item.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let is_call = kind == "function_call" || kind == "custom_tool_call";
        let is_assistant_message = (kind == "message" || kind.is_empty()) && role == "assistant";
        if is_call || is_assistant_message {
            has_call |= is_call;
            has_message |= is_assistant_message;
            group.push(item);
            continue;
        }
        debug_assert!(
            kind != "reasoning",
            "本构建器不得自行发 reasoning item：重复的 reasoning 会被中转丢弃、被官方拒绝，\
             必须同步扩展 insert_responses_reasoning_placeholders 的分组逻辑"
        );
        flush_group(
            &mut out,
            &mut group,
            &mut has_call,
            &mut has_message,
            &mut after_tool,
        );
        after_tool = kind == "function_call_output" || kind == "custom_tool_call_output";
        out.push(item);
    }
    flush_group(
        &mut out,
        &mut group,
        &mut has_call,
        &mut has_message,
        &mut after_tool,
    );
    *items = out;
}

/// A user turn as a Responses input item.
///
/// Content parts must be `input_text` / `input_image`, **not** the `output_text`
/// the server returns: Java's `OpenaiResponsesRequestBuilder` documents that
/// sending `output_text` back out is a hard 400.
fn responses_user_item(m: &ChatMessage) -> Value {
    match &m.content {
        Some(MessageContent::Parts(parts)) => {
            let content: Vec<Value> = parts
                .iter()
                .map(|p| match p {
                    ContentPart::Text { text } => json!({ "type": "input_text", "text": text }),
                    ContentPart::ImageUrl { image_url } => {
                        json!({
                            "type": "input_image",
                            "image_url": image_url.url,
                            "detail": "auto",
                        })
                    }
                })
                .collect();
            json!({ "role": "user", "type": "message", "content": content })
        }
        _ => json!({
            "role": "user",
            "type": "message",
            "content": [{ "type": "input_text", "text": m.content_text() }],
        }),
    }
}

// ─── Anthropic Messages ───────────────────────────────────────────────────────

fn anthropic_tool(def: &ToolDefinition) -> Value {
    json!({
        "name": def.function.name,
        "description": def.function.description,
        "input_schema": def.function.parameters,
    })
}

/// Normalise an Anthropic `content` value into a block array.
///
/// `content` is either a bare string (plain text) or an array of blocks, and a
/// merge needs both in the same shape. Keeping the *unmerged* path emitting the
/// original shape is deliberate: it means the wire bytes for an ordinary
/// alternating conversation are unchanged, and only the previously-broken
/// sequence is reformatted.
fn anthropic_blocks(content: &Value) -> Vec<Value> {
    match content {
        Value::Array(items) => items.clone(),
        Value::String(text) => vec![json!({ "type": "text", "text": text })],
        other => vec![json!({ "type": "text", "text": other.to_string() })],
    }
}

/// Append `content` as a `role` turn, folding it into the previous turn when that
/// one already carries the same role.
///
/// WHY THIS EXISTS: nothing in this kernel guarantees the history alternates.
/// Plain `ChatMessage::user(...)` messages are pushed by TODO resume calibration
/// (server/mod.rs), by drained interjections/steer and by the auto-rethink and
/// loop reminders (react/mod.rs), and a user turn can also follow a *tool* turn
/// (tool results are themselves a user turn here). Anthropic answers two
/// consecutive same-role turns with
/// `400 messages: roles must alternate between "user" and "assistant"`, and
/// Gemini rejects the equivalent `contents` sequence — so the merge belongs at
/// the protocol boundary, where every injection path is covered, rather than at
/// each call site.
///
/// The order inside a merged turn is not cosmetic: `tool_result` blocks must come
/// first, because they pair with the `tool_use` in the assistant turn above. A
/// text turn merged *after* a tool result keeps the result first; a text turn
/// merged *before* one gets reordered. A stable partition expresses both.
fn push_turn(messages: &mut Vec<Value>, role: &str, content: Value) {
    if let Some(last) = messages.last_mut() {
        if last.get("role").and_then(|r| r.as_str()) == Some(role) {
            let existing = anthropic_blocks(last.get("content").unwrap_or(&Value::Null));
            let mut blocks: Vec<Value> = existing
                .into_iter()
                .chain(anthropic_blocks(&content))
                .collect();
            let (mut results, mut rest): (Vec<Value>, Vec<Value>) = blocks
                .iter()
                .cloned()
                .partition(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_result"));
            blocks.clear();
            blocks.append(&mut results);
            blocks.append(&mut rest);
            last["content"] = Value::Array(blocks);
            return;
        }
    }
    messages.push(json!({ "role": role, "content": content }));
}

/// Anthropic content block for a message.
///
/// Empty text parts are dropped: Anthropic rejects a `text` block whose text is
/// empty ("text content blocks must contain non-whitespace text"), and an
/// image-only user message (`user_with_images("", urls)` — the shape the send
/// path builds when the user attaches pictures without typing anything) is
/// exactly that. A gateway in front of Anthropic reports the same rejection as
/// the generic MiniMax MaaS `400001 invalid_request_error`.
fn anthropic_content(m: &ChatMessage) -> Value {
    match &m.content {
        Some(MessageContent::Parts(parts)) => {
            let blocks: Vec<Value> = parts
                .iter()
                .filter_map(|p| match p {
                    ContentPart::Text { text } => {
                        if text.trim().is_empty() {
                            None
                        } else {
                            Some(json!({ "type": "text", "text": text }))
                        }
                    }
                    ContentPart::ImageUrl { image_url } => Some(anthropic_image(&image_url.url)),
                })
                .collect();
            if blocks.is_empty() {
                json!(m.content_text())
            } else {
                json!(blocks)
            }
        }
        _ => json!(m.content_text()),
    }
}

/// Split a `data:<mime>;base64,<payload>` URL into Anthropic's source object.
///
/// Anthropic does not accept data URLs; it wants the media type and the raw
/// base64 separately. A remote URL goes through the `url` source type instead.
fn anthropic_image(url: &str) -> Value {
    if let Some(rest) = url.strip_prefix("data:") {
        let (meta, payload) = rest.split_once(',').unwrap_or((rest, ""));
        let media_type = meta.split(';').next().unwrap_or("image/png");
        return json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": media_type,
                "data": payload,
            }
        });
    }
    json!({ "type": "image", "source": { "type": "url", "url": url } })
}

fn anthropic_body(req: &DialectRequest) -> Value {
    let mut system_parts: Vec<String> = Vec::new();
    let mut messages: Vec<Value> = Vec::new();

    for m in &req.messages {
        match m.role {
            // Anthropic has no system *role*: it is a top-level string.
            Role::System => system_parts.push(m.content_text()),
            Role::User => push_turn(&mut messages, "user", anthropic_content(m)),
            Role::Assistant => {
                let mut blocks: Vec<Value> = Vec::new();
                let text = m.content_text();
                if !text.is_empty() {
                    blocks.push(json!({ "type": "text", "text": text }));
                }
                if let Some(calls) = &m.tool_calls {
                    for c in calls {
                        let input: Value = serde_json::from_str(&c.function.arguments)
                            .unwrap_or_else(|_| json!({}));
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": c.id,
                            "name": c.function.name,
                            "input": input,
                        }));
                    }
                }
                // An assistant turn with neither text nor tool use is invalid;
                // Anthropic rejects an empty content array. The filler must be
                // **non-whitespace**: Anthropic rejects a `text` block whose text
                // is empty or blank ("text content blocks must contain
                // non-whitespace text"), and a gateway in front of it reports that
                // as the generic MiniMax MaaS `400001 invalid_request_error`.
                //
                // This turn is reachable in practice: a round whose whole output
                // was `reasoning_content` (a long-thinking model that burned its
                // budget thinking and emitted no answer) produces an assistant
                // message with `content: None` and no tool calls.
                if blocks.is_empty() {
                    blocks.push(json!({
                        "type": "text",
                        "text": ANTHROPIC_EMPTY_ASSISTANT_FILLER,
                    }));
                }
                push_turn(&mut messages, "assistant", Value::Array(blocks));
            }
            Role::Tool => {
                // Tool results are a *user* turn carrying `tool_result` blocks.
                // Consecutive tool results must be merged into one user message:
                // Anthropic rejects two user turns in a row.
                //
                // Vision: when the tool message carries image parts (read on a
                // disk image), the images are emitted as **sibling** image blocks
                // of the same user turn, right after the `tool_result` block —
                // never nested inside `tool_result.content`.
                //
                // WHY NOT NESTED: Anthropic itself documents image blocks inside
                // `tool_result.content`, but that is the *loosest* part of the
                // schema and the one every Anthropic-compatible gateway
                // reimplements. MiniMax's MaaS (reached through an
                // Anthropic-protocol relay) rejects the nested form outright:
                // `400001 invalid_request_error "the request was rejected by an
                // internal MaaS component"`, observed on every turn that
                // followed a `read` of an image. The sibling form is accepted by
                // both the official API and the gateways, and keeps the vision
                // channel intact.
                //
                // Ordering is load-bearing: `tool_result` must stay first so it
                // still pairs with the `tool_use` in the assistant turn above
                // (`push_turn` re-applies that partition when merging).
                let mut blocks: Vec<Value> = Vec::new();
                let text = m.content_text();
                // `tool_result.content` is text-only here, so it is always the
                // plain string form — the shape every gateway accepts.
                blocks.push(json!({
                    "type": "tool_result",
                    "tool_use_id": m.tool_call_id.clone().unwrap_or_default(),
                    "content": text,
                }));
                if let Some(MessageContent::Parts(parts)) = m.content.as_ref() {
                    for p in parts {
                        if let ContentPart::ImageUrl { image_url } = p {
                            blocks.push(anthropic_image(&image_url.url));
                        }
                    }
                }
                // Tool results are a user turn, so they go through the same merge.
                // The hand-rolled version this replaces appended to the end of an
                // existing block array (putting a `tool_result` *after* text, which
                // breaks the pairing contract) and silently gave up when the previous
                // turn held a bare string rather than an array — which is exactly how
                // two consecutive user turns survived to the wire.
                push_turn(&mut messages, "user", Value::Array(blocks));
            }
        }
    }

    let max_tokens = req.max_tokens.unwrap_or(ANTHROPIC_DEFAULT_MAX_TOKENS);
    let mut body = json!({
        "model": req.model,
        "messages": messages,
        "max_tokens": max_tokens,
        "stream": req.stream,
    });
    let obj = body.as_object_mut().unwrap();
    let system = system_parts.join("\n\n");
    if !system.trim().is_empty() {
        obj.insert("system".into(), json!(system));
    }
    if !req.tools.is_empty() {
        obj.insert(
            "tools".into(),
            json!(req.tools.iter().map(anthropic_tool).collect::<Vec<_>>()),
        );
    }
    let mode = anthropic_thinking_mode(&req.model);
    if let Some(t) = req.temperature {
        // Anthropic rejects `temperature` together with extended thinking on the
        // legacy models, and rejects it on EVERY request to Claude 4.7+/5.x
        // regardless of thinking ("non-default temperature, top_p, or top_k
        // values return a 400 error on every request"). So on adaptive models
        // the field is dropped unconditionally — the old `req.thinking.is_none()`
        // test let it through on the default-depth path, which 400s.
        //
        // 【原厂参数】MiniMax pins temperature to 1 on its own models, so it is
        // never sent. DeepSeek supports it only with thinking OFF: its thinking
        // mode "does not support the temperature ... parameters" (accepted but
        // without effect), while MiniMax documents [0, 2] for DeepSeek-Flash when
        // thinking is off. Sending it while thinking is on would therefore be a
        // no-op at best.
        let temperature_allowed = match mode {
            AnthropicThinkingMode::BudgetTokens => req.thinking.is_none(),
            AnthropicThinkingMode::DeepSeekEffort => {
                deepseek_effort(req.thinking.as_deref().unwrap_or("")) == Some("none")
            }
            AnthropicThinkingMode::Adaptive
            | AnthropicThinkingMode::MiniMaxEffort
            | AnthropicThinkingMode::VendorWire
            | AnthropicThinkingMode::Omit => false,
        };
        if temperature_allowed {
            obj.insert("temperature".into(), json!(t));
        }
    }
    if let Some(level) = &req.thinking {
        match mode {
            AnthropicThinkingMode::Adaptive => {
                // `type:"enabled"` is a 400 from Claude 4.7 onwards.
                //
                // `display:"summarized"` is not cosmetic: the default on Claude
                // 4.7+/5.x is "omitted", which returns thinking blocks with an
                // EMPTY `thinking` field. This kernel streams thinking to the UI
                // as reasoning, so without it every reasoning card on a modern
                // Claude would be blank while still being billed in full.
                obj.insert(
                    "thinking".into(),
                    json!({ "type": "adaptive", "display": "summarized" }),
                );
                // Depth is steered by effort, not a token budget. An unknown
                // level omits the field and lets the model default.
                if let Some(effort) = anthropic_effort(level) {
                    obj.insert("output_config".into(), json!({ "effort": effort }));
                }
            }
            AnthropicThinkingMode::BudgetTokens => {
                let budget = anthropic_thinking_budget(level);
                // The budget must be strictly below max_tokens, and Anthropic's
                // floor is 1024 — so the clamp is only satisfiable when
                // max_tokens > 1024. The old `.max(1024)` produced
                // `budget == max_tokens` for any max_tokens <= 1024, which the
                // API rejects outright ("budget_tokens must be less than
                // max_tokens"). In that case extended thinking is simply not
                // available, so the field is omitted rather than sent invalid.
                let ceiling = max_tokens.saturating_sub(1);
                if budget.min(ceiling) >= 1024 {
                    obj.insert(
                        "thinking".into(),
                        json!({ "type": "enabled", "budget_tokens": budget.min(ceiling) }),
                    );
                }
            }
            AnthropicThinkingMode::MiniMaxEffort => {
                // 【原厂参数】MiniMax-M4/M4-Highspeed/M3.1-Flash require adaptive
                // thinking — `type:"disabled"` is a hard 2013, and `budget_tokens`
                // is not part of their schema at all. Depth is `output_config.effort`
                // (low/medium/high/xhigh/max, default max).
                //
                // This is the bug the user hit: MiniMax used to fall through to
                // `claude_version` → BudgetTokens, and `anthropic_thinking_budget`
                // has no `max` arm so it collapsed to 4096 — the same value as
                // medium. Picking the top level literally sent medium.
                //
                // `none`/unknown levels must emit **nothing at all**: MiniMax has no
                // way to turn thinking off (`disabled` is the 2013 above), so the
                // honest translation of "off" is "do not steer it" — the vendor
                // default (adaptive @ effort max) applies. An unconditional
                // `thinking:{type:"adaptive"}` here used to override that default
                // even for `none`, which is exactly what the 2013 guard exists to
                // avoid.
                if let Some(effort) = minimax_effort(level) {
                    obj.insert("thinking".into(), json!({ "type": "adaptive" }));
                    obj.insert("output_config".into(), json!({ "effort": effort }));
                }
            }
            AnthropicThinkingMode::DeepSeekEffort => {
                // 【原厂参数】DeepSeek's Anthropic-format toggle is
                // `thinking.type` enabled/disabled, and depth is
                // `output_config.effort` over `none/low/high/max`.
                //
                // `none` means thinking OFF, not "minimum effort": DeepSeek
                // documents it as the toggle that disables thinking mode, and
                // sends `type:"disabled"` with no `output_config` rather than an
                // effort literal.
                match deepseek_effort(level) {
                    Some("none") => {
                        obj.insert("thinking".into(), json!({ "type": "disabled" }));
                    }
                    Some(effort) => {
                        obj.insert("thinking".into(), json!({ "type": "enabled" }));
                        obj.insert("output_config".into(), json!({ "effort": effort }));
                    }
                    None => {}
                }
            }
            AnthropicThinkingMode::VendorWire => {
                // 国内厂商的 Anthropic 兼容端点：字段组合逐家不同，全部由
                // `reasoning::anthropic_wire` 决定（Qwen/混元/豆包是
                // thinking.type + output_config.effort；Kimi 与阶跃只有
                // output_config.effort，schema 里根本没有 thinking）。
                //
                // 返回 None 的厂商（文心的 Anthropic 端点）什么都不发：
                // 凭空发 `budget_tokens` 正是 MiniMax 那起报障的形态。
                if let Some(w) = crate::reasoning::anthropic_wire(&req.model, level) {
                    if let Some(t) = w.thinking_type {
                        obj.insert("thinking".into(), json!({ "type": t }));
                    }
                    if let Some(e) = w.effort {
                        obj.insert("output_config".into(), json!({ "effort": e }));
                    }
                }
            }
            AnthropicThinkingMode::Omit => {
                // MiniMax-M3 ignores effort entirely and the kernel has no
                // documented thinking toggle to send it here; emitting an invented
                // field would be worse than emitting nothing.
            }
        }
    } else {
        match mode {
            AnthropicThinkingMode::Adaptive => {
                // No level picked → "follow the model default". On adaptive models
                // that is NOT the same as omitting `thinking`: without the field,
                // Claude 4.7/4.8/4.6 answer with thinking **off** entirely. Sending
                // `{"type":"adaptive"}` keeps the model's own default behaviour,
                // which is what "auto" has always meant in this kernel. `display` is
                // set for the same reason as above.
                obj.insert(
                    "thinking".into(),
                    json!({ "type": "adaptive", "display": "summarized" }),
                );
            }
            AnthropicThinkingMode::MiniMaxEffort => {
                // 【原厂参数】MiniMax's default is thinking ON at effort `max`, so
                // "auto" must send nothing at all: an explicit `adaptive` here
                // would be equivalent, but omitting keeps the vendor default
                // (effort max) authoritative instead of this kernel guessing.
            }
            AnthropicThinkingMode::DeepSeekEffort => {
                // 【原厂参数】DeepSeek defaults to thinking enabled at effort
                // `high`; omitting both fields yields exactly that.
            }
            AnthropicThinkingMode::VendorWire => {
                // 国内厂商的 Anthropic 兼容端点各家默认值不同（GLM-5.4 默认 max、
                // qwen4-max 默认 high、Qwen3 默认关闭），"auto" 必须一个字段都不发，
                // 让原厂默认生效——注入任何东西都是在替用户猜。
            }
            AnthropicThinkingMode::BudgetTokens | AnthropicThinkingMode::Omit => {}
        }
    }
    body
}

// ─── Gemini ───────────────────────────────────────────────────────────────────

/// Append a Gemini `contents` entry, folding it into the previous entry when
/// that one already carries the same role.
///
/// Same contract as `push_turn` for Anthropic: Gemini rejects consecutive
/// same-role entries (`Please ensure that multiturn requests alternate between
/// user and model`), and this kernel does push adjacent user turns — calibration
/// and interjection text follow the user's own message, and a `functionResponse`
/// entry is itself emitted with role `user`. Parts are concatenated, which keeps
/// every text and every function response, so merging loses nothing.
fn push_gemini_turn(contents: &mut Vec<Value>, role: &str, parts: Vec<Value>) {
    if let Some(last) = contents.last_mut() {
        if last.get("role").and_then(|r| r.as_str()) == Some(role) {
            if let Some(arr) = last.get_mut("parts").and_then(|p| p.as_array_mut()) {
                arr.extend(parts);
                return;
            }
        }
    }
    contents.push(json!({ "role": role, "parts": parts }));
}

/// Google's documented sentinel for a `functionCall` part that carries no real
/// thought signature — history produced by another model, a lossy persistence
/// layer, or a call this kernel synthesised. Gemini skips signature validation
/// for that part instead of answering 400.
/// <https://ai.google.dev/gemini-api/docs/thought-signatures>
///
/// Used by the Vercel AI SDK, gemini-cli and Cloudflare agents for exactly the
/// same case. It is a **last resort**: Google warns it costs some model
/// performance, so a real signature is always preferred and never replaced.
const GEMINI_SKIP_THOUGHT_SIGNATURE: &str = "skip_thought_signature_validator";

/// Whether this model **enforces** `thoughtSignature` on replayed
/// `functionCall` parts (Gemini 3 and later).
///
/// Gemini 2.x emits signatures but treats them as optional — omitting one only
/// degrades quality — so those requests must stay byte-identical and get no
/// injected field. Gemini 3+ answers a hard 400, which is what this guard is
/// for. Unknown / version-less aliases resolve to `false`: injecting a sentinel
/// into a model that does not need one is an unrequested protocol change.
fn gemini_enforces_thought_signature(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    if !m.contains("gemini") && !m.contains("nano-banana") {
        return false;
    }
    // `gemini-robotics-er-2` is a Gemini 3-generation model despite the `-2`
    // suffix; same correction as `reasoning::gemini_thinking`.
    if m.contains("gemini-robotics-er-2") {
        return true;
    }
    // 【无版本号别名】`gemini-helium` 的 id 里没有任何数字段，`id_version` 返回
    // `None`，于是此前落到下面的 `unwrap_or(false)` —— **带无签名历史的请求必然
    // 400**，而这正是上一轮 400 修复在这两个型号上的漏网。判据与
    // `reasoning::gemini_thinking` 同源（同一份 admin relaykit 能力表把
    // `gemini-helium` 归为 Gemini 4 的 thinkingLevel 家族）。
    if m.contains("gemini-helium") {
        return true;
    }
    crate::reasoning::id_version(&m)
        .map(|(major, _)| major >= 3)
        .unwrap_or(false)
}

/// Whether this model accepts a `generationConfig.thinkingConfig` at all.
///
/// 【原厂参数】`includeThoughts` 是 `thinkingConfig` 的**子字段**，不是独立字段：
/// 给一个不接受 thinkingConfig 的模型发 `thinkingConfig:{includeThoughts:true}`
/// 就是一次凭空发明的协议改动。判据取两处：
/// 1. admin relaykit 的 `geminiCapabilitiesFor` 明确标为 `NotConfigurable` 的型号
///    （`gemini-2.5-flash-image` / `-tts` / `-native-audio` / `-live`）——它会把
///    thinkingConfig 整个丢掉，说明这些型号不吃这个字段；
/// 2. 内核自己的档位表：认不出思考档位的 id（非思考模型、无版本别名）一律不给。
///
/// 这条门禁让「全局开启 includeThoughts」不会波及任何我们没有证据支持的型号：
/// 它们的 wire 保持逐字节不变。
fn gemini_accepts_thinking_config(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    if !m.contains("gemini") && !m.contains("nano-banana") {
        return false;
    }
    if m.starts_with("gemini-2.5-flash-image")
        || m.contains("-tts")
        || m.contains("-native-audio")
        || m.contains("-live")
    {
        return false;
    }
    !crate::reasoning::selectable_codes("gemini", &m).is_empty()
}

fn gemini_body(req: &DialectRequest) -> Value {
    let mut system_parts: Vec<Value> = Vec::new();
    let mut contents: Vec<Value> = Vec::new();

    // `tool_call_id` → function name, from every assistant turn in this request.
    //
    // Gemini keys a `functionResponse` by **name**, not by call id, and this
    // kernel never populates `ChatMessage::name` on a tool message (no producer
    // sets it — `ChatMessage::tool_result` hardcodes `name: None`). So
    // `m.name.unwrap_or_default()` sent `"name": ""` on every tool round, and
    // Gemini answers 400 `INVALID_ARGUMENT` — the function response cannot be
    // matched to any `functionCall`. Recovering the name from the id keeps the
    // internal representation (id-paired, OpenAI-shaped) unchanged.
    let mut names_by_id: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    for m in &req.messages {
        if let Some(calls) = &m.tool_calls {
            for c in calls {
                if !c.id.is_empty() && !c.function.name.is_empty() {
                    names_by_id.insert(c.id.as_str(), c.function.name.as_str());
                }
            }
        }
    }

    for m in &req.messages {
        match m.role {
            Role::System => system_parts.push(json!({ "text": m.content_text() })),
            Role::User => push_gemini_turn(&mut contents, "user", gemini_parts(m)),
            Role::Assistant => {
                let mut parts: Vec<Value> = Vec::new();
                let text = m.content_text();
                if !text.is_empty() {
                    parts.push(json!({ "text": text }));
                }
                if let Some(calls) = &m.tool_calls {
                    for (i, c) in calls.iter().enumerate() {
                        let args: Value = serde_json::from_str(&c.function.arguments)
                            .unwrap_or_else(|_| json!({}));
                        let mut part = json!({
                            "functionCall": { "name": c.function.name, "args": args }
                        });
                        // 【Gemini 3+ 协议要求】`thoughtSignature` 必须**原样**回到它
                        // 原来那个 part 上；缺失时 Gemini 3 及以后直接 400
                        // `Function call is missing a thought_signature in
                        // functionCall parts`（报障会话 work-my9tbq9u：
                        // `default_api:todowrite`, position 2，重试 10 次全灭——
                        // 同一份必然被拒的 body 被原样重发，见 `client::stream_chat`）。
                        //
                        // 官方约束：签名不可截断/改写/挪到别的 part/与另一个合并，
                        // 否则同样 400。所以这里只做「有就原样带回」，不做任何拼接。
                        //
                        // 【占位兜底】签名不在这条调用上时（老会话落盘、别的模型
                        // 产出的历史、并行调用的第 2 个及之后的 part——上游本来就
                        // 只给第一个 part 签名），官方给了跳过校验的哨兵值
                        // `skip_thought_signature_validator`，Vercel AI SDK /
                        // gemini-cli / Cloudflare agents 同款做法。
                        //
                        // 只在**本轮第一个** functionCall part 上补：官方说校验只看
                        // 每个 step 的第一个 part，补后面那些等于给本来不需要签名的
                        // part 凭空加协议状态。Gemini 2.x 不强制，放行不带签名即可，
                        // 不给它们注入任何字段（wire 逐字节不变）。
                        let signature = c
                            .thought_signature
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                            .or_else(|| {
                                if i == 0 && gemini_enforces_thought_signature(&req.model) {
                                    Some(GEMINI_SKIP_THOUGHT_SIGNATURE.to_string())
                                } else {
                                    None
                                }
                            });
                        if let Some(sig) = signature {
                            part["thoughtSignature"] = json!(sig);
                        }
                        parts.push(part);
                    }
                }
                // An empty `parts` array is rejected; so is an empty `text`
                // part ("text should not be empty"), so the filler is
                // non-whitespace for the same reason as Anthropic's.
                if parts.is_empty() {
                    parts.push(json!({ "text": ANTHROPIC_EMPTY_ASSISTANT_FILLER }));
                }
                push_gemini_turn(&mut contents, "model", parts);
            }
            Role::Tool => {
                // Gemini keys a function response by *name*, not by call id, so the
                // tool message's `name` is what matters here.
                //
                // 视觉通道：工具消息携带图片时（read 磁盘图片），Gemini 的
                // functionResponse 允许 parts 混合 text 与 inlineData（官方
                // “function calling with images”模式）。纯文本行为不变。
                let has_images = m.content.as_ref().map(|c| c.has_images()).unwrap_or(false);
                let response: Value = if has_images {
                    if let Some(MessageContent::Parts(parts)) = m.content.as_ref() {
                        let mut out = serde_json::Map::new();
                        let texts: Vec<String> = parts
                            .iter()
                            .filter_map(|p| match p {
                                ContentPart::Text { text } if !text.is_empty() => {
                                    Some(text.clone())
                                }
                                _ => None,
                            })
                            .collect();
                        if !texts.is_empty() {
                            out.insert("result".into(), json!(texts.join("\n")));
                        }
                        // 多图时不能用同一个 key 反复 insert（会互相覆盖只剩最后一张）。
                        // 单图保持既有已验证的对象形状；多图退化为数组，由消费方自行展开。
                        let mut images: Vec<Value> = Vec::new();
                        for p in parts {
                            if let ContentPart::ImageUrl { image_url } = p {
                                images.push(gemini_image(&image_url.url)["inlineData"].clone());
                            }
                        }
                        match images.len() {
                            0 => {}
                            1 => {
                                out.insert("inlineData".into(), images.pop().unwrap());
                            }
                            _ => {
                                out.insert("inlineData".into(), Value::Array(images));
                            }
                        }
                        Value::Object(out)
                    } else {
                        json!({ "result": m.content_text() })
                    }
                } else {
                    serde_json::from_str(&m.content_text())
                        .unwrap_or_else(|_| json!({ "result": m.content_text() }))
                };
                push_gemini_turn(
                    &mut contents,
                    "user",
                    vec![json!({
                        "functionResponse": {
                            // Resolved by id from the assistant turn above; an
                            // explicit `m.name` still wins for callers that set it.
                            "name": m.name.clone().filter(|n| !n.is_empty()).or_else(|| {
                                m.tool_call_id
                                    .as_deref()
                                    .and_then(|id| names_by_id.get(id).map(|n| n.to_string()))
                            }).unwrap_or_default(),
                            "response": response,
                        }
                    })],
                );
            }
        }
    }

    let mut body = json!({ "contents": contents });
    let obj = body.as_object_mut().unwrap();
    if !system_parts.is_empty() {
        obj.insert("systemInstruction".into(), json!({ "parts": system_parts }));
    }
    if !req.tools.is_empty() {
        let decls: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.function.name,
                    "description": t.function.description,
                    "parameters": t.function.parameters,
                })
            })
            .collect();
        obj.insert("tools".into(), json!([{ "functionDeclarations": decls }]));
    }

    let mut gen = json!({});
    if let Some(t) = req.temperature {
        gen["temperature"] = json!(t);
    }
    if let Some(m) = req.max_tokens {
        gen["maxOutputTokens"] = json!(m);
    }
    if let Some(level) = &req.thinking {
        // 【原厂参数】Gemini 3 及更高用**枚举** `thinkingLevel`，2.5 及更早用**数值**
        // `thinkingBudget`（docs.cloud.google.com/vertex-ai/generative-ai/docs/thinking）。
        // 此前对所有 Gemini 一律发 `thinkingBudget`：在 Gemini 3 上等于把用户选的档位
        // 交给 Google 内部二次映射，拿不到任何精确控制。
        match crate::reasoning::gemini_thinking(&req.model, level) {
            Some(crate::reasoning::GeminiThinking::Level(l)) => {
                gen["thinkingConfig"] = json!({ "thinkingLevel": l });
            }
            Some(crate::reasoning::GeminiThinking::Budget(b)) => {
                gen["thinkingConfig"] = json!({ "thinkingBudget": b });
            }
            // 非 Gemini 模型走这个 dialect（URL 猜出来的）或未知档位：不凭空发
            // Gemini 思考字段。未知/无版本 Gemini 也走这里，避免把新协议误发成旧预算。
            None => {}
        }
    }
    // 【思考摘要】`includeThoughts` 默认 false 时上游不返回人类可读的思考摘要（签名
    // 仍会返回），于是 UI 上的「思考」气泡是碰运气——只有上游主动给了才有。全局打开
    // 后每条 Gemini 轮次都稳定产出摘要，`thought` part 才会进 `ReasoningDelta`。
    //
    // 官方把它列为**纯可见性开关**，不影响是否思考、不影响签名生成（Gemini 3+ 两者
    // 恒开），思考 token 本来就产生并计费——所以这不是新增开销。
    //
    // 只在模型确实吃 `thinkingConfig` 时发（见 `gemini_accepts_thinking_config`）：
    // 它是 `thinkingConfig` 的子字段，给不接受该字段的型号发就是凭空发明协议。
    if gemini_accepts_thinking_config(&req.model) {
        gen["thinkingConfig"]["includeThoughts"] = json!(true);
    }
    if gen.as_object().map(|o| !o.is_empty()).unwrap_or(false) {
        obj.insert("generationConfig".into(), gen);
    }
    body
}

fn gemini_parts(m: &ChatMessage) -> Vec<Value> {
    match &m.content {
        Some(MessageContent::Parts(parts)) => parts
            .iter()
            .map(|p| match p {
                ContentPart::Text { text } => json!({ "text": text }),
                ContentPart::ImageUrl { image_url } => gemini_image(&image_url.url),
            })
            .collect(),
        _ => vec![json!({ "text": m.content_text() })],
    }
}

fn gemini_image(url: &str) -> Value {
    if let Some(rest) = url.strip_prefix("data:") {
        let (meta, payload) = rest.split_once(',').unwrap_or((rest, ""));
        let mime = meta.split(';').next().unwrap_or("image/png");
        return json!({ "inlineData": { "mimeType": mime, "data": payload } });
    }
    json!({ "fileData": { "fileUri": url } })
}

// ─── Stream parsing ───────────────────────────────────────────────────────────

/// Translates one provider's stream into [`StreamEvent`]s.
///
/// Stateful: every protocol splits a tool call's arguments across many frames and
/// some (Anthropic) announce the tool name in a different frame from its id.
pub trait StreamParser: Send {
    /// Feed one line of the raw stream (already split on `\n`, `\r` trimmed).
    ///
    /// The line is passed **unstripped**: each dialect removes its own `data:`
    /// prefix (and tolerates bare JSON where proxies drop the SSE framing).
    fn feed_line(&mut self, line: &str) -> Vec<StreamEvent>;
    /// The transport ended. Must yield a terminal `Done` if none was seen.
    fn finish(&mut self) -> Vec<StreamEvent>;
    /// Whether the stream already carried its **own** protocol terminal signal,
    /// as opposed to the transport merely ending.
    ///
    /// `finish()` has to synthesise a `Done` for every dialect, so a synthesised
    /// `Done` proves nothing about completeness — the transport refuses it and
    /// reports a truncation instead. A dialect whose terminator does **not**
    /// arrive as a `Done` event from `feed_line` must therefore say so here, or
    /// every one of its streams is misreported as truncated.
    ///
    /// Read **before** calling `finish()`: `finish()` marks the accumulator done,
    /// which would make the answer meaningless.
    fn saw_terminal(&self) -> bool {
        false
    }
}

/// Shared bookkeeping for parsers that accumulate tool calls by index.
#[derive(Debug, Default)]
struct ToolAccumulator {
    /// index → (id, name)
    calls: Vec<(String, String)>,
    /// index → whether a `ToolCallStart` has already been emitted for the slot.
    ///
    /// Used by every dialect that may have to announce a slot *before* the
    /// function name is known (OpenAI chat on an argument-only first frame;
    /// Responses on an `.added` without a name, or on a stream that skips
    /// `output_item.added` altogether). The guard is what keeps those
    /// synthesized announcements from duplicating on every later frame — and
    /// what lets a late name be re-announced exactly once.
    announced: Vec<bool>,
    usage: Option<UsageInfo>,
    finish_reason: Option<String>,
    done: bool,
}

impl ToolAccumulator {
    fn slot(&mut self, index: u32) -> usize {
        let i = index as usize;
        while self.calls.len() <= i {
            self.calls.push((String::new(), String::new()));
            self.announced.push(false);
        }
        i
    }
    fn terminal(&mut self) -> Vec<StreamEvent> {
        if self.done {
            return Vec::new();
        }
        self.done = true;
        vec![StreamEvent::Done {
            finish_reason: self.finish_reason.clone().unwrap_or_else(|| "stop".into()),
            usage: self.usage.take(),
        }]
    }
}

/// Read usage from a provider's own field names.
///
/// This must be explicit per dialect rather than a `serde_json::from_value` into
/// [`UsageInfo`]: Anthropic and OpenAI Responses both report `input_tokens` /
/// `output_tokens`, while `UsageInfo` is named after OpenAI's `prompt_tokens` /
/// `completion_tokens`. Deserialising those payloads succeeds — every field is
/// `#[serde(default)]` — and yields **all zeros**. The consequence is invisible
/// and total: the context meter reads 0%, the usage ledger records nothing, and
/// the compression calibrator never gets a real token count to anchor to, so the
/// trigger fires on a guess forever.
fn usage_from(
    v: &Value,
    input_keys: &[&str],
    output_keys: &[&str],
    total_keys: &[&str],
    cache_keys: &[&str],
) -> Option<UsageInfo> {
    let pick = |keys: &[&str]| -> u64 {
        keys.iter()
            .find_map(|k| v.get(*k).and_then(|n| n.as_u64()))
            .unwrap_or(0)
    };
    let mut u = UsageInfo::default();
    u.prompt_tokens = pick(input_keys);
    u.completion_tokens = pick(output_keys);
    u.total_tokens = pick(total_keys);
    u.cache_read_tokens = pick(cache_keys);
    // A payload with none of these keys is not a usage object at all.
    if u.prompt_tokens == 0
        && u.completion_tokens == 0
        && u.total_tokens == 0
        && u.cache_read_tokens == 0
    {
        return None;
    }
    // Providers that omit `total` still expect the ledger to add up.
    if u.total_tokens == 0 {
        u.total_tokens = u.normalized_input().saturating_add(u.completion_tokens);
    }
    Some(u)
}

/// OpenAI-compatible naming (chat completions).
fn usage_openai(v: &Value) -> Option<UsageInfo> {
    let mut u = usage_from(
        v,
        &["prompt_tokens"],
        &["completion_tokens"],
        &["total_tokens"],
        &["cache_read_input_tokens"],
    )?;
    // OpenAI nests cache reads under `prompt_tokens_details.cached_tokens`, and
    // there they are a *subset* of prompt_tokens (unlike Anthropic's siblings).
    if u.cache_read_tokens == 0 {
        if let Some(d) = v.get("prompt_tokens_details") {
            let cached = d.get("cached_tokens").and_then(|n| n.as_u64()).unwrap_or(0);
            if cached > 0 {
                u.prompt_tokens_details = Some(PromptTokensDetails {
                    cached_tokens: cached,
                });
            }
        }
    }
    Some(u)
}

/// Anthropic / Responses naming: `input_tokens` + `output_tokens`, with cache
/// counters as **siblings** of the input (not included in it).
fn usage_tokens_style(v: &Value) -> Option<UsageInfo> {
    usage_from(
        v,
        &["input_tokens"],
        &["output_tokens"],
        &["total_tokens"],
        &["cache_read_input_tokens"],
    )
    .map(|mut u| {
        // `cache_creation_input_tokens` is Anthropic-only.
        if let Some(c) = v
            .get("cache_creation_input_tokens")
            .and_then(|n| n.as_u64())
        {
            u.cache_creation_tokens = c;
        }
        u
    })
}

/// OpenAI Responses naming: `input_tokens` + `output_tokens`.
///
/// Responses reports prompt-cache hits under
/// `usage.input_tokens_details.cached_tokens` — a **subset** of `input_tokens`
/// (official `ResponseUsage`). It never emits Anthropic's sibling
/// `cache_read_input_tokens`, so the generic [`usage_tokens_style`] always
/// reported a 0% cache-hit rate on Responses. `cache_write_tokens` is the
/// Responses counterpart of Anthropic's `cache_creation_input_tokens`.
fn usage_responses(v: &Value) -> Option<UsageInfo> {
    let mut u = usage_tokens_style(v)?;
    if u.cache_read_tokens == 0 {
        if let Some(d) = v.get("input_tokens_details") {
            let cached = d.get("cached_tokens").and_then(|n| n.as_u64()).unwrap_or(0);
            if cached > 0 {
                u.prompt_tokens_details = Some(PromptTokensDetails {
                    cached_tokens: cached,
                });
            }
        }
    }
    if let Some(w) = v
        .get("input_tokens_details")
        .and_then(|d| d.get("cache_write_tokens"))
        .and_then(|n| n.as_u64())
    {
        u.cache_creation_tokens = w;
    }
    Some(u)
}

// ── OpenAI chat completions ───────────────────────────────────────────────────

#[derive(Default)]
pub struct OpenAiChatParser {
    acc: ToolAccumulator,
}

impl StreamParser for OpenAiChatParser {
    /// `acc.done` is set by exactly two paths: `[DONE]` (which emits `Done`) and
    /// an `error` payload (which emits `Error`). The transport only asks when no
    /// `Done` was seen, so a true here means "this stream already ended on its
    /// own error frame" — and the truncation error must not be appended on top
    /// of it. A chat stream that merely carried `finish_reason` is **not** done:
    /// chat's terminator is `[DONE]`, and a gateway that drops it is cut.
    fn saw_terminal(&self) -> bool {
        self.acc.done
    }

    fn feed_line(&mut self, line: &str) -> Vec<StreamEvent> {
        let Some(data) = strip_sse(line) else {
            return Vec::new();
        };
        if data == "[DONE]" {
            return self.acc.terminal();
        }
        let Ok(v) = serde_json::from_str::<Value>(data) else {
            return Vec::new();
        };
        let mut out = Vec::new();

        // An error payload arrives with HTTP 200 on some proxies.
        if let Some(err) = v.get("error") {
            let msg = err
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("provider returned an error")
                .to_string();
            out.push(StreamEvent::Error(msg));
            self.acc.done = true;
            return out;
        }

        if let Some(u) = v.get("usage") {
            if let Some(parsed) = usage_openai(u) {
                self.acc.usage = Some(parsed);
            }
        }

        for choice in v
            .get("choices")
            .and_then(|c| c.as_array())
            .cloned()
            .unwrap_or_default()
        {
            if let Some(reason) = choice.get("finish_reason").and_then(|r| r.as_str()) {
                self.acc.finish_reason = Some(reason.to_string());
            }
            let Some(delta) = choice.get("delta") else {
                continue;
            };
            if let Some(text) = delta.get("content").and_then(|c| c.as_str()) {
                if !text.is_empty() {
                    out.push(StreamEvent::ContentDelta(text.to_string()));
                }
            }
            // DeepSeek and some proxies use `reasoning_content`; OpenAI's own
            // reasoning models surface summaries here too.
            //
            // 【2026-12】两者不再是等价来源：只有 `reasoning_content` 是 DeepSeek
            // 请求 schema 认的回放字段（官方 `Assistant message.reasoning_content`，
            // string nullable）。`reasoning` 是网关自己的键，回放它等于给一个不认识
            // 该字段的 provider 多发一个未知字段——那正是会让原本正常的模型报 400 的
            // 路径。所以 `replayable` 逐键区分，而不是按「是不是思考」区分。
            //
            // 同时存在时只取 `reasoning_content`：旧实现两个键各推一个 delta，同一段
            // 思考会被渲染两遍、缓冲区翻倍。
            let own = delta.get("reasoning_content").and_then(|c| c.as_str());
            let borrowed = delta.get("reasoning").and_then(|c| c.as_str());
            let (text, replayable) = match own {
                Some(t) => (t, true),
                None => match borrowed {
                    Some(t) => (t, false),
                    None => ("", false),
                },
            };
            if !text.is_empty() {
                out.push(StreamEvent::ReasoningDelta {
                    text: text.to_string(),
                    replayable,
                });
            }
            if let Some(tcs) = delta.get("tool_calls").and_then(|t| t.as_array()) {
                for tc in tcs {
                    let idx = tc.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as u32;
                    let slot = self.acc.slot(idx);
                    // The first frame of a call normally carries `id` + `name`
                    // and every later frame only `arguments`. Some OpenAI-compatible
                    // gateways (observed live with `Aionly-glm-5.4`) send the first
                    // argument chunk *before* — or without — a frame that carries the
                    // name. The react loop keys argument accumulation on a prior
                    // `ToolCallStart`, so without one the bytes are silently dropped
                    // and the turn aborts as "arguments incomplete" with an empty
                    // string. Announce the call on the first frame that carries
                    // anything identifying (id, name or arguments), once per slot;
                    // a name that arrives later is still patched into `calls[slot]`
                    // and re-announced so react's `retain` keeps it.
                    if let Some(id) = tc.get("id").and_then(|i| i.as_str()) {
                        if !id.is_empty() {
                            self.acc.calls[slot].0 = id.to_string();
                        }
                    }
                    let mut announce: Option<String> = None;
                    if let Some(f) = tc.get("function") {
                        if let Some(name) = f.get("name").and_then(|n| n.as_str()) {
                            if !name.is_empty() && name != self.acc.calls[slot].1 {
                                self.acc.calls[slot].1 = name.to_string();
                                // A (re-)announcement with a real name.
                                announce = Some(name.to_string());
                            }
                        }
                        if announce.is_none() && !self.acc.announced[slot] {
                            // Nothing names this call yet, but a frame for this
                            // slot arrived: create the react-side slot now so the
                            // argument bytes that follow have somewhere to land.
                            announce = Some(String::new());
                        }
                        if let Some(name) = announce.take() {
                            self.acc.announced[slot] = true;
                            out.push(StreamEvent::ToolCallStart {
                                index: idx,
                                id: self.acc.calls[slot].0.clone(),
                                name,
                                thought_signature: None,
                            });
                        }
                        if let Some(args) = f.get("arguments").and_then(|a| a.as_str()) {
                            if !args.is_empty() {
                                out.push(StreamEvent::ToolCallArgsDelta {
                                    index: idx,
                                    args: args.to_string(),
                                });
                            }
                        }
                    }
                }
            }
        }
        out
    }

    fn finish(&mut self) -> Vec<StreamEvent> {
        self.acc.terminal()
    }
}

/// Strip an SSE `data:` prefix. Returns `None` for blank lines, comments and
/// non-data fields (`event:`, `id:`), which carry no payload here.
fn strip_sse(line: &str) -> Option<&str> {
    let t = line.trim();
    if t.is_empty() || t.starts_with(':') {
        return None;
    }
    let data = t.strip_prefix("data:")?;
    Some(data.trim())
}

// ── OpenAI Responses ──────────────────────────────────────────────────────────

#[derive(Default)]
pub struct ResponsesParser {
    acc: ToolAccumulator,
    /// `call_id` → call slot. Responses identifies tool calls by `call_id`, not
    /// by a positional index.
    ids: std::collections::HashMap<String, u32>,
    next_index: u32,
    /// `output_index` → call slot.
    ///
    /// This is not a gateway quirk: the official
    /// `response.function_call_arguments.delta/.done` schema carries **only**
    /// `item_id` + `output_index` (+ `sequence_number`) — `call_id` was never
    /// part of those events. A parser that indexes argument events by `call_id`
    /// therefore loses every argument on a *spec-compliant* stream, so the
    /// structural coordinates are the primary key here, not a fallback.
    by_output: std::collections::HashMap<u64, u32>,
    /// `item_id` → call slot. Second structural coordinate, for streams that
    /// keep `item_id` but omit `output_index` on the argument events.
    by_item: std::collections::HashMap<String, u32>,
    /// slot → the argument bytes already pushed downstream, so a final
    /// `arguments` payload can be compared against what was streamed instead of
    /// blindly appended (which would double every payload).
    args_seen: std::collections::HashMap<u32, String>,
    /// Slots that have been bound to a real `call_id`.
    bound: std::collections::HashSet<u32>,
    /// Slot for argument events that carry no coordinate at all. They must still
    /// not be dropped — a dropped event is an invisible "tool call vanished" bug,
    /// which is strictly worse than an unnamed call that gets retried.
    unkeyed: Option<u32>,
    /// Text already emitted from `response.output_text.delta`, keyed by the
    /// output/content coordinates when those coordinates exist.  Gateways are
    /// also seen to omit either or both coordinates; those events use a
    /// synthetic fallback key rather than being silently collapsed into (0, 0).
    output_text_seen: std::collections::HashMap<TextKey, String>,
    /// Coordinate aliases created when an unkeyed gateway stream later emits a
    /// fully keyed final snapshot.  This lets the snapshot dedup the earlier
    /// unkeyed deltas without changing the standard coordinate path.
    text_coordinate_aliases: std::collections::HashMap<(u64, u64), TextKey>,
    text_fallback_by_output: std::collections::HashMap<u64, TextKey>,
    text_fallback_by_content: std::collections::HashMap<u64, TextKey>,
    text_fallback_active: Option<TextKey>,
    next_text_fallback: u64,
}

/// Identity used for Responses output text.
///
/// A coordinate-free event is not equivalent to output 0/content 0: it may be
/// the second output item in a gateway stream.  Keeping a distinct synthetic
/// identity gives the parser a conservative, loss-minimising fallback while
/// retaining exact de-duplication for normal Responses coordinates.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum TextKey {
    Coordinates(u64, u64),
    Fallback(u64),
}

impl ResponsesParser {
    /// Resolve (or create) the call slot for a stream event.
    ///
    /// Coordinate priority is deliberate: the **structural** coordinates
    /// (`output_index`, `item_id`) come first because they are what the argument
    /// events actually carry, and `call_id` is bound on top of them whenever it
    /// is present. A `call_id` that arrives late — unknown to `ids`, with no
    /// structural coordinate to match on — adopts the single slot that was
    /// announced from an item event but never bound, instead of opening a ghost
    /// slot that steals the arguments from the real call.
    fn resolve_slot(
        &mut self,
        call_id: Option<&str>,
        output_index: Option<u64>,
        item_id: Option<&str>,
    ) -> u32 {
        let cid = call_id.filter(|s| !s.is_empty());
        let iid = item_id.filter(|s| !s.is_empty());

        let known = cid
            .and_then(|c| self.ids.get(c).copied())
            .or_else(|| output_index.and_then(|o| self.by_output.get(&o).copied()))
            .or_else(|| iid.and_then(|i| self.by_item.get(i).copied()))
            .or_else(|| {
                // A late `call_id` with no structural coordinate: adopt the one
                // announced-but-unbound slot rather than forking a ghost.
                if cid.is_some() && output_index.is_none() && iid.is_none() {
                    self.unclaimed_slot()
                } else {
                    None
                }
            })
            .or_else(|| {
                if cid.is_none() && output_index.is_none() && iid.is_none() {
                    self.unkeyed
                } else {
                    None
                }
            });

        let idx = match known {
            Some(i) => i,
            None => {
                let i = self.next_index;
                self.next_index += 1;
                i
            }
        };

        if let Some(c) = cid {
            self.ids.insert(c.to_string(), idx);
            self.bound.insert(idx);
        }
        if let Some(o) = output_index {
            self.by_output.insert(o, idx);
        }
        if let Some(i) = iid {
            self.by_item.insert(i.to_string(), idx);
        }
        if cid.is_none() && output_index.is_none() && iid.is_none() {
            self.unkeyed = Some(idx);
        }
        idx
    }

    /// The single slot announced from an item event that has neither a `call_id`
    /// nor any streamed argument bytes yet. `None` when there is none or when
    /// several are ambiguous — guessing between two live calls would cross-wire
    /// their arguments, which is worse than an extra (visible, retryable) slot.
    fn unclaimed_slot(&self) -> Option<u32> {
        let mut found = None;
        for i in 0..self.next_index {
            let slot = i as usize;
            if self.bound.contains(&i) || self.acc.calls.get(slot).is_none() {
                continue;
            }
            let has_args = self.args_seen.get(&i).is_some_and(|s| !s.is_empty());
            let identified = self
                .acc
                .calls
                .get(slot)
                .is_some_and(|(id, name)| !id.is_empty() || !name.is_empty());
            if has_args || !identified {
                continue;
            }
            if found.is_some() {
                return None;
            }
            found = Some(i);
        }
        found
    }

    /// Fill in what the event reveals about a call's identity.
    ///
    /// Re-announces when the name only becomes known after the slot was already
    /// announced (some gateways put `name` on `…arguments.done` or on the final
    /// `output_item.done`). The react loop tolerates a second
    /// `ToolCallStart`: it never clobbers a known id/name with an empty one and
    /// never drafts a second skeleton card.
    fn set_identity(
        &mut self,
        idx: u32,
        bind_id: Option<&str>,
        display_id: Option<&str>,
        name: Option<&str>,
        out: &mut Vec<StreamEvent>,
    ) {
        let slot = self.acc.slot(idx);
        let mut name_changed = false;
        if let Some(c) = bind_id.filter(|s| !s.is_empty()) {
            self.acc.calls[slot].0 = c.to_string();
        } else if self.acc.calls[slot].0.is_empty() {
            if let Some(d) = display_id.filter(|s| !s.is_empty()) {
                self.acc.calls[slot].0 = d.to_string();
            }
        }
        if let Some(n) = name.filter(|s| !s.is_empty()) {
            if self.acc.calls[slot].1 != n {
                self.acc.calls[slot].1 = n.to_string();
                name_changed = true;
            }
        }
        if self.acc.announced[slot] && name_changed {
            out.push(StreamEvent::ToolCallStart {
                index: idx,
                id: self.acc.calls[slot].0.clone(),
                name: self.acc.calls[slot].1.clone(),
                thought_signature: None,
            });
        }
    }

    /// Announce the slot once, **before** any argument byte is emitted.
    ///
    /// The react loop accumulates arguments into a slot that a `ToolCallStart`
    /// created, so announcing only when a name is known silently dropped every
    /// argument byte of a call whose `.added` carried no name. Announcing early
    /// with an empty name costs nothing (no skeleton card is drafted without an
    /// id + name) and keeps the bytes alive.
    fn announce(&mut self, idx: u32, out: &mut Vec<StreamEvent>) {
        let slot = self.acc.slot(idx);
        if !self.acc.announced[slot] {
            self.acc.announced[slot] = true;
            out.push(StreamEvent::ToolCallStart {
                index: idx,
                id: self.acc.calls[slot].0.clone(),
                name: self.acc.calls[slot].1.clone(),
                thought_signature: None,
            });
        }
    }

    fn apply_args_delta(&mut self, idx: u32, delta: &str, out: &mut Vec<StreamEvent>) {
        if delta.is_empty() {
            return;
        }
        self.args_seen.entry(idx).or_default().push_str(delta);
        out.push(StreamEvent::ToolCallArgsDelta {
            index: idx,
            args: delta.to_string(),
        });
    }

    /// Apply a final, complete `arguments` payload.
    ///
    /// The spec sends the full string after the deltas. Appending it blindly
    /// doubles every payload, so it is compared against what was streamed:
    ///
    /// - identical → emit nothing;
    /// - nothing streamed → emit as a delta (the lossless fallback);
    /// - **anything else** (a strict prefix from a truncated delta, or a
    ///   divergence) → `ToolCallArgsReplace`, which the consumer assigns. The
    ///   previous "only when zero bytes were seen" rule left the truncated-delta
    ///   case — the most likely shape of the reported failure — unrepaired.
    fn apply_final_args(&mut self, idx: u32, args: &str, out: &mut Vec<StreamEvent>) {
        if args.is_empty() {
            return;
        }
        let seen_empty = self
            .args_seen
            .get(&idx)
            .map(|s| s.is_empty())
            .unwrap_or(true);
        let seen_same = self.args_seen.get(&idx).is_some_and(|s| s == args);
        if seen_same {
            return;
        }
        self.args_seen.insert(idx, args.to_string());
        if seen_empty {
            out.push(StreamEvent::ToolCallArgsDelta {
                index: idx,
                args: args.to_string(),
            });
        } else {
            out.push(StreamEvent::ToolCallArgsReplace {
                index: idx,
                args: args.to_string(),
            });
        }
    }

    fn new_text_fallback(&mut self) -> TextKey {
        let key = TextKey::Fallback(self.next_text_fallback);
        self.next_text_fallback += 1;
        self.text_fallback_active = Some(key.clone());
        key
    }

    /// Resolve a delta key. Complete coordinates retain the standard exact
    /// identity. Missing coordinates deliberately use a synthetic identity:
    /// sequential unkeyed deltas stay one stream, while a later incompatible
    /// final snapshot can start a new segment instead of being discarded.
    fn text_key_for_delta(
        &mut self,
        output_index: Option<u64>,
        content_index: Option<u64>,
    ) -> TextKey {
        match (output_index, content_index) {
            (Some(output), Some(content)) => TextKey::Coordinates(output, content),
            (Some(output), None) => {
                if let Some(key) = self.text_fallback_by_output.get(&output) {
                    key.clone()
                } else {
                    let key = self.new_text_fallback();
                    self.text_fallback_by_output.insert(output, key.clone());
                    key
                }
            }
            (None, Some(content)) => {
                if let Some(key) = self.text_fallback_by_content.get(&content) {
                    key.clone()
                } else {
                    let key = self.new_text_fallback();
                    self.text_fallback_by_content.insert(content, key.clone());
                    key
                }
            }
            (None, None) => self
                .text_fallback_active
                .clone()
                .unwrap_or_else(|| self.new_text_fallback()),
        }
    }

    /// Resolve a final snapshot, including aliases from a coordinate-free delta
    /// stream. A gateway may omit coordinates on deltas and add them only to the
    /// final event; if the snapshot is a continuation of the fallback stream,
    /// attach it to that stream so it is not replayed. For an unkeyed snapshot
    /// that conflicts with the active stream, allocate a new segment: preserving
    /// visible text is safer than silently dropping a second gateway segment.
    fn text_key_for_final(
        &mut self,
        output_index: Option<u64>,
        content_index: Option<u64>,
        text: &str,
    ) -> TextKey {
        let exact = match (output_index, content_index) {
            (Some(output), Some(content)) => Some(TextKey::Coordinates(output, content)),
            _ => None,
        };
        if let Some(key @ TextKey::Coordinates(output, content)) = exact {
            if let Some(alias) = self.text_coordinate_aliases.get(&(output, content)) {
                return alias.clone();
            }
            if self.output_text_seen.contains_key(&key) {
                return key;
            }
            if let Some(active) = self.text_fallback_active.clone() {
                if self
                    .output_text_seen
                    .get(&active)
                    .is_some_and(|seen| text.starts_with(seen.as_str()))
                {
                    if let TextKey::Coordinates(output, content) = key {
                        self.text_coordinate_aliases
                            .insert((output, content), active.clone());
                    }
                    return active;
                }
            }
            return key;
        }

        let mapped = match (output_index, content_index) {
            (Some(output), None) => self.text_fallback_by_output.get(&output).cloned(),
            (None, Some(content)) => self.text_fallback_by_content.get(&content).cloned(),
            (None, None) => self.text_fallback_active.clone(),
            _ => None,
        };
        if let Some(key) = mapped {
            if self.output_text_seen.get(&key).is_some_and(|seen| {
                // A snapshot may be a complete earlier segment while the
                // fallback accumulator already contains a later segment too.
                // Treat contained snapshots as replay, not as new output.
                text.starts_with(seen.as_str()) || seen.contains(text)
            }) {
                return key;
            }
            // A coordinate-free final snapshot that neither continues nor
            // repeats the active fallback stream is a distinct segment, not a
            // duplicate. This is the loss-minimising gateway fallback.
            if matches!((output_index, content_index), (None, None)) {
                return self.new_text_fallback();
            }
            return key;
        }
        self.new_text_fallback()
    }

    /// Apply a streamed text delta and remember its identity so a final text
    /// snapshot can repair a missing suffix without duplicating delivered bytes.
    fn apply_text_delta(
        &mut self,
        output_index: Option<u64>,
        content_index: Option<u64>,
        delta: &str,
        out: &mut Vec<StreamEvent>,
    ) {
        if delta.is_empty() {
            return;
        }
        let key = self.text_key_for_delta(output_index, content_index);
        self.output_text_seen
            .entry(key)
            .or_default()
            .push_str(delta);
        out.push(StreamEvent::ContentDelta(delta.to_string()));
    }

    /// Final `output_text.done` / completed-message text is authoritative. Emit
    /// the whole snapshot when no deltas were seen, or only its missing suffix
    /// when the streamed value is a strict prefix. Complete-coordinate conflicts
    /// retain the old conservative behaviour; coordinate-free conflicts create
    /// a new fallback segment so text is never silently lost.
    fn apply_final_text(
        &mut self,
        output_index: Option<u64>,
        content_index: Option<u64>,
        text: &str,
        out: &mut Vec<StreamEvent>,
    ) {
        if text.is_empty() {
            return;
        }
        let fully_keyed = output_index.is_some() && content_index.is_some();
        let key = self.text_key_for_final(output_index, content_index, text);
        let seen = self.output_text_seen.entry(key.clone()).or_default();
        if text.starts_with(seen.as_str()) {
            let suffix = &text[seen.len()..];
            if !suffix.is_empty() {
                out.push(StreamEvent::ContentDelta(suffix.to_string()));
            }
            *seen = text.to_string();
        } else if !fully_keyed {
            // This branch is normally handled by text_key_for_final. Keep it as
            // a defensive guard if a future fallback mapping changes.
            let key = self.new_text_fallback();
            self.output_text_seen.insert(key, text.to_string());
            out.push(StreamEvent::ContentDelta(text.to_string()));
        }
    }

    /// Recover final visible text from a Responses message item. Content indexes
    /// are per message and output indexes disambiguate multiple message items.
    fn apply_final_message_item(
        &mut self,
        output_index: Option<u64>,
        item: &Value,
        out: &mut Vec<StreamEvent>,
    ) {
        if item.get("type").and_then(|t| t.as_str()) != Some("message") {
            return;
        }
        let Some(parts) = item.get("content").and_then(|c| c.as_array()) else {
            return;
        };
        for (content_index, part) in parts.iter().enumerate() {
            if part.get("type").and_then(|t| t.as_str()) == Some("output_text") {
                if let Some(text) = part.get("text").and_then(|t| t.as_str()) {
                    self.apply_final_text(output_index, Some(content_index as u64), text, out);
                }
            }
        }
    }

    /// Extract the coordinates of an argument event and resolve its slot.
    fn index_for_args_event(&mut self, v: &Value) -> u32 {
        let call_id = v.get("call_id").and_then(|c| c.as_str());
        let output_index = v.get("output_index").and_then(|o| o.as_u64());
        let item_id = v.get("item_id").and_then(|i| i.as_str());
        self.resolve_slot(call_id, output_index, item_id)
    }
}

impl StreamParser for ResponsesParser {
    /// True once this parser emitted its own terminal (`response.completed` /
    /// `.incomplete` / `.failed`, or an `error` event). Without it, an `error`
    /// event that arrives in the final unterminated line would be followed by a
    /// bogus "stream ended without a completion terminator".
    fn saw_terminal(&self) -> bool {
        self.acc.done
    }

    fn feed_line(&mut self, line: &str) -> Vec<StreamEvent> {
        let Some(data) = strip_sse(line) else {
            return Vec::new();
        };
        if data == "[DONE]" {
            return self.acc.terminal();
        }
        let Ok(v) = serde_json::from_str::<Value>(data) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let event_type = v.get("type").and_then(|t| t.as_str()).unwrap_or("");

        match event_type {
            "response.output_text.delta" => {
                if let Some(d) = v.get("delta").and_then(|d| d.as_str()) {
                    let output_index = v.get("output_index").and_then(|n| n.as_u64());
                    let content_index = v.get("content_index").and_then(|n| n.as_u64());
                    self.apply_text_delta(output_index, content_index, d, &mut out);
                }
            }
            "response.output_text.done" => {
                let output_index = v.get("output_index").and_then(|n| n.as_u64());
                let content_index = v.get("content_index").and_then(|n| n.as_u64());
                if let Some(text) = v.get("text").and_then(|t| t.as_str()) {
                    self.apply_final_text(output_index, content_index, text, &mut out);
                }
            }
            // Reasoning summaries are the Responses equivalent of a thinking stream.
            "response.reasoning_text.delta" | "response.reasoning_summary_text.delta" => {
                if let Some(d) = v.get("delta").and_then(|d| d.as_str()) {
                    if !d.is_empty() {
                        out.push(StreamEvent::ReasoningDelta {
                            text: d.to_string(),
                            replayable: false,
                        });
                    }
                }
            }
            "response.output_item.added" | "response.output_item.done" => {
                // A function_call item announces id + name up front (.added);
                // .done carries the FINAL item (id/call_id/name/arguments) and is
                // the recovery point for streams whose delta events lost their
                // coordinates, or that never sent any delta at all. A completed
                // message item is also a final text snapshot for gateways that
                // omit output_text.delta.
                if let Some(item) = v.get("item") {
                    let output_index = v.get("output_index").and_then(|o| o.as_u64());
                    if event_type == "response.output_item.done" {
                        self.apply_final_message_item(output_index, item, &mut out);
                    }
                    if item.get("type").and_then(|t| t.as_str()) == Some("function_call") {
                        // `call_id` is the API-level handle the tool result must
                        // reference; `id` is the item's own identifier. Bind the
                        // first, display the second when `call_id` is absent.
                        let call_id = item
                            .get("call_id")
                            .and_then(|c| c.as_str())
                            .filter(|s| !s.is_empty());
                        let item_id = item
                            .get("id")
                            .and_then(|i| i.as_str())
                            .filter(|s| !s.is_empty());
                        let name = item
                            .get("name")
                            .and_then(|n| n.as_str())
                            .filter(|s| !s.is_empty());
                        let output_index = v.get("output_index").and_then(|o| o.as_u64());
                        let idx = self.resolve_slot(call_id, output_index, item_id);
                        self.set_identity(idx, call_id, item_id, name, &mut out);
                        // Announce even without a name: the react loop needs the
                        // slot to exist before any argument byte arrives, and an
                        // unnamed announce costs nothing (no skeleton card).
                        self.announce(idx, &mut out);
                        if event_type == "response.output_item.done" {
                            if let Some(args) = item.get("arguments").and_then(|a| a.as_str()) {
                                self.apply_final_args(idx, args, &mut out);
                            }
                        }
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                let idx = self.index_for_args_event(&v);
                // Some streams skip `output_item.added` entirely. Announcing here
                // keeps the call visible instead of dropping it on the floor.
                self.announce(idx, &mut out);
                if let Some(d) = v.get("delta").and_then(|d| d.as_str()) {
                    self.apply_args_delta(idx, d, &mut out);
                }
            }
            "response.function_call_arguments.done" => {
                // The spec sends `.done` with the FULL arguments string after the
                // deltas. It is authoritative, so it repairs a truncated delta
                // stream instead of only filling in an empty one.
                let idx = self.index_for_args_event(&v);
                self.announce(idx, &mut out);
                // `.done` also carries `name` on some gateways, which may be the
                // first place the function name appears at all.
                let name = v
                    .get("name")
                    .and_then(|n| n.as_str())
                    .filter(|s| !s.is_empty());
                if name.is_some() {
                    let call_id = v
                        .get("call_id")
                        .and_then(|c| c.as_str())
                        .filter(|s| !s.is_empty());
                    let item_id = v
                        .get("item_id")
                        .and_then(|i| i.as_str())
                        .filter(|s| !s.is_empty());
                    self.set_identity(idx, call_id, item_id, name, &mut out);
                }
                if let Some(args) = v.get("arguments").and_then(|a| a.as_str()) {
                    self.apply_final_args(idx, args, &mut out);
                }
            }
            "response.completed" | "response.incomplete" | "response.failed" => {
                if event_type != "response.completed" {
                    // Surface the provider's reason rather than a bare "stop".
                    self.acc.finish_reason =
                        Some(event_type.trim_start_matches("response.").to_string());
                }
                if let Some(resp) = v.get("response") {
                    // Some gateways send the completed response snapshot but omit
                    // both output_text.delta and output_item.done. Recover its
                    // assistant message text before the terminal Done event.
                    if let Some(items) = resp.get("output").and_then(|o| o.as_array()) {
                        for (output_index, item) in items.iter().enumerate() {
                            self.apply_final_message_item(
                                Some(output_index as u64),
                                item,
                                &mut out,
                            );
                        }
                    }
                    if let Some(u) = resp.get("usage") {
                        // Responses uses the Anthropic-style `input_tokens` /
                        // `output_tokens` naming, NOT OpenAI's, despite being an
                        // OpenAI endpoint — and nests cache reads under
                        // `input_tokens_details.cached_tokens`.
                        if let Some(parsed) = usage_responses(u) {
                            self.acc.usage = Some(parsed);
                        }
                    }
                    if let Some(status) = resp.get("status").and_then(|s| s.as_str()) {
                        if self.acc.finish_reason.is_none() {
                            self.acc.finish_reason = Some(status.to_string());
                        }
                    }
                    // A `response.failed` carries the provider's reason in
                    // `response.error.message`. Surfacing only the bare event
                    // name left the user with "failed" and no cause.
                    //
                    // `response.incomplete` is deliberately NOT routed here.
                    // It is a **normal terminal event**, not a fault: the
                    // official `ResponseIncompleteEvent` exists precisely to
                    // report that the response finished as incomplete, and
                    // `incomplete_details.reason` is `max_output_tokens`
                    // (output truncated by the cap) or `steered` (stopped at a
                    // safe output boundary, after which the server may emit a
                    // successor `response.created`). Treating either as an
                    // error would discard the already-parsed `usage`, skip
                    // `terminal()` so no Done is ever emitted, and hand the
                    // react loop a retryable fault for a request that is
                    // guaranteed to truncate identically — burning the whole
                    // modelRetries budget and then failing the run, while the
                    // user never sees the content that *was* generated.
                    // The reason is instead folded into `finish_reason` below,
                    // where `length` already means "truncated, do not retry".
                    if event_type == "response.failed" {
                        let detail = resp
                            .get("error")
                            .and_then(|e| e.get("message"))
                            .and_then(|m| m.as_str())
                            .map(|s| s.to_string());
                        if let Some(detail) = detail {
                            out.push(StreamEvent::Error(detail));
                            self.acc.done = true;
                            return out;
                        }
                    }
                    // Map the incomplete reason onto the kernel's own
                    // vocabulary. `max_output_tokens` is the Responses spelling
                    // of chat's `finish_reason: "length"`, which the react loop
                    // reads to stop retrying a request that cannot succeed and
                    // to report a truncated tool call as truncated. Anything
                    // else (`steered`, or a future value) keeps the raw event
                    // name so nothing is silently misreported.
                    if event_type == "response.incomplete" {
                        let reason = resp
                            .get("incomplete_details")
                            .and_then(|d| d.get("reason"))
                            .and_then(|r| r.as_str())
                            .unwrap_or("");
                        if reason == "max_output_tokens" {
                            self.acc.finish_reason = Some("length".to_string());
                        }
                    }
                }
                out.extend(self.acc.terminal());
            }
            "error" => {
                let msg = v
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("Responses stream error")
                    .to_string();
                out.push(StreamEvent::Error(msg));
                self.acc.done = true;
            }
            _ => {}
        }
        out
    }

    fn finish(&mut self) -> Vec<StreamEvent> {
        self.acc.terminal()
    }
}

// ── Anthropic Messages ────────────────────────────────────────────────────────

#[derive(Default)]
pub struct AnthropicParser {
    acc: ToolAccumulator,
    /// content-block index → tool call index. Anthropic numbers *blocks*, and a
    /// block may be text, thinking or tool_use; only tool_use blocks consume a
    /// tool-call slot.
    block_to_tool: std::collections::HashMap<u32, u32>,
    next_tool_index: u32,
}

impl StreamParser for AnthropicParser {
    /// True once this parser emitted its own terminal (`message_stop`, or an
    /// `error` event). Without it, an `error` event that arrives in the final
    /// unterminated line would be followed by a bogus "stream ended without a
    /// completion terminator".
    fn saw_terminal(&self) -> bool {
        self.acc.done
    }

    fn feed_line(&mut self, line: &str) -> Vec<StreamEvent> {
        let Some(data) = strip_sse(line) else {
            return Vec::new();
        };
        let Ok(v) = serde_json::from_str::<Value>(data) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let event_type = v.get("type").and_then(|t| t.as_str()).unwrap_or("");

        match event_type {
            "message_start" => {
                if let Some(u) = v.get("message").and_then(|m| m.get("usage")) {
                    if let Some(parsed) = usage_tokens_style(u) {
                        self.acc.usage = Some(parsed);
                    }
                }
            }
            "content_block_start" => {
                let index = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as u32;
                if let Some(block) = v.get("content_block") {
                    if block.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                        let tool_index = self.next_tool_index;
                        self.next_tool_index += 1;
                        self.block_to_tool.insert(index, tool_index);
                        let slot = self.acc.slot(tool_index);
                        let id = block
                            .get("id")
                            .and_then(|i| i.as_str())
                            .unwrap_or("")
                            .to_string();
                        let name = block
                            .get("name")
                            .and_then(|n| n.as_str())
                            .unwrap_or("")
                            .to_string();
                        self.acc.calls[slot].0 = id.clone();
                        self.acc.calls[slot].1 = name.clone();
                        out.push(StreamEvent::ToolCallStart {
                            index: tool_index,
                            id,
                            name,
                            thought_signature: None,
                        });
                    }
                }
            }
            "content_block_delta" => {
                let index = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as u32;
                if let Some(delta) = v.get("delta") {
                    match delta.get("type").and_then(|t| t.as_str()) {
                        Some("text_delta") => {
                            if let Some(t) = delta.get("text").and_then(|t| t.as_str()) {
                                if !t.is_empty() {
                                    out.push(StreamEvent::ContentDelta(t.to_string()));
                                }
                            }
                        }
                        Some("thinking_delta") => {
                            if let Some(t) = delta.get("thinking").and_then(|t| t.as_str()) {
                                if !t.is_empty() {
                                    out.push(StreamEvent::ReasoningDelta {
                                        text: t.to_string(),
                                        replayable: false,
                                    });
                                }
                            }
                        }
                        Some("input_json_delta") => {
                            // Arguments arrive as partial JSON text, exactly like
                            // OpenAI's `arguments` deltas.
                            if let Some(p) = delta.get("partial_json").and_then(|p| p.as_str()) {
                                if !p.is_empty() {
                                    if let Some(tool_index) =
                                        self.block_to_tool.get(&index).copied()
                                    {
                                        out.push(StreamEvent::ToolCallArgsDelta {
                                            index: tool_index,
                                            args: p.to_string(),
                                        });
                                    }
                                }
                            }
                        }
                        // `signature_delta` carries the thinking signature; it is
                        // protocol replay state with no user-visible content.
                        _ => {}
                    }
                }
            }
            "message_delta" => {
                if let Some(d) = v.get("delta") {
                    if let Some(reason) = d.get("stop_reason").and_then(|r| r.as_str()) {
                        // Normalise Anthropic's vocabulary onto OpenAI's so the
                        // ReAct loop's `tool_calls`/`stop` branching is unchanged.
                        self.acc.finish_reason = Some(match reason {
                            "tool_use" => "tool_calls".to_string(),
                            "end_turn" | "stop_sequence" => "stop".to_string(),
                            // Both are "the output was cut off by a limit, and
                            // resending the same request cuts it off identically".
                            // `model_context_window_exceeded` is new on Claude
                            // 4.5+ (input + max_tokens over the window); mapping
                            // it to `length` is what stops the react loop from
                            // treating it as a transient fault and retrying a
                            // request that cannot succeed — and from mis-reading
                            // a truncated tool call as "the model truncated".
                            "max_tokens" | "model_context_window_exceeded" => "length".to_string(),
                            other => other.to_string(),
                        });
                    }
                }
                // message_delta carries the *output* token count; message_start
                // carried the input. Merge rather than replace, or the input
                // tokens are lost and `normalized_input()` under-reports.
                if let Some(u) = v.get("usage") {
                    if let Some(parsed) = usage_tokens_style(u) {
                        match &mut self.acc.usage {
                            Some(existing) => {
                                if parsed.completion_tokens > 0 {
                                    existing.completion_tokens = parsed.completion_tokens;
                                }
                                if parsed.total_tokens > 0 {
                                    existing.total_tokens = parsed.total_tokens;
                                }
                            }
                            None => self.acc.usage = Some(parsed),
                        }
                    }
                }
            }
            "message_stop" => {
                out.extend(self.acc.terminal());
            }
            "error" => {
                let msg = v
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("Anthropic stream error")
                    .to_string();
                out.push(StreamEvent::Error(msg));
                self.acc.done = true;
            }
            // `ping` and `content_block_stop` carry nothing we need.
            _ => {}
        }
        out
    }

    fn finish(&mut self) -> Vec<StreamEvent> {
        self.acc.terminal()
    }
}

// ── Gemini ────────────────────────────────────────────────────────────────────

/// Gemini `finishReason` values that mean the provider **refused** to produce
/// the answer. Kept in sync with the relay's own rejection list
/// (`relay/channel/gemini/relay-gemini.go`).
const GEMINI_BLOCKED_FINISH_REASONS: &[&str] = &[
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
];

#[derive(Default)]
pub struct GeminiParser {
    acc: ToolAccumulator,
    next_tool_index: u32,
    /// A candidate reported a real `finishReason`.
    ///
    /// Gemini has no `message_stop` / `[DONE]` frame: the last candidate simply
    /// carries `finishReason`, and further frames may still follow it (a
    /// trailing usage-only frame is common). So `feed_line` must **not**
    /// terminate there — that would drop the usage — and the `Done` is deferred
    /// to `finish()`. This flag is what tells the transport that the stream
    /// really completed instead of being severed.
    saw_finish_reason: bool,
}

impl StreamParser for GeminiParser {
    fn feed_line(&mut self, line: &str) -> Vec<StreamEvent> {
        let Some(data) = strip_sse(line) else {
            return Vec::new();
        };
        let Ok(v) = serde_json::from_str::<Value>(data) else {
            return Vec::new();
        };
        let mut out = Vec::new();

        if let Some(err) = v.get("error") {
            let msg = err
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("Gemini returned an error")
                .to_string();
            out.push(StreamEvent::Error(msg));
            self.acc.done = true;
            return out;
        }

        if let Some(u) = v.get("usageMetadata") {
            // Gemini's field names differ from OpenAI's; map them explicitly.
            let mut usage = UsageInfo::default();
            usage.prompt_tokens = u
                .get("promptTokenCount")
                .and_then(|n| n.as_u64())
                .unwrap_or(0);
            // 【计费口径】Gemini 3+ 把思考 token 单独计在 `thoughtsTokenCount`，
            // **不包含**在 `candidatesTokenCount` 里。此前只读后者，于是 HIGH /
            // XHIGH 档位下思考开销全部漏计（admin 侧 `billing_usage.go` 明确按
            // `CandidatesTokenCount + ThoughtsTokenCount` 算完成量，口径一致）。
            // `totalTokenCount` 已经含它，所以只加到 completion，不动 total。
            let thoughts_tokens = u
                .get("thoughtsTokenCount")
                .and_then(|n| n.as_u64())
                .unwrap_or(0);
            usage.completion_tokens = u
                .get("candidatesTokenCount")
                .and_then(|n| n.as_u64())
                .unwrap_or(0)
                .saturating_add(thoughts_tokens);
            usage.total_tokens = u
                .get("totalTokenCount")
                .and_then(|n| n.as_u64())
                .unwrap_or(0);
            usage.cache_read_tokens = u
                .get("cachedContentTokenCount")
                .and_then(|n| n.as_u64())
                .unwrap_or(0);
            self.acc.usage = Some(usage);
        }

        for cand in v
            .get("candidates")
            .and_then(|c| c.as_array())
            .cloned()
            .unwrap_or_default()
        {
            if let Some(reason) = cand.get("finishReason").and_then(|r| r.as_str()) {
                // `FINISH_REASON_UNSPECIFIED` (and an empty string) mean "not
                // finished yet"; only a real reason is a terminal signal.
                let trimmed = reason.trim();
                if !trimmed.is_empty() && trimmed != "FINISH_REASON_UNSPECIFIED" {
                    self.saw_finish_reason = true;
                    if GEMINI_BLOCKED_FINISH_REASONS.contains(&trimmed) {
                        // A blocked stream really did end, so it must not also be
                        // reported as truncated — but it must not be presented as
                        // a completed answer either: `finish()` would synthesise
                        // `Done("safety")`, which the react loop reads as a
                        // normal stop and renders as an empty reply with no
                        // explanation at all. One explicit error instead.
                        out.push(StreamEvent::Error(format!(
                            "Gemini blocked the response (finishReason={trimmed})"
                        )));
                        self.acc.done = true;
                        return out;
                    }
                }
                self.acc.finish_reason = Some(match reason {
                    // Gemini's vocabulary → OpenAI's, so the loop is unchanged.
                    "STOP" => "stop".to_string(),
                    "MAX_TOKENS" => "length".to_string(),
                    other => other.to_ascii_lowercase(),
                });
            }
            let Some(parts) = cand
                .get("content")
                .and_then(|c| c.get("parts"))
                .and_then(|p| p.as_array())
            else {
                continue;
            };
            for part in parts {
                // `thought: true` marks a reasoning part; it must not be rendered
                // as answer text.
                let is_thought = part
                    .get("thought")
                    .and_then(|t| t.as_bool())
                    .unwrap_or(false);
                if let Some(text) = part.get("text").and_then(|t| t.as_str()) {
                    if !text.is_empty() {
                        out.push(if is_thought {
                            // Gemini's `thought` part is display-only: Gemini has no
                            // `reasoning_content` request field, so replaying it back
                            // would be an unknown field on the next request.
                            StreamEvent::ReasoningDelta {
                                text: text.to_string(),
                                replayable: false,
                            }
                        } else {
                            StreamEvent::ContentDelta(text.to_string())
                        });
                    }
                }
                if let Some(fc) = part.get("functionCall") {
                    // Gemini delivers a function call **whole** (name + args in one
                    // part), so start and args are emitted together.
                    let name = fc
                        .get("name")
                        .and_then(|n| n.as_str())
                        .unwrap_or("")
                        .to_string();
                    let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                    // 【Gemini 3+ 协议状态】`thoughtSignature` 是 **part 级**字段，
                    // 与 `functionCall` 平级（不是它的子字段），必须在同一个 part 上
                    // 原样读出来并跟着这条调用回到下一个请求；Gemini 3 起缺失即 400
                    // `Function call is missing a thought_signature in functionCall
                    // parts`。它只在**本 part** 上取——官方明确要求签名不能挪到别的
                    // part 上，也不能与另一个签名合并，所以这里绝不跨 part 继承。
                    //
                    // 并行调用时上游只给**第一个** part 签名，其余天然为空，与官方
                    // 约定一致（回放时也只有第一个需要带）。空串按「没有」处理，避免
                    // 把一个非法空签名写回请求。
                    let thought_signature = part
                        .get("thoughtSignature")
                        .and_then(|s| s.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string());
                    let idx = self.next_tool_index;
                    self.next_tool_index += 1;
                    let slot = self.acc.slot(idx);
                    // Gemini gives no call id; synthesise a stable one so the
                    // tool-result pairing in the next request has something to key on.
                    let id = format!("gemini-call-{}", idx);
                    self.acc.calls[slot].0 = id.clone();
                    self.acc.calls[slot].1 = name.clone();
                    if !name.is_empty() {
                        out.push(StreamEvent::ToolCallStart {
                            index: idx,
                            id,
                            name,
                            thought_signature,
                        });
                        let args_str = args.to_string();
                        out.push(StreamEvent::ToolCallArgsDelta {
                            index: idx,
                            args: args_str,
                        });
                    }
                }
            }
        }
        out
    }

    fn finish(&mut self) -> Vec<StreamEvent> {
        self.acc.terminal()
    }

    /// Gemini's terminator is `finishReason` on the last candidate, which is
    /// **not** a terminal event (a trailing usage-only frame may still follow),
    /// so the transport has to be told that this stream completed on its own.
    /// Without it every complete Gemini stream is reported as truncated.
    fn saw_terminal(&self) -> bool {
        self.saw_finish_reason || self.acc.done
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(standard: &str, api_url: &str, model_id: &str) -> ModelConfig {
        ModelConfig {
            name: model_id.into(),
            standard: standard.into(),
            api_url: api_url.into(),
            api_key: "sk-test".into(),
            model: model_id.into(),
            ..Default::default()
        }
    }

    // ── Resolution ────────────────────────────────────────────────────────────

    /// Every value the settings UI offers must resolve to a real dialect. This is
    /// the regression that made the dropdown decorative: four of the five options
    /// silently produced an OpenAI request.
    #[test]
    fn every_ui_standard_option_resolves() {
        assert_eq!(
            Dialect::resolve(&model("openai", "https://api.openai.com/v1", "gpt-4o")),
            Dialect::OpenAiChat
        );
        assert_eq!(
            Dialect::resolve(&model(
                "openai-responses",
                "https://api.openai.com/v1",
                "gpt-5"
            )),
            Dialect::OpenAiResponses
        );
        assert_eq!(
            Dialect::resolve(&model(
                "anthropic",
                "https://api.anthropic.com",
                "claude-sonnet-4"
            )),
            Dialect::AnthropicMessages
        );
        assert_eq!(
            Dialect::resolve(&model(
                "gemini",
                "https://generativelanguage.googleapis.com",
                "gemini-2.5-pro"
            )),
            Dialect::GeminiGenerate
        );
    }

    /// `anthropic-messages` is the constant Java uses; it must resolve too.
    #[test]
    fn java_dialect_constants_resolve() {
        for s in ["anthropic", "anthropic-messages"] {
            assert_eq!(
                Dialect::resolve(&model(s, "https://x", "m")),
                Dialect::AnthropicMessages,
                "{}",
                s
            );
        }
        assert_eq!(
            Dialect::resolve(&model("openai-completions", "https://x/v1", "m")),
            Dialect::OpenAiChat
        );
    }

    /// A blank `standard` must still work when the URL names the endpoint. Users
    /// paste full URLs constantly, and `standard` defaults to `"openai"` in the
    /// config deserialiser — so without this, a pasted Anthropic URL would be
    /// treated as OpenAI.
    #[test]
    fn url_fallback_recovers_a_missing_standard() {
        assert_eq!(
            Dialect::resolve(&model(
                "",
                "https://api.anthropic.com/v1/messages",
                "claude-x"
            )),
            Dialect::AnthropicMessages
        );
        assert_eq!(
            Dialect::resolve(&model("", "https://x/v1/responses", "gpt-5")),
            Dialect::OpenAiResponses
        );
        assert_eq!(
            Dialect::resolve(&model(
                "",
                "https://x/v1beta/models/gemini-2.5-pro:generateContent",
                "gemini-2.5-pro"
            )),
            Dialect::GeminiGenerate
        );
    }

    /// Model-name heuristic is the last resort.
    #[test]
    fn model_name_is_the_last_resort() {
        assert_eq!(
            Dialect::resolve(&model("", "https://proxy.example.com", "gemini-2.5-flash")),
            Dialect::GeminiGenerate
        );
        assert_eq!(
            Dialect::resolve(&model("", "https://proxy.example.com", "claude-3-5-sonnet")),
            Dialect::AnthropicMessages
        );
        // Unknown → OpenAI chat, the widest-compatible default.
        assert_eq!(
            Dialect::resolve(&model("", "https://proxy.example.com", "some-model")),
            Dialect::OpenAiChat
        );
    }

    /// `provider` is the fallback for `standard` (`standard_or_provider`), and
    /// Java's `OpenaiResponsesDialect` documents `provider: "openai-responses"` as
    /// the way to select it.
    #[test]
    fn provider_field_is_honoured_when_standard_is_blank() {
        let mut m = model("", "https://api.openai.com/v1", "gpt-5");
        m.provider = "openai-responses".into();
        assert_eq!(Dialect::resolve(&m), Dialect::OpenAiResponses);
    }

    // ── Endpoints ─────────────────────────────────────────────────────────────

    #[test]
    fn endpoints_match_each_provider() {
        assert_eq!(
            Dialect::OpenAiChat.endpoint(&model("openai", "https://api.openai.com/v1", "m"), true),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            Dialect::OpenAiResponses.endpoint(
                &model("openai-responses", "https://api.openai.com/v1", "m"),
                true
            ),
            "https://api.openai.com/v1/responses"
        );
        assert_eq!(
            Dialect::AnthropicMessages
                .endpoint(&model("anthropic", "https://api.anthropic.com", "m"), true),
            "https://api.anthropic.com/v1/messages"
        );
    }

    /// Gemini's URL embeds the model id and flips verb with streaming, and must
    /// carry `?alt=sse` or the response is a JSON array rather than a stream.
    #[test]
    fn gemini_endpoint_embeds_model_and_sse_flag() {
        let m = model(
            "gemini",
            "https://generativelanguage.googleapis.com",
            "gemini-2.5-pro",
        );
        let stream = Dialect::GeminiGenerate.endpoint(&m, true);
        assert!(
            stream.contains("/models/gemini-2.5-pro:streamGenerateContent"),
            "{}",
            stream
        );
        assert!(stream.contains("alt=sse"), "missing alt=sse: {}", stream);
        let plain = Dialect::GeminiGenerate.endpoint(&m, false);
        assert!(plain.contains(":generateContent"), "{}", plain);
        assert!(!plain.contains("streamGenerateContent"), "{}", plain);
        assert!(!plain.contains("alt=sse"), "{}", plain);
    }

    /// A user who pasted the full endpoint must not get a path appended.
    #[test]
    fn a_full_endpoint_url_is_not_extended() {
        let m = model(
            "anthropic",
            "https://api.anthropic.com/v1/messages",
            "claude-x",
        );
        assert_eq!(
            Dialect::AnthropicMessages.endpoint(&m, true),
            "https://api.anthropic.com/v1/messages"
        );
        let m3 = model("openai", "https://x/v1/chat/completions", "g");
        assert_eq!(
            Dialect::OpenAiChat.endpoint(&m3, true),
            "https://x/v1/chat/completions"
        );
    }

    /// Trailing slashes must not produce `//v1/messages`.
    #[test]
    fn trailing_slash_is_normalised() {
        let m = model("anthropic", "https://api.anthropic.com/", "claude-x");
        assert_eq!(
            Dialect::AnthropicMessages.endpoint(&m, true),
            "https://api.anthropic.com/v1/messages"
        );
    }

    // ── Auth headers ──────────────────────────────────────────────────────────

    /// Each provider's auth scheme. A `Bearer` token sent to Anthropic is a 401
    /// that reads like a bad key, which is why this is tested per dialect.
    #[test]
    fn auth_headers_follow_the_provider() {
        let m = model("x", "https://h", "m");
        let anthropic: std::collections::HashMap<_, _> = Dialect::AnthropicMessages
            .auth_headers(&m)
            .into_iter()
            .collect();
        assert_eq!(
            anthropic.get("x-api-key").map(|s| s.as_str()),
            Some("sk-test")
        );
        assert_eq!(
            anthropic.get("anthropic-version").map(|s| s.as_str()),
            Some("2023-06-01")
        );
        assert!(
            !anthropic.contains_key("Authorization"),
            "Anthropic must not get a Bearer header"
        );

        let gemini: std::collections::HashMap<_, _> = Dialect::GeminiGenerate
            .auth_headers(&m)
            .into_iter()
            .collect();
        assert_eq!(
            gemini.get("x-goog-api-key").map(|s| s.as_str()),
            Some("sk-test")
        );
        assert!(!gemini.contains_key("Authorization"));

        for d in [Dialect::OpenAiChat, Dialect::OpenAiResponses] {
            let h: std::collections::HashMap<_, _> = d.auth_headers(&m).into_iter().collect();
            assert_eq!(
                h.get("Authorization").map(|s| s.as_str()),
                Some("Bearer sk-test")
            );
        }
    }

    /// No key configured → no credential header at all (local proxies).
    #[test]
    fn a_missing_key_produces_no_auth_header() {
        let mut m = model("openai", "http://localhost:8080", "local-model");
        m.api_key = String::new();
        assert!(Dialect::OpenAiChat.auth_headers(&m).is_empty());
        // Anthropic still needs its version header.
        let h: std::collections::HashMap<_, _> = Dialect::AnthropicMessages
            .auth_headers(&m)
            .into_iter()
            .collect();
        assert!(!h.contains_key("x-api-key"));
        assert!(h.contains_key("anthropic-version"));
    }

    // ── Request bodies ────────────────────────────────────────────────────────

    fn tool_def() -> ToolDefinition {
        ToolDefinition::new(
            "read",
            "Read a file",
            json!({"type":"object","properties":{}}),
        )
    }

    #[test]
    fn openai_chat_body_keeps_the_existing_shape() {
        let req = DialectRequest {
            model: "gpt-4o".into(),
            messages: vec![ChatMessage::system("sys"), ChatMessage::user("hi")],
            tools: vec![tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert_eq!(b["model"], "gpt-4o");
        assert_eq!(b["stream"], true);
        assert_eq!(b["messages"][0]["role"], "system");
        assert_eq!(b["messages"][1]["content"], "hi");
        // Chat completions nests tools under `function`.
        assert_eq!(b["tools"][0]["function"]["name"], "read");
        // Usage must be requested or the meter never sees real counts.
        assert_eq!(b["stream_options"]["include_usage"], true);
        // No thinking level → no reasoning_effort (sending it to a non-reasoning
        // model is a 400).
        assert!(b.get("reasoning_effort").is_none());
    }

    /// grok-4.7 的思考档必须真的写进请求。此前 `contains("grok-4")` 把它判成
    /// 「不支持 reasoning_effort」，选择器拿到空列表，前端只剩「默认」。
    #[test]
    fn grok_4_7_effort_reaches_each_protocol() {
        let req = DialectRequest {
            model: "grok-4.7".into(),
            messages: vec![ChatMessage::user("hi")],
            stream: true,
            thinking: Some("xhigh".into()),
            ..Default::default()
        };
        assert_eq!(
            Dialect::OpenAiChat.request_body(&req)["reasoning_effort"],
            "xhigh"
        );
        assert_eq!(
            Dialect::OpenAiResponses.request_body(&req)["reasoning"]["effort"],
            "xhigh"
        );
        // Messages 端点收 output_config.effort，不能再整段丢掉。
        let a = Dialect::AnthropicMessages.request_body(&req);
        assert_eq!(a["output_config"]["effort"], "xhigh");
        assert!(a.get("thinking").is_none(), "Grok 不收 budget_tokens");

        // 初代 grok-4 传 reasoning_effort 会 400，任何协议都不能发。
        let legacy = DialectRequest {
            model: "grok-4".into(),
            thinking: Some("high".into()),
            ..req
        };
        assert!(Dialect::OpenAiChat
            .request_body(&legacy)
            .get("reasoning_effort")
            .is_none());
        assert!(Dialect::OpenAiResponses
            .request_body(&legacy)
            .get("reasoning")
            .is_none());
        assert!(Dialect::AnthropicMessages
            .request_body(&legacy)
            .get("output_config")
            .is_none());
    }

    /// The thinking level the user picked must actually reach the wire. Before
    /// this, `/web/chat/thinking/select` persisted a value nothing ever read.
    ///
    /// The Anthropic assertions use a **legacy** model id on purpose: on Claude
    /// 4.7+ the same level travels as `output_config.effort` instead, which
    /// `modern_claude_uses_adaptive_thinking_and_effort` covers.
    #[test]
    fn thinking_level_reaches_each_protocol() {
        let req = DialectRequest {
            model: "claude-sonnet-4-5-20250929".into(),
            messages: vec![ChatMessage::user("hi")],
            stream: true,
            thinking: Some("high".into()),
            ..Default::default()
        };
        assert_eq!(
            Dialect::OpenAiChat.request_body(&req)["reasoning_effort"],
            "high"
        );
        assert_eq!(
            Dialect::OpenAiResponses.request_body(&req)["reasoning"]["effort"],
            "high"
        );
        let a = Dialect::AnthropicMessages.request_body(&req);
        assert_eq!(a["thinking"]["type"], "enabled");
        assert!(a["thinking"]["budget_tokens"].as_u64().unwrap() > 0);
        let g = Dialect::GeminiGenerate.request_body(&req);
        // A Gemini dialect receiving a non-Gemini model id must not fabricate a
        // Gemini thinking field.
        assert!(g["generationConfig"].get("thinkingConfig").is_none());

        let gemini_req = DialectRequest {
            model: "gemini-2.5-flash".into(),
            ..req
        };
        let g = Dialect::GeminiGenerate.request_body(&gemini_req);
        assert_eq!(
            g["generationConfig"]["thinkingConfig"]["thinkingBudget"],
            16384
        );
    }

    /// 【报障回归】Claude 4.7 及以后拒绝 `thinking:{type:"enabled"}`，必须发
    /// `{"type":"adaptive"}` + `output_config.effort`。此前无条件发 enabled，
    /// claude-opus-5-5 每次都 400：
    /// `claude-opus-5-5 requires adaptive thinking; omit thinking or use
    /// thinking.type=adaptive and output_config.effort`。
    #[test]
    fn modern_claude_uses_adaptive_thinking_and_effort() {
        for model in [
            "claude-opus-5-5",
            "claude-opus-5",
            "claude-sonnet-5-5",
            "claude-haiku-5-5",
            "claude-opus-4-8",
            "claude-opus-4-7",
            "claude-sonnet-4-6",
            "claude-opus-4-6",
        ] {
            let req = DialectRequest {
                model: model.into(),
                messages: vec![ChatMessage::user("hi")],
                thinking: Some("high".into()),
                ..Default::default()
            };
            let b = Dialect::AnthropicMessages.request_body(&req);
            assert_eq!(
                b["thinking"]["type"], "adaptive",
                "{model} 必须用 adaptive: {b}"
            );
            assert!(
                b["thinking"].get("budget_tokens").is_none(),
                "{model} 发 budget_tokens 会被 400: {b}"
            );
            assert_eq!(b["output_config"]["effort"], "high", "{model}: {b}");
            // 默认 display 是 omitted，思考块会是空串；必须显式要摘要。
            assert_eq!(b["thinking"]["display"], "summarized", "{model}: {b}");
        }
    }

    /// 【报障回归】用户选「最高档」却发出 high。DeepSeek 的原厂 effort 只有
    /// `none/low/high/max`（api-docs.deepseek.com/guides/thinking_mode），此前
    /// `reasoning::selectable_codes` 没有 DeepSeek 分支、`deepseek_effort` 也不
    /// 存在：下拉最高只到 high，且 thinking 开关从未发出。
    #[test]
    fn deepseek_max_reaches_the_wire_on_every_dialect() {
        for model in ["deepseek-flash", "deepseek-v4-pro", "DeepSeek-Flash"] {
            let req = DialectRequest {
                model: model.into(),
                messages: vec![ChatMessage::user("hi")],
                thinking: Some("max".into()),
                ..Default::default()
            };

            // Anthropic 格式：thinking.type + output_config.effort。
            let a = Dialect::AnthropicMessages.request_body(&req);
            assert_eq!(a["thinking"]["type"], "enabled", "{model}: {a}");
            assert_eq!(
                a["output_config"]["effort"], "max",
                "{model} 最高档必须是 max: {a}"
            );
            assert!(
                a["thinking"].get("budget_tokens").is_none(),
                "{model} 无 budget_tokens: {a}"
            );

            // OpenAI chat：thinking 开关 + reasoning_effort。
            let c = Dialect::OpenAiChat.request_body(&req);
            assert_eq!(c["thinking"]["type"], "enabled", "{model}: {c}");
            assert_eq!(
                c["reasoning_effort"], "max",
                "{model} 最高档必须是 max: {c}"
            );

            // Responses：reasoning.effort。
            let r = Dialect::OpenAiResponses.request_body(&req);
            assert_eq!(
                r["reasoning"]["effort"], "max",
                "{model} 最高档必须是 max: {r}"
            );
        }
    }

    /// `none` 在 DeepSeek 上是「关思考」，不是「最小档」：官方把它定义成 toggle，
    /// 且 Anthropic 格式必须发 `type:"disabled"`，不能发 `output_config.effort=none`。
    #[test]
    fn deepseek_none_disables_thinking_instead_of_setting_an_effort() {
        let req = DialectRequest {
            model: "deepseek-flash".into(),
            messages: vec![ChatMessage::user("hi")],
            thinking: Some("none".into()),
            ..Default::default()
        };
        let a = Dialect::AnthropicMessages.request_body(&req);
        assert_eq!(a["thinking"]["type"], "disabled", "{a}");
        assert!(
            a.get("output_config").is_none(),
            "none 不能当 effort 发: {a}"
        );

        let c = Dialect::OpenAiChat.request_body(&req);
        assert_eq!(c["thinking"]["type"], "disabled", "{c}");
        assert!(
            c.get("reasoning_effort").is_none(),
            "none 不能当 effort 发: {c}"
        );
    }

    /// DeepSeek 官方映射表把 minimal→low、medium/xhigh→high、ultra→max 折叠掉。
    /// 原样透传这些字面量等于让用户选一个和 high 等价的档位。
    #[test]
    fn deepseek_folds_levels_that_are_not_distinguishable() {
        for (level, expected) in [
            ("minimal", "low"),
            ("low", "low"),
            ("medium", "high"),
            ("high", "high"),
            ("xhigh", "high"),
            ("max", "max"),
            ("ultra", "max"),
        ] {
            assert_eq!(deepseek_effort(level), Some(expected), "{level}");
        }
        assert_eq!(deepseek_effort("auto"), None);
        assert_eq!(deepseek_effort(""), None);
    }

    /// 【报障回归】MiniMax 选最高档只到 high。原厂（platform.minimax.io
    /// text-anthropic-api）要求 adaptive thinking + `output_config.effort`，档位
    /// low/medium/high/xhigh/max 且省略时默认 max。此前 MiniMax 落到
    /// `claude_version` → BudgetTokens，而 `anthropic_thinking_budget` 没有 `max`
    /// 分支，选 max 实际发的是 4096——和 medium 同值。
    #[test]
    fn minimax_max_reaches_output_config_effort() {
        for model in [
            "MiniMax-M4",
            "MiniMax-M4-Highspeed",
            "MiniMax-M3.1-Flash",
            "minimax-m4",
        ] {
            for level in ["low", "medium", "high", "xhigh", "max"] {
                let req = DialectRequest {
                    model: model.into(),
                    messages: vec![ChatMessage::user("hi")],
                    thinking: Some(level.into()),
                    ..Default::default()
                };
                let b = Dialect::AnthropicMessages.request_body(&req);
                assert_eq!(b["thinking"]["type"], "adaptive", "{model}/{level}: {b}");
                assert_eq!(b["output_config"]["effort"], level, "{model}/{level}: {b}");
                assert!(
                    b["thinking"].get("budget_tokens").is_none(),
                    "{model} 不认 budget_tokens: {b}"
                );
            }
        }
    }

    /// MiniMax 不支持 `none`：`thinking.type="disabled"`（含 effort=none）会 2013。
    /// 选了也必须被丢弃，让原厂默认（effort=max）生效，而不是把请求打成错误。
    #[test]
    fn minimax_never_sends_none_or_disabled() {
        let req = DialectRequest {
            model: "MiniMax-M4".into(),
            messages: vec![ChatMessage::user("hi")],
            thinking: Some("none".into()),
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        assert!(b.get("thinking").is_none(), "M4 拒收 disabled: {b}");
        assert!(b.get("output_config").is_none(), "MiniMax 不认 none: {b}");
    }

    /// MiniMax-M3 不支持调节思考深度（忽略 output_config.effort），发什么都是假的。
    #[test]
    fn minimax_m3_emits_no_thinking_control() {
        let req = DialectRequest {
            model: "MiniMax-M3".into(),
            messages: vec![ChatMessage::user("hi")],
            thinking: Some("max".into()),
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        assert!(b.get("thinking").is_none(), "M3 无可用思考开关: {b}");
        assert!(b.get("output_config").is_none(), "M3 忽略 effort: {b}");
    }

    /// 旧模型必须保持 budget_tokens 形状：adaptive 在 4.5 及更早是 400。
    #[test]
    fn legacy_claude_keeps_budget_tokens() {
        for model in [
            "claude-sonnet-4-5-20250929",
            "claude-opus-4-5",
            "claude-haiku-4-5",
            "claude-sonnet-4-20250514",
            "claude-3-5-sonnet-20241022",
        ] {
            let req = DialectRequest {
                model: model.into(),
                messages: vec![ChatMessage::user("hi")],
                thinking: Some("high".into()),
                ..Default::default()
            };
            let b = Dialect::AnthropicMessages.request_body(&req);
            assert_eq!(b["thinking"]["type"], "enabled", "{model}: {b}");
            assert!(
                b["thinking"]["budget_tokens"].as_u64().unwrap() > 0,
                "{model}: {b}"
            );
            assert!(
                b.get("output_config").is_none(),
                "{model} 不认 output_config: {b}"
            );
        }
    }

    /// 认不出的模型 id 必须回落到旧形状，而不是赌 adaptive。
    #[test]
    fn unparsable_claude_id_falls_back_to_budget_tokens() {
        for model in ["claude", "claude-custom-proxy", "my-claude-alias-20250101"] {
            let req = DialectRequest {
                model: model.into(),
                messages: vec![ChatMessage::user("hi")],
                thinking: Some("high".into()),
                ..Default::default()
            };
            let b = Dialect::AnthropicMessages.request_body(&req);
            assert_eq!(b["thinking"]["type"], "enabled", "{model}: {b}");
        }
    }

    /// 没选档位（auto）时，现代模型也必须显式发 adaptive——省略 thinking
    /// 字段在 4.7/4.8 上等于「关闭思考」，与 auto 的语义相反。
    #[test]
    fn modern_claude_without_a_level_still_asks_for_adaptive() {
        let req = DialectRequest {
            model: "claude-opus-5-5".into(),
            messages: vec![ChatMessage::user("hi")],
            thinking: None,
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        assert_eq!(b["thinking"]["type"], "adaptive", "{b}");
        assert!(
            b.get("output_config").is_none(),
            "无档位时不应注入 effort: {b}"
        );
    }

    /// effort 只接受文档列出的五个值；未知档位必须省略字段而不是原样透传
    /// （原样透传是 400）。
    #[test]
    fn unknown_level_omits_effort_instead_of_forwarding_it() {
        let req = DialectRequest {
            model: "claude-opus-5-5".into(),
            messages: vec![ChatMessage::user("hi")],
            thinking: Some("turbo".into()),
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        assert_eq!(b["thinking"]["type"], "adaptive");
        assert!(b.get("output_config").is_none(), "未知档位不得透传: {b}");
    }

    /// 【官方 schema】`ReasoningEffort` 已包含 `xhigh`，必须原样透传而不是钳成
    /// `high`（钳位等于让 UI 上能选的档位永远到不了线上）。
    #[test]
    fn xhigh_is_clamped_for_openai() {
        let req = DialectRequest {
            model: "m".into(),
            messages: vec![ChatMessage::user("hi")],
            thinking: Some("xhigh".into()),
            ..Default::default()
        };
        assert_eq!(
            Dialect::OpenAiChat.request_body(&req)["reasoning_effort"],
            "xhigh"
        );
    }

    /// "auto" means provider default: the field must be absent, not `"auto"`.
    #[test]
    fn auto_thinking_omits_the_field() {
        let req = DialectRequest {
            model: "m".into(),
            messages: vec![ChatMessage::user("hi")],
            thinking: Some("auto".into()),
            ..Default::default()
        };
        assert!(Dialect::OpenAiChat
            .request_body(&req)
            .get("reasoning_effort")
            .is_none());
    }

    /// Anthropic's thinking budget must fit inside `max_tokens`, or the API
    /// rejects the request outright. Pinned on a **legacy** model: the budget
    /// only exists in that shape.
    #[test]
    fn anthropic_thinking_budget_fits_inside_max_tokens() {
        let req = DialectRequest {
            model: "claude-sonnet-4-5".into(),
            messages: vec![ChatMessage::user("hi")],
            max_tokens: Some(2000),
            thinking: Some("xhigh".into()),
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        let budget = b["thinking"]["budget_tokens"].as_u64().unwrap();
        let max = b["max_tokens"].as_u64().unwrap();
        assert!(
            budget < max,
            "budget {} must be < max_tokens {}",
            budget,
            max
        );
    }

    /// 【报障同族回归】legacy Claude 选「最高档」必须真的强于 xhigh。
    ///
    /// `anthropic_thinking_budget` 此前没有 `max` 分支，落到 `_ => 4096`——与 medium
    /// 同值，用户选最高档实际发出去的是 medium。档位表却给 legacy Claude 与所有走
    /// anthropic 壳的未知别名都发了五档 ladder。
    #[test]
    fn legacy_claude_max_is_stronger_than_xhigh_and_leaves_room_for_output() {
        let body_for = |level: &str, max_tokens: Option<u32>| {
            let req = DialectRequest {
                model: "claude-sonnet-4-5".into(),
                messages: vec![ChatMessage::user("hi")],
                max_tokens,
                thinking: Some(level.into()),
                ..Default::default()
            };
            Dialect::AnthropicMessages.request_body(&req)
        };
        let xhigh = body_for("xhigh", None)["thinking"]["budget_tokens"]
            .as_u64()
            .unwrap();
        let max = body_for("max", None)["thinking"]["budget_tokens"]
            .as_u64()
            .unwrap();
        assert!(max > xhigh, "max({max}) must exceed xhigh({xhigh})");
        // 默认 max_tokens=32000 下必须给正文留出余量：调用处只钳到 max_tokens-1，
        // 那只防 400，挡不住「思考吃光预算、正文为空」。
        let default_max = body_for("max", None)["max_tokens"].as_u64().unwrap();
        assert!(
            max + 4096 < default_max,
            "max({max}) must leave real output room under default max_tokens({default_max})"
        );
        // 显式小窗口下仍必须合法（不 400）。
        let small = body_for("max", Some(2000));
        assert!(
            small["thinking"]["budget_tokens"].as_u64().unwrap() < 2000,
            "{small}"
        );
    }

    #[test]
    fn anthropic_body_uses_its_own_shapes() {
        let req = DialectRequest {
            model: "claude-sonnet-4".into(),
            messages: vec![
                ChatMessage::system("you are helpful"),
                ChatMessage::user("hi"),
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "call_1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{\"file_path\":\"a.rs\"}".into(),
                    },
                }]),
                ChatMessage::tool_result("call_1", "contents"),
            ],
            tools: vec![tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        // System is a top-level string, not a message.
        assert_eq!(b["system"], "you are helpful");
        assert!(b["messages"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m["role"] != "system"));
        // max_tokens is mandatory for Anthropic.
        assert!(b["max_tokens"].as_u64().unwrap() > 0);
        // Tools use `input_schema`, not `parameters`.
        assert_eq!(b["tools"][0]["name"], "read");
        assert!(b["tools"][0].get("input_schema").is_some());
        assert!(b["tools"][0].get("parameters").is_none());
        // Assistant tool call → `tool_use` block with parsed input.
        let assistant = &b["messages"][1];
        assert_eq!(assistant["role"], "assistant");
        assert_eq!(assistant["content"][0]["type"], "tool_use");
        assert_eq!(assistant["content"][0]["id"], "call_1");
        assert_eq!(assistant["content"][0]["input"]["file_path"], "a.rs");
        // Tool result → a *user* turn with a `tool_result` block.
        let tool_msg = &b["messages"][2];
        assert_eq!(tool_msg["role"], "user");
        assert_eq!(tool_msg["content"][0]["type"], "tool_result");
        assert_eq!(tool_msg["content"][0]["tool_use_id"], "call_1");
    }

    /// Parallel tool results must merge into ONE user turn: Anthropic rejects two
    /// consecutive user messages, and a parallel batch produces exactly that.
    #[test]
    fn anthropic_merges_consecutive_tool_results() {
        let req = DialectRequest {
            model: "claude".into(),
            messages: vec![
                ChatMessage::user("go"),
                ChatMessage::assistant_with_tools(vec![
                    ToolCall {
                        id: "c1".into(),
                        call_type: "function".into(),
                        thought_signature: None,
                        function: FunctionCall {
                            name: "read".into(),
                            arguments: "{}".into(),
                        },
                    },
                    ToolCall {
                        id: "c2".into(),
                        call_type: "function".into(),
                        thought_signature: None,
                        function: FunctionCall {
                            name: "grep".into(),
                            arguments: "{}".into(),
                        },
                    },
                ]),
                ChatMessage::tool_result("c1", "one"),
                ChatMessage::tool_result("c2", "two"),
            ],
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        let msgs = b["messages"].as_array().unwrap();
        let last = msgs.last().unwrap();
        assert_eq!(last["role"], "user");
        let blocks = last["content"].as_array().unwrap();
        assert_eq!(
            blocks.len(),
            2,
            "both results must share one user turn: {}",
            last
        );
        assert_eq!(blocks[0]["tool_use_id"], "c1");
        assert_eq!(blocks[1]["tool_use_id"], "c2");
        // No two user turns in a row anywhere.
        for w in msgs.windows(2) {
            assert!(
                !(w[0]["role"] == "user" && w[1]["role"] == "user"),
                "consecutive user turns: {}",
                b["messages"]
            );
        }
    }

    /// Regression guard for the TODO resume calibration, and for every other
    /// plain `ChatMessage::user` injection (interjections, auto-rethink, loop
    /// reminders): the kernel appends a user turn directly after the user's own
    /// message, and Anthropic answers that with
    /// `400 messages: roles must alternate between "user" and "assistant"` —
    /// which would make the resume feature break the very turn it adds. The two
    /// strict-alternation dialects must fold adjacent same-role turns instead of
    /// forwarding them.
    #[test]
    fn strict_dialects_fold_consecutive_user_turns() {
        let req = DialectRequest {
            model: "m".into(),
            messages: vec![
                ChatMessage::user("continue"),
                ChatMessage::user("[TODO] resume calibration snapshot"),
            ],
            ..Default::default()
        };
        for (label, dialect, key) in [
            ("anthropic", Dialect::AnthropicMessages, "messages"),
            ("gemini", Dialect::GeminiGenerate, "contents"),
        ] {
            let body = dialect.request_body(&req);
            let turns = body[key].as_array().unwrap();
            assert_eq!(
                1,
                turns.len(),
                "{label} forwarded two user turns in a row: {turns:?}"
            );
            // Folding must keep both texts, not drop one.
            let flat = serde_json::to_string(&turns[0]).unwrap();
            assert!(
                flat.contains("continue"),
                "{label} lost the first turn: {flat}"
            );
            assert!(
                flat.contains("calibration"),
                "{label} lost the second turn: {flat}"
            );
        }
    }

    /// A tool result is itself a user turn here, so calibration text arriving
    /// after one merges into the *same* turn. `tool_result` must still lead: it
    /// pairs with the `tool_use` block in the assistant turn above, and a text
    /// block ahead of it breaks that pairing contract.
    #[test]
    fn merged_user_turn_keeps_tool_result_before_text() {
        let req = DialectRequest {
            model: "claude".into(),
            messages: vec![
                ChatMessage::user("go"),
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result("c1", "file body"),
                ChatMessage::user("[TODO] resume calibration"),
            ],
            ..Default::default()
        };
        let body = Dialect::AnthropicMessages.request_body(&req);
        let turns = body["messages"].as_array().unwrap();
        assert_eq!(3, turns.len(), "user/assistant/merged-user: {turns:?}");
        let blocks = turns[2]["content"].as_array().unwrap();
        assert_eq!(2, blocks.len(), "{blocks:?}");
        assert_eq!(
            "tool_result", blocks[0]["type"],
            "tool_result must lead: {blocks:?}"
        );
        assert_eq!("text", blocks[1]["type"], "{blocks:?}");
        assert_eq!("c1", blocks[0]["tool_use_id"]);
    }

    /// The fold must be inert on an ordinary alternating history: a lone text
    /// turn keeps Anthropic's bare-string `content`, so requests that already
    /// worked go out byte-for-byte as before. Without this the merge would be a
    /// silent wire-format change for every normal chat turn.
    #[test]
    fn an_alternating_history_keeps_its_wire_shape() {
        let req = DialectRequest {
            model: "claude".into(),
            messages: vec![ChatMessage::user("hi"), ChatMessage::assistant("yo")],
            ..Default::default()
        };
        let body = Dialect::AnthropicMessages.request_body(&req);
        let turns = body["messages"].as_array().unwrap();
        assert_eq!(2, turns.len());
        assert!(
            turns[0]["content"].is_string(),
            "plain text must stay a string, not become a block array: {}",
            turns[0]
        );
        assert_eq!("hi", turns[0]["content"].as_str().unwrap());
    }

    /// The case the hand-rolled merge gave up on: a tool result folding into a
    /// user turn whose content is still a bare string. The old code required an
    /// array and otherwise emitted two consecutive user turns — and once merged,
    /// the `tool_result` has to be reordered ahead of the text.
    #[test]
    fn tool_result_merged_into_a_text_turn_is_reordered_ahead() {
        let req = DialectRequest {
            model: "claude".into(),
            messages: vec![
                ChatMessage::user("interjected note"),
                ChatMessage::tool_result("c9", "tool body"),
            ],
            ..Default::default()
        };
        let body = Dialect::AnthropicMessages.request_body(&req);
        let turns = body["messages"].as_array().unwrap();
        assert_eq!(
            1,
            turns.len(),
            "string content blocked the merge: {turns:?}"
        );
        let blocks = turns[0]["content"].as_array().unwrap();
        assert_eq!(2, blocks.len(), "{blocks:?}");
        assert_eq!(
            "tool_result", blocks[0]["type"],
            "result must lead: {blocks:?}"
        );
        assert_eq!("text", blocks[1]["type"], "{blocks:?}");
    }

    /// Anthropic rejects `temperature` alongside extended thinking — and on
    /// Claude 4.7+/5.x it rejects it on **every** request regardless of
    /// thinking, so the legacy-only case must pin a legacy model id.
    #[test]
    fn anthropic_drops_temperature_when_thinking() {
        let req = DialectRequest {
            model: "claude-sonnet-4-5".into(),
            messages: vec![ChatMessage::user("hi")],
            temperature: Some(0.7),
            thinking: Some("high".into()),
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        assert!(b.get("temperature").is_none(), "{}", b);
        assert!(b.get("thinking").is_some());

        let req2 = DialectRequest {
            thinking: None,
            ..req
        };
        let t = Dialect::AnthropicMessages.request_body(&req2)["temperature"]
            .as_f64()
            .unwrap();
        assert!((t - 0.7).abs() < 1e-6, "temperature {}", t);
    }

    /// 【报障回归】现代模型上 temperature 是无条件 400（与 thinking 无关）。
    /// 旧门控 `req.thinking.is_none()` 会在默认档位下放它出去。
    #[test]
    fn modern_claude_never_sends_temperature() {
        for thinking in [None, Some("high".to_string())] {
            let req = DialectRequest {
                model: "claude-opus-5-5".into(),
                messages: vec![ChatMessage::user("hi")],
                temperature: Some(0.7),
                thinking,
                ..Default::default()
            };
            let b = Dialect::AnthropicMessages.request_body(&req);
            assert!(
                b.get("temperature").is_none(),
                "现代 Claude 上 temperature 必 400: {b}"
            );
        }
    }

    /// 预算下限 1024 与「必须小于 max_tokens」在 max_tokens<=1024 时无法同时
    /// 满足；此时必须省略 thinking，而不是发出一个必被 400 的 body。
    #[test]
    fn budget_that_cannot_fit_is_omitted_rather_than_sent_invalid() {
        let req = DialectRequest {
            model: "claude-sonnet-4-5".into(),
            messages: vec![ChatMessage::user("hi")],
            max_tokens: Some(512),
            thinking: Some("high".into()),
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        assert!(
            b.get("thinking").is_none(),
            "预算装不下时必须省略，否则 400: {b}"
        );
    }

    /// `model_context_window_exceeded`（Claude 4.5+）与 `max_tokens` 同属「重发
    /// 也一样截断」，必须映射为 length，否则 react 层会把它当瞬时故障徒劳重试。
    #[test]
    fn context_window_overflow_maps_to_length() {
        let mut parser = AnthropicParser::default();
        let mut events = parser.feed_line(
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"model_context_window_exceeded\"}}",
        );
        events.extend(parser.feed_line("data: {\"type\":\"message_stop\"}"));
        let done = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::Done { finish_reason, .. } => Some(finish_reason.clone()),
                _ => None,
            })
            .expect("stream must terminate");
        assert_eq!(done, "length");
    }

    /// Anthropic rejects an empty content array on an assistant turn.
    #[test]
    fn anthropic_never_emits_an_empty_content_array() {
        let req = DialectRequest {
            model: "claude".into(),
            messages: vec![
                ChatMessage::user("hi"),
                ChatMessage {
                    role: Role::Assistant,
                    content: None,
                    tool_calls: None,
                    tool_call_id: None,
                    name: None,
                    reasoning_content: None,
                },
            ],
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        let assistant = &b["messages"][1];
        assert!(
            !assistant["content"].as_array().unwrap().is_empty(),
            "{}",
            assistant
        );
    }

    /// 【回归 · MiniMax MaaS 400001】空 assistant 回合的填充块**不得**是空文本。
    ///
    /// Anthropic 明令拒绝空白 `text` 块（"text content blocks must contain
    /// non-whitespace text"），网关统一报成 400001。该回合真实可达：整轮输出只有
    /// `reasoning_content`（长思考模型把预算烧在思考上、没吐出答案）时，assistant
    /// 消息就是 `content: None` + 无 tool_calls，正好落进 `blocks.is_empty()` 分支。
    #[test]
    fn anthropic_empty_assistant_turn_uses_non_blank_filler() {
        let req = DialectRequest {
            model: "minimax-m4".into(),
            messages: vec![
                ChatMessage::user("hi"),
                ChatMessage {
                    role: Role::Assistant,
                    content: None,
                    tool_calls: None,
                    tool_call_id: None,
                    name: None,
                    reasoning_content: None,
                },
            ],
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        let blocks = b["messages"][1]["content"]
            .as_array()
            .expect("content must be a block array");
        assert_eq!(blocks.len(), 1, "{}", b);
        assert_eq!(blocks[0]["type"], "text");
        let text = blocks[0]["text"].as_str().expect("filler must be a string");
        assert!(
            !text.trim().is_empty(),
            "Anthropic rejects a blank text block; this is a 400001 through a gateway: {}",
            b
        );
    }

    /// 【回归 · Gemini `functionResponse.name` 恒为空】名字必须从 tool_call_id 反查。
    ///
    /// Gemini 用**函数名**而非 call id 配对 `functionResponse`，而本内核从不给 tool
    /// 消息设 `name`（`ChatMessage::tool_result` 硬编码 `None`），旧实现
    /// `unwrap_or_default()` 于是每轮工具结果都发 `"name": ""` —— Gemini 判 400
    /// `INVALID_ARGUMENT`（找不到对应的 `functionCall`）。
    #[test]
    fn gemini_function_response_resolves_name_from_tool_call_id() {
        let req = DialectRequest {
            model: "gemini".into(),
            messages: vec![
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result("c1", "file body"),
            ],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        let name = &b["contents"][1]["parts"][0]["functionResponse"]["name"];
        assert_eq!(
            name, "read",
            "name must be recovered from the call id: {}",
            b
        );
    }

    /// 显式 `name` 仍然优先于反查（不破坏未来可能设置 name 的调用方）。
    #[test]
    fn gemini_function_response_prefers_an_explicit_name() {
        let mut tool_msg = ChatMessage::tool_result("c1", "file body");
        tool_msg.name = Some("explicit".into());
        let req = DialectRequest {
            model: "gemini".into(),
            messages: vec![
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                tool_msg,
            ],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        assert_eq!(
            b["contents"][1]["parts"][0]["functionResponse"]["name"],
            "explicit"
        );
    }

    /// 带图片的工具结果同样要拿到名字（视觉通道与配对修复必须同时成立）。
    #[test]
    fn gemini_function_response_with_images_also_resolves_name() {
        let req = DialectRequest {
            model: "gemini".into(),
            messages: vec![
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result_with_images(
                    "c1",
                    "saw it",
                    vec!["data:image/png;base64,AAAA".into()],
                ),
            ],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        let fr = &b["contents"][1]["parts"][0]["functionResponse"];
        assert_eq!(fr["name"], "read", "{}", b);
        assert_eq!(fr["response"]["inlineData"]["mimeType"], "image/png");
    }

    /// 孤儿 tool 结果（找不到对应 tool_call）行为不变：不编造名字。
    #[test]
    fn gemini_function_response_without_a_matching_call_stays_empty() {
        let req = DialectRequest {
            model: "gemini".into(),
            messages: vec![ChatMessage::tool_result("orphan", "file body")],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        assert_eq!(b["contents"][0]["parts"][0]["functionResponse"]["name"], "");
    }

    /// Data URLs must be split: Anthropic does not accept `data:` URLs.
    #[test]
    fn anthropic_splits_data_url_images() {
        let req = DialectRequest {
            model: "claude".into(),
            messages: vec![ChatMessage::user_with_images(
                "look",
                vec!["data:image/png;base64,AAAA".to_string()],
            )],
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        let img = &b["messages"][0]["content"][1];
        assert_eq!(img["type"], "image");
        assert_eq!(img["source"]["type"], "base64");
        assert_eq!(img["source"]["media_type"], "image/png");
        assert_eq!(img["source"]["data"], "AAAA");
    }

    #[test]
    fn responses_body_uses_input_and_instructions() {
        let req = DialectRequest {
            model: "gpt-5".into(),
            messages: vec![ChatMessage::system("sys"), ChatMessage::user("hi")],
            tools: vec![tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        assert_eq!(b["instructions"], "sys");
        assert_eq!(b["input"][0]["role"], "user");
        assert_eq!(b["input"][0]["content"][0]["type"], "input_text");
        // Responses tools are FLAT, not nested under `function`.
        assert_eq!(b["tools"][0]["name"], "read");
        assert!(b["tools"][0].get("function").is_none(), "{}", b["tools"][0]);
        assert!(
            b.get("messages").is_none(),
            "Responses has no `messages` key"
        );
    }

    /// Sending `output_text` back out is a hard 400; **every** input item must
    /// use `input_text`, including a replayed assistant turn (an
    /// `output_text` part is only legal on a `ResponseOutputMessage`, which
    /// additionally requires `id` + `status`).
    #[test]
    fn responses_never_sends_output_text_as_input() {
        let req = DialectRequest {
            model: "gpt-5".into(),
            messages: vec![
                ChatMessage::user("q"),
                ChatMessage::assistant("a"),
                ChatMessage::tool_result("c1", "result"),
            ],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let s = b.to_string();
        // output_text may only appear on an assistant message item, never on input.
        let user_item = &b["input"][0];
        assert_eq!(user_item["content"][0]["type"], "input_text");
        assert_eq!(b["input"][1]["content"][0]["type"], "input_text");
        assert!(
            !s.contains("output_text"),
            "output_text must never be sent as input: {}",
            s
        );
        assert!(s.contains("function_call_output"), "{}", s);
        assert_eq!(b["input"][2]["call_id"], "c1");
    }

    /// 【报障回归 · 官方 schema】`FunctionToolCall.arguments` is
    /// `type: string` (required) in both chat completions and Responses. The
    /// old code parsed it into a JSON object and sent that, and the provider
    /// answered 400: `Invalid type for 'input[N].arguments': expected a string,
    /// but got an object instead.`
    #[test]
    fn responses_function_call_arguments_stay_a_json_string() {
        let req = DialectRequest {
            model: "gpt-5".into(),
            messages: vec![
                ChatMessage::user("q"),
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "call_1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{\"file_path\":\"a.rs\"}".into(),
                    },
                }]),
            ],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let call = &b["input"][1];
        assert_eq!(call["type"], "function_call");
        assert_eq!(call["call_id"], "call_1");
        assert_eq!(call["name"], "read");
        let args = &call["arguments"];
        assert!(
            args.is_string(),
            "arguments must be a string, got: {}",
            args
        );
        assert_eq!(args.as_str().unwrap(), "{\"file_path\":\"a.rs\"}");
    }

    /// An argument payload the model emitted that is not valid JSON must still
    /// be transmitted verbatim — replacing it with `{}` would silently turn a
    /// recoverable call into a wrong one.
    #[test]
    fn responses_function_call_arguments_survive_invalid_json() {
        let req = DialectRequest {
            model: "gpt-5".into(),
            messages: vec![ChatMessage::assistant_with_tools(vec![ToolCall {
                id: "call_1".into(),
                call_type: "function".into(),
                thought_signature: None,
                function: FunctionCall {
                    name: "read".into(),
                    arguments: "{\"a\":".into(),
                },
            }])],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        assert_eq!(b["input"][0]["arguments"].as_str().unwrap(), "{\"a\":");
    }

    /// 【官方 schema】`FunctionCallOutputItemParam.output` is
    /// `oneOf: [string, content-part array]`. A tool result that happens to be
    /// valid JSON must stay a **string** — the old code parsed it and sent the
    /// object, which is a 400.
    #[test]
    fn responses_tool_output_stays_a_string_even_when_it_is_json() {
        let req = DialectRequest {
            model: "gpt-5".into(),
            messages: vec![
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result("c1", "{\"ok\":true}"),
                ChatMessage::tool_result("c2", "42"),
            ],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let o1 = &b["input"][1]["output"];
        assert!(o1.is_string(), "output must be a string, got: {}", o1);
        assert_eq!(o1.as_str().unwrap(), "{\"ok\":true}");
        let o2 = &b["input"][2]["output"];
        assert!(
            o2.is_string(),
            "a bare number must not become a JSON number: {}",
            o2
        );
        assert_eq!(o2.as_str().unwrap(), "42");
    }

    /// 【2026-12-25 · DeepSeek Responses 思考不回放】DeepSeek 的 Responses 端点要求
    /// 工具轮之前有一条明文 reasoning item（缺了即 400），但内容只校验非空。中转
    /// `normalizeResponsesReasoningReplay` 只修缺失/空文本，见到非空 `reasoning_text`
    /// 就原样透传——所以占位符必须由内核先发出，真实思维链一个字节都不许上 wire。
    #[test]
    fn responses_deepseek_replays_a_placeholder_never_the_real_chain() {
        let cot = "思考：先定位根因，再改方言层。".repeat(50);
        let mut with_call = ChatMessage::assistant_with_reasoning("我先读一下", &cot);
        with_call.tool_calls = Some(vec![ToolCall {
            id: "c1".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: FunctionCall {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]);
        // 工具结果之后恢复的那一步：没有工具调用，但官方同样要求它前面有 reasoning。
        let resumed = ChatMessage::assistant_with_reasoning("修好了", &cot);
        let req = DialectRequest {
            model: "deepseek-v4.1-flash".into(),
            messages: vec![
                ChatMessage::user("task"),
                with_call,
                ChatMessage::tool_result("c1", "ok"),
                resumed,
            ],
            tools: vec![tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let text = b.to_string();
        assert!(
            !text.contains("先定位根因"),
            "真实思维链不得出现在 Responses 请求体里: {text}"
        );
        let items = b["input"].as_array().expect("input 必须是数组");
        let reasoning_items: Vec<&Value> = items
            .iter()
            .filter(|it| it["type"].as_str() == Some("reasoning"))
            .collect();
        assert_eq!(
            reasoning_items.len(),
            2,
            "工具轮与恢复轮各需要一条 reasoning item: {text}"
        );
        for item in reasoning_items {
            assert_eq!(
                item["content"][0]["text"].as_str(),
                Some(REASONING_REPLAY_PLACEHOLDER),
                "reasoning 内容必须是占位符: {item}"
            );
        }
        // reasoning item 必须紧挨在它覆盖的那一步前面，否则官方配对不上。
        // 工具轮：reasoning → function_call → 正文；恢复轮：reasoning → 正文。
        let kinds: Vec<String> = items
            .iter()
            .map(|it| {
                it["type"]
                    .as_str()
                    .unwrap_or(it["role"].as_str().unwrap_or("?"))
                    .to_string()
            })
            .collect();
        assert_eq!(
            kinds,
            vec![
                "message".to_string(),
                "reasoning".to_string(),
                "function_call".to_string(),
                "message".to_string(),
                "function_call_output".to_string(),
                "reasoning".to_string(),
                "message".to_string(),
            ],
            "reasoning item 必须紧挨在它覆盖的步骤前面: {text}"
        );
    }

    /// 思考关掉（`reasoning.effort=none`）就没有 thinking mode 要满足：中转同样直接
    /// 放行，内核不该凭空多发 reasoning item。
    #[test]
    fn responses_deepseek_with_thinking_off_sends_no_reasoning_item() {
        let mut with_call = ChatMessage::assistant_with_reasoning("看一下", "真实思考");
        with_call.tool_calls = Some(vec![ToolCall {
            id: "c1".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: FunctionCall {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]);
        let req = DialectRequest {
            model: "deepseek-chat".into(),
            messages: vec![ChatMessage::user("task"), with_call],
            tools: vec![tool_def()],
            thinking: Some("none".into()),
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let text = b.to_string();
        assert!(!text.contains("\"type\":\"reasoning\""), "{text}");
        assert!(
            !text.contains("真实思考"),
            "关掉思考时真实思维链更不能上 wire: {text}"
        );
        assert_eq!(b["reasoning"]["effort"], "none");
    }

    /// 非 DeepSeek 的 Responses 端点不认 reasoning item：凭空加是未知字段 400，
    /// 真实思维链也不能借这条路径泄漏出去。
    #[test]
    fn responses_non_deepseek_never_emits_a_reasoning_item() {
        let mut with_call = ChatMessage::assistant_with_reasoning("看一下", "真实思考");
        with_call.tool_calls = Some(vec![ToolCall {
            id: "c1".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: FunctionCall {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]);
        let req = DialectRequest {
            model: "gpt-5".into(),
            messages: vec![
                ChatMessage::user("task"),
                with_call,
                ChatMessage::tool_result("c1", "ok"),
                ChatMessage::assistant_with_reasoning("结论", "真实思考"),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let text = b.to_string();
        assert!(!text.contains("\"type\":\"reasoning\""), "{text}");
        assert!(!text.contains("真实思考"), "{text}");
    }

    /// 【与中转分组语义对拍 · 偏差①】空 assistant 轮（无正文、无工具调用）在 wire 上
    /// **不产生任何 item**，所以它不能带出一条孤立的 reasoning item——按消息位置补就会
    /// 留下一个后面什么都没有的 item。中转按 wire 分组，对它同样不补。
    #[test]
    fn responses_deepseek_never_emits_an_orphan_reasoning_item() {
        let mut with_call = ChatMessage::assistant_with_reasoning("我先读一下", "cot");
        with_call.tool_calls = Some(vec![ToolCall {
            id: "c1".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: FunctionCall {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]);
        let empty_turn = ChatMessage {
            role: Role::Assistant,
            content: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            reasoning_content: Some("整轮只有思考".into()),
        };
        let req = DialectRequest {
            model: "deepseek-v4.1-flash".into(),
            messages: vec![
                ChatMessage::user("task"),
                with_call,
                ChatMessage::tool_result("c1", "ok"),
                empty_turn,
                ChatMessage::assistant_with_reasoning("修好了", "cot"),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let items = b["input"].as_array().expect("input 必须是数组");
        // 空轮不留 item，所以只剩两组：工具轮一组、恢复轮一组，各一条占位符。
        assert_eq!(
            items
                .iter()
                .filter(|it| it["type"].as_str() == Some("reasoning"))
                .count(),
            2,
            "空 assistant 轮不得带出孤立 reasoning item: {}",
            b
        );
        // 每条 reasoning 的下一条必须是它覆盖的 step item，不能是空轮留下的空位。
        for (i, it) in items.iter().enumerate() {
            if it["type"].as_str() == Some("reasoning") {
                let next = items.get(i + 1).expect("reasoning 不得是最后一个 item");
                let kind = next["type"].as_str().unwrap_or("");
                assert!(
                    kind == "function_call" || kind == "message",
                    "reasoning 后面必须紧跟 step item，实际是 {kind}: {}",
                    b
                );
            }
        }
    }

    /// 【与中转分组语义对拍 · 偏差②】连续 assistant 轮在 wire 上同属一组，只在组首放
    /// **一条**占位符。按消息位置逐条补会发出两条，官方只认组首那条。
    #[test]
    fn responses_deepseek_emits_one_reasoning_item_per_group() {
        let mut first = ChatMessage::assistant_with_reasoning("先读 A", "cot");
        first.tool_calls = Some(vec![ToolCall {
            id: "c1".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: FunctionCall {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]);
        let mut second = ChatMessage::assistant_with_reasoning("再读 B", "cot");
        second.tool_calls = Some(vec![ToolCall {
            id: "c2".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: FunctionCall {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]);
        let req = DialectRequest {
            model: "deepseek-v4.1-flash".into(),
            messages: vec![ChatMessage::user("task"), first, second],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let items = b["input"].as_array().expect("input 必须是数组");
        assert_eq!(
            items
                .iter()
                .filter(|it| it["type"].as_str() == Some("reasoning"))
                .count(),
            1,
            "连续 assistant 轮同属一组，只补一条: {}",
            b
        );
        assert_eq!(items[0]["role"], "user");
        assert_eq!(items[1]["type"], "reasoning", "占位符必须在组首: {}", b);
    }

    /// 【与中转分组语义对拍 · 偏差③】`Role::System` 只进 `instructions`、**不产生
    /// item**，所以它不隔断「工具结果 → 恢复轮」。按消息把它当隔断会漏补占位符，
    /// 直连官方端点即 400。
    #[test]
    fn responses_deepseek_system_message_does_not_break_the_resumed_step() {
        let mut with_call = ChatMessage::assistant_with_reasoning("我先读一下", "cot");
        with_call.tool_calls = Some(vec![ToolCall {
            id: "c1".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: FunctionCall {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]);
        let req = DialectRequest {
            model: "deepseek-v4.1-flash".into(),
            messages: vec![
                ChatMessage::user("task"),
                with_call,
                ChatMessage::tool_result("c1", "ok"),
                ChatMessage::system("中途注入的提醒"),
                ChatMessage::assistant_with_reasoning("修好了", "cot"),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let items = b["input"].as_array().expect("input 必须是数组");
        let kinds: Vec<&str> = items
            .iter()
            .map(|it| it["type"].as_str().unwrap_or("?"))
            .collect();
        assert_eq!(
            kinds,
            vec![
                "message",
                "reasoning",
                "function_call",
                "message",
                "function_call_output",
                "reasoning",
                "message",
            ],
            "System 不产生 item，恢复轮仍须补占位符: {}",
            b
        );
        assert!(
            b["instructions"]
                .as_str()
                .is_some_and(|s| s.contains("中途注入的提醒")),
            "System 仍然进 instructions: {}",
            b
        );
    }

    /// 纯文本轮（没有工具调用、前面也不是工具结果）不补占位符：凭空多发一个 item
    /// 没有协议依据，中转对它同样不补。
    #[test]
    fn responses_deepseek_plain_text_turn_gets_no_reasoning_item() {
        let req = DialectRequest {
            model: "deepseek-v4.1-flash".into(),
            messages: vec![
                ChatMessage::user("task"),
                ChatMessage::assistant_with_reasoning("直接回答", "cot"),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        assert!(
            !b.to_string().contains("\"type\":\"reasoning\""),
            "纯文本轮不得补占位符: {}",
            b
        );
    }

    /// 占位符必须与中转 `normalizeResponsesReasoningReplay` 的 placeholder 同形，
    /// 否则中转见到后不会原样保留，两侧结果分叉。
    #[test]
    fn responses_reasoning_placeholder_matches_the_relay_shape() {
        // 与中转 `responses_reasoning.go` 里的 placeholder 字面量逐字段一致。
        let relay: Value = serde_json::from_str(
            r#"{"type":"reasoning","summary":[],"content":[{"type":"reasoning_text","text":" "}]}"#,
        )
        .unwrap();
        assert_eq!(responses_reasoning_placeholder_item(), relay);
        assert_eq!(
            responses_reasoning_placeholder_item()["content"][0]["text"].as_str(),
            Some(REASONING_REPLAY_PLACEHOLDER),
            "占位符内容必须恒为单空格"
        );
    }

    /// 【官方 schema】`ChatCompletionRequestToolMessage.content` only allows
    /// `text` parts, so an image must move to a follow-up user message.
    #[test]
    fn openai_chat_tool_message_keeps_images_out_of_the_tool_content() {
        let req = DialectRequest {
            model: "gpt".into(),
            messages: vec![ChatMessage::tool_result_with_images(
                "c1",
                "saw it",
                vec!["data:image/png;base64,AAAA".into()],
            )],
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        let tool_msg = &b["messages"][0];
        assert_eq!(tool_msg["role"], "tool");
        assert_eq!(tool_msg["tool_call_id"], "c1");
        // Tool content is a plain string: no image part inside it.
        assert_eq!(tool_msg["content"], "saw it");
        assert!(tool_msg["content"].is_string());
        // The image rides on a user message, which is the documented shape.
        let img_msg = &b["messages"][1];
        assert_eq!(img_msg["role"], "user");
        assert_eq!(img_msg["content"][1]["type"], "image_url");
        assert_eq!(
            img_msg["content"][1]["image_url"]["url"],
            "data:image/png;base64,AAAA"
        );
    }

    /// 【官方 schema】chat completions deprecated `max_tokens` in favour of
    /// `max_completion_tokens` ("not compatible with o-series models").
    #[test]
    fn openai_chat_uses_max_completion_tokens() {
        let req = DialectRequest {
            model: "o3".into(),
            messages: vec![ChatMessage::user("hi")],
            max_tokens: Some(2048),
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert_eq!(b["max_completion_tokens"], 2048);
        assert!(
            b.get("max_tokens").is_none(),
            "deprecated field must not be sent: {}",
            b
        );
    }

    /// 【官方 schema】`ReasoningEffort` is
    /// `none|minimal|low|medium|high|xhigh|max`; `xhigh`/`max` must reach the
    /// wire instead of being clamped/dropped.
    #[test]
    fn openai_reasoning_effort_forwards_the_full_official_enum() {
        for level in ["none", "minimal", "low", "medium", "high", "xhigh", "max"] {
            let req = DialectRequest {
                model: "gpt-5.6".into(),
                messages: vec![ChatMessage::user("hi")],
                thinking: Some(level.into()),
                ..Default::default()
            };
            assert_eq!(
                Dialect::OpenAiChat.request_body(&req)["reasoning_effort"],
                level,
                "chat completions must forward {level}"
            );
            assert_eq!(
                Dialect::OpenAiResponses.request_body(&req)["reasoning"]["effort"],
                level,
                "Responses must forward {level}"
            );
        }
    }

    /// `FunctionToolParam.strict` omitted means "the server tries strict
    /// validation", which rejects MCP-derived schemas. It must be stated.
    #[test]
    fn responses_tool_declares_non_strict() {
        let req = DialectRequest {
            model: "gpt-5".into(),
            messages: vec![ChatMessage::user("hi")],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        assert_eq!(b["tools"][0]["strict"], false);
        assert_eq!(b["tools"][0]["type"], "function");
        assert_eq!(b["tools"][0]["name"], "read");
    }

    /// Responses reports cache reads under `input_tokens_details.cached_tokens`;
    /// without reading it the ledger always shows a 0% cache-hit rate.
    #[test]
    fn responses_usage_reads_nested_cache_details() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":10,"total_tokens":110,"input_tokens_details":{"cached_tokens":64,"cache_write_tokens":8}}}}"#,
            ],
        );
        let usage = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::Done { usage, .. } => usage.clone(),
                _ => None,
            })
            .expect("completed event must carry usage");
        assert_eq!(usage.prompt_tokens, 100);
        assert_eq!(usage.completion_tokens, 10);
        assert_eq!(usage.effective_cache_read(), 64);
        assert_eq!(usage.cache_creation_tokens, 8);
    }

    /// A `response.failed` must surface the provider's reason, not a bare
    /// "failed".
    #[test]
    fn responses_failed_event_surfaces_the_provider_reason() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.failed","response":{"status":"failed","error":{"message":"upstream overloaded"}}}"#,
            ],
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, StreamEvent::Error(m) if m.contains("upstream overloaded"))),
            "{:?}",
            events
        );
    }

    /// 【报障回归】`response.incomplete` 是**正常终止事件**，不是故障。官方
    /// `ResponseIncompleteEvent` 用来报告「响应以 incomplete 结束」，
    /// `incomplete_details.reason` 是 `max_output_tokens`（输出被上限截断）或
    /// `steered`（在安全边界停止）。把它当 Error 会：丢掉已解析的 usage、
    /// 跳过 `terminal()` 导致永远不发 Done、并让 react 层对一条「必然同样截断」
    /// 的请求重试满 modelRetries 后整轮报错——用户永远看不到已经生成的内容。
    #[test]
    fn responses_incomplete_terminates_normally_instead_of_erroring() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.output_text.delta","delta":"partial answer"}"#,
                r#"data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":31,"output_tokens":7,"total_tokens":38}}}"#,
            ],
        );
        assert!(
            !events.iter().any(|e| matches!(e, StreamEvent::Error(_))),
            "incomplete 是正常终止，不得产生 Error: {:?}",
            events
        );
        let done = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::Done {
                    finish_reason,
                    usage,
                } => Some((finish_reason.clone(), usage.clone())),
                _ => None,
            })
            .expect("incomplete 必须仍然发 Done，否则流永远不终止");
        // max_output_tokens 是 Responses 的 finish_reason:"length"。
        assert_eq!(
            done.0, "length",
            "截断必须映射为 length（react 层据此停止重试）"
        );
        // usage 必须在终止前送达，否则上下文计量与压缩校准拿不到真实 token 数。
        assert_eq!(
            done.1
                .expect("incomplete 事件上的 usage 不能丢")
                .completion_tokens,
            7
        );
        // 已生成的内容必须保留。
        assert!(
            events
                .iter()
                .any(|e| matches!(e, StreamEvent::ContentDelta(t) if t.contains("partial answer"))),
            "{:?}",
            events
        );
    }

    /// `steered` 不是输出截断，不得被误报成 `length`（那会让 react 层放弃重试
    /// 一条本可继续的请求）；也仍然不能是 Error。
    #[test]
    fn responses_incomplete_steered_keeps_its_own_finish_reason() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"steered"}}}"#,
            ],
        );
        assert!(
            !events.iter().any(|e| matches!(e, StreamEvent::Error(_))),
            "{:?}",
            events
        );
        let reason = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::Done { finish_reason, .. } => Some(finish_reason.clone()),
                _ => None,
            })
            .expect("必须终止");
        assert_ne!(reason, "length", "steered 不是输出截断: {}", reason);
    }

    // ─── 视觉通道：read 磁盘图片随 tool 消息出站 ──────────────────────

    /// 各方言必须把工具消息携带的图片送进模型视觉通道，不得静默丢弃。
    /// 这是 read 磁盘图片能力的出站半边（入站半边见 builtin read 测试）。
    #[test]
    fn openai_tool_message_with_image_serialises_natively() {
        // 官方 schema：`ChatCompletionRequestToolMessage.content` 只支持 text part，
        // 因此工具消息本身保持纯字符串，图片改挂到紧随其后的 user 消息上。
        let req = DialectRequest {
            model: "gpt".into(),
            messages: vec![ChatMessage::tool_result_with_images(
                "c1",
                "saw it",
                vec!["data:image/png;base64,AAAA".into()],
            )],
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        let m = &b["messages"][0];
        assert_eq!(m["role"], "tool");
        assert_eq!(m["tool_call_id"], "c1");
        assert_eq!(m["content"], "saw it");
        let img = &b["messages"][1];
        assert_eq!(img["role"], "user");
        assert_eq!(img["content"][1]["type"], "image_url");
        assert_eq!(
            img["content"][1]["image_url"]["url"],
            "data:image/png;base64,AAAA"
        );
    }

    #[test]
    fn anthropic_tool_result_carries_image_block() {
        let req = DialectRequest {
            model: "claude".into(),
            messages: vec![
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result_with_images(
                    "c1",
                    "saw it",
                    vec!["data:image/png;base64,AAAA".into()],
                ),
            ],
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        let tool_turn = &b["messages"][1];
        assert_eq!(tool_turn["role"], "user");
        // `tool_result` must stay first (it pairs with the `tool_use` above) and
        // its `content` must be the plain string form — no nested image block.
        let result_block = &tool_turn["content"][0];
        assert_eq!(result_block["type"], "tool_result");
        assert_eq!(
            result_block["content"], "saw it",
            "tool_result.content must stay a plain string: {}",
            result_block
        );
        // The image rides as a **sibling** block of the same user turn.
        let img = &tool_turn["content"][1];
        assert_eq!(img["type"], "image");
        assert_eq!(img["source"]["media_type"], "image/png");
        assert_eq!(img["source"]["data"], "AAAA");
    }

    /// 【回归 · MiniMax MaaS 400001】图片块**不得**嵌在 `tool_result.content` 里。
    ///
    /// Anthropic 官方文档允许嵌套，但那是整份 schema 里最宽松、也最常被各家
    /// Anthropic 兼容网关重写的一处：MiniMax 的 MaaS（经 anthropic 协议中转）
    /// 直接拒收，报 `400001 invalid_request_error "the request was rejected by
    /// an internal MaaS component"`。实测每一次 `read` 磁盘图片之后的下一轮请求
    /// 都被拒，且 payload 恒定 → 重试 10 次全部同样失败。
    #[test]
    fn anthropic_tool_result_never_nests_image_blocks() {
        let req = DialectRequest {
            model: "minimax-m4".into(),
            messages: vec![
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result_with_images(
                    "c1",
                    "saw it",
                    vec!["data:image/png;base64,AAAA".into()],
                ),
            ],
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        let s = b.to_string();
        // No image block anywhere inside a tool_result payload.
        let result_block = &b["messages"][1]["content"][0];
        assert!(
            !result_block["content"].to_string().contains("\"image\""),
            "image must not be nested in tool_result.content: {}",
            result_block
        );
        assert!(result_block["content"].is_string(), "{}", result_block);
        // …but the vision channel is still open: the image is present in the turn.
        assert!(
            s.contains("\"type\":\"image\""),
            "image must survive as a sibling block: {}",
            b
        );
    }

    /// 【回归 · MiniMax MaaS 400001】带图片的插话不得产生空 text 块。
    ///
    /// 纯图片提交（用户只贴图不打字）走 `user_with_images("", urls)`，旧实现会
    /// 发出 `{type:"text", text:""}`——Anthropic 明令拒绝空文本块
    /// （"text content blocks must contain non-whitespace text"），网关则统一报
    /// 成 400001。过滤后该消息只剩 image 块。
    #[test]
    fn anthropic_drops_empty_text_blocks_from_image_only_messages() {
        let req = DialectRequest {
            model: "minimax-m4".into(),
            messages: vec![ChatMessage::user_with_images(
                "",
                vec!["data:image/png;base64,AAAA".into()],
            )],
            ..Default::default()
        };
        let b = Dialect::AnthropicMessages.request_body(&req);
        let blocks = b["messages"][0]["content"]
            .as_array()
            .expect("content must be a block array");
        assert!(
            !blocks.iter().any(|x| x["type"] == "text"),
            "empty text block must not reach the wire: {}",
            b
        );
        assert_eq!(blocks.len(), 1, "only the image block remains: {}", b);
        assert_eq!(blocks[0]["type"], "image");
    }

    /// 【回归 · MiniMax `2013 tool call result does not follow tool call`】
    /// 多个并行工具结果都带图片时，图片 user 消息**不得**插进 tool 消息中间。
    ///
    /// 旧实现每处理完一个带图的 tool 消息就立刻 push 一条 user 消息，于是
    /// `tool(c1), user(图), tool(c2), user(图), tool(c3)` —— `tool(c2)` 不再
    /// 紧随其 `tool_call`，官方与 MiniMax 都直接 400。修复后整组 tool 结果
    /// 连续排完，图片合并成**一条** user 消息跟在其后。
    #[test]
    fn openai_chat_keeps_tool_results_contiguous_when_images_follow() {
        let req = DialectRequest {
            model: "minimax-m4".into(),
            messages: vec![
                ChatMessage::assistant_with_tools(vec![
                    ToolCall {
                        id: "c1".into(),
                        call_type: "function".into(),
                        thought_signature: None,
                        function: FunctionCall {
                            name: "read".into(),
                            arguments: "{}".into(),
                        },
                    },
                    ToolCall {
                        id: "c2".into(),
                        call_type: "function".into(),
                        thought_signature: None,
                        function: FunctionCall {
                            name: "read".into(),
                            arguments: "{}".into(),
                        },
                    },
                    ToolCall {
                        id: "c3".into(),
                        call_type: "function".into(),
                        thought_signature: None,
                        function: FunctionCall {
                            name: "read".into(),
                            arguments: "{}".into(),
                        },
                    },
                ]),
                ChatMessage::tool_result_with_images(
                    "c1",
                    "pic 1",
                    vec!["data:image/png;base64,AAAA".into()],
                ),
                ChatMessage::tool_result_with_images(
                    "c2",
                    "pic 2",
                    vec!["data:image/jpeg;base64,BBBB".into()],
                ),
                ChatMessage::tool_result_with_images(
                    "c3",
                    "pic 3",
                    vec!["data:image/png;base64,CCCC".into()],
                ),
            ],
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        let msgs = b["messages"].as_array().unwrap();
        // msgs[0] = assistant(tool_calls); the three tool results must follow
        // it with nothing in between.
        assert_eq!(msgs[0]["role"], "assistant");
        for (i, id) in ["c1", "c2", "c3"].iter().enumerate() {
            let m = &msgs[1 + i];
            assert_eq!(
                m["role"],
                "tool",
                "msg {} must be a tool result: {}",
                1 + i,
                b
            );
            assert_eq!(
                m["tool_call_id"], *id,
                "tool results must keep declaration order: {}",
                b
            );
        }
        // All three images ride ONE user message after the whole tool run.
        let img_msg = &msgs[4];
        assert_eq!(img_msg["role"], "user", "{}", b);
        let parts = img_msg["content"].as_array().unwrap();
        assert_eq!(parts.len(), 4, "1 text + 3 images: {}", img_msg);
        assert_eq!(parts[1]["image_url"]["url"], "data:image/png;base64,AAAA");
        assert_eq!(parts[2]["image_url"]["url"], "data:image/jpeg;base64,BBBB");
        assert_eq!(parts[3]["image_url"]["url"], "data:image/png;base64,CCCC");
        assert_eq!(msgs.len(), 5, "no extra messages: {}", b);
    }

    /// 插话（steer）落在 tool 结果组**之后**时，图片消息必须先于插话发出，
    /// 否则插话会把 tool 结果组截断成两段。
    #[test]
    fn openai_chat_flushes_images_before_a_following_user_interjection() {
        let req = DialectRequest {
            model: "minimax-m4".into(),
            messages: vec![
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result_with_images(
                    "c1",
                    "pic",
                    vec!["data:image/png;base64,AAAA".into()],
                ),
                ChatMessage::user("插话：顺便看下这个"),
            ],
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(msgs[1]["role"], "tool");
        assert_eq!(
            msgs[2]["role"], "user",
            "image message must come first: {}",
            b
        );
        assert_eq!(msgs[2]["content"][1]["type"], "image_url");
        assert_eq!(msgs[3]["role"], "user");
        assert_eq!(msgs[3]["content"], "插话：顺便看下这个");
    }

    #[test]
    fn responses_tool_output_carries_image_part() {
        let req = DialectRequest {
            model: "gpt".into(),
            messages: vec![ChatMessage::tool_result_with_images(
                "c1",
                "saw it",
                vec!["data:image/png;base64,AAAA".into()],
            )],
            ..Default::default()
        };
        let b = Dialect::OpenAiResponses.request_body(&req);
        let out = &b["input"][0];
        assert_eq!(out["type"], "function_call_output");
        assert_eq!(out["output"][0]["type"], "input_text");
        assert_eq!(out["output"][1]["type"], "input_image");
        assert_eq!(out["output"][1]["image_url"], "data:image/png;base64,AAAA");
    }

    #[test]
    fn gemini_function_response_carries_inline_data() {
        let req = DialectRequest {
            model: "gemini".into(),
            messages: vec![ChatMessage::tool_result_with_images(
                "c1",
                "saw it",
                vec!["data:image/png;base64,AAAA".into()],
            )],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        let resp = &b["contents"][0]["parts"][0]["functionResponse"]["response"];
        assert_eq!(resp["result"], "saw it");
        assert_eq!(resp["inlineData"]["mimeType"], "image/png");
        assert_eq!(resp["inlineData"]["data"], "AAAA");
    }

    /// 多图时 Gemini inlineData 不互相覆盖（只剩最后一张是旧 bug）。
    #[test]
    fn gemini_function_response_multi_image_keeps_all() {
        let req = DialectRequest {
            model: "gemini".into(),
            messages: vec![ChatMessage::tool_result_with_images(
                "c1",
                "two pics",
                vec![
                    "data:image/png;base64,AAAA".into(),
                    "data:image/jpeg;base64,BBBB".into(),
                ],
            )],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        let resp = &b["contents"][0]["parts"][0]["functionResponse"]["response"];
        let arr = resp["inlineData"].as_array().expect("多图应为数组");
        assert_eq!(arr.len(), 2, "两张图都不能丢");
        assert_eq!(arr[0]["mimeType"], "image/png");
        assert_eq!(arr[1]["mimeType"], "image/jpeg");
    }

    /// 无图工具消息行为不变（回归锚）。
    #[test]
    fn plain_tool_message_unchanged_across_dialects() {
        for (dialect, _key) in [
            (Dialect::AnthropicMessages, "messages"),
            (Dialect::GeminiGenerate, "contents"),
        ] {
            let req = DialectRequest {
                model: "m".into(),
                messages: vec![
                    ChatMessage::assistant_with_tools(vec![ToolCall {
                        id: "c1".into(),
                        call_type: "function".into(),
                        thought_signature: None,
                        function: FunctionCall {
                            name: "read".into(),
                            arguments: "{}".into(),
                        },
                    }]),
                    ChatMessage::tool_result("c1", "file body"),
                ],
                ..Default::default()
            };
            let b = dialect.request_body(&req);
            let s = b.to_string();
            assert!(
                !s.contains("image"),
                "plain tool result must not grow image parts: {s}"
            );
            assert!(!s.contains("inlineData"), "{s}");
        }
    }

    #[test]
    fn gemini_body_uses_contents_and_system_instruction() {
        let req = DialectRequest {
            model: "gemini-2.5-pro".into(),
            messages: vec![
                ChatMessage::system("sys"),
                ChatMessage::user("hi"),
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c1".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        assert_eq!(b["systemInstruction"]["parts"][0]["text"], "sys");
        assert_eq!(b["contents"][0]["role"], "user");
        // Assistant is `model` in Gemini's vocabulary.
        assert_eq!(b["contents"][1]["role"], "model");
        assert_eq!(b["contents"][1]["parts"][0]["functionCall"]["name"], "read");
        assert!(b["tools"][0]["functionDeclarations"][0]["name"] == "read");
        assert!(b.get("messages").is_none());
    }

    /// No tools → the key must be absent. An empty `tools: []` makes some
    /// providers reject the request or force tool use.
    #[test]
    fn empty_tool_list_is_omitted() {
        let req = DialectRequest {
            model: "m".into(),
            messages: vec![ChatMessage::user("hi")],
            ..Default::default()
        };
        for d in [
            Dialect::OpenAiChat,
            Dialect::OpenAiResponses,
            Dialect::AnthropicMessages,
            Dialect::GeminiGenerate,
        ] {
            let b = d.request_body(&req);
            assert!(
                b.get("tools").is_none(),
                "{:?} emitted an empty tools array: {}",
                d,
                b
            );
        }
    }

    // ── Stream parsing ────────────────────────────────────────────────────────

    fn collect(parser: &mut dyn StreamParser, lines: &[&str]) -> Vec<StreamEvent> {
        let mut out = Vec::new();
        for l in lines {
            out.extend(parser.feed_line(l));
        }
        out.extend(parser.finish());
        out
    }

    fn texts(events: &[StreamEvent]) -> String {
        events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ContentDelta(s) => Some(s.as_str()),
                _ => None,
            })
            .collect()
    }

    fn reasonings(events: &[StreamEvent]) -> String {
        events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ReasoningDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn openai_chat_stream_parses_text_tools_and_usage() {
        let mut p = Dialect::OpenAiChat.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}",
                "data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}",
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"a\\\"\"}}]}}]}",
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\":1}\"}}]}}]}",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}",
                "data: [DONE]",
            ],
        );
        assert_eq!(texts(&events), "Hello");
        assert!(
            matches!(&events[2], StreamEvent::ToolCallStart { name, id, .. } if name == "read" && id == "c1")
        );
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(args, "{\"a\":1}");
        match events.last().unwrap() {
            StreamEvent::Done {
                finish_reason,
                usage,
            } => {
                assert_eq!(finish_reason, "tool_calls");
                assert_eq!(usage.as_ref().unwrap().prompt_tokens, 10);
            }
            other => panic!("expected Done, got {:?}", other),
        }
    }

    /// Reasoning content must not leak into the answer text.
    #[test]
    fn openai_chat_separates_reasoning_from_content() {
        let mut p = Dialect::OpenAiChat.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"thinking…\"}}]}",
                "data: {\"choices\":[{\"delta\":{\"content\":\"answer\"}}]}",
                "data: [DONE]",
            ],
        );
        assert_eq!(texts(&events), "answer");
        let reasoning: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ReasoningDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(reasoning, "thinking…");
    }

    /// 【2026-12 用户报障】Some OpenAI-compatible gateways stream the first
    /// `arguments` chunk before (or without) a frame carrying `function.name`.
    /// Before the fix the react loop dropped every argument byte that had no
    /// prior `ToolCallStart`, so the call arrived as an empty string, failed the
    /// JSON guard and aborted the whole turn as "arguments incomplete". The
    /// parser must synthesise a start on the first frame for a slot, and must not
    /// emit a second start for subsequent argument-only frames.
    #[test]
    fn openai_chat_arguments_before_name_still_get_a_start() {
        let mut p = Dialect::OpenAiChat.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"arguments\":\"{\\\"pattern\\\":\"}}]}}]}",
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"ab\\\"}\"}}]}}]}",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}",
                "data: [DONE]",
            ],
        );
        let starts: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallStart { id, name, .. } => Some((id.clone(), name.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(
            starts,
            vec![("call_1".to_string(), String::new())],
            "exactly one synthesised start, carrying the id"
        );
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(args, "{\"pattern\":\"ab\"}");
    }

    /// A name that arrives *after* the first argument chunk must re-announce the
    /// call with the real name, so the react loop's `retain` keeps it and the
    /// tool actually executes under its own name.
    #[test]
    fn openai_chat_late_name_re_announces_the_call() {
        let mut p = Dialect::OpenAiChat.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"arguments\":\"{}\"}}]}}]}",
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":\"grep\"}}]}}]}",
                "data: [DONE]",
            ],
        );
        let names: Vec<String> = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallStart { name, .. } => Some(name.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(names, vec![String::new(), "grep".to_string()]);
    }

    /// A provider error delivered with HTTP 200 must surface as `Error`, not as a
    /// silent empty answer.
    #[test]
    fn openai_chat_surfaces_inline_errors() {
        let mut p = Dialect::OpenAiChat.parser();
        let events = collect(
            p.as_mut(),
            &["data: {\"error\":{\"message\":\"model not found\"}}"],
        );
        assert!(
            matches!(&events[0], StreamEvent::Error(m) if m.contains("model not found")),
            "{:?}",
            events
        );
    }

    #[test]
    fn anthropic_stream_parses_the_full_event_sequence() {
        let mut p = Dialect::AnthropicMessages.parser();
        let events = collect(
            p.as_mut(),
            &[
                "event: message_start",
                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":20}}}",
                "event: content_block_start",
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\"}}",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hi\"}}",
                "data: {\"type\":\"content_block_stop\",\"index\":0}",
                "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_1\",\"name\":\"read\"}}",
                "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"p\\\":\"}}",
                "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"1}\"}}",
                "data: {\"type\":\"content_block_stop\",\"index\":1}",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":7}}",
                "data: {\"type\":\"message_stop\"}",
            ],
        );
        assert_eq!(texts(&events), "Hi");
        // The tool call must carry Anthropic's id and name. One content delta came
        // first, so the ToolCallStart is events[1] (not [2] as in the OpenAI test,
        // which had two text deltas before its tool call).
        assert!(
            matches!(&events[1], StreamEvent::ToolCallStart { id, name, .. } if id == "tu_1" && name == "read"),
            "{:?}",
            events[1]
        );
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(args, "{\"p\":1}");
        match events.last().unwrap() {
            StreamEvent::Done {
                finish_reason,
                usage,
            } => {
                // `tool_use` must be normalised to `tool_calls` or the ReAct loop
                // would treat a tool request as a final answer.
                assert_eq!(finish_reason, "tool_calls");
                let u = usage.as_ref().unwrap();
                assert_eq!(u.prompt_tokens, 20, "input from message_start");
                assert_eq!(u.completion_tokens, 7, "output from message_delta");
            }
            other => panic!("expected Done, got {:?}", other),
        }
    }

    /// Anthropic's thinking deltas must map to reasoning, not answer text.
    #[test]
    fn anthropic_thinking_maps_to_reasoning() {
        let mut p = Dialect::AnthropicMessages.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hmm\"}}",
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}",
                "data: {\"type\":\"message_stop\"}",
            ],
        );
        assert_eq!(texts(&events), "ok");
        assert!(matches!(&events[0], StreamEvent::ReasoningDelta { text, .. } if text == "hmm"));
    }

    /// `end_turn` → `stop`, `max_tokens` → `length`.
    #[test]
    fn anthropic_stop_reasons_are_normalised() {
        for (anthropic, expected) in [
            ("end_turn", "stop"),
            ("stop_sequence", "stop"),
            ("max_tokens", "length"),
        ] {
            let mut p = Dialect::AnthropicMessages.parser();
            let events = collect(
                p.as_mut(),
                &[
                    &format!(
                        "data: {{\"type\":\"message_delta\",\"delta\":{{\"stop_reason\":\"{}\"}}}}",
                        anthropic
                    ),
                    "data: {\"type\":\"message_stop\"}",
                ],
            );
            match events.last().unwrap() {
                StreamEvent::Done { finish_reason, .. } => {
                    assert_eq!(finish_reason, expected, "{}", anthropic)
                }
                other => panic!("{:?}", other),
            }
        }
    }

    #[test]
    fn responses_stream_parses_text_and_function_calls() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hel\"}",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"lo\"}",
                "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"call_id\":\"fc_1\",\"name\":\"read\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"call_id\":\"fc_1\",\"delta\":\"{\\\"a\\\":1}\"}",
                "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":3,\"output_tokens\":4}}}",
            ],
        );
        assert_eq!(texts(&events), "Hello");
        assert!(
            matches!(&events[2], StreamEvent::ToolCallStart { id, name, .. } if id == "fc_1" && name == "read"),
            "{:?}",
            events[2]
        );
        match events.last().unwrap() {
            StreamEvent::Done { usage, .. } => {
                let u = usage.as_ref().unwrap();
                assert_eq!(u.prompt_tokens, 3);
                assert_eq!(u.completion_tokens, 4);
            }
            other => panic!("{:?}", other),
        }
    }

    #[test]
    fn responses_output_text_done_recovers_missing_delta_and_suffix() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.output_text.done","output_index":0,"content_index":0,"text":"Only final text"}"#,
                r#"data: {"type":"response.output_text.delta","output_index":1,"content_index":0,"delta":"hello "}"#,
                r#"data: {"type":"response.output_text.done","output_index":1,"content_index":0,"text":"hello world"}"#,
                r#"data: {"type":"response.completed","response":{}}"#,
            ],
        );
        assert_eq!(texts(&events), "Only final texthello world");
    }

    #[test]
    fn responses_unkeyed_text_segments_are_not_collapsed_or_dropped() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.output_text.delta","delta":"first"}"#,
                r#"data: {"type":"response.output_text.delta","delta":" second"}"#,
                r#"data: {"type":"response.output_text.done","text":"first second"}"#,
                r#"data: {"type":"response.output_text.done","text":"third"}"#,
                r#"data: {"type":"response.completed","response":{}}"#,
            ],
        );
        assert_eq!(texts(&events), "first secondthird");
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, StreamEvent::ContentDelta(_)))
                .count(),
            3,
            "the two unkeyed segments and their final snapshot must remain lossless: {events:?}",
        );
    }

    #[test]
    fn responses_coordinate_complete_outputs_remain_independent() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"A"}"#,
                r#"data: {"type":"response.output_text.delta","output_index":1,"content_index":0,"delta":"B"}"#,
                r#"data: {"type":"response.output_text.done","output_index":0,"content_index":0,"text":"A"}"#,
                r#"data: {"type":"response.output_text.done","output_index":1,"content_index":0,"text":"B!"}"#,
                r#"data: {"type":"response.completed","response":{}}"#,
            ],
        );
        assert_eq!(texts(&events), "AB!");
    }

    #[test]
    fn responses_completed_message_snapshot_recovers_text_without_deltas() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Recovered answer"}]}]}}"#,
            ],
        );
        assert_eq!(texts(&events), "Recovered answer");
        assert!(matches!(events.last(), Some(StreamEvent::Done { .. })));
    }

    #[test]
    fn responses_output_item_done_recovers_text_without_deltas() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.output_item.done","output_index":2,"item":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Message snapshot"}]}}"#,
            ],
        );
        assert_eq!(texts(&events), "Message snapshot");
    }

    #[test]
    fn responses_completed_snapshot_does_not_duplicate_streamed_or_item_done_text() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"Complete answer"}"#,
                r#"data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","content":[{"type":"output_text","text":"Complete answer"}]}}"#,
                r#"data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Complete answer"}]}]}}"#,
            ],
        );
        assert_eq!(texts(&events), "Complete answer");
    }

    /// Verbatim capture of a live `gpt-6.2-sol` stream from api.aionly.com
    /// (2026-12-07, `/v1/responses`, single `get_weather` call). This is the
    /// shape behind the "工具调用参数不完整（todoread）" report on session
    /// work-mxd1nmrh, so the fixture is the evidence, not a hand-written guess:
    ///
    /// - `.added` carries `call_id` + `id` + `name` + `output_index`;
    /// - every argument event carries **only** `item_id` + `output_index` — no
    ///   `call_id` (which is what the official schema specifies);
    /// - `.done` and `output_item.done` both carry the full `arguments`.
    ///
    /// The pre-fix parser keyed argument events on `call_id`, which resolved to
    /// `""` here and forked a second, nameless slot for the bytes; the real
    /// `get_weather` call kept an empty argument body and the turn aborted.
    #[test]
    fn responses_live_aionly_gpt62sol_capture_yields_a_complete_call() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}"#,
                r#"data: {"type":"response.in_progress","response":{"id":"resp_1","status":"in_progress"}}"#,
                r#"data: {"type":"response.output_item.added","item":{"arguments":"","call_id":"call_bcc8bc1b774f5195a2b5f47900cba927","id":"fc_f558b9c1f9cf54bdb5a69d09e483d65a","name":"get_weather","status":"in_progress","type":"function_call"},"sequence_number":2,"output_index":0}"#,
                r#"data: {"type":"response.function_call_arguments.delta","delta":"{\"city\":\"Beijing","sequence_number":3,"output_index":0,"item_id":"fc_f558b9c1f9cf54bdb5a69d09e483d65a"}"#,
                r#"data: {"type":"response.function_call_arguments.delta","delta":"\"}","sequence_number":4,"output_index":0,"item_id":"fc_f558b9c1f9cf54bdb5a69d09e483d65a"}"#,
                r#"data: {"type":"response.function_call_arguments.done","arguments":"{\"city\":\"Beijing\"}","sequence_number":5,"output_index":0,"item_id":"fc_f558b9c1f9cf54bdb5a69d09e483d65a"}"#,
                r#"data: {"type":"response.output_item.done","item":{"arguments":"{\"city\":\"Beijing\"}","call_id":"call_bcc8bc1b774f5195a2b5f47900cba927","id":"fc_f558b9c1f9cf54bdb5a69d09e483d65a","name":"get_weather","status":"completed","type":"function_call"},"sequence_number":6,"output_index":0}"#,
                r#"data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":20,"output_tokens":6}}}"#,
            ],
        );
        // Exactly one tool call slot.
        let starts: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallStart { index, id, name, .. } => {
                    Some((*index, id.clone(), name.clone()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            starts.len(),
            1,
            "argument events must land on the slot the .added created, not fork a ghost: {:?}",
            starts
        );
        assert_eq!(
            starts[0],
            (
                0,
                "call_bcc8bc1b774f5195a2b5f47900cba927".to_string(),
                "get_weather".to_string()
            )
        );
        // Argument bytes, in order, with nothing appended from the `.done` payloads.
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { index: 0, args } => Some(args.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(args, r#"{"city":"Beijing"}"#);
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, StreamEvent::ToolCallArgsReplace { .. })),
            "a clean stream must not be rewritten"
        );
        assert!(matches!(events.last().unwrap(), StreamEvent::Done { .. }));
    }

    /// Two calls in one live-shaped stream: each argument event must land on the
    /// call whose `output_index` it names.
    #[test]
    fn responses_live_capture_two_calls_keep_output_indices_apart() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                r#"data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call_A","id":"fc_A","name":"read"},"output_index":0}"#,
                r#"data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call_B","id":"fc_B","name":"grep"},"output_index":1}"#,
                r#"data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call_C","id":"fc_C","name":"write"},"output_index":2}"#,
                // Interleaved, and in a different order from the `.added`s, to
                // prove the coordinate (not arrival order) picks the slot.
                r#"data: {"type":"response.function_call_arguments.delta","delta":"{\"pattern\":\"ab","output_index":1,"item_id":"fc_B"}"#,
                r#"data: {"type":"response.function_call_arguments.delta","delta":"{\"file_path\":\"a","output_index":0,"item_id":"fc_A"}"#,
                r#"data: {"type":"response.function_call_arguments.delta","delta":"{\"content\":\"h","output_index":2,"item_id":"fc_C"}"#,
                r#"data: {"type":"response.function_call_arguments.delta","delta":"c\"}","output_index":1,"item_id":"fc_B"}"#,
                r#"data: {"type":"response.function_call_arguments.delta","delta":".rs\"}","output_index":0,"item_id":"fc_A"}"#,
                r#"data: {"type":"response.function_call_arguments.delta","delta":"i\"}","output_index":2,"item_id":"fc_C"}"#,
                r#"data: {"type":"response.function_call_arguments.done","arguments":"{\"pattern\":\"abc\"}","output_index":1,"item_id":"fc_B"}"#,
                r#"data: {"type":"response.function_call_arguments.done","arguments":"{\"file_path\":\"a.rs\"}","output_index":0,"item_id":"fc_A"}"#,
                r#"data: {"type":"response.function_call_arguments.done","arguments":"{\"content\":\"hi\"}","output_index":2,"item_id":"fc_C"}"#,
                r#"data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_A","id":"fc_A","name":"read","arguments":"{\"file_path\":\"a.rs\"}"},"output_index":0}"#,
                r#"data: {"type":"response.completed","response":{}}"#,
            ],
        );
        let idx = |want: &str| {
            events
                .iter()
                .find_map(|e| match e {
                    StreamEvent::ToolCallStart { index, id, .. } if id == want => Some(*index),
                    _ => None,
                })
                .unwrap()
        };
        let (a, b, c) = (idx("call_A"), idx("call_B"), idx("call_C"));
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_ne!(b, c);
        assert_eq!((a, b, c), (0, 1, 2));
        let args_of = |i: u32| -> String {
            events
                .iter()
                .filter_map(|e| match e {
                    StreamEvent::ToolCallArgsDelta { index, args } if *index == i => {
                        Some(args.clone())
                    }
                    _ => None,
                })
                .collect()
        };
        assert_eq!(args_of(a), r#"{"file_path":"a.rs"}"#);
        assert_eq!(args_of(b), r#"{"pattern":"abc"}"#);
        assert_eq!(args_of(c), r#"{"content":"hi"}"#);
        // Exactly one start per call: no re-announce, no ghost slot.
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, StreamEvent::ToolCallStart { .. }))
                .count(),
            3
        );
        assert!(!events
            .iter()
            .any(|e| matches!(e, StreamEvent::ToolCallArgsReplace { .. })));
    }

    /// Reasoning deltas live in dedicated events, never in output text.
    #[test]
    fn responses_reasoning_deltas_map_to_reasoning() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"hmm\"}",
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}",
                "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}",
            ],
        );
        assert_eq!(texts(&events), "ok");
        assert_eq!(reasonings(&events), "hmm");
    }

    /// Responses identifies tool calls by `call_id`, not by index. Two calls
    /// arriving interleaved must not have their arguments cross-wired.
    #[test]
    fn responses_keeps_interleaved_call_ids_apart() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"call_id\":\"A\",\"name\":\"read\"}}",
                "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"call_id\":\"B\",\"name\":\"grep\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"call_id\":\"B\",\"delta\":\"B-args\"}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"call_id\":\"A\",\"delta\":\"A-args\"}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        let a_idx = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::ToolCallStart { index, id, .. } if id == "A" => Some(*index),
                _ => None,
            })
            .unwrap();
        let b_idx = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::ToolCallStart { index, id, .. } if id == "B" => Some(*index),
                _ => None,
            })
            .unwrap();
        assert_ne!(a_idx, b_idx);
        for e in &events {
            if let StreamEvent::ToolCallArgsDelta { index, args } = e {
                if args.contains("A-args") {
                    assert_eq!(*index, a_idx, "A's args went to the wrong call");
                }
                if args.contains("B-args") {
                    assert_eq!(*index, b_idx, "B's args went to the wrong call");
                }
            }
        }
    }

    /// 【真实网关回归】api.aionly.com 的 /v1/responses 流式事件里
    /// `response.function_call_arguments.delta/.done` **没有 call_id**，
    /// 只带 `item_id` + `output_index`（2026-12 实测抓包）。旧解析器把所有
    /// 无 call_id 的 delta 归到空串键：第一个调用的参数为空 → react 判
    /// 「工具调用参数不完整」整轮中止；多个调用还会互相串参数。
    /// 现在必须按 output_index/item_id 找回正确的调用槽位。
    #[test]
    fn responses_gateway_without_call_id_uses_output_index() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_A\",\"name\":\"todoread\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"fc_1\",\"delta\":\"{}\"}",
                "data: {\"type\":\"response.function_call_arguments.done\",\"output_index\":0,\"item_id\":\"fc_1\",\"arguments\":\"{}\"}",
                "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_A\",\"name\":\"todoread\",\"arguments\":\"{}\"}}",
                "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":5,\"output_tokens\":2}}}",
            ],
        );
        // Exactly one start, with the real call_id and name.
        let starts: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallStart { index, id, name, .. } => {
                    Some((*index, id.clone(), name.clone()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(starts.len(), 1, "{:?}", events);
        assert_eq!(starts[0].1, "call_A");
        assert_eq!(starts[0].2, "todoread");
        // Arguments must arrive exactly once ("{}"), NOT doubled by .done/.output_item.done.
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(args, "{}", "arguments must not be duplicated: {:?}", events);
    }

    /// 更狠的网关形态：delta 一个都没有，只有 `.done` 携带完整 arguments。
    /// 必须以 `.done` 兜底补发参数，而不是让调用以空参数中止。
    #[test]
    fn responses_arguments_done_recovers_when_no_delta_arrived() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_A\",\"name\":\"read\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.function_call_arguments.done\",\"output_index\":0,\"item_id\":\"fc_1\",\"arguments\":\"{\\\"file_path\\\":\\\"x.rs\\\"}\"}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(args, "{\"file_path\":\"x.rs\"}");
    }

    /// 【P0-1 回归】`.added` 缺 `name` 时，参数 delta 先于任何 start 到达。
    /// 旧实现要求 name 非空才 announce，react 的 `get_mut` 于是把先到的参数
    /// 字节静默丢弃，调用以空参数中止。现在必须先建槽位保住字节。
    #[test]
    fn responses_added_without_name_keeps_argument_bytes() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_A\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"fc_1\",\"delta\":\"{\\\"file_path\\\":\\\"x.rs\\\"}\"}",
                "data: {\"type\":\"response.function_call_arguments.done\",\"output_index\":0,\"item_id\":\"fc_1\",\"name\":\"read\",\"arguments\":\"{\\\"file_path\\\":\\\"x.rs\\\"}\"}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        // A start must precede the arguments, so no byte is dropped.
        let first_start = events
            .iter()
            .position(|e| matches!(e, StreamEvent::ToolCallStart { .. }));
        let first_args = events
            .iter()
            .position(|e| matches!(e, StreamEvent::ToolCallArgsDelta { .. }));
        assert!(
            first_start.is_some(),
            "slot must be announced: {:?}",
            events
        );
        assert!(
            first_start.unwrap() < first_args.unwrap(),
            "start must precede the first argument byte: {:?}",
            events
        );
        // The late name must still be announced (re-announce, once).
        assert!(
            events
                .iter()
                .any(|e| matches!(e, StreamEvent::ToolCallStart { name, .. } if name == "read")),
            "late name must be re-announced: {:?}",
            events
        );
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            args, "{\"file_path\":\"x.rs\"}",
            "no byte lost, none doubled"
        );
    }

    /// 【P0-2 回归】网关完全不发 `output_item.added`，只有 arguments 事件。
    /// 旧实现 `index_for_args_event` 返回 None 把事件全部丢弃 → react 看到
    /// tool_calls 为空，把模型调用前的过渡语当最终答案直接 done，任务半途
    /// 而废且零报错。现在必须合成一个 start，调用可见。
    #[test]
    fn responses_stream_without_output_item_added_still_yields_a_call() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"fc_1\",\"delta\":\"{\\\"a\\\":\"}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"fc_1\",\"delta\":\"1}\"}",
                "data: {\"type\":\"response.function_call_arguments.done\",\"output_index\":0,\"item_id\":\"fc_1\",\"name\":\"read\",\"arguments\":\"{\\\"a\\\":1}\"}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, StreamEvent::ToolCallStart { .. })),
            "a call must exist even without output_item.added: {:?}",
            events
        );
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(args, "{\"a\":1}", "no byte dropped: {:?}", events);
    }

    /// 【P1-3 回归】delta 被网关截断，`.done` 给出完整 arguments。
    /// 旧的「只在零 delta 时兜底」救不了这条主路径；现在 `.done` 是权威值，
    /// 必须以 Replace 事件修正而不是放任残缺参数。
    #[test]
    fn responses_truncated_delta_is_repaired_by_done() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_A\",\"name\":\"read\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"fc_1\",\"delta\":\"{\\\"file_path\\\":\\\"x\"}",
                "data: {\"type\":\"response.function_call_arguments.done\",\"output_index\":0,\"item_id\":\"fc_1\",\"arguments\":\"{\\\"file_path\\\":\\\"x.rs\\\"}\"}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        let repaired = events.iter().find_map(|e| match e {
            StreamEvent::ToolCallArgsReplace { index, args } => Some((*index, args.clone())),
            _ => None,
        });
        assert_eq!(
            repaired.map(|(_, a)| a),
            Some("{\"file_path\":\"x.rs\"}".to_string()),
            "truncated delta must be authoritatively repaired: {:?}",
            events
        );
    }

    /// 【P1-4 回归】`.added` 没有 call_id（按 item.id 建槽），随后 delta 才带
    /// call_id。旧实现对未知 call_id 直接新开槽 → 参数落到幽灵槽，真实调用
    /// 参数为空。现在必须回退认领已公告但未绑定 call_id 的槽位。
    #[test]
    fn responses_late_call_id_adopts_the_announced_slot() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"name\":\"read\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"call_id\":\"call_LATE\",\"delta\":\"{\\\"file_path\\\":\\\"x.rs\\\"}\"}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        let start_idx = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::ToolCallStart { index, .. } => Some(*index),
                _ => None,
            })
            .expect("a start must exist");
        let arg_idx = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { index, .. } => Some(*index),
                _ => None,
            })
            .expect("arguments must arrive");
        assert_eq!(
            start_idx, arg_idx,
            "late call_id must not open a ghost slot: {:?}",
            events
        );
        assert!(
            !events.iter().any(
                |e| matches!(e, StreamEvent::ToolCallStart { index, .. } if *index != start_idx)
            ),
            "no extra ghost call may be announced: {:?}",
            events
        );
    }

    /// 两个调用都已公告且都未绑定 call_id 时，迟到的 call_id 不得瞎猜——
    /// 猜错会串参数，比多一个可见可重试的槽位更糟。
    #[test]
    fn responses_late_call_id_never_guesses_between_two_calls() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"name\":\"read\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"id\":\"fc_2\",\"name\":\"grep\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"call_id\":\"call_X\",\"delta\":\"{}\"}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        let named: Vec<u32> = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallStart { index, name, .. } if !name.is_empty() => Some(*index),
                _ => None,
            })
            .collect();
        assert_eq!(
            named.len(),
            2,
            "the two item events announce exactly two named calls: {:?}",
            events
        );
        let arg_idx = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { index, .. } => Some(*index),
                _ => None,
            })
            .expect("arguments must not be dropped");
        assert!(
            !named.contains(&arg_idx),
            "an ambiguous late call_id must not be filed into a real call (it opens its own \
             visible, retryable slot instead): {:?}",
            events
        );
    }

    /// 正常路径不得被新逻辑破坏：`.done` 与已流式的内容一致时不得重复发参数。
    #[test]
    fn responses_final_args_identical_to_deltas_emits_nothing() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_A\",\"name\":\"read\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"fc_1\",\"delta\":\"{\\\"a\\\":1}\"}",
                "data: {\"type\":\"response.function_call_arguments.done\",\"output_index\":0,\"item_id\":\"fc_1\",\"arguments\":\"{\\\"a\\\":1}\"}",
                "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_A\",\"name\":\"read\",\"arguments\":\"{\\\"a\\\":1}\"}}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, StreamEvent::ToolCallArgsReplace { .. })),
            "identical final payload must not emit a replace: {:?}",
            events
        );
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(args, "{\"a\":1}", "arguments must not be duplicated");
    }

    /// 无 call_id 的两个调用必须按 output_index 分槽，不得串参数。
    #[test]
    fn responses_gateway_without_call_id_keeps_two_calls_apart() {
        let mut p = Dialect::OpenAiResponses.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_A\",\"name\":\"read\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"id\":\"fc_2\",\"call_id\":\"call_B\",\"name\":\"grep\",\"arguments\":\"\"}}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"item_id\":\"fc_2\",\"delta\":\"B-args\"}",
                "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"item_id\":\"fc_1\",\"delta\":\"A-args\"}",
                "data: {\"type\":\"response.completed\",\"response\":{}}",
            ],
        );
        let a_idx = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::ToolCallStart { index, id, .. } if id == "call_A" => Some(*index),
                _ => None,
            })
            .unwrap();
        let b_idx = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::ToolCallStart { index, id, .. } if id == "call_B" => Some(*index),
                _ => None,
            })
            .unwrap();
        assert_ne!(a_idx, b_idx);
        for e in &events {
            if let StreamEvent::ToolCallArgsDelta { index, args } = e {
                if args.contains("A-args") {
                    assert_eq!(*index, a_idx);
                }
                if args.contains("B-args") {
                    assert_eq!(*index, b_idx);
                }
            }
        }
    }

    #[test]
    fn gemini_stream_parses_parts_and_function_calls() {
        let mut p = Dialect::GeminiGenerate.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hi\"}]}}],\"usageMetadata\":{\"promptTokenCount\":11,\"candidatesTokenCount\":2,\"totalTokenCount\":13}}",
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"pondering\"}]}}]}",
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"read\",\"args\":{\"p\":1}}}]},\"finishReason\":\"STOP\"}]}",
            ],
        );
        // A `thought` part must not become answer text.
        assert_eq!(texts(&events), "Hi");
        assert!(
            matches!(&events[1], StreamEvent::ReasoningDelta { text, .. } if text == "pondering")
        );
        assert!(matches!(&events[2], StreamEvent::ToolCallStart { name, .. } if name == "read"));
        // Gemini sends args whole, so they must still arrive as a delta.
        let args: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallArgsDelta { args, .. } => Some(args.as_str()),
                _ => None,
            })
            .collect();
        assert!(args.contains("\"p\":1"), "{}", args);
        match events.last().unwrap() {
            StreamEvent::Done {
                finish_reason,
                usage,
            } => {
                assert_eq!(finish_reason, "stop", "STOP must normalise to stop");
                let u = usage.as_ref().unwrap();
                assert_eq!(u.prompt_tokens, 11);
                assert_eq!(u.completion_tokens, 2);
            }
            other => panic!("{:?}", other),
        }
    }

    /// Gemini has no call ids; a synthesised one must be stable and non-empty or
    /// the tool result cannot be paired in the next request.
    #[test]
    fn gemini_synthesises_a_tool_call_id() {
        let mut p = Dialect::GeminiGenerate.parser();
        let events = collect(
            p.as_mut(),
            &["data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"read\",\"args\":{}}}]}}]}"],
        );
        match &events[0] {
            StreamEvent::ToolCallStart { id, .. } => {
                assert!(!id.is_empty(), "id must be synthesised")
            }
            other => panic!("{:?}", other),
        }
    }

    // ── thoughtSignature ─────────────────────────────────────────────────────

    /// 【400 回归】报障会话 work-my9tbq9u：带工具的第二轮 Gemini 请求被 400
    /// `Function call is missing a thought_signature in functionCall parts`
    /// 打回，重试 10 次全灭（同一份必然被拒的 body 被原样重发）。
    ///
    /// 签名必须从**本 part** 读出（与 `functionCall` 平级，不是它的子字段），
    /// 否则下一个请求根本无法把它放回原处。
    #[test]
    fn gemini_captures_the_part_level_thought_signature() {
        let mut p = Dialect::GeminiGenerate.parser();
        let events = collect(
            p.as_mut(),
            &["data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"todowrite\",\"args\":{}},\"thoughtSignature\":\"SIG_A\"}]}}]}"],
        );
        let sig = events.iter().find_map(|e| match e {
            StreamEvent::ToolCallStart {
                thought_signature, ..
            } => Some(thought_signature.clone()),
            _ => None,
        });
        assert_eq!(
            sig.flatten().as_deref(),
            Some("SIG_A"),
            "the part-level signature must ride along with its own call: {:?}",
            events
        );
    }

    /// 并行调用时上游只给**第一个** part 签名（官方约定）。第二个 part 必须保持
    /// `None`，而不是去继承第一个的——签名不可挪到别的 part 上。
    #[test]
    fn gemini_parallel_calls_do_not_inherit_a_signature() {
        let mut p = Dialect::GeminiGenerate.parser();
        let events = collect(
            p.as_mut(),
            &["data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"todowrite\",\"args\":{}},\"thoughtSignature\":\"SIG_A\"},{\"functionCall\":{\"name\":\"ls\",\"args\":{}}}]}}]}"],
        );
        let sigs: Vec<Option<String>> = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallStart {
                    thought_signature, ..
                } => Some(thought_signature.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            sigs,
            vec![Some("SIG_A".to_string()), None],
            "only the first part carries a signature: {:?}",
            events
        );
    }

    /// 捕获到的签名必须**原样**回到同一个 part 上，且不能被截断或改写
    /// （官方：截断/损坏的签名同样 400）。
    #[test]
    fn gemini_replays_the_real_signature_verbatim() {
        let req = DialectRequest {
            model: "gemini-4-carbon".into(),
            messages: vec![
                ChatMessage::user("hi"),
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "gemini-call-0".into(),
                    call_type: "function".into(),
                    thought_signature: Some("SIG_A".into()),
                    function: FunctionCall {
                        name: "todowrite".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result("gemini-call-0", "ok"),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        assert_eq!(
            b["contents"][1]["parts"][0]["thoughtSignature"], "SIG_A",
            "a real signature must be replayed exactly, never replaced by the sentinel"
        );
    }

    /// 没有真实签名时（老会话落盘、别的模型产出的历史），Gemini 3+ 必须补官方
    /// 哨兵值，否则 400。**只有第一个 part 补**：官方校验只看每个 step 的第一个。
    #[test]
    fn gemini_3_falls_back_to_the_documented_sentinel_on_the_first_call_only() {
        let req = DialectRequest {
            model: "gemini-4-carbon".into(),
            messages: vec![
                ChatMessage::user("hi"),
                ChatMessage::assistant_with_tools(vec![
                    ToolCall {
                        id: "c0".into(),
                        call_type: "function".into(),
                        thought_signature: None,
                        function: FunctionCall {
                            name: "todowrite".into(),
                            arguments: "{}".into(),
                        },
                    },
                    ToolCall {
                        id: "c1".into(),
                        call_type: "function".into(),
                        thought_signature: None,
                        function: FunctionCall {
                            name: "ls".into(),
                            arguments: "{}".into(),
                        },
                    },
                ]),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        let parts = b["contents"][1]["parts"].as_array().unwrap();
        assert_eq!(
            parts[0]["thoughtSignature"], GEMINI_SKIP_THOUGHT_SIGNATURE,
            "the first call of a step must carry the sentinel when no real signature exists"
        );
        assert!(
            parts[1].get("thoughtSignature").is_none(),
            "a later parallel part must not be handed a signature it never had: {}",
            parts[1]
        );
    }

    /// Gemini 2.x 不强制签名（缺失只降质量），所以不给它们注入任何字段——
    /// 非强制模型的 wire 必须逐字节不变。
    #[test]
    fn gemini_2_gets_no_injected_signature() {
        let req = DialectRequest {
            model: "gemini-2.5-pro".into(),
            messages: vec![
                ChatMessage::user("hi"),
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c0".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        assert!(
            b["contents"][1]["parts"][0]
                .get("thoughtSignature")
                .is_none(),
            "Gemini 2.x must stay byte-identical"
        );
    }

    /// 签名不能泄漏到别的方言：OpenAI chat 的 `tool_calls` 是 serde 直接序列化的
    /// `ToolCall`，一个多余字段就是一次 400。
    #[test]
    fn thought_signature_never_leaks_into_the_openai_wire() {
        let req = DialectRequest {
            model: "gpt-4o".into(),
            messages: vec![ChatMessage::assistant_with_tools(vec![ToolCall {
                id: "c0".into(),
                call_type: "function".into(),
                thought_signature: Some("SIG_A".into()),
                function: FunctionCall {
                    name: "read".into(),
                    arguments: "{}".into(),
                },
            }])],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert!(
            b["messages"][0]["tool_calls"][0]
                .get("thought_signature")
                .is_none(),
            "the Gemini-only field must not reach an OpenAI request: {}",
            b["messages"][0]["tool_calls"][0]
        );
    }

    /// 【无版本号别名 · 兜底漏网】`gemini-helium` 的 id 里没有数字段，
    /// `id_version` 返回 `None`，于是此前落到 `unwrap_or(false)` —— 上一轮那个
    /// 400 修复在这两个型号上**完全失效**：带无签名历史（老会话落盘、别的模型
    /// 切过来）的请求必然被 400。
    #[test]
    fn unversioned_gemini_helium_still_gets_the_signature_sentinel() {
        let req = DialectRequest {
            model: "gemini-helium".into(),
            messages: vec![
                ChatMessage::user("hi"),
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c0".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
                ChatMessage::tool_result("c0", "ok"),
            ],
            tools: vec![tool_def()],
            ..Default::default()
        };
        let b = Dialect::GeminiGenerate.request_body(&req);
        assert_eq!(
            b["contents"][1]["parts"][0]["thoughtSignature"], GEMINI_SKIP_THOUGHT_SIGNATURE,
            "a version-less Gemini 4 alias must not fall through to the 2.x path"
        );
    }

    /// 【计费口径】Gemini 3+ 把思考 token 单独计在 `thoughtsTokenCount`，
    /// **不包含**在 `candidatesTokenCount` 里。只读后者会让 HIGH / XHIGH 档位的
    /// 思考开销全部漏计（admin 侧 `billing_usage.go` 按
    /// `CandidatesTokenCount + ThoughtsTokenCount` 算完成量，口径一致）。
    #[test]
    fn gemini_thoughts_token_count_is_folded_into_completion_tokens() {
        let mut p = Dialect::GeminiGenerate.parser();
        let events = collect(
            p.as_mut(),
            &["data: {\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":5,\"thoughtsTokenCount\":1120,\"totalTokenCount\":1135}}"],
        );
        let usage = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::Done { usage, .. } => usage.clone(),
                _ => None,
            })
            .expect("stream must terminate");
        assert_eq!(
            usage.completion_tokens, 1125,
            "candidates + thoughts: thinking tokens must not be dropped"
        );
        // `totalTokenCount` 上游已经含思考，不能再加一次。
        assert_eq!(usage.total_tokens, 1135);
        assert_eq!(usage.prompt_tokens, 10);
    }

    /// 思考 token 缺失时行为逐字节不变（Gemini 2.x / 未思考的轮次）。
    #[test]
    fn gemini_usage_without_thoughts_token_count_is_unchanged() {
        let mut p = Dialect::GeminiGenerate.parser();
        let events = collect(
            p.as_mut(),
            &["data: {\"usageMetadata\":{\"promptTokenCount\":3,\"candidatesTokenCount\":5,\"totalTokenCount\":8}}"],
        );
        let usage = events
            .iter()
            .find_map(|e| match e {
                StreamEvent::Done { usage, .. } => usage.clone(),
                _ => None,
            })
            .expect("stream must terminate");
        assert_eq!(usage.completion_tokens, 5);
        assert_eq!(usage.total_tokens, 8);
    }

    // ── Robustness ────────────────────────────────────────────────────────────

    /// Every parser must terminate with exactly one `Done`, even on a truncated
    /// stream. Without it the ReAct loop waits forever on a channel that closed.
    #[test]
    fn every_parser_terminates_on_a_truncated_stream() {
        for d in [
            Dialect::OpenAiChat,
            Dialect::OpenAiResponses,
            Dialect::AnthropicMessages,
            Dialect::GeminiGenerate,
        ] {
            let mut p = d.parser();
            let events = collect(
                p.as_mut(),
                &["data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}"],
            );
            let dones = events
                .iter()
                .filter(|e| matches!(e, StreamEvent::Done { .. }))
                .count();
            assert_eq!(dones, 1, "{:?} must emit exactly one Done", d);
        }
    }

    /// A second terminator must not produce a second `Done`: the loop treats the
    /// first as end-of-turn and a duplicate would corrupt accounting.
    #[test]
    fn done_is_emitted_only_once() {
        let mut p = Dialect::OpenAiChat.parser();
        let events = collect(p.as_mut(), &["data: [DONE]", "data: [DONE]"]);
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, StreamEvent::Done { .. }))
                .count(),
            1
        );
    }

    /// Malformed JSON, blank lines, SSE comments and unknown event types must all
    /// be ignored rather than panicking or ending the stream.
    #[test]
    fn malformed_input_is_ignored() {
        for d in [
            Dialect::OpenAiChat,
            Dialect::OpenAiResponses,
            Dialect::AnthropicMessages,
            Dialect::GeminiGenerate,
        ] {
            let mut p = d.parser();
            let events = collect(
                p.as_mut(),
                &[
                    "",
                    ": keep-alive comment",
                    "event: something",
                    "data: {not json at all",
                    "data: {\"type\":\"totally.unknown.event\"}",
                    "data: {}",
                    "{\"garbage\":true}",
                ],
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|e| matches!(e, StreamEvent::Done { .. }))
                    .count(),
                1,
                "{:?} must still terminate cleanly",
                d
            );
            assert!(
                !events.iter().any(|e| matches!(e, StreamEvent::Error(_))),
                "{:?} turned noise into an error: {:?}",
                d,
                events
            );
        }
    }

    /// A CJK delta split across frames must not be mangled. The byte-level
    /// decoding is the client's job (`StreamDecoder`), but the parser must not
    /// re-encode through a lossy path.
    #[test]
    fn cjk_content_survives_parsing() {
        let mut p = Dialect::OpenAiChat.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}",
                "data: {\"choices\":[{\"delta\":{\"content\":\"世界\"}}]}",
                "data: [DONE]",
            ],
        );
        assert_eq!(texts(&events), "你好世界");
    }

    /// Parallel tool calls in one OpenAI frame must keep distinct indices.
    #[test]
    fn parallel_tool_calls_keep_distinct_indices() {
        let mut p = Dialect::OpenAiChat.parser();
        let events = collect(
            p.as_mut(),
            &[
                "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"a\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}},{\"index\":1,\"id\":\"b\",\"function\":{\"name\":\"grep\",\"arguments\":\"{}\"}}]}}]}",
                "data: [DONE]",
            ],
        );
        let starts: Vec<(u32, String)> = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolCallStart { index, name, .. } => Some((*index, name.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(
            starts,
            vec![(0, "read".to_string()), (1, "grep".to_string())]
        );
    }

    // ─── DeepSeek thinking-mode 思考字段（2026-12-25 修正）────────────────────
    //
    // 带 tools 的请求里 assistant 的 `reasoning_content` 字段**必须存在**（缺字段即
    // 官方 400），但内容恒为占位符——真实思维链**永不回放**（见
    // [`REASONING_REPLAY_PLACEHOLDER`]）。不带 tools 时整字段剥离。

    fn ds_tool_def() -> ToolDefinition {
        ToolDefinition::new(
            "read",
            "read a file",
            serde_json::json!({ "type": "object", "properties": {} }),
        )
    }

    /// 一个「带 CoT 的 assistant 轮 + 工具结果」的最小多轮历史。
    fn history_with_reasoning() -> Vec<ChatMessage> {
        let mut assistant =
            ChatMessage::assistant_with_reasoning("let me look", "I should read it");
        assistant.tool_calls = Some(vec![ToolCall {
            id: "c1".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: FunctionCall {
                name: "read".into(),
                arguments: "{}".into(),
            },
        }]);
        vec![
            ChatMessage::user("task"),
            assistant,
            ChatMessage::tool_result("c1", "ok"),
        ]
    }

    /// 【思考不回放】带 tools 时每一轮的 `reasoning_content` 恒为占位符——
    /// **一个字节的真实思维链都不许上 wire**，最新一轮也不例外。
    ///
    /// 报障会话 `work-my2ulv0t`（deepseek-v4.1-flash）：累计思考 118,977 字符，
    /// 最终请求 input 148,227 / cache_read 145,920。回放一旦恢复，用户看到的输入
    /// 与缓存会立刻重新膨胀。
    #[test]
    fn chat_never_replays_the_real_chain_of_thought() {
        let long = "思考：先定位，再修复。".repeat(200);
        let older = ChatMessage::assistant_with_reasoning("first", &long);
        let latest = ChatMessage::assistant_with_reasoning("second", &long);
        let req = DialectRequest {
            model: "deepseek-flash".into(),
            messages: vec![
                ChatMessage::user("task"),
                older,
                ChatMessage::tool_result("c1", "ok"),
                latest,
            ],
            tools: vec![ds_tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);

        for idx in [1usize, 3] {
            assert_eq!(
                b["messages"][idx]["reasoning_content"].as_str(),
                Some(REASONING_REPLAY_PLACEHOLDER),
                "第 {idx} 条必须只带占位符：{}",
                b["messages"][idx]
            );
        }
        let text = b.to_string();
        assert!(
            !text.contains("先定位"),
            "真实思维链不得出现在请求体里: {text}"
        );
        assert!(
            !text.contains("trimmed for replay"),
            "裁剪留痕标记也不该再出现——那是旧回放形态的产物"
        );
    }

    /// 不带 tools 时仍然是整字段剥离：那一侧官方说会被忽略，严格网关会判未知字段。
    #[test]
    fn chat_strips_reasoning_only_when_tools_are_absent() {
        let long = "思考：先定位，再修复。".repeat(200);
        let req = DialectRequest {
            model: "deepseek-flash".into(),
            messages: vec![
                ChatMessage::user("task"),
                ChatMessage::assistant_with_reasoning("first", &long),
            ],
            tools: Vec::new(),
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert!(
            b["messages"][1].get("reasoning_content").is_none(),
            "不带 tools 时不应带字段: {}",
            b["messages"][1]
        );
    }

    /// 带 tools → 字段必须在且非空（缺字段 / 空串即官方 400），内容是占位符。
    #[test]
    fn chat_sends_a_non_empty_placeholder_when_tools_are_present() {
        let req = DialectRequest {
            model: "deepseek-flash".into(),
            messages: history_with_reasoning(),
            tools: vec![ds_tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        let sent = b["messages"][1]["reasoning_content"]
            .as_str()
            .expect("带 tools 时缺 reasoning_content 即 400");
        assert!(!sent.is_empty(), "空串会被官方端点拒绝");
        assert_eq!(sent, REASONING_REPLAY_PLACEHOLDER);
        assert_ne!(sent, "I should read it", "真实 CoT 不得回放");
    }

    /// 不带 tools → 官方说会被忽略；主动剥离，避免严格网关判未知字段。
    #[test]
    fn chat_strips_reasoning_content_without_tools() {
        let req = DialectRequest {
            model: "deepseek-flash".into(),
            messages: history_with_reasoning(),
            tools: Vec::new(),
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert!(
            b["messages"][1].get("reasoning_content").is_none(),
            "不带 tools 时不应回传: {}",
            b["messages"][1]
        );
    }

    /// 上游没产出思维链的模型，wire 上逐字节零变化——绝不能凭空塞一个字段。
    #[test]
    fn chat_emits_no_reasoning_field_when_there_was_none() {
        let req = DialectRequest {
            model: "gpt-4o-mini".into(),
            messages: vec![ChatMessage::user("hi"), ChatMessage::assistant("hello")],
            tools: vec![ds_tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert!(
            b["messages"][1].get("reasoning_content").is_none(),
            "无 CoT 的 assistant 不应带字段: {}",
            b["messages"][1]
        );
    }

    /// 空串必须按「没有」处理：写入侧与重建侧都过滤，但 wire 层再兜一次。
    #[test]
    fn chat_treats_empty_reasoning_as_absent() {
        let msg = ChatMessage::assistant_with_reasoning("hi", "");
        assert!(msg.reasoning_content.is_none(), "构造器不得为空调生字段");
    }

    /// 【2026-12-25 · 占位符闭环】DeepSeek + 带 tools：**每一条** assistant 消息都
    /// 必须带字段，即使那一轮本来就没有思维链。
    ///
    /// 官方规则是「所有先前轮次」，缺一条即 400。缺字段的轮次在真实会话里到处都是：
    /// `/agent` 直连时内核自己合成的 assistant+tool_calls、关闭思考的轮次、网关用
    /// `reasoning` 键的轮次、跨轮历史里没有 `metadata.reasoningContent` 的行。
    #[test]
    fn deepseek_with_tools_always_carries_the_placeholder_field() {
        let req = DialectRequest {
            model: "deepseek-flash".into(),
            messages: vec![
                ChatMessage::user("task"),
                ChatMessage::assistant("我先看看"),
                ChatMessage::tool_result("c1", "ok"),
                ChatMessage::assistant_with_tools(vec![ToolCall {
                    id: "c2".into(),
                    call_type: "function".into(),
                    thought_signature: None,
                    function: FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }]),
            ],
            tools: vec![ds_tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        for idx in [1usize, 3] {
            assert_eq!(
                b["messages"][idx]["reasoning_content"].as_str(),
                Some(REASONING_REPLAY_PLACEHOLDER),
                "第 {idx} 条 assistant 缺字段即官方 400: {}",
                b["messages"][idx]
            );
        }
    }

    /// 空串在 DeepSeek + 带 tools 的请求里同样致命（官方端点拒空串），必须变成占位符。
    /// 空串只可能来自外部快照的反序列化——内核所有构造器与重建侧都过滤了空串。
    #[test]
    fn deepseek_empty_reasoning_string_becomes_the_placeholder() {
        let mut assistant = ChatMessage::assistant("hi");
        assistant.reasoning_content = Some(String::new());
        let req = DialectRequest {
            model: "deepseek-flash".into(),
            messages: vec![ChatMessage::user("task"), assistant],
            tools: vec![ds_tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert_eq!(
            b["messages"][1]["reasoning_content"].as_str(),
            Some(REASONING_REPLAY_PLACEHOLDER),
            "空串会被官方端点拒绝: {}",
            b["messages"][1]
        );
    }

    /// 思考关掉就没有 thinking mode 要满足：字段不必存在（中转 `FinalizeChatRequest`
    /// 同样在 `thinking.type=disabled` 时直接放行）。
    #[test]
    fn deepseek_with_thinking_disabled_needs_no_field() {
        let req = DialectRequest {
            model: "deepseek-flash".into(),
            messages: vec![ChatMessage::user("task"), ChatMessage::assistant("hi")],
            tools: vec![ds_tool_def()],
            stream: true,
            thinking: Some("none".into()),
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert_eq!(b["thinking"]["type"], "disabled", "{b}");
        assert!(
            b["messages"][1].get("reasoning_content").is_none(),
            "思考关闭时不应带字段: {}",
            b["messages"][1]
        );
    }

    /// 非 DeepSeek 的空串不得上 wire：那条路径不补字段，但也不能把空串原样发出去
    /// （严格网关会把空串 / 未知字段判 400）。
    #[test]
    fn non_deepseek_empty_reasoning_never_reaches_the_wire() {
        let mut assistant = ChatMessage::assistant("hi");
        assistant.reasoning_content = Some(String::new());
        let req = DialectRequest {
            model: "gpt-4o".into(),
            messages: vec![ChatMessage::user("task"), assistant],
            tools: vec![ds_tool_def()],
            stream: true,
            ..Default::default()
        };
        let b = Dialect::OpenAiChat.request_body(&req);
        assert!(
            b["messages"][1].get("reasoning_content").is_none(),
            "空串不得上 wire: {}",
            b["messages"][1]
        );
    }

    /// user / system 行**永不被改写**：`reasoning_content` 只可能由 assistant 产出，
    /// 非 assistant 行上的同名字段只可能来自外部快照。两种带 tools 的形态都必须
    /// 原样通过——凭空往 user 行塞字段、或把 user 行上的字段抹掉，都是改了不是模型
    /// 产出的消息。
    #[test]
    fn non_assistant_messages_are_never_rewritten() {
        for model in ["deepseek-flash", "gpt-4o"] {
            let mut user = ChatMessage::user("task");
            user.reasoning_content = Some("外部快照带进来的字段".into());
            let req = DialectRequest {
                model: model.into(),
                messages: vec![user, ChatMessage::assistant("hi")],
                tools: vec![ds_tool_def()],
                stream: true,
                ..Default::default()
            };
            let b = Dialect::OpenAiChat.request_body(&req);
            assert_eq!(
                b["messages"][0]["reasoning_content"].as_str(),
                Some("外部快照带进来的字段"),
                "{model}: user 行必须原样通过: {}",
                b["messages"][0]
            );
        }
    }

    /// 【镜像守卫】[`deepseek_thinking_disabled`] 手工镜像 `openai_chat_body` 里那段
    /// 发出逻辑。两边一旦漂移，就是「思考明明关着却补字段」或「思考开着却漏字段
    /// （官方 400）」，而且都要等到线上才暴露。
    ///
    /// 这里把 DeepSeek 厂商模型 × 全部档位的 `thinking` 字段形态与判据逐格对拍：
    /// 只要 `thinking.type=disabled`（或 `enable_thinking=false`）出现，判据必须为真。
    #[test]
    fn deepseek_thinking_disabled_mirrors_the_emitted_thinking_field() {
        let levels = [
            None,
            Some("none"),
            Some("minimal"),
            Some("low"),
            Some("medium"),
            Some("high"),
            Some("xhigh"),
            Some("max"),
            Some("ultra"),
            Some("auto"),
            Some(""),
            Some("on"),
        ];
        for model in ["deepseek-chat", "deepseek-reasoner", "deepseek-v4.1-flash"] {
            for level in levels {
                let req = DialectRequest {
                    model: model.into(),
                    messages: vec![ChatMessage::user("task"), ChatMessage::assistant("hi")],
                    tools: vec![ds_tool_def()],
                    stream: true,
                    thinking: level.map(str::to_string),
                    ..Default::default()
                };
                let b = Dialect::OpenAiChat.request_body(&req);
                let emitted_off = b["thinking"]["type"].as_str() == Some("disabled")
                    || b["enable_thinking"].as_bool() == Some(false);
                assert_eq!(
                    deepseek_thinking_disabled(model, level),
                    emitted_off,
                    "{model} / {level:?}: 判据必须与 wire 上发出的思考开关一致: {b}"
                );
                // 判据为真时字段必须不存在；为假时每一条 assistant 都必须带占位符。
                let has_field = b["messages"][1].get("reasoning_content").is_some();
                assert_eq!(
                    has_field, !emitted_off,
                    "{model} / {level:?}: 字段形态与思考开关不一致: {b}"
                );
            }
        }
    }

    /// 其他方言绝不能带上这个 OpenAI 专有字段：它们的消息是逐字段手写构造的，
    /// 但任何一条未来改动把它泄漏出去都只会换来一个 400。
    #[test]
    fn non_openai_dialects_never_leak_reasoning_content() {
        let req = DialectRequest {
            model: "m".into(),
            messages: history_with_reasoning(),
            tools: vec![ds_tool_def()],
            stream: true,
            ..Default::default()
        };
        for (name, body) in [
            ("anthropic", Dialect::AnthropicMessages.request_body(&req)),
            ("gemini", Dialect::GeminiGenerate.request_body(&req)),
            ("responses", Dialect::OpenAiResponses.request_body(&req)),
        ] {
            let text = body.to_string();
            assert!(
                !text.contains("reasoning_content"),
                "{name} 方言不得出现 reasoning_content: {text}"
            );
        }
    }

    // ── 「别的模型会不会因此报错」的回归防线 ────────────────────────────────
    //
    // 回放只允许发生在两个条件同时成立时：请求带 tools，且该轮 CoT 确实来自
    // `reasoning_content` 键。任何其它来源的思考文本都只显示、不回放——否则就是给
    // 一个不认识该字段的 provider 多发未知字段，把原本正常的模型弄成 400。

    fn reasoning_events(line: &str) -> Vec<StreamEvent> {
        let mut p = Dialect::OpenAiChat.parser();
        collect(p.as_mut(), &[line, "data: [DONE]"])
    }

    /// 只有 `reasoning_content` 键来的思考才可回放。
    #[test]
    fn only_reasoning_content_key_is_replayable() {
        let own =
            reasoning_events("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"cot\"}}]}");
        assert!(
            own.iter().any(|e| matches!(
                e,
                StreamEvent::ReasoningDelta { text, replayable: true } if text == "cot"
            )),
            "reasoning_content 来的必须可回放: {own:?}"
        );

        // 只用 `reasoning` 键的网关：照常显示，但绝不可回放。
        let borrowed =
            reasoning_events("data: {\"choices\":[{\"delta\":{\"reasoning\":\"summary\"}}]}");
        assert!(
            borrowed.iter().any(|e| matches!(
                e,
                StreamEvent::ReasoningDelta { text, replayable: false } if text == "summary"
            )),
            "reasoning 键来的必须显示但不可回放: {borrowed:?}"
        );
    }

    /// 两键同时出现时只推一个 delta。旧实现各推一个，同一段思考被渲染两遍。
    #[test]
    fn both_keys_present_yield_a_single_delta() {
        let events = reasoning_events(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"a\",\"reasoning\":\"b\"}}]}",
        );
        let n = events
            .iter()
            .filter(|e| matches!(e, StreamEvent::ReasoningDelta { .. }))
            .count();
        assert_eq!(n, 1, "同一帧不得推两个思考 delta: {events:?}");
    }

    /// Anthropic / Responses 的 thinking 一律不可回放——它们的请求 schema 里根本没有
    /// `reasoning_content`，回放即未知字段。
    #[test]
    fn other_dialects_emit_non_replayable_reasoning() {
        let mut a = Dialect::AnthropicMessages.parser();
        let anthropic = collect(
            a.as_mut(),
            &[
                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hmm\"}}",
                "data: [DONE]",
            ],
        );
        assert!(
            anthropic.iter().any(|e| matches!(
                e,
                StreamEvent::ReasoningDelta {
                    replayable: false,
                    ..
                }
            )),
            "Anthropic thinking 不可回放: {anthropic:?}"
        );

        let mut r = Dialect::OpenAiResponses.parser();
        let responses = collect(
            r.as_mut(),
            &[
                "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"hmm\"}",
                "data: [DONE]",
            ],
        );
        assert!(
            responses.iter().any(|e| matches!(
                e,
                StreamEvent::ReasoningDelta {
                    replayable: false,
                    ..
                }
            )),
            "Responses reasoning summary 不可回放: {responses:?}"
        );
    }

    /// 不产出思维链的模型，wire 逐字节零变化——这是「别的模型不会因此报错」的根本保证。
    #[test]
    fn models_without_reasoning_keep_the_wire_unchanged() {
        let req = DialectRequest {
            model: "gpt-4o".into(),
            messages: vec![
                ChatMessage::system("sys"),
                ChatMessage::user("hi"),
                ChatMessage::assistant("hello"),
            ],
            tools: vec![ds_tool_def()],
            stream: true,
            ..Default::default()
        };
        let text = Dialect::OpenAiChat.request_body(&req).to_string();
        assert!(
            !text.contains("reasoning_content"),
            "无 CoT 的请求不得出现该字段: {text}"
        );
    }

    // ── Gemini terminal ───────────────────────────────────────────────────────

    /// Gemini 的终止信号是最后一个 candidate 上的 `finishReason`，它**不是**终止
    /// 事件：后面还可能跟着只带 `usageMetadata` 的尾帧。所以 `feed_line` 不得在
    /// 这里发 `Done`（会丢 usage），而必须通过 `saw_terminal()` 告诉传输层"这条流
    /// 自己收尾了"——否则每一条完整的 Gemini 流都会被误判成截断。
    #[test]
    fn gemini_defers_done_but_reports_its_own_terminator() {
        let mut p = GeminiParser::default();
        let events = p.feed_line(
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]},\"finishReason\":\"STOP\"}]}",
        );
        assert!(
            !events.iter().any(|e| matches!(e, StreamEvent::Done { .. })),
            "feed_line 不得提前终止，尾随 usage 帧会被丢掉: {events:?}"
        );
        assert!(p.saw_terminal(), "finishReason 必须被上报为协议终止");

        let tail = p.finish();
        assert_eq!(tail.len(), 1, "{tail:?}");
        match &tail[0] {
            StreamEvent::Done { finish_reason, .. } => assert_eq!(finish_reason, "stop"),
            other => panic!("finish() 必须补出 Done: {other:?}"),
        }
    }

    /// 没有 `finishReason`（或只有 UNSPECIFIED / 空串）的 Gemini 流必须仍然可被
    /// 判成截断——这正是"上游被掐断要老实报错"的那一半。
    #[test]
    fn gemini_without_a_real_finish_reason_is_not_terminated() {
        let mut cut = GeminiParser::default();
        cut.feed_line("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"half\"}]}}]}");
        assert!(!cut.saw_terminal(), "被掐断的流必须仍可识别");

        let mut unspecified = GeminiParser::default();
        unspecified
            .feed_line("data: {\"candidates\":[{\"finishReason\":\"FINISH_REASON_UNSPECIFIED\"}]}");
        assert!(!unspecified.saw_terminal(), "UNSPECIFIED 不算终止");

        let mut empty = GeminiParser::default();
        empty.feed_line("data: {\"candidates\":[{\"finishReason\":\"\"}]}");
        assert!(!empty.saw_terminal(), "空 finishReason 不算终止");
    }

    /// 其它方言不受影响：默认实现必须仍然是"没见到协议终止"，截断检测照旧。
    #[test]
    fn other_dialects_keep_the_truncation_default() {
        let mut chat = OpenAiChatParser::default();
        chat.feed_line("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}");
        assert!(!chat.saw_terminal(), "chat 仍然只认 [DONE]");

        let mut responses = ResponsesParser::default();
        responses.feed_line("data: {\"type\":\"response.output_text.delta\",\"delta\":\"x\"}");
        assert!(
            !responses.saw_terminal(),
            "Responses 仍然只认自己的终止事件"
        );
    }

    /// 三个非 Gemini 方言的 `saw_terminal()` 只在**自己已经发出终止事件**后为真。
    /// 传输层只在没见到 `Done` 时才问它，所以这里为真唯一意味着"这条流以自己的
    /// error 帧收尾"——补上它，尾帧里的 error 才不会被再叠一条"连接提前关闭"。
    #[test]
    fn error_frames_count_as_each_dialects_own_terminator() {
        let mut chat = OpenAiChatParser::default();
        chat.feed_line("data: {\"error\":{\"message\":\"boom\"}}");
        assert!(chat.saw_terminal(), "chat 的 error 载荷就是它自己的终止");

        let mut responses = ResponsesParser::default();
        responses.feed_line("data: {\"type\":\"error\",\"message\":\"boom\"}");
        assert!(
            responses.saw_terminal(),
            "Responses 的 error 事件就是它自己的终止"
        );

        let mut anthropic = AnthropicParser::default();
        anthropic.feed_line("data: {\"type\":\"error\",\"error\":{\"message\":\"boom\"}}");
        assert!(
            anthropic.saw_terminal(),
            "Anthropic 的 error 事件就是它自己的终止"
        );
    }

    /// 被掐断（没有任何终止事件）的流必须仍然可判成截断：新加的 `saw_terminal()`
    /// 不得放宽这条判据。
    #[test]
    fn severed_streams_stay_detectable_in_every_dialect() {
        let mut chat = OpenAiChatParser::default();
        chat.feed_line("data: {\"choices\":[{\"delta\":{\"content\":\"half\"}}]}");
        assert!(!chat.saw_terminal(), "chat 半截流必须仍判截断");

        let mut responses = ResponsesParser::default();
        responses.feed_line("data: {\"type\":\"response.output_text.delta\",\"delta\":\"half\"}");
        assert!(!responses.saw_terminal(), "Responses 半截流必须仍判截断");

        let mut anthropic = AnthropicParser::default();
        anthropic.feed_line(
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"half\"}}",
        );
        assert!(!anthropic.saw_terminal(), "Anthropic 半截流必须仍判截断");

        let mut gemini = GeminiParser::default();
        gemini
            .feed_line("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"half\"}]}}]}");
        assert!(!gemini.saw_terminal(), "Gemini 半截流必须仍判截断");
    }

    /// Gemini 的阻断类 finishReason 是"上游明确拒绝"，不是"正常完成"：必须发一条
    /// 显式 error，且 `finish()` 不得再补一个 `Done` 把空回答包装成完成。
    #[test]
    fn gemini_blocked_finish_reason_is_an_explicit_error() {
        let mut p = GeminiParser::default();
        let events = p.feed_line(
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"partial\"}]},\"finishReason\":\"SAFETY\"}]}",
        );
        assert_eq!(events.len(), 1, "{events:?}");
        match &events[0] {
            StreamEvent::Error(msg) => assert!(msg.contains("SAFETY"), "{msg}"),
            other => panic!("阻断必须发 error，不得静默完成: {other:?}"),
        }
        assert!(p.saw_terminal(), "流确实结束了，不能再报成截断");
        assert!(p.finish().is_empty(), "finish() 不得再补 Done");
    }

    /// 非阻断的真实 finishReason 不受影响：仍然由 `finish()` 补 `Done`，
    /// 尾随 usage 帧不丢。
    #[test]
    fn gemini_normal_finish_reason_is_unaffected_by_the_block_guard() {
        let mut p = GeminiParser::default();
        let events = p.feed_line(
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]},\"finishReason\":\"STOP\"}]}",
        );
        assert!(
            !events.iter().any(|e| matches!(e, StreamEvent::Error(_))),
            "正常 finishReason 不得变成 error: {events:?}"
        );
        assert!(p.saw_terminal());
        let tail = p.finish();
        assert_eq!(tail.len(), 1, "{tail:?}");
        assert!(matches!(tail[0], StreamEvent::Done { .. }), "{tail:?}");
    }

    /// 【思考摘要】`includeThoughts` 默认 false 时上游不返回人类可读的摘要，于是 UI
    /// 上的「思考」气泡是碰运气。全局打开后必须真的落到 wire 上，且不能挤掉用户选的
    /// 档位字段（两者是同一个 `thinkingConfig` 的兄弟键）。
    #[test]
    fn gemini_requests_include_thoughts_without_dropping_the_chosen_level() {
        for (model, key, want) in [
            ("gemini-2.5-flash", "thinkingBudget", json!(16384)),
            ("gemini-3.8-flash", "thinkingLevel", json!("HIGH")),
            ("gemini-helium", "thinkingLevel", json!("HIGH")),
        ] {
            let req = DialectRequest {
                model: model.into(),
                messages: vec![ChatMessage::user("hi")],
                thinking: Some("high".into()),
                ..Default::default()
            };
            let g = Dialect::GeminiGenerate.request_body(&req);
            let cfg = &g["generationConfig"]["thinkingConfig"];
            assert_eq!(cfg["includeThoughts"], json!(true), "{model}: {cfg}");
            assert_eq!(cfg[key], want, "{model}: level must survive: {cfg}");
        }
    }

    /// 用户没选档位时也必须发——这正是「思考气泡碰运气」最常见的场景（走默认档位）。
    #[test]
    fn gemini_requests_include_thoughts_even_without_a_chosen_level() {
        let req = DialectRequest {
            model: "gemini-3-pro".into(),
            messages: vec![ChatMessage::user("hi")],
            ..Default::default()
        };
        let g = Dialect::GeminiGenerate.request_body(&req);
        assert_eq!(
            g["generationConfig"]["thinkingConfig"]["includeThoughts"],
            json!(true),
            "a thinking model must ask for summaries even when no level was picked"
        );
    }


    /// 门禁：`includeThoughts` 是 `thinkingConfig` 的**子字段**，给不吃该字段的型号发
    /// 就是凭空发明协议——非 Gemini id、无版本别名、admin 能力表标为 NotConfigurable
    /// 的型号，一个字段都不许因此多出来。
    ///
    /// 断言的是「不得出现 `includeThoughts`」而不是「不得出现 thinkingConfig」：
    /// `gemini-2.5-flash-image` 这类 id 的 `thinkingBudget` 是本次改动**之前**就有的
    /// 行为，把整块判成缺失会把既有行为也一起改掉。
    #[test]
    fn non_thinking_models_never_receive_include_thoughts() {
        for model in [
            "claude-sonnet-4-5-20250929",
            "gpt-5",
            "gemini-2.5-flash-image",
            "gemini-2.5-flash-preview-tts",
            "gemini-custom-alias",
        ] {
            let req = DialectRequest {
                model: model.into(),
                messages: vec![ChatMessage::user("hi")],
                thinking: Some("high".into()),
                ..Default::default()
            };
            let g = Dialect::GeminiGenerate.request_body(&req);
            let cfg = &g["generationConfig"]["thinkingConfig"];
            assert!(
                cfg.get("includeThoughts").is_none(),
                "{model} must not be handed includeThoughts: {cfg}"
            );
        }
    }
}
