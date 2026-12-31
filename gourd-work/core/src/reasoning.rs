//! reasoning — per-model selectable thinking levels.
//!
//! Mirrors the Java kernel's `ThinkingDepth.selectableCodes(standard, model,
//! capabilities)`: the model picker must only offer thinking levels the model
//! can actually distinguish. Rendering five levels for a model that maps them
//! all to one vendor value would let users pick options that do nothing.
//!
//! The rule table below is a faithful port of the Java
//! `ReasoningCapabilities` pools (version ranges included). It is deliberately
//! conservative: unknown models fall back to the interface default pool, and
//! toggle-only shapes report an empty list so the frontend hides the selector
//! entirely.

/// Ordered level ladder (excluding AUTO, which the frontend pins on top).
const LADDER: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Parse a model version like `gpt-5.6-codex` → (5, 6). Returns None when the
/// family prefix carries no numeric version (e.g. `gpt-oss`, `gpt-chat`).
fn model_version(model: &str) -> Option<(u32, u32)> {
    let lower = model.to_lowercase();
    // Find the first digit run that looks like a version: digits[.digits]
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let major: u32 = lower[start..i].parse().unwrap_or(0);
            let mut minor: u32 = 0;
            if i + 1 < bytes.len() && bytes[i] == b'.' && bytes[i + 1].is_ascii_digit() {
                i += 1;
                let mstart = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                minor = lower[mstart..i].parse().unwrap_or(0);
            }
            return Some((major, minor));
        }
        i += 1;
    }
    None
}

fn ver(major: u32, minor: u32) -> (u32, u32) {
    (major, minor)
}

/// Parse a Claude model id into its `(major, minor)` version.
///
/// Claude separates version components with `-` (`claude-opus-5-5`,
/// `claude-sonnet-4-5-20250929`) far more often than with `.`, so the generic
/// [`model_version`] — which only understands `digits.digits` — reads
/// `claude-opus-4-7` as `(4, 0)`. That matters beyond the picker: the wire shape
/// of the thinking parameter flips at 4.7, so misreading 4.7 as 4.0 sends a
/// `thinking:{type:"enabled"}` body that Claude answers with a hard 400.
///
/// Every digit run in the id is collected in order; the first is the major
/// version and the second (when it is not a date) the minor. A first run of
/// 100 or more is a date rather than a version, so the id carries no parsable
/// version and `None` is returned — the caller then keeps the legacy shape
/// instead of guessing.
pub fn claude_version(model: &str) -> Option<(u32, u32)> {
    let lower = model.to_ascii_lowercase();
    if !lower.contains("claude") {
        return None;
    }
    let bytes = lower.as_bytes();
    let mut runs: Vec<u32> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if let Ok(v) = lower[start..i].parse::<u32>() {
                runs.push(v);
            }
        } else {
            i += 1;
        }
    }
    let major = *runs.first()?;
    if major >= 100 {
        return None;
    }
    // A trailing 8-digit run is the release date, never a minor version.
    let minor = runs.get(1).copied().filter(|v| *v < 100).unwrap_or(0);
    Some((major, minor))
}

/// 通用版本解析：按出现顺序收集 id 里的每一段数字，第一段是主版本，第二段
/// （若不是日期）是次版本。
///
/// 与 [`model_version`] 的区别是它同时认 `5.4` 和 `5-4` 两种分隔符——国内厂商
/// 的模型 id 大量用短横线（`glm-5-4-261123`、`doubao-seed-2-2-turbo-261215`），
/// 只认 `.` 的解析器会把它们读成 `(5, 0)`，于是 5.4 被当成 5.0，档位表整档错位。
pub fn id_version(model: &str) -> Option<(u32, u32)> {
    let lower = model.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut runs: Vec<u32> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if let Ok(v) = lower[start..i].parse::<u32>() {
                runs.push(v);
            }
        } else {
            i += 1;
        }
    }
    let major = *runs.first()?;
    if major >= 100 {
        return None;
    }
    // An unseparated model id such as `gemini-38-flash` is not a `(38, 0)`
    // version. Do not invent a protocol generation from a two-digit run unless
    // the model family uses that run as a documented major version.
    if runs.len() == 1 && major >= 10 {
        return None;
    }
    let minor = runs.get(1).copied().filter(|v| *v < 100).unwrap_or(0);
    Some((major, minor))
}

/// 推理档位所属的厂商。
///
/// 档位词表与报文形状都是**按厂商**而非按协议决定的：Qwen / GLM / 混元 / 豆包
/// 都说 OpenAI chat 形状，但它们的 `reasoning_effort` 合法值互不相同（GLM-5.3
/// 只收 low/high/max，混元 hy4 只收 high/no_think，豆包按模型各自折叠），把
/// OpenAI 的七值枚举原样透传过去就是 400 或者静默降档。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Vendor {
    OpenAi,
    Claude,
    Gemini,
    DeepSeek,
    MiniMax,
    Qwen,
    Glm,
    Hunyuan,
    Kimi,
    Doubao,
    Ernie,
    StepFun,
    Grok,
    /// 认不出厂商：保持既有的协议家族兜底，不猜。
    Unknown,
}

/// 识别模型 id 属于哪家厂商。仅按模型名判断——同一个协议壳背后可以是完全
/// 不同的厂商语义（见 [`Vendor`]）。
pub fn vendor_of(model: &str) -> Vendor {
    let m = model.to_ascii_lowercase();
    if m.contains("deepseek") {
        Vendor::DeepSeek
    } else if m.contains("minimax") {
        Vendor::MiniMax
    } else if m.contains("qwen") || m.contains("tongyi") {
        Vendor::Qwen
    } else if m.contains("glm") || m.contains("zhipu") {
        Vendor::Glm
    } else if m.contains("hunyuan") || m.starts_with("hy3") || m.starts_with("hy4") {
        Vendor::Hunyuan
    } else if m.contains("kimi") || m.contains("moonshot") {
        Vendor::Kimi
    } else if m.contains("doubao") || m.contains("coze-") {
        Vendor::Doubao
    } else if m.contains("ernie") {
        Vendor::Ernie
    } else if m.starts_with("step-") || m.contains("stepfun") {
        Vendor::StepFun
    } else if m.contains("grok") {
        Vendor::Grok
    } else if m.contains("claude") {
        Vendor::Claude
    } else if m.contains("gemini") {
        Vendor::Gemini
    } else if m.starts_with("gpt")
        || m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
        || m.contains("codex")
    {
        Vendor::OpenAi
    } else {
        Vendor::Unknown
    }
}

const VER_MAX: (u32, u32) = (u32::MAX, u32::MAX);

/// Whether `model` matches a pool fragment (substring, case-insensitive).
fn contains(model: &str, frag: &str) -> bool {
    model.to_lowercase().contains(&frag.to_lowercase())
}

/// Exact pool: model contains any fragment → fixed level list.
fn pool_hit(model: &str, frags: &[&str]) -> bool {
    frags.iter().any(|f| contains(model, f))
}

/// Versioned pool: family prefix + version within [min, max] + optional
/// required/forbidden suffix fragments.
fn poolver_hit(model: &str, family: &str, min: (u32, u32), max: (u32, u32), suffix: &str) -> bool {
    let lower = model.to_lowercase();
    if !lower.contains(&family.to_lowercase()) {
        return false;
    }
    if !suffix.is_empty() && !lower.contains(&suffix.to_lowercase()) {
        return false;
    }
    match model_version(&lower) {
        Some(v) => v >= min && v <= max,
        None => false,
    }
}

/// 只认 `纯思考`（无法关闭思考）的模型：档位表里不能出现 `none`/`on`。
///
/// 【原厂参数】这些模型传关闭开关会直接报错：
/// - 智谱：GLM-5.4 / GLM-5.3 / GLM-5.3-FLASH 系列「不再支持关闭思考（API 请求中
///   thinking.type 传 disabled 将会报错）」。
/// - 阿里百炼：glm-5.4「传入 enable_thinking=false 会返回 invalid_parameter_error」。
/// - 混元 TokenHub：glm-5.4/5.3、kimi-k3、minimax-m2.7 为 enabled 且**不支持关闭**。
/// - 月之暗面：kimi-k2.7-code「type 仅支持 enabled，传入 disabled 会报错」。
/// - 阶跃星辰：无关闭参数，模型始终推理。
///
/// 公开给 dialect 层：报文层必须再挡一道，否则「从可关模型切到这类模型」时
/// 持久化的旧档位会把请求打成 400。
pub fn always_thinks(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    // GLM-5.4 / 5.3 / 5.3-FLASH / 5.3-FLASHX
    if m.contains("glm-5.4")
        || m.contains("glm-5-4")
        || m.contains("glm-5.3")
        || m.contains("glm-5-3")
    {
        return true;
    }
    // kimi-k2.7-code（两家部署都拒绝 disabled）
    if m.contains("kimi-k2.7-code") || m.contains("kimi-k2-7-code") {
        return true;
    }
    // Kimi K3 的官方 reasoning_effort 只有 low/high/max，始终推理。
    if m.contains("kimi-k3") || m.contains("kimi-k3-1") {
        return true;
    }
    // 阶跃星辰推理模型：文档无关闭思考的参数
    if m.starts_with("step-") || m.contains("stepfun/") {
        return true;
    }
    // xAI：只有 grok-4.3（含退役后重定向到它的 fast 系列）收 "none"。
    // grok-4.5/4.6/4.7 传 none 直接 400，且无法禁用推理。初代 grok-4、
    // grok-3-mini 与生图/语音模型不在此列：它们要么不支持该参数，要么
    // 档位表里本来就没有关闭项。
    if grok_cannot_disable(&m) {
        return true;
    }
    // 混元 hy4 系列：支持 high / no_think，**能**关闭，不在此列。
    false
}

/// grok-4.5 / 4.6 / 4.7（及更新的 4.x，4.20 除外）：推理无法关闭。
///
/// 【原厂参数 · docs.x.ai/developers/model-capabilities/text/reasoning】
/// 「Only grok-4.3 accepts "none"…On the other models reasoning cannot be
/// disabled, and a request with "none" returns a 400 error.」
fn grok_cannot_disable(model: &str) -> bool {
    // 4.20-multi-agent 的 effort 是智能体数量，词表里同样没有 none：
    // 漏掉它，用户选「关思考」就会发出一个 400。
    matches!(
        grok_family(model),
        GrokFamily::Reasoning { minor } if minor >= 5 && minor != 20
    ) || matches!(grok_family(model), GrokFamily::MultiAgent)
}

/// Grok 模型在思考控制上的家族。
///
/// 必须按家族而不是按「id 里有没有 grok-4」判断：`grok-4-fast-reasoning`、
/// `grok-4-1-fast-reasoning` 的 id 也含 `grok-4`，但它们是独立型号，退役后
/// 由官方重定向到 grok-4.3，词表与初代 `grok-4` / `grok-4-0709` 完全不同。
/// 用子串兜底会把这两边同时判错。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GrokFamily {
    /// grok-4.3 / 4.5 / 4.6 / 4.7 及以后的点分版本（4.20 除外）。
    Reasoning { minor: u32 },
    /// `grok-4.20-multi-agent`：effort 的语义是智能体数量，不是推理深度。
    MultiAgent,
    /// `grok-4.20-0309-reasoning` / `-non-reasoning`：官方词表里没有 effort。
    Fixed420,
    /// 2026-05-15 退役并重定向到 grok-4.3 的 fast 系列，词表与 4.3 相同。
    Redirected43,
    /// `grok-3-mini`：仅 low/high。`grok-3` 本体不支持该参数，不在此列。
    Mini3,
    /// 初代 grok-4、生图/语音/代码模型，以及任何官方没有给出词表的 id：
    /// 一个档都不给，三个协议都不发 reasoning_effort。
    Unsupported,
}

/// 从模型 id 识别 Grok 家族。
///
/// 点分版本（`grok-4.7`、`xai/grok-4.5-latest`）走 [`GrokFamily::Reasoning`]。
/// 没有次版本的 `grok-4` / `grok-4-0709` 是初代，返回
/// [`GrokFamily::Unsupported`]——它们不支持 reasoning_effort。
fn grok_family(model: &str) -> GrokFamily {
    let m = model.to_ascii_lowercase();
    if m.contains("imagine") || m.contains("grok-voice") || m.contains("grok-code") {
        return GrokFamily::Unsupported;
    }
    if m.contains("grok-4.20") || m.contains("grok-4-20") {
        return if m.contains("multi-agent") || m.contains("multiagent") {
            GrokFamily::MultiAgent
        } else {
            GrokFamily::Fixed420
        };
    }
    // 退役清单（docs.x.ai migration/may-15-retirement）：这些 slug 继续可解析，
    // 但服务端把推理版重定向到 grok-4.3/low、非推理版重定向到 grok-4.3/none。
    // 词表因此就是 4.3 的 none/low/medium，而不是「一个档都不给」。
    // `grok-4-1-fast` 必须先于 `grok-4-fast`：后者是前者的子串。
    if m.contains("grok-4-1-fast") || m.contains("grok-4-fast") {
        return GrokFamily::Redirected43;
    }
    if m.contains("grok-3-mini") {
        return GrokFamily::Mini3;
    }
    let Some(rest) = m.split("grok-").nth(1) else {
        return GrokFamily::Unsupported;
    };
    let ver = rest
        .split(|c: char| !c.is_ascii_digit() && c != '.')
        .next()
        .filter(|s| !s.is_empty());
    let Some(ver) = ver else {
        return GrokFamily::Unsupported;
    };
    let mut nums = ver.split('.');
    let Ok(major) = nums.next().unwrap_or("").parse::<u32>() else {
        return GrokFamily::Unsupported;
    };
    match nums.next() {
        Some(s) if !s.is_empty() => match s.parse::<u32>() {
            Ok(minor) if major == 4 => GrokFamily::Reasoning { minor },
            _ => GrokFamily::Unsupported,
        },
        // 没有次版本：初代 grok-4 / grok-4-0709，不支持该参数。
        _ => GrokFamily::Unsupported,
    }
}

/// 国内厂商的档位表。
///
/// 返回 `None` 表示这家厂商/这个模型没有「可区分的多档」可给——要么只有开关，
/// 要么模型不支持思考强度调节，此时调用方应隐藏整个选择器。
///
/// 每一条都标注了原厂文档出处。这些语义**没有任何一条能从协议推断出来**：它们
/// 都走 OpenAI chat 壳，但合法值互不相同（GLM-5.3 只收 low/high/max，混元 hy4 只收
/// high/no_think，豆包按模型各自折叠），把 OpenAI 的七值枚举原样透传就是 400 或
/// 静默降档——用户以为选了最强档，实际发出去的是被折叠掉的那一档。
fn domestic_ladder(model: &str) -> Option<Vec<&'static str>> {
    let m = model.to_ascii_lowercase();

    match vendor_of(&m) {
        // ── 阿里通义千问（百炼 / 千问AI平台）──────────────────────────────
        // 【原厂参数】qwen4-max / qwen4-35b-a3b（默认 high）：minimal/low→low，
        // medium/high→high，xhigh/max→xhigh，none 关闭思考。
        // → 真正可区分的是 none + low/high/xhigh 三档。
        Vendor::Qwen => {
            if m.contains("qwen4") || m.contains("qwen-4") {
                return Some(vec!["none", "low", "high", "xhigh"]);
            }
            // Qwen3.8 系列与 qwen3.6-flash（默认 xhigh）：minimal/low→low，
            // medium→medium，high/xhigh/max→xhigh，none 关闭思考。
            if m.contains("qwen3.8")
                || m.contains("qwen3-8")
                || m.contains("qwen3.6-flash")
                || m.contains("qwen3-6-flash")
            {
                return Some(vec!["none", "low", "medium", "xhigh"]);
            }
            // 其余 Qwen3.x / qwen-plus / qwen-flash：文档只给出 `enable_thinking`
            // 开关与 `thinking_budget`，没有档位枚举——给档位就是凭空捏造。
            // 只有开关的模型返回单元素 `on`，让用户至少能显式打开思考。
            Some(vec!["on"])
        }

        // ── 智谱 GLM ─────────────────────────────────────────────────
        // 【原厂参数 · docs.bigmodel.cn/cn/guide/capabilities/thinking】
        // GLM-5.4/5.3/5.3-FLASH/5.3-FLASHX：仅 max/high/low，其余输入**报错**，
        // 且不支持关闭思考（disabled 会报错）。
        Vendor::Glm => {
            if m.contains("glm-5.4")
                || m.contains("glm-5-4")
                || m.contains("glm-5.3")
                || m.contains("glm-5-3")
            {
                return Some(vec!["low", "high", "max"]);
            }
            // GLM-5.2：max/xhigh/high/medium/low/minimal/none，其中 none/minimal
            // 放弃思考，low/medium→high，xhigh→max → 可区分 none/high/max。
            if m.contains("glm-5.2") || m.contains("glm-5-2") {
                return Some(vec!["none", "high", "max"]);
            }
            // GLM-5.1/5/5-Turbo/4.7/4.6/4.5：只有 thinking.type 开关，
            // 不支持 reasoning_effort。
            Some(vec!["on"])
        }

        // ── 腾讯混元（TokenHub）───────────────────────────────────────
        // 【原厂参数 · cloud.tencent.com/document/product/1823/131208】
        // hy4-flash / hy4 / hy4-preview：high（默认）、no_think。
        // hy3：low、high（默认）、no_think。
        Vendor::Hunyuan => {
            if m.contains("hy4") || m.contains("hunyuan-4") {
                // 只有 high 与「不思考」两态可区分。
                return Some(vec!["none", "high"]);
            }
            if m.contains("hy3") || m.contains("hunyuan-3") {
                return Some(vec!["none", "low", "high"]);
            }
            // 老平台（hunyuan-turbos / hunyuan-t1）：OpenAI 兼容接口**没有任何
            // 思考参数**；t1 属始终思考的推理模型。给了也只是无效字段。
            None
        }

        // ── 月之暗面 Kimi ────────────────────────────────────────────
        // 【原厂参数 · platform.kimi.com/docs/guide/use-reasoning-effort】
        // K3 系列（kimi-k3 / kimi-k3.1-pro / -highspeed）：顶层 reasoning_effort
        // 仅 low/high/max，默认 max，且**始终推理**（无关闭开关）。
        Vendor::Kimi => {
            if m.contains("kimi-k3") || m.contains("kimi-k3.1") {
                return Some(vec!["low", "high", "max"]);
            }
            // kimi-k2.6：只有 thinking.type 开关 + keep（保留式思考），无强度档。
            // kimi-k2.7-code：仅支持 enabled（disabled 报错），无强度档。
            if always_thinks(&m) {
                return None;
            }
            Some(vec!["on"])
        }

        // ── 火山方舟 豆包 ────────────────────────────────────────────
        // 【原厂参数 · ark.volcengine.com/docs/deep-thinking】Chat API 用
        // reasoning_effort，取值 none/minimal/low/medium/high/xhigh/max（+ultra），
        // **按模型各自折叠**（见下）。Responses 用 reasoning.effort，
        // Messages 用 output_config.effort。
        Vendor::Doubao => {
            // doubao-seed-evolving / seed-2-2-turbo / coze-2-2-turbo（默认 high）：
            // minimal→关闭思考，medium→high，xhigh/ultra→max。
            if m.contains("seed-evolving")
                || m.contains("seed-2-2")
                || m.contains("seed-2-2-turbo")
                || m.contains("coze-2-2")
            {
                return Some(vec!["none", "low", "high", "max"]);
            }
            // doubao-seed-2-1-* / seed-2-0-*（默认 high / medium）：
            // minimal→关闭思考，none→minimal，xhigh/max/ultra→high。
            if m.contains("seed-2-1") || m.contains("seed-2-0") || m.contains("seed-character") {
                return Some(vec!["none", "low", "medium", "high"]);
            }
            // 认不出具体型号的豆包：协议档位全收，由服务端按模型折叠。
            Some(vec!["none", "low", "medium", "high", "xhigh", "max"])
        }

        // ── 百度文心（千帆）───────────────────────────────────────────
        // 【原厂参数 · cloud.baidu.com/doc/qianfan-docs/s/Wm95lyynv】
        // ERNIE 系列的思考控制是 `enable_thinking`（默认 false；仅
        // ernie-5.0-thinking-preview 默认 true），**不在** reasoning_effort 的支持
        // 清单里（该清单只有 gpt-oss-120b/20b）。
        Vendor::Ernie => {
            if m.contains("ernie-5.0-thinking") || m.contains("ernie-5-0-thinking") {
                // 仅思考模式生效的 preview：不能关闭，档位也不可调。
                return None;
            }
            Some(vec!["on"])
        }

        // ── 阶跃星辰 ────────────────────────────────────────────────
        // 【原厂参数 · platform.stepfun.com/docs/zh/guides/developer/reasoning】
        // step-5：low/medium/high/xhigh/max；step-5-preview 与 step-3.7-flash：
        // low/medium/high；step-3.5-flash：low/high。无关闭思考的参数。
        Vendor::StepFun => {
            if m.contains("step-5") && !m.contains("preview") {
                return Some(vec!["low", "medium", "high", "xhigh", "max"]);
            }
            if m.contains("step-3.5") || m.contains("step-3-5") {
                return Some(vec!["low", "high"]);
            }
            // step-5-preview / step-3.7-flash
            Some(vec!["low", "medium", "high"])
        }

        // ── xAI Grok ────────────────────────────────────────────────
        // 【原厂参数 · docs.x.ai/developers/model-capabilities/text/reasoning】
        // grok-4.7 / 4.6：low/medium/high（默认）/xhigh，无法禁用。
        // grok-4.5：low/medium/high（默认），xhigh 会被当成 high。
        // grok-4.3：none（默认之外唯一能关推理的）/low（默认）/medium。
        // grok-4.20-multi-agent：low/medium/high/xhigh（语义是智能体数量，
        // 仅该变体；同系列的 reasoning / non-reasoning 变体没有这个参数）。
        // grok-3-mini：仅 low/high。
        // grok-4 初代、grok-3、生图/语音模型**不支持** reasoning_effort（传了报错）。
        //
        // 两头都曾被子串兜底误伤：`contains("grok-4")` 先把 grok-4.6/4.7 判成
        // 「一个档都不给」；改成按版本解析后，兜底又把 grok-3 / 生图模型当成
        // grok-3-mini。两边都只能按家族白名单给档。
        Vendor::Grok => grok_ladder(&m),

        _ => None,
    }
}

/// xAI 的档位表。抽出函数是因为 `chat_wire` 必须按同一张表折叠，两处各写
/// 一份就会再次出现「下拉里能选、发出去是另一个字面量」。
///
/// `None` = 这个型号确认不支持该参数。调用方据此隐藏整个选择器，而不是
/// 给一排发出去就是 400 的档位。
fn grok_ladder(model: &str) -> Option<Vec<&'static str>> {
    match grok_family(model) {
        // 4.6 起才有 xhigh；4.5 收到 xhigh 会被静默当成 high，不给这一档。
        GrokFamily::Reasoning { minor } if minor >= 6 && minor != 20 => {
            Some(vec!["low", "medium", "high", "xhigh"])
        }
        GrokFamily::Reasoning { minor: 5 } => Some(vec!["low", "medium", "high"]),
        // 唯一能关推理的型号，默认是 low 而不是 high。退役后重定向到
        // grok-4.3 的 fast 系列共用这张表。
        GrokFamily::Reasoning { minor: 3 } | GrokFamily::Redirected43 => {
            Some(vec!["none", "low", "medium"])
        }
        // 多智能体变体：effort 控制的是智能体数量（4 或 16），不是推理深度。
        GrokFamily::MultiAgent => Some(vec!["low", "medium", "high", "xhigh"]),
        // grok-3-mini：官方只收 low/high。
        GrokFamily::Mini3 => Some(vec!["low", "high"]),
        // 4.4 / 4.2 这类官方词表里没有的点分版本、4.20 的非多智能体变体、
        // 初代 grok-4、grok-3、生图/语音模型：不给档。
        GrokFamily::Reasoning { .. } | GrokFamily::Fixed420 | GrokFamily::Unsupported => None,
    }
}

/// 一个厂商在**某个协议**上要发的思考控制字段。
///
/// 三种协议各自有不同的字段名，但语义是同一个三元组：开/关怎么表达、强度字面量
/// 是什么。把它抽成结构体，是为了让「档位表」与「报文」共用同一份厂商知识——
/// 档位表说 `max` 可选，报文就必须真的能发出 `max`，两者不可能各自写对。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct VendorWire {
    /// OpenAI chat 的 `enable_thinking`（百炼 / 千帆的扩展字段）。
    pub enable_thinking: Option<bool>,
    /// `thinking.type`（chat 与 Anthropic 兼容接口共用）。
    pub thinking_type: Option<&'static str>,
    /// 强度字面量：chat 的 `reasoning_effort`、Responses 的 `reasoning.effort`、
    /// Anthropic 的 `output_config.effort`。
    pub effort: Option<&'static str>,
}

impl VendorWire {
    fn off() -> Self {
        VendorWire {
            enable_thinking: None,
            thinking_type: Some("disabled"),
            effort: None,
        }
    }
    fn on() -> Self {
        VendorWire {
            enable_thinking: None,
            thinking_type: Some("enabled"),
            effort: None,
        }
    }
    fn effort(e: &'static str) -> Self {
        VendorWire {
            enable_thinking: None,
            thinking_type: None,
            effort: Some(e),
        }
    }
}

/// 档位是否为「关闭思考」。
fn is_off(level: &str) -> bool {
    level.eq_ignore_ascii_case("none")
}

/// 档位是否为「仅打开思考、不指定强度」。
fn is_on_only(level: &str) -> bool {
    level.eq_ignore_ascii_case("on")
}

/// 该厂商是否由本模块接管报文（chat 协议）。
pub fn is_domestic(model: &str) -> bool {
    matches!(
        vendor_of(model),
        Vendor::Qwen
            | Vendor::Glm
            | Vendor::Hunyuan
            | Vendor::Kimi
            | Vendor::Doubao
            | Vendor::StepFun
    )
}

/// OpenAI chat 协议上该模型该档位要发的字段。
///
/// `None` = 这个模型不归本函数管（OpenAI / Claude / Gemini / DeepSeek / MiniMax /
/// 未知厂商），调用方保持既有行为。
pub fn chat_wire(model: &str, level: &str) -> Option<VendorWire> {
    let m = model.to_ascii_lowercase();
    let lv = level.to_ascii_lowercase();
    match vendor_of(&m) {
        // 【原厂参数 · help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions】
        // qwen4-max / qwen4-35b-a3b（默认 high）：minimal/low→low，medium/high→high，
        // xhigh/max→xhigh，none 关闭思考。
        // Qwen3.8 系列与 qwen3.6-flash（默认 xhigh）：minimal/low→low，medium→medium，
        // high/xhigh/max→xhigh，none 关闭思考。「设置上述可选值以外的值将会报错」。
        Vendor::Qwen => {
            let folded = if m.contains("qwen4") || m.contains("qwen-4") {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" | "high" => Some("high"),
                    "xhigh" | "max" => Some("xhigh"),
                    _ => None,
                }
            } else if m.contains("qwen3.8")
                || m.contains("qwen3-8")
                || m.contains("qwen3.6-flash")
                || m.contains("qwen3-6-flash")
            {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" => Some("medium"),
                    "high" | "xhigh" | "max" => Some("xhigh"),
                    _ => None,
                }
            } else {
                None
            };
            Some(match folded {
                // `enable_thinking` 是百炼的扩展开关；档位与它同发时以档位为准
                // （官方 FAQ：同时传 reasoning_effort=none 与 enable_thinking=false
                // 返回 200 且无思考内容）。
                Some(e) => VendorWire {
                    enable_thinking: Some(true),
                    thinking_type: None,
                    effort: Some(e),
                },
                None if is_off(&lv) => VendorWire {
                    enable_thinking: Some(false),
                    ..VendorWire::default()
                },
                None if is_on_only(&lv) => VendorWire {
                    enable_thinking: Some(true),
                    ..VendorWire::default()
                },
                None => VendorWire::default(),
            })
        }

        // 【原厂参数 · docs.bigmodel.cn/cn/guide/capabilities/thinking】
        // GLM-5.4/5.3/5.3-FLASH/5.3-FLASHX：仅 max/high/low，「其余输入将报错」，
        // 且 thinking.type 传 disabled 会报错 → 永不关思考。
        // GLM-5.2：none/minimal 放弃思考，low/medium→high，xhigh→max。
        // GLM-5.1/5/5-Turbo/4.7/4.6/4.5：不支持 reasoning_effort，只有 thinking.type。
        Vendor::Glm => {
            if m.contains("glm-5.4")
                || m.contains("glm-5-4")
                || m.contains("glm-5.3")
                || m.contains("glm-5-3")
            {
                let e = match lv.as_str() {
                    "minimal" | "low" => "low",
                    "medium" | "high" => "high",
                    "xhigh" | "max" => "max",
                    // none/on：这类模型不能关思考，省略字段让默认（max）生效，
                    // 而不是发一个必被 400 的 disabled。
                    _ => return Some(VendorWire::default()),
                };
                return Some(VendorWire {
                    enable_thinking: None,
                    thinking_type: Some("enabled"),
                    effort: Some(e),
                });
            }
            if m.contains("glm-5.2") || m.contains("glm-5-2") {
                return Some(match lv.as_str() {
                    "none" | "minimal" => VendorWire::off(),
                    "low" | "medium" | "high" => VendorWire {
                        thinking_type: Some("enabled"),
                        effort: Some("high"),
                        ..VendorWire::default()
                    },
                    "xhigh" | "max" => VendorWire {
                        thinking_type: Some("enabled"),
                        effort: Some("max"),
                        ..VendorWire::default()
                    },
                    _ => VendorWire::default(),
                });
            }
            Some(if is_off(&lv) {
                VendorWire::off()
            } else if is_on_only(&lv) {
                VendorWire::on()
            } else {
                VendorWire::default()
            })
        }

        // 【原厂参数 · cloud.tencent.com/document/product/1823/131208】
        // hy4-flash / hy4 / hy4-preview：high（默认）、no_think。
        // hy3：low、high（默认）、no_think。
        // 老平台（hunyuan-turbos / hunyuan-t1）的 OpenAI 兼容接口没有任何思考参数。
        Vendor::Hunyuan => {
            let e = if m.contains("hy4") || m.contains("hunyuan-4") {
                match lv.as_str() {
                    "none" => Some("no_think"),
                    "minimal" | "low" | "medium" | "high" | "xhigh" | "max" => Some("high"),
                    _ => None,
                }
            } else if m.contains("hy3") || m.contains("hunyuan-3") {
                match lv.as_str() {
                    "none" => Some("no_think"),
                    "minimal" | "low" => Some("low"),
                    "medium" | "high" | "xhigh" | "max" => Some("high"),
                    _ => None,
                }
            } else {
                // 老平台：不发任何字段（发了也不生效）。
                return Some(VendorWire::default());
            };
            Some(match e {
                Some(e) => VendorWire::effort(e),
                None => VendorWire::default(),
            })
        }

        // 【原厂参数 · platform.kimi.com/docs/guide/use-reasoning-effort】
        // K3 系列：顶层 reasoning_effort 仅 low/high/max，默认 max，始终推理。
        // kimi-k2.6：thinking.type enabled/disabled；kimi-k2.7-code：仅 enabled。
        Vendor::Kimi => {
            if m.contains("kimi-k3") {
                let e = match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" | "high" => Some("high"),
                    "xhigh" | "max" => Some("max"),
                    _ => None,
                };
                return Some(match e {
                    Some(e) => VendorWire::effort(e),
                    None => VendorWire::default(),
                });
            }
            Some(if always_thinks(&m) {
                VendorWire::default()
            } else if is_off(&lv) {
                VendorWire::off()
            } else if is_on_only(&lv) {
                VendorWire::on()
            } else {
                VendorWire::default()
            })
        }

        // 【原厂参数 · ark.volcengine.com/docs/deep-thinking】
        // thinking.type + reasoning_effort；「thinking.type 取值为 disabled：
        // reasoning_effort 仅支持取值 minimal，其他取值会报错」。
        Vendor::Doubao => {
            if is_off(&lv) {
                return Some(VendorWire {
                    enable_thinking: None,
                    thinking_type: Some("disabled"),
                    effort: Some("minimal"),
                });
            }
            let e = if m.contains("seed-evolving")
                || m.contains("seed-2-2")
                || m.contains("coze-2-2")
            {
                // 传入 medium→high，xhigh/ultra→max
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" | "high" => Some("high"),
                    "xhigh" | "max" | "ultra" => Some("max"),
                    _ => None,
                }
            } else if m.contains("seed-2-1")
                || m.contains("seed-2-0")
                || m.contains("seed-character")
            {
                // 传入 xhigh/max/ultra→high
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" => Some("medium"),
                    "high" | "xhigh" | "max" | "ultra" => Some("high"),
                    _ => None,
                }
            } else {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" => Some("medium"),
                    "high" => Some("high"),
                    "xhigh" => Some("xhigh"),
                    "max" | "ultra" => Some("max"),
                    _ => None,
                }
            };
            Some(match e {
                Some(e) => VendorWire {
                    enable_thinking: None,
                    thinking_type: Some("enabled"),
                    effort: Some(e),
                },
                None => VendorWire::default(),
            })
        }

        // 【原厂参数 · platform.stepfun.com/docs/zh/guides/developer/reasoning】
        // step-5：low/medium/high/xhigh/max；step-5-preview / step-3.7-flash：
        // low/medium/high；step-3.5-flash：low/high。无关闭思考的参数。
        Vendor::StepFun => {
            let e = if m.contains("step-5") && !m.contains("preview") {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" => Some("medium"),
                    "high" => Some("high"),
                    "xhigh" => Some("xhigh"),
                    "max" => Some("max"),
                    _ => None,
                }
            } else if m.contains("step-3.5") || m.contains("step-3-5") {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" | "high" | "xhigh" | "max" => Some("high"),
                    _ => None,
                }
            } else {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" => Some("medium"),
                    "high" | "xhigh" | "max" => Some("high"),
                    _ => None,
                }
            };
            Some(match e {
                Some(e) => VendorWire::effort(e),
                None => VendorWire::default(),
            })
        }

        // 【原厂参数 · cloud.baidu.com/doc/qianfan-api/s/3m7of64lb】
        // ERNIE 走 `enable_thinking`（默认 false）；`reasoning_effort` 的支持清单里
        // 只有 gpt-oss-120b/20b，不含 ERNIE——发 effort 是不生效的未知语义。
        // ernie-5.0-thinking-preview 属仅思考模式：传 false 也不生效，故什么都不发。
        Vendor::Ernie => {
            if m.contains("ernie-5.0-thinking") || m.contains("ernie-5-0-thinking") {
                return Some(VendorWire::default());
            }
            Some(if is_off(&lv) {
                VendorWire {
                    enable_thinking: Some(false),
                    ..VendorWire::default()
                }
            } else if is_on_only(&lv) {
                VendorWire {
                    enable_thinking: Some(true),
                    ..VendorWire::default()
                }
            } else {
                VendorWire::default()
            })
        }

        // 【原厂参数 · docs.x.ai/developers/model-capabilities/text/reasoning】
        // grok-4.7/4.6：low/medium/high/xhigh；grok-4.5：low/medium/high
        // （xhigh 被当成 high）；grok-4.3：none/low/medium；grok-4.20：
        // low/medium/high/xhigh。初代 grok-4 不支持该参数，什么都不发。
        // 4.5 及以上传 none 是 400，所以关思考的请求在这些型号上被丢弃。
        Vendor::Grok => Some(match grok_effort(&m, &lv) {
            Some(e) => VendorWire::effort(e),
            None => VendorWire::default(),
        }),

        _ => None,
    }
}

/// 把一个档位折成 Grok 该型号真正接受的 `reasoning_effort` 字面量。
///
/// `None` = 这个型号不该发该字段（词表里没有它，或不支持的关闭请求）。
/// 必须与 [`grok_ladder`] 用同一个家族判定，否则又会出现「下拉里能选、
/// 发出去是另一个字面量」或「下拉里没有、报文却发出去」。
fn grok_effort(model: &str, level: &str) -> Option<&'static str> {
    match grok_family(model) {
        GrokFamily::MultiAgent => match level {
            "minimal" | "low" => Some("low"),
            "medium" => Some("medium"),
            "high" => Some("high"),
            "xhigh" | "max" => Some("xhigh"),
            _ => None,
        },
        GrokFamily::Reasoning { minor } if minor >= 6 && minor != 20 => match level {
            "minimal" | "low" => Some("low"),
            "medium" => Some("medium"),
            "high" => Some("high"),
            "xhigh" | "max" => Some("xhigh"),
            // none：这类模型无法关闭推理，发了就是 400。
            _ => None,
        },
        GrokFamily::Reasoning { minor: 5 } => match level {
            "minimal" | "low" => Some("low"),
            "medium" => Some("medium"),
            // 官方：4.5 收到 xhigh 会被当成 high，这里直接发 high。
            "high" | "xhigh" | "max" => Some("high"),
            _ => None,
        },
        GrokFamily::Reasoning { minor: 3 } | GrokFamily::Redirected43 => match level {
            "none" => Some("none"),
            "minimal" | "low" => Some("low"),
            "medium" | "high" | "xhigh" | "max" => Some("medium"),
            _ => None,
        },
        // grok-3-mini：只有 low/high。
        GrokFamily::Mini3 => match level {
            "minimal" | "low" => Some("low"),
            "medium" | "high" | "xhigh" | "max" => Some("high"),
            _ => None,
        },
        // 没有官方词表的型号：什么都不发。发了在 xAI 上就是 400。
        GrokFamily::Reasoning { .. } | GrokFamily::Fixed420 | GrokFamily::Unsupported => None,
    }
}
/// Responses 协议上该模型该档位的 `reasoning.effort`。
///
/// `None` = 不发该字段。官方文档明确「关闭思考」在 Responses 上用 `none`
/// （混元另收 `no_think`），因此这里统一折叠成 `none`。
pub fn responses_effort(model: &str, level: &str) -> Option<&'static str> {
    let m = model.to_ascii_lowercase();
    let lv = level.to_ascii_lowercase();
    // Qwen 的 Responses 与 chat 共用同一套档位映射（官方：建议改用 reasoning.effort）。
    let w = chat_wire(&m, &lv)?;
    if is_off(&lv) {
        // 仅思考模型不能关：省略而不是发 none（GLM-5.3/5.4、grok-4.7 会报错）。
        if always_thinks(&m) {
            return None;
        }
        // chat 报文没有任何关闭字段，说明这个型号根本不收思考控制
        // （初代 grok-4、grok-3、生图模型、老混元平台）。这里不能再发明一个
        // `none`：Responses 上那就是一次 400。
        let can_off = w.enable_thinking == Some(false)
            || w.thinking_type == Some("disabled")
            || w.effort == Some("none")
            || w.effort == Some("no_think");
        return can_off.then_some("none");
    }
    if is_on_only(&lv) {
        // 只有开关的模型在 Responses 上没有 effort 可发。
        return None;
    }
    match vendor_of(&m) {
        // 混元 Responses 用 `none` / `no_think` 关闭推理，档位沿用模型级词表。
        Vendor::Hunyuan => w.effort.map(|e| if e == "no_think" { "none" } else { e }),
        // 豆包 Responses 档位表无 ultra（chat_wire 已折叠）。
        _ => w.effort,
    }
}

/// Anthropic 兼容接口上该模型该档位要发的字段。
///
/// `None` = 该厂商的 Anthropic 兼容端点没有公开的思考字段（文心），调用方
/// 什么都不能发——凭空发 `budget_tokens` 正是 MiniMax 那起报障的形态。
/// Grok 的 Messages 端点收 `output_config.effort`，由下面的分支决定发不发。
pub fn anthropic_wire(model: &str, level: &str) -> Option<VendorWire> {
    let m = model.to_ascii_lowercase();
    let lv = level.to_ascii_lowercase();
    match vendor_of(&m) {
        // 【原厂参数 · help.aliyun.com/zh/model-studio/anthropic-api-messages】
        // thinking.type（enabled/disabled，必填）+ output_config.effort；
        // qwen4-max：low/high（默认）/xhigh，medium→high、max→xhigh；
        // qwen3.8-max/flash：low/medium/xhigh（默认 xhigh）。
        Vendor::Qwen => {
            let e = if m.contains("qwen4") || m.contains("qwen-4") {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" | "high" => Some("high"),
                    "xhigh" | "max" => Some("xhigh"),
                    _ => None,
                }
            } else {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" => Some("medium"),
                    "high" | "xhigh" | "max" => Some("xhigh"),
                    _ => None,
                }
            };
            Some(match e {
                Some(e) => VendorWire {
                    thinking_type: Some("enabled"),
                    effort: Some(e),
                    ..VendorWire::default()
                },
                None if is_off(&lv) => VendorWire::off(),
                None if is_on_only(&lv) => VendorWire::on(),
                None => VendorWire::default(),
            })
        }

        // 【原厂参数 · cloud.tencent.com/document/product/1823/135874】
        // thinking.type（enabled/disabled/adaptive）+ output_config.effort。
        Vendor::Hunyuan => {
            if !(m.contains("hy4")
                || m.contains("hy3")
                || m.contains("hunyuan-4")
                || m.contains("hunyuan-3"))
            {
                return Some(VendorWire::default());
            }
            let e = if m.contains("hy4") || m.contains("hunyuan-4") {
                match lv.as_str() {
                    "minimal" | "low" | "medium" | "high" | "xhigh" | "max" => Some("high"),
                    _ => None,
                }
            } else {
                match lv.as_str() {
                    "minimal" | "low" => Some("low"),
                    "medium" | "high" | "xhigh" | "max" => Some("high"),
                    _ => None,
                }
            };
            Some(match e {
                Some(e) => VendorWire {
                    thinking_type: Some("enabled"),
                    effort: Some(e),
                    ..VendorWire::default()
                },
                None if is_off(&lv) => VendorWire::off(),
                None => VendorWire::default(),
            })
        }

        // 【原厂参数 · ark.volcengine.com/docs/messages-api】thinking.type
        // （enabled/disabled/adaptive）+ output_config.effort；disabled 时 effort
        // 只允许 minimal。
        Vendor::Doubao => {
            if is_off(&lv) {
                return Some(VendorWire {
                    thinking_type: Some("disabled"),
                    effort: Some("minimal"),
                    ..VendorWire::default()
                });
            }
            let w = chat_wire(&m, &lv)?;
            Some(VendorWire {
                thinking_type: Some("enabled"),
                effort: w.effort,
                ..VendorWire::default()
            })
        }

        // 【原厂参数 · platform.kimi.com/docs/api/messages】Messages API 的请求
        // schema 里**没有** thinking 字段，只有 output_config.effort（low/high/max）。
        Vendor::Kimi => {
            if !m.contains("kimi-k3") {
                return Some(VendorWire::default());
            }
            let e = match lv.as_str() {
                "minimal" | "low" => Some("low"),
                "medium" | "high" => Some("high"),
                "xhigh" | "max" => Some("max"),
                _ => None,
            };
            Some(match e {
                Some(e) => VendorWire::effort(e),
                None => VendorWire::default(),
            })
        }

        // 【原厂参数 · docs.bigmodel.cn/cn/coding-plan/latest-model】Claude Code 走
        // Anthropic 协议时用 thinking.type + output_config.effort。
        Vendor::Glm => {
            let w = chat_wire(&m, &lv)?;
            Some(VendorWire {
                enable_thinking: None,
                ..w
            })
        }

        // 【原厂参数 · platform.stepfun.com/docs/zh/api-reference/chat/messages-create】
        // Messages API 用 output_config.effort。
        Vendor::StepFun => {
            let w = chat_wire(&m, &lv)?;
            Some(VendorWire {
                enable_thinking: None,
                thinking_type: None,
                effort: w.effort,
            })
        }

        // 【原厂参数 · docs.x.ai/developers/model-capabilities/text/reasoning】
        // Messages 端点用 output_config.effort，词表与 chat 的 reasoning_effort
        // 相同。初代 grok-4 与「无法关闭却收到 none」都落到空 wire。
        Vendor::Grok => {
            let w = chat_wire(&m, &lv)?;
            Some(VendorWire {
                enable_thinking: None,
                thinking_type: None,
                effort: w.effort,
            })
        }

        _ => None,
    }
}

/// Gemini 的思考控制：Gemini 3 及更高用**枚举** `thinkingLevel`，2.5 及更早用
/// **数值** `thinkingBudget`。
///
/// 【原厂参数 · docs.cloud.google.com/vertex-ai/generative-ai/docs/thinking】
/// 「Gemini 3 models use the thinking_level parameter…For Gemini 2.5 and earlier
/// models, configure thinking using the thinking_budget parameter.」
/// 此前内核对所有 Gemini 一律发 `thinkingBudget`，在 Gemini 3 上等于把用户选的
/// 档位交给 Google 内部二次映射，拿不到精确控制。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GeminiThinking {
    /// `thinkingConfig.thinkingLevel`（Gemini 3+）。
    Level(&'static str),
    /// `thinkingConfig.thinkingBudget`（Gemini 2.5 及更早）。
    Budget(i64),
}

fn is_gemini_xhigh_model(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    m.contains("gemini-4-neon") || m.contains("gemini-4-hydrogen")
}

pub fn gemini_thinking(model: &str, level: &str) -> Option<GeminiThinking> {
    let m = model.to_ascii_lowercase();
    if !m.contains("gemini") && !m.contains("nano-banana") {
        return None;
    }
    let v = id_version(&m);
    let lv = level.to_ascii_lowercase();
    if m.contains("nano-banana-3") || m.contains("nano-banana-2.1") {
        let lvl = match lv.as_str() {
            "minimal" | "none" => "MINIMAL",
            "medium" => "MEDIUM",
            _ => "HIGH",
        };
        return Some(GeminiThinking::Level(lvl));
    }
    if m.contains("gemini-robotics-er-2") {
        // Robotics ER 2/2 Streaming are Gemini 3-generation models even though
        // their model id ends in `-2`; the suffix is a product generation, not
        // the Gemini API thinking-budget version.
        let lvl = match lv.as_str() {
            "none" | "minimal" => "MINIMAL",
            "low" => "LOW",
            "medium" => "MEDIUM",
            "high" | "xhigh" | "max" => "HIGH",
            _ => return None,
        };
        return Some(GeminiThinking::Level(lvl));
    }
    // 【无版本号别名 · gemini-helium】id 里没有任何数字段，`id_version` 返回 `None`，
    // 于是此前整条链路都认不出它：`gemini_thinking` 直接 `None`（报文层一个思考字段
    // 都不发），`selectable_codes` 落到末尾兜底返回空表（UI 整个隐藏档位选择器）。
    //
    // 它是 Gemini 4 家族里唯一**五档全开**（含 MINIMAL）的型号，与 admin 上游
    // relaykit 的能力表口径一致（`geminiCapabilitiesFor` 把 `gemini-helium` 归为
    // thinkingLevel，`geminiLevelForEffort` 对 minimal/low/medium/high 原样保留、
    // xhigh/max → xhigh）。
    if m.contains("gemini-helium") {
        let lvl = match lv.as_str() {
            "none" | "minimal" => "MINIMAL",
            "low" => "LOW",
            "medium" => "MEDIUM",
            "high" => "HIGH",
            "xhigh" | "max" => "XHIGH",
            _ => return None,
        };
        return Some(GeminiThinking::Level(lvl));
    }
    let Some((major, _)) = v else {
        // 未知/无版本别名不能猜是旧版预算协议；不发思考字段比发错字段安全。
        return None;
    };
    if major < 3 {
        // 2.5 及更早：数值预算。Gemini 2.5 Pro 不允许关闭思考；Flash/Lite
        // 才接受 budget=0。为兼容模型切换时遗留的 none，Pro 降到最小合法预算。
        let budget = match lv.as_str() {
            "none" if m.contains("pro") => 128,
            "none" => 0,
            "minimal" => 128,
            "low" => 1024,
            "medium" => 4096,
            "high" => 16384,
            "xhigh" | "max" => 32768,
            _ => -1,
        };
        return Some(GeminiThinking::Budget(budget));
    }

    // Gemini 3+：枚举。图片模型和 Pro 各有自己的枚举子集。
    if m.contains("nano-banana-3") || m.contains("nano-banana-2.1") {
        let lvl = match lv.as_str() {
            "minimal" | "none" => "MINIMAL",
            "medium" => "MEDIUM",
            _ => "HIGH",
        };
        return Some(GeminiThinking::Level(lvl));
    }
    if m.contains("gemini-3.5-flash-image") {
        let lvl = match lv.as_str() {
            "minimal" | "none" => "MINIMAL",
            "medium" => "MEDIUM",
            _ => "HIGH",
        };
        return Some(GeminiThinking::Level(lvl));
    }
    if m.contains("gemini-3.5-flash")
        || m.contains("gemini-3.1-flash-lite")
        || m.contains("gemini-3-flash")
    {
        let lvl = match lv.as_str() {
            "none" | "minimal" => "MINIMAL",
            "low" => "LOW",
            "medium" => "MEDIUM",
            "high" | "xhigh" | "max" => "HIGH",
            _ => return None,
        };
        return Some(GeminiThinking::Level(lvl));
    }
    if m.contains("gemini-3-pro-image") {
        // 该模型始终固定 HIGH，连 LOW 都不接受。
        return Some(GeminiThinking::Level("HIGH"));
    }
    if m.contains("gemini-3.1-flash-image") || m.contains("gemini-3.1-flash-lite-image") {
        let lvl = match lv.as_str() {
            "high" | "xhigh" | "max" => "HIGH",
            _ => "MINIMAL",
        };
        return Some(GeminiThinking::Level(lvl));
    }
    if m.contains("gemini-3-pro") && !m.contains("gemini-3.1-pro") {
        // Gemini 3 Pro 支持 LOW/HIGH，不接受 MINIMAL/MEDIUM。
        let lvl = match lv.as_str() {
            "high" | "xhigh" | "max" => "HIGH",
            _ => "LOW",
        };
        return Some(GeminiThinking::Level(lvl));
    }

    // Gemini 4 Carbon/Argon 和 Gemini 3.8/3.7 Flash 的最小档是 LOW；Gemini 4
    // Neon/Hydrogen 支持 XHIGH。MINIMAL 在这些型号上降到合法 LOW，而不是 400。
    let minimal_is_supported = major == 3
        && !m.contains("gemini-3.8")
        && !m.contains("gemini-3.7")
        && !m.contains("gemini-3.1-pro");
    let supports_xhigh = is_gemini_xhigh_model(&m);
    let lvl = match lv.as_str() {
        "none" | "minimal" if minimal_is_supported => "MINIMAL",
        "none" | "minimal" | "low" => "LOW",
        "medium" => "MEDIUM",
        "high" => "HIGH",
        "xhigh" | "max" => {
            if supports_xhigh {
                "XHIGH"
            } else {
                "HIGH"
            }
        }
        _ => return None,
    };
    Some(GeminiThinking::Level(lvl))
}

/// Selectable thinking level codes for a model configuration.
///
/// Returns an empty list when the model has no distinguishable levels
/// (non-reasoning interfaces or toggle-only shapes); the frontend hides the
/// whole selector in that case.
pub fn selectable_codes(standard: &str, model: &str) -> Vec<String> {
    let std = standard.to_lowercase();
    let m = model.to_lowercase();

    // ── DeepSeek / MiniMax（必须先于所有家族兜底）──
    //
    // 这两家走的是**别的厂商的协议壳**：MiniMax 走 Anthropic Messages、DeepSeek
    // 走 OpenAI chat/Responses，所以它们必然命中下面的 `std.contains("anthropic")`
    // / openai 兜底。按 protocol 家族判档位对它们一律是错的，必须按模型名先拦下来。

    // 【原厂参数 · api-docs.deepseek.com/guides/thinking_mode】DeepSeek 的 effort
    // 只有 `none/low/high/max`：`none` 关思考，其余三档可区分，默认 high。官方映射表
    // 把 minimal→low、medium/xhigh→high、ultra→max 折叠掉，所以这些档位在 DeepSeek
    // 上**不可区分**，给了也只是让用户选到一个和 high 完全等价的东西。
    //
    // 此前没有 DeepSeek 分支，`deepseek-*` 掉进末尾的 openai 兜底
    // `["low","medium","high"]`——用户在下拉里能选到的最高档就是 high，选了「最高」
    // 发出去的也是 high，max 这一档根本没有出现在选项里。
    if contains(&m, "deepseek") {
        return codes(&["none", "low", "high", "max"]);
    }

    // 【原厂参数 · platform.minimax.io/docs/api-reference/text-anthropic-api】
    // MiniMax-M4 / M4-Highspeed / M3.1-Flash 通过 `output_config.effort` 调节思考
    // 深度，档位 low/medium/high/xhigh/max，**省略时默认就是 max**；不支持 `none`
    // （M4 收到 `thinking.type="disabled"` 会 2013 报错）。MiniMax-M3 不支持调节
    // 思考深度、忽略 `output_config.effort`，因此不给档位。
    //
    // 此前没有分支，`minimax-*` 落到 `std.contains("anthropic")` 的五档兜底——但
    // DeepSeek/MiniMax 走 anthropic 协议壳不等于它们认 Anthropic 的档位语义。
    if pool_hit(
        &m,
        &["minimax-m4", "minimax-m3.1-flash", "minimax-m3-1-flash"],
    ) {
        return codes(&["low", "medium", "high", "xhigh", "max"]);
    }
    if contains(&m, "minimax-m3") {
        // M3 ignores output_config.effort entirely: no distinguishable levels.
        return Vec::new();
    }

    // ── 其余按厂商定档的模型（必须先于所有家族兜底）──
    //
    // Qwen / GLM / 混元 / Kimi / 豆包 / 文心 / 阶跃 / Grok 全都走 OpenAI chat
    // 壳，所以它们必然掉进末尾的 `std.contains("openai")` 三档兜底——最高只能选到
    // high。GLM-5.4 的原厂最高档是 `max`（只收 low/high/max，其余报错），豆包
    // seed-2-2 的最高档是 `max`，阶跃 step-5 是 `max`；三档兜底等于把「最高档」
    // 永远锁死在 high，正是 DeepSeek 那起报障的同一个根因。
    //
    // 返回 `None` 的厂商（老混元平台、仅思考且无档位的模型）不在此列：它们本来就
    // 没有可调档位，交给下面的家族兜底只会给出无效选项。
    if let Some(ladder) = domestic_ladder(&m) {
        // 仅思考模型（传关闭开关会报错）必须把 `none`/`on` 从档位表里剔除——否则用户
        // 选「关思考」得到的是一次 400。
        let filtered: Vec<&'static str> = if always_thinks(&m) {
            ladder
                .into_iter()
                .filter(|l| *l != "none" && *l != "on")
                .collect()
        } else {
            ladder
        };
        return codes(&filtered);
    }
    if matches!(
        vendor_of(&m),
        Vendor::Hunyuan | Vendor::Kimi | Vendor::Ernie | Vendor::Grok
    ) {
        // 认得出厂商、但该型号确认没有任何思考控制字段：选择器整个隐藏，
        // 而不是给一排发出去也不生效的档位。
        return Vec::new();
    }

    // ── Exact model exceptions (must precede family ranges) ──
    if contains(&m, "gpt-5-pro") {
        return codes(&["high"]);
    }
    if contains(&m, "gpt-chat-latest") {
        return codes(&["low", "medium", "high"]);
    }
    if contains(&m, "gpt-realtime") {
        return codes(&["minimal", "low", "medium", "high", "xhigh"]);
    }
    if contains(&m, "gpt-5.1-codex-max") {
        return codes(&["low", "medium", "high", "xhigh"]);
    }
    if pool_hit(&m, &["gpt-5-codex", "codex-mini", "gpt-oss"]) {
        return codes(&["low", "medium", "high"]);
    }

    // ── OpenAI family version ranges ──
    if poolver_hit(&m, "gpt", ver(5, 2), VER_MAX, "-pro") {
        return codes(&["medium", "high", "xhigh"]);
    }
    if poolver_hit(&m, "gpt", ver(5, 0), VER_MAX, "-chat") {
        return codes(&["medium"]);
    }
    if poolver_hit(&m, "gpt", ver(5, 0), ver(5, 0), "") {
        return codes(&["minimal", "low", "medium", "high"]);
    }
    if poolver_hit(&m, "gpt", ver(5, 1), ver(5, 1), "") {
        return codes(&["low", "medium", "high"]);
    }
    if poolver_hit(&m, "gpt", ver(5, 2), ver(5, 5), "") {
        return codes(&["low", "medium", "high", "xhigh"]);
    }
    if poolver_hit(&m, "gpt", ver(5, 6), VER_MAX, "") {
        return codes(&["low", "medium", "high", "xhigh", "max"]);
    }
    if m.starts_with("o1") || m.starts_with("o3") || m.starts_with("o4") {
        return codes(&["low", "medium", "high"]);
    }

    // ── Anthropic ──
    //
    // Claude 4.7 and later reject `thinking:{type:"enabled"}` outright and are
    // steered by `output_config.effort` instead, so their selectable levels are
    // the *effort* ladder rather than a budget scale. Getting this wrong is not
    // cosmetic: the picker offers a level, the dialect forwards it as
    // `budget_tokens`, and Claude answers 400 (`claude-opus-5-5 requires
    // adaptive thinking; omit thinking or use thinking.type=adaptive and
    // output_config.effort`).
    if contains(&m, "claude-opus-4-5") {
        return codes(&["low", "medium", "high"]);
    }
    if pool_hit(&m, &["claude-sonnet-4-6", "claude-opus-4-6"]) {
        return codes(&["low", "medium", "high", "max"]);
    }
    // Effort-capable models: every level below is a real, distinguishable effort
    // value. `max` is deliberately NOT offered where the docs say it is
    // unavailable — the ladder is per-model, and an unavailable value is a 400.
    if pool_hit(&m, &["claude-opus-4-7", "claude-opus-4-8"]) {
        return codes(&["low", "medium", "high", "xhigh", "max"]);
    }
    if pool_hit(
        &m,
        &[
            "claude-opus-5-5",
            "claude-opus-5",
            "claude-sonnet-5-5",
            "claude-sonnet-5",
            "claude-haiku-5-5",
        ],
    ) {
        return codes(&["low", "medium", "high", "xhigh", "max"]);
    }
    if pool_hit(
        &m,
        &["claude-fable-5", "claude-mythos-5", "claude-mythos-preview"],
    ) {
        return codes(&["low", "medium", "high", "xhigh", "max"]);
    }
    if std.contains("anthropic") || contains(&m, "claude") {
        // Family fallback: full five-level ladder.
        return codes(&LADDER);
    }

    // ── Gemini ─
    //
    // 【原厂参数 · docs.cloud.google.com/vertex-ai/generative-ai/docs/thinking】
    // Gemini 3+ 用**枚举** thinkingLevel，2.5 及更早用**数值** thinkingBudget，
    // 档位表必须与之一致（见 `gemini_thinking`）。
    // 【无版本号别名 · gemini-helium】id 里没有任何数字段，`id_version` /
    // `poolver_hit` 一律认不出它，此前落到函数末尾返回空表 → **档位选择器整个隐藏**，
    // 用户连 low/medium/high 都选不到（报文层 `gemini_thinking` 同样返回 `None`，
    // 一个思考字段都不发）。
    //
    // 它是 Gemini 4 家族里唯一**五档全开**（含 MINIMAL）的型号，口径与 admin 上游
    // relaykit 的能力表一致（`geminiCapabilitiesFor` 把 `gemini-helium` 归为
    // thinkingLevel，`geminiLevelForEffort` 对 minimal/low/medium/high 原样保留、
    // xhigh/max → xhigh）。
    if contains(&m, "gemini-helium") {
        return codes(&["minimal", "low", "medium", "high", "xhigh"]);
    }
    // Robotics ER 2 / 2 Streaming：报文层 `gemini_thinking` 早就特判了它（Gemini 3 代、
    // MINIMAL/LOW/MEDIUM/HIGH），但档位表没有对应分支 → 下拉是空的。**报文层认得、
    // UI 层不认**，用户根本调不了思考深度。
    if contains(&m, "gemini-robotics-er-2") {
        return codes(&["minimal", "low", "medium", "high"]);
    }
    if pool_hit(
        &m,
        &["gemini-3.1-flash-image", "gemini-3.1-flash-lite-image"],
    ) {
        return codes(&["minimal", "high"]);
    }
    if contains(&m, "gemini-3-pro-image") {
        // 「始终在 HIGH 思考级别使用思考。您无法关闭此模型的思考功能，也无法降低其
        // thinking_level」——给 low 只会发一个不被支持的值。
        return codes(&["high"]);
    }
    if contains(&m, "gemini-3.5-flash-image") {
        return codes(&["minimal", "medium", "high"]);
    }
    // Gemini 3.8 / 3.7 Flash 的最小档是 LOW：报文层 `gemini_thinking` 的
    // `minimal_is_supported` 明确把它们排除在外，用户选 minimal 发出去的是 `LOW`
    // ——与选 low **完全等价**。本文件开头的约定是「只给模型真正能区分的档位，
    // 渲染一个发出去也不生效的选项等于让用户选了个空」，所以这里不给 minimal。
    // （只减不加，不可能因此多出一次 400。）
    if pool_hit(&m, &["gemini-3.8-flash", "gemini-3.7-flash"]) {
        return codes(&["low", "medium", "high"]);
    }
    if pool_hit(
        &m,
        &[
            "gemini-3.6-flash",
            "gemini-3.5-flash",
            "gemini-3.1-flash-lite",
            "gemini-3-flash",
        ],
    ) {
        return codes(&["minimal", "low", "medium", "high"]);
    }
    if pool_hit(&m, &["gemini-nano-banana-3", "gemini-nano-banana-2.1"]) {
        return codes(&["minimal", "medium", "high"]);
    }
    // XHIGH 仅 Gemini 4 Neon / Neon for cyber / Hydrogen 支持。
    if is_gemini_xhigh_model(&m) {
        return codes(&["low", "medium", "high", "xhigh"]);
    }
    if pool_hit(&m, &["gemini-4-carbon", "gemini-4-argon", "gemini-3.1-pro"]) {
        return codes(&["low", "medium", "high"]);
    }
    if poolver_hit(&m, "gemini", ver(3, 0), VER_MAX, "-pro") {
        // Gemini 3 Pro 官方仅收 LOW/HIGH；MEDIUM 会被拒绝。
        return codes(&["low", "high"]);
    }
    if poolver_hit(&m, "gemini", ver(3, 0), VER_MAX, "") {
        return codes(&["minimal", "low", "medium", "high"]);
    }
    // Gemini 2.5 用数值预算；「可以通过将 thinking_budget 设置为 0，为 Gemini 2.5
    // Flash 和 Flash-Lite 关闭思考功能…无法关闭 Gemini 2.5 Pro 的思考功能」。
    if contains(&m, "gemini-2.5") || contains(&m, "gemini-2.0-flash-thinking") {
        if contains(&m, "flash") {
            return codes(&["none", "low", "medium", "high"]);
        }
        return codes(&["low", "medium", "high"]);
    }

    // ── OpenAI-compatible unknown models ──
    if std.contains("openai") || std.is_empty() {
        // 【报障 · 定位不到的模型默认 high】认不出厂商的 id（官方别名 `gourd-work`、
        // 各类代理自定义别名）此前沿用三档兜底 `low/medium/high`，**最高档就是 high**。
        // 而移动端「用户没选过 → 默认取当前模型最高档」会把这个 high 落盘，于是
        // 「定位不到的模型推理深度默认 high」——用户在下拉里能选到的最强档也只有 high。
        //
        // 报文层从来没有这个限制：`openai_reasoning_effort` 原样转发 OpenAI 官方
        // `ReasoningEffort` 七值枚举（含 xhigh/max），relay 侧 `ParseEffort` 同样认全部
        // 七值并在跨协议转换时按上游能力折叠。卡住的只有这张档位表。
        //
        // 这与本文件里 DeepSeek / GLM-5.4 / 豆包 seed-2-2 / 阶跃 step-5 那几起是同一个
        // 根因：厂商分支逐个补齐了，**兜底分支没补**。认不出厂商时内核没有任何证据支持
        // 「high 就是最强」，所以按协议给全 ladder，把最终能不能用交给上游。
        //
        // 只对 `Vendor::Unknown` 放宽：认得出 OpenAI 家族但没命中任何版本区间的
        // （gpt-4o 等非推理模型）保持三档不变，不给它们新增会 400 的选项。
        if vendor_of(&m) == Vendor::Unknown {
            return codes(&LADDER);
        }
        return codes(&["low", "medium", "high"]);
    }

    Vec::new()
}

fn codes(levels: &[&str]) -> Vec<String> {
    levels.iter().map(|s| s.to_string()).collect()
}

/// 档位被上游拒绝（400）时的降级阶梯：从当前档位往下走一档。
///
/// 【为什么需要】放宽「认不出厂商的模型给全 ladder」后，`xhigh`/`max` 会被**原样**
/// 发给一个内核并不了解的模型。relay 侧 `ParseEffort` 认全部七值、不会在解析层
/// 拦下，但 OpenAI 协议路径**没有任何按模型能力夹紧 effort 的逻辑**
/// （`GetOpenAIChatCapabilities` 只管 temperature/top_p/max_completion_tokens；
/// 只有 Claude / Gemini 才有 `normalizeClaudeEffort` 那样的降级链），所以上游若只收
/// `low/medium/high`，`max` 会真的 400。
///
/// 而内核对非 200 **一律按 `modelRetries` 重试**（2026-11 用户决策，去掉了
/// `is_non_retryable`）。一个纯确定性 400 于是会被原样重发 N 次：每次都必然失败，
/// 用户看到的是「重试 n/N」刷屏后报错，一轮额度与等待时间全白费。
///
/// 有了这条阶梯，400 一旦被判定为「就是思考档位不认」，下一次 attempt 改发低一档
/// 并重建报文，而不是把同一个必然失败的 body 再发一遍。降到 `high` 仍被拒时返回
/// `None`：那一档以下不再降，交给原有的重试预算收尾（`high` 是所有推理模型都认的
/// 公共档位，再往下猜只会把用户的意图越改越远）。
pub fn effort_fallback(level: &str) -> Option<&'static str> {
    match level.trim().to_ascii_lowercase().as_str() {
        "ultra" | "max" => Some("xhigh"),
        "xhigh" => Some("high"),
        // `medium` 及以下不再自动降档：这些档位在各家词表里都存在，被 400 几乎
        // 一定是别的原因（参数、上下文、鉴权），降档只会掩盖真实错误。
        _ => None,
    }
}

/// 400 的响应体是否在指控「思考档位这个字面量不被接受」。
///
/// `sent` 是本次请求**实际发出的**档位字面量，用来识别那些不报字段名、只点名
/// 取值的报文形状。
///
/// 判据（状态码必须是 400，否则一律 false）——下面两条满足其一即可：
/// 1. **点名了推理/思考字段**（`reasoning_effort` / `reasoning.effort` /
///    `output_config` / `thinkingLevel` …），且带拒绝语义；
/// 2. **以引号原样点名了 `sent`**（如 `Unsupported value: 'max' is not supported
///    with this model`），且带拒绝语义。
///
/// 第 2 条是必需的：真实 OpenAI 的 400 把字段名放在 `"param":"reasoning_effort"`，
/// 但网关 / relay 常常剥掉 `param`，只剩一句 `Unsupported value: 'max' …`。只认
/// 字段名就会漏判——用户照样吃 400。
///
/// 而它不会误伤别的参数，是因为锚在「我刚发了什么」上：上下文超长、图片格式错误
/// 之类的 400 不会把 `max`/`xhigh` 加引号原样吐回来。两个条件都不满足时一律
/// **不降级**：把用户的档位静默调低比原样重试更糟——请求成功了，但用户以为自己在
/// 最高档。
pub fn is_effort_rejected(status: u16, body: &str, sent: &str) -> bool {
    if status != 400 {
        return false;
    }
    let b = body.to_ascii_lowercase();
    let rejected = b.contains("unsupported")
        || b.contains("not supported")
        || b.contains("invalid")
        || b.contains("unknown")
        || b.contains("must be one of")
        || b.contains("not one of")
        || b.contains("不支持")
        || b.contains("无效")
        || b.contains("非法");
    if !rejected {
        return false;
    }
    let mentions_field = b.contains("reasoning_effort")
        || b.contains("reasoning.effort")
        || b.contains("reasoning effort")
        || b.contains("output_config")
        || b.contains("thinkinglevel")
        || b.contains("thinking_level")
        || b.contains("effort");
    if mentions_field {
        return true;
    }
    // 只认被引号包住的精确取值，避免 `max_tokens` / `max_completion_tokens` 之类
    // 同名子串把别的参数的 400 误判成档位问题。
    let sent = sent.trim().to_ascii_lowercase();
    !sent.is_empty() && (b.contains(&format!("'{}'", sent)) || b.contains(&format!("\"{}\"", sent)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpt_4o_has_no_levels_beyond_default_pool() {
        // gpt-4o: no version ≥5.0 → falls to openai default three levels.
        assert_eq!(
            selectable_codes("openai", "gpt-4o-mini"),
            codes(&["low", "medium", "high"])
        );
    }

    /// 【报障回归 · 定位不到的模型默认 high】认不出厂商的别名（官方 `gourd-work`、
    /// 代理自定义别名）此前掉进 openai 三档兜底，最高档就是 high；移动端「没选过 →
    /// 默认取最高档」于是把 high 落盘，用户能选到的最强档也只有 high。
    ///
    /// 报文层从来支持 xhigh/max，relay 侧 `ParseEffort` 也认全部七值，卡住的只有这张
    /// 兜底档位表——与 DeepSeek / GLM-5.4 / step-5 那几起同根因，只是漏了兜底分支。
    #[test]
    fn unrecognised_models_offer_the_full_ladder_not_a_high_ceiling() {
        for std in ["openai", "openai-responses", ""] {
            for model in ["gourd-work", "my-proxy-alias", "vendor-x-1"] {
                let lv = selectable_codes(std, model);
                assert_eq!(lv, codes(&LADDER), "{std}/{model}: {lv:?}");
                // 「最高档」绝不能还是 high——这正是报障的现象。
                assert_ne!(lv.last().map(String::as_str), Some("high"), "{std}/{model}");
                assert_eq!(lv.last().map(String::as_str), Some("max"), "{std}/{model}");
            }
        }
    }

    /// 放宽只针对认不出厂商的 id：认得出 OpenAI 家族但非推理的模型（gpt-4o）保持三档，
    /// 不给它们新增会 400 的 xhigh/max。
    #[test]
    fn recognised_non_reasoning_models_keep_the_three_level_pool() {
        for model in ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo"] {
            assert_eq!(
                selectable_codes("openai", model),
                codes(&["low", "medium", "high"]),
                "{model}"
            );
        }
    }

    #[test]
    fn gpt_5_6_gets_full_ladder() {
        assert_eq!(
            selectable_codes("openai", "gpt-5.6"),
            codes(&["low", "medium", "high", "xhigh", "max"])
        );
    }

    #[test]
    fn claude_family_gets_five_levels() {
        assert_eq!(
            selectable_codes("anthropic", "claude-sonnet-4-5-20250929"),
            codes(&LADDER)
        );
    }

    #[test]
    fn gpt_5_pro_single_level() {
        assert_eq!(selectable_codes("openai", "gpt-5-pro"), codes(&["high"]));
    }

    /// 【报障回归】用户选「最高档」却发出 high：档位表里没有 DeepSeek/MiniMax
    /// 分支，两家都掉进协议家族兜底，最高只能选到 high。
    ///
    /// `standard` 必须遍历 anthropic / openai / 空——MiniMax 走 Anthropic
    /// Messages、DeepSeek 走 OpenAI 壳，如果分支不是**先于**家族兜底命中，
    /// anthropic 那一档就又会把 MiniMax 拦回五档 LADDER。
    #[test]
    fn deepseek_and_minimax_offer_their_own_ladders_on_every_protocol() {
        for std in ["anthropic", "openai", "", "deepseek", "minimax"] {
            for model in ["deepseek-flash", "deepseek-v4-pro", "DeepSeek-Flash"] {
                assert_eq!(
                    selectable_codes(std, model),
                    codes(&["none", "low", "high", "max"]),
                    "{std}/{model}"
                );
            }
            for model in ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"] {
                assert_eq!(
                    selectable_codes(std, model),
                    codes(&["low", "medium", "high", "xhigh", "max"]),
                    "{std}/{model}"
                );
            }
            // M3 不支持调节思考深度：选择器整个隐藏，而不是给一排无效档位。
            assert_eq!(
                selectable_codes(std, "MiniMax-M3"),
                Vec::<String>::new(),
                "{std}"
            );
        }
    }

    /// 两家的最高档必须真的出现在档位表里——这才是用户能选到 max 的前提。
    #[test]
    fn deepseek_and_minimax_top_level_is_max_not_high() {
        assert_eq!(
            selectable_codes("openai", "deepseek-flash").last().unwrap(),
            "max"
        );
        assert_eq!(
            selectable_codes("anthropic", "MiniMax-M4").last().unwrap(),
            "max"
        );
    }

    /// Claude writes versions with `-` (`claude-opus-5-5`), which the generic
    /// `model_version` reads as `(5, 0)`. The thinking wire shape flips at 4.7,
    /// so misreading 4.7 as 4.0 sends a body Claude answers with 400.
    #[test]
    fn claude_version_reads_dash_separated_components() {
        assert_eq!(claude_version("claude-opus-5-5"), Some((5, 5)));
        assert_eq!(claude_version("claude-opus-4-7"), Some((4, 7)));
        assert_eq!(claude_version("claude-sonnet-4-6"), Some((4, 6)));
        // A date suffix must not be mistaken for a minor version.
        assert_eq!(claude_version("claude-sonnet-4-5-20250929"), Some((4, 5)));
        assert_eq!(claude_version("claude-3-5-sonnet-20241022"), Some((3, 5)));
        // No version at all, or a bare date, or not a Claude model.
        assert_eq!(claude_version("claude"), None);
        assert_eq!(claude_version("claude-custom-20250101"), None);
        assert_eq!(claude_version("gpt-5.6"), None);
    }

    /// 4.7+/5.x are steered by `output_config.effort`, so the picker must offer
    /// the effort ladder — including `max`, which the old fallback omitted.
    #[test]
    fn modern_claude_offers_the_effort_ladder() {
        for model in ["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-4-7"] {
            assert_eq!(
                selectable_codes("anthropic", model),
                codes(&["low", "medium", "high", "xhigh", "max"]),
                "{model}"
            );
        }
    }

    // ── 其余厂商（原厂文档逐条核证）─────────────────────────────────────

    /// 【报障同类根因】GLM-5.4/5.3 的原厂最高档是 `max`（只收 low/high/max，其余
    /// 输入报错）。此前它们走 OpenAI 三档兜底，最高只能选到 high——与 DeepSeek
    /// 那起报障同一个根因。
    #[test]
    fn glm_5_3_and_5_4_offer_max_and_never_offer_off() {
        for model in ["glm-5.4", "glm-5.3", "glm-5.3-flash", "GLM-5.4"] {
            assert_eq!(
                selectable_codes("openai", model),
                codes(&["low", "high", "max"]),
                "{model}"
            );
            // 传 disabled 会报错：档位表里绝不能出现 none/on。
            assert!(!selectable_codes("openai", model)
                .iter()
                .any(|l| l == "none"));
        }
        // GLM-5.2 可以放弃思考（none/minimal），最高档 max。
        assert_eq!(
            selectable_codes("openai", "glm-5.2"),
            codes(&["none", "high", "max"])
        );
        // GLM-4.6/4.7 只有开关，不支持 reasoning_effort。
        assert_eq!(selectable_codes("openai", "glm-4.6"), codes(&["on"]));
    }

    #[test]
    fn qwen_ladders_match_the_official_folding_tables() {
        // qwen4-max：minimal/low→low，medium/high→high，xhigh/max→xhigh。
        assert_eq!(
            selectable_codes("openai", "qwen4-max"),
            codes(&["none", "low", "high", "xhigh"])
        );
        // qwen3.8-max：minimal/low→low，medium→medium，high/xhigh/max→xhigh。
        assert_eq!(
            selectable_codes("openai", "qwen3.8-max"),
            codes(&["none", "low", "medium", "xhigh"])
        );
        // 其余 Qwen 只有 enable_thinking 开关：给一档 `on`，不给捏造的强度档。
        assert_eq!(selectable_codes("openai", "qwen-plus"), codes(&["on"]));
    }

    #[test]
    fn hunyuan_and_kimi_and_step_and_grok_follow_their_own_vocabularies() {
        // hy4 只有 high 与 no_think 两态。
        assert_eq!(
            selectable_codes("openai", "hy4-flash"),
            codes(&["none", "high"])
        );
        // hy3：low/high/no_think。
        assert_eq!(
            selectable_codes("openai", "hy3"),
            codes(&["none", "low", "high"])
        );
        // 老平台没有任何思考参数：选择器整个隐藏。
        assert!(selectable_codes("openai", "hunyuan-turbos").is_empty());
        // Kimi K3：low/high/max，始终推理。
        assert_eq!(
            selectable_codes("openai", "kimi-k3.1-pro"),
            codes(&["low", "high", "max"])
        );
        // kimi-k2.7-code 仅支持 enabled，无强度档：隐藏。
        assert!(selectable_codes("openai", "kimi-k2.7-code").is_empty());
        // step-5 五档；step-3.5-flash 两档。
        assert_eq!(
            selectable_codes("openai", "step-5"),
            codes(&["low", "medium", "high", "xhigh", "max"])
        );
        assert_eq!(
            selectable_codes("openai", "step-3.5-flash"),
            codes(&["low", "high"])
        );
        // grok-4.7/4.6 四档且不可禁用；4.5 三档；4.3 可关；初代 grok-4
        // 不支持 reasoning_effort（传了报错）。
        assert_eq!(
            selectable_codes("openai", "grok-4.7"),
            codes(&["low", "medium", "high", "xhigh"])
        );
        assert_eq!(
            selectable_codes("openai", "grok-4.6"),
            codes(&["low", "medium", "high", "xhigh"])
        );
        assert_eq!(
            selectable_codes("openai", "grok-4.5"),
            codes(&["low", "medium", "high"])
        );
        assert_eq!(
            selectable_codes("openai", "grok-4.3"),
            codes(&["none", "low", "medium"])
        );
        assert!(selectable_codes("openai", "grok-4").is_empty());
        assert!(selectable_codes("openai", "grok-4-0709").is_empty());
        // grok-3-mini 只有 low/high；grok-3 本体与生图模型不支持该参数。
        assert_eq!(
            selectable_codes("openai", "grok-3-mini"),
            codes(&["low", "high"])
        );
        assert!(selectable_codes("openai", "grok-3").is_empty());
        assert!(selectable_codes("openai", "grok-imagine-image").is_empty());
    }

    /// grok-4.7 曾被 `contains("grok-4")` 兜底误判成「不支持思考档」，
    /// 选择器拿到空列表，前端只剩「默认」。
    #[test]
    fn grok_4_7_offers_four_levels_and_wires_them() {
        assert!(always_thinks("grok-4.7"));
        let lv = selectable_codes("openai", "grok-4.7");
        assert!(
            !lv.iter().any(|l| l == "none" || l == "on"),
            "无法关闭的型号不能出现关闭档: {lv:?}"
        );
        for (level, want) in [
            ("low", "low"),
            ("medium", "medium"),
            ("high", "high"),
            ("xhigh", "xhigh"),
            ("max", "xhigh"),
        ] {
            let w = chat_wire("grok-4.7", level).unwrap();
            assert_eq!(w.effort, Some(want), "{level}");
        }
        // none 在 4.7 上是 400，必须丢掉而不是发出去。
        let off = chat_wire("grok-4.7", "none").unwrap();
        assert!(off.effort.is_none(), "{off:?}");
        // 初代 grok-4 任何档位都不能发 reasoning_effort。
        for level in ["low", "high", "xhigh"] {
            let w = chat_wire("grok-4", level).unwrap();
            assert!(w.effort.is_none(), "{level}: {w:?}");
        }
        // 4.5 收到 xhigh 会被当成 high，直接发 high。
        assert_eq!(chat_wire("grok-4.5", "xhigh").unwrap().effort, Some("high"));
        // 4.3 是唯一能关推理的型号，且没有 high。
        assert!(!always_thinks("grok-4.3"));
        assert_eq!(chat_wire("grok-4.3", "none").unwrap().effort, Some("none"));
        assert_eq!(
            chat_wire("grok-4.3", "high").unwrap().effort,
            Some("medium")
        );
    }

    /// 兜底分支曾把「凡是 grok 且不是 grok-4」一律当成 grok-3-mini：grok-3、
    /// 生图模型选了档就会发出一个 xAI 不认的 reasoning_effort。反过来，
    /// `contains("grok-4")` 又把退役后重定向到 grok-4.3 的 fast 系列判成
    /// 「一个档都不给」。两边都只能按官方家族白名单判定。
    #[test]
    fn grok_family_is_a_whitelist_not_a_substring_fallback() {
        // 带前缀的网关 id 与带日期后缀的发行版都要认得出。
        assert_eq!(
            selectable_codes("openai", "xai/grok-4.7-latest"),
            codes(&["low", "medium", "high", "xhigh"])
        );
        assert_eq!(
            chat_wire("xai/grok-4.7-20261201", "xhigh").unwrap().effort,
            Some("xhigh")
        );
        // 4.20 只有 multi-agent 变体有 effort，且语义是智能体数量。
        assert_eq!(
            selectable_codes("openai", "grok-4.20-multi-agent"),
            codes(&["low", "medium", "high", "xhigh"])
        );
        assert!(always_thinks("grok-4.20-multi-agent"));
        assert_eq!(
            chat_wire("grok-4.20-multi-agent", "max").unwrap().effort,
            Some("xhigh")
        );
        assert!(selectable_codes("openai", "grok-4.20-0309-reasoning").is_empty());
        assert!(selectable_codes("openai", "grok-4.20-0309-non-reasoning").is_empty());
        for level in ["low", "high", "none"] {
            assert!(
                chat_wire("grok-4.20-0309-reasoning", level)
                    .unwrap()
                    .effort
                    .is_none(),
                "{level}"
            );
        }
        // 退役清单：服务端重定向到 grok-4.3，词表就是 none/low/medium。
        for model in [
            "grok-4-fast-reasoning",
            "grok-4-fast-non-reasoning",
            "grok-4-1-fast-reasoning",
            "grok-4-1-fast-non-reasoning",
        ] {
            assert_eq!(
                selectable_codes("openai", model),
                codes(&["none", "low", "medium"]),
                "{model}"
            );
            assert!(!always_thinks(model), "{model}");
            assert_eq!(chat_wire(model, "none").unwrap().effort, Some("none"));
            assert_eq!(chat_wire(model, "high").unwrap().effort, Some("medium"));
        }
        // 没有官方词表的型号：选择器隐藏，三个协议都不能发出 effort。
        for model in [
            "grok-3",
            "grok-3-latest",
            "grok-2",
            "grok-imagine-image",
            "grok-imagine-video",
            "grok-imagine-image-quality",
            "grok-voice-2.0",
            "grok-code-fast-1",
            "grok-4.4",
        ] {
            assert!(
                selectable_codes("openai", model).is_empty(),
                "{model} 不该有档位"
            );
            for level in ["none", "low", "high", "xhigh", "max"] {
                let w = chat_wire(model, level).unwrap();
                assert!(w.effort.is_none(), "{model}/{level}: {w:?}");
                assert!(
                    responses_effort(model, level).is_none(),
                    "{model}/{level} responses"
                );
                let a = anthropic_wire(model, level).unwrap();
                assert!(a.effort.is_none(), "{model}/{level} messages: {a:?}");
            }
        }
        // grok-3-mini 保持官方的两档，且 high 以上折叠成 high。
        assert_eq!(
            selectable_codes("openai", "grok-3-mini-fast"),
            codes(&["low", "high"])
        );
        assert_eq!(
            chat_wire("grok-3-mini", "xhigh").unwrap().effort,
            Some("high")
        );
        assert!(chat_wire("grok-3-mini", "none").unwrap().effort.is_none());
    }

    #[test]
    fn doubao_ladders_follow_the_per_model_folding_tables() {
        // seed-2-2-turbo：medium→high，xhigh/ultra→max。
        assert_eq!(
            selectable_codes("openai", "doubao-seed-2-2-turbo-261215"),
            codes(&["none", "low", "high", "max"])
        );
        // seed-2-1：xhigh/max/ultra→high，最高档就是 high。
        assert_eq!(
            selectable_codes("openai", "doubao-seed-2-1-pro-260915"),
            codes(&["none", "low", "medium", "high"])
        );
    }

    /// 仅思考模型绝不能出现关闭档位——这是「选了关思考就是一次 400」的防线。
    #[test]
    fn always_thinking_models_never_offer_off() {
        for model in ["glm-5.4", "glm-5.3-flash", "kimi-k2.7-code", "step-5"] {
            assert!(always_thinks(model), "{model}");
            let lv = selectable_codes("openai", model);
            assert!(
                !lv.iter().any(|l| l == "none" || l == "on"),
                "{model}: {lv:?}"
            );
        }
        // 可关的模型不在此列。
        assert!(!always_thinks("deepseek-flash"));
        assert!(!always_thinks("hy4"));
    }

    /// 档位表与 wire 必须一致：档位表里出现的每一档，都必须真的能发出去，
    /// 且折叠后仍是该厂商的合法字面量。
    #[test]
    fn every_offered_level_maps_to_a_legal_wire_value() {
        for model in [
            "qwen4-max",
            "qwen3.8-max",
            "qwen-plus",
            "glm-5.4",
            "glm-5.2",
            "glm-4.6",
            "hy4-flash",
            "hy3",
            "kimi-k3.1-pro",
            "kimi-k2.6",
            "doubao-seed-2-2-turbo-261215",
            "doubao-seed-2-1-pro-260915",
            "step-5",
            "step-3.5-flash",
        ] {
            for level in selectable_codes("openai", model) {
                let w = chat_wire(model, &level).unwrap_or_else(|| panic!("{model} 缺 wire"));
                // 每一档必须至少改一个字段，否则这一档是「选了等于没选」。
                assert!(
                    w.enable_thinking.is_some() || w.thinking_type.is_some() || w.effort.is_some(),
                    "{model}/{level} 落到线上一片空白"
                );
            }
        }
    }

    /// GLM-5.4/5.3「其余输入将报错」：折叠后只能是 low/high/max。
    #[test]
    fn glm_5_3_wire_only_ever_sends_low_high_max() {
        for level in ["minimal", "low", "medium", "high", "xhigh", "max"] {
            let w = chat_wire("glm-5.3", level).unwrap();
            let e = w.effort.expect("必须有 effort");
            assert!(["low", "high", "max"].contains(&e), "{level} → {e}");
            // 不能关思考。
            assert_eq!(w.thinking_type, Some("enabled"), "{level}");
        }
        // none / on 在这类模型上必须被丢弃，而不是发 disabled。
        for level in ["none", "on"] {
            let w = chat_wire("glm-5.3", level).unwrap();
            assert!(
                w.thinking_type.is_none() && w.effort.is_none(),
                "{level}: {w:?}"
            );
        }
    }

    /// 豆包「thinking.type=disabled 时 reasoning_effort 仅支持 minimal」。
    #[test]
    fn doubao_off_sends_disabled_plus_minimal() {
        let w = chat_wire("doubao-seed-2-2-turbo-261215", "none").unwrap();
        assert_eq!(w.thinking_type, Some("disabled"));
        assert_eq!(w.effort, Some("minimal"));
    }

    /// Gemini 3 用枚举 thinkingLevel，2.5 用数值 thinkingBudget——发错字段等于把
    /// 档位交给 Google 内部二次映射。
    #[test]
    fn gemini_3_uses_level_and_2_5_uses_budget() {
        assert_eq!(
            gemini_thinking("gemini-3.8-flash", "high"),
            Some(GeminiThinking::Level("HIGH"))
        );
        assert_eq!(
            gemini_thinking("gemini-3-pro", "low"),
            Some(GeminiThinking::Level("LOW"))
        );
        assert_eq!(
            selectable_codes("gemini", "gemini-3-pro"),
            codes(&["low", "high"])
        );
        assert_eq!(
            selectable_codes("gemini", "gemini-3.1-pro-preview"),
            codes(&["low", "medium", "high"])
        );
        assert_eq!(
            selectable_codes("gemini", "gemini-4-carbon"),
            codes(&["low", "medium", "high"])
        );
        assert_eq!(
            selectable_codes("gemini", "gemini-4-argon-cyber-permissive"),
            codes(&["low", "medium", "high"])
        );
        assert_eq!(
            selectable_codes("gemini", "gemini-3.6-flash"),
            codes(&["minimal", "low", "medium", "high"])
        );
        assert_eq!(
            selectable_codes("gemini", "gemini-3.5-flash-image"),
            codes(&["minimal", "medium", "high"])
        );
        assert_eq!(
            gemini_thinking("gemini-3.5-flash", "minimal"),
            Some(GeminiThinking::Level("MINIMAL"))
        );
        assert_eq!(
            selectable_codes("gemini", "gemini-nano-banana-3-preview"),
            codes(&["minimal", "medium", "high"])
        );
        assert_eq!(
            gemini_thinking("gemini-3.5-flash-image", "low"),
            Some(GeminiThinking::Level("HIGH"))
        );
        assert_eq!(
            gemini_thinking("gemini-nano-banana-3-preview", "low"),
            Some(GeminiThinking::Level("HIGH"))
        );
        // An unversioned alias is intentionally omitted because its wire generation
        // cannot be inferred; a versioned alias gets the safe HIGH fallback.
        assert_eq!(
            gemini_thinking("gemini-3-neon-alias", "max"),
            Some(GeminiThinking::Level("HIGH"))
        );
        assert_eq!(gemini_thinking("gemini-neon-alias", "max"), None);
        assert_eq!(gemini_thinking("gemini-custom", "high"), None);
        assert_eq!(
            gemini_thinking("gemini-2.5-flash", "high"),
            Some(GeminiThinking::Budget(16384))
        );
        // XHIGH 只有 Neon / Hydrogen 支持，其它模型收到会被映射到 high。
        assert_eq!(
            gemini_thinking("gemini-4-neon", "max"),
            Some(GeminiThinking::Level("XHIGH"))
        );
        assert_eq!(
            gemini_thinking("gemini-3.8-flash", "max"),
            Some(GeminiThinking::Level("HIGH"))
        );
        assert_eq!(
            gemini_thinking("gemini-4-carbon", "minimal"),
            Some(GeminiThinking::Level("LOW"))
        );
        assert_eq!(
            gemini_thinking("gemini-3.1-pro-preview", "minimal"),
            Some(GeminiThinking::Level("LOW"))
        );
        assert_eq!(
            gemini_thinking("gemini-3-pro", "medium"),
            Some(GeminiThinking::Level("LOW"))
        );
        assert_eq!(
            gemini_thinking("gemini-3-pro-image", "low"),
            Some(GeminiThinking::Level("HIGH"))
        );
        // 2.5 Flash 可用 budget=0 关思考；Pro 不能关思考，遗留 none 要变成最小预算。
        assert_eq!(
            gemini_thinking("gemini-2.5-flash", "none"),
            Some(GeminiThinking::Budget(0))
        );
        assert_eq!(
            gemini_thinking("gemini-2.5-pro", "none"),
            Some(GeminiThinking::Budget(128))
        );
        assert!(selectable_codes("gemini", "gemini-2.5-pro")
            .iter()
            .all(|l| l != "none"));
    }

    /// 【无版本号别名 · gemini-helium】id 里没有数字段，`id_version` /
    /// `poolver_hit` 一律认不出它，此前 `gemini_thinking` 返回 `None`（报文层一个
    /// 思考字段都不发）且 `selectable_codes` 落到末尾空表（档位选择器整个隐藏）。
    ///
    /// 它是 Gemini 4 家族里唯一五档全开（含 MINIMAL）的型号，口径与 admin 上游
    /// relaykit 的能力表一致（`geminiCapabilitiesFor` 把它归为 thinkingLevel，
    /// `geminiLevelForEffort` 对 minimal/low/medium/high 原样保留、xhigh/max → xhigh）。
    #[test]
    fn unversioned_gemini_helium_gets_its_documented_five_levels() {
        assert_eq!(
            selectable_codes("gemini", "gemini-helium"),
            codes(&["minimal", "low", "medium", "high", "xhigh"])
        );
        for (level, want) in [
            ("minimal", "MINIMAL"),
            ("low", "LOW"),
            ("medium", "MEDIUM"),
            ("high", "HIGH"),
            ("xhigh", "XHIGH"),
            ("max", "XHIGH"),
        ] {
            assert_eq!(
                gemini_thinking("gemini-helium", level),
                Some(GeminiThinking::Level(want)),
                "gemini-helium {level}"
            );
        }
        // 带后缀的变体（含 cyber-permissive）同样必须认出来。
        assert_eq!(
            selectable_codes("gemini", "gemini-helium-cyber-permissive"),
            codes(&["minimal", "low", "medium", "high", "xhigh"])
        );
        assert_eq!(
            gemini_thinking("gemini-helium-cyber-permissive", "max"),
            Some(GeminiThinking::Level("XHIGH"))
        );
        // 真正的无版本别名仍然不猜——没有证据支持它是哪一代协议。
        assert_eq!(gemini_thinking("gemini-neon-alias", "max"), None);
        assert_eq!(gemini_thinking("gemini-custom", "high"), None);
    }

    /// Robotics ER 2 / 2 Streaming：报文层早就特判（Gemini 3 代），但档位表没有分支
    /// → 下拉是空的，用户调不了思考深度。这里钉住「报文层认得、UI 层也必须认」。
    #[test]
    fn gemini_robotics_er_2_offers_the_levels_its_wire_layer_already_maps() {
        assert_eq!(
            selectable_codes("gemini", "gemini-robotics-er-2-preview"),
            codes(&["minimal", "low", "medium", "high"])
        );
        assert_eq!(
            gemini_thinking("gemini-robotics-er-2-preview", "minimal"),
            Some(GeminiThinking::Level("MINIMAL"))
        );
    }

    /// 3.8 / 3.7 Flash 的最小档是 LOW（报文层 `minimal_is_supported` 明确排除它们），
    /// 所以下拉里给 minimal 等于给一个与 low 完全等价的空选项。3.6 及更早不变。
    #[test]
    fn gemini_3_8_and_3_7_flash_do_not_offer_a_minimal_that_maps_to_low() {
        for model in ["gemini-3.8-flash", "gemini-3.7-flash"] {
            assert_eq!(
                selectable_codes("gemini", model),
                codes(&["low", "medium", "high"]),
                "{model}"
            );
            // 报文层行为不变：遗留的 minimal 仍然降成合法的 LOW，而不是 400。
            assert_eq!(
                gemini_thinking(model, "minimal"),
                Some(GeminiThinking::Level("LOW")),
                "{model}"
            );
        }
        assert_eq!(
            selectable_codes("gemini", "gemini-3.6-flash"),
            codes(&["minimal", "low", "medium", "high"])
        );
    }

    /// 认不出厂商时不能改行为：chat_wire 返回 None，调用方走既有家族逻辑。
    #[test]
    fn unknown_vendors_are_left_untouched() {
        assert!(chat_wire("gpt-5.6", "max").is_none());
        assert!(chat_wire("claude-opus-5-5", "max").is_none());
        assert!(chat_wire("deepseek-flash", "max").is_none());
        assert!(chat_wire("some-random-model", "high").is_none());
        assert!(anthropic_wire("ernie-4.5", "high").is_none());
    }

    /// 国内厂商 id 大量用短横线分版本，通用解析器会把 5.4 读成 5.0。
    #[test]
    fn id_version_reads_both_separators() {
        assert_eq!(id_version("glm-5-4-261123"), Some((5, 4)));
        assert_eq!(id_version("glm-5.4"), Some((5, 4)));
        assert_eq!(id_version("doubao-seed-2-2-turbo-261215"), Some((2, 2)));
        // 日期不能当版本。
        assert_eq!(id_version("model-20250101"), None);
    }

    /// 【400 自愈回归】放宽未知模型档位表后，`xhigh`/`max` 会被原样发给内核
    /// 并不了解的模型。上游只收 low/medium/high 时必须能降一档自救，而不是把
    /// 同一个必然失败的 body 按 `modelRetries` 原样重发。
    #[test]
    fn effort_fallback_steps_down_one_level_then_stops() {
        assert_eq!(effort_fallback("max"), Some("xhigh"));
        assert_eq!(effort_fallback("ultra"), Some("xhigh"));
        assert_eq!(effort_fallback("MAX"), Some("xhigh"));
        assert_eq!(effort_fallback("xhigh"), Some("high"));
        // high 及以下不再降：这些档位各家都认，被 400 基本是别的原因，
        // 降档只会掩盖真实错误。
        assert_eq!(effort_fallback("high"), None);
        assert_eq!(effort_fallback("medium"), None);
        assert_eq!(effort_fallback("low"), None);
        assert_eq!(effort_fallback("auto"), None);
        // 阶梯连续走两步就能落到所有推理模型都认的公共档位。
        assert_eq!(
            effort_fallback(effort_fallback("max").unwrap()),
            Some("high")
        );
    }

    /// 判定必须同时要求「400」与「档位字面量被拒」两个条件。只看文案会把
    /// 上下文超长、图片格式错误这类同样带 `invalid` 的 400 误判成档位问题，
    /// 从而把用户的档位**静默降级**——那比原样重试更糟。
    #[test]
    fn only_effort_rejecting_400s_trigger_a_downgrade() {
        // 真·档位被拒：报字段名（各家措辞不同，两种报文形状都要认）。
        assert!(is_effort_rejected(
            400,
            r#"{"code":"400","message":"invalid reasoning_effort: max"}"#,
            "max"
        ));
        assert!(is_effort_rejected(
            400,
            "reasoning.effort must be one of low, medium, high",
            "max"
        ));
        assert!(is_effort_rejected(
            400,
            "output_config.effort 非法取值",
            "max"
        ));

        // 剥掉了 param、只点名取值的形状（真实 OpenAI 400 经网关/relay 后常见）——
        // 只认字段名会漏判，用户照样吃 400。
        assert!(is_effort_rejected(
            400,
            r#"HTTP 400 Bad Request: {"error":{"message":"Unsupported value: 'max' is not supported with this model. Supported values are: 'low', 'medium', and 'high'."}}"#,
            "max"
        ));

        // 400 但与档位无关：不得降级。
        assert!(!is_effort_rejected(
            400,
            r#"{"error":{"message":"maximum context length exceeded"}}"#,
            "max"
        ));
        assert!(!is_effort_rejected(
            400,
            "invalid image format in messages[2]",
            "max"
        ));
        assert!(!is_effort_rejected(400, "model not found", "max"));
        // 同名子串不得误伤：`max_tokens` 不是档位字面量。
        assert!(!is_effort_rejected(
            400,
            "invalid max_tokens: must be <= 4096",
            "max"
        ));

        // 非 400 一律不降级（429 限流 / 401 鉴权 / 5xx 都不是档位问题）。
        assert!(!is_effort_rejected(
            429,
            "invalid reasoning_effort: max",
            "max"
        ));
        assert!(!is_effort_rejected(
            401,
            "invalid reasoning_effort: max",
            "max"
        ));
        assert!(!is_effort_rejected(
            500,
            "unsupported reasoning_effort",
            "max"
        ));
    }
}
