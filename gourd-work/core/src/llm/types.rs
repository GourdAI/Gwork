//! LLM message and response types (OpenAI chat completions compatible).

use serde::{Deserialize, Serialize};

/// Chat message role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

/// Message content: either a plain string or an array of typed parts
/// (OpenAI multimodal format). Serializes as string when Text, array when Parts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MessageContent {
    Text(String),
    Parts(Vec<ContentPart>),
}

impl MessageContent {
    /// Extract the plain-text portion (ignores image parts).
    pub fn text(&self) -> String {
        match self {
            MessageContent::Text(s) => s.clone(),
            MessageContent::Parts(parts) => parts
                .iter()
                .filter_map(|p| match p {
                    ContentPart::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join(""),
        }
    }

    pub fn has_images(&self) -> bool {
        matches!(self, MessageContent::Parts(parts) if parts.iter().any(|p| matches!(p, ContentPart::ImageUrl { .. })))
    }
}

/// A single content part in a multimodal message.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentPart {
    Text { text: String },
    ImageUrl { image_url: ImageUrl },
}

/// Image reference (data URL `data:image/png;base64,...` or http URL).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageUrl {
    pub url: String,
}

/// A single chat message in the conversation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: Role,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<MessageContent>,
    /// Tool calls requested by the assistant.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    /// Tool call ID this message responds to (role=tool only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Optional name (for tool messages in some APIs).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Chain-of-thought this assistant turn was produced with.
    ///
    /// 【2026-12-25 修正】它**只用于显示与跨 run 重建，不再回放给模型**：带 tools 的
    /// 请求里它恒被替换成占位符（见 `llm::dialect::REASONING_REPLAY_PLACEHOLDER`），
    /// 不带 tools 时整字段剥离。回放真实思维链会让输入与缓存逐轮膨胀（报障会话
    /// work-my2ulv0t：累计思考 118,977 字符 → 最终请求 input 148,227 / cache 145,920）。
    ///
    /// 【2026-12 DeepSeek thinking mode 硬性要求】官方文档
    /// (`api-docs.deepseek.com/guides/thinking_mode` · Tool Calls)：
    ///
    /// > for requests carrying the tools parameter, the reasoning_content must
    /// > be fully passed back to the API in all subsequent requests — even for
    /// > turns where the model did not perform a tool call. If your code does
    /// > not correctly pass back reasoning_content, the API will return a 400.
    ///
    /// 这不是可选的上下文增强，是**协议要求**：内核此前根本没有这个字段
    /// （`react` 里的 `reasoning_buf` 注释明写「never fed back into messages」，
    /// 只喂腐蚀门禁），于是每一个带 tools 的多轮请求都被官方判 400
    /// `The reasoning_content in the thinking mode must be passed back to the API`，
    /// 且重试永远无法自愈——同一个 payload 每次都被拒。
    ///
    /// 字段只在**上游真的产出过** `reasoning_content` 时才非 `None`（构造器与重建侧
    /// 都过滤空串），所以落盘、显示与跨轮重建对不返回思维链的模型逐字节不变；但
    /// **wire 上 DeepSeek 厂商的请求会为每一条 assistant 补占位符**（见
    /// `llm::dialect::reasoning_field_mode`），非 DeepSeek 厂商仍然逐字节零变化。
    /// 序列化与反序列化都带 `default`，老会话落盘数据与旧 `messages_json` 照常读取。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_content: Option<String>,
}

impl ChatMessage {
    fn plain(role: Role, content: impl Into<String>) -> Self {
        Self {
            role,
            content: Some(MessageContent::Text(content.into())),
            tool_calls: None,
            tool_call_id: None,
            name: None,
            reasoning_content: None,
        }
    }

    pub fn system(content: impl Into<String>) -> Self {
        Self::plain(Role::System, content)
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self::plain(Role::User, content)
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self::plain(Role::Assistant, content)
    }

    /// User message with text plus image data URLs (multimodal).
    pub fn user_with_images(text: &str, image_urls: Vec<String>) -> Self {
        if image_urls.is_empty() {
            return Self::user(text);
        }
        let mut parts = vec![ContentPart::Text {
            text: text.to_string(),
        }];
        for url in image_urls {
            parts.push(ContentPart::ImageUrl {
                image_url: ImageUrl { url },
            });
        }
        Self {
            role: Role::User,
            content: Some(MessageContent::Parts(parts)),
            tool_calls: None,
            tool_call_id: None,
            name: None,
            reasoning_content: None,
        }
    }

    /// Tool-result message with text plus image data URLs (multimodal).
    ///
    /// Same shape as [`Self::user_with_images`] but with `role = tool`; the
    /// OpenAI-compatible dialect serializes `MessageContent::Parts` natively
    /// for tool messages, giving the model the vision channel for images a
    /// tool (read) pulled off disk.
    pub fn tool_result_with_images(
        tool_call_id: impl Into<String>,
        text: &str,
        image_urls: Vec<String>,
    ) -> Self {
        if image_urls.is_empty() {
            return Self::tool_result(tool_call_id, text);
        }
        let mut parts = vec![ContentPart::Text {
            text: text.to_string(),
        }];
        for url in image_urls {
            parts.push(ContentPart::ImageUrl {
                image_url: ImageUrl { url },
            });
        }
        Self {
            role: Role::Tool,
            content: Some(MessageContent::Parts(parts)),
            tool_calls: None,
            tool_call_id: Some(tool_call_id.into()),
            name: None,
            reasoning_content: None,
        }
    }

    pub fn assistant_with_tools(tool_calls: Vec<ToolCall>) -> Self {
        Self {
            role: Role::Assistant,
            content: None,
            tool_calls: Some(tool_calls),
            tool_call_id: None,
            name: None,
            reasoning_content: None,
        }
    }

    /// Assistant turn carrying the chain-of-thought it was produced with.
    ///
    /// 【2026-12-25 修正】这条消息里的思维链**只用于显示与重建**，wire 上恒被替换成
    /// 占位符（见 [`ChatMessage::reasoning_content`]）。`reasoning` 为空串时与
    /// [`Self::assistant`] 完全等价——上游没产出思维链的模型不会因此多出字段。
    pub fn assistant_with_reasoning(content: impl Into<String>, reasoning: &str) -> Self {
        Self {
            role: Role::Assistant,
            content: Some(MessageContent::Text(content.into())),
            tool_calls: None,
            tool_call_id: None,
            name: None,
            reasoning_content: (!reasoning.is_empty()).then(|| reasoning.to_string()),
        }
    }

    pub fn tool_result(tool_call_id: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: Role::Tool,
            content: Some(MessageContent::Text(content.into())),
            tool_calls: None,
            tool_call_id: Some(tool_call_id.into()),
            name: None,
            reasoning_content: None,
        }
    }

    /// Convenience: text content or empty string.
    pub fn content_text(&self) -> String {
        self.content.as_ref().map(|c| c.text()).unwrap_or_default()
    }
}

/// A tool call requested by the model.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub call_type: String,
    pub function: FunctionCall,
    /// Gemini `thoughtSignature` for this call's part, exactly as the model
    /// returned it.
    ///
    /// 【Gemini 3+ 协议要求】`thoughtSignature` 是 part 级的**协议状态**：模型在
    /// 产出 `functionCall` 时把它一起发回，Gemini 3 及以后要求下一个请求把同一个
    /// part 连同这个签名**原样**带回去，缺失就 400
    /// `Function call is missing a thought_signature in functionCall parts`
    /// （见 `llm::dialect::gemini_body`）。因此它必须挂在**这条调用**上跟着走，
    /// 不能塞进任何按轮聚合的缓冲区——签名不能挪到别的 part 上，也不能合并。
    ///
    /// 只在 Gemini 方言里读写；其它方言从不填它，`skip_serializing_if` 保证
    /// OpenAI / Anthropic / Responses 的 wire 逐字节不变。老会话落盘数据缺该
    /// 字段时按 `None` 反序列化。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_signature: Option<String>,
}

/// Function call details within a tool call.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FunctionCall {
    pub name: String,
    /// JSON-encoded arguments string.
    pub arguments: String,
}

/// Tool definition sent to the model.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDefinition {
    #[serde(rename = "type")]
    pub tool_type: String,
    pub function: FunctionDefinition,
}

/// Function schema definition.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FunctionDefinition {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

impl ToolDefinition {
    pub fn new(name: &str, description: &str, parameters: serde_json::Value) -> Self {
        Self {
            tool_type: "function".into(),
            function: FunctionDefinition {
                name: name.into(),
                description: description.into(),
                parameters,
            },
        }
    }
}

/// Chat completion request body.
#[derive(Debug, Clone, Serialize)]
pub struct ChatCompletionRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ToolDefinition>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<String>,
    pub stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
}

/// A single SSE chunk in a streaming response.
#[derive(Debug, Clone, Deserialize)]
pub struct StreamChunk {
    pub id: Option<String>,
    pub choices: Vec<StreamChoice>,
    pub usage: Option<UsageInfo>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StreamChoice {
    pub index: u32,
    pub delta: StreamDelta,
    pub finish_reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct StreamDelta {
    pub role: Option<String>,
    pub content: Option<String>,
    /// Reasoning/thinking content (DeepSeek `reasoning_content`, Claude thinking).
    #[serde(default)]
    pub reasoning_content: Option<String>,
    pub tool_calls: Option<Vec<StreamToolCallDelta>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StreamToolCallDelta {
    pub index: u32,
    pub id: Option<String>,
    #[serde(rename = "type")]
    pub call_type: Option<String>,
    pub function: Option<StreamFunctionDelta>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StreamFunctionDelta {
    pub name: Option<String>,
    pub arguments: Option<String>,
}

/// Token usage information.
///
/// Cache fields are captured because the usage ledger reports cache-hit rate
/// per model; without them every Rust-produced session shows 0% cache hit even
/// when the provider served most of the prompt from cache.
///
/// Two wire dialects are accepted, matching what the Java kernel sees:
///   - OpenAI-compatible: `prompt_tokens_details.cached_tokens` (a **subset** of
///     `prompt_tokens`);
///   - Anthropic-native: `cache_read_input_tokens` / `cache_creation_input_tokens`
///     as **siblings** of `input_tokens` (not included in it).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct UsageInfo {
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
    #[serde(default)]
    pub total_tokens: u64,
    /// Anthropic-native: tokens read from prompt cache.
    #[serde(default, alias = "cache_read_input_tokens")]
    pub cache_read_tokens: u64,
    /// Anthropic-native: tokens written into prompt cache.
    #[serde(default, alias = "cache_creation_input_tokens")]
    pub cache_creation_tokens: u64,
    /// OpenAI-compatible: `prompt_tokens_details.cached_tokens`.
    #[serde(default)]
    pub prompt_tokens_details: Option<PromptTokensDetails>,
}

/// OpenAI's nested cache breakdown (`usage.prompt_tokens_details`).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct PromptTokensDetails {
    #[serde(default, alias = "cachedTokens")]
    pub cached_tokens: u64,
}

impl UsageInfo {
    /// Effective cache-read tokens across both dialects.
    ///
    /// Takes the larger of the two rather than summing: a provider that reports
    /// both would otherwise be double-counted.
    pub fn effective_cache_read(&self) -> u64 {
        self.cache_read_tokens.max(
            self.prompt_tokens_details
                .as_ref()
                .map(|d| d.cached_tokens)
                .unwrap_or(0),
        )
    }

    /// Input tokens normalised to "everything actually sent to the model,
    /// cache included".
    ///
    /// Ported from Java's `UsageNormalizer.normalizeInputTokens`. The test is
    /// deliberately **numeric self-consistency, not dialect detection**: cache
    /// creation and cache read are both parts of the input, so an already
    /// normalised upstream must satisfy `prompt >= creation + read`. Only when
    /// `prompt < creation + read` is the value a bare delta needing the cache
    /// added on.
    ///
    /// Why not branch on "is this Anthropic": an upstream dialect parser may
    /// start summing the three itself in some version, and unconditionally
    /// adding cache would then **double-count** — inflating Claude input tokens
    /// by nearly 2x, silently. This check is safe for the OpenAI dialect too,
    /// where `cached_tokens` is a subset of `prompt_tokens` and so never enters
    /// the add branch.
    pub fn normalized_input(&self) -> u64 {
        normalize_input_tokens(
            self.prompt_tokens,
            self.cache_creation_tokens,
            self.effective_cache_read(),
        )
    }

    /// Accumulate another response's usage into this one, mirroring Java's
    /// `Metrics.addUsage`.
    ///
    /// `prompt_tokens` accumulates the **normalised** value, so a ReAct run that
    /// spans several LLM calls totals "everything sent to the model, cache
    /// included" rather than a mix of dialects. Cache counters accumulate raw.
    pub fn add(&mut self, other: &UsageInfo) {
        self.prompt_tokens = self.prompt_tokens.saturating_add(other.normalized_input());
        self.completion_tokens = self
            .completion_tokens
            .saturating_add(other.completion_tokens);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
        self.cache_creation_tokens = self
            .cache_creation_tokens
            .saturating_add(other.cache_creation_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(other.effective_cache_read());
        // Drop the nested OpenAI detail once folded into cache_read_tokens, so a
        // later effective_cache_read() cannot count the same tokens twice.
        self.prompt_tokens_details = None;
    }
}

/// Pure form of [`UsageInfo::normalized_input`], exposed for unit tests.
pub fn normalize_input_tokens(prompt_tokens: u64, cache_creation: u64, cache_read: u64) -> u64 {
    let cache_total = cache_creation.saturating_add(cache_read);
    if prompt_tokens < cache_total {
        // Bare delta (Anthropic-native, or an upstream that did not normalise).
        prompt_tokens.saturating_add(cache_total)
    } else {
        // Already includes cache (OpenAI-compatible, or a normalising upstream).
        prompt_tokens
    }
}

/// Cache hit rate as a percentage (0..=100), 2 decimal places.
///
/// The denominator must be the **normalised** input: with a bare Anthropic delta
/// the rate would be overestimated, up to a constant 100%.
pub fn cache_hit_rate(normalized_input: u64, cache_read: u64) -> f64 {
    if normalized_input == 0 || cache_read == 0 {
        return 0.0;
    }
    let rate = (cache_read as f64) * 100.0 / (normalized_input as f64);
    (rate.min(100.0) * 100.0).round() / 100.0
}

/// Events emitted during streaming.
#[derive(Debug, Clone)]
pub enum StreamEvent {
    /// Text content delta.
    ContentDelta(String),
    /// Reasoning/thinking content delta (reasoning_content field, e.g. DeepSeek/Claude thinking).
    ///
    /// `replayable` says whether this text arrived on a wire key that DeepSeek's
    /// own **request** schema accepts back (`reasoning_content`). Only those
    /// texts may be attached to an assistant message for replay; text read off
    /// a provider-specific key (`reasoning` on some OpenAI-compatible gateways,
    /// Anthropic `thinking`, Gemini `thought`, Responses reasoning summaries) is
    /// display-only and must never be echoed back, or the next request carries a
    /// field that provider does not define — a 400 on the very models that were
    /// working before.
    ReasoningDelta { text: String, replayable: bool },
    /// Tool call started (id + function name).
    ToolCallStart {
        index: u32,
        id: String,
        name: String,
        /// Gemini `thoughtSignature` that arrived **on this call's own part**.
        ///
        /// 【Gemini 3+ 协议要求】签名是 part 级状态，Gemini 3 起要求下一个请求
        /// 把它连同原 `functionCall` part 原样带回，缺失即 400
        /// `Function call is missing a thought_signature in functionCall parts`。
        /// 它必须跟着**这条调用**走（落到 `ToolCall::thought_signature`），所以
        /// 只能在宣告这个 slot 的同一帧上带过来——放任何按轮聚合的缓冲区都会丢。
        ///
        /// 其它方言恒为 `None`；Gemini 并行调用时上游只给**第一个** part 签名，
        /// 其余 part 天然是 `None`，这与官方约定一致，不是丢数据。
        thought_signature: Option<String>,
    },
    /// Tool call arguments delta.
    ToolCallArgsDelta { index: u32, args: String },
    /// **Authoritative** replacement of a call's whole argument string.
    ///
    /// Append-only deltas cannot express a correction: once a truncated or
    /// mis-framed delta has been appended downstream, the only lossless repair
    /// is to say "the arguments are exactly this". Emitted by dialects that
    /// receive a final, complete `arguments` payload after the deltas
    /// (OpenAI Responses `response.function_call_arguments.done` /
    /// `response.output_item.done`) when what was streamed does **not** match
    /// it — either a strict prefix (truncated delta) or a divergence.
    ///
    /// Consumers must **assign**, never append. Appending here would restore
    /// the very corruption this event exists to repair.
    ToolCallArgsReplace { index: u32, args: String },
    /// Stream finished.
    Done {
        finish_reason: String,
        usage: Option<UsageInfo>,
    },
    /// The transport is re-issuing this request after a failed attempt that had
    /// *already delivered* events downstream.
    ///
    /// Why this exists: the retry loop lives in [`super::client`], one layer
    /// below the accumulators in `react/mod.rs` (`content_buf`, `tool_calls`,
    /// `args_progress`). A disconnect *mid-stream* therefore retried a request
    /// whose deltas the react loop had already appended, and the second attempt
    /// appended its own on top — `{"file_path":"a.rs""file_path":"a.rs"` — which
    /// is not JSON. The turn then died with "Model output was truncated mid
    /// tool-call arguments", blaming the model for the client's own replay.
    ///
    /// Java never showed this because its accumulators are locals *inside* the
    /// `callWithRetry` lambda (`ReasonTask.java`: `streamedReasoningBuf`,
    /// `argsProgresses`), so every physical attempt starts from empty. Rust has
    /// no such scope boundary — the loop is inside the stream receiver — so the
    /// reset must be signalled explicitly.
    ///
    /// 【2026-11 用户决策】每次物理重试都发（含首字节前的失败）：旧实现只在
    /// 已产出 delta 时发，首字节前静默重试，用户观感是「报错了但没重试」。
    /// `delivered` 区分两种形态：true = 失败前已下发过 delta，消费端必须丢弃
    /// 半成品再重放（discardPartial）；false = 什么都没渲染过，只需展示
    /// 「正在重试 attempt/max」提示，不得触发 DOM 回滚。
    Retry {
        attempt: u32,
        max: u32,
        reason: String,
        delivered: bool,
    },
    /// Error during streaming.
    Error(String),
}
