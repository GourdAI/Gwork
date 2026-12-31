//! 电脑控制工具集（Computer Use）。
//!
//! # 形态：member 工具，不是单工具 + action
//!
//! 借鉴 Anthropic GA 工具集（`computer_toolset_20260801`）、Claude Code 与 ZCode
//! 的收敛方向——每个动作一个独立工具，schema 各自严格：
//!
//! 1. 不需要「按 action 条件必填」这种模型很难遵守的约束；
//! 2. 权限可以按工具粒度区分（`screenshot` 只读，`key` 能拦系统级组合键）；
//! 3. 一个 turn 里多个 tool_call 天然就是「一批动作」，按序执行、逐个过门控。
//!
//! 内部仍共用一个执行入口（[`run_action`]），工具层只是它的投影——既拿到 schema
//! 严格性，又不用写 18 份执行逻辑。
//!
//! # 坐标契约
//!
//! 模型给的坐标永远是**它看过的那张截图的像素空间**，原点左上。描述里不给任何
//! 缩放比例数字（Claude Code `COORDINATES.md`：「Never give the model a number
//! that invites rescaling」）。换算与校验全在服务端，用**截图捕获那一刻冻结的
//! 几何**（[`crate::computer::frame::FrameRegistry`]）。
//!
//! # 关闭时：不隐藏工具，但也不占上下文
//!
//! 关闭时这些工具**不进 `tools[]`**（默认态必须干净，17 份 schema 每轮都发会
//! 白烧上下文），但它们仍然**注册在册**——模型猜到名字直接调用时，拿到的是一句
//! 可执行的拒绝（「请让用户在输入框下方打开电脑控制开关」）而不是
//! `Unknown tool`。后者会让模型以为名字写错了而反复换名字重试。
//!
//! 系统提示在关闭时会带一行提示，让模型有能力告诉用户去拨哪个开关（否则用户
//! 问「帮我点一下那个按钮」时模型只会说「我没有这个能力」）。

use std::sync::OnceLock;

use async_trait::async_trait;
use serde_json::json;

use super::registry::{Tool, ToolContext, ToolOutput};
use crate::computer::geometry::{DisplayGeometry, VirtualDesktop};
use crate::computer::imp;
use crate::computer::imp::{MouseButton, ScrollDirection};
use crate::computer::FrameRegistry;

/// 本模块注册的全部工具名。
///
/// `ToolRegistry::definitions` / `execute` 用它判定「这是不是电脑控制工具」，
/// 从而在同一个 `ToolGate::computer_allowed` 轴上做可见性与执行双端门控。
pub const COMPUTER_TOOL_NAMES: &[&str] = &[
    "list_windows",
    "screenshot",
    "cursor_position",
    "left_click",
    "right_click",
    "middle_click",
    "double_click",
    "triple_click",
    "mouse_move",
    "left_click_drag",
    "left_mouse_down",
    "left_mouse_up",
    "scroll",
    "type",
    "key",
    "hold_key",
    "wait",
    "stop_computer_control",
];

/// 名字是否属于电脑控制工具集。
pub fn is_computer_tool(name: &str) -> bool {
    COMPUTER_TOOL_NAMES.contains(&name)
}

/// 会话开关关闭时给模型的可执行拒绝。
///
/// 必须同时说清「能力存在」「怎么打开」「别重试」三件事：
/// 少了第一句，模型会以为插件没装；少了第三句，它会换参数重试好几轮。
pub fn disabled_output(name: &str) -> ToolOutput {
    ToolOutput::err(format!(
        "Computer control is switched off for this conversation, so `{name}` did not run. \
         The capability exists: ask the user to turn on the \"电脑控制\" (Computer control) \
         toggle under the message box, then call this tool again. Do not retry until they \
         confirm it is on."
    ))
}

/// 进程级帧注册表。
///
/// 全局单例而不是塞进 `ToolContext`：`ToolContext` 每次工具调用都要重建，而帧
/// 必须跨调用存活（截图是一个 tool_call，点击是另一个）。
fn frames() -> &'static FrameRegistry {
    static REG: OnceLock<FrameRegistry> = OnceLock::new();
    REG.get_or_init(FrameRegistry::new)
}

/// 实时开关表（session_id → 当前是否开着）。
///
/// # 为什么必须有它
///
/// `ToolGate::computer_allowed` 是 **run 启动时的快照**，而一次 run 里模型可以
/// 连续发几十个动作。用户看到模型正在点他的屏幕、赶紧关掉开关——按「关掉立即
/// 生效」的承诺，下一个动作就必须被拒。但快照不会变，所以那条 run 会**带着旧
/// 权限一路点完**，开关在用户眼里完全失效。
///
/// 这正是 `access_mode` 早就踩过的坑（`ReActConfig::access_override`：用户切
/// 「完全访问」后本 run 仍弹授权卡）。电脑控制的风险更高——完全访问炸的是工作
/// 区，它炸的是用户正在用的真实桌面——所以必须有同款实时读口。
///
/// 表项由 `/web/chat/computer/select` 写入；`ToolContext::computer_live()` 在
/// **每次工具调用**读它，读不到时回落到 gate 快照（CLI / ACP / 循环任务 / 子
/// 代理这些没有交互式开关的调用方行为不变）。
static LIVE: OnceLock<std::sync::Mutex<std::collections::HashMap<String, bool>>> = OnceLock::new();

fn live() -> &'static std::sync::Mutex<std::collections::HashMap<String, bool>> {
    LIVE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 写入某会话的实时开关状态。
///
/// 由 `/web/chat/computer/select` 调用。**关掉时返回 `false` 表示快照与实时表已
/// 分歧**——调用方据此可以立刻让正在跑的 run 停下（见 `server::chat_computer_select`）。
pub fn set_live(session_id: &str, enabled: bool) {
    if let Ok(mut g) = live().lock() {
        g.insert(session_id.to_string(), enabled);
    }
}

/// 某会话的实时开关状态（`None` = 从未写过，回落到 gate 快照）。
pub fn live_state(session_id: &str) -> Option<bool> {
    live().lock().ok().and_then(|g| g.get(session_id).copied())
}

/// 清空某会话已登记的截图。
///
/// 关掉开关时由 `/web/chat/computer/select` 调用：开关一关，旧帧必须立刻失效，
/// 否则「关掉之后还能用关掉之前那张图继续点」这个窗口会一直开着。
///
/// 刻意**不动**实时开关表：那里存的是 `false`，而它正是让「关掉」对正在跑的 run
/// 立刻生效的东西（见 [`live_state`]）。要连表项一起删的是会话删除路径，见
/// [`drop_session`]。
pub fn forget_session(session_id: &str) {
    frames().clear_session(session_id);
}

/// 会话被删除时丢掉它的全部进程内状态（帧 + 实时开关表项）。
///
/// 由 `chat_sessions_delete` 调用。WHY: 那两个表都按 session id 分桶且只在
/// 「关掉开关」「调用 stop」时清理，从不随会话生命周期结束——而删除会话时内核
/// 已经在逐个清 `seq_counters` / `session_models` / `session_access`，理由写得
/// 很清楚：「它们按 sessionId 写入却从未在这里移除，长驻内核每建删一个会话就
/// 泄漏一项」。这两个表是同一类状态，必须进同一份清单，否则一个建删过很多会话
/// 的内核会一直留着它们的帧桶与开关项。
///
/// 删表项**不会**放宽任何东西：实时表只能收窄快照（见
/// `ToolContext::computer_live`），删掉之后回落到快照，而快照来自已随会话一起
/// 删掉的 `context.json`。
pub fn drop_session(session_id: &str) {
    frames().clear_session(session_id);
    if let Ok(mut g) = live().lock() {
        g.remove(session_id);
    }
}

/// 视觉 token 预算：Anthropic standard 档 `⌈w/28⌉×⌈h/28⌉ ≤ 1568`。
///
/// **不按「长边 1568」缩**：1920×1080 按长边缩到 1568 会得到 1568×882，
/// `⌈1568/28⌉×⌈882/28⌉ = 56×32 = 1792` token，仍然超限。坐标错位最常见的
/// 原因就是按长边缩而不是按 token 上限缩。
const VISUAL_TOKEN_BUDGET: u64 = 1568;
/// 视觉块边长（像素）：28×28 = 1 token。
const VISUAL_BLOCK: u32 = 28;
/// 长边硬上限（Anthropic high-res 档的上限；standard 档用不到，但作为兜底）。
const HARD_LONG_EDGE: u32 = 2576;

/// 在保持宽高比的前提下，求满足 token 预算的最大长边。
///
/// 纯函数，可打表测试。返回 0 表示不需要缩放（原生尺寸已在预算内）。
pub fn max_long_edge_for(width: u32, height: u32) -> u32 {
    if width == 0 || height == 0 {
        return 0;
    }
    let tokens = |w: u32, h: u32| -> u64 {
        w.div_ceil(VISUAL_BLOCK) as u64 * h.div_ceil(VISUAL_BLOCK) as u64
    };
    let long = width.max(height);
    if tokens(width, height) <= VISUAL_TOKEN_BUDGET {
        return 0;
    }
    // 二分：token 数对长边单调不减。
    let (mut lo, mut hi) = (1u32, long);
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let w = if width >= height {
            mid
        } else {
            ((mid as u64 * width as u64) / height as u64).max(1) as u32
        };
        let h = if width >= height {
            ((mid as u64 * height as u64) / width as u64).max(1) as u32
        } else {
            mid
        };
        if tokens(w, h) <= VISUAL_TOKEN_BUDGET {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    let best = lo.saturating_sub(1).max(1);
    best.min(HARD_LONG_EDGE)
}

/// 键名 → Windows 虚拟键码。
///
/// 只收**确定存在**的键：模型给一个不认识的键名时必须报出可用键名，而不是
/// 静默当成 0 发出去（那会打出 `VK_UNDEFINED`，看起来像「什么都没发生」）。
fn vk_of(name: &str) -> Option<u16> {
    let n = name.trim().to_ascii_lowercase();
    let v = match n.as_str() {
        "ctrl" | "control" => 0x11,
        "lctrl" | "leftctrl" => 0xA2,
        "rctrl" | "rightctrl" => 0xA3,
        "shift" => 0x10,
        "lshift" | "leftshift" => 0xA0,
        "rshift" | "rightshift" => 0xA1,
        "alt" | "menu" => 0x12,
        "lalt" | "leftalt" => 0xA4,
        "ralt" | "rightalt" => 0xA5,
        "win" | "super" | "cmd" | "meta" => 0x5B,
        "lwin" | "leftwin" => 0x5B,
        "rwin" | "rightwin" => 0x5C,
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "esc" | "escape" => 0x1B,
        "space" | "spacebar" => 0x20,
        "backspace" => 0x08,
        "delete" | "del" => 0x2E,
        "insert" | "ins" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" | "page_up" => 0x21,
        "pagedown" | "pgdn" | "page_down" => 0x22,
        "up" | "arrowup" | "arrow_up" => 0x26,
        "down" | "arrowdown" | "arrow_down" => 0x28,
        "left" | "arrowleft" | "arrow_left" => 0x25,
        "right" | "arrowright" | "arrow_right" => 0x27,
        "capslock" | "caps_lock" => 0x14,
        "printscreen" | "print_screen" | "prtsc" => 0x2C,
        "apps" | "contextmenu" | "context_menu" => 0x5D,
        "f1" => 0x70,
        "f2" => 0x71,
        "f3" => 0x72,
        "f4" => 0x73,
        "f5" => 0x74,
        "f6" => 0x75,
        "f7" => 0x76,
        "f8" => 0x77,
        "f9" => 0x78,
        "f10" => 0x79,
        "f11" => 0x7A,
        "f12" => 0x7B,
        "f13" => 0x7C,
        "f14" => 0x7D,
        "f15" => 0x7E,
        "f16" => 0x7F,
        "numlock" | "num_lock" => 0x90,
        "scrolllock" | "scroll_lock" => 0x91,
        "pause" => 0x13,
        _ => {
            // 单个 ASCII 字母/数字：字母键的 VK 码就是它的大写 ASCII。
            if n.len() == 1 {
                let c = n.as_bytes()[0];
                if c.is_ascii_alphanumeric() {
                    return Some(c.to_ascii_uppercase() as u16);
                }
            }
            // 数字小键盘。
            if let Some(rest) = n.strip_prefix("num") {
                if rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit() {
                    return Some(0x60 + (rest.as_bytes()[0] - b'0') as u16);
                }
            }
            // 标点（US 布局的 OEM 键）。
            let oem = match n.as_str() {
                ";" | "semicolon" => 0xBA,
                "=" | "equal" => 0xBB,
                "," | "comma" => 0xBC,
                "-" | "minus" => 0xBD,
                "." | "period" => 0xBE,
                "/" | "slash" => 0xBF,
                "`" | "backquote" | "grave" => 0xC0,
                "[" | "bracketleft" => 0xDB,
                "\\" | "backslash" => 0xDC,
                "]" | "bracketright" => 0xDD,
                "'" | "quote" | "apostrophe" => 0xDE,
                _ => return None,
            };
            return Some(oem);
        }
    };
    Some(v)
}

/// 会被硬性拒绝的系统级组合键。
///
/// 依据 Codex 的「Hand-Off Required」分级：锁屏、注销、强制结束进程、切换用户
/// 这类动作一旦发出去就收不回来，且用户在场时几乎肯定不是他想要的。
///
/// 判定按**归一化后的键集合**，因此 `ctrl+alt+delete`、`control+alt+del` 与
/// `lctrl+lalt+delete` 同样命中（左右变体归一化见 [`canon_key`]）。
const BLOCKED_COMBOS: &[&[&str]] = &[
    // 表项必须写成**归一化之后**的形式：`canon_key` 把 `del`→`delete`、
    // `escape`→`esc`，所以这里写 `delete` / `esc`（写 `escape` 反而永远匹配不上）。
    &["ctrl", "alt", "delete"],
    &["ctrl", "shift", "esc"],
    &["win", "l"],
    &["win", "r"],
    &["alt", "f4"],
];

/// 归一化一个组合键里的键名。
///
/// # 左右变体必须归到同一个族
///
/// `vk_of` 接受 `lctrl` / `rctrl` / `leftctrl` / `rightctrl` 这类左右变体，而它们
/// 与通用名是**同一颗物理键的两侧**——`lctrl+lalt+delete` 与 `ctrl+alt+delete`
/// 打到系统上完全是同一件事。上一版只把 `lwin` 归一成 `win`，`lctrl` / `rshift`
/// 等全部原样保留，于是黑名单按「键集合恰好等于 `ctrl`+`alt`+`delete`」比对时
/// **一条都命中不了**：模型写 `lctrl+lalt+delete` 就能锁屏。
///
/// 这不是理论风险：`vk_of` 里那张别名表就是模型能用的词汇表，而
/// `parse_key_combo` 在黑名单判定**之后**才解析 VK，所以「写了个生僻别名」与
/// 「绕过黑名单」是同一个动作。
fn canon_key(name: &str) -> String {
    let n = name.trim().to_ascii_lowercase();
    match n.as_str() {
        "control" | "lctrl" | "rctrl" | "leftctrl" | "rightctrl" => "ctrl".into(),
        "lshift" | "rshift" | "leftshift" | "rightshift" => "shift".into(),
        "menu" | "lalt" | "ralt" | "leftalt" | "rightalt" => "alt".into(),
        "super" | "cmd" | "meta" | "lwin" | "rwin" | "leftwin" | "rightwin" => "win".into(),
        "return" => "enter".into(),
        "escape" => "esc".into(),
        "del" => "delete".into(),
        other => other.to_string(),
    }
}

/// 组合键是否命中黑名单。
///
/// 比对的是**归一化后的键集合**而不是原始拼写，所以同义写法与左右变体一律命中。
///
/// 刻意不用「子集」判定（`combo ⊆ keys`）：`ctrl+alt` 本身是合法且常用的组合，
/// 按子集判会把它误杀；而多出来的键（`ctrl+alt+shift+delete`）在 Windows 上不
/// 触发安全序列，属于用户真的想按的东西。
pub fn is_blocked_combo(parts: &[String]) -> bool {
    let canon: Vec<String> = parts.iter().map(|p| canon_key(p)).collect();
    BLOCKED_COMBOS.iter().any(|combo| {
        combo.len() == canon.len() && combo.iter().all(|k| canon.contains(&k.to_string()))
    })
}

/// 解析 `text` 形式的修饰键（`"ctrl+shift"` / `"shift"`）。
fn parse_modifiers(text: &str) -> Result<Vec<u16>, String> {
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for part in split_key_sequence(text) {
        let vk = vk_of(&part).ok_or_else(|| {
            format!(
                "Unknown modifier key {part:?}. Use names like ctrl, shift, alt, win, or the \
                 left/right variants (lctrl, rshift, ...)."
            )
        })?;
        out.push(vk);
    }
    Ok(out)
}

/// 把 `text` 拆成键名序列。
///
/// # 为什么不能直接 `split(['+', '-'])`
///
/// 上一版把 `-` 也当分隔符，于是 **`-` 这个键本身永远发不出去**：`shift+-`
/// （减号）被拆成 `["shift", "", ""]`，空段被过滤，只剩一个 shift；`ctrl+-` 同理
/// 只剩 ctrl。症状与「扩展键漏标」一样是静默的——`SendInput` 返回成功，但目标
/// 应用没收到减号，而模型以为按到了。
///
/// 现在按 `+` 切开后，只在「这一段本身不是已知键名」时**再**按 `-` 切一次：
/// - `ctrl+shift+t` → 三段，都是已知键名 ✓
/// - `ctrl-shift-t` → 一段但不是键名 → 按 `-` 切成三段 ✓
/// - `shift+-` / `ctrl+-` / `-` → 减号段是已知键名（`vk_of("-")`）→ 原样保留 ✓
///
/// 前提是 `vk_of` 的名字表里没有任何含 `-` 的键名（现在确实没有，连写形式一律
/// 用下划线：`page_up` / `arrow_left` / `num_lock`），所以 `-` 只可能是「减号键」
/// 或「分隔符」二者之一，不会歧义。
fn split_key_sequence(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for chunk in text.split('+') {
        let chunk = chunk.trim();
        if chunk.is_empty() {
            continue;
        }
        if vk_of(chunk).is_some() || !chunk.contains('-') {
            out.push(chunk.to_string());
        } else {
            for sub in chunk.split('-').map(str::trim).filter(|s| !s.is_empty()) {
                out.push(sub.to_string());
            }
        }
    }
    out
}

/// 解析 `key` 工具的按键序列：`"ctrl+shift+t"` → `[ctrl, shift, t]` 的 VK 码。
fn parse_key_combo(text: &str) -> Result<Vec<u16>, String> {
    let parts = split_key_sequence(text);
    if parts.is_empty() {
        return Err("No key was given. Pass e.g. \"enter\", \"ctrl+c\" or \"alt+tab\".".into());
    }
    if is_blocked_combo(&parts) {
        return Err(format!(
            "The key combination {text:?} is blocked: locking the screen, signing out, \
             force-killing applications and quitting an application are not something \
             computer control may do on the user's behalf. Tell the user to do it themselves \
             if they really want it."
        ));
    }
    let mut out = Vec::new();
    for part in &parts {
        let vk = vk_of(part).ok_or_else(|| {
            format!(
                "Unknown key {part:?}. Use names like enter, tab, esc, f1..f16, arrows, \
                 home/end, pageup/pagedown, a single letter or digit, or a modifier \
                 (ctrl/shift/alt/win)."
            )
        })?;
        out.push(vk);
    }
    Ok(out)
}

/// 从工具参数里取坐标（截图像素空间）。
fn coordinate(args: &serde_json::Value, field: &str) -> Result<(f64, f64), String> {
    let v = args.get(field).ok_or_else(|| {
        format!("`{field}` is required: [x, y] in pixels read from the most recent screenshot.")
    })?;
    let arr = v.as_array().ok_or_else(|| {
        format!("`{field}` must be an array of two integers, e.g. [640, 360]; got {v}.")
    })?;
    if arr.len() != 2 {
        return Err(format!(
            "`{field}` must have exactly 2 elements [x, y]; got {}.",
            arr.len()
        ));
    }
    let x = arr[0]
        .as_f64()
        .ok_or_else(|| format!("`{field}[0]` must be a number; got {}.", arr[0]))?;
    let y = arr[1]
        .as_f64()
        .ok_or_else(|| format!("`{field}[1]` must be a number; got {}.", arr[1]))?;
    Ok((x, y))
}

/// 取可选帧号。
///
/// # 给了但不是整数 = 报错，不是「忽略它」
///
/// 上一版用 `and_then(as_u64)`：模型传 `"frame": "12"`（字符串）或 `-1` 时静默
/// 回落成「最近一帧」。这违反了本模块的整个立身之本——**绝不尽力猜**。模型明确
/// 说了「我要第 12 帧」，而第 12 帧可能早已被淘汰；悄悄换成最近一帧意味着点击
/// 落在一张它没看过的图上，坐标却仍按第 12 帧的几何换算。
///
/// 缺失（`None`）才是真正的「用最近一帧」。
fn frame_id(args: &serde_json::Value) -> Result<Option<u64>, String> {
    match args.get("frame") {
        None => Ok(None),
        Some(v) => v.as_u64().map(Some).ok_or_else(|| {
            format!(
                "`frame` must be the integer id `screenshot` returned; got {v}. Omit `frame` to \
                 use the most recent screenshot."
            )
        }),
    }
}

/// 把截图像素坐标解析成虚拟桌面像素坐标。
///
/// 这一步是整个坐标契约的落点：先按帧号取出**模型看过的那一帧**（拒绝过期 /
/// 跨会话 / 几何已变），再用**那一帧冻结的几何**换算，最后确认结果仍在当前
/// 虚拟桌面内。任何一步不成立都返回可执行的拒绝文本，绝不「尽力猜」。
async fn resolve_point(
    ctx: &ToolContext,
    args: &serde_json::Value,
    field: &str,
) -> Result<(VirtualDesktop, i32, i32), String> {
    let (ix, iy) = coordinate(args, field)?;
    let wanted = frame_id(args)?;
    let live_vd = imp::virtual_desktop().await.map_err(|e| e.to_string())?;
    let live_geo = DisplayGeometry {
        origin_x: live_vd.origin_x,
        origin_y: live_vd.origin_y,
        width: live_vd.width,
        height: live_vd.height,
    };
    let frame = frames()
        .resolve(&ctx.root_session_id, wanted, &live_geo)
        .map_err(|e| e.to_string())?;
    let (sx, sy) = live_vd
        .image_to_screen(
            ix,
            iy,
            frame.image_w,
            frame.image_h,
            frame.geometry.origin_x,
            frame.geometry.origin_y,
            frame.geometry.width,
            frame.geometry.height,
        )
        .ok_or_else(|| {
            format!(
                "Coordinates [{ix}, {iy}] are outside the screenshot they were read from \
                 (frame {} is {}x{}). Call `screenshot` again and read coordinates from that \
                 image.",
                frame.id, frame.image_w, frame.image_h
            )
        })?;
    Ok((live_vd, sx, sy))
}

/// 审计一行（仅在有会话目录时落盘）。
///
/// 审计是安全功能而不是调试日志：出了「它自己点了我没让它点的东西」这种争议，
/// 用户要能逐条复核「哪一帧、什么坐标、什么动作」。
fn audit(ctx: &ToolContext, action: &str, detail: serde_json::Value) {
    let line = json!({
        "ts": chrono::Utc::now().timestamp_millis(),
        "run": ctx.run_id,
        "action": action,
        "detail": detail,
    });
    tracing::info!(target: "computer", session = %ctx.root_session_id, action = %action, detail = %line["detail"], "computer action");
    if let Some(dir) = ctx.session_dir.as_ref() {
        let path = dir.join("computer-audit.ndjson");
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            use std::io::Write;
            let _ = writeln!(f, "{line}");
        }
    }
}

/// 截图：编码成 data URL 走视觉通道，并把这一帧登记进注册表。
///
/// `whole_desktop = false` 时只截**当前前台窗口**。窗口截图像素远小于整块虚拟桌面，
/// 坐标空间是这张图自己的像素；模型按图读坐标，服务端用这张图冻结的几何换算。
/// 没有前台窗口时退回整屏，不让模型拿到一张空图。
///
/// 前台窗口必须问 [`imp::foreground_window_sync`]，**不能**用
/// [`imp::list_windows`] 的清单挑：`list_windows` 给模型看时会滤掉无标题 / 小尺寸
/// 窗口，而开始菜单、右键菜单、悬浮提示都属于这一类——点开菜单之后菜单本身恰好被
/// 滤掉，于是截图退回某个不相干的窗口，模型看到的是一张与它刚做的动作无关的图。
async fn do_screenshot(ctx: &ToolContext, whole_desktop: bool) -> ToolOutput {
    if let Err(e) = imp::preflight().await {
        return ToolOutput::err(e.to_string());
    }
    let vd = match imp::virtual_desktop().await {
        Ok(v) => v,
        Err(e) => return ToolOutput::err(e.to_string()),
    };
    let budget = max_long_edge_for(vd.width as u32, vd.height as u32);
    // 窗口截图的重试必须仍截同一个窗口。中途改成整屏，返回图的坐标空间就变了，
    // 模型按第一张图读到的点会对不上。
    let target = if whole_desktop {
        None
    } else {
        tokio::task::spawn_blocking(imp::foreground_window_sync)
            .await
            .ok()
            .filter(|hwnd| *hwnd != 0)
    };
    let cap = match capture_target(target, budget).await {
        Ok(c) => c,
        Err(e) => return ToolOutput::err(e.to_string()),
    };

    // 体积闸门：PNG 经 base64 放大 4/3 后**每轮请求都会整段重发**（截图进了
    // `messages`）。压缩器只回收**更早批次**的旧帧（见
    // `compress::drop_stale_tool_images`，当前这一批整组保留），所以尾部那几张截图
    // 仍然每轮都在请求体里。像素预算管不住 PNG 体积：满屏噪点 / 渐变时，同尺寸的
    // PNG 可以比典型值大一个数量级。
    //
    // 上一版这里直接拒绝，注释却写着「降一档重编再试」——实现与承诺不符，而且
    // 那句拒绝本身是**死路**：它让模型「请用户关掉不需要的窗口」，可模型连屏幕
    // 都还没看到，根本不知道该关什么，用户也只会一脸茫然。
    //
    // 现在真的降一档重截：字节超限几乎总是「画面太花」，缩小长边能显著压体积，
    // 而坐标契约靠 `image_w/h` 换算，缩不缩都不影响模型读像素。
    const MAX_PNG_BYTES: usize = 1_500_000;
    let mut cap = cap;
    if cap.png.len() > MAX_PNG_BYTES {
        // 首次就超限：按 60% 长边重截一次。`budget == 0` 表示原生尺寸已在 token
        // 预算内（屏幕小），此时从原生尺寸算 60%，否则会算出 0 = 不缩放，白重截。
        let native = vd.width.max(vd.height) as u32;
        let smaller = ((if budget == 0 { native } else { budget }) * 6 / 10).max(1);
        match capture_target(target, smaller).await {
            Ok(retry) if retry.png.len() <= MAX_PNG_BYTES => {
                tracing::warn!(
                    target: "computer",
                    session = %ctx.root_session_id,
                    first_bytes = cap.png.len(),
                    retry_bytes = retry.png.len(),
                    retry_edge = smaller,
                    "screenshot exceeded the byte ceiling; re-captured at a smaller long edge"
                );
                cap = retry;
            }
            Ok(retry) => {
                return ToolOutput::err(format!(
                    "This screenshot is {} KB even after shrinking it to {}x{} ({} KB), above the \
                     {} KB ceiling for one image. The screen is showing too much fine detail \
                     (photos, video or gradients) to send as one frame. Accomplish what you can \
                     with the tools you have and tell the user this part needs a less busy screen.",
                    cap.png.len() / 1024,
                    retry.image_w,
                    retry.image_h,
                    retry.png.len() / 1024,
                    MAX_PNG_BYTES / 1024
                ));
            }
            Err(e) => return ToolOutput::err(e.to_string()),
        }
    }

    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(&cap.png);
    let sha = hex::encode(digest);

    let desktop = DisplayGeometry {
        origin_x: vd.origin_x,
        origin_y: vd.origin_y,
        width: vd.width,
        height: vd.height,
    };
    let frame = frames().issue(
        &ctx.root_session_id,
        cap.image_w,
        cap.image_h,
        cap.geometry,
        desktop,
        sha.clone(),
    );

    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&cap.png);
    let url = format!("data:image/png;base64,{b64}");

    audit(
        ctx,
        "screenshot",
        json!({
            "frame": frame.id,
            "image": [cap.image_w, cap.image_h],
            "screen": [cap.geometry.width, cap.geometry.height],
            "sha256": sha,
        }),
    );

    // 文本里**不给缩放比例**：只给帧号，让模型用它配对坐标。
    //
    // 「Desktop: … at origin」**必须删掉**：窗口截图时 `cap.geometry` 是窗口区域，
    // 不是虚拟桌面；把它写成 Desktop，等于给模型一个「桌面原点」，模型会拿它去做
    // 算术——而这正是本模块明令禁止的（见 `coordinate_desc`）。帧几何服务端冻结，
    // 模型完全不需要知道屏幕坐标。
    let text = format!(
        "Screenshot captured — frame {id}. Read pixel coordinates directly from this image; \
         the server maps them to the screen. Use `frame: {id}` on the next action, or omit \
         `frame` to use the most recent screenshot.\n\
         Image: {w}x{h} px. This frame shows {scope}; anything outside it is not in the image.\n\
         Screenshots are expensive: take one, then issue the actions you can already plan, then \
         look at the verification image the batch returns.",
        id = frame.id,
        w = cap.image_w,
        h = cap.image_h,
        scope = if whole_desktop {
            "the whole desktop"
        } else {
            "the foreground window only"
        },
    );
    ToolOutput::ok_with_images(text, vec![url])
}

/// 这些动作改变屏幕，批末需要一张验证图。
///
/// `wait` / `cursor_position` / `list_windows` 不改变屏幕，不为它们单独拍。
/// `screenshot` 自己已经是一张图。
pub fn action_needs_verification(name: &str) -> bool {
    matches!(
        name,
        "left_click"
            | "right_click"
            | "middle_click"
            | "double_click"
            | "triple_click"
            | "mouse_move"
            | "left_click_drag"
            | "left_mouse_down"
            | "left_mouse_up"
            | "scroll"
            | "type"
            | "key"
            | "hold_key"
    )
}

/// 一批电脑控制动作结束后补的那一张验证图。
///
/// 借鉴 Codex / Qoder：一批动作只回一张「做完之后的屏幕」，模型不必为每个动作再
/// 调一次 `screenshot`。截图失败返回 `None`，调用方保留动作本身的文本结果。
pub async fn verification_shot(ctx: &ToolContext) -> Option<ToolOutput> {
    let output = do_screenshot(ctx, false).await;
    if output.is_error || output.image_urls.is_empty() {
        None
    } else {
        Some(output)
    }
}

/// 截指定窗口；`None` 是整块虚拟桌面。
async fn capture_target(
    hwnd: Option<isize>,
    max_long_edge: u32,
) -> Result<crate::computer::imp::Capture, crate::computer::imp::PlatformError> {
    match hwnd {
        Some(hwnd) => imp::capture_window(hwnd, max_long_edge).await,
        None => imp::capture(max_long_edge).await,
    }
}

/// 模型显式要整屏时才拍整屏。缺省、以及无法识别的值，都走前台窗口。
fn whole_desktop_requested(args: &serde_json::Value) -> bool {
    matches!(
        args.get("scope").and_then(|v| v.as_str()),
        Some("desktop" | "screen" | "all")
    )
}

/// 列出可见窗口。
///
/// 这是「能用窗口信息就别先看整屏」的入口：模型先拿到标题、位置和前台标记，
/// 再决定截哪一个。清单不含像素，成本是几十字节而不是一张图。
async fn do_list_windows(ctx: &ToolContext) -> ToolOutput {
    if let Err(e) = imp::preflight().await {
        return ToolOutput::err(e.to_string());
    }
    match imp::list_windows().await {
        Ok(windows) if windows.is_empty() => ToolOutput::ok(
            "No visible top-level window. Call `screenshot` with `scope: \"desktop\"` if you \
             still need to see the screen.",
        ),
        Ok(windows) => {
            let lines: Vec<String> = windows
                .iter()
                .take(12)
                .map(|w| {
                    format!(
                        "- {} hwnd={} {}x{} at ({},{}){}",
                        w.title,
                        w.hwnd,
                        w.width,
                        w.height,
                        w.origin_x,
                        w.origin_y,
                        if w.foreground { " [foreground]" } else { "" }
                    )
                })
                .collect();
            audit(ctx, "list_windows", json!({ "count": windows.len() }));
            ToolOutput::ok(format!(
                "Visible windows ({}). `screenshot` without `scope` captures the foreground \
                 window, which is cheaper than the whole desktop. Pass `scope: \"desktop\"` \
                 only when the target is not inside that window.\n{}",
                windows.len(),
                lines.join("\n")
            ))
        }
        Err(e) => ToolOutput::err(e.to_string()),
    }
}

/// 统一执行入口：所有 member 工具都走这里。
async fn run_action(name: &str, args: &serde_json::Value, ctx: &ToolContext) -> ToolOutput {
    // 开关门控放在最前面：关闭时连截图都不做（截图会拍到用户屏幕）。
    //
    // 【实时性】gate 是 run 启动快照，用户在本轮执行途中关掉开关时它不会变。
    // 所以先查实时表（`/web/chat/computer/select` 写入），查不到才回落快照。
    // 少了这一步，「关掉立即生效」就是一句空话：模型会在本 run 剩余时间里继续
    // 点用户的屏幕。
    let enabled = ctx.computer_live();
    if !enabled {
        return disabled_output(name);
    }

    match name {
        "list_windows" => return do_list_windows(ctx).await,
        "screenshot" => return do_screenshot(ctx, whole_desktop_requested(args)).await,
        "stop_computer_control" => {
            imp::release_all().await;
            frames().clear_session(&ctx.root_session_id);
            audit(ctx, "stop", json!({}));
            return ToolOutput::ok(
                "Computer control stopped: held keys and mouse buttons were released and the \
                 screenshot registry was cleared. Tell the user to press Esc or switch the \
                 toggle off if they want it to stay off.",
            );
        }
        "cursor_position" => match imp::cursor_position().await {
            Ok((x, y)) => {
                // 光标位置是**屏幕**坐标，不能直接当截图像素用；必须明确说清。
                return ToolOutput::ok(format!(
                    "Cursor is at screen position ({x}, {y}) in desktop pixels. This is NOT \
                     screenshot pixel space — do not pass it as a coordinate. Call \
                     `list_windows` to see which window is in front, then `screenshot` and read \
                     coordinates from that image."
                ));
            }
            Err(e) => return ToolOutput::err(e.to_string()),
        },
        "wait" => {
            let ms = args
                .get("duration_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(1000);
            let ms = ms.clamp(1, 10_000);
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
            return ToolOutput::ok(format!(
                "Waited {ms} ms. A wait returns no image of its own, but the batch's \
                 verification image is captured after it, so that image shows the result."
            ));
        }
        _ => {}
    }

    // 其余动作都要落点：先解析坐标 / 按键，再执行。
    let result: Result<String, String> = async {
        match name {
            "left_click" | "right_click" | "middle_click" | "double_click" | "triple_click" => {
                let (button, count) = match name {
                    "left_click" => (MouseButton::Left, 1),
                    "right_click" => (MouseButton::Right, 1),
                    "middle_click" => (MouseButton::Middle, 1),
                    "double_click" => (MouseButton::Left, 2),
                    _ => (MouseButton::Left, 3),
                };
                let mods =
                    parse_modifiers(args.get("text").and_then(|v| v.as_str()).unwrap_or(""))?;
                let (vd, x, y) = resolve_point(ctx, args, "coordinate").await?;
                imp::click(&vd, x, y, button, count, &mods)
                    .await
                    .map_err(|e| e.to_string())?;
                audit(ctx, name, json!({"screen": [x, y], "modifiers": mods}));
                Ok(format!(
                    "{name} dispatched at screen ({x}, {y}). A verification image is attached to \
                     the last action in this batch — do not call `screenshot` unless that image \
                     does not show the result."
                ))
            }
            "mouse_move" => {
                let (vd, x, y) = resolve_point(ctx, args, "coordinate").await?;
                imp::mouse_move(&vd, x, y)
                    .await
                    .map_err(|e| e.to_string())?;
                audit(ctx, name, json!({"screen": [x, y]}));
                Ok(format!(
                    "Pointer moved to screen ({x}, {y}). A verification image follows the last \
                     action in this batch."
                ))
            }
            "left_click_drag" => {
                let (vd, x1, y1) = resolve_point(ctx, args, "start_coordinate").await?;
                let (_, x2, y2) = resolve_point(ctx, args, "coordinate").await?;
                imp::drag(&vd, x1, y1, x2, y2)
                    .await
                    .map_err(|e| e.to_string())?;
                audit(ctx, name, json!({"from": [x1, y1], "to": [x2, y2]}));
                Ok(format!(
                    "Dragged from screen ({x1}, {y1}) to ({x2}, {y2}). A verification image \
                     follows the last action in this batch. Some shell surfaces (Start menu \
                     tiles, pinned taskbar buttons) ignore synthetic drags."
                ))
            }
            "left_mouse_down" => {
                imp::button(true).await.map_err(|e| e.to_string())?;
                audit(ctx, name, json!({}));
                Ok(
                    "Left mouse button pressed and held. Call `left_mouse_up` to release it."
                        .into(),
                )
            }
            "left_mouse_up" => {
                imp::button(false).await.map_err(|e| e.to_string())?;
                audit(ctx, name, json!({}));
                Ok("Left mouse button released.".into())
            }
            "scroll" => {
                let (vd, x, y) = resolve_point(ctx, args, "coordinate").await?;
                let dir = match args.get("scroll_direction").and_then(|v| v.as_str()) {
                    Some("up") => ScrollDirection::Up,
                    Some("down") | None => ScrollDirection::Down,
                    Some("left") => ScrollDirection::Left,
                    Some("right") => ScrollDirection::Right,
                    Some(other) => {
                        return Err(format!(
                            "Unknown scroll_direction {other:?}; use up, down, left or right."
                        ))
                    }
                };
                let amount = args
                    .get("scroll_amount")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(3) as u32;
                imp::scroll(&vd, x, y, dir, amount)
                    .await
                    .map_err(|e| e.to_string())?;
                audit(ctx, name, json!({"screen": [x, y], "amount": amount}));
                Ok(format!(
                    "Scrolled at screen ({x}, {y}). A verification image follows the last action \
                     in this batch."
                ))
            }
            "type" => {
                let text = args
                    .get("text")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "`text` is required: the string to type.".to_string())?;
                if text.is_empty() {
                    return Err("`text` is empty; nothing to type.".into());
                }
                // 长度上限：每个字符是一次 `SendInput`，一次调用里塞十万个字符会
                // 把输入队列灌满、把目标应用卡死，而模型对此毫无察觉（`type` 的
                // 返回只说「已送达」）。长文本应当分批并逐批验证。
                const MAX_TYPE_CHARS: usize = 4_000;
                let chars = text.chars().count();
                if chars > MAX_TYPE_CHARS {
                    return Err(format!(
                        "`text` is {chars} characters, above the {MAX_TYPE_CHARS}-character limit \
                         for one call. Send it in several batches of at most {MAX_TYPE_CHARS} \
                         characters, verifying with `screenshot` between batches."
                    ));
                }
                imp::type_text(text).await.map_err(|e| e.to_string())?;
                // 审计里不落全文：typed text 可能是密码。只记长度与是否含换行。
                audit(
                    ctx,
                    "type",
                    json!({"chars": chars, "multiline": text.contains('\n')}),
                );
                Ok(format!(
                    "Typed {chars} characters into whatever currently has keyboard focus. A \
                     verification image follows the last action in this batch."
                ))
            }
            "key" => {
                let text = args.get("text").and_then(|v| v.as_str()).ok_or_else(|| {
                    "`text` is required, e.g. \"enter\" or \"ctrl+c\".".to_string()
                })?;
                let keys = parse_key_combo(text)?;
                let repeat = args.get("repeat").and_then(|v| v.as_u64()).unwrap_or(1);
                let repeat = repeat.clamp(1, 20);
                for _ in 0..repeat {
                    imp::press_keys(&keys, 0).await.map_err(|e| e.to_string())?;
                }
                audit(ctx, "key", json!({"combo": text, "repeat": repeat}));
                Ok(format!(
                    "Sent {text:?} x{repeat}. A verification image follows the last action in \
                     this batch."
                ))
            }
            "hold_key" => {
                let text = args
                    .get("text")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "`text` is required, e.g. \"shift\".".to_string())?;
                let keys = parse_key_combo(text)?;
                let secs = args.get("duration").and_then(|v| v.as_f64()).unwrap_or(1.0);
                let ms = (secs.clamp(0.0, 10.0) * 1000.0) as u64;
                imp::press_keys(&keys, ms)
                    .await
                    .map_err(|e| e.to_string())?;
                audit(ctx, "hold_key", json!({"combo": text, "ms": ms}));
                Ok(format!(
                    "Held {text:?} for {ms} ms, then released. A verification image follows the \
                     last action in this batch."
                ))
            }
            other => Err(format!("Unknown computer action: {other}")),
        }
    }
    .await;

    match result {
        // 不在每个动作后附截图。同一批里的工具结果还没写进上下文，每个动作各附
        // 一张会把「一批只回一张图」做反。批末由调用方补一张，见
        // `react::attach_computer_verification`。
        Ok(text) => ToolOutput::ok(text),
        Err(e) => ToolOutput::err(e),
    }
}

// ───────────────────────────── schema ─────────────────────────────

/// 坐标字段的公共描述。
///
/// **刻意不给任何缩放比例 / 屏幕分辨率数字**（Claude Code `COORDINATES.md` 的
/// 核心原则）：给模型一个可用来做算术的数，它就会自己换算，而它的换算永远不如
/// 服务端准。
fn coordinate_desc() -> &'static str {
    "(x, y): horizontal and vertical pixel position read directly from the most recent \
     screenshot image, measured from its top-left corner. The server maps it to the screen; \
     do not scale or adjust it."
}

fn coordinate_schema() -> serde_json::Value {
    json!({
        "type": "array",
        "items": {"type": "integer"},
        "minItems": 2,
        "maxItems": 2,
        "description": coordinate_desc()
    })
}

fn frame_schema() -> serde_json::Value {
    json!({
        "type": "integer",
        "description": "Frame id returned by `screenshot`. Omit to use the most recent screenshot."
    })
}

fn modifier_schema() -> serde_json::Value {
    json!({
        "type": "string",
        "description": "Modifier keys held during the click, e.g. \"shift\" or \"ctrl+shift\". \
                        Omit for a plain click."
    })
}

/// 一个 member 工具：名字、描述、schema 与 `readonly` 属性。
struct ComputerTool {
    name: &'static str,
    description: &'static str,
    schema: fn() -> serde_json::Value,
    readonly: bool,
}

#[async_trait]
impl Tool for ComputerTool {
    fn name(&self) -> &str {
        self.name
    }
    fn description(&self) -> &str {
        self.description
    }
    fn parameters_schema(&self) -> serde_json::Value {
        (self.schema)()
    }
    fn readonly(&self) -> bool {
        self.readonly
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        run_action(self.name, &args, ctx).await
    }
}

fn click_schema() -> serde_json::Value {
    json!({
        "type": "object",
        "properties": {
            "coordinate": coordinate_schema(),
            "text": modifier_schema(),
            "frame": frame_schema()
        },
        "required": ["coordinate"],
        "additionalProperties": false
    })
}

fn simple_coordinate_schema() -> serde_json::Value {
    json!({
        "type": "object",
        "properties": {
            "coordinate": coordinate_schema(),
            "frame": frame_schema()
        },
        "required": ["coordinate"],
        "additionalProperties": false
    })
}

fn no_arg_schema() -> serde_json::Value {
    json!({ "type": "object", "properties": {}, "additionalProperties": false })
}

fn screenshot_schema() -> serde_json::Value {
    json!({
        "type": "object",
        "properties": {
            "scope": {
                "type": "string",
                "enum": ["window", "desktop"],
                "description": "window (default) captures the foreground window only, which is much smaller. desktop captures the whole virtual desktop — use it only when the target is not inside the foreground window."
            }
        },
        "additionalProperties": false
    })
}

/// 全部 member 工具。
pub fn tools() -> Vec<std::sync::Arc<dyn Tool>> {
    let click = |name: &'static str, desc: &'static str| ComputerTool {
        name,
        description: desc,
        schema: click_schema,
        readonly: false,
    };
    vec![
        std::sync::Arc::new(ComputerTool {
            name: "list_windows",
            description: "List visible top-level windows (title, size, position, which one is in \
                          front). Call this before a screenshot when you do not yet know which \
                          window holds the target — it costs text, not an image.",
            schema: no_arg_schema,
            readonly: true,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "screenshot",
            description: "Capture the foreground window and return it as an image. Pass \
                          scope=desktop only when the target is not inside that window. Take one \
                          before any action that needs coordinates. Clicks, drags, scrolls and \
                          typing already return a verification image, so do not screenshot after \
                          every action.",
            schema: screenshot_schema,
            readonly: true,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "cursor_position",
            description: "Report where the mouse pointer currently is, in desktop pixels. \
                          Read-only. This is NOT screenshot pixel space — use it to diagnose, \
                          not as a coordinate.",
            schema: no_arg_schema,
            readonly: true,
        }),
        std::sync::Arc::new(click(
            "left_click",
            "Left-click at a coordinate read from the most recent screenshot. The pointer \
             travels there along a short timed path before the button goes down — do not \
             insert a mouse_move first.",
        )),
        std::sync::Arc::new(click(
            "right_click",
            "Right-click at a coordinate read from the most recent screenshot (opens the \
             context menu).",
        )),
        std::sync::Arc::new(click(
            "middle_click",
            "Middle-click at a coordinate read from the most recent screenshot.",
        )),
        std::sync::Arc::new(click(
            "double_click",
            "Double-click at a coordinate read from the most recent screenshot.",
        )),
        std::sync::Arc::new(click(
            "triple_click",
            "Triple-click at a coordinate read from the most recent screenshot (usually selects \
             a whole line or paragraph).",
        )),
        std::sync::Arc::new(ComputerTool {
            name: "mouse_move",
            description: "Move the pointer to a coordinate without pressing anything (hover). \
                          The pointer travels along a short timed path; a click already does \
                          this, so do not move and then click the same point.",
            schema: simple_coordinate_schema,
            readonly: false,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "left_click_drag",
            description: "Move to `start_coordinate`, press, travel along a timed path to \
                          `coordinate`, then release. Some shell surfaces (Start menu tiles, \
                          pinned taskbar buttons) ignore synthetic drags — prefer their \
                          right-click menu.",
            schema: || {
                json!({
                    "type": "object",
                    "properties": {
                        "start_coordinate": coordinate_schema(),
                        "coordinate": coordinate_schema(),
                        "frame": frame_schema()
                    },
                    "required": ["start_coordinate", "coordinate"],
                    "additionalProperties": false
                })
            },
            readonly: false,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "left_mouse_down",
            description: "Press and hold the left mouse button at the pointer's current \
                          position. Always pair it with `left_mouse_up`.",
            schema: no_arg_schema,
            readonly: false,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "left_mouse_up",
            description: "Release the left mouse button.",
            schema: no_arg_schema,
            readonly: false,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "scroll",
            description: "Scroll at a coordinate. `scroll_amount` is in wheel notches (default 3).",
            schema: || {
                json!({
                    "type": "object",
                    "properties": {
                        "coordinate": coordinate_schema(),
                        "scroll_direction": {
                            "type": "string",
                            "enum": ["up", "down", "left", "right"],
                            "description": "Direction to scroll; defaults to down."
                        },
                        "scroll_amount": {
                            "type": "integer",
                            "description": "Wheel notches, clamped to 1..20; defaults to 3."
                        },
                        "frame": frame_schema()
                    },
                    "required": ["coordinate"],
                    "additionalProperties": false
                })
            },
            readonly: false,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "type",
            description: "Type text into whatever currently has keyboard focus. Text goes in as \
                          Unicode, so it works regardless of keyboard layout or input method. \
                          Click the target first — focus is not verified for you. Never type \
                          passwords or payment details.",
            schema: || {
                json!({
                    "type": "object",
                    "properties": {
                        "text": {"type": "string", "description": "The text to type."}
                    },
                    "required": ["text"],
                    "additionalProperties": false
                })
            },
            readonly: false,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "key",
            description: "Press a key or combination, e.g. \"enter\", \"ctrl+c\", \"alt+tab\", \
                          \"f5\". Combinations that lock the screen, sign out or force-quit \
                          applications are refused.",
            schema: || {
                json!({
                    "type": "object",
                    "properties": {
                        "text": {
                            "type": "string",
                            "description": "Key or combination, e.g. \"enter\" or \"ctrl+shift+t\"."
                        },
                        "repeat": {
                            "type": "integer",
                            "description": "How many times to press it, clamped to 1..20; defaults to 1."
                        }
                    },
                    "required": ["text"],
                    "additionalProperties": false
                })
            },
            readonly: false,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "hold_key",
            description: "Hold a key or combination for a number of seconds, then release it.",
            schema: || {
                json!({
                    "type": "object",
                    "properties": {
                        "text": {"type": "string", "description": "Key or combination to hold."},
                        "duration": {
                            "type": "number",
                            "description": "Seconds to hold, clamped to 0..10; defaults to 1."
                        }
                    },
                    "required": ["text"],
                    "additionalProperties": false
                })
            },
            readonly: false,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "wait",
            description: "Wait for a number of milliseconds (max 10000) so the UI can settle. \
                          Returns no image — call `screenshot` afterwards to observe.",
            schema: || {
                json!({
                    "type": "object",
                    "properties": {
                        "duration_ms": {"type": "integer", "description": "Milliseconds, clamped to 1..10000."}
                    },
                    "additionalProperties": false
                })
            },
            readonly: true,
        }),
        std::sync::Arc::new(ComputerTool {
            name: "stop_computer_control",
            description: "Release every held key and mouse button and forget the screenshots \
                          taken so far. Call this when the task is done or when something went \
                          wrong, so nothing stays pressed.",
            schema: no_arg_schema,
            readonly: false,
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_registered_name_is_declared() {
        let registry = tools();
        let names: Vec<&str> = registry.iter().map(|t| t.name()).collect();
        for declared in COMPUTER_TOOL_NAMES {
            assert!(
                names.contains(declared),
                "{declared} declared but not registered"
            );
        }
        for n in &names {
            assert!(
                is_computer_tool(n),
                "{n} registered but not in COMPUTER_TOOL_NAMES"
            );
        }
        assert_eq!(names.len(), COMPUTER_TOOL_NAMES.len());
    }

    #[test]
    fn token_budget_is_met_by_the_chosen_edge() {
        // 1920x1080：按「长边 1568」缩会得到 1568x882 = 56x32 = 1792 token，超限。
        // 按 token 上限算出的长边必须真的落在预算内。
        let edge = max_long_edge_for(1920, 1080);
        assert!(edge > 0, "1920x1080 must be downsampled");
        let w = edge;
        let h = ((edge as u64 * 1080) / 1920) as u32;
        let tokens = w.div_ceil(28) as u64 * h.div_ceil(28) as u64;
        assert!(
            tokens <= VISUAL_TOKEN_BUDGET,
            "edge {edge} -> {w}x{h} = {tokens} tokens"
        );
        // 再多一像素就必须超限（否则说明二分停早了）。
        let w2 = edge + 1;
        let h2 = ((w2 as u64 * 1080) / 1920) as u32;
        let t2 = w2.div_ceil(28) as u64 * h2.div_ceil(28) as u64;
        assert!(
            t2 > VISUAL_TOKEN_BUDGET || w2 >= 1920,
            "edge {edge} is not maximal: {t2}"
        );
    }

    #[test]
    fn small_screens_are_left_alone() {
        assert_eq!(max_long_edge_for(1024, 768), 0);
        assert_eq!(max_long_edge_for(0, 0), 0);
    }

    #[test]
    fn key_names_resolve() {
        assert_eq!(vk_of("ctrl"), Some(0x11));
        assert_eq!(vk_of("Enter"), Some(0x0D));
        assert_eq!(vk_of("f5"), Some(0x74));
        assert_eq!(vk_of("a"), Some(0x41));
        assert_eq!(vk_of("7"), Some(0x37));
        assert_eq!(vk_of("num0"), Some(0x60));
        assert_eq!(vk_of(";"), Some(0xBA));
        assert_eq!(vk_of("definitely-not-a-key"), None);
    }

    #[test]
    fn blocked_combos_are_matched_regardless_of_spelling() {
        for combo in [
            "ctrl+alt+delete",
            "control+alt+del",
            "Ctrl+Alt+Delete",
            "ctrl+shift+escape",
            "ctrl+shift+esc",
            "win+l",
            "super+l",
            "alt+f4",
        ] {
            let parts: Vec<String> = combo.split('+').map(|s| s.to_string()).collect();
            assert!(is_blocked_combo(&parts), "{combo} must be blocked");
        }
        // 正常组合键不能误伤。
        for combo in ["ctrl+c", "alt+tab", "ctrl+shift+t", "enter"] {
            let parts: Vec<String> = combo.split('+').map(|s| s.to_string()).collect();
            assert!(!is_blocked_combo(&parts), "{combo} must not be blocked");
        }
    }

    /// 黑名单表项必须本身是**归一化形式**。
    ///
    /// WHY: 判定是「归一化后的集合 == 表项」，所以表项写了非规范拼写就**永远匹配
    /// 不上**——而且是静默的，测试全绿、线上一个都拦不住。我把 `del` / `escape`
    /// 两条重复项删掉时正是踩到了这个：`canon_key` 把 `escape` 归一成 `esc`，而
    /// 表里写的是 `escape`，于是 `ctrl+shift+escape`（任务管理器）直接放行。
    /// 这条测试让表项拼错立刻红。
    #[test]
    fn blocklist_entries_are_already_canonical() {
        for combo in BLOCKED_COMBOS {
            for key in combo.iter() {
                assert_eq!(
                    &canon_key(key),
                    key,
                    "blocklist entry {key:?} is not canonical (canonical form is {:?}); \
                     it could never match",
                    canon_key(key)
                );
            }
        }
    }

    /// 黑名单不能被**左右修饰键别名**绕过。
    ///
    /// WHY 这是安全缺陷而不是拼写问题：`vk_of` 的别名表就是模型能用的词汇表，
    /// 而 `lctrl` / `lalt` / `rwin` 与通用名打的是同一组物理键。上一版只归一化了
    /// `lwin`，于是 `lctrl+lalt+delete`（锁屏）与 `rwin+l`（锁屏）都能直接发出去。
    /// 必须钉死：每个左右变体都仍然被拦。
    #[test]
    fn left_right_modifier_aliases_cannot_bypass_the_blocklist() {
        for combo in [
            "lctrl+lalt+delete",
            "rctrl+ralt+del",
            "leftctrl+leftalt+delete",
            "rightctrl+rightalt+delete",
            "lctrl+rshift+escape",
            "rwin+l",
            "leftwin+l",
            "lalt+f4",
            "ralt+f4",
        ] {
            let parts: Vec<String> = combo.split('+').map(|s| s.to_string()).collect();
            assert!(is_blocked_combo(&parts), "{combo} must be blocked");
            // 端到端：解析器（模型真正走的那条路）也必须拒绝，而不只是判定函数。
            assert!(
                parse_key_combo(combo).is_err(),
                "{combo} must be refused by parse_key_combo"
            );
        }
        // 反向：左右变体不该被误伤到正常组合键上。
        for combo in ["lctrl+c", "rshift+a", "lalt+tab"] {
            let parts: Vec<String> = combo.split('+').map(|s| s.to_string()).collect();
            assert!(!is_blocked_combo(&parts), "{combo} must not be blocked");
        }
    }

    /// `-` 既是分隔符也是减号键：后者必须发得出去。
    ///
    /// 上一版直接 `split(['+', '-'])`，`shift+-` 被拆成 `["shift","",""]`，空段过滤
    /// 后只剩一个 shift——`SendInput` 照样返回成功，但目标应用没收到减号。
    #[test]
    fn minus_key_survives_the_separator() {
        // 减号本身是已知键名（VK_OEM_MINUS），不能被当成分隔符吃掉。
        assert_eq!(vk_of("-"), Some(0xBD));
        assert_eq!(split_key_sequence("shift+-"), vec!["shift", "-"]);
        assert_eq!(split_key_sequence("ctrl+-"), vec!["ctrl", "-"]);
        assert_eq!(split_key_sequence("-"), vec!["-"]);
        // 端到端：两个键都必须真的进了解析结果。
        assert_eq!(parse_key_combo("shift+-").unwrap(), vec![0x10, 0xBD]);
        assert_eq!(parse_key_combo("ctrl+-").unwrap(), vec![0x11, 0xBD]);
        // 连字符写法仍然当分隔符（否则 `ctrl-shift-t` 会被当成一个未知键）。
        assert_eq!(
            split_key_sequence("ctrl-shift-t"),
            vec!["ctrl", "shift", "t"]
        );
        assert_eq!(
            parse_key_combo("ctrl-shift-t").unwrap(),
            vec![0x11, 0x10, 0x54]
        );
        // 普通组合键不受影响。
        assert_eq!(
            parse_key_combo("ctrl+shift+t").unwrap(),
            vec![0x11, 0x10, 0x54]
        );
        assert_eq!(parse_key_combo("alt+tab").unwrap(), vec![0x12, 0x09]);
    }

    /// `frame` 给了但不是整数 = 报错，绝不能静默回落「最近一帧」。
    ///
    /// 上一版用 `and_then(as_u64)`：模型写 `"frame": "12"` 或 `-1` 时会被悄悄换成
    /// 最近一帧，也就是**按一张它没看过的图去换算它给的坐标**。这直接违反本模块
    /// 的立身之本（「绝不尽力猜」）。只有缺失才等于「用最近一帧」。
    #[test]
    fn a_malformed_frame_id_is_refused_not_silently_replaced() {
        assert_eq!(frame_id(&json!({})).unwrap(), None);
        assert_eq!(frame_id(&json!({"frame": 12})).unwrap(), Some(12));
        for bad in [
            json!({"frame": "12"}),
            json!({"frame": -1}),
            json!({"frame": 1.5}),
            json!({"frame": null}),
        ] {
            let err = frame_id(&bad).unwrap_err();
            assert!(err.contains("must be the integer id"), "{bad} -> {err}");
        }
    }

    #[test]
    fn blocked_combo_is_refused_with_a_reason() {
        let err = parse_key_combo("ctrl+alt+delete").unwrap_err();
        assert!(err.contains("blocked"), "{err}");
        assert!(
            err.contains("themselves"),
            "must hand the action back to the user: {err}"
        );
    }

    #[test]
    fn unknown_key_lists_the_vocabulary() {
        let err = parse_key_combo("ctrl+banana").unwrap_err();
        assert!(err.contains("Unknown key"), "{err}");
        assert!(err.contains("enter"), "must show what is accepted: {err}");
    }

    #[test]
    fn empty_key_is_rejected() {
        assert!(parse_key_combo("").is_err());
        assert!(parse_key_combo("  ").is_err());
    }

    /// 会话删除必须清掉它的两张进程内表，否则长驻内核会随建删会话无界泄漏。
    ///
    /// WHY: `chat_sessions_delete` 已经在逐个清 `seq_counters` / `session_models` /
    /// `session_access`，理由是「按 sessionId 写入却从未在这里移除」。帧桶与实时
    /// 开关表是同一类状态，漏掉它们就是让旧会话的截图一直留在内存里。
    #[test]
    fn dropping_a_session_clears_both_tables() {
        let sid = "computer-drop-session-test";
        set_live(sid, true);
        frames().issue(
            sid,
            1280,
            720,
            DisplayGeometry {
                origin_x: 0,
                origin_y: 0,
                width: 1920,
                height: 1080,
            },
            DisplayGeometry {
                origin_x: 0,
                origin_y: 0,
                width: 1920,
                height: 1080,
            },
            "sha".into(),
        );
        assert_eq!(live_state(sid), Some(true));
        assert!(frames().latest(sid).is_some());

        drop_session(sid);

        assert_eq!(live_state(sid), None, "the live-table entry must be gone");
        assert!(
            frames().latest(sid).is_none(),
            "the frame bucket must be gone"
        );
        // 删掉之后回落到快照，而不是变成「默认允许」：删表项绝不能放宽任何东西。
        let ctx = gate_ctx(sid, false);
        assert!(
            !ctx.computer_live(),
            "a closed snapshot must stay closed after a drop"
        );
    }

    #[test]
    fn coordinate_parsing_is_strict() {
        assert_eq!(
            coordinate(&json!({"coordinate": [10, 20]}), "coordinate").unwrap(),
            (10.0, 20.0)
        );
        assert!(coordinate(&json!({}), "coordinate").is_err());
        assert!(coordinate(&json!({"coordinate": [1]}), "coordinate").is_err());
        assert!(coordinate(&json!({"coordinate": [1, 2, 3]}), "coordinate").is_err());
        assert!(coordinate(&json!({"coordinate": "10,20"}), "coordinate").is_err());
        assert!(coordinate(&json!({"coordinate": [null, 2]}), "coordinate").is_err());
    }

    #[test]
    fn schema_never_leaks_a_scaling_number() {
        // 坐标描述里不得出现任何**数字**：给模型一个可用来做算术的数，它就会自己
        // 换算，而它的换算永远不如服务端准（Claude Code `COORDINATES.md` 的核心
        // 原则）。「do not scale」这句必须留着——它是明确禁止，不是邀请。
        let desc = coordinate_desc();
        assert!(
            !desc.chars().any(|c| c.is_ascii_digit()),
            "no number may appear in the coordinate description: {desc}"
        );
        assert!(!desc.contains('%'), "{desc}");
        assert!(
            desc.contains("do not scale"),
            "the prohibition itself must stay: {desc}"
        );
    }

    #[test]
    fn disabled_output_is_actionable() {
        let out = disabled_output("left_click");
        assert!(out.is_error);
        assert!(out.text.contains("switched off"));
        assert!(
            out.text.contains("电脑控制"),
            "must name the toggle the user sees"
        );
        assert!(out.text.contains("Do not retry"));
    }

    #[test]
    fn every_tool_has_an_object_schema() {
        for t in tools() {
            let s = t.parameters_schema();
            assert_eq!(s["type"], "object", "{} must be an object schema", t.name());
            assert!(
                !t.description().is_empty(),
                "{} needs a description",
                t.name()
            );
        }
    }

    /// 电脑控制工具名**不得**与任何内置工具重名。
    ///
    /// WHY: 注册表是 built-in-first 且**不覆盖**（`register` 现在会拒绝重名），
    /// 所以一旦撞名，电脑控制工具会被静默丢弃——模型拿到的是另一个工具的 schema，
    /// 而 `is_computer_tool(name)` 仍然为真，于是**每次调用都被电脑控制门控拦住**，
    /// 报出「开关没开」，用户明明开着开关却看到这句话。撞名必须在这里就炸掉。
    #[test]
    fn computer_tool_names_never_collide_with_builtins() {
        let reg = crate::tools::ToolRegistry::default_registry();
        let defs = reg.definitions(
            &crate::config::PermissionSettings::default(),
            Some(&crate::tools::ToolGate::open().with_computer(true)),
        );
        for name in COMPUTER_TOOL_NAMES {
            let hits = defs.iter().filter(|d| d.function.name == *name).count();
            assert_eq!(hits, 1, "{name} must be offered exactly once, got {hits}");
        }
    }

    /// 实时开关表：只能**收窄**快照，绝不能凭空授权。
    ///
    /// 这是 P0 修复的核心不变式。用户在本轮执行途中关掉开关，下一个动作就必须
    /// 被拒——而 gate 是 run 启动快照不会变。反过来，一个快照为「关」的调用方
    /// （CLI / 子代理 / 循环任务）绝不能因为实时表里有一条 `true` 就拿到键鼠。
    #[test]
    fn live_switch_only_ever_narrows_the_snapshot() {
        let sid = "computer-live-narrow-test";
        set_live(sid, true);
        assert_eq!(live_state(sid), Some(true));
        set_live(sid, false);
        assert_eq!(live_state(sid), Some(false));
        // 从未写过 → None，调用方回落到快照。
        assert_eq!(live_state("never-touched-session"), None);
        set_live(sid, true);
        assert_eq!(live_state(sid), Some(true));
    }

    /// 一个 `ToolContext`：只填 `run_action` 的门控路径会读的字段。
    fn gate_ctx(root_session: &str, computer: bool) -> ToolContext {
        ToolContext {
            workspace: std::path::PathBuf::from("/kernel/workspace"),
            session_dir: None,
            root_session_dir: None,
            session_id: root_session.into(),
            tool_call_id: "call-cu".into(),
            run_id: "run-cu".into(),
            frame_tx: None,
            access_mode: "default".into(),
            access_override: None,
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: false,
            change_ledger: None,
            gate: Some(std::sync::Arc::new(
                crate::tools::ToolGate::open().with_computer(computer),
            )),
            subagent_depth: 0,
            root_session_id: root_session.into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        }
    }

    /// 开关关闭时，`run_action` 必须在**任何平台调用之前**就拒绝。
    ///
    /// 「连截图都不许拍」是这条门控存在的原因：截图会拍到用户的屏幕。测试用
    /// `screenshot` 验证——它在真实机器上必然能跑通，所以只要它返回了
    /// `disabled_output`，就证明门控确实挡在平台层前面。
    #[tokio::test]
    async fn closed_switch_refuses_before_touching_the_platform() {
        let ctx = gate_ctx("computer-closed-switch-test", false);
        let out = run_action("screenshot", &json!({}), &ctx).await;
        assert!(out.is_error, "a closed switch must refuse");
        assert!(out.text.contains("switched off"), "{}", out.text);
        assert!(out.image_urls.is_empty(), "no screenshot may be captured");
    }

    /// 快照开着、但实时表被关掉 → 同样必须拒绝。
    ///
    /// 这是「用户看着模型点屏幕、赶紧关掉开关」的那一秒。快照说开，实时表说关，
    /// 实时表赢。
    #[tokio::test]
    async fn switching_off_mid_run_bites_on_the_next_action() {
        let sid = "computer-mid-run-off-test";
        let ctx = gate_ctx(sid, true);
        // 快照开着、实时表也开着 → computer_live 为真。
        set_live(sid, true);
        assert!(ctx.computer_live(), "snapshot on + live on must allow");
        // 用户关掉开关：快照不变，实时表翻成 false。
        set_live(sid, false);
        assert!(
            !ctx.computer_live(),
            "live off must override the stale snapshot"
        );
        let out = run_action("left_click", &json!({"coordinate": [10, 10]}), &ctx).await;
        assert!(out.is_error, "the next action must be refused");
        assert!(out.text.contains("switched off"), "{}", out.text);
    }

    /// 快照关、实时表开 → 仍然关：实时表**只能收窄**。
    ///
    /// 没有这条，一个 CLI 一次性运行落在「用户开着开关」的会话 id 上就会白拿到
    /// 用户的键鼠——而它从未经过任何确认弹窗。
    #[tokio::test]
    async fn live_table_can_never_grant_beyond_the_snapshot() {
        let sid = "computer-live-cannot-grant-test";
        set_live(sid, true);
        let ctx = gate_ctx(sid, false);
        assert!(!ctx.computer_live(), "a closed snapshot must stay closed");
        let out = run_action("left_click", &json!({"coordinate": [10, 10]}), &ctx).await;
        assert!(out.is_error);
        assert!(out.text.contains("switched off"), "{}", out.text);
    }
}
