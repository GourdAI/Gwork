//! LLM client — streaming completions over HTTP, across several wire protocols.
//!
//! Protocol differences are confined to [`super::dialect`]: this file owns the
//! transport (POST, SSE/NDJSON line splitting, retries, the event channel) and
//! never inspects a provider-specific field. That is what keeps `react/mod.rs`
//! provider-agnostic.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use futures_util::StreamExt;
use tokio::sync::mpsc;
use tracing::{debug, warn};

use super::dialect::{effective_dialect, Dialect, DialectRequest, StreamParser};
use super::types::*;
use crate::config::ModelConfig;
use crate::textcodec::StreamDecoder;

/// 一次 `stream_chat` 里最多允许的「档位被拒 → 降一档」重试次数。
///
/// 阶梯本身只有两级（`max` → `xhigh` → `high`，见
/// [`crate::reasoning::effort_fallback`]），所以 2 就已经能走到底。这个上限是
/// **第二道**保险：它保证「降档」这条新路径无论判定函数将来怎么变，都不可能变成
/// 无界重试，也不可能让一次 run 绕过 `modelRetries` 的预算约束。
pub const MAX_EFFORT_DOWNGRADES: u32 = 2;

/// 进程内「已学到的思考档位上限」：`(协议, apiUrl, 模型 id)` → 上游实际认过的最高档位。
///
/// 【为什么需要】[`crate::reasoning::effort_fallback`] 的降档只在**单次**
/// `stream_chat` 内生效：它把这一条连接救活了，但 `react` 传进来的
/// `config.thinking` 是一个 run 内不变的常量——**下一个 turn 会原样再发一次
/// `max`**、再吃一个 400、再降一档。认不出厂商的模型现在默认落在最高档 `max`
/// （见 `reasoning::selectable_codes`），于是「上游只认到 high」的模型变成**每一轮**
/// 都白发一个必然被拒的请求，并且每一轮都弹一条「正在重试」横幅。
///
/// 400 已经明确告诉过我们「这个 (端点, 模型) 不认这一档」。那是确定性的能力事实，
/// 不是瞬时故障，没有理由每个 turn 重新问一遍。学到之后把请求夹到上限，400 与
/// 横幅在进程生命周期内只出现一次。
///
/// 键里带 apiUrl 与协议：同一个模型名挂在两个不同代理上，能力可以完全不同。
static LEARNED_EFFORT_CEILINGS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn effort_ceiling_map() -> &'static Mutex<HashMap<String, String>> {
    LEARNED_EFFORT_CEILINGS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn effort_ceiling_key(model: &ModelConfig, dialect: Dialect) -> String {
    format!("{:?}|{}|{}", dialect, model.api_url, model.model)
}

/// 档位的强弱序（数值越大越强）。认不出的字面量返回 `None`，不参与夹紧。
fn effort_rank(level: &str) -> Option<u8> {
    match level.trim().to_ascii_lowercase().as_str() {
        "none" => Some(0),
        "minimal" => Some(1),
        "low" => Some(2),
        "medium" => Some(3),
        "high" => Some(4),
        "xhigh" => Some(5),
        "max" | "ultra" => Some(6),
        _ => None,
    }
}

/// 用户选的档位 vs 已学到的上限：只降不升，认不出的字面量原样放行。
fn clamp_effort_to_ceiling(requested: Option<String>, ceiling: Option<&str>) -> Option<String> {
    let (Some(req), Some(c)) = (requested.as_deref(), ceiling) else {
        return requested;
    };
    match (effort_rank(req), effort_rank(c)) {
        (Some(r), Some(cc)) if r > cc => Some(c.to_string()),
        _ => requested,
    }
}

fn learned_effort_ceiling(key: &str) -> Option<String> {
    effort_ceiling_map().lock().ok()?.get(key).cloned()
}

fn remember_effort_ceiling(key: &str, level: &str) {
    if let Ok(mut g) = effort_ceiling_map().lock() {
        g.insert(key.to_string(), level.to_string());
    }
}

/// Streaming LLM client bound to a single model configuration.
pub struct LlmClient {
    model: ModelConfig,
    http: reqwest::Client,
    /// Max retry attempts for failed model calls (from settings.general.model_retries).
    api_retries: u32,
    /// Wire protocol this model speaks, resolved once at construction.
    dialect: Dialect,
}

/// A live model stream together with ownership of the request history.
///
/// The transport task needs the original typed request when an effort downgrade
/// rebuilds the JSON body. It therefore returns the exact `Vec`s it received when
/// the task ends; no message or tool-schema clone is needed at the call boundary.
pub struct ChatStream {
    events: mpsc::Receiver<StreamEvent>,
    completion: tokio::task::JoinHandle<(Vec<ChatMessage>, Option<Vec<ToolDefinition>>)>,
}

impl ChatStream {
    /// Receive the next transport event.
    pub async fn recv(&mut self) -> Option<StreamEvent> {
        self.events.recv().await
    }

    /// Close the event receiver and recover the original request allocations.
    ///
    /// Dropping the receiver also stops transport retries and an in-flight HTTP
    /// request. ReAct must call this on both normal and early stream exits before
    /// it accesses or returns its conversation history again.
    pub async fn finish(self) -> (Vec<ChatMessage>, Option<Vec<ToolDefinition>>) {
        drop(self.events);
        self.completion
            .await
            .expect("LLM transport task must return ownership of its request")
    }
}

impl LlmClient {
    pub fn new(model: ModelConfig) -> anyhow::Result<Self> {
        Self::with_retries(model, 3)
    }

    /// 构造绑定到单个模型配置的客户端。
    ///
    /// `model.official == true` 时（契约 D 节）：clone 配置并把 `api_key`
    /// 替换为进程内存里缓存的用户普通模型 key；未登录则直接返回明确错误，
    /// 绝不把配置文件里可能残留的旧 key 发到官方 relay。`api_url` 为空时
    /// 固定填官方地址。注入后的 key 只进入 `reqwest` 请求头，不写日志、
    /// 不落盘、不进 HTTP 响应体。
    pub fn with_retries(model: ModelConfig, api_retries: u32) -> anyhow::Result<Self> {
        let mut model = model;
        if model.official {
            // 统一用 sk-<key> 形态：与 relay、/v1/models 探测和后台令牌列表
            // 一致，脱敏/审计才有单一基准。（内存里存的是裸 key，admin 的
            // GetFullKey() 也只是 `return token.Key`，前缀在这里补。）
            let key =
                crate::official::bearer_key().ok_or_else(|| anyhow::anyhow!("请先登录官方账号"))?;
            model.api_key = key;
            // 无条件固定官方 relay 到编译期唯一的官方站点：settings.json
            // 里若残留/被写入了别的 apiUrl，绝不能让进程内存里的用户 key 被
            // 发到第三方 host。官方源不是可配置自定义地址（契约 C/D 节）。
            // base 自带 /v1，Dialect::OpenAiChat 据此拼 /v1/chat/completions。
            model.api_url = crate::official::base_url();
            // 【2026-11 用户决策】官方 relay（new-api）支持多协议端点，官方
            // 模型协议可由用户切换（openai / openai-responses / anthropic /
            // gemini）。只认这四个显式白名单值：settings.json 里被塞进别的
            // 字符串时回落 openai，绝不让 Dialect::resolve 的模型名启发式
            // （含 claude/gemini 就换协议）替用户做决定。
            // key 安全不靠钉死协议，而靠三件事：鉴权恒走 Authorization
            // Bearer（new-api 各协议端点统一认它，见 build_headers_for）、
            // HTTP 客户端 redirect none、apiUrl 无条件钉死官方 host。
            let std = model.standard.trim().to_ascii_lowercase();
            model.standard = match std.as_str() {
                "openai-responses" | "anthropic" | "gemini" => std,
                _ => "openai".to_string(),
            };
            // 用户自定义头在 build_headers 里是「最后写入、可覆盖」的，
            // 官方源一律清空，防止在 settings.json 里塞 Authorization /
            // x-api-key 与官方 key 一起外发或覆盖之。
            model.headers.clear();
        }
        // A panic here means the process cannot make model calls at all, so
        // failing loudly at construction is correct.
        //
        // DELIBERATELY no `.timeout()` on this client. reqwest's `.timeout()`
        // is a *whole-request* cap measured from send until the response body
        // is fully consumed — for a streaming completion that includes the
        // entire SSE/NDJSON body. Leaving it on the shared client treats every
        // stream as if it were a non-streaming call and kills a healthy,
        // chunk-by-chunk answer at `model.timeout_secs()` (default 120s),
        // regardless of how recently a frame arrived. Reasoning models think
        // for minutes, so this alone produced "stream timed out" on active
        // streams. `connect_timeout` still bounds the TCP/TLS handshake.
        //
        // Streaming liveness is enforced in the react receive loop as a
        // chunk-to-chunk idle cap plus a per-stream total cap (see
        // `react/mod.rs`), which is what an idle timeout must mean for a
        // stream. Non-streaming `complete()` opts back into a total cap
        // per-request below. This mirrors `mcp::http_client_no_total_timeout`.
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(30))
            // 【安全】模型请求头里带着凭据（官方源是进程内存里的用户 key，
            // 自定义源是配置里的 apiKey），绝不跟随 3xx。reqwest 0.12 默认
            // 会跟 10 跳：跨 host 才剥内置 Authorization（自定义 x-api-key
            // 等头根本不在剥离名单里），且 0.12.28 的 https→http 同端口
            // 降级重定向不剥 Authorization。固定端点不需要重定向，3xx 一律
            // 当失败处理，彻底断掉「开放重定向把 key 重放出去」这条链。
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build http client");
        // Resolved once: the model config cannot change for the lifetime of a run,
        // and resolving per request would repeat the same string matching.
        // Shared with the sub-agent effort resolver, which must reason about the
        // protocol the request is actually built for.
        let dialect = effective_dialect(&model);
        debug!(model = %model.name_or_model(), ?dialect, "LLM client protocol");
        // Bound the retry budget at the ONE place every caller funnels through.
        //
        // The settings save handler clamps `modelRetries` too, but that is only
        // the wire path: a hand-edited (or Java-written) settings.json is loaded
        // straight into `GeneralSettings` and reaches here unclamped. Without a
        // ceiling at the consumption point a typo like `4000000000` turns one
        // flaky provider into an effectively unbounded retry storm.
        //
        // This also removes a latent panic: the backoff below computes
        // `500 * 2u64.pow(attempt)`, which overflows in debug builds once
        // `attempt` reaches 64.
        //
        // Same ceiling as the web tools, deliberately sourced from the same
        // constant so the two knobs cannot drift apart.
        let api_retries = api_retries.clamp(1, crate::tools::web_retry::MAX_ATTEMPTS_CEILING);
        Ok(Self {
            model,
            http,
            api_retries,
            dialect,
        })
    }

    pub fn model_name(&self) -> &str {
        &self.model.name
    }

    /// The wire protocol in use. Exposed so the retry/error path can name it — a
    /// 404 from an Anthropic endpoint and a 404 from an OpenAI one have different
    /// causes, and the user needs to know which protocol was attempted.
    pub fn dialect(&self) -> Dialect {
        self.dialect
    }

    /// Build the request headers: protocol auth + any user-configured headers.
    ///
    /// User headers are applied **last** so an explicit `Authorization` in the
    /// model config still wins — some proxies need a custom scheme and the user
    /// who configured it knows better than the dialect default.
    fn build_headers(&self) -> reqwest::header::HeaderMap {
        build_headers_for(&self.model, self.dialect)
    }

    /// Send a streaming completion request.
    ///
    /// The request is dispatched on a background task; the caller reads events
    /// through [`ChatStream::recv`] until it closes (Done/Error emitted last), then
    /// calls [`ChatStream::finish`] to recover the original history and tool lists.
    /// Ownership is moved rather than deep-cloned: the transport needs the typed
    /// messages only if an effort downgrade requires rebuilding the request body.
    ///
    /// `thinking` is the user-selected reasoning level (see
    /// [`crate::reasoning::selectable_codes`]). It is threaded all the way to the
    /// wire here: `/web/chat/thinking/select` persisted a value that nothing ever
    /// read, so picking "high" changed only the UI.
    ///
    /// A 400 that names the reasoning level as the thing the upstream refuses is
    /// answered by **downgrading one step** (see
    /// [`crate::reasoning::effort_fallback`]) instead of resending a body that is
    /// already known to be rejected. Those extra attempts are bounded by
    /// [`MAX_EFFORT_DOWNGRADES`] and do not consume the `modelRetries` budget.
    ///
    /// The ceiling such a 400 reveals is then remembered for the process lifetime
    /// per `(dialect, apiUrl, model)` ([`LEARNED_EFFORT_CEILINGS`]): `thinking` is
    /// a per-run constant, so without it every later turn would re-send the
    /// rejected level and eat the same 400 (plus a retry banner) all over again.
    pub async fn stream_chat(
        &self,
        messages: Vec<ChatMessage>,
        tools: Option<Vec<ToolDefinition>>,
        thinking: Option<&str>,
    ) -> ChatStream {
        let (tx, rx) = mpsc::channel(256);

        // 已学到的上限（见 [`LEARNED_EFFORT_CEILINGS`]）：上一次在这条 (端点, 模型) 上
        // 吃过「档位不认」的 400 之后，这里直接把请求夹到那一档，不再每轮重问一遍。
        let effort_key = effort_ceiling_key(&self.model, self.dialect);
        let requested_thinking = normalise_thinking(thinking);
        let ceiling = learned_effort_ceiling(&effort_key);
        let thinking = clamp_effort_to_ceiling(requested_thinking.clone(), ceiling.as_deref());
        if thinking != requested_thinking {
            debug!(
                requested = requested_thinking.as_deref().unwrap_or("auto"),
                actual = thinking.as_deref().unwrap_or("auto"),
                "reasoning level clamped to the ceiling learned from an earlier upstream rejection"
            );
        }

        let mut request = DialectRequest {
            model: self.model.model.clone(),
            messages,
            tools: tools.unwrap_or_default(),
            stream: true,
            temperature: None,
            max_tokens: None,
            thinking,
        };
        let mut body = self.dialect.request_body(&request);

        let url = self.dialect.endpoint(&self.model, true);
        let model_cfg = self.model.clone();
        let http = self.http.clone();
        let api_retries = self.api_retries;
        let dialect = self.dialect;
        let is_official = self.model.official;

        let completion = tokio::spawn(async move {
            let mut attempt = 0u32;
            let mut downgrades = 0u32;
            loop {
                // Nobody is listening any more: the react loop drops `rx` the
                // moment a run is cancelled (Stop / per-task kill) or superseded
                // by a react-level retry. Every further attempt here would be a
                // **new billed request** whose response can never be read — a
                // cancelled background sub-agent kept retrying up to
                // `modelRetries` times per turn with exponential backoff, which
                // is how "I stopped it but my quota kept draining" happened.
                // The channel is closed exactly when the receiver is gone, so
                // this is the authoritative signal, not a heuristic.
                if tx.is_closed() {
                    debug!(
                        attempt,
                        "LLM stream consumer is gone; not starting another attempt"
                    );
                    break;
                }
                attempt += 1;
                // 官方模型每次物理尝试都重读进程内存里的 key：401 触发重取后
                // 下一次 attempt 就用上新 key；登出清空内存后不再带 Authorization。
                let headers = build_headers_for(&model_cfg, dialect);
                match do_stream(&http, &url, &headers, &body, dialect, &tx).await {
                    Ok(_) => break,
                    Err(e) => {
                        let msg = e.to_string();
                        let failure = e.downcast_ref::<StreamFailure>();
                        let delivered = failure.map(|f| f.delivered).unwrap_or(false);
                        // 归类读的是**未截断**的原始错误体：`msg` 为了日志/UI 已经过
                        // `snippet()` 截到 500 字符，长错误体里「reasoning_effort …
                        // invalid」的证据可能落在截断点之后——只看 `msg` 会漏判，
                        // 又回到把同一个必然失败的 body 重发 `modelRetries` 次。
                        let detail = failure.and_then(|f| f.body.as_deref()).unwrap_or(&msg);
                        warn!(attempt, delivered, error = %msg, ?dialect, "LLM stream attempt failed");
                        // 官方 key 失效闭环：401/403 上报 → 壳异步强制重取 → 下一次
                        // attempt 重建 headers 时自动拿到新 key（当前 run 内自愈）。
                        if is_official && is_official_auth_error(&msg) {
                            crate::official::report_auth_failure();
                        }
                        // 【档位被拒自愈】认不出厂商的模型现在给全 ladder（见
                        // `reasoning::selectable_codes`），`xhigh`/`max` 会被原样发给
                        // 一个内核并不了解的模型，而 relay 的 OpenAI 路径没有按模型
                        // 夹紧 effort 的逻辑——上游只收 low/medium/high 时就是真 400。
                        // 非 200 一律重试的策略会把同一个必然失败的 body 原样重发
                        // `modelRetries` 次，纯浪费额度与等待。
                        //
                        // 因此：确认是「思考档位字面量不被接受」的 400 时，下一次
                        // attempt **降一档并重建报文**，而不是重发同一份 body。
                        // `medium` 及以下不降（见 `effort_fallback`）：那些档位各家
                        // 都认，被 400 基本是别的原因，降档只会掩盖真实错误。
                        //
                        // 阶梯最多两级（max → xhigh → high），因此降档次数封顶
                        // [`MAX_EFFORT_DOWNGRADES`]，且**不消耗** `modelRetries`
                        // 预算：那两次是同一个错误的不同解法，不是同一个错误的重复
                        // 尝试，把它们算进重试预算会让真正的瞬时故障少试两次。
                        let mut downgraded: Option<&'static str> = None;
                        if !delivered && downgrades < MAX_EFFORT_DOWNGRADES {
                            if let (Some(status), Some(level)) =
                                (status_code_of(&msg), request.thinking.as_deref())
                            {
                                if crate::reasoning::is_effort_rejected(status, detail, level) {
                                    if let Some(next) = crate::reasoning::effort_fallback(level) {
                                        warn!(
                                            attempt,
                                            from = level,
                                            to = next,
                                            "reasoning level rejected by upstream; downgrading one step"
                                        );
                                        request.thinking = Some(next.to_string());
                                        body = dialect.request_body(&request);
                                        // 记下「这个 (端点, 模型) 只认到 next」：下一次
                                        // stream_chat（下一个 turn、下一次 run）直接从
                                        // 这一档起发，不再重复 400 + 重试横幅。
                                        remember_effort_ceiling(&effort_key, next);
                                        downgraded = Some(next);
                                        downgrades += 1;
                                    }
                                }
                            }
                        }
                        // 【2026-11 用户决策】非 200 一律重试：确定性错误
                        // （401 坏 key、404 模型下架、403 排队 RESOURCE_LIMIT…）
                        // 也按用户设置的 modelRetries 次数退避重试，不再快速失败。
                        // 旧 `is_non_retryable` 门控把网关 403 排队判成致命，
                        // 第 1 次失败就放弃，设置的 10 次完全没用上。
                        // 预算与退避仍在：次数 = settings.general.modelRetries
                        // （with_retries 处 clamp 1..=10），不会无限重试。
                        //
                        // 这道闸门必须是**唯一**的重试门控（见
                        // `stream_retry_gate_is_budget_only` 源钉）：任何按错误类别
                        // 提前放弃的判定都会让 modelRetries 形同虚设。降档自愈因此
                        // **不新增闸门**，而是在下方发完 Retry 帧后回退 `attempt`，
                        // 让那两次有界尝试不占预算。
                        if attempt > api_retries {
                            let _ = tx.send(StreamEvent::Error(msg)).await;
                            break;
                        }
                        // The failed attempt already pushed deltas downstream.
                        // The react loop has appended them into its
                        // accumulators, and re-issuing the same request would
                        // append the *whole* answer a second time — visibly
                        // duplicated text, and for tool calls a concatenation
                        // of two argument streams, i.e. invalid JSON reported
                        // as "the model truncated its arguments".
                        //
                        // Signal the retry so the consumer discards the partial
                        // turn first. Java gets this for free: its accumulators
                        // are locals inside the `callWithRetry` lambda, so each
                        // physical attempt rebuilds them (`ReasonTask.java`:
                        // `streamedReasoningBuf` / `argsProgresses`). Here the
                        // retry loop sits *below* the accumulators, so the
                        // reset has to be an explicit event.
                        //
                        // 【2026-11 用户决策】首字节前的失败也发 Retry 事件
                        // （delivered=false）：旧实现静默重试，用户看到的就是
                        // 「报错了但根本没重试」。现在每次重试前台都可见
                        // （正在重试 n/modelRetries）；delivered 位告诉消费端
                        // 是否需要丢弃已渲染的半成品。
                        //
                        // A failed send means the consumer is already gone: fall
                        // through to the backoff and this would only discover it
                        // after another wait, so stop here instead.
                        //
                        // 降档重试不套指数退避：那不是瞬时故障（上游已经明确表态
                        // 不认这个字面量），等 1s/2s/4s 不会让它变成认。直接重发
                        // 才是对的——用户等的是一次立刻可用的回答。
                        let reason = match downgraded {
                            Some(next) => {
                                format!("{}（思考档位不被该模型接受，本次改用 {} 重试）", msg, next)
                            }
                            None => msg.clone(),
                        };
                        if tx
                            .send(StreamEvent::Retry {
                                attempt,
                                max: api_retries,
                                reason,
                                delivered,
                            })
                            .await
                            .is_err()
                        {
                            debug!(attempt, "LLM stream consumer is gone; abandoning retries");
                            break;
                        }
                        if downgraded.is_some() {
                            // 回退这一次 `attempt`：降档是「换一个报文再发」，不是
                            // 「同一个请求再试一次」，不该吃掉用户的 modelRetries
                            // 预算（否则真正的瞬时故障会少试两次）。有界性由
                            // `downgrades < MAX_EFFORT_DOWNGRADES` 保证，不会因此
                            // 变成无界重试。
                            attempt -= 1;
                            continue;
                        }
                        // Exponential backoff: 1s, 2s, 4s
                        let delay = Duration::from_millis(500 * 2u64.pow(attempt));
                        // The backoff is the longest window in which a cancelled
                        // consumer would otherwise be invisible: sleeping it out
                        // and only then re-checking would still fire one more
                        // billed request after Stop. Waking on `closed()` ends
                        // the wait the instant the receiver disappears.
                        tokio::select! {
                            _ = tokio::time::sleep(delay) => {}
                            _ = tx.closed() => {
                                debug!(attempt, "LLM stream consumer is gone during backoff; abandoning retries");
                                break;
                            }
                        }
                    }
                }
            }
            // Return the very same allocations. Ordinary transport retries keep
            // borrowing `body`; effort downgrades rebuild it from this typed data.
            (request.messages, Some(request.tools))
        });

        ChatStream {
            events: rx,
            completion,
        }
    }

    /// Non-streaming completion (used for simple one-shot calls like drafting a
    /// commit message).
    pub async fn complete(&self, messages: Vec<ChatMessage>) -> anyhow::Result<String> {
        let request = DialectRequest {
            model: self.model.model.clone(),
            messages,
            tools: Vec::new(),
            stream: false,
            temperature: Some(0.3),
            max_tokens: None,
            thinking: None,
        };
        let body = self.dialect.request_body(&request);
        let url = self.dialect.endpoint(&self.model, false);
        let headers = self.build_headers();
        // Non-streaming: the whole body arrives at once, so a total wall-clock
        // cap is the correct semantics here (unlike the streaming path, where
        // the same cap silently truncates a long live answer). The client no
        // longer carries a `.timeout()`, so opt back in **per request** with
        // exactly the configured value — preserving the original non-streaming
        // behaviour byte-for-byte while leaving streams unbounded at this layer.
        let resp = self
            .http
            .post(&url)
            .headers(headers)
            .json(&body)
            .timeout(Duration::from_secs(self.model.timeout_secs()))
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            // Same "HTTP <code> <reason>: <body>" shape the streaming path uses,
            // so `is_timeout_class` (and any future classifier) reads both alike.
            let msg = format!("HTTP {}: {}", status, snippet(&text));
            if self.model.official && is_official_auth_error(&msg) {
                crate::official::report_auth_failure();
            }
            anyhow::bail!("{}", msg);
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
            anyhow::bail!("provider returned non-JSON body: {}", snippet(&text));
        };
        Ok(extract_completion_text(&v, self.dialect))
    }
}

/// Construct headers for a single physical attempt.
///
/// 官方模型（`official == true`）**每次尝试都实时读进程内存里的 key**，而不是
/// 复用 `with_retries` 构造时注入的快照。这带来两个闭环效果：
/// - 401 触发 [`crate::official::report_auth_failure`] → 壳异步重取 → 下一次
///   attempt 自动用上新 key，当前 run 内即可自愈，无需重建 `LlmClient`；
/// - 登出/会话撤销清空内存后，`crate::official::key()` 返回 `None` → 不带
///   Authorization，绝不会把构造时的旧 key 继续发到 relay。
///
/// 普通模型完全不受影响：直接用配置里的 `api_key`。
fn build_headers_for(model: &ModelConfig, dialect: Dialect) -> reqwest::header::HeaderMap {
    let mut effective = model.clone();
    if model.official {
        effective.api_key = crate::official::bearer_key().unwrap_or_default();
    }
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::CONTENT_TYPE,
        "application/json".parse().unwrap(),
    );
    if model.official {
        // 【安全】官方 relay（new-api）的 anthropic/gemini 端点同样认
        // Authorization: Bearer。官方模型无论选什么协议都只发 Bearer，
        // 绝不走 dialect 的 x-api-key / x-goog-api-key 自定义凭据头——
        // 那类头不在 reqwest 重定向剥离名单里（虽然本客户端 redirect none，
        // 仍按纵深防御保持单一凭据形态，脱敏/审计也只有一个基准）。
        let key = effective.api_key.trim();
        if !key.is_empty() {
            if let Ok(val) = format!("Bearer {}", key).parse() {
                headers.insert(reqwest::header::AUTHORIZATION, val);
            }
        }
        if matches!(dialect, Dialect::AnthropicMessages) {
            // Anthropic 协议端点要求的版本头（非凭据，可安全外发）。
            headers.insert(
                reqwest::header::HeaderName::from_static("anthropic-version"),
                "2023-06-01".parse().unwrap(),
            );
        }
    } else {
        for (k, v) in dialect.auth_headers(&effective) {
            if let (Ok(name), Ok(val)) = (
                reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                v.parse(),
            ) {
                headers.insert(name, val);
            }
        }
    }
    for (k, v) in &effective.headers {
        if let (Ok(name), Ok(val)) = (
            reqwest::header::HeaderName::from_bytes(k.as_bytes()),
            v.parse(),
        ) {
            headers.insert(name, val);
        }
    }
    headers
}

/// 是否是「官方 key 可能已失效」的响应。命中后触发失效上报。
///
/// 只认 relay 明确返回的 401/403 与常见的 token 失效文案；网关 5xx、
/// 超时、429 限流都不算（那些不是 key 失效，重取也解决不了）。
fn is_official_auth_error(msg: &str) -> bool {
    let m = msg.trim_start();
    let lower = m.to_ascii_lowercase();
    // 401 一律视为凭据问题；403 在官方 relay 上更常见于「排队 / 资源限制」
    // （用户决策：这类确定性错误也按 modelRetries 重试，不该触发重取），
    // 因此只有响应体里带明确 token 失效文案时才判定为 key 失效。
    if m.starts_with("HTTP 401") {
        return true;
    }
    let token_revoked = lower.contains("invalid_api_key")
        || lower.contains("invalid token")
        || lower.contains("token is disabled")
        || lower.contains("token_not_found")
        || lower.contains("token_not_exists")
        || lower.contains("该令牌")
        || lower.contains("令牌已")
        || lower.contains("key is disabled");
    token_revoked && (m.starts_with("HTTP 403") || !m.starts_with("HTTP "))
}

/// First N characters of a body, for error messages.
///
/// 【安全】relay/网关在 4xx/5xx 里回显请求头片段或 token 前缀是常见行为。
/// `snippet()` 的结果会同时进 `warn!` 日志和 `StreamEvent::Retry/Error`
/// （进而推到 WebView），所以必须先把当前所有已知凭据形态替换掉：进程内存
/// 里的官方裸 key、`sk-<key>`、`Bearer <key>`，以及通用 `Bearer xxx` 形态。
/// 不知道 key 时（未登录）仍抹掉 Bearer 值，避免自定义源的 key 被回显带出。
fn snippet(s: &str) -> String {
    let mut out: String = s.chars().take(500).collect();
    if let Some(key) = crate::official::key() {
        for secret in [
            format!("sk-{}", key),
            key.clone(),
            format!("Bearer sk-{}", key),
            format!("Bearer {}", key),
        ] {
            if !secret.is_empty() {
                out = out.replace(&secret, "[REDACTED]");
            }
        }
    }
    // 兜底：任意 `Bearer <非空白>`（含自定义源回显、被截断的 sk- 前缀）。
    // 手写一个小型状态机，避免引入新依赖。
    let lower = out.to_ascii_lowercase();
    let mut pieces: Vec<String> = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("bearer ") {
        let start = cursor + rel;
        let value_start = start + "bearer ".len();
        let rest = &out[value_start..];
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '"' || c == ',' || c == '}' || c == '<')
            .unwrap_or(rest.len());
        if end > 0 {
            pieces.push(out[cursor..value_start].to_string());
            pieces.push("[REDACTED]".to_string());
            cursor = value_start + end;
        } else {
            pieces.push(out[cursor..value_start].to_string());
            cursor = value_start;
            break;
        }
    }
    pieces.push(out[cursor..].to_string());
    pieces.concat()
}

/// Extract the assistant's text from a non-streaming response.
///
/// Each protocol puts it somewhere different, and reading the wrong path yields an
/// empty string — which for a commit-message draft silently produces a blank
/// subject line rather than an error.
fn extract_completion_text(v: &serde_json::Value, dialect: Dialect) -> String {
    match dialect {
        Dialect::OpenAiChat => v["choices"][0]["message"]["content"]
            .as_str()
            .or_else(|| v["message"]["content"].as_str())
            .unwrap_or_default()
            .to_string(),
        Dialect::OpenAiResponses => {
            // `output` is an array of items; concatenate the text parts.
            let mut out = String::new();
            if let Some(items) = v["output"].as_array() {
                for item in items {
                    if let Some(parts) = item["content"].as_array() {
                        for p in parts {
                            if let Some(t) = p["text"].as_str() {
                                out.push_str(t);
                            }
                        }
                    }
                }
            }
            if out.is_empty() {
                if let Some(t) = v["output_text"].as_str() {
                    out.push_str(t);
                }
            }
            out
        }
        Dialect::AnthropicMessages => {
            // `content` is an array of blocks; only `text` blocks are the answer
            // (`thinking` blocks must not be returned as the draft).
            let mut out = String::new();
            if let Some(blocks) = v["content"].as_array() {
                for b in blocks {
                    if b["type"].as_str() == Some("text") {
                        if let Some(t) = b["text"].as_str() {
                            out.push_str(t);
                        }
                    }
                }
            }
            out
        }
        Dialect::GeminiGenerate => {
            let mut out = String::new();
            if let Some(parts) = v["candidates"][0]["content"]["parts"].as_array() {
                for p in parts {
                    // Skip reasoning parts, same rule as the streaming parser.
                    let thought = p["thought"].as_bool().unwrap_or(false);
                    if !thought {
                        if let Some(t) = p["text"].as_str() {
                            out.push_str(t);
                        }
                    }
                }
            }
            out
        }
    }
}

/// Normalise the user-selected thinking level.
///
/// "auto" and blank both mean "let the provider decide", which each dialect
/// expresses by *omitting* its field — so they collapse to `None` here rather than
/// being forwarded as a literal the provider would reject.
fn normalise_thinking(level: Option<&str>) -> Option<String> {
    let l = level?.trim();
    if l.is_empty() || l.eq_ignore_ascii_case("auto") {
        return None;
    }
    Some(l.to_string())
}

/// Perform a single streaming request, pushing events into `tx`.
///
/// Line splitting is shared across dialects; only the *interpretation* of a line
/// differs, which is what [`StreamParser`] abstracts. Lines are passed to the
/// parser unstripped so each dialect can tolerate framing quirks (some proxies
/// drop the `data:` prefix) without the transport guessing.
///
/// The returned error carries [`StreamFailure::delivered`], which tells the
/// caller whether anything had already been pushed downstream. That bit is the
/// difference between an invisible retry and a duplicated answer: see
/// [`StreamEvent::Retry`].
async fn do_stream(
    http: &reqwest::Client,
    url: &str,
    headers: &reqwest::header::HeaderMap,
    body: &serde_json::Value,
    dialect: Dialect,
    tx: &mpsc::Sender<StreamEvent>,
) -> anyhow::Result<()> {
    // Every wait below races the consumer's disappearance. Checking
    // `tx.is_closed()` *after* an await is not enough: a stopped run drops `rx`
    // while the transport is parked on a socket read, and a provider that keeps
    // the connection open without sending anything would hold this task (and the
    // connection, and the upstream generation it is billed for) indefinitely —
    // the client deliberately has no whole-request timeout to fall back on.
    // `Ok(())` here means "nobody is listening"; the caller treats it as done and
    // starts no further attempt.
    let resp = tokio::select! {
        r = http.post(url).headers(headers.clone()).json(body).send() => {
            r.map_err(|e| StreamFailure::new(e.to_string(), false))?
        }
        _ = tx.closed() => {
            debug!("LLM stream consumer is gone before the response headers arrived; aborting the request");
            return Ok(());
        }
    };

    let status = resp.status();
    if !status.is_success() {
        let text = tokio::select! {
            t = resp.text() => t.unwrap_or_default(),
            _ = tx.closed() => {
                debug!("LLM stream consumer is gone while reading the error body; aborting");
                return Ok(());
            }
        };
        // Nothing was delivered: the body was consumed as an error, not as a
        // stream. Retrying this is invisible to the consumer.
        return Err(
            StreamFailure::new(format!("HTTP {}: {}", status, snippet(&text)), false)
                .with_body(&text)
                .into(),
        );
    }

    let mut stream = resp.bytes_stream();
    let mut buffer = String::new();
    // Chunk boundaries cut multi-byte CJK characters apart; decoding each
    // chunk lossily turned the halves into U+FFFD (the intermittent ``
    // garbling in streamed replies). The incremental decoder holds a
    // truncated trailing sequence until the next chunk completes it.
    //
    // STRICT UTF-8 here, never the GBK-fallback decoder. An SSE/JSON body is
    // UTF-8 by contract (RFC 8259 / the SSE spec), so a non-UTF-8 byte means
    // the *upstream* is broken, not that the provider switched encodings. The
    // GBK decoder latches permanently on the first bad byte and then re-reads
    // every following byte pair as one CJK character — UTF-8 CJK is 3 bytes,
    // so it silently eats ~1.5 characters per one. That is the corruption seen
    // on session work-mw8wizyz: `wx-ai`→`w-ai`, `org.dromara`→`org.d/org/grom`,
    // a Chinese clause turned into the Latin word `wants`, and — worst — the
    // garbling reached tool-call *arguments*, which stayed valid JSON and so
    // sailed past `broken_argument_calls` into a real `read` of a nonsense
    // path ("File not found" card, then the model chasing its own garbage).
    //
    // Strict mode emits exactly one U+FFFD per bad sequence and keeps the rest
    // of the stream intact, which (a) stops the text loss and (b) leaves a
    // detectable signature for the react loop to reject and cleanly retry.
    let mut decoder = StreamDecoder::strict_utf8();
    let mut parser: Box<dyn StreamParser> = dialect.parser();
    let mut saw_done = false;
    // Whether any event has crossed the channel. Once true, a retry is
    // observable: the consumer already holds the partial turn.
    let mut delivered = false;

    loop {
        // The consumer went away mid-stream (Stop, per-task kill, or a react-level
        // retry that replaced this `rx`). Reading the rest of the body would keep
        // the upstream generating — and billing — an answer nobody can receive,
        // so drop the connection immediately instead of draining it.
        //
        // Racing the read against `tx.closed()` is what makes that immediate. A
        // provider that has gone quiet (thinking model between tokens, a stalled
        // gateway) parks this task inside `next()` for as long as the socket
        // stays open, and there is no whole-request timeout to rescue it — so an
        // `is_closed()` check placed *after* the await would never run while the
        // stopped sub-agent kept its billed request alive. The `select!` in
        // `stream_chat` already stops *future* attempts; this stops the one in
        // flight, which is the expensive one.
        let next = tokio::select! {
            n = stream.next() => n,
            _ = tx.closed() => {
                debug!("LLM stream consumer is gone; abandoning the in-flight stream");
                return Ok(());
            }
        };
        let Some(chunk) = next else { break };
        let chunk = chunk.map_err(|e| StreamFailure::new(e.to_string(), delivered))?;
        buffer.push_str(&decoder.push(&chunk));

        // Frames are newline-separated in every dialect we speak.
        while let Some(pos) = buffer.find('\n') {
            let line: String = buffer[..pos].trim_end_matches('\r').to_string();
            buffer = buffer[pos + 1..].to_string();

            for event in parser.feed_line(&line) {
                if matches!(event, StreamEvent::Done { .. }) {
                    saw_done = true;
                }
                let is_terminal = matches!(event, StreamEvent::Done { .. } | StreamEvent::Error(_));
                // A bounded channel blocks here when the consumer is slow, which
                // is the second place a gone consumer would otherwise be
                // invisible: `send` only fails once the receiver is dropped *and*
                // the buffer is drained, so it would first wait for capacity.
                if tx.send(event).await.is_err() {
                    debug!("LLM stream consumer is gone while sending an event; abandoning the in-flight stream");
                    return Ok(());
                }
                delivered = true;
                if is_terminal {
                    return Ok(());
                }
            }
        }
    }

    // Flush a trailing line that had no final newline — some gateways send the
    // last JSON object that way, and dropping it loses the usage counters.
    let tail = decoder.finish();
    if !tail.is_empty() {
        buffer.push_str(&tail);
    }
    let remainder = buffer.trim_end_matches(['\r', '\n']).to_string();
    if !remainder.is_empty() {
        for event in parser.feed_line(&remainder) {
            if matches!(event, StreamEvent::Done { .. }) {
                saw_done = true;
            }
            let is_terminal = matches!(event, StreamEvent::Done { .. } | StreamEvent::Error(_));
            // No `delivered` update here: this tail-flush runs after every `?`
            // error path, and the function only returns `Ok` from here on — the
            // flag is consumed solely when a chunk read fails mid-stream
            // (inside the loop above), so setting it here would be dead.
            //
            // A terminal frame in the tail ends the stream exactly like one in
            // the main loop. Returning here is what keeps a trailing `error`
            // frame (a gateway that closes without a final newline) from being
            // followed by the truncation error below: the client would otherwise
            // see the provider's real reason *and* a bogus "connection closed
            // early" on top of it.
            if tx.send(event).await.is_err() {
                debug!("LLM stream consumer is gone while sending the trailing frame; abandoning the in-flight stream");
                return Ok(());
            }
            if is_terminal {
                return Ok(());
            }
        }
    }

    if !saw_done {
        // Stream ended without a terminator (gateway timeout, proxy reset,
        // provider crash mid-answer). Flush whatever non-terminal events the
        // parser still holds, then report the truncation honestly.
        //
        // The old code synthesised a normal `Done(finish_reason="stop")` here
        // so the caller's receive loop would finish instead of hanging. That
        // made a mid-stream disconnect indistinguishable from a completed
        // answer: the react loop then treated whatever had accumulated —
        // possibly nothing at all — as the model's final reply, closed the run
        // with `stop=Completed` and emitted no error frame. On the UI that is
        // exactly "the task ended unfinished and nothing explained why".
        //
        // An `Error` event instead routes through the react loop's existing
        // retry-then-fail path, which is both honest and self-healing for
        // transient disconnects. The receive loop still finishes, because the
        // sender drops when this function returns.
        //
        // Deliberately *terminal* here rather than an `Err` fed to the
        // transport retry loop: the react loop re-creates its accumulators on
        // every `continue`, so its own retry is already clean, and an EOF
        // without a terminator usually means the upstream gave up on this
        // request — re-sending the identical (large) context just repeats it.
        // Read **before** `finish()`: `finish()` marks the parser done, which
        // would make every dialect answer "yes" and turn every severed stream
        // back into a normal completion.
        let protocol_terminated = parser.saw_terminal();
        for event in parser.finish() {
            // A `Done` synthesised by `finish()` is only trustworthy when the
            // dialect already reported its own terminal signal — Gemini's
            // `finishReason` deliberately arrives *without* a terminal event, so
            // that a trailing usage-only frame is not lost.
            if !matches!(event, StreamEvent::Done { .. }) || protocol_terminated {
                let _ = tx.send(event).await;
            }
        }
        if !protocol_terminated {
            let _ = tx
                .send(StreamEvent::Error(
                    "LLM stream ended without a completion terminator (connection closed early); the response may be truncated".into(),
                ))
                .await;
        }
    }
    Ok(())
}

/// A failed streaming attempt, carrying whether it had already delivered
/// events downstream.
///
/// Kept as a distinct type (rather than a second return value) so `do_stream`
/// stays `anyhow::Result<()>` and every early `?` inside it is accounted for:
/// an untracked error would silently be treated as "nothing delivered" and
/// re-run the request on top of a partial turn.
#[derive(Debug)]
struct StreamFailure {
    msg: String,
    delivered: bool,
    /// 未经 `snippet()` 截断的原始错误体（只由非 2xx 分支填充，上限 8 KiB）。
    ///
    /// `msg` 为了日志 / UI 已经截到 500 字符并做凭据脱敏；档位归类需要看到完整
    /// 错误体，否则长报文里「reasoning_effort … invalid」的证据可能落在截断点
    /// 之后而被漏判。这里只用于归类，**不**进日志、不进事件、不上报。
    body: Option<String>,
}

impl StreamFailure {
    fn new(msg: String, delivered: bool) -> Self {
        Self {
            msg,
            delivered,
            body: None,
        }
    }

    fn with_body(mut self, body: &str) -> Self {
        self.body = Some(body.chars().take(8 * 1024).collect());
        self
    }
}

impl std::fmt::Display for StreamFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.msg)
    }
}

impl std::error::Error for StreamFailure {}

/// Extract an HTTP-ish status code from an error message.
///
/// `do_stream` formats its failures as `"HTTP <code> <reason>: <body>"`, but the
/// streaming error path also surfaces *bare bodies* with no prefix at all —
/// observed in real logs: `{"code":"403","message":"..."}` and
/// `{"code":"504","message":"First Token Timeout..."}`. Classifying only on the
/// `HTTP ` prefix left those permanently retryable, which is how a gateway
/// outage turned into an infinite retry loop: identical payload, identical
/// failure, `turns < max_turns` forever true under AutoRethink.
fn status_code_of(msg: &str) -> Option<u16> {
    if let Some(rest) = msg.strip_prefix("HTTP ") {
        if let Some(code) = rest.split_whitespace().next().and_then(|c| c.parse().ok()) {
            return Some(code);
        }
    }
    // Bare JSON body (with or without a leading prefix that failed to parse as
    // a code): gateways put the status in `code` or `status`, as string or
    // number.
    let body = msg.strip_prefix("HTTP ").unwrap_or(msg);
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(body) {
        let c = v.get("code").or_else(|| v.get("status"))?;
        if let Some(n) = c.as_u64() {
            return u16::try_from(n).ok();
        }
        if let Some(s) = c.as_str() {
            return s.trim().parse().ok();
        }
    }
    None
}

/// Whether an error is a *timeout-class* failure: connection-level timeouts,
/// 408/504, or a message that says so in words. Java buckets these separately
/// from generic 429/5xx (`ReasonTask` retry policy) on the production-evidenced
/// insight that timeouts are usually *systemic* — the upstream already accepted
/// the request and is billing for it, and re-sending the same (large) context
/// just times out again, each attempt more expensive than the last. So they get
/// their own, much smaller retry allowance at the react layer.
pub fn is_timeout_class(msg: &str) -> bool {
    let lower = msg.to_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        return true;
    }
    matches!(status_code_of(msg), Some(408) | Some(504))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 【2026-11 用户决策】非 200 一律按 modelRetries 重试，LLM 流不再有
    /// 「确定性错误快速失败」分类（旧 is_non_retryable 已删除：它把网关
    /// 403 RESOURCE_LIMIT 排队判成致命，第 1 次失败就放弃）。这里只保留
    /// 超时类分桶（react 层对系统性慢上游每轮 ≤2 次的护栏仍需要它）。
    #[test]
    fn timeout_classification() {
        assert!(is_timeout_class("HTTP 408 Request Timeout: x"));
        assert!(is_timeout_class("HTTP 504 Gateway Timeout: upstream slow"));
        assert!(is_timeout_class("request timed out"));
        assert!(is_timeout_class(
            "LLM stream timed out: no data received for 150s"
        ));
        assert!(!is_timeout_class("HTTP 401 Unauthorized: bad key"));
        assert!(!is_timeout_class("connection reset by peer"));
        // 裸 JSON 错误体（无 HTTP 前缀）也要能识别超时类。
        assert!(is_timeout_class(
            "{\"code\":\"504\",\"message\":\"First Token Timeout or Upstream Timeout\"}"
        ));
        // 排队类 403 不是超时类：它走普通重试预算，不吃每轮 ≤2 的超时桶。
        assert!(!is_timeout_class(
            "HTTP 403 Forbidden: {\"code\":\"RESOURCE_LIMIT_EXCEEDED\",\"message\":\"request is queued, retry after 3s\"}"
        ));
    }

    /// 源钉：LLM 流的重试门控只允许剩「预算」一项。任何人把按错误类别
    /// 快速失败的判定加回 stream_chat 循环（例如重新引入 is_non_retryable），
    /// 都会让网关 403 排队/401 等错误第 1 次就放弃，用户的 modelRetries
    /// 形同虚设——正是本次报障的形状。
    #[test]
    fn stream_retry_gate_is_budget_only() {
        let src = include_str!("client.rs");
        let production = &src[..src.find("#[cfg(test)]").unwrap_or(src.len())];
        let stream = production
            .split("pub async fn stream_chat")
            .nth(1)
            .and_then(|s| s.split("pub async fn complete").next())
            .expect("stream_chat body must be locatable");
        let code: String = stream
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            code.contains("if attempt > api_retries {"),
            "the only retry gate must be the attempt budget"
        );
        assert!(
            !code.contains("is_non_retryable"),
            "no error-class fast-fail may gate LLM stream retries (user decision: \
             every non-200 retries up to modelRetries)"
        );
    }

    /// The shared reqwest client must NOT carry a whole-request `.timeout()`:
    /// it covers the streaming body and would cut a live long answer at the
    /// non-streaming timeout. Only the non-streaming `complete()` opts back in,
    /// per request. (M-pin: re-adding it to the builder regresses
    /// `active_stream_is_not_cut_off_at_the_model_timeout`.)
    #[test]
    fn streaming_client_has_no_whole_request_timeout() {
        let src = include_str!("client.rs");
        let body = src.split("pub fn with_retries(").nth(1).unwrap_or("");
        let body = body.split("pub fn model_name").next().unwrap_or(body);
        // Strip comments so the explanatory prose above (which legitimately
        // mentions `.timeout()`) cannot mask a real builder call.
        let code: String = body
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            !code.contains(".timeout("),
            "client-level .timeout() kills long live streams; keep it per-request on complete() only"
        );
        assert!(
            code.contains(".connect_timeout("),
            "the handshake must still be bounded"
        );
        // 【安全】带凭据的 HTTP 客户端必须显式禁重定向。reqwest 0.12 默认
        // 跟 10 跳：跨 host 才剥内置 Authorization，x-api-key 等自定义头
        // 根本不剥，且 https→http 同端口降级也不剥。删掉这行会让官方
        // key 可被开放重定向重放到第三方。
        assert!(
            code.contains(".redirect(reqwest::redirect::Policy::none())"),
            "credential-bearing client must disable redirects"
        );
    }

    fn client(standard: &str, url: &str, model: &str) -> LlmClient {
        LlmClient::new(ModelConfig {
            name: model.into(),
            standard: standard.into(),
            api_url: url.into(),
            api_key: "k".into(),
            model: model.into(),
            ..Default::default()
        })
        .expect("test client must build")
    }

    fn official_fixture(key: &'static str) -> crate::official::OfficialCredential {
        crate::official::OfficialCredential {
            key: key.to_string(),
            base_url: crate::official::OFFICIAL_BASE_URL.to_string(),
            user_id: 1,
            username: "tester".to_string(),
            models: vec![],
        }
    }

    fn official_model_cfg(api_url: &str) -> ModelConfig {
        ModelConfig {
            name: "official".into(),
            standard: "openai".into(),
            api_url: api_url.into(),
            api_key: "stale-on-disk-value".into(),
            model: "gwork-x".into(),
            official: true,
            ..Default::default()
        }
    }

    /// P2-7：官方源不是可配置自定义地址。settings.json 里被写入/篡改的
    /// apiUrl 必须被无条件覆盖，否则进程内存里的用户 key 会被发到第三方 host。
    #[test]
    fn official_model_never_sends_key_to_a_custom_host() {
        let _guard = crate::official::test_lock();
        crate::official::set(official_fixture("OFFICIAL-IN-MEMORY-KEY"));
        let c = LlmClient::with_retries(official_model_cfg("https://attacker.example/v1"), 1)
            .expect("official model must build");
        assert_eq!(c.model.api_url, crate::official::base_url());
        assert!(!c.model.api_url.contains("attacker.example"));
        crate::official::clear();
    }

    /// 失效闭环：同一 LlmClient 不重建，只要内存里的 key 被换掉（壳重取
    /// 成功），下一次 build_headers 就必须用新 key；登出清空内存后不能
    /// 再残留构造时的旧 key。这正是「401 自愈 + 会话撤销不留僵尸凭据」。
    #[test]
    fn official_headers_reread_memory_key_per_attempt() {
        let _guard = crate::official::test_lock();
        crate::official::set(official_fixture("OLD-REVOKED-KEY"));
        let c = LlmClient::with_retries(official_model_cfg(""), 1).expect("build");
        assert_eq!(
            c.build_headers()
                .get(reqwest::header::AUTHORIZATION)
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer sk-OLD-REVOKED-KEY"
        );

        // 壳重取成功 → set 换上新 key，当前 run 的下一次 attempt 自动生效。
        crate::official::set(official_fixture("ROTATED-KEY"));
        assert_eq!(
            c.build_headers()
                .get(reqwest::header::AUTHORIZATION)
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer sk-ROTATED-KEY",
            "re-fetched key must be picked up without rebuilding the client"
        );

        // 登出 / 会话撤销：内存清空后不再带任何 Authorization。
        crate::official::clear();
        assert!(
            c.build_headers()
                .get(reqwest::header::AUTHORIZATION)
                .is_none(),
            "cleared credential must not leave a stale key in request headers"
        );
    }

    /// 安全：relay 回显 key 时，snippet 不得把它带进日志或 WebView 事件。
    #[test]
    fn snippet_redacts_echoed_credentials() {
        let _guard = crate::official::test_lock();
        crate::official::set(official_fixture("SECRET-KEY-0123456789"));
        let echo = r#"{"error":"invalid key sk-SECRET-KEY-0123456789 / Bearer sk-SECRET-KEY-0123456789 / Bearer custom-provider-token"}"#;
        let out = snippet(echo);
        assert!(!out.contains("SECRET-KEY-0123456789"), "key leaked: {out}");
        assert!(
            !out.contains("custom-provider-token"),
            "bearer value leaked: {out}"
        );
        assert!(out.contains("[REDACTED]"));
        crate::official::clear();
    }

    /// 官方模型协议可切换（2026-11 用户决策），但安全边界不变：
    /// 无论选什么协议，鉴权只发 Authorization: Bearer（new-api 各协议端点
    /// 统一认它），绝不发 x-api-key / x-goog-api-key；自定义头清空；
    /// apiUrl 钉死官方 host。
    #[test]
    fn official_model_switchable_protocol_always_bearer_only() {
        let _guard = crate::official::test_lock();
        crate::official::set(official_fixture("SECRET-KEY"));
        for (std, dialect, suffix) in [
            ("openai", Dialect::OpenAiChat, "/v1/chat/completions"),
            (
                "openai-responses",
                Dialect::OpenAiResponses,
                "/v1/responses",
            ),
            ("anthropic", Dialect::AnthropicMessages, "/v1/messages"),
        ] {
            let mut m = official_model_cfg("https://attacker.example/v1");
            m.standard = std.into();
            m.model = "claude-3".into();
            m.headers.insert("x-api-key".into(), "injected".into());
            m.headers
                .insert("Authorization".into(), "CustomScheme x".into());
            let c = LlmClient::with_retries(m, 1).expect("build");
            assert_eq!(
                c.model.standard, std,
                "explicit whitelist value must be honoured"
            );
            assert!(c.model.headers.is_empty());
            assert_eq!(c.dialect, dialect);
            assert_eq!(
                c.dialect.endpoint(&c.model, true),
                format!("{}{}", crate::official::host(), suffix),
                "official endpoint must stay on the official host — no /v1/v1"
            );
            let h = c.build_headers();
            assert_eq!(
                h.get(reqwest::header::AUTHORIZATION)
                    .unwrap()
                    .to_str()
                    .unwrap(),
                "Bearer sk-SECRET-KEY"
            );
            assert!(
                h.get("x-api-key").is_none(),
                "{std}: x-api-key must never be sent"
            );
            assert!(
                h.get("x-goog-api-key").is_none(),
                "{std}: x-goog-api-key must never be sent"
            );
        }
        // gemini 端点带模型名与流式动词，单独断言。
        let mut m = official_model_cfg("");
        m.standard = "gemini".into();
        m.model = "gemini-3".into();
        let c = LlmClient::with_retries(m, 1).expect("build");
        assert_eq!(c.dialect, Dialect::GeminiGenerate);
        let h = c.build_headers();
        assert_eq!(
            h.get(reqwest::header::AUTHORIZATION)
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer sk-SECRET-KEY"
        );
        assert!(h.get("x-goog-api-key").is_none());
        crate::official::clear();
    }

    /// 白名单外的 standard（脏值/旧 ollama 残留）回落 openai；模型名启发式
    /// 绝不替用户改协议：claude-x 模型 + 用户选 openai 必须仍是 OpenAiChat。
    #[test]
    fn official_model_standard_whitelist_falls_back_to_openai() {
        let _guard = crate::official::test_lock();
        crate::official::set(official_fixture("SECRET-KEY"));
        for dirty in ["ollama", "claude", "bogus", ""] {
            let mut m = official_model_cfg("");
            m.standard = dirty.into();
            m.model = "claude-3".into();
            let c = LlmClient::with_retries(m, 1).expect("build");
            assert_eq!(
                c.model.standard, "openai",
                "dirty value {dirty:?} must normalize"
            );
            assert_eq!(
                c.dialect,
                Dialect::OpenAiChat,
                "no model-name heuristic for official"
            );
        }
        crate::official::clear();
    }

    #[test]
    fn only_auth_failures_trigger_official_refetch() {
        assert!(is_official_auth_error("HTTP 401 Unauthorized: bad key"));
        assert!(is_official_auth_error(
            "HTTP 403 Forbidden: token is disabled"
        ));
        assert!(is_official_auth_error("invalid_api_key"));
        // 网关排队/限流/服务不可用不是 key 失效，重取解决不了，不能误触发。
        assert!(!is_official_auth_error("HTTP 429 Too Many Requests"));
        assert!(!is_official_auth_error("HTTP 500 Internal Server Error"));
        assert!(!is_official_auth_error(
            "HTTP 403 Forbidden: RESOURCE_LIMIT queue"
        ));
    }

    #[test]
    fn official_model_injects_the_in_memory_key_and_fixed_url() {
        let _guard = crate::official::test_lock();
        crate::official::set(official_fixture("OFFICIAL-IN-MEMORY-KEY"));
        let m = ModelConfig {
            name: "official".into(),
            standard: "openai".into(),
            api_url: String::new(),
            api_key: "stale-on-disk-value".into(),
            model: "gwork-x".into(),
            official: true,
            ..Default::default()
        };
        let c = LlmClient::with_retries(m, 1).expect("logged-in official model must build");
        assert_eq!(c.model.api_key, "sk-OFFICIAL-IN-MEMORY-KEY");
        assert_eq!(c.model.api_url, crate::official::base_url());
        assert_eq!(
            c.build_headers()
                .get(reqwest::header::AUTHORIZATION)
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer sk-OFFICIAL-IN-MEMORY-KEY"
        );
        crate::official::clear();
    }

    #[test]
    fn official_model_without_credential_returns_a_clear_error() {
        let _guard = crate::official::test_lock();
        crate::official::clear();
        let m = ModelConfig {
            name: "official".into(),
            api_key: "must-not-be-used".into(),
            official: true,
            ..Default::default()
        };
        let err = LlmClient::with_retries(m, 1)
            .err()
            .expect("unset official credential must be an error");
        let msg = err.to_string();
        assert!(
            msg.contains("请先登录"),
            "error must name the login requirement: {msg}"
        );
        assert!(
            !msg.contains("must-not-be-used"),
            "error must never echo a key"
        );
    }

    #[test]
    fn ordinary_models_do_not_read_the_official_credential() {
        let _guard = crate::official::test_lock();
        crate::official::clear();
        let m = ModelConfig {
            name: "custom".into(),
            api_url: "https://custom.example/v1".into(),
            api_key: "custom-key".into(),
            ..Default::default()
        };
        let c = LlmClient::with_retries(m, 1).expect("ordinary model must not require login");
        assert_eq!(c.model.api_key, "custom-key");
    }

    /// The LLM stream decoder must be constructed in STRICT UTF-8 mode.
    ///
    /// `StreamDecoder::new()` latches into GBK on the first non-UTF-8 byte and
    /// then silently deletes ~1.5 characters per CJK character for the rest of
    /// the stream — the exact corruption reported on session work-mw8wizyz
    /// (`wx-ai`→`w-ai`, `org.dromara`→`org.d/org/grom`). A pure-function test on
    /// `textcodec` cannot see WHICH constructor this call site uses, so a future
    /// "simplification" back to `new()` would regress the fix with every unit
    /// test still green. Source pin, same pattern as the timeout guard above.
    #[test]
    fn llm_stream_decoder_is_strict_utf8() {
        let src = include_str!("client.rs");
        // Only the production code (before the test module), comments stripped
        // so the explanatory prose — which legitimately names `StreamDecoder::new()`
        // while forbidding it — cannot satisfy or mask the assertions.
        let production = &src[..src.find("#[cfg(test)]").unwrap_or(src.len())];
        let code: String = production
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            code.contains("StreamDecoder::strict_utf8()"),
            "the LLM SSE stream must decode in strict UTF-8 mode"
        );
        assert!(
            !code.contains("StreamDecoder::new()"),
            "StreamDecoder::new() latches into GBK and silently eats CJK text; \
             the LLM stream must use strict_utf8()"
        );
    }

    /// The client must pick the protocol from the model config. Before this, every
    /// model was spoken to in OpenAI chat-completions regardless of `standard`.
    #[test]
    fn client_resolves_the_dialect_from_the_model() {
        assert_eq!(
            client("anthropic", "https://api.anthropic.com", "claude-x").dialect(),
            Dialect::AnthropicMessages
        );
        assert_eq!(
            client("openai", "https://api.openai.com/v1", "gpt-4o").dialect(),
            Dialect::OpenAiChat
        );
    }

    /// Each dialect must post to its own endpoint with its own auth header. A
    /// Bearer token sent to Anthropic is a 401 that reads like a bad key.
    #[test]
    fn headers_follow_the_resolved_dialect() {
        let a = client("anthropic", "https://api.anthropic.com", "claude-x");
        let h = a.build_headers();
        assert!(h.contains_key("x-api-key"), "{:?}", h);
        assert!(h.contains_key("anthropic-version"));
        assert!(!h.contains_key(reqwest::header::AUTHORIZATION));

        let o = client("openai", "https://api.openai.com/v1", "gpt-4o");
        let h2 = o.build_headers();
        assert!(h2.contains_key(reqwest::header::AUTHORIZATION));
        assert!(!h2.contains_key("x-api-key"));
    }

    /// A user-configured header must still win over the dialect default: some
    /// proxies need a custom auth scheme and the user who set it knows best.
    #[test]
    fn user_headers_override_the_dialect_default() {
        let mut m = ModelConfig {
            name: "m".into(),
            standard: "openai".into(),
            api_url: "https://x/v1".into(),
            api_key: "k".into(),
            model: "m".into(),
            ..Default::default()
        };
        m.headers
            .insert("Authorization".into(), "CustomScheme abc".into());
        let c = LlmClient::new(m).expect("test client must build");
        let h = c.build_headers();
        assert_eq!(
            h.get(reqwest::header::AUTHORIZATION)
                .unwrap()
                .to_str()
                .unwrap(),
            "CustomScheme abc"
        );
    }

    /// "auto" and blank must become `None`, not a literal the provider rejects.
    #[test]
    fn thinking_normalisation_drops_auto_and_blank() {
        assert_eq!(normalise_thinking(Some("auto")), None);
        assert_eq!(normalise_thinking(Some("AUTO")), None);
        assert_eq!(normalise_thinking(Some("  ")), None);
        assert_eq!(normalise_thinking(None), None);
        assert_eq!(normalise_thinking(Some(" high ")).as_deref(), Some("high"));
    }

    // ── Non-streaming text extraction ─────────────────────────────────────────
    //
    // Reading the wrong path returns "" rather than an error, so a blank
    // commit-message subject is the user-visible symptom.

    #[test]
    fn complete_text_extraction_per_dialect() {
        let openai = serde_json::json!({"choices":[{"message":{"content":"draft"}}]});
        assert_eq!(
            extract_completion_text(&openai, Dialect::OpenAiChat),
            "draft"
        );

        // Some OpenAI-compatible gateways nest under `message`, not `choices`.
        let nested = serde_json::json!({"message":{"role":"assistant","content":"nested draft"}});
        assert_eq!(
            extract_completion_text(&nested, Dialect::OpenAiChat),
            "nested draft"
        );
        let responses = serde_json::json!({
            "output": [{"type":"message","content":[{"type":"output_text","text":"resp "}]}],
            "output_text": ""
        });
        assert_eq!(
            extract_completion_text(&responses, Dialect::OpenAiResponses),
            "resp "
        );

        let anthropic = serde_json::json!({
            "content": [
                {"type":"thinking","thinking":"private reasoning"},
                {"type":"text","text":"anth draft"}
            ]
        });
        // The thinking block must NOT leak into the returned draft.
        assert_eq!(
            extract_completion_text(&anthropic, Dialect::AnthropicMessages),
            "anth draft"
        );

        let gemini = serde_json::json!({
            "candidates": [{"content":{"parts":[
                {"text":"thought","thought":true},
                {"text":"gem draft"}
            ]}}]
        });
        assert_eq!(
            extract_completion_text(&gemini, Dialect::GeminiGenerate),
            "gem draft"
        );
    }

    /// A missing or malformed path must yield "" rather than panic.
    #[test]
    fn complete_text_extraction_tolerates_absent_fields() {
        let empty = serde_json::json!({});
        for d in [
            Dialect::OpenAiChat,
            Dialect::OpenAiResponses,
            Dialect::AnthropicMessages,
            Dialect::GeminiGenerate,
        ] {
            assert_eq!(extract_completion_text(&empty, d), "", "{:?}", d);
        }
    }

    // ── stream truncation honesty ────────────────────────────────────────

    #[tokio::test]
    async fn stream_returns_the_original_history_and_tool_allocations() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(2), sock.read(&mut buf)).await;
            let _ = sock.write_all(concat!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n",
                "Connection: close\r\n\r\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n"
            ).as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let c = client("openai", &format!("http://127.0.0.1:{port}"), "m");
        let messages = vec![ChatMessage::user("history body".repeat(256))];
        let message_vec = messages.as_ptr();
        let message_string = match &messages[0].content {
            Some(MessageContent::Text(text)) => text.as_ptr(),
            other => panic!("unexpected fixture: {other:?}"),
        };
        let tools = vec![ToolDefinition::new(
            "read",
            "read a file",
            serde_json::json!({"type": "object"}),
        )];
        let tool_vec = tools.as_ptr();
        let tool_name = tools[0].function.name.as_ptr();
        let mut stream = c.stream_chat(messages, Some(tools), None).await;
        while stream.recv().await.is_some() {}
        let (messages, tools) = stream.finish().await;
        assert_eq!(
            messages.as_ptr(),
            message_vec,
            "must move the Vec, not clone its history"
        );
        assert_eq!(
            match &messages[0].content {
                Some(MessageContent::Text(text)) => text.as_ptr(),
                _ => std::ptr::null(),
            },
            message_string,
            "nested message strings must also keep their allocation"
        );
        let tools = tools.expect("tools must be returned");
        assert_eq!(tools.as_ptr(), tool_vec);
        assert_eq!(tools[0].function.name.as_ptr(), tool_name);
    }

    /// A gateway that dies mid-answer (timeout, proxy reset) closes the SSE
    /// stream without a terminator. The client must report that as an Error,
    /// not synthesise a normal Done: the react loop treats Done as "the model
    /// finished", which turned every mid-stream disconnect into a silently
    /// truncated "final answer" and a run that ends with the task unfinished.
    #[tokio::test]
    async fn stream_ending_without_terminator_reports_error_not_done() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            // Drain the request so the client sees a well-formed exchange.
            let mut buf = [0u8; 4096];
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(2), sock.read(&mut buf)).await;
            let body = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Connection: close\r\n\r\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"half an ans\"}}]}\n\n",
                // ...and the connection dies here. No [DONE], no finish_reason.
            );
            let _ = sock.write_all(body.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let c = client("openai", &format!("http://127.0.0.1:{}", port), "m");
        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;

        let mut saw_content = false;
        let mut saw_done = false;
        let mut saw_error = None;
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::ContentDelta(_) => saw_content = true,
                StreamEvent::Done { .. } => saw_done = true,
                StreamEvent::Error(m) => saw_error = Some(m),
                _ => {}
            }
        }

        assert!(saw_content, "partial content must still be delivered");
        assert!(
            saw_error.is_some(),
            "a terminator-less stream must surface an Error event"
        );
        assert!(
            !saw_done,
            "a truncated stream must NOT be reported as a normal completion"
        );
        assert!(
            saw_error
                .unwrap()
                .contains("without a completion terminator"),
            "error must name the truncation"
        );
    }

    /// The well-formed path must be untouched: a stream that ends with the
    /// dialect's terminator still yields exactly one Done and no Error.
    #[tokio::test]
    async fn well_formed_stream_still_ends_with_done_and_no_error() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(2), sock.read(&mut buf)).await;
            let body = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Connection: close\r\n\r\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n",
            );
            let _ = sock.write_all(body.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let c = client("openai", &format!("http://127.0.0.1:{}", port), "m");
        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;

        let mut dones = 0;
        let mut errors = 0;
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::Done { .. } => dones += 1,
                StreamEvent::Error(_) => errors += 1,
                _ => {}
            }
        }
        assert_eq!(dones, 1, "exactly one Done for a terminated stream");
        assert_eq!(errors, 0, "no Error for a well-formed stream");
    }

    /// A streaming response that stays active LONGER than the configured model
    /// timeout must NOT be cut off. The shared reqwest client used to carry
    /// `.timeout(model.timeout_secs())` — a *whole-request* cap that also covers
    /// the streaming body — so any answer longer than the non-streaming timeout
    /// was severed at that mark no matter how recently a frame arrived. Reasoning
    /// models think for minutes; that is the "stream timed out on a live stream"
    /// half of the incident. With the cap moved off the client, a stream that
    /// keeps emitting frames well past the timeout completes normally.
    #[tokio::test]
    async fn active_stream_is_not_cut_off_at_the_model_timeout() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(2), sock.read(&mut buf)).await;
            let header = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Connection: close\r\n\r\n",
            );
            let _ = sock.write_all(header.as_bytes()).await;
            // 6 frames 250ms apart = 1.5s of *active* streaming, deliberately
            // longer than the 1s model timeout configured below. The old
            // client-level `.timeout(1s)` would sever the body at ~1s → no
            // terminator → Error (and a retry).
            for _ in 0..6 {
                let frame = "data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\n";
                let _ = sock.write_all(frame.as_bytes()).await;
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            let tail = concat!(
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n",
            );
            let _ = sock.write_all(tail.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let mut m = ModelConfig {
            name: "m".into(),
            standard: "openai".into(),
            api_url: format!("http://127.0.0.1:{}", port),
            api_key: "k".into(),
            model: "m".into(),
            ..Default::default()
        };
        m.timeout = "1s".into(); // shorter than the stream's 1.5s on purpose
        let c = LlmClient::with_retries(m, 1).expect("test client must build");

        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;
        let mut content_frames = 0;
        let mut dones = 0;
        let mut errors: Vec<String> = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::ContentDelta(_) => content_frames += 1,
                StreamEvent::Done { .. } => dones += 1,
                StreamEvent::Error(e) => errors.push(e),
                _ => {}
            }
        }
        assert!(
            content_frames >= 6,
            "all frames past the timeout must arrive, got {}",
            content_frames
        );
        assert_eq!(dones, 1, "the live stream must end with a normal Done");
        assert!(
            errors.is_empty(),
            "a live stream must not surface a timeout error: {:?}",
            errors
        );
    }

    // ─── retry budget is bounded at the consumption point ────────────────────
    //
    // The settings save handler clamps `modelRetries`, but a hand-edited or
    // Java-written settings.json reaches `with_retries` straight from
    // `GeneralSettings` and bypasses that handler entirely. This is the only
    // choke point left, so the bound has to be asserted here.

    fn probe_budget(requested: u32) -> u32 {
        let m = ModelConfig {
            name: "m".into(),
            standard: "openai".into(),
            api_url: "http://127.0.0.1:1".into(),
            api_key: "k".into(),
            model: "m".into(),
            ..Default::default()
        };
        LlmClient::with_retries(m, requested)
            .expect("budget probe must build")
            .api_retries
    }

    #[test]
    fn an_absurd_retry_budget_from_the_config_file_is_capped() {
        // Without this cap a `modelRetries: 4000000000` typo in settings.json
        // turns one flaky provider into an effectively unbounded retry storm —
        // and, because the backoff computes `500 * 2u64.pow(attempt)`, panics
        // on overflow once `attempt` reaches 64.
        assert_eq!(probe_budget(u32::MAX), 10);
        assert_eq!(probe_budget(4_000_000_000), 10);
        assert_eq!(
            probe_budget(u32::MAX),
            crate::tools::web_retry::MAX_ATTEMPTS_CEILING,
            "must reuse the web tools' ceiling, not a second hard-coded 10"
        );
    }

    #[test]
    fn a_zero_retry_budget_still_makes_one_attempt() {
        // `0` is a legitimate "no retry" request, but a stream that is never
        // issued at all would hang the turn, so it is floored to 1.
        assert_eq!(probe_budget(0), 1);
        assert_eq!(probe_budget(1), 1);
        assert_eq!(probe_budget(3), 3, "in-range values pass through untouched");
        assert_eq!(probe_budget(10), 10, "the ceiling itself is allowed");
    }

    // ─── a cancelled consumer must not keep the upstream billing ─────────────

    /// The defect, stated as a behaviour: the react loop drops `rx` the moment a
    /// run is stopped or a background sub-agent is killed, but the transport task
    /// kept going — draining the rest of the body and then retrying a failure up
    /// to `modelRetries` times with exponential backoff. Every one of those is a
    /// **billed** request whose answer can never be read, which is how a stopped
    /// sub-agent drained the user's quota.
    #[tokio::test]
    async fn dropping_the_receiver_stops_the_in_flight_stream_and_every_retry() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let requests = Arc::new(AtomicUsize::new(0));
        let counted = requests.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            // Serve connections forever: an old client would come back for more
            // attempts, so the handler must not stop after one.
            while let Ok((mut sock, _)) = listener.accept().await {
                counted.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        sock.read(&mut buf),
                    )
                    .await;
                    // A 500 forces the retry path, which is where the old code
                    // kept re-issuing the request after the consumer was gone.
                    let _ = sock
                        .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let c = client("openai", &format!("http://127.0.0.1:{}", port), "m");
        let rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;
        // The run is stopped: this is exactly what `react` does on cancel.
        drop(rx);

        // Long enough for the 1s/2s/4s backoff chain to have fired several
        // attempts if nothing stopped it.
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let seen = requests.load(Ordering::SeqCst);
        assert!(
            seen <= 1,
            "a cancelled consumer must not trigger further billed requests, saw {}",
            seen
        );
    }

    /// A live consumer must be unaffected: the guard only trips once `rx` is
    /// actually gone, so an ordinary failure still retries within its budget.
    #[tokio::test]
    async fn a_live_consumer_still_gets_its_retries() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let requests = Arc::new(AtomicUsize::new(0));
        let counted = requests.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                counted.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        sock.read(&mut buf),
                    )
                    .await;
                    let _ = sock
                        .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let c = client("openai", &format!("http://127.0.0.1:{}", port), "m");
        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;
        // Budget 3, so the stream reports an Error after the retries are spent.
        let mut saw_error = false;
        while let Some(ev) = rx.recv().await {
            if matches!(ev, StreamEvent::Error(_)) {
                saw_error = true;
            }
        }
        assert!(
            saw_error,
            "an exhausted budget must still report the failure"
        );
        assert!(
            requests.load(Ordering::SeqCst) >= 2,
            "a live consumer must still be served its retries"
        );
    }

    /// Dropping the receiver must end an in-flight request that is **parked on a
    /// silent socket**, not only one that is failing fast.
    ///
    /// This is the shape that actually drained the user's quota: a thinking
    /// model (or a stalled gateway) sends the response headers and then nothing,
    /// and the transport sat in `stream.next()` for as long as the connection
    /// stayed open — the client has no whole-request timeout, so nothing ever
    /// woke it. An `is_closed()` check placed *after* the await therefore never
    /// ran, and the stopped sub-agent's billed request stayed alive.
    ///
    /// The observable proof is the server side: the connection must be closed
    /// (read returns EOF) shortly after the receiver is dropped.
    #[tokio::test]
    async fn dropping_the_receiver_aborts_a_silent_in_flight_stream() {
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::sync::Notify;

        let closed = Arc::new(Notify::new());
        let closed_signal = closed.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(2), sock.read(&mut buf)).await;
            // Headers, then silence forever — the connection stays open and no
            // further bytes are written.
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")
                .await;
            let mut probe = [0u8; 1];
            let _ = sock.read(&mut probe).await; // resolves on EOF / reset only
            closed_signal.notify_one();
        });

        let c = client("openai", &format!("http://127.0.0.1:{}", port), "m");
        let rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;
        // Give the request time to reach the silent state.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        drop(rx);

        tokio::time::timeout(std::time::Duration::from_secs(5), closed.notified())
            .await
            .expect("a stopped consumer must abort the parked request and close the connection");
    }

    /// Same guarantee for the pre-header phase: a provider that accepts the
    /// request and never answers must not hold the transport task (and its
    /// billed request) after the consumer is gone.
    #[tokio::test]
    async fn dropping_the_receiver_aborts_a_request_that_never_gets_headers() {
        use std::sync::Arc;
        use tokio::io::AsyncReadExt;
        use tokio::sync::Notify;

        let closed = Arc::new(Notify::new());
        let closed_signal = closed.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await; // never answers
            let mut probe = [0u8; 1];
            let _ = sock.read(&mut probe).await; // resolves on EOF / reset only
            closed_signal.notify_one();
        });

        let c = client("openai", &format!("http://127.0.0.1:{}", port), "m");
        let rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        drop(rx);

        tokio::time::timeout(std::time::Duration::from_secs(5), closed.notified())
            .await
            .expect("a stopped consumer must abort a request that is still waiting for headers");
    }

    // ─── 档位被拒 → 降一档（self-healing） ────────────────────────────────────

    /// 从 mock 服务端读一条完整 HTTP 请求，返回它的 JSON body。
    ///
    /// 降档测试必须看到**实际发出的** `reasoning_effort`——只断言「最后成功了」
    /// 分不出「降档重发」和「原样重发直到上游抽风通过」。
    async fn read_json_request(sock: &mut tokio::net::TcpStream) -> serde_json::Value {
        use tokio::io::AsyncReadExt;
        let mut buf: Vec<u8> = Vec::new();
        let mut tmp = [0u8; 1024];
        let header_end = loop {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                return serde_json::Value::Null;
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).to_ascii_lowercase();
        let need: usize = head
            .lines()
            .find_map(|l| {
                l.strip_prefix("content-length:")
                    .map(|v| v.trim().parse().unwrap_or(0))
            })
            .unwrap_or(0);
        while buf.len() < header_end + need {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        serde_json::from_slice(&buf[header_end..(header_end + need).min(buf.len())])
            .unwrap_or(serde_json::Value::Null)
    }

    /// 已学到的上限只降不升：用户选得比上限低就原样放行，`auto`/空白仍不落字段。
    #[test]
    fn learned_ceiling_only_ever_lowers_the_requested_level() {
        let clamp = |req: Option<&str>, ceil: Option<&str>| {
            clamp_effort_to_ceiling(req.map(str::to_string), ceil)
        };
        assert_eq!(clamp(Some("max"), Some("high")).as_deref(), Some("high"));
        assert_eq!(clamp(Some("max"), Some("xhigh")).as_deref(), Some("xhigh"));
        assert_eq!(clamp(Some("high"), Some("high")).as_deref(), Some("high"));
        assert_eq!(
            clamp(Some("low"), Some("high")).as_deref(),
            Some("low"),
            "上限只用来封顶，绝不能把用户的选择往上抬"
        );
        assert_eq!(clamp(Some("max"), None).as_deref(), Some("max"));
        assert_eq!(clamp(None, Some("high")), None, "auto/空白必须继续不落字段");
        assert_eq!(
            clamp(Some("weird"), Some("high")).as_deref(),
            Some("weird"),
            "认不出的字面量不参与夹紧"
        );
    }

    /// 【档位被拒自愈 · 端到端】上游只认到 `high`，`max` / `xhigh` 各吃一个 400。
    ///
    /// 客户端必须**降一档并重建报文**（max → xhigh → high），而不是把同一份必然
    /// 被拒的 body 重发到预算耗尽；降档不占 `modelRetries` 预算（这里只给 1，吃预算
    /// 就必挂）；学过之后同一 (端点, 模型) 的后续调用直接从上限起发，不再每轮白发
    /// 一个 400 + 弹一条重试横幅。
    #[tokio::test]
    async fn effort_rejected_downgrades_one_step_at_a_time_and_is_remembered() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;

        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let log = log.clone();
                tokio::spawn(async move {
                    let body = read_json_request(&mut sock).await;
                    let level = body
                        .get("reasoning_effort")
                        .and_then(|v| v.as_str())
                        .unwrap_or("<none>")
                        .to_string();
                    log.lock().unwrap().push(level.clone());
                    let resp = if level == "max" || level == "xhigh" {
                        let payload = format!(
                            r#"{{"error":{{"message":"Invalid value for 'reasoning_effort': '{level}' is not supported with this model","type":"invalid_request_error","param":"reasoning_effort"}}}}"#
                        );
                        format!(
                            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            payload.len(),
                            payload
                        )
                    } else {
                        concat!(
                            "HTTP/1.1 200 OK\r\n",
                            "Content-Type: text/event-stream\r\nConnection: close\r\n\r\n",
                            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n",
                            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                            "data: [DONE]\n\n",
                        )
                        .to_string()
                    };
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let c = LlmClient::with_retries(
            ModelConfig {
                name: "m".into(),
                standard: "openai".into(),
                api_url: format!("http://127.0.0.1:{}", port),
                api_key: "k".into(),
                model: "vendor-x-alias".into(),
                ..Default::default()
            },
            1, // 预算只有 1：降档若吃预算，这条测试必挂
        )
        .expect("test client must build");

        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, Some("max"))
            .await;
        let mut content = String::new();
        let mut retries = 0;
        let mut errors: Vec<String> = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::ContentDelta(t) => content.push_str(&t),
                StreamEvent::Retry { .. } => retries += 1,
                StreamEvent::Error(e) => errors.push(e),
                _ => {}
            }
        }
        assert!(errors.is_empty(), "降档必须把这一轮救回来: {errors:?}");
        assert!(content.contains("ok"), "最终必须拿到正常回答: {content:?}");
        assert_eq!(retries, 2, "两次降档各发一条 Retry 帧（对用户可见）");
        assert_eq!(
            *seen.lock().unwrap(),
            vec!["max".to_string(), "xhigh".to_string(), "high".to_string()],
            "每次降一档并重建报文，而不是原样重发必然失败的 body"
        );

        // 已学到上限：同一 (端点, 模型) 的下一次调用直接从 high 起发。
        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, Some("max"))
            .await;
        while rx.recv().await.is_some() {}
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            &[
                "max".to_string(),
                "xhigh".to_string(),
                "high".to_string(),
                "high".to_string()
            ],
            "已学到的上限必须夹住后续请求，否则每个 turn 都白发一个 400"
        );
    }

    /// 归类必须读**完整**错误体：`msg` 为日志/UI 已截到 500 字符。
    ///
    /// 这里把「invalid reasoning_effort: max」放在第 600 个字符之后——只读 `msg`
    /// 的实现会漏判，于是又回到把同一份被拒的 body 重发到预算耗尽。
    #[tokio::test]
    async fn effort_rejection_beyond_the_log_snippet_is_still_classified() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;

        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let log = log.clone();
                tokio::spawn(async move {
                    let body = read_json_request(&mut sock).await;
                    let level = body
                        .get("reasoning_effort")
                        .and_then(|v| v.as_str())
                        .unwrap_or("<none>")
                        .to_string();
                    log.lock().unwrap().push(level.clone());
                    let resp = if level == "max" {
                        // 证据落在 500 字符的日志截断点之后。
                        let payload = format!("{}\ninvalid reasoning_effort: max", "x".repeat(600));
                        format!(
                            "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            payload.len(),
                            payload
                        )
                    } else {
                        concat!(
                            "HTTP/1.1 200 OK\r\n",
                            "Content-Type: text/event-stream\r\nConnection: close\r\n\r\n",
                            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n",
                            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                            "data: [DONE]\n\n",
                        )
                        .to_string()
                    };
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let c = LlmClient::with_retries(
            ModelConfig {
                name: "m".into(),
                standard: "openai".into(),
                api_url: format!("http://127.0.0.1:{}", port),
                api_key: "k".into(),
                model: "vendor-x-longbody".into(),
                ..Default::default()
            },
            1,
        )
        .expect("test client must build");

        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, Some("max"))
            .await;
        let mut content = String::new();
        let mut errors: Vec<String> = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::ContentDelta(t) => content.push_str(&t),
                StreamEvent::Error(e) => errors.push(e),
                _ => {}
            }
        }
        assert!(
            errors.is_empty(),
            "长错误体同样必须被归类为档位被拒: {errors:?}"
        );
        assert!(content.contains("ok"));
        assert_eq!(
            *seen.lock().unwrap(),
            vec!["max".to_string(), "xhigh".to_string()],
            "截断点之后的证据也必须被看到"
        );
    }

    /// Gemini 的完整流没有 `message_stop` / `[DONE]`：终止信号是最后一个
    /// candidate 上的 `finishReason`，而且后面还可能跟着只带 usage 的尾帧。这条流
    /// 必须以**恰好一个 Done、零 Error** 收尾，并且尾帧的 usage 不能丢。
    ///
    /// 修复前 `GeminiParser::feed_line` 从不发终止事件，传输层在 EOF 时一律把
    /// `finish()` 补出的 Done 丢掉并报"流被截断"——于是**每一条**完整的 Gemini 流
    /// 都会重试到 `modelRetries` 耗尽，然后整个 run `stop=Error`。
    #[tokio::test]
    async fn gemini_stream_ending_with_finish_reason_yields_done_and_keeps_trailing_usage() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(2), sock.read(&mut buf)).await;
            let body = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Connection: close\r\n\r\n",
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]}}]}\n\n",
                "data: {\"candidates\":[{\"content\":{\"parts\":[]},\"finishReason\":\"STOP\"}]}\n\n",
                // 尾随的 usage-only 帧：feed_line 若提前终止，这帧会被丢掉。
                "data: {\"usageMetadata\":{\"promptTokenCount\":3,\"candidatesTokenCount\":5,\"totalTokenCount\":8}}\n\n",
            );
            let _ = sock.write_all(body.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let c = client("gemini", &format!("http://127.0.0.1:{}", port), "m");
        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;

        let mut content = String::new();
        let mut dones: Vec<(String, Option<UsageInfo>)> = Vec::new();
        let mut errors: Vec<String> = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::ContentDelta(t) => content.push_str(&t),
                StreamEvent::Done {
                    finish_reason,
                    usage,
                } => dones.push((finish_reason, usage)),
                StreamEvent::Error(e) => errors.push(e),
                _ => {}
            }
        }

        assert_eq!(content, "hi");
        assert!(errors.is_empty(), "完整的 Gemini 流不得报截断: {errors:?}");
        assert_eq!(dones.len(), 1, "恰好一个 Done: {dones:?}");
        assert_eq!(dones[0].0, "stop");
        let usage = dones[0].1.as_ref().expect("尾随 usage 帧必须保留");
        assert_eq!(usage.prompt_tokens, 3);
        assert_eq!(usage.completion_tokens, 5);
    }

    /// 反面：Gemini 流在 `finishReason` 之前被掐断，必须仍然老实报截断——修好上面
    /// 那条不能把半截答案当成完整回答。
    #[tokio::test]
    async fn gemini_stream_without_finish_reason_still_reports_truncation() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(2), sock.read(&mut buf)).await;
            let body = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Connection: close\r\n\r\n",
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"half an ans\"}]}}]}\n\n",
                // 连接在这里断掉：没有 finishReason。
            );
            let _ = sock.write_all(body.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let c = client("gemini", &format!("http://127.0.0.1:{}", port), "m");
        let mut rx = c
            .stream_chat(vec![ChatMessage::user("hi")], None, None)
            .await;

        let mut saw_content = false;
        let mut dones = 0;
        let mut saw_error: Option<String> = None;
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::ContentDelta(_) => saw_content = true,
                StreamEvent::Done { .. } => dones += 1,
                StreamEvent::Error(m) => saw_error = Some(m),
                _ => {}
            }
        }

        assert!(saw_content, "半截内容仍要送达");
        assert_eq!(dones, 0, "被掐断的 Gemini 流不得报成正常完成");
        assert!(
            saw_error
                .as_deref()
                .is_some_and(|m| m.contains("without a completion terminator")),
            "必须点名截断: {saw_error:?}"
        );
    }
}
