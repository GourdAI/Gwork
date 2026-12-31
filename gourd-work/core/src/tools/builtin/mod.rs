//! Built-in tools: read, write, edit, bash, glob, grep, ls, todo, ask_user, memory, skills, etc.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::json;
use tokio::process::Command;
use tokio::sync::Mutex;

use super::registry::{Tool, ToolContext, ToolOutput};

// ─── Blocking-pool helper ─────────────────────────────────────────────────────

/// Run a synchronous, potentially long file-system operation on tokio's
/// dedicated blocking pool instead of the async worker that is currently
/// executing the tool.
///
/// Tools are invoked from the ReAct loop with `.await` on a tokio worker. A
/// synchronous directory walk or a multi-megabyte read performed inline there
/// blocks that worker for its whole duration, and since the worker also serves
/// HTTP requests, **every unrelated endpoint stalls with it**. That is exactly
/// how the usage endpoint once turned a 1 ms `/web/chat/meta` into a 2178 ms
/// one. The blocking pool exists for this and has its own threads, so async
/// handlers keep making progress.
///
/// A panic inside the closure is converted into a tool error rather than
/// propagated: `JoinError` from a panicked task would otherwise surface as an
/// opaque failure, and a tool that crashes should degrade to a message the
/// model can react to.
async fn run_blocking<F>(f: F) -> ToolOutput
where
    F: FnOnce() -> ToolOutput + Send + 'static,
{
    match tokio::task::spawn_blocking(f).await {
        Ok(out) => out,
        Err(e) => ToolOutput::err(format!("operation failed: {}", e)),
    }
}

// ─── Path safety ──────────────────────────────────────────────────────────────

/// Resolve a (possibly relative) path against the workspace root.
/// Returns None if the resolved path escapes the workspace.
///
/// `open` lifts the containment check (see [`ToolContext::space_open`]); the
/// `..` normalization inside [`resolve_safe_with`] still runs either way.
fn resolve_safe(workspace: &Path, open: bool, raw: &str) -> Option<PathBuf> {
    resolve_safe_with(workspace, &[], open, raw)
}

/// [`resolve_safe`] plus extra **read-only** roots that are allowed to sit outside
/// the workspace.
///
/// Why this exists: session attachments live in `<sessionDir>/uploads/`, and the
/// session directory is in the harness home (`~/.gwork/sessions/<sid>`) — never
/// inside the workspace. The chat input hands the model a session-relative
/// reference (`[附件: uploads/report.pdf]`, Java `WebGate.java:747`), so a
/// workspace-only resolver can never reach those bytes. Measured before this
/// change: `read("uploads/x.txt")` and `read("x.txt")` both answered
/// `File not found`, i.e. every file attachment was unreachable in principle.
///
/// This mirrors Java's `TalentRegistry.trustedReadRoots` +
/// `TerminalSupport.resolveSafePath:799` (`trustedRead = !writeMode &&
/// isTrustedReadPath(realTarget)`): an explicit allow-list of roots outside the
/// sandbox boundary. Same discipline here — **read-only**, so `write`/`edit`
/// pass an empty list and cannot be talked into writing outside the workspace.
fn resolve_safe_with(
    workspace: &Path,
    extra_read_roots: &[PathBuf],
    open: bool,
    raw: &str,
) -> Option<PathBuf> {
    let p = Path::new(raw);
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        // A session-relative reference (`uploads/x.png`) resolves against the
        // session directory, not the workspace; everything else keeps the
        // workspace as its base.
        match session_relative_root(extra_read_roots, raw) {
            Some(base) => base.join(p),
            None => workspace.join(p),
        }
    };
    // Normalize: reject any component that would escape via ".."
    let mut normalized = PathBuf::new();
    for comp in abs.components() {
        match comp {
            std::path::Component::ParentDir => {
                if !normalized.pop() {
                    return None;
                }
            }
            std::path::Component::CurDir => {}
            other => normalized.push(other),
        }
    }
    // Full-access tier: the user lifted the workspace boundary, so the
    // normalized path stands on its own. Java `resolveSafePath` skips its
    // containment check when `sandboxEnabled` is false for the same reason;
    // note it still runs `..` normalization via `Path.normalize()`, as we do
    // above (this kernel additionally rejects a `..` that pops past the root).
    if open {
        return Some(normalized);
    }
    // Workspace containment check (case-insensitive on Windows)
    let ws = normalize_case(workspace);
    let target = normalize_case(&normalized);
    if target.starts_with(&ws) {
        return Some(normalized);
    }
    // Fall back to the extra read-only roots. Compared case-insensitively on
    // Windows, exactly like the workspace check above, or `C:\Users\...` vs
    // `c:\users\...` would spuriously fail containment.
    for root in extra_read_roots {
        let r = normalize_case(root);
        if target.starts_with(&r) {
            return Some(normalized);
        }
    }
    None
}

/// The base directory a **session-relative** path should resolve against.
///
/// Only the `uploads/` prefix qualifies: that is the single legal shape for an
/// attachment reference (`attachments::resolve_attachment_path` enforces the same
/// rule), so this never widens access to arbitrary absolute-looking paths.
fn session_relative_root(extra_read_roots: &[PathBuf], raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim_start_matches("./");
    let prefix = format!("{}/", crate::attachments::UPLOADS_DIR);
    if !trimmed.starts_with(&prefix) {
        return None;
    }
    // extra_read_roots holds `<sessionDir>/uploads`; the reference is relative to
    // `<sessionDir>`, so hand back its parent.
    extra_read_roots
        .first()
        .and_then(|uploads| uploads.parent())
        .map(|p| p.to_path_buf())
}

fn normalize_case(p: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(p.to_string_lossy().to_lowercase())
    } else {
        p.to_path_buf()
    }
}

/// Read-only roots outside the workspace that this invocation may reach.
///
/// The session's `uploads/` directory (so a file attachment the user dropped
/// in, `[附件: uploads/x.pdf]`, is readable) plus `tool-outputs/` (so the model
/// can page through large outputs persisted by [`crate::tools::output`]).
/// **Only read-only tools may pass this** — `write`/`edit` keep the strict
/// workspace boundary, matching Java where `trustedRead` is gated on
/// `!writeMode` (`TerminalSupport.resolveSafePath:799`).
/// `uploads` must stay first: `session_relative_root` keys off element 0.
fn readonly_extra_roots(ctx: &ToolContext) -> Vec<PathBuf> {
    let Some(dir) = ctx.session_dir.as_ref() else {
        return Vec::new();
    };
    vec![
        crate::attachments::uploads_dir(dir),
        crate::tools::output::store_dir(&ctx.workspace, Some(dir)),
    ]
}

/// Detect the dominant line ending of a file's content.
fn detect_eol(content: &str) -> &'static str {
    if content.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

// ─── read ─────────────────────────────────────────────────────────────────────

/// read 单张图片内联上限（字节）。base64 后约膨胀 4/3 倍进入模型上下文，
/// 4MB 原图 ≈ 5.3MB base64；超限明确报错引导压缩或改走附件通道，
/// 而不是静默丢弃图片让模型以为"看到了"。与 Java 内核 MAX_IMAGE_READ_BYTES 同值。
pub(crate) const MAX_IMAGE_READ_BYTES: u64 = 4 * 1024 * 1024;

/// 文本单次读取的文件大小上限（字节）。超限直接拒绝并引导 bash 分段查看：
/// 把超大文件整个读进内存再分页，内存与上下文两头浪费。
pub(crate) const MAX_READ_FILE_BYTES: u64 = 10 * 1024 * 1024;
/// 未指定 limit 时的默认读取行数。旧实现 limit=0 表示整文件，一个 5 万行
/// 的日志能一次灌满上下文；分页默认值把单次观测约束在可控规模。
const READ_DEFAULT_LIMIT: usize = 2000;
/// 单行截断宽度（字符数）。压缩后的 JS / 单行 JSON 一行可达数 MB，
/// 行数上限挡不住这种「一行即上下文」的文件。
const READ_MAX_LINE_CHARS: usize = 2000;

/// 按字符截断单行（UTF-8 安全），附截断标记让模型知道还有内容。
fn truncate_read_line(line: &str) -> String {
    let n = line.chars().count();
    if n <= READ_MAX_LINE_CHARS {
        return line.to_string();
    }
    let kept: String = line.chars().take(READ_MAX_LINE_CHARS).collect();
    format!("{}... [line truncated: {} chars total]", kept, n)
}

/// 视觉模型可读的图片扩展名（不含 svg：主流视觉模型不接受矢量格式）。
/// 与附件通道支持的图片集合对齐。
fn image_mime_of(path: &std::path::Path) -> Option<&'static str> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_lowercase();
    if name.ends_with(".png") {
        Some("image/png")
    } else if name.ends_with(".jpg") || name.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if name.ends_with(".gif") {
        Some("image/gif")
    } else if name.ends_with(".webp") {
        Some("image/webp")
    } else if name.ends_with(".bmp") {
        Some("image/bmp")
    } else {
        None
    }
}

/// 读图片为 data URL（视觉通道）。None = 超上限，由调用方决定降级文案。
///
/// 连同**构造 data URL 所用的那份字节**一起返回：调用方要用它记账，而重新读盘
/// 会让「模型看到的字节」和「记账的字节」之间多出一个窗口——文件在两次读之间被
/// 别人改动时，记下的哈希描述的是模型没见过的内容，随后的 write 校验会放行。
fn read_image_data_url(
    path: &std::path::Path,
) -> Result<Option<(String, Vec<u8>)>, std::io::Error> {
    use base64::Engine;
    let len = std::fs::metadata(path)?.len();
    if len > MAX_IMAGE_READ_BYTES {
        return Ok(None);
    }
    let bytes = std::fs::read(path)?;
    let mime = image_mime_of(path).unwrap_or("image/png");
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Some((format!("data:{};base64,{}", mime, b64), bytes)))
}

pub struct ReadTool;

#[async_trait]
impl Tool for ReadTool {
    fn name(&self) -> &str {
        "read"
    }
    fn description(&self) -> &str {
        "Read file content with line numbers. Defaults to the first 2000 lines; use offset/limit to paginate. Lines longer than 2000 chars are truncated. Read a file before editing it. Image files (png/jpg/jpeg/gif/webp/bmp) return visual content."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "Relative path from workspace root ('.' = root)"},
                "offset": {"type": "integer", "description": "Start line (1-based), default 1"},
                "limit": {"type": "integer", "description": "Max lines to read, default 2000"}
            },
            "required": ["file_path"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let raw = args["file_path"].as_str().unwrap_or_default();
        let Some(path) = resolve_safe_with(
            &ctx.workspace,
            &readonly_extra_roots(ctx),
            ctx.space_open(),
            raw,
        ) else {
            return ToolOutput::err(format!("Path escapes workspace: {}", raw));
        };
        if !path.exists() {
            return ToolOutput::err(format!("File not found: {}", raw));
        }
        if path.is_dir() {
            return ToolOutput::err(format!("Is a directory: {}", raw));
        }
        // 视觉通道：图片不是文本，但模型能"看"——返回图片内容随观测一起入站。
        // 必须放在文本读取之前（读字节对图片文件无意义）。
        if let Some(mime) = image_mime_of(&path) {
            return match read_image_data_url(&path) {
                Ok(Some((data_url, bytes))) => {
                    // 图片成功返回同样算「模型见过这个文件」。不记账的话，随后
                    // write 覆盖它会被 guard 判为「没读过」，而 read 永远无法为图片
                    // 记账，模型就此陷入死循环（读 → 写被拒 → 再读 → 再被拒）。
                    // 记的必须是**构造 data URL 所用的同一份字节**：重新读盘会引入
                    // 一个窗口，文件在两次读之间被别人改动时，记下的哈希描述的是
                    // 模型没见过的内容，随后的 write 校验会因此放行。
                    crate::tools::filestate::record(&ctx.root_session_id, &path, &bytes);
                    ToolOutput::ok_with_images(
                        format!(
                            "--- Image: {} (Size: {:.2} KB, MIME: {}) ---\nThe image content is attached to this result as a visual block; analyze and answer directly from what you see.",
                            raw,
                            bytes.len() as f64 / 1024.0,
                            mime
                        ),
                        vec![data_url],
                    )
                }
                Ok(None) => {
                    // 超限图片：内容不返回，但状态要记。否则 write 覆盖它会被判「没读过」，
                    // 而 read 永远无法为它记账 → 模型陷入 读→被拒→写→被拒 的死循环。
                    let _ = crate::tools::filestate::record_path(&ctx.root_session_id, &path);
                    ToolOutput::err(format!(
                        "Error: the image exceeds the {}MB single-read limit. Compress it first or use the attachment channel; do not retry read on the same file.",
                        MAX_IMAGE_READ_BYTES / 1024 / 1024
                    ))
                }
                Err(e) => ToolOutput::err(format!("Read failed: {}", e)),
            };
        }
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) => return ToolOutput::err(format!("Read failed: {}", e)),
        };
        if bytes.len() as u64 > MAX_READ_FILE_BYTES {
            // 同上：拒绝返回内容，但必须记账，否则随后的 write 永远无法通过 guard。
            let _ = crate::tools::filestate::record_path(&ctx.root_session_id, &path);
            return ToolOutput::err(format!(
                "File too large: {} ({} MB > {} MB cap). Inspect specific ranges with bash (head/sed/tail) instead of read.",
                raw,
                bytes.len() / 1024 / 1024,
                MAX_READ_FILE_BYTES / 1024 / 1024
            ));
        }
        if crate::textcodec::looks_binary(&bytes) {
            // 二进制文件 read 永远拒绝，但 write 覆盖它是合法需求（改生成物等）。
            // 不记账就会死循环，故同样记下磁盘状态。
            crate::tools::filestate::record(&ctx.root_session_id, &path, &bytes);
            return ToolOutput::err(format!(
                "Binary file: {} (NUL bytes detected). read handles text and images only; use bash to inspect binary content.",
                raw
            ));
        }
        let content = crate::textcodec::decode_with_bom(&bytes);
        let offset = args["offset"].as_u64().unwrap_or(1).max(1) as usize;
        let limit = match args["limit"].as_u64().unwrap_or(0) as usize {
            0 => READ_DEFAULT_LIMIT,
            n => n,
        };
        let lines: Vec<&str> = content.lines().collect();
        let total = lines.len();
        if total == 0 {
            // 空文件：模型看到的就是全部。
            crate::tools::filestate::record(&ctx.root_session_id, &path, &bytes);
            return ToolOutput::ok(format!("--- {} (empty file) ---", raw));
        }
        let start = (offset - 1).min(total);
        if start >= total {
            // 一行都没看到：记账但标为「只见了一部分」，否则随后的整文件 write 会把
            // 模型从未见过的内容整份抹掉。refusal 文案给了 edit 这条永远走得通的路。
            crate::tools::filestate::record_partial(&ctx.root_session_id, &path, &bytes);
            return ToolOutput::ok(format!(
                "--- {} (offset {} is beyond end of file; {} lines total) ---",
                raw, offset, total
            ));
        }
        let end = (start + limit).min(total);
        // 模型是否看到了文件的全部？三个原因会让答案变成「否」：分页从中间开始
        // （offset > 1，开头的行没看到）、没翻到底、以及某一行超过单行上限被截断。
        // 整文件 write 会替换每一个字节，模型没见过的那些内容就此静默消失——这与
        // 新鲜度哈希要防的丢失更新是同一类问题，只是没有外部写者参与。edit 不受影响：
        // 它只替换自己点名的文本，猜错会明确报 old_str not found。
        //
        // 截断也计入，是因为超长行同样意味着「有内容没看到」；不计入的话压缩后的
        // 单行文件仍会被整份覆盖。refusal 文案把 edit 作为出路，因此不会形成死循环。
        let saw_whole_file = start == 0
            && end >= total
            && !lines[start..end]
                .iter()
                .any(|l| l.chars().count() > READ_MAX_LINE_CHARS);
        if saw_whole_file {
            crate::tools::filestate::record(&ctx.root_session_id, &path, &bytes);
        } else {
            crate::tools::filestate::record_partial(&ctx.root_session_id, &path, &bytes);
        }
        let selected: Vec<String> = lines[start..end]
            .iter()
            .enumerate()
            .map(|(i, l)| format!("{:>5} | {}", start + i + 1, truncate_read_line(l)))
            .collect();
        let header = format!(
            "--- {} (Lines {}-{} of {}) ---\n",
            raw,
            start + 1,
            end,
            total
        );
        let mut out = format!("{}{}", header, selected.join("\n"));
        if end < total {
            out.push_str(&format!(
                "\n[Truncated: {} more line(s). Continue with offset={} limit={}]",
                total - end,
                end + 1,
                limit
            ));
        }
        ToolOutput::ok(out)
    }
}

// ─── write ────────────────────────────────────────────────────────────────────

pub struct WriteTool;

#[async_trait]
impl Tool for WriteTool {
    fn name(&self) -> &str {
        "write"
    }
    fn description(&self) -> &str {
        "Create a new file or overwrite an existing file with the given content. Overwriting a file that already exists requires reading the whole of it first in this session (page through to the end — a partial read is not enough, because the unread part would be discarded), and it must not have changed on disk since that read."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "file_path": {"type": "string"},
                "content": {"type": "string"}
            },
            "required": ["file_path", "content"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let raw = args["file_path"].as_str().unwrap_or_default();
        let content = args["content"].as_str().unwrap_or_default();
        let Some(path) = resolve_safe(&ctx.workspace, ctx.space_open(), raw) else {
            return ToolOutput::err(format!("Path escapes workspace: {}", raw));
        };
        // 父目录必须在加锁**之前**建好：lock_path 的键来自 canonicalize，目录不存在
        // 时退化成字面路径，与目录建好后的规范路径不是同一个键——两个并发写者会各拿
        // 一把锁，等于没有临界区。
        if let Some(parent) = path.parent() {
            if let Err(e) = std::fs::create_dir_all(parent) {
                return ToolOutput::err(format!("mkdir failed: {}", e));
            }
        }
        // 路径级临界区：校验 → 落盘 → 记账必须整段持锁。少了这把锁，两个并发写者
        // （multitask 的并行子代理、后台任务与交互式运行同时跑）会各自通过校验后
        // 先后落盘，后写者静默吞掉先写者的改动，而两次调用都回报成功。
        let _section = crate::tools::filestate::lock_path(&path).await;
        // 覆盖已有文件就是一次读-改-写：模型必须见过**整个**当前内容，且磁盘自那以后
        // 没被别人动过，否则整文件覆盖会把没见过的行、或别人的改动抹掉且无从察觉。
        // 新建文件没有「之前的内容」可校验，不设读前要求（对不存在的文件要求 read
        // 是无法满足的）。
        if path.is_file() {
            if let Err(e) = crate::tools::filestate::guard_whole_file(&ctx.root_session_id, &path) {
                return ToolOutput::err(e);
            }
        }
        // Capture "before" state for the change ledger
        let before = ctx
            .change_ledger
            .as_ref()
            .and_then(|ledger| ledger.before(&ctx.session_id, &ctx.run_id, raw));
        match std::fs::write(&path, content) {
            Ok(()) => {
                // 刚写出的内容模型是知道的，视同已读，后续 edit 无需再 read。
                // 必须在释放临界区之前记账，否则下一个等待者会拿旧哈希去校验新内容。
                crate::tools::filestate::record(&ctx.root_session_id, &path, content.as_bytes());
                // Record the change (after state) in the ledger
                if let (Some(ledger), Some(before_state)) = (&ctx.change_ledger, before) {
                    let _ = ledger.record(&ctx.session_id, &ctx.run_id, raw, before_state);
                }
                ToolOutput::ok(format!("File written: {} ({} bytes)", raw, content.len()))
            }
            Err(e) => ToolOutput::err(format!("Write failed: {}", e)),
        }
    }
}

// ─── edit ─────────────────────────────────────────────────────────────────────

pub struct EditTool;

#[async_trait]
impl Tool for EditTool {
    fn name(&self) -> &str {
        "edit"
    }
    fn description(&self) -> &str {
        "Edit a file by exact text replacement. old_str must match exactly (including indentation) and uniquely unless replace_all=true. The file must be read first in this session. Preserves the file's line endings."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "file_path": {"type": "string"},
                "old_str": {"type": "string", "description": "Exact text to replace, including whitespace and indentation"},
                "new_str": {"type": "string", "description": "Replacement text"},
                "replace_all": {"type": "boolean", "description": "Replace all occurrences (default false)"}
            },
            "required": ["file_path", "old_str", "new_str"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let raw = args["file_path"].as_str().unwrap_or_default();
        let old_str = args["old_str"].as_str().unwrap_or_default();
        let new_str = args["new_str"].as_str().unwrap_or_default();
        let replace_all = args["replace_all"].as_bool().unwrap_or(false);
        let Some(path) = resolve_safe(&ctx.workspace, ctx.space_open(), raw) else {
            return ToolOutput::err(format!("Path escapes workspace: {}", raw));
        };
        if old_str.is_empty() {
            return ToolOutput::err("old_str is empty");
        }
        if old_str == new_str {
            return ToolOutput::err("old_str and new_str are identical; nothing to change");
        }
        // 路径级临界区：guard → 读 → 换 → 写 → record 必须整段持锁。旧实现是
        // 「先校验、再读、再写」的无锁 check-then-act：两个并发写者（multitask 的
        // 并行子代理 / 后台任务与交互式运行）都能在同样字节上通过 guard，随后一先
        // 一后落盘，后写者静默丢弃先写者的改动，而两次调用都回报成功。持锁后第二
        // 个写者读到的是第一个写者已提交的字节，改不动就明确报 old_str not found。
        let _section = crate::tools::filestate::lock_path(&path).await;
        // 读前校验：没读过的文件不许改；读过但磁盘已变的必须重读。
        if let Err(e) = crate::tools::filestate::guard(&ctx.root_session_id, &path) {
            return ToolOutput::err(e);
        }
        // Capture "before" state for the change ledger
        let before = ctx
            .change_ledger
            .as_ref()
            .and_then(|ledger| ledger.before(&ctx.session_id, &ctx.run_id, raw));
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) => return ToolOutput::err(format!("Read failed: {}", e)),
        };
        let bom = crate::textcodec::detect_bom(&bytes);
        let content = crate::textcodec::decode_with_bom(&bytes);
        // Preserve the file's original line ending style.
        let eol = detect_eol(&content);

        // 1) 字节级精确匹配（缩进敏感）。旧的「按行 trim 比较」会把不同缩进
        //    的行判为相等，替换后 indentation 被静默改写——这是必须修掉的缺陷。
        let mut ranges: Vec<(usize, usize)> = content
            .match_indices(old_str)
            .map(|(i, _)| (i, i + old_str.len()))
            .collect();
        // 2) 行尾差异：old_str 用 \n 而文件是 CRLF（或反之）。
        if ranges.is_empty() {
            let eol_old = old_str.replace("\r\n", "\n").replace('\n', eol);
            if eol_old != old_str {
                ranges = content
                    .match_indices(&eol_old)
                    .map(|(i, _)| (i, i + eol_old.len()))
                    .collect();
            }
        }
        // 3) Unicode 转写差异（弯引号/长破折号/不间断空格/零宽字符）：
        //    在归一化视图里定位，但始终按原文字节区间替换，绝不把归一化
        //    文本写回磁盘。
        if ranges.is_empty() {
            let (norm, map) = normalised_with_map(&content);
            let norm_old: String = old_str.chars().filter_map(normalise_for_match).collect();
            if !norm_old.is_empty() {
                ranges = norm
                    .match_indices(&norm_old)
                    .map(|(i, _)| (map[i], map[i + norm_old.len()]))
                    .collect();
            }
        }
        if ranges.is_empty() {
            return ToolOutput::err(format!(
                "old_str not found in {}. It must match the file exactly (including indentation). Re-read the file and copy the text verbatim.",
                raw
            ));
        }
        if ranges.len() > 1 && !replace_all {
            return ToolOutput::err(format!(
                "old_str matches {} locations; provide more context or set replace_all=true",
                ranges.len()
            ));
        }
        // 按字节区间自底向上拼接替换：匹配区之外的一切（含行尾、末尾换行）
        // 原样保留，不再需要旧实现的「补末尾换行」修补。
        let mut new_eol = new_str.replace("\r\n", "\n").replace('\n', eol);
        // old_str 以换行结尾而 new_str 没有时补回行尾：模型常把「整行」写进
        // old_str 却忘了 new_str 的换行，纯字面替换会把两行黏成一行。
        if old_str.ends_with('\n') && !new_str.ends_with('\n') {
            new_eol.push_str(eol);
        }
        let mut result = content.clone();
        for &(start, end) in ranges.iter().rev() {
            result.replace_range(start..end, &new_eol);
        }
        // UTF-8 BOM 原样保留；UTF-16/32 BOM 不保留——正文已按 UTF-8 重写，
        // 留着旧 BOM 反而会让文件被错误解码。
        let mut out_bytes = Vec::with_capacity(result.len() + 4);
        if let Some(b) = bom {
            if b.encoding == "utf-8" {
                out_bytes.extend_from_slice(&bytes[..b.len]);
            }
        }
        out_bytes.extend_from_slice(result.as_bytes());
        match std::fs::write(&path, &out_bytes) {
            Ok(()) => {
                // edit 只替换模型点名的文本，没读过的那部分仍然没读过：沿用原有的
                // 「是否见过全文」标志，而不是升级它，否则 局部读 → edit → 整文件 write
                // 会照样抹掉从未见过的内容。
                crate::tools::filestate::record_after_edit(&ctx.root_session_id, &path, &out_bytes);
                if let (Some(ledger), Some(before_state)) = (&ctx.change_ledger, before) {
                    let _ = ledger.record(&ctx.session_id, &ctx.run_id, raw, before_state);
                }
                let first_line = content[..ranges[0].0].matches('\n').count() + 1;
                ToolOutput::ok(format!(
                    "Edited {} ({} replacement(s) at line {})",
                    raw,
                    ranges.len(),
                    first_line
                ))
            }
            Err(e) => ToolOutput::err(format!("Write failed: {}", e)),
        }
    }
}

/// 模型常「转写错」的字符：弯引号、长破折号、不间断空格、零宽字符。
/// 精确匹配失败时用于归一化定位；`\r` 一并丢弃使 CRLF 与 LF 等价。
fn normalise_for_match(c: char) -> Option<char> {
    match c {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => Some('\''),
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' => Some('"'),
        '\u{2013}' | '\u{2014}' | '\u{2212}' => Some('-'),
        '\u{00A0}' | '\u{2007}' | '\u{202F}' => Some(' '),
        '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}' | '\r' => None,
        _ => Some(c),
    }
}

/// 归一化视图 + 「归一化字节偏移 → 原文字节偏移」索引（末位哨兵 = 原文长度）。
/// 索引按字节而非字符建：归一化后仍可能含多字节字符（如中文），匹配返回的
/// 是字节偏移，逐字节映射才能把区间端点映回原文。
fn normalised_with_map(content: &str) -> (String, Vec<usize>) {
    let mut out = String::with_capacity(content.len());
    let mut map = Vec::with_capacity(content.len() + 1);
    for (off, c) in content.char_indices() {
        if let Some(n) = normalise_for_match(c) {
            let mut buf = [0u8; 4];
            let encoded = n.encode_utf8(&mut buf);
            for _ in encoded.bytes() {
                map.push(off);
            }
            out.push(n);
        }
    }
    map.push(content.len());
    (out, map)
}

// ─── Command execution (shared by bash / run_in_background / HITL approval) ───

/// Why a [`run_command`] invocation ended. A timed-out / cancelled / capped
/// command has no meaningful exit code, and the model must be told it was
/// terminated rather than seeing a truncated result that looks like a natural
/// exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CommandOutcome {
    Exited,
    TimedOut,
    Cancelled,
    OutputCapped,
    SpawnFailed,
}

struct CommandResult {
    status: Option<std::process::ExitStatus>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    outcome: CommandOutcome,
    error: Option<String>,
}

/// Physical byte ceiling per stream, mirroring Java
/// `ProcessExecutor.maxOutputSize` (1 MiB). With file-backed stdio this bounds
/// the read, not just the text later shown by `format_output`.
const MAX_STREAM_BYTES: usize = 1024 * 1024;
/// Sentinel for "no wall-clock timeout" (background / long-running commands).
/// A literal large millisecond value would overflow `Duration::from_millis`.
const NO_TIMEOUT: u64 = 0;
/// How often to check the redirect files for the output ceiling.
const OUTPUT_POLL_MS: u64 = 100;

const BG_LIVE_TAIL_BYTES: usize = 2 * 1024 * 1024;
const BG_LIVE_TRUNCATED: &str =
    "[... earlier live output truncated; latest 2 MiB tail retained ...]
";

#[derive(Default)]
struct LiveOutputTail {
    chunks: VecDeque<String>,
    bytes: usize,
    truncated: bool,
}

impl LiveOutputTail {
    /// Replace the previous observation with a complete, cumulative snapshot.
    ///
    /// `read_capped` starts at byte zero on every poll: its result is not a delta.
    /// Keeping only the newest snapshot therefore fixes both repeated old prefixes
    /// and stale truncation markers when the visible view later shrinks. At most
    /// `BG_LIVE_TAIL_BYTES` bytes of snapshot content are retained; the marker is
    /// added separately by `snapshot` and never counted against that content cap.
    fn replace_snapshot(&mut self, snapshot: String) {
        let start = if snapshot.len() > BG_LIVE_TAIL_BYTES {
            let mut start = snapshot.len() - BG_LIVE_TAIL_BYTES;
            while !snapshot.is_char_boundary(start) {
                start += 1;
            }
            start
        } else {
            0
        };
        let tail = snapshot[start..].to_string();
        self.chunks.clear();
        self.bytes = tail.len();
        if !tail.is_empty() {
            self.chunks.push_back(tail);
        }
        self.truncated = start > 0;
    }

    fn snapshot(&self) -> String {
        let mut output = String::with_capacity(self.bytes + BG_LIVE_TRUNCATED.len());
        if self.truncated {
            output.push_str(BG_LIVE_TRUNCATED);
        }
        for chunk in &self.chunks {
            output.push_str(chunk);
        }
        output
    }

    fn final_result(text: String) -> Self {
        let bytes = text.len();
        Self {
            chunks: VecDeque::from([text]),
            bytes,
            truncated: false,
        }
    }
}

/// Redirect child stdout/stderr to **files instead of anonymous pipes**.
///
/// This is the actual fix for the agent-browser hang. That CLI detaches a
/// persistent browser daemon (plus Chrome children) which inherits the root
/// shell's stdio handles. The root `powershell.exe` exits immediately, so
/// `child.wait()` returns and the 120 s timeout never fires — but the daemon
/// keeps the pipe write ends open, so the old `read_to_end`/`pipes.await` never
/// sees EOF and the whole ReAct turn hangs (40 min in the recorded session).
///
/// A regular file has no EOF dependency on its holders: we can read a snapshot
/// the instant the root exits. Rust's Windows `OpenOptions::new()` defaults to
/// `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE`, so an inherited
/// daemon handle does not make `remove_file` fail. NOTE: on Windows
/// `DeleteFileW` only marks the file delete-pending — the directory entry and
/// disk space are released when the LAST handle closes, i.e. when the daemon
/// itself exits (same lifetime as the daemon's stdout, not a permanent leak;
/// verified: 0 leftovers after the detached-holder regression tests). A
/// normally finishing command does NOT kill the tree: the daemon is supposed
/// to survive between agent-browser calls.
struct RedirectFiles {
    stdout: std::fs::File,
    stderr: std::fs::File,
    out_path: PathBuf,
    err_path: PathBuf,
}

impl RedirectFiles {
    fn new() -> std::io::Result<Self> {
        // Flat files in the OS temp dir, not a per-call subdir: on Windows a
        // surviving daemon still holds the file handles, so removing the
        // parent directory would fail and leave an empty dir behind on every
        // single bash call. The files themselves are unlinked best-effort in
        // Drop (FILE_SHARE_DELETE lets that succeed despite inherited handles).
        let id = uuid::Uuid::new_v4();
        let out_path = std::env::temp_dir().join(format!("gwork-stdout-{}", id));
        let err_path = std::env::temp_dir().join(format!("gwork-stderr-{}", id));
        let stdout = std::fs::File::create(&out_path)?;
        let stderr = std::fs::File::create(&err_path)?;
        Ok(Self {
            stdout,
            stderr,
            out_path,
            err_path,
        })
    }

    fn attach(&self, cmd: &mut Command) -> std::io::Result<()> {
        // Non-interactive execution: close stdin so commands that read input
        // get EOF instead of idling to the timeout (Java ProcessExecutor:353).
        cmd.stdin(std::process::Stdio::null());
        cmd.stdout(std::process::Stdio::from(self.stdout.try_clone()?));
        cmd.stderr(std::process::Stdio::from(self.stderr.try_clone()?));
        Ok(())
    }

    fn read_capped(&self) -> (Vec<u8>, Vec<u8>) {
        (read_capped(&self.out_path), read_capped(&self.err_path))
    }

    fn oversized(&self) -> bool {
        fn size(p: &Path) -> u64 {
            std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
        }
        size(&self.out_path) > MAX_STREAM_BYTES as u64
            || size(&self.err_path) > MAX_STREAM_BYTES as u64
    }
}

impl Drop for RedirectFiles {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.out_path);
        let _ = std::fs::remove_file(&self.err_path);
    }
}

fn read_capped(path: &Path) -> Vec<u8> {
    use std::io::Read;
    let Ok(f) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let mut buf = Vec::new();
    let _ = f.take(MAX_STREAM_BYTES as u64).read_to_end(&mut buf);
    buf
}

/// Kill the whole process tree by root PID.
///
/// Java `TerminalSessionManager.destroyProcessTree` uses `taskkill /T /F /PID`
/// on Windows and a process-group kill on Unix. Tokio's `kill_on_drop(true)`
/// only reaps the root shell, which has often ALREADY exited by then. On Unix
/// `process_group(0)` (set below) keeps the orphaned daemon in the same group,
/// so `kill -KILL -<pid>` still reaches it. On Windows `taskkill /T` needs a
/// live root; if it already exited the descendants are orphaned, but the turn
/// no longer hangs — which is the user-visible defect.
///
/// Takes a bare pid deliberately: `child.wait()` holds `&mut Child` for the
/// whole `select!`, so a kill branch that also borrowed it would not compile.
async fn kill_tree(pid: u32) {
    let pid_s = pid.to_string();
    #[cfg(windows)]
    {
        // `/T` walks descendants, `/F` forces (daemons ignore WM_CLOSE). Run
        // on the blocking pool: std::process::Command::output blocks.
        let _ = tokio::task::spawn_blocking(move || {
            let mut c = std::process::Command::new("taskkill");
            c.args(["/T", "/F", "/PID", pid_s.as_str()]);
            {
                use std::os::windows::process::CommandExt;
                c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            }
            let _ = c.output();
        })
        .await;
    }
    #[cfg(unix)]
    {
        let neg = format!("-{}", pid_s);
        let _ = tokio::task::spawn_blocking(move || {
            let mut c = std::process::Command::new("kill");
            c.args(["-KILL", neg.as_str()]);
            let _ = c.output();
        })
        .await;
    }
}

/// Spawn and wait for a command with **every** exit path bounded.
///
/// Java `ProcessExecutor` closes stdin, drains output off-thread, bounds both
/// `waitFor(timeout)` and the output drain (5 s), and kills the process tree on
/// timeout. The previous Rust implementation wrapped only `child.wait()` in the
/// timeout and then did a bare `pipes.await` — the exact hole agent-browser
/// fell into. Here there are no pipes to await at all: output lands in files,
/// and only the wait itself is bounded (by timeout, cancellation and the output
/// ceiling).
async fn run_command(
    cmd: Command,
    timeout_ms: u64,
    cancel: Option<tokio_util::sync::CancellationToken>,
    owner: &str,
) -> CommandResult {
    run_command_live(cmd, timeout_ms, cancel, None, owner).await
}

/// `live`, when given, is replaced with a complete rendered output snapshot every
/// ~500 ms **while the command runs** — `read_capped` always reads from byte zero,
/// so these observations are cumulative snapshots, never incremental chunks.
/// Background tasks used to publish their buffer only at exit, so `bash_output`
/// answered "no output yet" for the whole run.
/// `owner` 记的是**谁**留下了进程（会话 id / 连接器 id）：正常结束后留下的守护
/// 进程过户给 [`crate::mcp::procjob::keep_alive_until_exit`]，既继续活着
/// （agent-browser 会话、dev server），又只活到应用退出为止；Stop / 删除会话按
/// owner 把它们收口。
async fn run_command_live(
    mut cmd: Command,
    timeout_ms: u64,
    cancel: Option<tokio_util::sync::CancellationToken>,
    live: Option<Arc<Mutex<LiveOutputTail>>>,
    owner: &str,
) -> CommandResult {
    let failed = |error: String| CommandResult {
        status: None,
        stdout: Vec::new(),
        stderr: Vec::new(),
        outcome: CommandOutcome::SpawnFailed,
        error: Some(error),
    };
    let files = match RedirectFiles::new() {
        Ok(f) => f,
        Err(e) => return failed(format!("Failed to create stdio redirect files: {}", e)),
    };
    if let Err(e) = files.attach(&mut cmd) {
        return failed(format!("Failed to attach stdio redirect files: {}", e));
    }
    cmd.kill_on_drop(true);
    // Own process group so `kill -KILL -<pid>` reaches every descendant.
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return failed(format!("Command spawn failed: {}", e)),
    };
    let pid = child.id();
    // 整棵进程树收进作业对象。原来的 `kill_tree`（taskkill /T）要求根进程还活着：
    // 根 shell 先退出时孙进程直接变孤儿，命令「结束了但它起的东西还在跑」。
    // 作业对象由内核维护归属，与中间层是否存活无关 —— 任何退出路径都能清干净。
    let job = crate::mcp::procjob::JobHandle::adopt(&child);
    // Unix 上没有作业句柄，靠进程组 id 登记在途命令，收到 SIGTERM 时才有东西可杀。
    crate::mcp::procjob::track_inflight(pid);

    // A runaway producer must be stopped, not just truncated at read time.
    let size_watch = async {
        let mut tick: u64 = 0;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(OUTPUT_POLL_MS)).await;
            tick += 1;
            // Complete live snapshot for background tasks, every 5th poll (~500 ms):
            // reading + decoding the capped files is too heavy for every 100 ms.
            // Each read starts at byte zero; replace, never append, the old view.
            if let Some(buf) = &live {
                if tick % 5 == 0 {
                    let (out, err) = files.read_capped();
                    buf.lock()
                        .await
                        .replace_snapshot(truncate_head_tail(render_streams(&out, &err)));
                }
            }
            if files.oversized() {
                break;
            }
        }
    };
    let cancel_fut = async {
        match &cancel {
            Some(c) => c.cancelled().await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(size_watch);
    tokio::pin!(cancel_fut);

    // `timeout_ms == 0` means "no wall-clock limit" (background tasks). The
    // original contract is "run until it finishes"; with file-backed stdio a
    // detached daemon can no longer block the reader, so only the user's Stop
    // token ends it. A hard ceiling would kill legitimately long builds.
    let timeout_fut = async {
        if timeout_ms == NO_TIMEOUT {
            std::future::pending::<()>().await;
        } else {
            tokio::time::sleep(std::time::Duration::from_millis(timeout_ms)).await;
        }
    };
    tokio::pin!(timeout_fut);

    let mut outcome = CommandOutcome::Exited;
    let mut status: Option<std::process::ExitStatus> = None;
    tokio::select! {
        r = child.wait() => { status = r.ok(); }
        _ = &mut cancel_fut => {
            outcome = CommandOutcome::Cancelled;
            if let Some(p) = pid { kill_tree(p).await; }
        }
        _ = &mut timeout_fut => {
            outcome = CommandOutcome::TimedOut;
            if let Some(p) = pid { kill_tree(p).await; }
        }
        _ = &mut size_watch => {
            outcome = CommandOutcome::OutputCapped;
            if let Some(p) = pid { kill_tree(p).await; }
        }
    }

    // 【2026-12-25 code review 修正】只有**异常**退出（取消 / 超时 / 输出超限）才把
    // 整棵进程树带走；正常结束**必须**放过它故意留下的后台进程。
    //
    // 上一版在这里无条件 `job.terminate()`，把本文件里写死的既有契约打破了：
    // 「A normally finishing command does NOT kill the tree: the daemon is
    // supposed to survive between agent-browser calls」（见 `RedirectFiles` 的
    // 说明）。实测后果：`agent-browser open …` 起的浏览器守护进程、`Start-Process`
    // / `nohup … &` 启动的 dev server / 安装包 / 浏览器，会在根 shell 退出后的同一
    // 瞬间被作业对象杀掉 —— 工具却已经报告「成功」，下一次 agent-browser 调用再也
    // 找不到那个会话（这条技能是随应用装的）。
    match job {
        Some(job) if outcome != CommandOutcome::Exited => job.terminate(),
        // 正常结束：**不拆作业**，把句柄过户给进程级登记处。守护进程继续活着
        // （agent-browser 会话 / dev server 照常可用），但它从此只活到应用退出
        // 为止 —— 旧实现 `job.release()` 拆掉作业后就再也没人管它，「软件退了、
        // 后台进程还在跑」正是这么来的（本机实测 9 个 fsmonitor 守护进程全部
        // 父进程已退出仍在跑）。
        other => {
            let _ = crate::mcp::procjob::keep_alive_until_exit(other, pid, owner);
        }
    }
    crate::mcp::procjob::untrack_inflight(pid);

    // Files, not pipes: this read is bounded by MAX_STREAM_BYTES and needs no
    // drain grace. Partial output is preserved for diagnosis.
    let (stdout, stderr) = files.read_capped();
    CommandResult {
        status,
        stdout,
        stderr,
        outcome,
        error: None,
    }
}

/// Render a [`CommandResult`] with the termination reason and partial output.
/// The normal path reuses `format_output`'s decode/ANSI/head-tail logic verbatim.
fn format_command_result(r: &CommandResult) -> ToolOutput {
    if r.outcome == CommandOutcome::Exited {
        if let Some(status) = r.status {
            return format_output(&std::process::Output {
                status,
                stdout: r.stdout.clone(),
                stderr: r.stderr.clone(),
            });
        }
    }
    let text = truncate_head_tail(render_streams(&r.stdout, &r.stderr));
    let note = match r.outcome {
        CommandOutcome::TimedOut => r
            .error
            .clone()
            .unwrap_or_else(|| "Command timed out (process tree terminated)".to_string()),
        CommandOutcome::Cancelled => "Cancelled by user".to_string(),
        CommandOutcome::OutputCapped => {
            "Command terminated: output exceeded the physical byte limit".to_string()
        }
        CommandOutcome::SpawnFailed => r
            .error
            .clone()
            .unwrap_or_else(|| "Command spawn failed".to_string()),
        CommandOutcome::Exited => "Command wait failed (no exit status)".to_string(),
    };
    if text.is_empty() {
        ToolOutput::err(note)
    } else {
        ToolOutput::err(format!("{}\n--- partial output ---\n{}", note, text))
    }
}

// ─── bash ─────────────────────────────────────────────────────────────────────

/// Background bash session registry (for bash_output).
static BG_SESSIONS: once_cell::sync::Lazy<Mutex<HashMap<String, BgSession>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(HashMap::new()));

struct BgSession {
    output: Arc<Mutex<LiveOutputTail>>,
    finished: Arc<std::sync::atomic::AtomicBool>,
    created: std::time::Instant,
}

/// Commands/patterns considered dangerous and requiring HITL approval in default mode.
///
/// **Superseded by [`crate::hitl`].** This was a 20-entry substring blacklist
/// (`rm -rf`, `format `, `dd if=`, …) and it is kept only as a regression record:
/// it missed GNU long options (`rm --recursive`), reordered flags (`rm -v -r`),
/// xargs forms (`find … | xargs rm -rf`), command substitution
/// (`echo $(sudo rm -rf /)`), multi-line scripts and **every prefixed wrapper**
/// (`nohup rm -rf …`, `sudo rm -rf …` — `sudo` was not even in the list). It also
/// had no path axis at all, so `Set-Content D:\other-project\f.txt x` was silently
/// released. It false-positived too: `"format "` matched `git log --format=…`.
///
/// The gate below now calls [`crate::hitl::shape::evaluate`], which runs the Java
/// kernel's nine shape rules and then the workspace-boundary axis.
#[allow(dead_code)]
fn is_dangerous_command(cmd: &str) -> bool {
    let c = cmd.to_lowercase();
    let patterns = [
        "rm -rf",
        "rm -fr",
        "rmdir /s",
        "del /s",
        "del /q",
        "format ",
        "mkfs",
        "dd if=",
        "> /dev/",
        "shutdown",
        "reboot",
        "mkdisk",
        "remove-item -recurse",
        "remove-item -r ",
        "rd /s",
        "erase /s",
        "diskpart",
        "clear-disk",
        "reset-computer",
        "remove-adobject",
    ];
    patterns.iter().any(|p| c.contains(p))
}

// ─── PowerShell transport layer (Windows) ─────────────────────────────────────

/// PowerShell launch preamble: normalizes **output, input and file I/O**
/// encodings to UTF-8 for the whole execution.
///
/// Ported verbatim from Java `ShellCommandFactory.POWERSHELL_PREAMBLE`. Why not
/// just set `[Console]::OutputEncoding`: Windows PowerShell 5.1 makes at least
/// four independent encoding decisions, and fixing only one removes only part of
/// the garbling:
/// - engine output stream (`$OutputEncoding` / `[Console]::OutputEncoding`):
///   otherwise ANSI code page, and we decode as UTF-8.
/// - engine input stream (`[Console]::InputEncoding`): background sessions write
///   UTF-8, so a non-ASCII answer (e.g. Chinese confirmation) would be mangled.
/// - file **reads** (`Get-Content` / `Select-String` / `Import-Csv` default
///   `-Encoding`): 5.1's default is the ANSI code page, **not** UTF-8. This is
///   the hardest class — the corruption happens *inside* PowerShell, so the
///   bytes it hands us are perfectly valid UTF-8 and no decoder can fix them.
/// - file **writes** (`Set-Content` / `Add-Content` / `Out-File`, plus the
///   `>` / `>>` redirects): default is ANSI (drops emoji/CJK), while `>`
///   alone defaults to UTF-16LE. `Out-File:Encoding` also governs redirection.
///
/// A whitelist is used instead of `'*:Encoding'` because the wildcard hits every
/// cmdlet with an `-Encoding` parameter, some of which (e.g. Send-MailMessage)
/// take a `System.Text.Encoding` object and reject the string 'UTF8'.
///
/// Known trade-offs: `-Encoding UTF8` writes a BOM under 5.1 (accepted — a
/// removable prefix beats irreversible character loss), and reading defaults to
/// UTF-8, so genuine GBK files need an explicit `-Encoding Default`.
///
/// Robustness: `UTF8Encoding $false` rather than `[Text.Encoding]::UTF8` — the
/// latter carries a preamble and would emit a leading `\u{FEFF}`. Every
/// assignment is wrapped in try/catch: without a console handle these setters
/// throw IOException, and a first-line error must not leak into the stream.
const POWERSHELL_PREAMBLE: &str = "$OutputEncoding = New-Object System.Text.UTF8Encoding $false\r\n\
try { [Console]::OutputEncoding = $OutputEncoding } catch { }\r\n\
try { [Console]::InputEncoding = $OutputEncoding } catch { }\r\n\
try {\r\n\
  if ($null -eq $PSDefaultParameterValues) { $PSDefaultParameterValues = @{} }\r\n\
  foreach ($c in 'Get-Content','Set-Content','Add-Content','Out-File','Select-String','Import-Csv','Export-Csv') {\r\n\
    $PSDefaultParameterValues[($c + ':Encoding')] = 'UTF8'\r\n\
  }\r\n\
} catch { }\r\n";

/// Java `MAX_ENCODED_COMMAND_CHARS`: above this the base64 no longer fits the
/// command line reliably, so fall back to a script file.
const MAX_ENCODED_COMMAND_CHARS: usize = 24_000;

/// A ready-to-spawn PowerShell invocation: full argv plus the temp script to
/// clean up afterwards (`None` for the `-EncodedCommand` path).
pub(crate) struct PreparedPs {
    pub(crate) argv: Vec<std::ffi::OsString>,
    pub(crate) temp_script: Option<std::path::PathBuf>,
}

/// Build the PowerShell argv for `command`.
///
/// Mirrors Java `ShellCommandFactory::preparePowerShell` (`interactive == false`,
/// which is this kernel's situation: a resident service never lets the terminal
/// read stdin).
///
/// Prefer `-EncodedCommand` (Base64 of UTF-16LE): it bypasses code-page
/// translation, touches no file, is not subject to ExecutionPolicy, and keeps
/// exactly the same exit-code semantics as `-Command`. Only when the command is
/// too long for the command line does it fall back to a UTF-8-with-BOM `.ps1`
/// (`-File` needs policy approval and a command-line `-ExecutionPolicy Bypass`
/// can be overridden by GPO, so this is strictly the last resort).
///
/// Compared with the previous `-Command <raw>` this removes: outer early
/// evaluation of `$var`/backticks, dropped non-ASCII characters, failures on
/// over-long commands, and `Get-Content` mis-decoding UTF-8 sources.
///
/// Deliberately **not** `cfg!(windows)`-gated: it is a pure builder, so the
/// logic is unit-testable on any platform.
pub(crate) fn prepare_powershell(command: &str) -> std::io::Result<PreparedPs> {
    use base64::Engine;
    use std::ffi::OsString;

    let full = format!("{}{}", POWERSHELL_PREAMBLE, command);

    // UTF-16LE then Base64 — the byte sequence -EncodedCommand expects.
    let utf16: Vec<u8> = full.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&utf16);

    if encoded.len() <= MAX_ENCODED_COMMAND_CHARS {
        return Ok(PreparedPs {
            argv: vec![
                OsString::from("powershell"),
                OsString::from("-NoProfile"),
                OsString::from("-NonInteractive"),
                OsString::from("-EncodedCommand"),
                OsString::from(encoded),
            ],
            temp_script: None,
        });
    }

    // Over-long fallback: write a .ps1. Windows PowerShell 5.1 relies on the BOM
    // to recognise UTF-8, so it must be written explicitly.
    let script = std::env::temp_dir().join(format!("gwork-script-{}.ps1", uuid::Uuid::new_v4()));
    let mut bytes = vec![0xEFu8, 0xBB, 0xBF];
    bytes.extend_from_slice(full.as_bytes());
    if let Err(e) = std::fs::write(&script, &bytes) {
        // Java deletes the file in its catch block before rethrowing; do the same
        // so a partial file cannot linger.
        let _ = std::fs::remove_file(&script);
        return Err(e);
    }

    Ok(PreparedPs {
        argv: vec![
            OsString::from("powershell"),
            OsString::from("-NoProfile"),
            OsString::from("-NonInteractive"),
            OsString::from("-ExecutionPolicy"),
            OsString::from("Bypass"),
            OsString::from("-File"),
            OsString::from(&script),
        ],
        temp_script: Some(script),
    })
}

/// Delete the temp script on scope exit.
///
/// Java hands `PreparedCommand` to a caller that must invoke `cleanup()`, which
/// is idempotent. Rust cannot enforce "the caller remembered", so the same intent
/// becomes a Drop guard: every early return in `execute` (cancel, timeout, spawn
/// failure, wait failure) then releases the file without repeating itself.
pub(crate) struct TempScriptGuard(Option<std::path::PathBuf>);

impl Drop for TempScriptGuard {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

// ─── Shell selection (Windows: Git Bash preferred, PowerShell fallback) ──────

/// Cached Git Bash probe: `Some(path)` = use it, `None` = absent/broken →
/// PowerShell.
///
/// Mutable rather than a `OnceCell`, because the run-time fallback has to be
/// able to **demote** it: a long-lived service can outlive the probe (Git Bash
/// uninstalled / upgraded badly / missing DLL while the app runs), and with an
/// immutable cell every later command would keep selecting the dead path and
/// pay a failed spawn before falling back. `demote_git_bash` flips it to `None`
/// once, permanently, so the next call goes straight to PowerShell.
static GIT_BASH: std::sync::Mutex<Option<Option<PathBuf>>> = std::sync::Mutex::new(None);

/// Locate a usable Git Bash on Windows and cache the answer.
///
/// **Candidate sources, in order** (only these are ever *executed*):
/// 1. `HKLM\SOFTWARE\GitForWindows\InstallPath` — the installer's own registry
///    record. The key NAME is hard-coded, never the path: each machine answers
///    with its own location (this box reports `D:\Apps\Git`, which no hard-coded
///    candidate list would ever find).
/// 2. The standard per-user / per-machine install locations.
///
/// **PATH is deliberately NOT probed.** The liveness check below *executes* the
/// candidate, so sourcing candidates from PATH would mean running an arbitrary
/// `bash.exe` that merely happens to sit on PATH — before the user has issued a
/// single command, and with no consent. Registry + standard locations are
/// administrator-controlled; PATH is not. A portable/scoop install is simply not
/// auto-detected and the user gets PowerShell, which works.
fn git_bash_exe() -> Option<PathBuf> {
    {
        let slot = GIT_BASH.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = slot.as_ref() {
            return cached.clone();
        }
    }
    // Probe OUTSIDE the lock. Holding a `std::sync::Mutex` across a spawn plus a
    // polling sleep would block every other caller for up to one probe timeout
    // per candidate — and those callers are tokio workers. Two threads racing
    // here merely probe twice and agree; neither can observe a torn value.
    let found = if !cfg!(windows) {
        None
    } else {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(install) = git_install_path_from_registry() {
            candidates.push(install.join("bin").join("bash.exe"));
        }
        for env in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
            if let Ok(pf) = std::env::var(env) {
                candidates.push(PathBuf::from(pf).join("Git").join("bin").join("bash.exe"));
            }
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(local)
                    .join("Programs")
                    .join("Git")
                    .join("bin")
                    .join("bash.exe"),
            );
        }
        // WSL launcher exclusion (2026-12 real-machine incident). `System32\bash.exe`
        // is the WSL launcher, NOT Git Bash: when the default distro has no
        // usable /bin/bash it fails with `WSL Relay: execvpe(/bin/bash) failed`
        // and exit code 1 — a shape the run-time fallback cannot detect (the
        // process *starts and exits*, no sentinel logic fires for the exit-1
        // case), and the user's shell tool stays dead while the app runs. The
        // probe must reject it before ever spawning it, so PowerShell takes
        // over. Cheap string scan; the candidate list stays short either way.
        candidates.retain(|p| !is_wsl_bash(p));
        // `is_file()` first: it is a cheap stat, so a non-existent location never
        // costs a process spawn below.
        candidates.retain(|p| p.is_file());
        // De-duplicate: the registry root and a standard path can resolve to the
        // same file, and every extra entry can cost up to one probe timeout.
        candidates.sort();
        candidates.dedup();
        // Existence is not enough: a broken install must fall through to
        // PowerShell, not take the whole shell tool down. Take the FIRST
        // candidate that actually answers a trivial script.
        candidates.into_iter().find(|p| git_bash_is_runnable(p))
    };
    let mut slot = GIT_BASH.lock().unwrap_or_else(|e| e.into_inner());
    // Only fill an still-empty slot: a concurrent `demote_git_bash` must win.
    if slot.is_none() {
        *slot = Some(found.clone());
    }
    slot.clone().flatten()
}

/// Run the one-shot Git Bash probe on the blocking pool.
///
/// The probe spawns a process and polls it with `thread::sleep`, which must not
/// happen on a tokio worker. Callers that are already in an async context use
/// this once before touching [`prepare_shell`] / [`shell_kind`]; afterwards the
/// cache answers and no further blocking occurs.
pub(crate) async fn ensure_shell_probed() {
    if !cfg!(windows) {
        return;
    }
    let already = GIT_BASH.lock().unwrap_or_else(|e| e.into_inner()).is_some();
    if already {
        return;
    }
    let _ = tokio::task::spawn_blocking(git_bash_exe).await;
}

/// Read `HKLM\SOFTWARE\GitForWindows\InstallPath` (the value the Git for Windows
/// installer writes). Returns `None` on any failure — no registry, no key, no
/// value — which simply leaves the standard-path candidates to answer.
///
/// Uses `winreg` (already in the dependency tree) rather than shelling out to
/// `reg.exe`: no child process, no output parsing, no console flash.
#[cfg(windows)]
fn git_install_path_from_registry() -> Option<PathBuf> {
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY};
    use winreg::RegKey;
    // Both views are tried: a 32-bit installer on 64-bit Windows writes to the
    // WOW6432Node view, and a 64-bit installer writes to the native one.
    for flags in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
        let Ok(key) = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey_with_flags(r"SOFTWARE\GitForWindows", KEY_READ | flags)
        else {
            continue;
        };
        if let Ok(path) = key.get_value::<String, _>("InstallPath") {
            let trimmed = path.trim();
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn git_install_path_from_registry() -> Option<PathBuf> {
    None
}

/// Permanently demote Git Bash after a run-time failure.
///
/// Without this the probe result stays cached for the process lifetime, so a
/// Git Bash that breaks mid-run costs one failed spawn on **every** subsequent
/// command instead of exactly one.
///
/// "Permanently" is deliberate and load-bearing: the sentinel-based detector in
/// [`run_with_git_bash_fallback`] now only fires when the wrapper provably never
/// started, so a demotion is real evidence that the shell is gone — re-probing on
/// every later command would just pay a failed spawn each time. A user who
/// repairs Git Bash mid-session gets it back on the next app start.
fn demote_git_bash() {
    let mut slot = GIT_BASH.lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some(None);
    tracing::warn!(target: "shell", "Git Bash marked unusable for the rest of this process");
}

/// How long the liveness probe may take before the candidate is declared dead.
/// A healthy Git Bash answers `bash -c 'exit 0'` in well under a second; this
/// ceiling only exists so a wedged / half-dead install cannot stall startup.
const GIT_BASH_PROBE_TIMEOUT_MS: u64 = 5_000;

/// Per-session persisted working directory (POSIX form on Git Bash / Unix).
/// Lets `cd` in one bash call carry into the next, as the model expects.
static SESSION_CWD: once_cell::sync::Lazy<Mutex<HashMap<String, PathBuf>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(HashMap::new()));

/// True for the WSL launcher (`System32\bash.exe`), which is **not** Git Bash:
/// it boots a Linux VM with a different filesystem, so POSIX commands would run
/// against `/mnt/c/...` instead of the workspace.
///
/// Load-bearing in the probe (`git_bash_exe`): a registry `InstallPath` or an
/// environment variable could point there, and on a box whose default distro
/// has no /bin/bash the launcher fails every command with
/// `WSL Relay: execvpe(/bin/bash) failed` — a failure shape the run-time
/// fallback cannot recover from (process starts, exits 1, sentinel logic only
/// covers the no-start shape). The cost of checking is one string scan.
fn is_wsl_bash(p: &Path) -> bool {
    let s = p.to_string_lossy().to_lowercase();
    s.contains("\\system32\\") || s.contains("\\syswow64\\")
}

/// True when `bash` at `exe` actually executes.
///
/// **This is the "Git Bash is broken" guard.** A leftover / truncated /
/// dependency-less `bash.exe` satisfies `is_file()` but fails (or hangs) on
/// spawn, and the pre-existing probe selected it anyway — after which *every*
/// shell call failed and the whole tool became unusable. Spawning the real
/// command is the only honest test: `bash --version` still exits 0 on some
/// builds that cannot run `-c` scripts, so the probe runs a trivial script.
///
/// Synchronous by design: it is called once, from the cached probe, before any
/// async context exists (and `prepare_powershell`'s `.ps1` fallback needs a
/// blocking file write anyway). The child is killed on timeout, so a wedged
/// install can never hang the caller.
///
/// Deliberately **not** `cfg!(windows)`-gated: a non-Windows build never
/// reaches here (the probe returns early), but keeping the function plain makes
/// it unit-testable on every platform — including the Linux CI gate.
fn git_bash_is_runnable(exe: &Path) -> bool {
    use std::process::Stdio;
    // WSL launcher guard: never spawn it, even if it slips past the candidate
    // filter (e.g. a future candidate source). The launcher would attach a
    // Linux VM — wrong filesystem, and on a distro without /bin/bash it fails
    // with `WSL Relay: execvpe(/bin/bash) failed` (exit 1), a shape the
    // run-time fallback does not cover.
    if is_wsl_bash(exe) {
        return false;
    }
    let mut cmd = std::process::Command::new(exe);
    cmd.args(["--noprofile", "--norc", "-c", "exit 0"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Attribute block, not an inline `if cfg!(windows)`: both arms of a
        // runtime `if` are type-checked, which breaks the Linux CI gate.
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_millis(GIT_BASH_PROBE_TIMEOUT_MS);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            // Could not even be reaped — treat as broken rather than trust it.
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(_) => return false,
        }
    }
}

/// The shell a bash call will actually use. Stable for the process lifetime.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ShellKind {
    GitBash,
    PowerShell,
    Sh,
}

pub(crate) fn shell_kind() -> ShellKind {
    if cfg!(windows) {
        if git_bash_exe().is_some() {
            ShellKind::GitBash
        } else {
            ShellKind::PowerShell
        }
    } else {
        ShellKind::Sh
    }
}

/// A ready-to-spawn shell invocation: argv, an optional temp script to clean up
/// (PowerShell over-long fallback), an optional cwd-capture file to read after
/// the run to persist the working directory, and an optional liveness sentinel
/// whose absence after the run proves the shell never reached the command.
pub(crate) struct PreparedShell {
    pub(crate) argv: Vec<std::ffi::OsString>,
    pub(crate) temp_script: Option<PathBuf>,
    pub(crate) cwd_file: Option<PathBuf>,
    /// Written by the **first** statement of the wrapper, before the user's
    /// command. See [`run_with_git_bash_fallback`] for why the cwd capture is not
    /// usable as this signal.
    pub(crate) sentinel: Option<PathBuf>,
}

/// Single-quote a string for POSIX shells (handles embedded quotes).
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Wrap a POSIX command so it starts in `start_cwd`, records its final working
/// directory to `cwd_file`, and preserves the command's own exit code. The
/// capture is a side file (not stdout) so it never pollutes the observation.
///
/// `sentinel` is stamped with [`SENTINEL_MARKER`] by the **very first** statement,
/// ahead of everything else, so a missing marker after the run means the shell
/// died before it could execute a single line of the wrapper.
fn wrap_posix_cwd(
    command: &str,
    start_cwd: &Path,
    cwd_file: &Path,
    sentinel: Option<&Path>,
) -> String {
    let cwd = start_cwd.to_string_lossy().replace('\\', "/");
    let file = cwd_file.to_string_lossy().replace('\\', "/");
    let probe = match sentinel {
        Some(s) => format!(
            "echo {} > {} 2>/dev/null\n",
            sh_quote(SENTINEL_MARKER),
            sh_quote(&s.to_string_lossy().replace('\\', "/"))
        ),
        None => String::new(),
    };
    format!(
        "{probe}cd {cd} 2>/dev/null\n{cmd}\n__gwork_ec=$?\npwd -P > {file} 2>/dev/null\nexit $__gwork_ec",
        probe = probe,
        cd = sh_quote(&cwd),
        cmd = command,
        file = sh_quote(&file),
    )
}

/// Written into the sentinel file by the wrapper's first statement. The file is
/// **pre-created empty by the kernel**, so "marker absent" is unambiguous: the
/// shell never ran the wrapper. Pre-creating it also means the detector can never
/// mistake an unwritable temp dir for a dead shell — which would re-run an
/// already-executed, side-effecting command.
const SENTINEL_MARKER: &str = "gwork-live";

/// Build the shell invocation for `command`, starting in `start_cwd`.
///
/// Windows prefers Git Bash (the model's POSIX prior — `&&`, `grep`, heredocs
/// work as expected) and falls back to PowerShell when Git Bash is absent, so a
/// user without Git Bash still gets a working shell. Unix uses `sh`. The POSIX
/// shells additionally persist the working directory across calls; the
/// PowerShell fallback keeps the historical workspace-fixed cwd (its exit-code
/// semantics make a safe wrapper fragile, and it is only the fallback path).
pub(crate) fn prepare_shell(command: &str, start_cwd: &Path) -> std::io::Result<PreparedShell> {
    prepare_shell_with(command, start_cwd, shell_kind())
}

/// [`prepare_shell`] with the shell kind supplied explicitly, so the run-time
/// fallback below can re-prepare without the cached probe getting in the way.
///
/// `GitBash` with no live probe hit falls through to PowerShell instead of
/// panicking: after [`demote_git_bash`] the cached probe is `None`, and an
/// `expect` here would abort the process on the very command that is supposed
/// to recover.
fn prepare_shell_with(
    command: &str,
    start_cwd: &Path,
    kind: ShellKind,
) -> std::io::Result<PreparedShell> {
    use std::ffi::OsString;
    let kind = match kind {
        ShellKind::GitBash if git_bash_exe().is_none() => ShellKind::PowerShell,
        other => other,
    };
    // A liveness sentinel is only needed where the run-time fallback exists, i.e.
    // Git Bash. PowerShell and `sh` have no second shell to fall back to, so
    // spending a temp file on them would be pure overhead.
    let sentinel = match kind {
        ShellKind::GitBash => {
            let path = std::env::temp_dir().join(format!("gwork-live-{}", uuid::Uuid::new_v4()));
            // Pre-create it EMPTY. The wrapper's first statement overwrites it
            // with `SENTINEL_MARKER`, so the detector can tell "shell never ran
            // the wrapper" (file still empty) apart from "temp dir unwritable"
            // (file missing). Without this, an unwritable temp dir would look
            // like a dead shell and re-run an already-executed command.
            if std::fs::write(&path, b"").is_err() {
                None
            } else {
                Some(path)
            }
        }
        _ => None,
    };
    match kind {
        ShellKind::PowerShell => {
            // The PowerShell path persists the working directory too: a fallback
            // that silently dropped `cd` continuity would make "Git Bash broke"
            // cost the user a capability, not just a dialect.
            let cwd_file = std::env::temp_dir().join(format!("gwork-cwd-{}", uuid::Uuid::new_v4()));
            let wrapped = wrap_powershell_cwd(command, start_cwd, &cwd_file);
            let p = prepare_powershell(&wrapped)?;
            Ok(PreparedShell {
                argv: p.argv,
                temp_script: p.temp_script,
                cwd_file: Some(cwd_file),
                sentinel: None,
            })
        }
        kind => {
            let cwd_file = std::env::temp_dir().join(format!("gwork-cwd-{}", uuid::Uuid::new_v4()));
            let wrapped = wrap_posix_cwd(command, start_cwd, &cwd_file, sentinel.as_deref());
            let argv = match kind {
                ShellKind::GitBash => {
                    let bash = git_bash_exe().expect("checked live above");
                    vec![
                        OsString::from(bash),
                        OsString::from("-c"),
                        OsString::from(wrapped),
                    ]
                }
                _ => vec![
                    OsString::from("sh"),
                    OsString::from("-c"),
                    OsString::from(wrapped),
                ],
            };
            Ok(PreparedShell {
                argv,
                temp_script: None,
                cwd_file: Some(cwd_file),
                sentinel,
            })
        }
    }
}

/// PowerShell counterpart of [`wrap_posix_cwd`]: start in `start_cwd`, run the
/// command, record the final location, and re-raise the command's exit code.
///
/// **Exit code.** PowerShell has no `$?`-to-exit-code shortcut, and the two
/// sources disagree in opposite directions, so both are needed:
/// - `$LASTEXITCODE` carries a *native* command's code, but a failing **cmdlet**
///   leaves it untouched (still 0) — `Get-Item Z:\missing` would report success.
/// - `$?` covers cmdlets and `throw`, but **it is clobbered by every statement
///   that runs after the command, including a plain assignment** (measured: a
///   failing cmdlet leaves `$?` = `False`, and the very next `$x = 1` flips it
///   back to `True`).
///
/// So `$?` MUST be read by the **first** statement after the command, before
/// `$LASTEXITCODE` is assigned. Reading both inside one statement —
/// `$ec = $LASTEXITCODE; $ok = $?` — is WRONG: PowerShell evaluates `;`-separated
/// statements one at a time, so `$?` there reflects the *assignment*, i.e.
/// always `True`. That version reported exit 0 for every failing cmdlet while
/// the un-wrapped command correctly exited 1.
fn wrap_powershell_cwd(command: &str, start_cwd: &Path, cwd_file: &Path) -> String {
    let cwd = start_cwd.to_string_lossy().replace('/', "\\");
    let file = cwd_file.to_string_lossy().replace('/', "\\");
    format!(
        "Set-Location -LiteralPath {cwd} -ErrorAction SilentlyContinue\r\n\
         {cmd}\r\n\
         $__gwork_ok = $?\r\n\
         $__gwork_ec = $LASTEXITCODE\r\n\
         if (-not $__gwork_ok -and ($null -eq $__gwork_ec -or $__gwork_ec -eq 0)) {{ $__gwork_ec = 1 }}\r\n\
         if ($null -eq $__gwork_ec) {{ $__gwork_ec = 0 }}\r\n\
         (Get-Location).Path | Out-File -FilePath {file} -Encoding UTF8 -ErrorAction SilentlyContinue\r\n\
         exit $__gwork_ec",
        cwd = ps_quote(&cwd),
        cmd = command,
        file = ps_quote(&file),
    )
}

/// Single-quote a string for PowerShell (doubles embedded quotes).
fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Run a foreground command, transparently retrying on PowerShell when Git Bash
/// turns out to be unusable at spawn time.
///
/// The probe in [`git_bash_exe`] already verifies liveness once per process, but
/// a long-lived service can outlive that check: Git Bash can be uninstalled,
/// upgraded badly or lose a DLL **while the app is running**. The cached
/// `OnceCell` would then keep handing out a dead path and every subsequent
/// command would fail — exactly the "Git Bash 坏了 → 整个工具不可用" failure.
///
/// So a **spawn failure** (not a non-zero exit: that is the command's own
/// answer, and must be reported verbatim) on the Git Bash path is retried once
/// through PowerShell. The retry re-prepares the command for PowerShell, so it
/// never feeds a POSIX script to a PowerShell host.
///
/// **A second, subtler shape of breakage**: the process spawns but dies
/// instantly with a DLL / loader error, which is what a damaged install actually
/// does. That surfaces as a normal non-zero exit and would otherwise be reported
/// to the model as the command's own failure — while the real command never ran.
/// Distinguishing the two needs a positive signal, and it must not be inferred
/// from "no output", because plenty of legitimate commands produce none.
///
/// The **sentinel file** written by the wrapper's first statement is that
/// signal: it exists ⟺ the shell got far enough to execute wrapper code, so its
/// absence after a completed run proves the shell died before reaching the
/// user's command. This matters because the cwd capture is NOT usable here —
/// measured against a healthy Git Bash, `exit 0` / `exit 1` / `exec true` /
/// `set -e; false` / `kill -9 $$` all skip the wrapper tail (they terminate the
/// shell before it runs), which made an "output empty + capture missing"
/// heuristic demote a perfectly good Git Bash **permanently** and re-run the
/// user's side-effecting command a second time on PowerShell.
async fn run_with_git_bash_fallback(
    command: &str,
    start_cwd: &Path,
    build: impl Fn(&PreparedShell) -> Command,
    timeout_ms: u64,
    cancel: Option<tokio_util::sync::CancellationToken>,
    owner: &str,
) -> (CommandResult, Option<PathBuf>) {
    let prepared = match prepare_shell(command, start_cwd) {
        Ok(p) => p,
        Err(e) => {
            return (
                CommandResult {
                    status: None,
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                    outcome: CommandOutcome::SpawnFailed,
                    error: Some(format!("Failed to prepare shell command: {}", e)),
                },
                None,
            )
        }
    };
    let cwd_file = prepared.cwd_file.clone();
    let sentinel = prepared.sentinel.clone();
    let _guard = TempScriptGuard(prepared.temp_script.clone());
    let attempted_git_bash = shell_kind() == ShellKind::GitBash;
    let mut r = run_command(build(&prepared), timeout_ms, cancel.clone(), owner).await;
    // The sentinel is consumed here, whatever the outcome: leaving it behind
    // would leak a temp file per command. `ran` requires the wrapper's own
    // marker, not mere existence — the file is pre-created empty by the kernel.
    let sentinel_ran = match &sentinel {
        Some(f) => {
            let ran =
                matches!(tokio::fs::read_to_string(f).await, Ok(t) if t.contains(SENTINEL_MARKER));
            let _ = tokio::fs::remove_file(f).await;
            ran
        }
        None => false,
    };
    // `SpawnFailed` is unambiguous. Otherwise the shell must have *finished*
    // (`Exited`) without ever running its own first statement — anything else
    // (timeout / cancel / output cap) is the command's own story.
    let shell_died = r.outcome == CommandOutcome::SpawnFailed
        || (attempted_git_bash
            && r.outcome == CommandOutcome::Exited
            && sentinel.is_some()
            && !sentinel_ran);
    if !shell_died || !attempted_git_bash {
        return (r, cwd_file);
    }

    // Git Bash is unusable. Demote it for the rest of the process so later
    // commands do not each pay a failed run first, then retry on PowerShell.
    demote_git_bash();
    tracing::warn!(
        target: "shell",
        error = r.error.as_deref().unwrap_or(""),
        "Git Bash unusable; falling back to PowerShell",
    );
    let ps = match prepare_shell_with(command, start_cwd, ShellKind::PowerShell) {
        Ok(p) => p,
        Err(e) => {
            r.error = Some(format!(
                "Git Bash is unavailable and the PowerShell fallback could not be prepared: {}",
                e
            ));
            return (r, None);
        }
    };
    // Build the retry command BEFORE moving `temp_script` out of `ps`: the
    // guard must own the script for the whole run, while `build` only borrows.
    let ps_cmd = build(&ps);
    let ps_cwd = ps.cwd_file.clone();
    let _ps_guard = TempScriptGuard(ps.temp_script);
    // Report the fallback: the model must know the dialect changed, or it will
    // keep writing POSIX that the next call also has to re-route.
    let mut r2 = run_command(ps_cmd, timeout_ms, cancel, owner).await;
    if r2.outcome == CommandOutcome::SpawnFailed {
        r2.error = Some(format!(
            "Both shells failed to start. Git Bash: {}; PowerShell: {}",
            r.error.unwrap_or_else(|| "spawn failed".into()),
            r2.error.unwrap_or_else(|| "spawn failed".into()),
        ));
    }
    (r2, ps_cwd)
}

/// HITL approval path: run an approved command through the same shell selection
/// **and the same Git-Bash-broken fallback** as [`BashTool::execute`].
///
/// Exposed crate-wide because `server::execute_approved_command` lives in another
/// module: an approved command must not be the one path that still dies when
/// Git Bash breaks. Returns the rendered text (the tool-result payload) plus the
/// cwd-capture file to persist.
pub(crate) async fn run_approved_with_fallback(
    command: &str,
    start_cwd: &Path,
    workspace: &Path,
    timeout_ms: u64,
    cancel: Option<tokio_util::sync::CancellationToken>,
    owner: &str,
) -> (String, Option<PathBuf>) {
    ensure_shell_probed().await;
    let (mut r, cwd_file) = run_with_git_bash_fallback(
        command,
        start_cwd,
        |prepared| build_shell_command(prepared, workspace),
        timeout_ms,
        cancel,
        owner,
    )
    .await;
    if r.outcome == CommandOutcome::TimedOut {
        r.error = Some(format!("Command timed out after {}ms", timeout_ms));
    }
    (format_command_result(&r).text, cwd_file)
}

/// Read the cwd-capture file (if any) and persist the working directory for the
/// session, then remove the file. A missing/invalid capture leaves the previous
/// value untouched — a failed `pwd` must not reset the cwd to the workspace.
///
/// **The BOM must be stripped.** Windows PowerShell 5.1's `Out-File -Encoding
/// UTF8` writes a UTF-8 BOM, and `str::trim()` does NOT remove `U+FEFF` (it is
/// not Unicode `White_Space`). Measured on this box: the capture file starts
/// `EF BB BF 44`, `read_to_string` yields first char `U+FEFF`, `trim()` keeps it,
/// and `PathBuf::is_dir()` on `"\u{FEFF}D:\\..."` is `false` — so without the
/// strip below every PowerShell `cd` was silently discarded, with no error
/// anywhere. POSIX `pwd` writes no BOM, so the strip is a no-op there.
pub(crate) async fn persist_cwd(session: &str, cwd_file: Option<PathBuf>) {
    let Some(file) = cwd_file else { return };
    let captured = tokio::fs::read_to_string(&file).await.ok();
    let _ = tokio::fs::remove_file(&file).await;
    let Some(text) = captured else { return };
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    let dir = PathBuf::from(trimmed);
    if !trimmed.is_empty() && dir.is_dir() {
        SESSION_CWD.lock().await.insert(session.to_string(), dir);
    }
}

/// The starting working directory for a session: the persisted one if it still
/// exists, otherwise the workspace.
pub(crate) async fn start_cwd(session: &str, workspace: &Path) -> PathBuf {
    let saved = SESSION_CWD.lock().await.get(session).cloned();
    match saved {
        Some(p) if p.is_dir() => p,
        _ => workspace.to_path_buf(),
    }
}

/// The bash description, resolved once from the active shell. `shell_kind()` is a
/// cached probe (stable for the process lifetime), so a `Lazy<String>` yields a
/// `&'static str` without re-probing on every schema build. The detailed dialect
/// rules live in the system prompt; this stays a one-line pointer to them so the
/// tool roster does not balloon the context.
static BASH_DESCRIPTION: once_cell::sync::Lazy<String> = once_cell::sync::Lazy::new(|| {
    let shell = match shell_kind() {
        ShellKind::GitBash => "Git Bash (POSIX: `&&`, `grep`, heredocs work)",
        ShellKind::PowerShell => {
            "Windows PowerShell 5.1 (NOT bash: POSIX syntax and `&&`/`||` are unavailable)"
        }
        ShellKind::Sh => "sh",
    };
    format!(
        "Execute a shell command. The shell is {shell}; follow the shell dialect rules in the \
         system prompt. Set run_in_background=true for long tasks; use bash_output to check progress."
    )
});

pub struct BashTool;

#[async_trait]
impl Tool for BashTool {
    fn name(&self) -> &str {
        "bash"
    }
    fn description(&self) -> &str {
        BASH_DESCRIPTION.as_str()
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "The command to execute"},
                "timeout": {"type": "integer", "description": "Timeout in milliseconds (default 120000)"},
                "run_in_background": {"type": "boolean", "description": "Run in background; returns a session_id"}
            },
            "required": ["command"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let command = args["command"].as_str().unwrap_or_default();
        if command.is_empty() {
            return ToolOutput::err("Empty command");
        }
        let timeout_ms = args["timeout"].as_u64().unwrap_or(120_000);
        let background = args["run_in_background"].as_bool().unwrap_or(false);

        // HITL approval gate: the shape axis (nine rules ported from Java
        // `HitlStrategy`) runs first and short-circuits; the workspace-boundary
        // axis (`BashPathGuard`) is the last gate. Java adjudicates in exactly
        // this order — irreversibility is more urgent than boundary crossing.
        //
        // `ctx.workspace` is the boundary. Java resolves it from the tool
        // context's `__cwd` (`HitlStrategy.java:465-487`); here it is a struct
        // field, which additionally means **the model cannot widen the boundary
        // through tool arguments** (Java locks this with
        // `modelSuppliedCwdCannotWidenBoundary`).
        if ctx.approval_required() && !ctx.hitl_approved {
            let exempt = crate::hitl::path_guard::resolve_exempt_dirs(&ctx.bash_exempt_dirs);
            if let Some(reason) =
                crate::hitl::shape::evaluate(command, Some(&ctx.workspace), &exempt)
            {
                // The reason is the approval card's body text in Java
                // (`HITLInterceptor.java:147-150`). `Frame::hitl` has no reason
                // field, so it is logged rather than dropped: extending the frame
                // would touch the WS protocol and two frontend files, which is a
                // separate change.
                tracing::warn!(target: "hitl", session = %ctx.session_id, reason = %reason, "bash gated");
                if let Some(tx) = &ctx.frame_tx {
                    // actionId must be this invocation's tool_call_id: the frontend
                    // stores it on the card and later matches the `hitl_released`
                    // frame against it. The literal "pending" this used to send never
                    // matched anything, so switching to full access left the approval
                    // card stuck in its clickable pending state.
                    let frame = crate::protocol::Frame::hitl(
                        &ctx.session_id,
                        "bash",
                        command,
                        ctx.action_id(),
                    );
                    let _ = tx.send(frame);
                }
                return ToolOutput::suspend_hitl(command, Some(timeout_ms), background);
            }
        }

        // Cooperative cancellation check before starting.
        if ctx.cancel.is_cancelled() {
            return ToolOutput::err("Cancelled");
        }

        // bash can mutate files outside write/edit; make sure the run still has
        // a manifest to publish (possiblyIncomplete warning) at finish time.
        if let Some(ledger) = &ctx.change_ledger {
            ledger.note_bash(&ctx.session_id, &ctx.run_id);
        }

        // Build the command via the shared shell selector: Git Bash (POSIX) on
        // Windows when installed, PowerShell fallback otherwise, `sh` on Unix.
        // The POSIX shells wrap the command to persist the working directory
        // across calls; the wrapper `cd`s into the persisted cwd, so the spawn
        // `current_dir` stays the workspace (a valid Win32 path — a persisted
        // `/c/...` POSIX path is not).
        //
        // The HITL gate above adjudicates the **raw** command — wrapping and
        // encoding happen only here, after approval, and never feed back into a
        // shape check.
        let start = start_cwd(&ctx.root_session_id, &ctx.workspace).await;
        // One-shot probe on the blocking pool, so the first command of the process
        // cannot stall a tokio worker for up to one probe timeout per candidate.
        ensure_shell_probed().await;

        if background {
            let prepared = match prepare_shell(command, &start) {
                Ok(p) => p,
                Err(e) => {
                    return ToolOutput::err(format!("Failed to prepare shell command: {}", e))
                }
            };
            // The task outlives `execute` (which returns a session id at once),
            // so ownership of the temp script moves to the background reader,
            // which deletes it after the child has exited. A guard here would
            // unlink the script before PowerShell ever loads it.
            return run_background(
                background_job(prepared, command, &start, &ctx.workspace),
                &ctx.session_id,
                &ctx.root_session_id,
                ctx.cancel.clone(),
                (&ctx.tool_call_id, ctx.frame_tx.as_ref()),
            )
            .await;
        }

        // Synchronous path: bounded by `run_command` (stdin EOF, file-backed
        // stdio, timeout, cancellation, output ceiling, process-tree kill), and
        // routed through the Git-Bash-broken fallback so a Git Bash that dies
        // mid-run cannot take the whole shell tool down.
        let (r, cwd_file) = run_with_git_bash_fallback(
            command,
            &start,
            |prepared| build_shell_command(prepared, &ctx.workspace),
            timeout_ms,
            Some(ctx.cancel.clone()),
            &ctx.root_session_id,
        )
        .await;
        let mut r = r;
        if r.outcome == CommandOutcome::TimedOut {
            r.error = Some(format!("Command timed out after {}ms", timeout_ms));
        }
        let result = format_command_result(&r);
        persist_cwd(&ctx.root_session_id, cwd_file).await;
        result
    }
}

/// Decode + ANSI-strip + merge the two streams into the canonical observation
/// text (stdout, then a labelled stderr block). Shared by the foreground
/// renderer, the termination renderer and the live background snapshot so all
/// three agree on what the output looks like.
///
/// Legacy Windows consoles emit GBK; lossy UTF-8 turned that into replacement
/// blocks in tool results. ANSI colour codes are stripped **after** decoding,
/// not on the bytes: the escape introducer is 0x1B (ASCII) and survives every
/// encoding, but a CSI sequence can sit between two halves of a multi-byte
/// character's neighbours, and stripping on raw bytes would leave the SGR
/// params behind as text (see `textcodec::strip_ansi`).
fn render_streams(stdout: &[u8], stderr: &[u8]) -> String {
    let stdout = crate::textcodec::strip_ansi(&crate::textcodec::decode_bytes(stdout));
    let stderr = crate::textcodec::strip_ansi(&crate::textcodec::decode_bytes(stderr));
    let mut text = String::new();
    if !stdout.is_empty() {
        text.push_str(&stdout);
    }
    if !stderr.is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str("[stderr]\n");
        text.push_str(&stderr);
    }
    text
}

/// Head + tail truncation for very long output (32K head, 16K tail).
/// This is applied only while rendering observations; `read_capped` remains the
/// authoritative bounded physical-output read, so tail retention cannot grow it.
fn truncate_head_tail(text: String) -> String {
    if text.chars().count() <= 64_000 {
        return text;
    }
    let head: String = text.chars().take(32_000).collect();
    let tail: String = text
        .chars()
        .rev()
        .take(16_000)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("{}\n... [truncated] ...\n{}", head, tail)
}

fn format_output(output: &std::process::Output) -> ToolOutput {
    let mut text = render_streams(&output.stdout, &output.stderr);
    let code = output.status.code().unwrap_or(-1);
    if text.is_empty() {
        text = format!("[exit code: {}]", code);
    } else {
        text.push_str(&format!("\n[exit code: {}]", code));
    }
    let text = truncate_head_tail(text);
    if output.status.success() {
        ToolOutput::ok(text)
    } else {
        ToolOutput::err(text)
    }
}

/// Turn a [`PreparedShell`] into a spawnable command rooted at `workspace`.
///
/// The spawn `current_dir` stays the workspace (a valid Win32 path — a persisted
/// `/c/...` POSIX path is not); the wrapper `cd`s into the persisted cwd itself.
/// `CREATE_NO_WINDOW` is behind tokio's `cfg_windows!`, so the attribute block
/// is mandatory: inside a runtime `if cfg!(windows)` both arms are still
/// type-checked and the call would not exist on the Linux CI gate.
pub(crate) fn build_shell_command(prepared: &PreparedShell, workspace: &Path) -> Command {
    let mut cmd = Command::new(&prepared.argv[0]);
    cmd.args(&prepared.argv[1..]);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.current_dir(workspace);
    cmd
}

/// Everything a background run needs to fall back to PowerShell *later*, once
/// the spawned task discovers Git Bash never started.
///
/// A background task returns a session id immediately, so the fallback cannot
/// run inline the way [`run_with_git_bash_fallback`] does. Without this the
/// background path — including HITL-approved background commands — was the one
/// route that still died outright when Git Bash broke.
pub(crate) struct BackgroundJob {
    pub(crate) cmd: Command,
    pub(crate) temp_script: Option<PathBuf>,
    pub(crate) cwd_file: Option<PathBuf>,
    pub(crate) sentinel: Option<PathBuf>,
    pub(crate) attempted_git_bash: bool,
    pub(crate) command: String,
    pub(crate) start_cwd: PathBuf,
    pub(crate) workspace: PathBuf,
}

/// Assemble a [`BackgroundJob`] from an already-prepared shell.
pub(crate) fn background_job(
    prepared: PreparedShell,
    command: &str,
    start_cwd: &Path,
    workspace: &Path,
) -> BackgroundJob {
    BackgroundJob {
        cmd: build_shell_command(&prepared, workspace),
        temp_script: prepared.temp_script,
        cwd_file: prepared.cwd_file,
        sentinel: prepared.sentinel,
        attempted_git_bash: shell_kind() == ShellKind::GitBash,
        command: command.to_string(),
        start_cwd: start_cwd.to_path_buf(),
        workspace: workspace.to_path_buf(),
    }
}

/// Consume the liveness sentinel: `true` when the wrapper stamped it, i.e. the
/// shell really ran. Removes the file either way so it cannot leak per command.
async fn sentinel_ran(sentinel: &Option<PathBuf>) -> bool {
    let Some(f) = sentinel else { return false };
    let ran = matches!(tokio::fs::read_to_string(f).await, Ok(t) if t.contains(SENTINEL_MARKER));
    let _ = tokio::fs::remove_file(f).await;
    ran
}

pub(crate) async fn run_background(
    job: BackgroundJob,
    session_id: &str,
    root_session_id: &str,
    cancel: tokio_util::sync::CancellationToken,
    // `(tool_call_id, frame_tx)`: lets the UI show the task as a running row
    // in the background-task panel. The tx is ALSO used by the spawned task
    // to emit `bg_done` (keyed by bgKey) when the command really finishes —
    // NOT when the bash tool call returns (see protocol::Frame::bg_done).
    ui: (
        &str,
        Option<&tokio::sync::mpsc::UnboundedSender<crate::protocol::Frame>>,
    ),
) -> ToolOutput {
    let session_id_bg = format!("bg-{}", &uuid::Uuid::new_v4().to_string()[..8]);
    // Register BEFORE the spawn can complete (a task can finish inside the
    // yield window). Pair it with `unregister_running` in the SAME spawned
    // task below on every path — including timeout / cancellation, which the
    // old implementation never reached because its pipe reader never saw EOF.
    //
    // Per-task child token: the task still dies when the owning run is
    // stopped (parent cancel propagates), but the UI's "terminate this
    // background task" button can now cancel exactly this one via
    // `bg_gate::kill("bg-…")` without touching the run.
    //
    // Two scopes, both required (see `bg_gate`'s module docs): the run that
    // starts the command owns its gate and gets the completion notice, while the
    // real conversation is what Stop / session deletion must reach. Inside a
    // sub-agent `session_id` is a synthetic `sub-*` id, so registering by that
    // alone left a nested background command invisible to both. Frames keep using
    // `session_id` — that is what the UI routes cards on.
    let bg_cancel = cancel.child_token();
    if !crate::react::bg_gate::register_killable(
        session_id,
        root_session_id,
        &session_id_bg,
        &bg_cancel,
    )
    .await
    {
        // The session was deleted while this tool call was in flight. Starting
        // the command now would run it for a conversation nobody can report to.
        return ToolOutput::err(
            "The session was deleted before this background command could start; nothing was started.",
        );
    }
    if let Some(tx) = ui.1 {
        let _ = tx.send(crate::protocol::Frame::bg_running(
            session_id,
            ui.0,
            &session_id_bg,
            &job.command,
            "running",
        ));
    }
    let buf = Arc::new(Mutex::new(LiveOutputTail::default()));
    let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let mut sessions = BG_SESSIONS.lock().await;
        // Finished sessions linger so bash_output can still fetch the result;
        // evict them after an hour so a long-lived process cannot accumulate
        // entries without bound.
        sessions.retain(|_, s| {
            !s.finished.load(std::sync::atomic::Ordering::SeqCst)
                || s.created.elapsed() < std::time::Duration::from_secs(3600)
        });
        sessions.insert(
            session_id_bg.clone(),
            BgSession {
                output: buf.clone(),
                finished: finished.clone(),
                created: std::time::Instant::now(),
            },
        );
    }

    let buf2 = buf.clone();
    let fin2 = finished.clone();
    // Notice owner = the run that started the command (its gate is what has to
    // open); frame attribution stays on the run's own session id, which is what
    // the UI routes cards on.
    let owner_for_notice = session_id.to_string();
    let owner_for_frame = session_id.to_string();
    let tx_for_done = ui.1.cloned();
    let root_for_cwd = root_session_id.to_string();
    // 幸存者按**会话**收口（Stop / 删除会话都按 root 走），所以登记 owner 用 root。
    let root_for_owner = root_session_id.to_string();
    let sid_for_notice = session_id_bg.clone();
    let BackgroundJob {
        cmd,
        temp_script,
        mut cwd_file,
        sentinel,
        attempted_git_bash,
        command: command_line,
        start_cwd,
        workspace,
    } = job;
    let script_guard = TempScriptGuard(temp_script);
    tokio::spawn(async move {
        // Guard lives as long as the running command (the outer future returns
        // as soon as the session is registered).
        let _script_guard = script_guard;
        // No wall-clock ceiling: see NO_TIMEOUT. Only Stop/cap ends it.
        // The shared buffer doubles as the live snapshot target, so bash_output
        // shows progress while the command runs, not only after it exits.
        let mut r = run_command_live(
            cmd,
            NO_TIMEOUT,
            Some(bg_cancel.clone()),
            Some(buf2.clone()),
            &root_for_owner,
        )
        .await;
        // Same Git-Bash-broken recovery as the foreground path. The sentinel
        // decides, not the output: `exit` / `exec` / `set -e` legitimately skip
        // the wrapper tail, and treating those as a dead shell would re-run an
        // already-executed background command and demote a healthy Git Bash.
        let ran = sentinel_ran(&sentinel).await;
        let shell_died = r.outcome == CommandOutcome::SpawnFailed
            || (attempted_git_bash
                && r.outcome == CommandOutcome::Exited
                && sentinel.is_some()
                && !ran);
        if shell_died && attempted_git_bash {
            demote_git_bash();
            tracing::warn!(
                target: "shell",
                error = r.error.as_deref().unwrap_or(""),
                "Git Bash unusable (background); falling back to PowerShell",
            );
            match prepare_shell_with(&command_line, &start_cwd, ShellKind::PowerShell) {
                Ok(ps) => {
                    let ps_cmd = build_shell_command(&ps, &workspace);
                    cwd_file = ps.cwd_file.clone();
                    let _ps_guard = TempScriptGuard(ps.temp_script);
                    r = run_command_live(
                        ps_cmd,
                        NO_TIMEOUT,
                        Some(bg_cancel),
                        Some(buf2.clone()),
                        &root_for_owner,
                    )
                    .await;
                }
                Err(e) => {
                    r.error = Some(format!(
                        "Git Bash is unavailable and the PowerShell fallback could not be prepared: {}",
                        e
                    ));
                }
            }
        }
        // Persist the working directory the background command ended in, just
        // like the foreground path.
        persist_cwd(&root_for_cwd, cwd_file).await;
        let code = r.status.and_then(|s| s.code()).unwrap_or(-1);
        // The real "command finished" signal for the UI panel. Sent BEFORE
        // unregister_running so a frontend that also reacts to the kill
        // response sees the row settle at most once either way. Emitted on
        // every exit path (exit / kill / Stop / spawn failure).
        if let Some(tx) = tx_for_done {
            let _ = tx.send(crate::protocol::Frame::bg_done(
                &owner_for_frame,
                &sid_for_notice,
                code,
            ));
        }
        let mut text = format_command_result(&r).text;
        // Match the previous background rendering: a single combined buffer
        // with the exit code appended, ANSI stripped (UI does not interpret ESC).
        text = crate::textcodec::strip_ansi(&text);
        if !text.contains("[exit code:") {
            text.push_str(&format!("\n[exit code: {}]", code));
        }
        // Build the small notice before moving the one owning String into the
        // bounded live buffer; cloning the full output just for an 800-char
        // notice would recreate the very peak this path is meant to remove.
        // The notice is re-sent with the history on every subsequent turn, so
        // cap its tail (Java renders the same way for the same reason).
        let tail: String = text
            .chars()
            .rev()
            .take(800)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let notice =
            crate::react::bg_gate::render_bash_notice(&sid_for_notice, &command_line, code, &tail);
        // The final renderer output replaces the live tail without erasing the result.
        *buf2.lock().await = LiveOutputTail::final_result(text);
        fin2.store(true, std::sync::atomic::Ordering::SeqCst);
        // Tagged with the conversation as well as the run: a task cancelled by
        // session deletion still reaches this line, and its notice must not
        // re-create a queue for a conversation that no longer exists.
        crate::react::bg_gate::publish(&owner_for_notice, &root_for_cwd, notice).await;
        // Structural pairing: no early return above this line, so the gate is
        // released on timeout / cancel / cap / spawn failure as well as exit.
        crate::react::bg_gate::unregister_running(&sid_for_notice).await;
    });

    ToolOutput::ok(format!(
        "Background task started. session_id={}\nUse bash_output to check progress.",
        session_id_bg
    ))
}

// ─── bash_output ──────────────────────────────────────────────────────────────

pub struct BashOutputTool;

#[async_trait]
impl Tool for BashOutputTool {
    fn name(&self) -> &str {
        "bash_output"
    }
    fn description(&self) -> &str {
        "Check the output/status of a background bash task started with run_in_background=true."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "session_id": {"type": "string", "description": "The session_id returned by bash"}
            },
            "required": ["session_id"]
        })
    }
    async fn execute(&self, args: serde_json::Value, _ctx: &ToolContext) -> ToolOutput {
        let sid = args["session_id"].as_str().unwrap_or_default();
        let sessions = BG_SESSIONS.lock().await;
        let Some(sess) = sessions.get(sid) else {
            return ToolOutput::err(format!("Unknown background session: {}", sid));
        };
        let finished = sess.finished.load(std::sync::atomic::Ordering::SeqCst);
        let output = sess.output.lock().await.snapshot();
        if finished {
            ToolOutput::ok(format!("[finished]\n{}", output))
        } else if output.is_empty() {
            ToolOutput::ok("[running] (no output yet)")
        } else {
            ToolOutput::ok(format!("[running]\n{}", output))
        }
    }
}

// ─── glob ─────────────────────────────────────────────────────────────────────

pub struct GlobTool;

#[async_trait]
impl Tool for GlobTool {
    fn name(&self) -> &str {
        "glob"
    }
    fn description(&self) -> &str {
        "Find files by glob pattern (e.g. **/*.rs). Returns matching file paths."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string", "description": "Glob pattern like **/*.java"},
                "path": {"type": "string", "description": "Directory to search in (default: workspace root)"}
            },
            "required": ["pattern"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let pattern = args["pattern"].as_str().unwrap_or_default().to_string();
        let base = args["path"].as_str().unwrap_or(".").to_string();
        let base_path = match resolve_safe_with(
            &ctx.workspace,
            &readonly_extra_roots(ctx),
            ctx.space_open(),
            &base,
        ) {
            Some(p) => p,
            None => return ToolOutput::err("Invalid path"),
        };
        let workspace = ctx.workspace.clone();
        // The walk is unbounded synchronous I/O. Running it inline on a tokio
        // worker starves every other request on that worker — the same failure
        // mode the usage endpoint had. Hand it to the blocking pool instead.
        run_blocking(move || glob_sync(&pattern, &base_path, &workspace)).await
    }
}

/// Synchronous body of the `glob` tool (runs on the blocking pool).
/// Results are sorted by modification time (newest first) — the file the
/// user just touched is almost always the one the agent is looking for.
fn glob_sync(
    pattern: &str,
    base_path: &std::path::Path,
    workspace: &std::path::Path,
) -> ToolOutput {
    let pat = match glob::Pattern::new(pattern) {
        Ok(p) => p,
        Err(e) => return ToolOutput::err(format!("Invalid glob pattern: {}", e)),
    };
    // Collect more than the display cap so mtime sorting can pick the newest
    // 500 from the whole walk rather than the first 500 in readdir order.
    const COLLECT_CAP: usize = 5_000;
    let mut matches: Vec<(std::time::SystemTime, String)> = Vec::new();
    let mut visited = 0usize;
    for entry in search_walker(base_path).filter_map(|e| e.ok()) {
        visited += 1;
        if visited > GREP_MAX_VISITED || matches.len() >= COLLECT_CAP {
            break;
        }
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        if is_build_dir(path) {
            continue;
        }
        let Ok(rel) = path.strip_prefix(base_path) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if !pat.matches_path(std::path::Path::new(&rel_str)) {
            continue;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .unwrap_or(std::time::UNIX_EPOCH);
        let display = path
            .strip_prefix(workspace)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| path.to_string_lossy().replace('\\', "/"));
        matches.push((mtime, display));
    }
    matches.sort_by(|a, b| b.0.cmp(&a.0));
    let truncated = matches.len() > 500;
    matches.truncate(500);
    if matches.is_empty() {
        return ToolOutput::ok("No files matched the pattern.");
    }
    let mut out: Vec<String> = matches.into_iter().map(|(_, p)| p).collect();
    if truncated {
        out.push("... (truncated at 500)".into());
    }
    ToolOutput::ok(out.join("\n"))
}

// ─── grep ─────────────────────────────────────────────────────────────────────

pub struct GrepTool;

#[async_trait]
impl Tool for GrepTool {
    fn name(&self) -> &str {
        "grep"
    }
    fn description(&self) -> &str {
        "Search file contents by regex; respects .gitignore. output_mode: content (path:line:text, default), files_with_matches, count. Supports context lines (-A/-B/-C), case-insensitive (-i) and multiline matching."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string", "description": "Regex pattern to search"},
                "path": {"type": "string", "description": "Directory to search (default: workspace root)"},
                "include": {"type": "string", "description": "File filter like *.rs"},
                "output_mode": {"type": "string", "enum": ["content", "files_with_matches", "count"], "description": "content (default), files_with_matches, or count"},
                "-i": {"type": "boolean", "description": "Case-insensitive search"},
                "-A": {"type": "integer", "description": "Lines of context after each match"},
                "-B": {"type": "integer", "description": "Lines of context before each match"},
                "-C": {"type": "integer", "description": "Lines of context before and after each match"},
                "multiline": {"type": "boolean", "description": "Let patterns span lines (. matches newline)"},
                "head_limit": {"type": "integer", "description": "Max result entries (default 200, 0 = unlimited)"},
                "offset": {"type": "integer", "description": "Skip the first N result entries"}
            },
            "required": ["pattern"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let pattern = args["pattern"].as_str().unwrap_or_default();
        let base = args["path"].as_str().unwrap_or(".").to_string();
        let include = args["include"].as_str().unwrap_or("").to_string();
        let multiline = args["multiline"].as_bool().unwrap_or(false);
        let re = match regex::RegexBuilder::new(pattern)
            .case_insensitive(args["-i"].as_bool().unwrap_or(false))
            .dot_matches_new_line(multiline)
            .build()
        {
            Ok(r) => r,
            Err(e) => return ToolOutput::err(format!("Invalid regex: {}", e)),
        };
        let ctx_lines = args["-C"].as_u64().unwrap_or(0) as usize;
        let (before, after) = if ctx_lines > 0 {
            (ctx_lines, ctx_lines)
        } else {
            (
                args["-B"].as_u64().unwrap_or(0) as usize,
                args["-A"].as_u64().unwrap_or(0) as usize,
            )
        };
        let opts = GrepOptions {
            mode: match args["output_mode"].as_str().unwrap_or("content") {
                "files_with_matches" => GrepMode::Files,
                "count" => GrepMode::Count,
                _ => GrepMode::Content,
            },
            before,
            after,
            head_limit: match args["head_limit"].as_u64() {
                Some(0) => usize::MAX,
                Some(n) => n as usize,
                None => 200,
            },
            offset: args["offset"].as_u64().unwrap_or(0) as usize,
        };
        let base_path = match resolve_safe_with(
            &ctx.workspace,
            &readonly_extra_roots(ctx),
            ctx.space_open(),
            &base,
        ) {
            Some(p) => p,
            None => return ToolOutput::err("Invalid path"),
        };
        let workspace = ctx.workspace.clone();
        // Unbounded synchronous walk + file reads. Inline on a tokio worker this
        // starves every concurrent request; on the blocking pool it is merely
        // slow. See `grep_sync_opts` for the visit cap that keeps it bounded.
        run_blocking(move || {
            grep_sync_opts(
                re,
                &base_path,
                &include,
                &workspace,
                GREP_MAX_VISITED,
                &opts,
                multiline,
            )
        })
        .await
    }
}

/// Output shape for `grep`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum GrepMode {
    Content,
    Files,
    Count,
}

struct GrepOptions {
    mode: GrepMode,
    before: usize,
    after: usize,
    head_limit: usize,
    offset: usize,
}

impl Default for GrepOptions {
    fn default() -> Self {
        Self {
            mode: GrepMode::Content,
            before: 0,
            after: 0,
            head_limit: 200,
            offset: 0,
        }
    }
}

/// Hard cap on directory entries visited by one `grep` call.
///
/// The 200-match cap below only fires **when matches are found**. A pattern that
/// matches nothing — the common case for a typo, or for probing whether a symbol
/// exists — walked the entire tree and read every file under 1 MB before
/// returning "No matches found.". On a large workspace that is minutes of I/O
/// per call, and since the agent may retry, it is effectively unbounded work.
/// Moving to the blocking pool contains the damage but does not bound it: the
/// pool has a finite number of threads and a queue, so enough concurrent greps
/// would still stall every other blocking task (session deletion, usage
/// archiving, settings reads).
const GREP_MAX_VISITED: usize = 20_000;

/// Shared skip list for grep/glob walks. `.gitignore` (via the `ignore` crate)
/// covers most build/dependency dirs in real repos, but not every project
/// ignores these — and scratch/test trees have no `.gitignore` at all.
fn is_build_dir(path: &Path) -> bool {
    path.components().any(|c| {
        let s = c.as_os_str().to_string_lossy();
        s == "node_modules" || s == "target"
    })
}

/// gitignore-aware walk shared by grep and glob. Hidden entries are skipped
/// (matching the historical behaviour); `.gitignore` rules apply inside git
/// repos, so `venv/`, `dist/`, … are excluded without a hardcoded list.
fn search_walker(base_path: &Path) -> ignore::Walk {
    ignore::WalkBuilder::new(base_path)
        .follow_links(false)
        .hidden(true)
        .build()
}

fn grep_sync_opts(
    re: regex::Regex,
    base_path: &std::path::Path,
    include: &str,
    workspace: &std::path::Path,
    max_visited: usize,
    opts: &GrepOptions,
    multiline: bool,
) -> ToolOutput {
    let mut results: Vec<String> = Vec::new();
    let include_glob = if include.is_empty() {
        None
    } else {
        glob::Pattern::new(include).ok()
    };
    let mut visited = 0usize;
    let mut truncated_by_cap = false;
    // Result-entry accounting for offset/head_limit. One entry = one match
    // (content), one file (files) or one count line (count); context lines
    // ride along with their match and are not counted separately.
    let mut entries_seen = 0usize;
    let mut kept = 0usize;
    let mut hit_limit = false;

    for entry in search_walker(base_path).filter_map(|e| e.ok()) {
        visited += 1;
        if visited > max_visited {
            truncated_by_cap = true;
            break;
        }
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        if is_build_dir(path) {
            continue;
        }
        if let Some(ref g) = include_glob {
            let fname = path
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or_default();
            if !g.matches(&fname) {
                continue;
            }
        }
        // Size limit: skip files > 1MB
        if entry
            .metadata()
            .map(|m| m.len() > 1_048_576)
            .unwrap_or(true)
        {
            continue;
        }
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if crate::textcodec::looks_binary(&bytes) {
            continue;
        }
        let content = crate::textcodec::decode_with_bom(&bytes);
        let rel = path
            .strip_prefix(workspace)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| path.to_string_lossy().to_string());

        // Collect this file's matches as (line_number, matched_text) pairs.
        let mut file_matches: Vec<(usize, String)> = Vec::new();
        let lines: Vec<&str> = content.lines().collect();
        if multiline {
            for m in re.find_iter(&content) {
                let line_no = content[..m.start()].matches('\n').count() + 1;
                file_matches.push((line_no, m.as_str().trim().to_string()));
            }
        } else {
            for (i, line) in lines.iter().enumerate() {
                if re.is_match(line) {
                    file_matches.push((i + 1, line.trim().to_string()));
                }
            }
        }
        if file_matches.is_empty() {
            continue;
        }

        match opts.mode {
            GrepMode::Files => {
                entries_seen += 1;
                if entries_seen > opts.offset && results.len() < opts.head_limit {
                    results.push(rel);
                }
            }
            GrepMode::Count => {
                entries_seen += 1;
                if entries_seen > opts.offset && results.len() < opts.head_limit {
                    results.push(format!("{}:{}", rel, file_matches.len()));
                }
            }
            GrepMode::Content => {
                // Decide which matches survive offset/head_limit FIRST, so
                // context attaches only to kept matches. (Testing the offset
                // per emitted line would drop a kept match's before-context,
                // which is printed before the match counter advances.)
                let mut kept_matches: Vec<(usize, String)> = Vec::new();
                for (line_no, text) in &file_matches {
                    entries_seen += 1;
                    if entries_seen <= opts.offset {
                        continue;
                    }
                    if kept >= opts.head_limit {
                        hit_limit = true;
                        break;
                    }
                    kept += 1;
                    kept_matches.push((*line_no, text.clone()));
                }
                if kept_matches.is_empty() {
                    continue;
                }

                // Expand kept matches to line ranges (with context) and merge
                // overlaps. Multiline matches carry their own text, so context
                // is meaningless there and each match stands alone.
                let with_context = (opts.before > 0 || opts.after > 0) && !multiline;
                let mut ranges: Vec<(usize, usize)> = Vec::new();
                for &(line_no, _) in &kept_matches {
                    let (lo, hi) = if with_context {
                        (
                            line_no.saturating_sub(opts.before).max(1),
                            (line_no + opts.after).min(lines.len()),
                        )
                    } else {
                        (line_no, line_no)
                    };
                    if let Some(last) = ranges.last_mut() {
                        if with_context && lo <= last.1 + 1 {
                            last.1 = last.1.max(hi);
                            continue;
                        }
                    }
                    ranges.push((lo, hi));
                }
                let match_text: HashMap<usize, String> = kept_matches.into_iter().collect();
                let mut first_in_group = true;
                for (lo, hi) in ranges {
                    if !first_in_group && with_context {
                        results.push("--".to_string());
                    }
                    first_in_group = false;
                    for n in lo..=hi {
                        let (sep, body) = match match_text.get(&n) {
                            Some(t) => (':', t.clone()),
                            None => ('-', lines[n - 1].trim().to_string()),
                        };
                        results.push(format!("{}{}{}{}{}", rel, sep, n, sep, body));
                    }
                }
            }
        }
        let emitted = if opts.mode == GrepMode::Content {
            kept
        } else {
            results.len()
        };
        if emitted >= opts.head_limit {
            hit_limit = true;
            break;
        }
    }

    if hit_limit {
        results.push(format!("... (truncated at {})", opts.head_limit));
    }
    if truncated_by_cap {
        // Say so explicitly: a silent partial scan reads as "the symbol does not
        // exist", which sends the agent down the wrong path.
        results.push(format!(
            "... (search stopped after visiting {} entries; narrow `path` or add `include` to search deeper)",
            max_visited
        ));
    }
    if results.is_empty() {
        ToolOutput::ok("No matches found.")
    } else {
        ToolOutput::ok(results.join("\n"))
    }
}

// ─── ls ───────────────────────────────────────────────────────────────────────

pub struct LsTool;

#[async_trait]
impl Tool for LsTool {
    fn name(&self) -> &str {
        "ls"
    }
    fn description(&self) -> &str {
        "List directory contents. Supports recursive tree view."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Directory path (default: workspace root)"},
                "recursive": {"type": "boolean", "description": "Show tree structure"},
                "show_hidden": {"type": "boolean", "description": "Include hidden files"}
            },
            "required": []
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let base = args["path"].as_str().unwrap_or(".");
        let recursive = args["recursive"].as_bool().unwrap_or(false);
        let show_hidden = args["show_hidden"].as_bool().unwrap_or(false);
        let base_path = match resolve_safe_with(
            &ctx.workspace,
            &readonly_extra_roots(ctx),
            ctx.space_open(),
            base,
        ) {
            Some(p) => p,
            None => return ToolOutput::err("Invalid path"),
        };
        if !base_path.is_dir() {
            return ToolOutput::err(format!("Not a directory: {}", base));
        }
        let mut output = Vec::new();
        if recursive {
            Self::tree(&base_path, "", &mut output, 0, 5, show_hidden);
        } else {
            let mut entries: Vec<_> = std::fs::read_dir(&base_path)
                .into_iter()
                .flatten()
                .flatten()
                .collect();
            entries.sort_by_key(|e| e.file_name());
            for e in entries {
                let name = e.file_name().to_string_lossy().to_string();
                if !show_hidden && name.starts_with('.') {
                    continue;
                }
                let suffix = if e.path().is_dir() { "/" } else { "" };
                output.push(format!(
                    "[{}] {}{}",
                    if e.path().is_dir() { "DIR" } else { "FILE" },
                    name,
                    suffix
                ));
            }
        }
        if output.is_empty() {
            ToolOutput::ok("(empty directory)")
        } else {
            ToolOutput::ok(output.join("\n"))
        }
    }
}

impl LsTool {
    fn tree(
        dir: &Path,
        prefix: &str,
        out: &mut Vec<String>,
        depth: usize,
        max_depth: usize,
        show_hidden: bool,
    ) {
        if depth >= max_depth {
            return;
        }
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| show_hidden || !e.file_name().to_string_lossy().starts_with('.'))
            .collect();
        entries.sort_by_key(|e| (e.path().is_file(), e.file_name()));
        for (i, e) in entries.iter().enumerate() {
            let is_last = i == entries.len() - 1;
            let connector = if is_last { "└── " } else { "├── " };
            let name = e.file_name().to_string_lossy().to_string();
            let suffix = if e.path().is_dir() { "/" } else { "" };
            out.push(format!("{}{}{}{}", prefix, connector, name, suffix));
            if e.path().is_dir() {
                let new_prefix = format!("{}{}", prefix, if is_last { "    " } else { "│   " });
                Self::tree(
                    &e.path(),
                    &new_prefix,
                    out,
                    depth + 1,
                    max_depth,
                    show_hidden,
                );
            }
        }
    }
}

// ─── todowrite / todoread ─────────────────────────────────────────────────────

pub struct TodoWriteTool;

#[async_trait]
impl Tool for TodoWriteTool {
    fn name(&self) -> &str {
        "todowrite"
    }
    fn description(&self) -> &str {
        "Write/replace the task checklist (Markdown with checkboxes). Use for multi-step complex tasks."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        // `anyOf` rather than a bare `string`: the structured array is the
        // primary contract now. A string-only schema is what taught models to
        // stringify their natural object-array output into envelopes, and the
        // envelope is the defect this whole module exists to repair.
        //
        // The string branch carries its OWN format contract. It used to be a
        // bare `{"type": "string"}` with no description at all: a model that
        // picked this branch was told the parameter is a "Task checklist" and
        // nothing else, so it serialised the objects it had in mind as XML —
        // `<item><content>…</content><status>done</status></item>`. That is the
        // shape sitting in 5 of the 266 real TODO.md files on disk, and the
        // kernel's JSON repair paths cannot see it. Spelling the line syntax
        // out here is what stops the drift at the source; `crate::todo` still
        // salvages whatever gets through.
        json!({
            "type": "object",
            "properties": {
                "todos": {
                    "description": crate::todo::PARAM_TODOS_DESC,
                    "anyOf": [
                        {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "content": {"type": "string", "description": "Task text."},
                                    "status": {"type": "string", "enum": ["pending", "in_progress", "done"]},
                                    "header": {"type": "string", "description": "Optional section heading this task belongs to."},
                                    "group": {"type": "string", "description": "Alias of header."}
                                },
                                "required": ["content"]
                            }
                        },
                        {
                            "type": "string",
                            "description": crate::todo::PARAM_TODOS_STRING_DESC
                        }
                    ]
                }
            },
            "required": ["todos"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        // Resolve through the shared helper so the write lands wherever
        // `/web/chat/todos` will read it back (session dir when available).
        let todo_file = ctx.todo_file();

        // Accept both contract shapes: a JSON array of item objects (primary)
        // and a raw Markdown string (legacy, still produced by older prompts
        // and by models that stringify). Anything else is stringified the way
        // the model wrote it and left to the normaliser below.
        let raw_arg = match args.get("todos") {
            Some(v) if v.is_array() => v.to_string(),
            Some(v) if v.is_string() => v.as_str().unwrap_or_default().to_string(),
            Some(v) => v.to_string(),
            None => String::new(),
        };

        // Normalise before judging emptiness or writing: an argument that is a
        // JSON envelope, or a list whose newlines collapsed to literal `\n`,
        // repairs into a multi-line checklist here. See `crate::todo`.
        let content = crate::todo::sanitize_todo_markdown(&raw_arg);

        // 【空入参不得落盘·勿删】Writing an empty `content` as normal would
        // truncate the existing TODO.md to nothing; and because `content` is
        // empty, both the format warning and the continue/finish push get
        // skipped, so the model receives a cheerful "TODO saved." with total: 0 —
        // list destroyed, progress zeroed, success reported. That is the worst
        // combination available, and it is reachable from one malformed call.
        // An empty argument is therefore an invalid input: leave the disk alone
        // and return the format requirement to the model.
        if content.is_empty() {
            return ToolOutput::err(format!(
                "{}{}",
                crate::todo::NOT_SAVED_EMPTY,
                crate::todo::FORMAT_WARN
            ));
        }
        // A checkbox row with no text (`- [x]`) is counted by the strict rule but
        // invisible to the panel, so it is dropped before anything reaches disk.
        // What is left must still hold a real row: prose, or a list made only of
        // textless rows, would replace a valid file with one nobody can render.
        let (content, dropped) = crate::todo::drop_textless_items(&content);
        if crate::todo::measure(&content).total == 0 {
            let reason = if dropped > 0 {
                crate::todo::NOT_SAVED_TEXTLESS
            } else {
                "TODO not saved: no valid checklist item was found; the existing checklist was left unchanged."
            };
            return ToolOutput::err(format!("{reason}{}", crate::todo::FORMAT_WARN));
        }

        if let Some(parent) = todo_file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // Trailing newline so a single-line checklist still ends its last line;
        // `/web/chat/todos` splits on `\n` and a unterminated tail is dropped.
        let body = if content.ends_with('\n') {
            content.clone()
        } else {
            format!("{}\n", content)
        };
        match std::fs::write(&todo_file, &body) {
            Ok(()) => {
                // Counted with the kernel's single strict rule, so the figure the
                // model reads here and the figure `/web/chat/todos` reports to the
                // panel can no longer disagree about the same file.
                let progress = crate::todo::measure(&body);
                // Never silent about rows that were removed: the model has to be
                // able to tell "saved what I sent" from "saved a cleaned-up list".
                let mut out = if dropped == 0 {
                    String::from("TODO saved.")
                } else {
                    format!("TODO saved ({} textless task row(s) dropped).", dropped)
                };
                out.push_str(&crate::todo::progress_footer(
                    &progress,
                    ctx.resume_calibration,
                ));
                ToolOutput::ok(out)
            }
            Err(e) => ToolOutput::err(format!("Failed to write TODO: {}", e)),
        }
    }
}

pub struct TodoReadTool;

#[async_trait]
impl Tool for TodoReadTool {
    fn name(&self) -> &str {
        "todoread"
    }
    fn description(&self) -> &str {
        "Read the task checklist. Use it to sync execution progress and confirm the next step."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({"type": "object", "properties": {}, "required": []})
    }
    async fn execute(&self, _args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let todo_file = ctx.todo_file();
        match std::fs::read_to_string(&todo_file) {
            // Same footer as `todowrite`: the model decides whether it may stop
            // from that footer alone, so both tools must state it identically.
            Ok(content) => {
                // Read-side self-healing: a checklist stored as a JSON envelope
                // by an older kernel parses to zero tasks, so the model would
                // read "[] empty" and rebuild from scratch, losing the stored
                // state. Heal once, on the spot, and answer with the repaired
                // list — the same bytes the panel will see from now on.
                let content = match crate::todo::heal_content(&content) {
                    Some(healed) => {
                        let body = if healed.ends_with('\n') {
                            healed.clone()
                        } else {
                            format!("{}\n", healed)
                        };
                        if std::fs::write(&todo_file, &body).is_ok() {
                            body
                        } else {
                            healed
                        }
                    }
                    None => content,
                };
                ToolOutput::ok(crate::todo::read_reply(&content, ctx.resume_calibration))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                ToolOutput::ok(crate::todo::EMPTY_LIST)
            }
            Err(e) => ToolOutput::err(format!("Failed to read TODO: {}", e)),
        }
    }
}

/// ask_user 参数是否可渲染（对齐 Java `AskUser.hasRenderableQuestion`，契约 §1.4）。
///
/// 判据：questions 为非空数组，且至少一条的 header 非空白。只有可渲染才发
/// question 帧并挂起；否则不挂起、返回错误 ToolOutput，让模型自行纠正。
///
/// 【超长不拦】header/label 的字数约束全部是提示词里的「建议」，这里不做硬校验：
/// Qwen PR#7063 的教训是 header 超长硬拒会让整个提问弹层不出现，代价远大于收益。
pub(crate) fn has_renderable_question(args: &serde_json::Value) -> bool {
    match args.get("questions").and_then(|q| q.as_array()) {
        Some(arr) if !arr.is_empty() => arr.iter().any(|q| {
            q.get("header")
                .and_then(|h| h.as_str())
                .map(|h| !h.trim().is_empty())
                .unwrap_or(false)
        }),
        _ => false,
    }
}

/// 非法 questions 的错误回执（语义对齐 Java `INVALID_QUESTIONS_RESULT`，契约 §1.4）：
/// 说明未挂起、给正确调用形态、给「无需作答就别调」的退路。
pub(crate) const INVALID_QUESTIONS_RESULT: &str = "ask_user did not suspend the task: the questions argument is invalid (it must be a non-empty array, and at least one question must have a non-blank header).\
Correct shape: {\"questions\":[{\"header\":\"one-sentence question\",\"options\":[{\"label\":\"short title\",\"description\":\"trade-off\"}]}]}.\
If you can proceed without the user's answer, do not call this tool — just keep executing.";

pub struct AskUserTool;

#[async_trait]
impl Tool for AskUserTool {
    fn name(&self) -> &str {
        "ask_user"
    }
    fn description(&self) -> &str {
        // 契约 §1.1 主文案（Java 现有文案去重精简版，Rust 直接采用）。
        "Ask the user a structured question and wait for the answer. The user can click an option, type freely, or skip; the task stays suspended and resumes automatically once they answer.\n\
[Must use] Whenever you are about to list several options in prose for the user to pick from, or end with wording like \"please choose / please confirm / you decide\" and wait, call this tool instead and pass each option as one option entry; the same applies when you need critical information you cannot query or infer yourself (credentials, business rules, goal trade-offs).\n\
Discipline: 1) group several questions into one call (1-4); 2) flag the best practice with recommended=true and never put \"recommended\" into the label; 3) do not ask for anything you can query or infer yourself; 4) keep it concise: header is a one-sentence question (suggested ≤30 chars), label is a short title (suggested ≤12 chars), put the trade-off in description (suggested ≤40 chars), and put long background in your message; 5) options are mutually exclusive single-choice unless they can all hold at once, in which case set multiSelect=true; 6) do not invent an \"other / custom\" option — the UI provides free input; 7) options must not contain time estimates."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        // 各字段 description 为契约口径的引导（字数均为「建议」，不做硬校验）。
        json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "description": "The questions to ask as one group (1-4); one entry per question.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "header": {"type": "string", "description": "A one-sentence question (suggested ≤30 chars)."},
                            "detail": {"type": "string", "description": "Extra background; put long background in your message and keep this brief."},
                            "multiSelect": {"type": "boolean", "description": "Set true to allow multiple selections when the options can all hold at once; otherwise it stays single-choice."},
                            "options": {
                                "type": "array",
                                "description": "One option per alternative; do not invent an \"other / custom\" entry — the UI provides free input.",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "label": {"type": "string", "description": "Short title (suggested ≤12 chars); never put \"recommended\" into the label."},
                                        "description": {"type": "string", "description": "The trade-off this option implies (suggested ≤40 chars)."},
                                        "recommended": {"type": "boolean", "description": "Set true for the best-practice option."}
                                    },
                                    "required": ["label"]
                                }
                            }
                        },
                        "required": ["header"]
                    }
                }
            },
            "required": ["questions"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        // 契约 §1.4：先校验可渲染性，非法则不挂起、返回错误，让模型纠正而非死等。
        if !has_renderable_question(&args) {
            return ToolOutput::err(INVALID_QUESTIONS_RESULT);
        }
        // Emit a question frame; the ReAct loop detects the suspend and halts.
        if let Some(tx) = &ctx.frame_tx {
            // actionId is this tool call's id, same as the Java kernel: the
            // frontend uses it to recognize a re-delivered question frame as the
            // *same* round (keeping any answers already typed) rather than a new
            // one, and `question_answered` is paired against it on resume.
            let frame =
                crate::protocol::Frame::question(&ctx.session_id, ctx.action_id(), args.clone());
            let _ = tx.send(frame);
        }
        ToolOutput::suspend_question()
    }
}

// ─── complete_task（契约 §4，显式收尾工具）─────────────────────────────────────

pub struct CompleteTaskTool;

#[async_trait]
impl Tool for CompleteTaskTool {
    fn name(&self) -> &str {
        "complete_task"
    }
    fn description(&self) -> &str {
        // 契约 §4.1 CN 文案（逐字一致）。
        "Submit the final user-facing summary and end this task. Call it only when all work is finished (or when you hit a blocker you cannot resolve and must report to the user). summary IS the final answer the user sees: write it in full once (conclusion, verification results, outstanding items), and do not output a duplicate summary afterwards. Do not call this tool while work remains unfinished or while a user choice/confirmation is pending — keep executing, or use ask_user instead."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "summary": {"type": "string", "description": "The full final answer (Markdown)"}
            },
            "required": ["summary"]
        })
    }
    async fn execute(&self, args: serde_json::Value, _ctx: &ToolContext) -> ToolOutput {
        // execute 返回 ok(summary)；ReAct 循环检测到成功执行后把 summary 作为
        // final_answer 直通 END（契约 §4.2）。空 summary 视为非法，返回错误不结束。
        let summary = args
            .get("summary")
            .and_then(|s| s.as_str())
            .unwrap_or_default();
        if summary.trim().is_empty() {
            return ToolOutput::err("complete_task did not end the task: summary is empty. Write the full final answer for the user (conclusion, verification results, outstanding items).");
        }
        ToolOutput::ok(summary)
    }
}

// ─── now ──────────────────────────────────────────────────────────────────────

pub struct NowTool;

#[async_trait]
impl Tool for NowTool {
    fn name(&self) -> &str {
        "now"
    }
    fn description(&self) -> &str {
        "Get the current system date, time, weekday and timezone."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({"type": "object", "properties": {}, "required": []})
    }
    async fn execute(&self, _args: serde_json::Value, _ctx: &ToolContext) -> ToolOutput {
        let now = chrono::Local::now();
        ToolOutput::ok(now.format("%Y-%m-%d %H:%M:%S %A").to_string())
    }
}

// ─── memory tools ─────────────────────────────────────────────────────────────

pub struct MemoryExtractTool;

#[async_trait]
impl Tool for MemoryExtractTool {
    fn name(&self) -> &str {
        "memory_extract"
    }
    fn description(&self) -> &str {
        "Store memory as user_preference (365 days, global), project_rule (180 days, project), or experience (default, 90 days, scoped). Isolation off uses global. Same key overwrites."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "key": {"type": "string"},
                "title": {"type": "string", "description": "Natural-language short title (8-30 chars)"},
                "fact": {"type": "string"},
                "importance": {"type": "integer", "minimum": 1, "maximum": 10},
                "kind": {"type": "string", "enum": ["user_preference", "project_rule", "experience"], "description": "Memory lifecycle/scope category. Defaults to experience."}
            },
            "required": ["key", "title", "fact", "importance"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        if !ctx.memory_enabled() {
            return ToolOutput::err("Long-term memory is disabled (memoryEnabled=false).");
        }
        let key = args["key"].as_str().unwrap_or_default();
        let title = args["title"].as_str().unwrap_or_default();
        let fact = args["fact"].as_str().unwrap_or_default();
        if fact.trim().is_empty() {
            return ToolOutput::err("fact must not be empty");
        }
        let importance = args["importance"].as_u64().unwrap_or(5).clamp(1, 10) as i64;
        let kind = crate::memory::MemoryKind::parse(args["kind"].as_str());
        if key.is_empty() {
            return ToolOutput::err("key is required");
        }
        let store = ctx.memory_store_for_kind(kind);
        let ttl = kind.ttl_seconds();
        let entry = crate::memory::MemoryEntry {
            key: key.to_string(),
            title: title.to_string(),
            content: fact.to_string(),
            importance,
            time: crate::memory::now_string(),
            ttl,
            kind,
            ttl_known: true,
            expires_at_epoch_ms: None,
        };
        match store.store(&entry) {
            Ok(()) => ToolOutput::ok(format!("Memory saved: [{}] {}", key, title)),
            Err(e) => ToolOutput::err(format!("Failed to save memory: {}", e)),
        }
    }
}

pub struct MemorySearchTool;

#[async_trait]
impl Tool for MemorySearchTool {
    fn name(&self) -> &str {
        "memory_search"
    }
    fn description(&self) -> &str {
        "Semantic search over long-term memory (workspace plus global user preferences when isolation is enabled; global only when disabled). Entries use their configured TTL. Pass '*' to list all entries."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "topK": {"type": "integer", "default": 5}
            },
            "required": ["query"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        if !ctx.memory_enabled() {
            return ToolOutput::err("Long-term memory is disabled (memoryEnabled=false).");
        }
        let query = args["query"].as_str().unwrap_or_default();
        let top_k = args["topK"].as_u64().unwrap_or(5) as usize;
        let results =
            crate::memory::MemoryStore::search_entries(ctx.memory_entries(), query, top_k);
        if results.is_empty() {
            return ToolOutput::ok("No matching memories found.");
        }
        let mut out: Vec<String> = Vec::new();
        for e in &results {
            let preview: String = e.content.chars().take(200).collect();
            out.push(format!(
                "- [{}] {} (Imp:{})\n  {}",
                e.key, e.title, e.importance, preview
            ));
        }
        ToolOutput::ok(out.join("\n"))
    }
}

pub struct MemoryRecallTool;

#[async_trait]
impl Tool for MemoryRecallTool {
    fn name(&self) -> &str {
        "memory_recall"
    }
    fn description(&self) -> &str {
        "Recall the full content of a memory entry by its exact key, using workspace-first scope with global user-preference fallback when isolation is enabled, or global scope otherwise. Entries obey their configured TTL."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "key": {"type": "string"}
            },
            "required": ["key"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        if !ctx.memory_enabled() {
            return ToolOutput::err("Long-term memory is disabled (memoryEnabled=false).");
        }
        let key = args["key"].as_str().unwrap_or_default();
        // Direct key lookup honors workspace precedence and global preference fallback.
        // The old `search(key, 100).find(e.key == key)`
        // stacked two failure modes into one indistinguishable "not found" — the
        // substring search could omit an existing entry from the candidate list,
        // and the byte-exact compare then rejected keys that were sanitized on the
        // way in (`a:b` → `a_b`, 128-char truncation). `MemoryStore::get` resolves
        // the key to its file, mirroring Java's O(1) map lookup.
        match ctx.memory_get(key) {
            Some(e) => ToolOutput::ok(format!(
                "[{}] {} (Imp:{}, {})\n\n{}",
                e.key, e.title, e.importance, e.time, e.content
            )),
            // A dead end teaches the model nothing; it either retries the same key
            // or concludes the memory was never stored and writes a duplicate.
            // Give it the three things that turn this into a recoverable step:
            // which store was consulted (the workspace/global fallback is a real
            // failure mode — `ToolContext::memory_store` documents it), what the
            // store actually holds, and the keys closest to the request.
            None => {
                let dir = ctx
                    .memory_read_stores()
                    .iter()
                    .map(|(store, _)| store.dir().display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ");
                let all = ctx.memory_entries();
                // Score each candidate once, then rank. `f64` has no `Ord`, so this
                // sorts with `partial_cmp` rather than `sort_by_key`.
                let mut similar: Vec<(f64, &str)> = all
                    .iter()
                    .map(|e| e.key.as_str())
                    .filter(|k| !k.eq_ignore_ascii_case(key))
                    .map(|k| (key_similarity(k, key), k))
                    .filter(|(score, _)| *score > 0.0)
                    .collect();
                similar.sort_by(|a, b| {
                    b.0.partial_cmp(&a.0)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| a.1.cmp(b.1))
                });
                similar.truncate(3);

                let mut msg = format!(
                    "Memory not found: {} (store: {}, {} entries)",
                    key,
                    dir,
                    all.len()
                );
                if !similar.is_empty() {
                    let keys: Vec<&str> = similar.iter().map(|(_, k)| *k).collect();
                    msg.push_str(&format!("\nSimilar keys: {}", keys.join(", ")));
                }
                msg.push_str(
                    "\nHint: use memory_search with keywords, or '*' to list all entries.",
                );
                ToolOutput::err(msg)
            }
        }
    }
}

/// Cheap similarity for the recall "similar keys" hint: the size of the shared
/// character-bigram set (Dice coefficient over bigrams). Zero for unrelated keys,
/// 1.0 for identical ones. No dependency, and precise enough to rank snake_case
/// identifiers that differ by a segment — the shape every stored key has.
fn key_similarity(a: &str, b: &str) -> f64 {
    let bigrams = |s: &str| -> std::collections::HashSet<(char, char)> {
        let mut set = std::collections::HashSet::new();
        let mut it = s.chars();
        if let Some(mut prev) = it.next() {
            for c in it {
                set.insert((prev, c));
                prev = c;
            }
        }
        set
    };
    let (ba, bb) = (bigrams(&a.to_lowercase()), bigrams(&b.to_lowercase()));
    if ba.is_empty() || bb.is_empty() {
        return 0.0;
    }
    let shared = ba.intersection(&bb).count();
    2.0 * shared as f64 / (ba.len() + bb.len()) as f64
}

// ─── recall_history ───────────────────────────────────────────────────────────

pub struct RecallHistoryTool;

#[async_trait]
impl Tool for RecallHistoryTool {
    fn name(&self) -> &str {
        "recall_history"
    }
    fn description(&self) -> &str {
        "Look back at earlier details, facts or long messages from this session. Use it when you need to recover specific information, IDs or data that appeared earlier in the conversation."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search keyword or core phrase"},
                "limit": {"type": "integer", "description": "How many memory fragments to return", "default": 3}
            },
            "required": ["query"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let query = args["query"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_string();
        if query.is_empty() {
            return ToolOutput::ok("Provide a concrete keyword to look back through the history.");
        }
        let limit = args["limit"].as_u64().unwrap_or(3).clamp(1, 50) as usize;

        // The session's persisted ndjson holds its **full** history, including
        // messages that have since scrolled out of the context window — exactly
        // the "earlier details" this tool is for. `session_dir` is the session
        // folder itself; `load_messages_in` wants its parent (the sessions root)
        // plus the id, so passing the dir directly would double the `<id>`
        // segment and silently return nothing.
        let (root, session_id) = match (
            ctx.session_dir.as_ref(),
            ctx.session_dir.as_ref().and_then(|d| d.parent()),
        ) {
            (Some(_), Some(parent)) => (parent.to_path_buf(), ctx.session_id.clone()),
            _ => {
                return ToolOutput::ok(
                    "This session has no persisted history to look back through.",
                );
            }
        };

        // `load_messages_in` offloads internally (block_in_place on the async
        // worker), so this must NOT be wrapped in `run_blocking` — that would
        // call block_in_place on a spawn_blocking thread and panic.
        let store = crate::session::SessionStore::new();
        let messages = store.load_messages_in(&root, &session_id);
        let matches = search_history(&messages, &query, limit);
        if matches.is_empty() {
            return ToolOutput::ok(format!(
                "No related record about '{}' was found in memory. The topic may not have been archived, or the keyword does not match.",
                query
            ));
        }
        ToolOutput::ok(format_history_matches(&matches))
    }
}

/// Keyword search over a session's persisted messages, newest match first.
///
/// Java's `recall_history` searches a vector store populated by its
/// compression-archival strategy. This kernel's compressor is the zero-cost path
/// and archives nothing, so there is no vector store to search; the honest
/// equivalent is a keyword scan of the session's own ndjson history, which holds
/// every earlier message. The mechanism differs from Java's but the user-facing
/// purpose — recovering an earlier fact that left the context window — is the
/// same. Kept as a free function so the matching rule is testable without a
/// session on disk.
fn search_history<'a>(
    messages: &'a [crate::session::StoredMessage],
    query: &str,
    limit: usize,
) -> Vec<&'a crate::session::StoredMessage> {
    let keys: Vec<String> = query
        .to_lowercase()
        .split_whitespace()
        .map(|k| k.to_string())
        .filter(|k| !k.is_empty())
        .collect();
    if keys.is_empty() {
        return Vec::new();
    }
    messages
        .iter()
        .filter(|m| !m.is_pending_notice())
        .filter(|m| {
            let body = m.body().to_lowercase();
            !body.trim().is_empty() && keys.iter().any(|k| body.contains(k))
        })
        // Newest first: the most recent mention of a fact is usually the relevant
        // one, and it bounds the scan to the tail.
        .rev()
        .take(limit)
        .collect()
}

/// Render matched messages the way Java's recall does: `[timestamp] body`,
/// separated by a horizontal rule.
fn format_history_matches(matches: &[&crate::session::StoredMessage]) -> String {
    matches
        .iter()
        .map(|m| {
            let ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(m.created_at)
                .map(|d| d.format("%Y-%m-%d %H:%M:%S").to_string());
            let prefix = ts.map(|t| format!("[{}] ", t)).unwrap_or_default();
            format!("{}{}", prefix, m.body())
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n")
}

// ─── skill tools ──────────────────────────────────────────────────────────────

pub struct SkillReadTool;

#[async_trait]
impl Tool for SkillReadTool {
    fn name(&self) -> &str {
        "skillread"
    }
    fn description(&self) -> &str {
        "Read the full SKILL.md instructions of an installed skill by name. Call before executing a matching task."
    }
    fn readonly(&self) -> bool {
        true
    }
    fn parameters_schema(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "The skill's unique path identifier"}
            },
            "required": ["name"]
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let name = args["name"].as_str().unwrap_or_default().to_string();
        // Project skills included: scanning only the global dir made a skill the
        // settings page lists unresolvable by name here.
        let registry = ctx.skill_registry();
        // The body is read on demand (off the worker) rather than carried in the
        // parsed-skill cache: `Skill` no longer stores `content`, so the ~230 KB of
        // third-party Markdown is not held resident for the life of the process.
        // `load_all` is itself offloaded; the extra `read_skill_content` is one
        // small file read, kept on the blocking pool for the same reason.
        run_blocking(move || {
            // `load_enabled`, not `load_all`: a disabled skill must not reach the
            // model through skillread (Java `RegistrySkillProvider.readSkill`
            // returns null for disabled skills). Reading its SKILL.md body would
            // inject the very instructions the user switched off.
            let skills = registry.load_enabled();
            match skills.iter().find(|s| s.name == name) {
                Some(s) => match crate::skills::read_skill_content(&s.dir) {
                    Some(body) => ToolOutput::ok(format!("# {}\n\n{}", s.title, body)),
                    None => ToolOutput::err(format!("Skill '{}' has no readable SKILL.md", name)),
                },
                None => ToolOutput::err(format!("Skill not found: {}", name)),
            }
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_output_replaces_cumulative_snapshots_without_repeating_old_heads() {
        let mut output = LiveOutputTail::default();
        output.replace_snapshot("A".to_string());
        assert_eq!(output.snapshot(), "A");
        output.replace_snapshot("AB".to_string());
        assert_eq!(output.snapshot(), "AB");
        output.replace_snapshot("ABC".to_string());
        assert_eq!(output.snapshot(), "ABC");
        assert!(!output.truncated);

        // Shrinking or clearing an observation also clears stale data/markers.
        output.replace_snapshot(String::new());
        assert_eq!(output.snapshot(), "");
        assert!(!output.truncated);
    }

    #[test]
    fn live_output_snapshot_cap_is_utf8_bounded_and_marked() {
        let prefix = "p".repeat(BG_LIVE_TAIL_BYTES + 1);
        let source = format!("{}界面🙂tail", prefix);
        let expected = source[source.len() - "界面🙂tail".len()..].to_string();
        let mut output = LiveOutputTail::default();
        output.replace_snapshot(source);
        let snapshot = output.snapshot();
        assert!(output.truncated);
        assert!(snapshot.starts_with(BG_LIVE_TRUNCATED));
        assert_eq!(output.bytes, BG_LIVE_TAIL_BYTES);
        assert!(output.chunks[0].is_char_boundary(0));
        assert!(snapshot.ends_with(&expected));
        let expected_tail = format!(
            "{}界面🙂tail",
            "p".repeat(BG_LIVE_TAIL_BYTES - "界面🙂tail".len())
        );
        assert_eq!(output.chunks[0], expected_tail);
        assert_eq!(output.chunks[0].len(), BG_LIVE_TAIL_BYTES);
        assert!(
            !snapshot.contains(&prefix),
            "only the capped tail is retained"
        );

        output.replace_snapshot("new complete snapshot".to_string());
        assert_eq!(output.snapshot(), "new complete snapshot");
        assert!(
            !output.truncated,
            "marker must not outlive the capped snapshot"
        );

        // Three-byte CJK repetition puts the raw cut on a continuation byte:
        // (len - cap) % 3 == 1. Advancing one byte is necessary and sufficient;
        // the retained tail may be one byte smaller than the nominal budget.
        output.replace_snapshot("界".repeat(BG_LIVE_TAIL_BYTES + 1) + "tail");
        assert!(output.truncated);
        assert_eq!(output.bytes, BG_LIVE_TAIL_BYTES - 1);
        assert!(output.snapshot().is_char_boundary(BG_LIVE_TRUNCATED.len()));
        assert!(output.snapshot().ends_with("tail"));
    }

    /// `grep_sync_opts` with default options and the production visit cap.
    fn grep_sync(
        re: regex::Regex,
        base_path: &std::path::Path,
        include: &str,
        workspace: &std::path::Path,
    ) -> ToolOutput {
        grep_sync_opts(
            re,
            base_path,
            include,
            workspace,
            GREP_MAX_VISITED,
            &GrepOptions::default(),
            false,
        )
    }

    /// `grep_sync_opts` with an explicit visit cap, exercised with a handful of
    /// files instead of twenty thousand.
    fn grep_sync_capped(
        re: regex::Regex,
        base_path: &std::path::Path,
        include: &str,
        workspace: &std::path::Path,
        max_visited: usize,
    ) -> ToolOutput {
        grep_sync_opts(
            re,
            base_path,
            include,
            workspace,
            max_visited,
            &GrepOptions::default(),
            false,
        )
    }

    /// Scratch workspace, unique per test.
    ///
    /// These tests exercise the synchronous bodies (`grep_sync` / `glob_sync`)
    /// directly rather than through `Tool::execute`, so they need no tokio
    /// runtime and no `ToolContext` — only a directory to walk.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "gwork-builtin-{}-{}-{}",
                tag,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.subsec_nanos())
                    .unwrap_or(0)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write(&self, rel: &str, body: &str) {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, body).unwrap();
        }
    }

    // ─── bash: detached-daemon (agent-browser) hang regression ──────────────
    //
    // The failing session (work-mw4iwpms) had one bash call that produced no
    // frames for 40 minutes: `agent-browser` starts a persistent daemon which
    // inherits the root shell's stdout/stderr. The root powershell.exe exits
    // immediately, so `child.wait()` returns and the 120 s timeout never fires,
    // while the OLD `pipes.await` / `read_to_end` waited for an EOF that could
    // never arrive. These tests build exactly that shape in miniature, with a
    // short timeout so a regression fails fast instead of hanging the suite.

    /// Spawn a child that prints PARTIAL output, then exits while a detached
    /// grandchild keeps the inherited stdio handles open and sleeps. Returns
    /// the `Command` (stdio not yet attached) so each test can pick its path.
    fn detached_holder_command(hold_ms: u64) -> Command {
        let mut c = if cfg!(windows) {
            // PowerShell launches the holder through Start-Process and returns
            // at once; the holder inherits the shell's redirected handles.
            let script = format!(
                "Write-Output 'partial-before-detach'; Start-Process powershell -ArgumentList \
                 '-NoProfile','-NonInteractive','-Command','Start-Sleep -Milliseconds {}' -WindowStyle Hidden",
                hold_ms
            );
            let mut p = Command::new("powershell");
            p.args(["-NoProfile", "-NonInteractive", "-Command", script.as_str()]);
            p
        } else {
            let script = format!(
                "echo partial-before-detach; (sleep {}) &",
                (hold_ms + 999) / 1000
            );
            let mut s = Command::new("sh");
            s.args(["-c", script.as_str()]);
            s
        };
        #[cfg(windows)]
        {
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        c
    }

    #[tokio::test]
    async fn bash_returns_when_a_detached_child_holds_stdio_open() {
        let cmd = detached_holder_command(20_000);
        let started = std::time::Instant::now();
        let r = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            run_command(cmd, 15_000, None, "test-agent-browser"),
        )
        .await
        .expect("run_command hung on inherited stdio handles — the agent-browser bug is back");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(10),
            "root shell exited immediately; waiting for the daemon is the bug"
        );
        assert_eq!(r.outcome, CommandOutcome::Exited);
        assert!(r.status.is_some(), "root exit status must be preserved");
        let text = format_command_result(&r).text;
        assert!(
            text.contains("partial-before-detach"),
            "partial output must survive: {}",
            text
        );
    }

    /// 【2026-12-25 契约】**正常结束**的命令不得杀掉它故意留下的后台进程。
    ///
    /// agent-browser 的浏览器守护进程必须活过单次 bash 调用（见 `RedirectFiles`
    /// 的说明）。曾经有一版在每条退出路径上都 `job.terminate()`，于是守护进程在
    /// 根 shell 退出后的同一瞬间被杀，工具却已报告成功。守护进程隔几秒写一个标记
    /// 文件：标记出现 = 它活过了 `run_command` 的返回。
    #[tokio::test]
    async fn a_normally_finishing_command_leaves_its_detached_daemon_alive() {
        // 这条命令正常结束后会把守护进程登记进进程级登记处；并行跑的 procjob 用例
        // 可能 `terminate_all_survivors` 误杀它，所以与它们串行。
        #[cfg(windows)]
        let _registry = crate::mcp::procjob::REGISTRY_TEST_LOCK.lock().await;
        let s = Scratch::new("detached-survives");
        let marker = s.0.join("alive.txt");
        let mut cmd = if cfg!(windows) {
            // 【为什么不用 powershell】全套 2000+ 用例并行跑时，这台机器上每多一次
            // powershell 冷启动，`bash_timeout_kills_tree_and_keeps_partial_output`
            // 那条 5s 预算的断言（它自己的注释就承认会 flake）就被挤过线。cmd 冷启动
            // 只要几十毫秒：根 `cmd /c start /b …` 立刻返回，守护进程 cmd+ping 继续跑，
            // 几秒后写标记文件。
            //
            // 标记文件是相对路径，两个进程继承同一个 cwd。外层 cmd 的引号规则：整条
            // 命令行不以引号开头 → 引号原样传给内层；内层 `cmd /c "…"` 两个引号之间
            // 含 `&`/`>` → 剥掉首尾引号后按普通命令执行。
            let mut c = Command::new("cmd");
            c.args([
                "/c",
                "start",
                "/b",
                "cmd",
                "/c",
                "ping -n 4 127.0.0.1 >nul && echo alive > alive.txt",
            ]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", "(sleep 3; echo alive > alive.txt) &"]);
            c
        };
        cmd.current_dir(&s.0);
        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000);
        }
        let r = run_command(cmd, 15_000, None, "test-daemon").await;
        assert_eq!(r.outcome, CommandOutcome::Exited);
        let mut alive = false;
        for _ in 0..80 {
            if marker.is_file() {
                alive = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        assert!(
            alive,
            "正常结束的命令杀掉了它留下的守护进程 —— agent-browser 会话 / dev server 会丢"
        );
        let _ = std::fs::remove_file(&marker);
    }

    #[tokio::test]
    async fn bash_timeout_kills_tree_and_keeps_partial_output() {
        // A command that never exits on its own. The timeout branch must win
        // (not the wait), the tree must be killed, and the output written so
        // far must still reach the model.
        let mut cmd = if cfg!(windows) {
            let mut p = Command::new("powershell");
            p.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Write-Output 'partial-before-timeout'; Start-Sleep -Seconds 30",
            ]);
            p
        } else {
            let mut s = Command::new("sh");
            s.args(["-c", "echo partial-before-timeout; sleep 30"]);
            s
        };
        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000);
        }
        let started = std::time::Instant::now();
        // 5 s (not 1 s): on slow hosts (WSL/9P, cold AV scan) powershell.exe
        // can take >1 s to start, so a 1 s budget times out *before* the child
        // wrote anything and the partial-output assertion below flakes. 5 s is
        // still far below the child's 30 s sleep, so the timeout branch still
        // wins deterministically.
        let r = run_command(cmd, 5_000, None, "test-timeout").await;
        assert_eq!(r.outcome, CommandOutcome::TimedOut);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(15),
            "timeout must not wait for the 30 s child"
        );
        let text = format_command_result(&r).text;
        assert!(text.contains("timed out"), "{}", text);
        assert!(text.contains("partial-before-timeout"), "{}", text);
    }

    #[tokio::test]
    async fn bash_normal_command_preserves_stdout_and_stderr() {
        // Regression for the file-backed stdio rewrite: the fix must not trade
        // "hangs forever" for "returns empty output". Exercise the real
        // BashTool::execute path (prepare_powershell + HITL skip + run_command).
        let s = Scratch::new("bash-normal-output");
        let ctx = tool_ctx_for(&s.0);
        let out = BashTool.execute(json!({
            "command": match shell_kind() {
                ShellKind::PowerShell => "Write-Output 'HELLO-STDOUT'; Write-Error 'HELLO-STDERR'",
                _ => "echo HELLO-STDOUT; echo HELLO-STDERR >&2",
            }
        }), &ctx).await;
        assert!(
            out.text.contains("HELLO-STDOUT"),
            "stdout lost through file redirect: {}",
            out.text
        );
        assert!(
            out.text.contains("HELLO-STDERR"),
            "stderr lost through file redirect: {}",
            out.text
        );
        // PowerShell's `Write-Error` exits 1; the POSIX branch exits 0. Either
        // way the renderer must surface the field, so assert its presence.
        assert!(
            out.text.contains("[exit code:"),
            "exit code missing: {}",
            out.text
        );
    }

    #[tokio::test]
    async fn bash_background_releases_gate_on_detached_holder() {
        let s = Scratch::new("bg-detached");
        let ctx = tool_ctx_for(&s.0);
        let out = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            BashTool.execute(json!({
                "command": match shell_kind() {
                    ShellKind::PowerShell =>
                        "Write-Output 'bg-partial'; Start-Process powershell -ArgumentList \
                         '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 20' -WindowStyle Hidden",
                    _ => "echo bg-partial; (sleep 20) &",
                },
                "run_in_background": true
            }), &ctx),
        )
        .await
        .expect("run_background must return the session id immediately");
        let text = match out {
            ToolOutput { text, .. } => text,
        };
        let sid = text
            .split("session_id=")
            .nth(1)
            .and_then(|v| v.split_whitespace().next())
            .expect("session id in background response")
            .to_string();
        // The reader task must finish (and unregister the gate) even though a
        // grandchild still holds the old pipe handles. Poll bash_output rather
        // than asserting on internal globals that other tests may also touch.
        let mut finished = false;
        for _ in 0..40 {
            let r = BashOutputTool
                .execute(json!({ "session_id": sid }), &ctx)
                .await;
            if r.text.starts_with("[finished]") {
                assert!(r.text.contains("bg-partial"), "{}", r.text);
                finished = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        assert!(
            finished,
            "background session never finished — gate stays armed forever"
        );
    }

    /// 流式回归锚：后台任务运行中 bash_output 必须能看到已产生的输出。
    /// 旧实现只在进程结束后写缓冲，整个运行期都是 "no output yet"。
    #[tokio::test]
    async fn bash_output_streams_while_running() {
        let s = Scratch::new("bg-stream");
        let ctx = tool_ctx_for(&s.0);
        let out = BashTool
            .execute(
                json!({
                    // PowerShell may buffer redirected output until exit, so flush
                    // explicitly: this tests the kernel's streaming snapshot, not the
                    // shell's buffering policy. The POSIX branch streams naturally.
                    "command": match shell_kind() {
                        ShellKind::PowerShell =>
                            "[Console]::Out.WriteLine('EARLY-LINE'); [Console]::Out.Flush(); \
                             Start-Sleep -Seconds 3; Write-Output 'LATE-LINE'",
                        _ => "echo EARLY-LINE; sleep 3; echo LATE-LINE",
                    },
                    "run_in_background": true
                }),
                &ctx,
            )
            .await;
        let sid = out
            .text
            .split("session_id=")
            .nth(1)
            .and_then(|v| v.split_whitespace().next())
            .expect("session id in background response")
            .to_string();

        let mut saw_early_running = false;
        for _ in 0..20 {
            let r = BashOutputTool
                .execute(json!({ "session_id": sid }), &ctx)
                .await;
            if r.text.starts_with("[running]") && r.text.contains("EARLY-LINE") {
                assert!(
                    !r.text.contains("LATE-LINE"),
                    "late line must not exist yet: {}",
                    r.text
                );
                saw_early_running = true;
                break;
            }
            if r.text.starts_with("[finished]") {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
        assert!(saw_early_running, "output must stream while the task runs");

        let mut finished = false;
        for _ in 0..40 {
            let r = BashOutputTool
                .execute(json!({ "session_id": sid }), &ctx)
                .await;
            if r.text.starts_with("[finished]") {
                assert!(r.text.contains("LATE-LINE"), "{}", r.text);
                finished = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        assert!(finished, "streaming task never finished");
    }

    /// HITL suspension must carry the model's timeout and background intent so
    /// the approved command runs with the same parameters. Regression: approval
    /// used to hardcode a 300 s foreground run, discarding both. The shape gate
    /// fires before shell selection, so this is platform-independent.
    #[tokio::test]
    async fn hitl_suspend_preserves_timeout_and_background() {
        let s = Scratch::new("hitl-params");
        let mut ctx = tool_ctx_for(&s.0);
        ctx.access_mode = "default".into();
        ctx.hitl_approved = false;
        let out = BashTool
            .execute(
                json!({
                    "command": "rm -rf build",
                    "timeout": 600000,
                    "run_in_background": true
                }),
                &ctx,
            )
            .await;
        let susp = out
            .suspend
            .expect("dangerous command must suspend for approval");
        assert_eq!(susp.kind, crate::tools::SuspendKind::Hitl);
        assert_eq!(susp.command.as_deref(), Some("rm -rf build"));
        assert_eq!(susp.timeout_ms, Some(600000));
        assert!(susp.background);
    }

    /// 【2026-11 用户报障「切了完全访问还弹授权框」】run 以 default 快照启动后，
    /// 用户运行中把档位切到 full：下一次 bash 调用必须直接放行，不得再挂起。
    /// 反向（full → default）同样成立：档位收回后危险命令重新挂起。
    /// 用真实的 BashTool.execute 走完整门控路径，钉的是行为不是字符串。
    #[tokio::test]
    async fn mid_run_switch_to_full_disarms_the_bash_gate() {
        let s = Scratch::new("hitl-live-tier");
        let mut ctx = tool_ctx_for(&s.0);
        ctx.access_mode = "default".into();
        ctx.hitl_approved = false;
        let map = std::sync::Arc::new(tokio::sync::Mutex::new(std::collections::HashMap::new()));
        ctx.access_override = Some(map.clone());

        // ① 无覆盖：default 快照下危险命令挂起（基线，证明门真的开着）
        let out = BashTool
            .execute(json!({"command": "rm -rf build"}), &ctx)
            .await;
        assert!(out.suspend.is_some(), "baseline: default tier must suspend");

        // ② 模拟运行中切档（picker 写共享 map）→ 同一 ctx 的下一次调用直接执行
        map.lock()
            .await
            .insert(ctx.session_id.clone(), "full".to_string());
        let out = BashTool
            .execute(json!({"command": "rm -rf build"}), &ctx)
            .await;
        assert!(
            out.suspend.is_none(),
            "mid-run switch to full must disarm the gate; got suspend: {:?}",
            out.suspend
        );

        // ③ 切回 default → 门重新生效（无 run 级免疫残留）
        map.lock()
            .await
            .insert(ctx.session_id.clone(), "default".to_string());
        let out = BashTool
            .execute(json!({"command": "rm -rf build"}), &ctx)
            .await;
        assert!(
            out.suspend.is_some(),
            "switching back to default must re-arm the gate"
        );
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn re(p: &str) -> regex::Regex {
        regex::Regex::new(p).unwrap()
    }

    // ─── grep ────────────────────────────────────────────────────────────────

    #[test]
    fn grep_finds_matches_with_path_line_content() {
        let s = Scratch::new("grep-basic");
        s.write("src/a.rs", "fn alpha() {}\nfn beta() {}\n");
        s.write("src/b.rs", "nothing here\n");

        let out = grep_sync(re("beta"), &s.0, "", &s.0);
        assert!(!out.is_error);
        assert!(out.text.contains("src/a.rs:2:"), "got: {}", out.text);
        assert!(out.text.contains("fn beta()"), "got: {}", out.text);
        assert!(!out.text.contains("alpha"), "must not match other lines");
    }

    #[test]
    fn grep_honours_include_filter() {
        let s = Scratch::new("grep-include");
        s.write("a.rs", "needle\n");
        s.write("a.txt", "needle\n");

        let out = grep_sync(re("needle"), &s.0, "*.rs", &s.0);
        assert!(out.text.contains("a.rs"), "got: {}", out.text);
        assert!(
            !out.text.contains("a.txt"),
            "include filter must exclude .txt: {}",
            out.text
        );
    }

    /// Hidden and build directories are skipped: searching them is both slow and
    /// almost never what the caller wants.
    #[test]
    fn grep_skips_hidden_node_modules_and_target() {
        let s = Scratch::new("grep-skip");
        s.write(".git/config", "needle\n");
        s.write("node_modules/pkg/index.js", "needle\n");
        s.write("target/debug/out.txt", "needle\n");
        s.write("src/real.rs", "needle\n");

        let out = grep_sync(re("needle"), &s.0, "", &s.0);
        assert!(out.text.contains("src/real.rs"), "got: {}", out.text);
        for skipped in [".git", "node_modules", "target"] {
            assert!(
                !out.text.contains(skipped),
                "{} must be skipped: {}",
                skipped,
                out.text
            );
        }
    }

    #[test]
    fn grep_reports_no_matches_rather_than_empty() {
        let s = Scratch::new("grep-none");
        s.write("a.rs", "alpha\n");
        let out = grep_sync(re("zzz-not-present"), &s.0, "", &s.0);
        assert!(!out.is_error);
        assert_eq!(out.text, "No matches found.");
    }

    /// **The defect the visit cap fixes.** A pattern that matches nothing used to
    /// walk the whole tree; the 200-match cap never fired because there were no
    /// matches. The cap must stop the walk and *say so* — a silent partial scan
    /// reads as "the symbol does not exist" and sends the agent down the wrong
    /// path.
    #[test]
    fn grep_visit_cap_stops_the_walk_and_says_so() {
        let s = Scratch::new("grep-cap");
        // 6 files, none matching. Cap of 3 entries must trip.
        for i in 0..6 {
            s.write(&format!("f{}.txt", i), "alpha\n");
        }

        let out = grep_sync_capped(re("zzz-not-present"), &s.0, "", &s.0, 3);
        assert!(!out.is_error);
        assert!(
            out.text.contains("search stopped after visiting 3 entries"),
            "cap must be reported explicitly, got: {}",
            out.text
        );
        assert!(
            out.text.contains("narrow `path`"),
            "must tell the caller how to search deeper, got: {}",
            out.text
        );
    }

    /// The complementary direction: a cap that is not reached must not warn.
    #[test]
    fn grep_below_cap_does_not_warn() {
        let s = Scratch::new("grep-nocap");
        s.write("a.txt", "alpha\n");
        let out = grep_sync_capped(re("alpha"), &s.0, "", &s.0, 1000);
        assert!(out.text.contains("a.txt:1:alpha"));
        assert!(
            !out.text.contains("search stopped"),
            "no cap warning expected: {}",
            out.text
        );
    }

    /// Matches still truncate at 200, and that path returns early (before the
    /// visit cap message could be appended).
    #[test]
    fn grep_truncates_at_200_matches() {
        let s = Scratch::new("grep-200");
        let body = (0..250)
            .map(|i| format!("hit-{}", i))
            .collect::<Vec<_>>()
            .join("\n");
        s.write("big.txt", &body);

        let out = grep_sync(re("hit-"), &s.0, "", &s.0);
        let lines: Vec<&str> = out.text.lines().collect();
        assert_eq!(lines.len(), 201, "200 matches + truncation notice");
        assert!(lines.last().unwrap().contains("truncated at 200"));
    }

    #[test]
    fn grep_skips_files_over_1mb() {
        let s = Scratch::new("grep-big");
        let huge = "x".repeat(1_100_000) + "\nneedle\n";
        s.write("huge.txt", &huge);
        s.write("small.txt", "needle\n");

        let out = grep_sync(re("needle"), &s.0, "", &s.0);
        assert!(out.text.contains("small.txt"), "got: {}", out.text);
        assert!(
            !out.text.contains("huge.txt"),
            ">1MB file must be skipped: {}",
            out.text
        );
    }

    // ─── grep 新模式（output_mode / 上下文 / -i / multiline / 分页）─────────

    #[test]
    fn grep_files_with_matches_mode() {
        let s = Scratch::new("grep-files");
        s.write("a.rs", "needle\n");
        s.write("b.rs", "needle\nneedle\n");
        s.write("c.rs", "nothing\n");
        let out = grep_sync_opts(
            re("needle"),
            &s.0,
            "",
            &s.0,
            GREP_MAX_VISITED,
            &GrepOptions {
                mode: GrepMode::Files,
                ..Default::default()
            },
            false,
        );
        assert_eq!(
            out.text.lines().count(),
            2,
            "one line per file: {}",
            out.text
        );
        assert!(out.text.contains("a.rs") && out.text.contains("b.rs"));
        assert!(!out.text.contains("c.rs"));
        assert!(
            !out.text.contains("needle"),
            "files mode must not print content"
        );
    }

    #[test]
    fn grep_count_mode() {
        let s = Scratch::new("grep-count");
        s.write("a.rs", "needle\nneedle\n");
        s.write("b.rs", "nothing\n");
        let out = grep_sync_opts(
            re("needle"),
            &s.0,
            "",
            &s.0,
            GREP_MAX_VISITED,
            &GrepOptions {
                mode: GrepMode::Count,
                ..Default::default()
            },
            false,
        );
        assert_eq!(out.text, "a.rs:2");
    }

    #[test]
    fn grep_case_insensitive() {
        let s = Scratch::new("grep-ci");
        s.write("a.rs", "Needle\n");
        let ci = regex::RegexBuilder::new("needle")
            .case_insensitive(true)
            .build()
            .unwrap();
        let out = grep_sync(ci, &s.0, "", &s.0);
        assert!(out.text.contains("a.rs:1:Needle"), "got: {}", out.text);
    }

    #[test]
    fn grep_context_lines_use_dash_separator() {
        let s = Scratch::new("grep-ctx");
        s.write("a.rs", "l1\nl2\nMATCH\nl4\nl5\n");
        let out = grep_sync_opts(
            re("MATCH"),
            &s.0,
            "",
            &s.0,
            GREP_MAX_VISITED,
            &GrepOptions {
                before: 1,
                after: 1,
                ..Default::default()
            },
            false,
        );
        assert!(
            out.text.contains("a.rs-2-l2"),
            "before context: {}",
            out.text
        );
        assert!(
            out.text.contains("a.rs:3:MATCH"),
            "match line: {}",
            out.text
        );
        assert!(
            out.text.contains("a.rs-4-l4"),
            "after context: {}",
            out.text
        );
        assert!(
            !out.text.contains("l1") && !out.text.contains("l5"),
            "context must be bounded: {}",
            out.text
        );
    }

    #[test]
    fn grep_multiline_spans_lines() {
        let s = Scratch::new("grep-multiline");
        s.write("a.rs", "struct S {\n    field: u32,\n}\n");
        let ml = regex::RegexBuilder::new(r"struct S \{.*?field")
            .dot_matches_new_line(true)
            .build()
            .unwrap();
        let out = grep_sync_opts(
            ml,
            &s.0,
            "",
            &s.0,
            GREP_MAX_VISITED,
            &GrepOptions::default(),
            true,
        );
        assert!(out.text.contains("a.rs:1:struct S {"), "got: {}", out.text);
        assert!(
            out.text.contains("field"),
            "matched region must include the tail: {}",
            out.text
        );
    }

    #[test]
    fn grep_head_limit_and_offset() {
        let s = Scratch::new("grep-page");
        let body = (0..10)
            .map(|i| format!("m{}", i))
            .collect::<Vec<_>>()
            .join("\n");
        s.write("a.txt", &body);

        let limited = grep_sync_opts(
            re("m\\d"),
            &s.0,
            "",
            &s.0,
            GREP_MAX_VISITED,
            &GrepOptions {
                head_limit: 3,
                ..Default::default()
            },
            false,
        );
        assert_eq!(
            limited.text.lines().count(),
            4,
            "3 matches + notice: {}",
            limited.text
        );
        assert!(limited.text.contains("truncated at 3"));

        let page = grep_sync_opts(
            re("m\\d"),
            &s.0,
            "",
            &s.0,
            GREP_MAX_VISITED,
            &GrepOptions {
                head_limit: 3,
                offset: 2,
                ..Default::default()
            },
            false,
        );
        assert!(
            page.text.contains("a.txt:3:m2"),
            "offset must skip 2: {}",
            page.text
        );
        assert!(page.text.contains("a.txt:5:m4"));
        assert!(!page.text.contains(":1:m0"));
    }

    #[test]
    fn grep_respects_gitignore() {
        let s = Scratch::new("grep-gitignore");
        // The ignore crate applies .gitignore inside git repos; a bare .git
        // dir is enough to mark one.
        std::fs::create_dir_all(s.0.join(".git")).unwrap();
        s.write(".gitignore", "ignored/\n");
        s.write("ignored/a.rs", "needle\n");
        s.write("kept.rs", "needle\n");
        let out = grep_sync(re("needle"), &s.0, "", &s.0);
        assert!(out.text.contains("kept.rs"), "got: {}", out.text);
        assert!(
            !out.text.contains("ignored"),
            "gitignored dir must be skipped: {}",
            out.text
        );
    }

    // ─── glob ────────────────────────────────────────────────────────────────

    #[test]
    fn glob_returns_relative_forward_slash_paths() {
        let s = Scratch::new("glob-basic");
        s.write("src/a.rs", "");
        s.write("src/deep/b.rs", "");
        s.write("readme.md", "");

        let out = glob_sync("**/*.rs", &s.0, &s.0);
        assert!(!out.is_error);
        assert!(out.text.contains("src/a.rs"), "got: {}", out.text);
        assert!(out.text.contains("src/deep/b.rs"), "got: {}", out.text);
        assert!(!out.text.contains("readme.md"), "got: {}", out.text);
        assert!(
            !out.text.contains('\\'),
            "paths must use forward slashes: {}",
            out.text
        );
    }

    #[test]
    fn glob_reports_no_match_rather_than_empty() {
        let s = Scratch::new("glob-none");
        s.write("a.rs", "");
        let out = glob_sync("**/*.zzz", &s.0, &s.0);
        assert_eq!(out.text, "No files matched the pattern.");
    }

    #[test]
    fn glob_truncates_at_500() {
        let s = Scratch::new("glob-500");
        for i in 0..520 {
            s.write(&format!("f{:04}.txt", i), "");
        }
        let out = glob_sync("*.txt", &s.0, &s.0);
        let lines: Vec<&str> = out.text.lines().collect();
        assert_eq!(lines.len(), 501, "500 matches + truncation notice");
        assert!(lines.last().unwrap().contains("truncated at 500"));
    }

    #[test]
    fn glob_sorts_by_mtime_newest_first() {
        let s = Scratch::new("glob-mtime");
        s.write("old.txt", "");
        std::thread::sleep(std::time::Duration::from_millis(50));
        s.write("new.txt", "");
        let out = glob_sync("*.txt", &s.0, &s.0);
        assert_eq!(
            out.text.lines().next().unwrap(),
            "new.txt",
            "got: {}",
            out.text
        );
    }

    // ─── run_blocking ────────────────────────────────────────────────────────

    /// The whole point of the helper: the closure must run and its result come
    /// back, so tools keep working after the move off the async worker.
    #[tokio::test]
    async fn run_blocking_returns_the_closure_result() {
        let out = run_blocking(|| ToolOutput::ok("from blocking pool")).await;
        assert!(!out.is_error);
        assert_eq!(out.text, "from blocking pool");
    }

    /// A panic inside the closure must degrade to a tool error, not take down
    /// the request or surface as an opaque JoinError.
    #[tokio::test]
    async fn run_blocking_converts_panic_into_tool_error() {
        let out = run_blocking(|| -> ToolOutput { panic!("boom") }).await;
        assert!(out.is_error, "panic must become an error result");
        assert!(out.text.contains("operation failed"), "got: {}", out.text);
    }

    /// End-to-end through the real tool entry point, proving the refactor did not
    /// change observable behaviour for a normal call.
    #[tokio::test]
    async fn grep_tool_execute_still_works_after_refactor() {
        let s = Scratch::new("grep-e2e");
        s.write("src/x.rs", "fn target_fn() {}\n");

        let ctx = ToolContext {
            access_override: None,
            workspace: s.0.clone(),
            session_dir: None,
            root_session_dir: None,
            session_id: "work-test".into(),
            tool_call_id: "call-1".into(),
            run_id: "run-1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-test".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        };

        let out = GrepTool
            .execute(
                serde_json::json!({ "pattern": "target_fn", "path": "." }),
                &ctx,
            )
            .await;
        assert!(!out.is_error);
        assert!(out.text.contains("src/x.rs:1:"), "got: {}", out.text);
    }

    /// Path escape must still be rejected after the refactor (the `resolve_safe`
    /// call moved relative to the blocking hand-off).
    ///
    /// The context is the **default** tier: containment is the whole point of
    /// this test, and the default tier is where it must hold. (A full-access
    /// main run deliberately lifts the boundary — see
    /// `grep_tool_follows_the_access_mode_tier` below.)
    #[tokio::test]
    async fn grep_tool_rejects_path_escaping_workspace() {
        let s = Scratch::new("grep-escape");
        let ctx = ToolContext {
            access_override: None,
            workspace: s.0.clone(),
            session_dir: None,
            root_session_dir: None,
            session_id: "work-test".into(),
            tool_call_id: "call-1".into(),
            run_id: "run-1".into(),
            frame_tx: None,
            access_mode: "default".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: false,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-test".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        };

        let out = GrepTool
            .execute(
                serde_json::json!({ "pattern": "x", "path": "../../etc" }),
                &ctx,
            )
            .await;
        assert!(out.is_error, "escaping path must be rejected");
        assert_eq!(out.text, "Invalid path");
    }

    /// The workspace boundary follows the access-mode tier, as in the Java
    /// kernel (`AccessPolicy.isSpaceIsolated` ⇒ `resolveSafePath` skips its
    /// containment check in the full tier — Java additionally folds an embedder
    /// `sandboxEnabled` switch, which this kernel has no equivalent of).
    /// Reported defect: on the desktop (Rust kernel) a user in full access got
    /// `Invalid path` from `grep` for a sibling-project directory while `bash`
    /// reached the very same tree — the file tools never consulted
    /// `access_mode` at all.
    #[tokio::test]
    async fn grep_tool_follows_the_access_mode_tier() {
        let s = Scratch::new("grep-tier");
        s.write("src/x.rs", "fn target_fn() {}\n");
        // A sibling directory OUTSIDE the workspace, with content to find.
        let sibling = s.0.parent().unwrap().join(format!(
            "{}-sibling",
            s.0.file_name().unwrap().to_string_lossy()
        ));
        std::fs::create_dir_all(sibling.join("src")).unwrap();
        std::fs::write(sibling.join("src").join("y.rs"), "fn target_fn() {}\n").unwrap();

        let mut ctx = ToolContext {
            access_override: None,
            workspace: s.0.clone(),
            session_dir: None,
            root_session_dir: None,
            session_id: "work-test".into(),
            tool_call_id: "call-1".into(),
            run_id: "run-1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-test".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        };

        // Full tier, main run: the sibling project is reachable.
        let out = GrepTool
            .execute(
                serde_json::json!({ "pattern": "target_fn", "path": sibling.to_string_lossy() }),
                &ctx,
            )
            .await;
        assert!(
            !out.is_error,
            "full tier must reach outside the workspace, got: {}",
            out.text
        );
        // Files outside the workspace display with their absolute path in
        // native separators (grep only slash-normalizes workspace-relative
        // displays), so assert on the absolute match line.
        let expect = format!("{}:1:", sibling.join("src").join("y.rs").display());
        assert!(out.text.contains(&expect), "got: {}", out.text);

        // Default tier: the same path is refused.
        ctx.access_mode = "default".into();
        let out = GrepTool
            .execute(
                serde_json::json!({ "pattern": "target_fn", "path": sibling.to_string_lossy() }),
                &ctx,
            )
            .await;
        assert!(out.is_error, "default tier must stay contained");
        assert_eq!(out.text, "Invalid path");

        // Sub-agents carry `access_mode: "full"` only to skip their approval
        // gate; their `subagent_depth >= 1` keeps the workspace boundary as
        // their sole path containment. This is stricter than Java (whose
        // sub-agents inherit the parent tier), and is a deliberate Rust-only
        // choice until tier inheritance exists — see `ToolContext::space_open`.
        ctx.access_mode = "full".into();
        ctx.subagent_depth = 1;
        let out = GrepTool
            .execute(
                serde_json::json!({ "pattern": "target_fn", "path": sibling.to_string_lossy() }),
                &ctx,
            )
            .await;
        assert!(out.is_error, "sub-agents must stay contained even at full");
        assert_eq!(out.text, "Invalid path");

        std::fs::remove_dir_all(&sibling).ok();
    }

    /// The tier is wired into **all six** file tools, not just `grep`.
    ///
    /// Regression guard for a measured hole: with `ReadTool` alone changed from
    /// `ctx.space_open()` to `false`, the entire 107-test builtin suite stayed
    /// green — the only behavioural tier test covered `grep`, and the source
    /// guard checked the resolver's *shape* but not the tier argument. Each
    /// tool is exercised twice so a hard-coded `true`/`false` cannot pass.
    #[tokio::test]
    async fn every_file_tool_follows_the_access_mode_tier() {
        use std::path::Path;

        let s = Scratch::new("tier-all-tools");
        let sibling = s.0.parent().unwrap().join(format!(
            "{}-outside",
            s.0.file_name().unwrap().to_string_lossy()
        ));
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::write(sibling.join("probe.txt"), "TARGET_MARK\n").unwrap();
        let target = sibling.join("probe.txt");
        let target_s = target.to_string_lossy().to_string();
        let dir_s = sibling.to_string_lossy().to_string();

        let mut ctx = ToolContext {
            access_override: None,
            workspace: s.0.clone(),
            session_dir: None,
            root_session_dir: None,
            session_id: "work-tier-all".into(),
            tool_call_id: "call-1".into(),
            run_id: "run-1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-tier-all".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        };

        // Both tiers run for every tool so a resolver that ignores `open`
        // entirely (or a call site hardcoded to either value) fails one half.
        let out = ReadTool
            .execute(serde_json::json!({ "file_path": target_s }), &ctx)
            .await;
        assert!(
            !out.is_error,
            "read full tier must reach outside, got: {}",
            out.text
        );
        assert!(
            out.text.contains("TARGET_MARK"),
            "read did not return the outside file: {}",
            out.text
        );
        ctx.access_mode = "default".into();
        let out = ReadTool
            .execute(serde_json::json!({ "file_path": target_s }), &ctx)
            .await;
        assert!(out.is_error, "read default tier must stay contained");

        ctx.access_mode = "full".into();
        let out = GlobTool
            .execute(
                serde_json::json!({ "pattern": "*.txt", "path": dir_s }),
                &ctx,
            )
            .await;
        assert!(
            !out.is_error && out.text.contains("probe.txt"),
            "glob full tier: {}",
            out.text
        );
        ctx.access_mode = "default".into();
        let out = GlobTool
            .execute(
                serde_json::json!({ "pattern": "*.txt", "path": dir_s }),
                &ctx,
            )
            .await;
        assert!(out.is_error, "glob default tier must stay contained");

        ctx.access_mode = "full".into();
        let out = LsTool
            .execute(serde_json::json!({ "path": dir_s }), &ctx)
            .await;
        assert!(
            !out.is_error && out.text.contains("probe.txt"),
            "ls full tier: {}",
            out.text
        );
        ctx.access_mode = "default".into();
        let out = LsTool
            .execute(serde_json::json!({ "path": dir_s }), &ctx)
            .await;
        assert!(out.is_error, "ls default tier must stay contained");

        let written = sibling.join("written.txt");
        let written_s = written.to_string_lossy().to_string();
        ctx.access_mode = "full".into();
        let out = WriteTool
            .execute(
                serde_json::json!({ "file_path": written_s, "content": "WROTE\n" }),
                &ctx,
            )
            .await;
        assert!(
            !out.is_error,
            "write full tier must reach outside, got: {}",
            out.text
        );
        assert!(
            Path::new(&written).exists(),
            "write did not create the outside file"
        );
        let written_default = sibling.join("written_default.txt");
        ctx.access_mode = "default".into();
        let out = WriteTool
            .execute(
                serde_json::json!({ "file_path": written_default.to_string_lossy(), "content": "x" }),
                &ctx,
            )
            .await;
        assert!(out.is_error, "write default tier must stay contained");
        assert!(
            !written_default.exists(),
            "default tier must not write outside"
        );

        // `edit` requires a prior `read` of the exact path (filestate guard).
        let edited = sibling.join("edited.txt");
        let edited_s = edited.to_string_lossy().to_string();
        std::fs::write(&edited, "BEFORE\n").unwrap();
        ctx.access_mode = "full".into();
        let _ = ReadTool
            .execute(serde_json::json!({ "file_path": edited_s }), &ctx)
            .await;
        let out = EditTool
            .execute(
                serde_json::json!({ "file_path": edited_s, "old_str": "BEFORE", "new_str": "AFTER" }),
                &ctx,
            )
            .await;
        assert!(
            !out.is_error,
            "edit full tier must reach outside, got: {}",
            out.text
        );
        assert!(
            std::fs::read_to_string(&edited).unwrap().contains("AFTER"),
            "edit did not apply"
        );
        std::fs::write(&edited, "BEFORE\n").unwrap();
        ctx.access_mode = "default".into();
        let _ = ReadTool
            .execute(serde_json::json!({ "file_path": edited_s }), &ctx)
            .await;
        let out = EditTool
            .execute(
                serde_json::json!({ "file_path": edited_s, "old_str": "BEFORE", "new_str": "AFTER" }),
                &ctx,
            )
            .await;
        assert!(out.is_error, "edit default tier must stay contained");
        assert!(
            !std::fs::read_to_string(&edited).unwrap().contains("AFTER"),
            "default tier must not edit outside"
        );

        std::fs::remove_dir_all(&sibling).ok();
    }

    // ─── P0 regression: blocking tools must not starve the async worker ──────
    //
    // The defect: `grep` / `glob` walked the filesystem **inline** inside an
    // `async fn`. Tools are awaited from the ReAct loop on a tokio worker, and
    // that same worker serves HTTP requests — so one grep with no matches (which
    // walks the entire tree, because the 200-match cap only fires on hits) froze
    // every unrelated endpoint for its whole duration. The fix hands the walk to
    // `run_blocking`.
    //
    // These tests prove the fix **deterministically**, not by timing. Timing was
    // tried first and is unusable here: on Windows a tokio `sleep` has ~15 ms
    // granularity (system clock resolution), so a ticker cannot sample anything
    // shorter. Measured: a 120 ms blocking op produced only 8 ticks at a 1 ms
    // interval, and `glob`'s walk (~6 ms warm over 16000 files — it only lists
    // directories, never reads them) is shorter than a single tick, so inline and
    // offloaded are literally indistinguishable by timing. Worse, the inline
    // "control" passed *because glob was fast*, not because it starved — a green
    // light that proved nothing. Thread identity and call shape have no such floor.

    /// `run_blocking` executes its closure on the blocking pool, not on the
    /// async worker. Thread identity is deterministic: there is no duration floor
    /// below which the check stops working.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn run_blocking_executes_off_the_async_worker() {
        let worker_id = format!("{:?}", std::thread::current().id());
        let seen = Arc::new(std::sync::Mutex::new(String::new()));
        let s2 = seen.clone();

        let out = run_blocking(move || {
            *s2.lock().unwrap() = format!("{:?}", std::thread::current().id());
            ToolOutput::ok("done")
        })
        .await;
        assert!(!out.is_error);

        let blocking_id = seen.lock().unwrap().clone();
        assert!(!blocking_id.is_empty(), "closure never ran");
        assert_ne!(
            worker_id, blocking_id,
            "run_blocking must execute on the blocking pool, not on the async worker"
        );
    }

    /// Structural guard for the two walk-heavy tools.
    ///
    /// `glob` cannot be covered by a behavioural timing test (see above), so its
    /// offload is pinned by call shape instead. This is the assertion that fails
    /// if someone reverts `GlobTool::execute` / `GrepTool::execute` to call the
    /// `*_sync` body inline.
    ///
    /// Comment lines are excluded before matching: an assertion that also matched
    /// text inside a comment would keep passing after the call was commented out,
    /// locking the reverted shape in as "correct" — a defect class this repo has
    /// already shipped once.
    #[test]
    fn walk_heavy_tools_route_through_run_blocking() {
        // include_str! is relative to *this* file, so there is no path to get
        // wrong and the test cannot silently read a stale copy.
        let src = include_str!("mod.rs");

        for tool in ["impl Tool for GlobTool", "impl Tool for GrepTool"] {
            let start = src
                .find(tool)
                .unwrap_or_else(|| panic!("{} not found in source", tool));
            let rest = &src[start..];
            let exec = rest
                .find("async fn execute")
                .unwrap_or_else(|| panic!("{} has no execute fn", tool));
            // The execute body ends at the next top-level item; 2500 chars is
            // comfortably past it for both tools and well short of the next impl.
            let body = &rest[exec..(exec + 2500).min(rest.len())];

            let has_call = body.lines().any(|line| {
                let t = line.trim_start();
                !t.starts_with("//") && line.contains("run_blocking(")
            });
            assert!(
                has_call,
                "{}::execute must offload its walk via run_blocking (comment lines do not count)",
                tool
            );
        }
    }

    // ─── resolve_safe_with: session uploads as a read-only extra root ────────
    //
    // Attachments live in `<sessionDir>/uploads/`, which is in the harness home
    // and therefore **outside** the workspace. Measured before this existed:
    // `read("uploads/x.txt")` and `read("x.txt")` both answered `File not found`,
    // so every file attachment was unreachable no matter what the prompt said.

    /// A fake session dir holding `uploads/<name>`, plus a separate workspace.
    struct UploadsFixture {
        workspace: PathBuf,
        session_dir: PathBuf,
    }

    impl UploadsFixture {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "gwork-uploads-{}-{}-{}",
                tag,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.subsec_nanos())
                    .unwrap_or(0)
            ));
            let _ = std::fs::remove_dir_all(&root);
            let workspace = root.join("ws");
            let session_dir = root.join("home").join("sessions").join("work-fixture");
            std::fs::create_dir_all(&workspace).unwrap();
            std::fs::create_dir_all(crate::attachments::uploads_dir(&session_dir)).unwrap();
            std::fs::write(workspace.join("in-ws.txt"), "workspace file").unwrap();
            std::fs::write(
                crate::attachments::uploads_dir(&session_dir).join("report.txt"),
                "attachment body",
            )
            .unwrap();
            Self {
                workspace,
                session_dir,
            }
        }

        fn uploads(&self) -> PathBuf {
            crate::attachments::uploads_dir(&self.session_dir)
        }

        fn roots(&self) -> Vec<PathBuf> {
            vec![self.uploads()]
        }
    }

    impl Drop for UploadsFixture {
        fn drop(&mut self) {
            // Both live under one temp root; removing the workspace's grandparent
            // is not safe, so remove each tree we created.
            if let Some(home) = self.session_dir.parent().and_then(|p| p.parent()) {
                let _ = std::fs::remove_dir_all(home);
            }
            let _ = std::fs::remove_dir_all(&self.workspace);
        }
    }

    #[test]
    fn uploads_relative_reference_resolves_against_the_session_dir() {
        let f = UploadsFixture::new("rel");
        let got = resolve_safe_with(&f.workspace, &f.roots(), false, "uploads/report.txt").unwrap();
        assert_eq!(got, f.uploads().join("report.txt"));
        assert!(got.is_file(), "resolved path must be the real attachment");
    }

    #[test]
    fn uploads_absolute_path_is_allowed_for_readonly_tools() {
        let f = UploadsFixture::new("abs");
        let abs = f.uploads().join("report.txt");
        let got =
            resolve_safe_with(&f.workspace, &f.roots(), false, &abs.to_string_lossy()).unwrap();
        assert_eq!(got, abs);
    }

    #[test]
    fn workspace_paths_still_resolve_without_extra_roots() {
        let f = UploadsFixture::new("ws");
        // No extra roots at all: the plain workspace behaviour must be unchanged.
        let got = resolve_safe(&f.workspace, false, "in-ws.txt").unwrap();
        assert_eq!(got, f.workspace.join("in-ws.txt"));
        // And with roots supplied, workspace paths keep working too.
        let got2 = resolve_safe_with(&f.workspace, &f.roots(), false, "in-ws.txt").unwrap();
        assert_eq!(got2, f.workspace.join("in-ws.txt"));
    }

    #[test]
    fn without_extra_roots_the_session_uploads_stay_out_of_reach() {
        let f = UploadsFixture::new("deny");
        // write/edit pass an empty list, so the attachment's real location is
        // never handed out. Java gates `trustedRead` on `!writeMode`
        // (TerminalSupport:799) for the same reason.
        //
        // Note what "rejected" means for a *relative* reference: with no session
        // base to resolve against, `uploads/report.txt` is an ordinary
        // workspace-relative path, so it resolves to `<ws>/uploads/report.txt` —
        // which does not exist. The security property is that it must **not**
        // land on the real attachment under the session dir.
        let got = resolve_safe_with(&f.workspace, &[], false, "uploads/report.txt").unwrap();
        assert_eq!(got, f.workspace.join("uploads").join("report.txt"));
        assert_ne!(
            got,
            f.uploads().join("report.txt"),
            "must not reach the real attachment"
        );
        assert!(
            !got.exists(),
            "the workspace has no uploads dir, so read answers File not found"
        );

        // An absolute path pointing at the session uploads is refused outright:
        // it is inside no allowed root.
        let abs = f.uploads().join("report.txt");
        assert!(resolve_safe_with(&f.workspace, &[], false, &abs.to_string_lossy()).is_none());
    }

    #[test]
    fn traversal_out_of_uploads_is_rejected() {
        let f = UploadsFixture::new("trav");
        // Escaping the uploads dir must not be laundered by the extra root:
        // `uploads/../secret.txt` normalizes to `<sessionDir>/secret.txt`, which
        // is inside no allowed root.
        assert!(
            resolve_safe_with(&f.workspace, &f.roots(), false, "uploads/../secret.txt").is_none()
        );
        assert!(
            resolve_safe_with(&f.workspace, &f.roots(), false, "uploads/../../etc/passwd")
                .is_none()
        );
        // An absolute path outside every allowed root is still refused.
        // `C:\...` is absolute only on Windows; on Unix it is a plain relative
        // name that resolves *inside* the workspace and is accepted, so the old
        // assertion failed on the Linux CI gate. Use a host-native absolute
        // path that is outside both the workspace and the uploads root.
        let outside = if cfg!(windows) {
            "C:\\Windows\\win.ini"
        } else {
            "/etc/passwd"
        };
        assert!(resolve_safe_with(&f.workspace, &f.roots(), false, outside).is_none());
    }

    // ─── 视觉通道：read 磁盘图片 ─────────────────────────────────────

    /// 1×1 透明 PNG 的合法字节（与 attachments.rs 测试夹具同源）。
    fn tiny_png_bytes() -> Vec<u8> {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
            .unwrap()
    }

    /// 图片文件（含 uploads 附件）read 后返回 data URL，模型可看。
    #[tokio::test]
    async fn read_returns_image_data_url() {
        let f = UploadsFixture::new("img");
        std::fs::write(f.workspace.join("shot.png"), tiny_png_bytes()).unwrap();

        let ctx = ToolContext {
            access_override: None,
            workspace: f.workspace.clone(),
            session_dir: Some(f.session_dir.clone()),
            root_session_dir: None,
            session_id: "work-test".into(),
            tool_call_id: "c1".into(),
            run_id: "r1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-test".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        };
        let out = ReadTool
            .execute(json!({ "file_path": "shot.png" }), &ctx)
            .await;
        assert!(!out.is_error);
        assert_eq!(1, out.image_urls.len(), "read(png) must carry the image");
        let url = &out.image_urls[0];
        assert!(url.starts_with("data:image/png;base64,"), "{}", url);
        assert!(
            url.contains("iVBORw0KGgo"),
            "payload must be the real bytes"
        );
        assert!(out.text.contains("shot.png"), "text must name the path");
        assert!(out.text.contains("image/png"), "text must state the mime");
    }

    /// jpg 大写扩展名同样命中，mime 正确。
    #[tokio::test]
    async fn read_image_maps_uppercase_extension() {
        let f = UploadsFixture::new("img2");
        std::fs::write(f.workspace.join("photo.JPG"), tiny_png_bytes()).unwrap();

        let ctx = ToolContext {
            access_override: None,
            workspace: f.workspace.clone(),
            session_dir: Some(f.session_dir.clone()),
            root_session_dir: None,
            session_id: "work-test".into(),
            tool_call_id: "c1".into(),
            run_id: "r1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-test".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        };
        let out = ReadTool
            .execute(json!({ "file_path": "photo.JPG" }), &ctx)
            .await;
        assert!(!out.is_error);
        assert!(out.image_urls[0].starts_with("data:image/jpeg;base64,"));
    }

    /// 超过 4MB 上限的图片：明确报错，不得截断后偷偷内联。
    #[tokio::test]
    async fn read_oversize_image_errors_explicitly() {
        let f = UploadsFixture::new("big");
        let big = f.workspace.join("huge.png");
        let mut v = vec![0u8; (MAX_IMAGE_READ_BYTES + 1) as usize];
        v[..8].copy_from_slice(&tiny_png_bytes()[..8]);
        std::fs::write(&big, v).unwrap();

        let ctx = ToolContext {
            access_override: None,
            workspace: f.workspace.clone(),
            session_dir: Some(f.session_dir.clone()),
            root_session_dir: None,
            session_id: "work-test".into(),
            tool_call_id: "c1".into(),
            run_id: "r1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-test".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        };
        let out = ReadTool
            .execute(json!({ "file_path": "huge.png" }), &ctx)
            .await;
        assert!(out.is_error, "oversize must be an error, not a silent drop");
        assert!(out.image_urls.is_empty());
        assert!(
            out.text.contains("single-read limit"),
            "must explain the cap: {}",
            out.text
        );
        assert!(
            out.text.contains("attachment channel"),
            "must point at the attachment channel: {}",
            out.text
        );
    }

    /// 二进制文件明确拒绝（不再 lossy 解码出乱码），文本文件行为不变（回归锚）。
    #[tokio::test]
    async fn read_non_image_and_text_unchanged() {
        let f = UploadsFixture::new("mix");
        std::fs::write(f.workspace.join("blob.bin"), [0u8, 1, 2, 3]).unwrap();
        std::fs::write(f.workspace.join("note.txt"), "hello").unwrap();

        let ctx = ToolContext {
            access_override: None,
            workspace: f.workspace.clone(),
            session_dir: Some(f.session_dir.clone()),
            root_session_dir: None,
            session_id: "work-test".into(),
            tool_call_id: "c1".into(),
            run_id: "r1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-test".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        };
        // .bin 含 NUL 字节 → 二进制拒绝，无视觉块，且说明原因
        let bin = ReadTool
            .execute(json!({ "file_path": "blob.bin" }), &ctx)
            .await;
        assert!(bin.is_error, "binary must be rejected, not lossy-decoded");
        assert!(bin.text.contains("Binary"), "got: {}", bin.text);
        assert!(bin.image_urls.is_empty());

        let txt = ReadTool
            .execute(json!({ "file_path": "note.txt" }), &ctx)
            .await;
        assert!(!txt.is_error);
        assert!(txt.image_urls.is_empty());
        assert!(txt.text.contains("hello"));
    }

    // ─── read 三层上限 / BOM / 读状态 ────────────────────────────────────────

    fn plain_ctx(workspace: PathBuf) -> ToolContext {
        ToolContext {
            access_override: None,
            workspace,
            session_dir: None,
            root_session_dir: None,
            session_id: "read-limits".into(),
            tool_call_id: "c1".into(),
            run_id: "r1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "read-limits".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        }
    }

    #[tokio::test]
    async fn read_defaults_to_2000_lines_and_reports_truncation() {
        let s = Scratch::new("read-default-limit");
        let body = (1..=2500)
            .map(|i| format!("line-{}", i))
            .collect::<Vec<_>>()
            .join("\n");
        s.write("big.txt", &body);
        let ctx = plain_ctx(s.0.clone());

        let out = ReadTool
            .execute(json!({ "file_path": "big.txt" }), &ctx)
            .await;
        assert!(!out.is_error);
        assert!(
            out.text.contains("Lines 1-2000 of 2500"),
            "got: {}",
            &out.text[..200.min(out.text.len())]
        );
        assert!(out.text.contains("line-2000"));
        assert!(
            !out.text.contains("line-2001"),
            "default limit must stop at 2000"
        );
        assert!(
            out.text.contains("offset=2001"),
            "must tell how to continue: {}",
            out.text
        );

        // 显式 limit 仍然生效
        let page2 = ReadTool
            .execute(
                json!({ "file_path": "big.txt", "offset": 2001, "limit": 500 }),
                &ctx,
            )
            .await;
        assert!(page2.text.contains("Lines 2001-2500 of 2500"));
        assert!(
            !page2.text.contains("[Truncated:"),
            "last page must not warn"
        );
    }

    #[tokio::test]
    async fn read_truncates_long_lines_by_chars() {
        let s = Scratch::new("read-long-line");
        s.write("min.js", &"x".repeat(5000));
        let ctx = plain_ctx(s.0.clone());

        let out = ReadTool
            .execute(json!({ "file_path": "min.js" }), &ctx)
            .await;
        assert!(!out.is_error);
        assert!(
            out.text.contains("[line truncated: 5000 chars total]"),
            "got len {}",
            out.text.len()
        );
        assert!(
            out.text.len() < 3000,
            "one 5000-char line must not enter context whole"
        );
    }

    #[tokio::test]
    async fn read_rejects_oversize_file() {
        let s = Scratch::new("read-oversize");
        let huge = vec![b'x'; (MAX_READ_FILE_BYTES + 1) as usize];
        std::fs::write(s.0.join("huge.log"), &huge).unwrap();
        let ctx = plain_ctx(s.0.clone());

        let out = ReadTool
            .execute(json!({ "file_path": "huge.log" }), &ctx)
            .await;
        assert!(out.is_error);
        assert!(out.text.contains("too large"), "got: {}", out.text);
        assert!(
            out.text.contains("bash"),
            "must point at an alternative: {}",
            out.text
        );
    }

    #[tokio::test]
    async fn read_strips_utf8_bom_and_records_state() {
        let s = Scratch::new("read-bom");
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(b"hello bom");
        std::fs::write(s.0.join("bom.txt"), &bytes).unwrap();
        let ctx = plain_ctx(s.0.clone());

        let out = ReadTool
            .execute(json!({ "file_path": "bom.txt" }), &ctx)
            .await;
        assert!(!out.is_error);
        assert!(out.text.contains("hello bom"));
        assert!(
            !out.text.contains('\u{FEFF}'),
            "BOM must not leak into line 1"
        );

        // read 之后 edit 的读前校验应当放行
        let resolved = resolve_safe(&ctx.workspace, false, "bom.txt").unwrap();
        assert!(crate::tools::filestate::guard(&ctx.root_session_id, &resolved).is_ok());
    }

    // ─── edit 精确匹配 / 读前校验 ────────────────────────────────────────────

    #[tokio::test]
    async fn edit_requires_prior_read() {
        let s = Scratch::new("edit-unread");
        s.write("a.txt", "hello\n");
        let ctx = plain_ctx(s.0.clone());

        let out = EditTool
            .execute(
                json!({ "file_path": "a.txt", "old_str": "hello", "new_str": "hi" }),
                &ctx,
            )
            .await;
        assert!(out.is_error);
        assert!(out.text.contains("not been read"), "got: {}", out.text);
        assert_eq!(
            std::fs::read_to_string(s.0.join("a.txt")).unwrap(),
            "hello\n"
        );
    }

    #[tokio::test]
    async fn edit_rejects_stale_file() {
        let s = Scratch::new("edit-stale");
        s.write("a.txt", "v1\n");
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "a.txt" }), &ctx)
                .await
                .is_error
        );

        // 外部修改（模拟用户编辑器 / git）
        std::fs::write(s.0.join("a.txt"), "v2\n").unwrap();
        let out = EditTool
            .execute(
                json!({ "file_path": "a.txt", "old_str": "v1", "new_str": "v3" }),
                &ctx,
            )
            .await;
        assert!(out.is_error);
        assert!(
            out.text.contains("modified since last read"),
            "got: {}",
            out.text
        );
    }

    /// 旧缺陷回归锚：按行 trim 比较会把「中间行 2 空格缩进的多行 old_str」
    /// 匹配到「4 空格缩进的文件」，整段替换后缩进被静默改写。精确匹配必须拒绝。
    /// （单行子串匹配不同：2 空格 old_str 是 4 空格行的合法子串，剩余缩进
    /// 在匹配区之外，天然保留。）
    #[tokio::test]
    async fn edit_does_not_match_across_indentation() {
        let s = Scratch::new("edit-indent");
        s.write("a.rs", "fn a() {\n    let x = 1;\n}\n");
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "a.rs" }), &ctx)
                .await
                .is_error
        );

        let bad = EditTool
            .execute(json!({ "file_path": "a.rs", "old_str": "fn a() {\n  let x = 1;\n}", "new_str": "fn a() {\n  let x = 2;\n}" }), &ctx)
            .await;
        assert!(
            bad.is_error,
            "wrong indentation must not match: {}",
            bad.text
        );

        // 子串匹配保留匹配区之外的缩进
        let ok = EditTool
            .execute(
                json!({ "file_path": "a.rs", "old_str": "let x = 1;", "new_str": "let x = 2;" }),
                &ctx,
            )
            .await;
        assert!(!ok.is_error, "got: {}", ok.text);
        assert_eq!(
            std::fs::read_to_string(s.0.join("a.rs")).unwrap(),
            "fn a() {\n    let x = 2;\n}\n"
        );
    }

    #[tokio::test]
    async fn edit_multi_match_needs_replace_all() {
        let s = Scratch::new("edit-multi");
        s.write("a.txt", "a\na\n");
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "a.txt" }), &ctx)
                .await
                .is_error
        );

        let one = EditTool
            .execute(
                json!({ "file_path": "a.txt", "old_str": "a", "new_str": "b" }),
                &ctx,
            )
            .await;
        assert!(one.is_error);
        assert!(one.text.contains("2 locations"), "got: {}", one.text);

        let all = EditTool
            .execute(json!({ "file_path": "a.txt", "old_str": "a", "new_str": "b", "replace_all": true }), &ctx)
            .await;
        assert!(!all.is_error, "got: {}", all.text);
        assert_eq!(
            std::fs::read_to_string(s.0.join("a.txt")).unwrap(),
            "b\nb\n"
        );
    }

    #[tokio::test]
    async fn edit_handles_crlf_file_with_lf_old_str() {
        let s = Scratch::new("edit-crlf");
        std::fs::write(s.0.join("a.rs"), "fn a() {\r\n    let x = 1;\r\n}\r\n").unwrap();
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "a.rs" }), &ctx)
                .await
                .is_error
        );

        let out = EditTool
            .execute(json!({ "file_path": "a.rs", "old_str": "    let x = 1;\n", "new_str": "    let x = 2;" }), &ctx)
            .await;
        assert!(!out.is_error, "got: {}", out.text);
        assert_eq!(
            std::fs::read_to_string(s.0.join("a.rs")).unwrap(),
            "fn a() {\r\n    let x = 2;\r\n}\r\n",
            "CRLF and trailing newline must survive"
        );
    }

    #[tokio::test]
    async fn edit_smart_quote_fallback_replaces_original_region() {
        let s = Scratch::new("edit-quotes");
        s.write("a.js", "const msg = \u{201C}hello\u{201D};\n");
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "a.js" }), &ctx)
                .await
                .is_error
        );

        let out = EditTool
            .execute(json!({ "file_path": "a.js", "old_str": "const msg = \"hello\";", "new_str": "const msg = \"hi\";" }), &ctx)
            .await;
        assert!(!out.is_error, "got: {}", out.text);
        assert_eq!(
            std::fs::read_to_string(s.0.join("a.js")).unwrap(),
            "const msg = \"hi\";\n"
        );
    }

    #[tokio::test]
    async fn edit_after_write_needs_no_read() {
        let s = Scratch::new("edit-after-write");
        let ctx = plain_ctx(s.0.clone());
        let w = WriteTool
            .execute(json!({ "file_path": "new.txt", "content": "v1\n" }), &ctx)
            .await;
        assert!(!w.is_error);
        let e = EditTool
            .execute(
                json!({ "file_path": "new.txt", "old_str": "v1", "new_str": "v2" }),
                &ctx,
            )
            .await;
        assert!(
            !e.is_error,
            "write must count as knowing the content: {}",
            e.text
        );
        assert_eq!(
            std::fs::read_to_string(s.0.join("new.txt")).unwrap(),
            "v2\n"
        );
    }

    // ─── write 覆盖已有文件 = 读-改-写，必须过同一道读前/新鲜度校验 ──────────
    //
    // 缺陷：write 曾是无条件整文件覆盖。模型没读过、或别人（并行子代理、后台任务、
    // 用户编辑器）刚改过的文件，一句 write 就整份抹掉，而且调用回报成功——改动丢失
    // 在对话里完全看不出来。edit 早就有这道校验，write 却没有，两条写路径行为不一致。

    #[tokio::test]
    async fn write_creates_a_new_file_without_a_prior_read() {
        let s = Scratch::new("write-new");
        let ctx = plain_ctx(s.0.clone());

        let out = WriteTool
            .execute(json!({ "file_path": "fresh.txt", "content": "v1\n" }), &ctx)
            .await;
        assert!(
            !out.is_error,
            "a file that does not exist yet cannot be stale: {}",
            out.text
        );
        assert_eq!(
            std::fs::read_to_string(s.0.join("fresh.txt")).unwrap(),
            "v1\n"
        );
    }

    #[tokio::test]
    async fn write_over_existing_requires_prior_read() {
        let s = Scratch::new("write-unread");
        s.write("a.txt", "v1\n");
        let ctx = plain_ctx(s.0.clone());

        let out = WriteTool
            .execute(
                json!({ "file_path": "a.txt", "content": "clobbered\n" }),
                &ctx,
            )
            .await;
        assert!(out.is_error, "overwriting an unread file must be refused");
        assert!(out.text.contains("not been read"), "got: {}", out.text);
        assert_eq!(
            std::fs::read_to_string(s.0.join("a.txt")).unwrap(),
            "v1\n",
            "the refusal must leave the file untouched"
        );
    }

    #[tokio::test]
    async fn write_rejects_a_file_changed_since_last_read() {
        let s = Scratch::new("write-stale");
        s.write("a.txt", "v1\n");
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "a.txt" }), &ctx)
                .await
                .is_error
        );

        // 另一个写者（并行子代理 / 用户编辑器 / git）落了盘。
        std::fs::write(s.0.join("a.txt"), "theirs\n").unwrap();

        let out = WriteTool
            .execute(json!({ "file_path": "a.txt", "content": "mine\n" }), &ctx)
            .await;
        assert!(
            out.is_error,
            "overwriting someone else's fresh change must be refused"
        );
        assert!(
            out.text.contains("modified since last read"),
            "got: {}",
            out.text
        );
        assert_eq!(
            std::fs::read_to_string(s.0.join("a.txt")).unwrap(),
            "theirs\n",
            "the other writer's change must survive the refusal"
        );
    }

    #[tokio::test]
    async fn write_after_read_overwrites() {
        let s = Scratch::new("write-after-read");
        s.write("a.txt", "v1\n");
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "a.txt" }), &ctx)
                .await
                .is_error
        );

        let out = WriteTool
            .execute(json!({ "file_path": "a.txt", "content": "v2\n" }), &ctx)
            .await;
        assert!(
            !out.is_error,
            "a fresh read legitimises the overwrite: {}",
            out.text
        );
        assert_eq!(std::fs::read_to_string(s.0.join("a.txt")).unwrap(), "v2\n");

        // 刚写出的内容视同已读，可直接再覆盖。
        let again = WriteTool
            .execute(json!({ "file_path": "a.txt", "content": "v3\n" }), &ctx)
            .await;
        assert!(
            !again.is_error,
            "write must count as knowing the content: {}",
            again.text
        );
        assert_eq!(std::fs::read_to_string(s.0.join("a.txt")).unwrap(), "v3\n");
    }

    /// 局部读不得授权整文件覆盖。
    ///
    /// `read` 分页：默认 2000 行。模型只看到前 2000 行时，整文件 `write` 会把它
    /// 从未见过的那 500 行静默抹掉——没有外部写者参与，改动丢失同样无从察觉。
    /// edit 不受影响（只替换点名的文本）。
    #[tokio::test]
    async fn write_refuses_after_a_paginated_read() {
        let s = Scratch::new("write-paginated");
        let body = (1..=2500)
            .map(|i| format!("line-{}", i))
            .collect::<Vec<_>>()
            .join("\n");
        s.write("big.txt", &body);
        let ctx = plain_ctx(s.0.clone());

        let r = ReadTool
            .execute(json!({ "file_path": "big.txt" }), &ctx)
            .await;
        assert!(!r.is_error, "got: {}", r.text);

        let w = WriteTool
            .execute(json!({ "file_path": "big.txt", "content": "mine\n" }), &ctx)
            .await;
        assert!(
            w.is_error,
            "a whole-file write over a partial read must be refused"
        );
        assert!(w.text.contains("Only part of"), "got: {}", w.text);
        assert_eq!(
            std::fs::read_to_string(s.0.join("big.txt")).unwrap(),
            body,
            "the unread remainder must survive"
        );

        // edit 仍然是出路，refusal 文案也是这么指路的：局部读之后可以正常改。
        let e = EditTool
            .execute(
                json!({ "file_path": "big.txt", "old_str": "line-1\n", "new_str": "LINE-1\n" }),
                &ctx,
            )
            .await;
        assert!(
            !e.is_error,
            "edit must stay legal on a partial read: {}",
            e.text
        );
    }

    /// 翻到底之后的整文件 write 必须放行——否则上一条就变成了新的死循环。
    #[tokio::test]
    async fn write_is_allowed_once_the_read_reaches_the_end() {
        let s = Scratch::new("write-paginated-ok");
        let body = (1..=2500)
            .map(|i| format!("line-{}", i))
            .collect::<Vec<_>>()
            .join("\n");
        s.write("big.txt", &body);
        let ctx = plain_ctx(s.0.clone());

        assert!(
            !ReadTool
                .execute(json!({ "file_path": "big.txt", "limit": 5000 }), &ctx)
                .await
                .is_error
        );
        let w = WriteTool
            .execute(json!({ "file_path": "big.txt", "content": "mine\n" }), &ctx)
            .await;
        assert!(
            !w.is_error,
            "paging to the end must legitimise the overwrite: {}",
            w.text
        );
        assert_eq!(
            std::fs::read_to_string(s.0.join("big.txt")).unwrap(),
            "mine\n"
        );
    }

    /// 单行超宽被截断同样意味着「有内容没看到」，整文件覆盖必须拒绝。
    #[tokio::test]
    async fn write_refuses_after_a_line_truncated_read() {
        let s = Scratch::new("write-long-line");
        let body = format!("{}\nshort\n", "x".repeat(5000));
        s.write("min.js", &body);
        let ctx = plain_ctx(s.0.clone());

        let r = ReadTool
            .execute(json!({ "file_path": "min.js" }), &ctx)
            .await;
        assert!(!r.is_error, "got: {}", r.text);
        assert!(
            r.text.contains("[line truncated"),
            "got len {}",
            r.text.len()
        );

        let w = WriteTool
            .execute(json!({ "file_path": "min.js", "content": "mine\n" }), &ctx)
            .await;
        assert!(
            w.is_error,
            "a truncated line means unseen content: {}",
            w.text
        );
        assert!(w.text.contains("Only part of"), "got: {}", w.text);
    }

    /// 从中间开始读（offset > 1）同样没看到开头：翻到最后一页不足以授权整文件覆盖。
    #[tokio::test]
    async fn write_refuses_after_a_tail_only_read() {
        let s = Scratch::new("write-tail-only");
        let body = (1..=2500)
            .map(|i| format!("line-{}", i))
            .collect::<Vec<_>>()
            .join("\n");
        s.write("big.txt", &body);
        let ctx = plain_ctx(s.0.clone());

        // 只读最后 500 行：end == total，但开头的 2000 行从未出现。
        let r = ReadTool
            .execute(json!({ "file_path": "big.txt", "offset": 2001 }), &ctx)
            .await;
        assert!(!r.is_error, "got: {}", r.text);

        let w = WriteTool
            .execute(json!({ "file_path": "big.txt", "content": "mine\n" }), &ctx)
            .await;
        assert!(
            w.is_error,
            "a tail-only read leaves the head unseen: {}",
            w.text
        );
        assert!(w.text.contains("Only part of"), "got: {}", w.text);
        assert_eq!(std::fs::read_to_string(s.0.join("big.txt")).unwrap(), body);
    }

    /// 局部读 → edit → 整文件 write 不得绕过上一条：edit 没有让模型看到剩下的行。
    #[tokio::test]
    async fn edit_does_not_unlock_a_whole_file_write_after_a_partial_read() {
        let s = Scratch::new("write-edit-upgrade");
        let body = (1..=2500)
            .map(|i| format!("line-{}", i))
            .collect::<Vec<_>>()
            .join("\n");
        s.write("big.txt", &body);
        let ctx = plain_ctx(s.0.clone());

        assert!(
            !ReadTool
                .execute(json!({ "file_path": "big.txt" }), &ctx)
                .await
                .is_error
        );
        let e = EditTool
            .execute(
                json!({ "file_path": "big.txt", "old_str": "line-1\n", "new_str": "LINE-1\n" }),
                &ctx,
            )
            .await;
        assert!(!e.is_error, "got: {}", e.text);

        let w = WriteTool
            .execute(json!({ "file_path": "big.txt", "content": "mine\n" }), &ctx)
            .await;
        assert!(
            w.is_error,
            "edit must not upgrade a partial read: {}",
            w.text
        );
        assert!(w.text.contains("Only part of"), "got: {}", w.text);
    }

    /// 临界区回归锚：写者必须在持锁期间才落盘。
    ///
    /// 旧实现是无锁的 check-then-act，两个并发写者都能在同样字节上通过 guard，随后
    /// 一先一后落盘——后写者静默丢弃先写者的改动，而两次调用都回报成功。这里由测试
    /// 手动占住路径锁，确认 edit 在拿到锁之前一个字节都不写；这在旧实现下必然失败
    /// （它会立刻改写文件）。
    #[tokio::test]
    async fn edit_writes_nothing_until_it_holds_the_path_section() {
        let s = Scratch::new("edit-section");
        s.write("a.txt", "v1\n");
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "a.txt" }), &ctx)
                .await
                .is_error
        );

        let path = s.0.join("a.txt");
        let held = crate::tools::filestate::lock_path(&path).await;

        // 同一 root_session_id：父会话读过的内容，子代理/并发写者同样算「见过」。
        let ctx2 = plain_ctx(s.0.clone());
        let waiter = tokio::spawn(async move {
            EditTool
                .execute(
                    json!({ "file_path": "a.txt", "old_str": "v1", "new_str": "v2" }),
                    &ctx2,
                )
                .await
        });

        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "v1\n",
            "edit 不得在拿到路径锁之前落盘（否则与并发写者构成丢失更新）"
        );

        drop(held);
        let out = waiter.await.unwrap();
        assert!(!out.is_error, "got: {}", out.text);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "v2\n");
    }

    /// 死循环回归锚：read 拒绝返回内容的文件（图片 / 二进制 / 超限）必须仍然记账，
    /// 否则 write 覆盖它永远被判「没读过」，而 read 永远无法满足这个要求。
    #[tokio::test]
    async fn write_over_a_file_read_refused_is_not_deadlocked() {
        // 二进制：read 明确拒绝（read handles text and images only）。
        let s = Scratch::new("write-refused");
        let bin = s.0.join("blob.bin");
        std::fs::write(&bin, [0u8, 1, 2, 3]).unwrap();
        let ctx = plain_ctx(s.0.clone());
        let r = ReadTool
            .execute(json!({ "file_path": "blob.bin" }), &ctx)
            .await;
        assert!(r.is_error, "read must still refuse binary content");

        let w = WriteTool
            .execute(
                json!({ "file_path": "blob.bin", "content": "now text\n" }),
                &ctx,
            )
            .await;
        assert!(
            !w.is_error,
            "write over a file read refused must not deadlock: {}",
            w.text
        );
        assert_eq!(std::fs::read_to_string(&bin).unwrap(), "now text\n");

        // 图片：read 成功返回视觉内容，同样要能随后被 write 覆盖。
        let s2 = Scratch::new("write-image");
        let img = s2.0.join("shot.png");
        std::fs::write(&img, tiny_png_bytes()).unwrap();
        let ctx2 = plain_ctx(s2.0.clone());
        let r2 = ReadTool
            .execute(json!({ "file_path": "shot.png" }), &ctx2)
            .await;
        assert!(!r2.is_error, "read(png) must succeed: {}", r2.text);
        let w2 = WriteTool
            .execute(
                json!({ "file_path": "shot.png", "content": "replaced\n" }),
                &ctx2,
            )
            .await;
        assert!(
            !w2.is_error,
            "write over a read image must not deadlock: {}",
            w2.text
        );
    }

    /// 死循环的另一半：记账之后保护不能失效——read 拒绝之后文件被别人改了，
    /// write 仍然必须拒绝。
    #[tokio::test]
    async fn write_still_refuses_when_a_refused_read_went_stale() {
        let s = Scratch::new("write-refused-stale");
        let bin = s.0.join("blob.bin");
        std::fs::write(&bin, [0u8, 1, 2, 3]).unwrap();
        let ctx = plain_ctx(s.0.clone());
        assert!(
            ReadTool
                .execute(json!({ "file_path": "blob.bin" }), &ctx)
                .await
                .is_error
        );
        // 另一个写者落盘。
        std::fs::write(&bin, [9u8, 9, 9]).unwrap();

        let w = WriteTool
            .execute(
                json!({ "file_path": "blob.bin", "content": "mine\n" }),
                &ctx,
            )
            .await;
        assert!(
            w.is_error,
            "a stale refused read must still block the overwrite"
        );
        assert!(
            w.text.contains("modified since last read"),
            "got: {}",
            w.text
        );
        assert_eq!(
            std::fs::read(&bin).unwrap(),
            vec![9u8, 9, 9],
            "their change must survive"
        );
    }

    /// 锁键稳定性：write 新建「尚不存在的子目录」里的文件时，父目录必须在加锁前
    /// 建好，否则 canonicalize 退化成字面路径，与随后（文件已存在）的写者各拿一把锁。
    #[tokio::test]
    async fn write_into_a_missing_directory_serialises_on_one_lock() {
        let s = Scratch::new("write-mkdir-lock");
        let ctx = plain_ctx(s.0.clone());
        let out = WriteTool
            .execute(
                json!({ "file_path": "deep/nested/new.txt", "content": "v1\n" }),
                &ctx,
            )
            .await;
        assert!(!out.is_error, "got: {}", out.text);
        assert_eq!(
            std::fs::read_to_string(s.0.join("deep/nested/new.txt")).unwrap(),
            "v1\n"
        );

        // 文件已存在后再写同一路径：两者必须落在同一把锁上。
        let path = s.0.join("deep/nested/new.txt");
        let held = crate::tools::filestate::lock_path(&path).await;
        let entered = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = entered.clone();
        let p = path.clone();
        let waiter = tokio::spawn(async move {
            let _g = crate::tools::filestate::lock_path(&p).await;
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(
            !entered.load(std::sync::atomic::Ordering::SeqCst),
            "second writer got a different lock"
        );
        drop(held);
        waiter.await.unwrap();
    }

    #[tokio::test]
    async fn edit_preserves_utf8_bom_and_rejects_noop() {
        let s = Scratch::new("edit-bom");
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(b"hello\n");
        std::fs::write(s.0.join("bom.txt"), &bytes).unwrap();
        let ctx = plain_ctx(s.0.clone());
        assert!(
            !ReadTool
                .execute(json!({ "file_path": "bom.txt" }), &ctx)
                .await
                .is_error
        );

        let noop = EditTool
            .execute(
                json!({ "file_path": "bom.txt", "old_str": "hello", "new_str": "hello" }),
                &ctx,
            )
            .await;
        assert!(noop.is_error);
        assert!(noop.text.contains("identical"), "got: {}", noop.text);

        let out = EditTool
            .execute(
                json!({ "file_path": "bom.txt", "old_str": "hello", "new_str": "hi" }),
                &ctx,
            )
            .await;
        assert!(!out.is_error, "got: {}", out.text);
        let after = std::fs::read(s.0.join("bom.txt")).unwrap();
        assert_eq!(&after[..3], &[0xEF, 0xBB, 0xBF], "UTF-8 BOM must survive");
        assert_eq!(&after[3..], b"hi\n");
    }

    #[test]
    fn only_the_uploads_prefix_uses_the_session_base() {
        let f = UploadsFixture::new("prefix");
        // A sibling directory of uploads must NOT inherit the session base, or
        // `<sessionDir>/messages/<sid>.messages.ndjson` would become readable
        // through this door. It resolves against the workspace instead.
        let sibling =
            resolve_safe_with(&f.workspace, &f.roots(), false, "messages/x.ndjson").unwrap();
        assert_eq!(sibling, f.workspace.join("messages").join("x.ndjson"));
        assert_ne!(
            sibling,
            f.session_dir.join("messages").join("x.ndjson"),
            "session-relative base must apply to uploads/ only"
        );
        // `./uploads/...` is the same reference with a leading `./`.
        let got =
            resolve_safe_with(&f.workspace, &f.roots(), false, "./uploads/report.txt").unwrap();
        assert_eq!(got, f.uploads().join("report.txt"));
    }

    #[test]
    fn readonly_tools_pass_extra_roots_but_write_tools_do_not() {
        // Source-level guard: the four read-only tools must route through
        // `resolve_safe_with(..., &readonly_extra_roots(ctx), ...)`, while
        // write/edit must keep the strict `resolve_safe`. A future edit that
        // hands write the extra roots would silently let the model write into
        // the harness home.
        let src = include_str!("mod.rs");

        fn execute_body(src: &str, tool: &str) -> String {
            let start = src
                .find(tool)
                .unwrap_or_else(|| panic!("{} not found", tool));
            let rest = &src[start..];
            let exec = rest
                .find("async fn execute")
                .unwrap_or_else(|| panic!("{} has no execute", tool));
            // The execute body ends at the next top-level item; 2500 chars is
            // comfortably past it and well short of the next impl. Clamp the
            // window end to a char boundary and cut on a line: a fixed byte
            // offset can land inside a multi-byte UTF-8 character (the bodies
            // contain Chinese comments), and slicing there panics.
            let mut wend = (exec + 2500).min(rest.len());
            while !rest.is_char_boundary(wend) {
                wend -= 1;
            }
            let window = &rest[..wend];
            let end = window.rfind('\n').map(|i| i + 1).unwrap_or(window.len());
            rest[exec..end]
                .lines()
                .filter(|l| !l.trim_start().starts_with("//"))
                .collect::<Vec<_>>()
                .join("\n")
        }

        // Every `resolve_safe*` call in an execute body, as the text from the
        // callee to the parenthesis that closes its argument list.
        //
        // Whitespace-insensitive on purpose: rustfmt wraps these calls over
        // several lines, so a per-line check would see only the callee and
        // report a correct call as a violation.
        fn resolve_calls(body: &str) -> Vec<(String, bool)> {
            let flat: String = body.split_whitespace().collect::<Vec<_>>().join(" ");
            let mut calls = Vec::new();
            let mut from = 0;
            while let Some(pos) = flat[from..].find("resolve_safe") {
                let at = from + pos;
                let rest = &flat[at..];
                let (callee, is_with) = if rest.starts_with("resolve_safe_with(") {
                    ("resolve_safe_with(", true)
                } else if rest.starts_with("resolve_safe(") {
                    ("resolve_safe(", false)
                } else {
                    panic!(
                        "unexpected resolver reference: {:?}",
                        rest.chars().take(60).collect::<String>()
                    )
                };
                // Stop at the parenthesis that closes THIS call — a fixed
                // window could spill into unrelated code and pass by accident.
                // The callee's own `(` is already open, so start at depth 1:
                // otherwise the first nested call's `)` would end it early.
                let mut depth = 1usize;
                let mut end = callee.len();
                for (i, byte) in rest.as_bytes()[callee.len()..].iter().enumerate() {
                    match byte {
                        b'(' => depth += 1,
                        b')' => {
                            depth -= 1;
                            if depth == 0 {
                                end = callee.len() + i + 1;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                calls.push((rest[..end].to_string(), is_with));
                from = at + end;
            }
            calls
        }

        for tool in [
            "impl Tool for ReadTool",
            "impl Tool for GlobTool",
            "impl Tool for GrepTool",
            "impl Tool for LsTool",
        ] {
            let calls = resolve_calls(&execute_body(src, tool));
            assert!(!calls.is_empty(), "{} never resolves a path", tool);
            for (call, is_with) in &calls {
                assert!(
                    *is_with && call.contains("readonly_extra_roots"),
                    "{} must resolve via resolve_safe_with + readonly_extra_roots, got {:?}",
                    tool,
                    calls
                );
                // The access tier is a property of the CALL SITE: a `false` here
                // silently restores the reported "full access, still Invalid path"
                // defect for this one tool while the other five keep working.
                assert!(
                    call.contains("ctx.space_open()"),
                    "{} must pass ctx.space_open() to the resolver, got {:?}",
                    tool,
                    calls
                );
            }
        }

        for tool in ["impl Tool for WriteTool", "impl Tool for EditTool"] {
            let body = execute_body(src, tool);
            assert!(
                !body.contains("readonly_extra_roots"),
                "{} must NOT be given the extra read roots (write stays workspace-bound)",
                tool
            );
            let calls = resolve_calls(&body);
            assert!(!calls.is_empty(), "{} never resolves a path", tool);
            for (call, is_with) in &calls {
                assert!(
                    !*is_with,
                    "{} must keep the strict resolve_safe, got {:?}",
                    tool, calls
                );
                assert!(
                    call.contains("ctx.space_open()"),
                    "{} must pass ctx.space_open() to the resolver, got {:?}",
                    tool,
                    calls
                );
            }
        }
    }

    /// Build a context whose `session_dir` implies a project root, so
    /// `memory_store()` resolves to the **workspace** store rather than global.
    ///
    /// Layout mirrors the real one: `<root>/.gwork/sessions/<sid>` — `project_root`
    /// walks up three levels from `session_dir`.
    fn project_ctx(root: &Path, sid: &str) -> ToolContext {
        memory_ctx(Some(root), true, true, sid)
    }

    fn memory_ctx(root: Option<&Path>, enabled: bool, isolation: bool, sid: &str) -> ToolContext {
        let mut settings = crate::config::Settings::default();
        settings.general.memory_enabled = enabled;
        settings.general.memory_isolation = isolation;
        ToolContext {
            access_override: None,
            workspace: root
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| PathBuf::from("/kernel/workspace")),
            session_dir: root.map(|p| p.join(".gwork").join("sessions").join(sid)),
            root_session_dir: None,
            session_id: sid.into(),
            tool_call_id: "call-1".into(),
            run_id: "run-1".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: sid.into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: std::sync::Arc::new(settings),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        }
    }

    fn entry(key: &str) -> crate::memory::MemoryEntry {
        crate::memory::MemoryEntry {
            key: key.to_string(),
            title: format!("title of {}", key),
            content: format!("body of {}", key),
            importance: 5,
            time: crate::memory::now_string(),
            ttl: crate::memory::MemoryKind::Experience.ttl_seconds(),
            kind: crate::memory::MemoryKind::Experience,
            ttl_known: true,
            expires_at_epoch_ms: None,
        }
    }

    fn entry_kind(
        key: &str,
        kind: crate::memory::MemoryKind,
        content: &str,
    ) -> crate::memory::MemoryEntry {
        let mut value = entry(key);
        value.kind = kind;
        value.ttl = kind.ttl_seconds();
        value.content = content.into();
        value
    }

    fn write_expired_memory(dir: &Path, key: &str) -> PathBuf {
        let path = dir.join(format!("shared__{}.md", key));
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(&path, format!(
            "---\nname: \"shared__{key}\"\ntitle: \"expired\"\ntime: \"2000-01-01 00:00:00\"\nimportance: 1\nttl: 60\nkind: experience\nstored_at: \"2000-01-01 00:00:00\"\n---\n\nexpired body\n"
        )).unwrap();
        path
    }

    // ─── memory scope, lifecycle, and isolation regressions ─────────────────

    #[tokio::test(flavor = "current_thread")]
    async fn memory_extract_routes_kind_and_ttl_to_the_configured_scope() {
        let s = Scratch::new("memory-extract-scopes");
        let _global = crate::memory::MemoryStore::scoped_test_global(s.0.join("global-memory"));
        let root = s.0.join("project-a");
        let ctx = project_ctx(&root, "memory-extract");

        let empty = MemoryExtractTool
            .execute(
                json!({
                    "key": "empty-fact", "title": "invalid", "fact": "  ", "importance": 5
                }),
                &ctx,
            )
            .await;
        assert!(
            empty.is_error,
            "empty facts must be rejected rather than reported saved"
        );

        for (key, kind) in [
            ("default-experience", None),
            ("user-preference", Some("user_preference")),
            ("project-rule", Some("project_rule")),
        ] {
            let mut args = json!({
                "key": key,
                "title": key,
                "fact": format!("fact {key}"),
                "importance": 5
            });
            if let Some(kind) = kind {
                args["kind"] = json!(kind);
            }
            let out = MemoryExtractTool.execute(args, &ctx).await;
            assert!(!out.is_error, "{}: {}", key, out.text);
        }

        let workspace = crate::memory::MemoryStore::workspace(&root);
        let global = crate::memory::MemoryStore::global();
        let workspace_entries = workspace.load_all();
        let global_entries = global.load_all();
        for key in ["default-experience", "project-rule"] {
            assert!(
                workspace_entries.iter().any(|e| e.key == key),
                "{} must be in workspace",
                key
            );
        }
        assert!(
            global_entries.iter().any(|e| e.key == "user-preference"),
            "preference must be global"
        );
        assert!(!workspace_entries.iter().any(|e| e.key == "user-preference"));
        assert_eq!(
            workspace_entries
                .iter()
                .find(|e| e.key == "default-experience")
                .unwrap()
                .kind,
            crate::memory::MemoryKind::Experience
        );
        assert_eq!(
            workspace_entries
                .iter()
                .find(|e| e.key == "default-experience")
                .unwrap()
                .ttl,
            crate::memory::MemoryKind::Experience.ttl_seconds()
        );
        assert_eq!(
            workspace_entries
                .iter()
                .find(|e| e.key == "project-rule")
                .unwrap()
                .ttl,
            crate::memory::MemoryKind::ProjectRule.ttl_seconds()
        );
        assert_eq!(
            global_entries
                .iter()
                .find(|e| e.key == "user-preference")
                .unwrap()
                .ttl,
            crate::memory::MemoryKind::UserPreference.ttl_seconds()
        );

        let no_root = memory_ctx(None, true, true, "memory-extract-no-root");
        for (key, kind) in [
            ("no-root-rule", "project_rule"),
            ("no-root-experience", "experience"),
        ] {
            let out = MemoryExtractTool.execute(json!({
                "key": key, "title": key, "fact": "global fallback", "importance": 5, "kind": kind
            }), &no_root).await;
            assert!(!out.is_error, "{}: {}", key, out.text);
        }
        let no_root_entries = crate::memory::MemoryStore::global().load_all();
        assert!(no_root_entries.iter().any(|e| e.key == "no-root-rule"));
        assert!(no_root_entries
            .iter()
            .any(|e| e.key == "no-root-experience"));

        let shared = memory_ctx(Some(&root), true, false, "memory-extract-shared");
        for (key, kind) in [
            ("shared-rule", "project_rule"),
            ("shared-experience", "experience"),
        ] {
            let out = MemoryExtractTool.execute(json!({
                "key": key, "title": key, "fact": "global only", "importance": 5, "kind": kind
            }), &shared).await;
            assert!(!out.is_error, "{}: {}", key, out.text);
        }
        let global_entries = crate::memory::MemoryStore::global().load_all();
        assert!(global_entries.iter().any(|e| e.key == "shared-rule"));
        assert!(global_entries.iter().any(|e| e.key == "shared-experience"));
        assert!(!workspace
            .load_all()
            .iter()
            .any(|e| e.key == "shared-rule" || e.key == "shared-experience"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn memory_search_and_recall_enforce_isolated_global_preference_fallback() {
        let s = Scratch::new("memory-isolated-read");
        let _global = crate::memory::MemoryStore::scoped_test_global(s.0.join("global-memory"));
        let root = s.0.join("project-a");
        let workspace = crate::memory::MemoryStore::workspace(&root);
        let global = crate::memory::MemoryStore::global();
        workspace
            .store(&entry_kind(
                "conflict",
                crate::memory::MemoryKind::ProjectRule,
                "workspace version only",
            ))
            .unwrap();
        workspace
            .store(&entry_kind(
                "workspace-only",
                crate::memory::MemoryKind::Experience,
                "workspace-visible-token",
            ))
            .unwrap();
        global
            .store(&entry_kind(
                "conflict",
                crate::memory::MemoryKind::UserPreference,
                "global-only-match",
            ))
            .unwrap();
        global
            .store(&entry_kind(
                "global-preference",
                crate::memory::MemoryKind::UserPreference,
                "preference-visible-token",
            ))
            .unwrap();
        global
            .store(&entry_kind(
                "global-experience",
                crate::memory::MemoryKind::Experience,
                "experience-hidden-token",
            ))
            .unwrap();
        let mut ctx = project_ctx(&root, "memory-isolated-read");
        let mut settings = (*ctx.settings).clone();
        settings.general.memory_isolation = true;
        ctx.settings = std::sync::Arc::new(settings);

        let workspace_hit = MemorySearchTool
            .execute(
                json!({ "query": "workspace-visible-token", "topK": 10 }),
                &ctx,
            )
            .await;
        assert!(
            workspace_hit.text.contains("workspace-only"),
            "workspace entries must be searchable: {}",
            workspace_hit.text
        );
        let conflict = MemorySearchTool
            .execute(json!({ "query": "global-only-match", "topK": 10 }), &ctx)
            .await;
        assert!(
            !conflict.text.contains("global-only-match"),
            "global duplicate content must not penetrate a workspace key conflict: {}",
            conflict.text
        );
        let preference = MemorySearchTool
            .execute(
                json!({ "query": "preference-visible-token", "topK": 10 }),
                &ctx,
            )
            .await;
        assert!(
            preference.text.contains("global-preference"),
            "global preferences remain searchable: {}",
            preference.text
        );
        let hidden = MemorySearchTool
            .execute(
                json!({ "query": "experience-hidden-token", "topK": 10 }),
                &ctx,
            )
            .await;
        assert!(
            !hidden.text.contains("global-experience"),
            "global non-preferences must be hidden: {}",
            hidden.text
        );

        let recalled = MemoryRecallTool
            .execute(json!({ "key": "conflict" }), &ctx)
            .await;
        assert!(
            !recalled.is_error && recalled.text.contains("workspace version only"),
            "workspace must win recall: {}",
            recalled.text
        );
        assert!(!recalled.text.contains("global-only-match"));
        let preference = MemoryRecallTool
            .execute(json!({ "key": "global-preference" }), &ctx)
            .await;
        assert!(
            !preference.is_error && preference.text.contains("preference-visible-token"),
            "{}",
            preference.text
        );
        let hidden = MemoryRecallTool
            .execute(json!({ "key": "global-experience" }), &ctx)
            .await;
        assert!(
            hidden.is_error,
            "global non-preference recall must be hidden: {}",
            hidden.text
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn memory_isolation_off_reads_only_global_and_projects_do_not_share_memory() {
        let s = Scratch::new("memory-project-boundary");
        let _global = crate::memory::MemoryStore::scoped_test_global(s.0.join("global-memory"));
        let root_a = s.0.join("project-a");
        let root_b = s.0.join("project-b");
        let workspace_a = crate::memory::MemoryStore::workspace(&root_a);
        let global = crate::memory::MemoryStore::global();
        workspace_a
            .store(&entry_kind(
                "project-a-only",
                crate::memory::MemoryKind::Experience,
                "project a body",
            ))
            .unwrap();
        workspace_a
            .store(&entry_kind(
                "shared-key",
                crate::memory::MemoryKind::ProjectRule,
                "workspace a version",
            ))
            .unwrap();
        global
            .store(&entry_kind(
                "shared-key",
                crate::memory::MemoryKind::UserPreference,
                "global version",
            ))
            .unwrap();

        let ctx_b = project_ctx(&root_b, "memory-project-b");
        let absent = MemoryRecallTool
            .execute(json!({ "key": "project-a-only" }), &ctx_b)
            .await;
        assert!(
            absent.is_error,
            "another project's memory must not be visible: {}",
            absent.text
        );
        let listed_b = MemorySearchTool
            .execute(json!({ "query": "*", "topK": 20 }), &ctx_b)
            .await;
        assert!(
            !listed_b.text.contains("project-a-only"),
            "project A must not appear in B: {}",
            listed_b.text
        );

        let shared_ctx = memory_ctx(Some(&root_a), true, false, "memory-shared-mode");
        let recalled = MemoryRecallTool
            .execute(json!({ "key": "shared-key" }), &shared_ctx)
            .await;
        assert!(
            !recalled.is_error && recalled.text.contains("global version"),
            "isolation off must recall global only: {}",
            recalled.text
        );
        assert!(!recalled.text.contains("workspace a version"));
        let listed = MemorySearchTool
            .execute(json!({ "query": "*", "topK": 20 }), &shared_ctx)
            .await;
        assert!(listed.text.contains("global version"));
        assert!(
            !listed.text.contains("project-a-only"),
            "workspace must not be searched when isolation is off: {}",
            listed.text
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn disabled_memory_tools_refuse_before_expired_reads_or_writes() {
        let s = Scratch::new("memory-disabled");
        let global_dir = s.0.join("global-memory");
        let _global = crate::memory::MemoryStore::scoped_test_global(global_dir.clone());
        let root = s.0.join("project-disabled");
        let workspace_dir = crate::memory::MemoryStore::workspace(&root)
            .dir()
            .to_path_buf();
        let global_expired = write_expired_memory(&global_dir, "expired-global");
        let workspace_expired = write_expired_memory(&workspace_dir, "expired-workspace");
        let ctx = memory_ctx(Some(&root), false, true, "memory-disabled");

        let extract = MemoryExtractTool.execute(json!({
            "key": "must-not-write", "title": "disabled", "fact": "never saved", "importance": 5
        }), &ctx).await;
        let search = MemorySearchTool
            .execute(json!({ "query": "*" }), &ctx)
            .await;
        let recall = MemoryRecallTool
            .execute(json!({ "key": "expired-global" }), &ctx)
            .await;
        for (name, out) in [("extract", extract), ("search", search), ("recall", recall)] {
            assert!(
                out.is_error,
                "disabled {} must be rejected: {}",
                name, out.text
            );
            assert!(
                out.text.contains("memoryEnabled=false"),
                "{}: {}",
                name,
                out.text
            );
        }
        assert!(
            global_expired.exists(),
            "disabled calls must not clean expired global entries"
        );
        assert!(
            workspace_expired.exists(),
            "disabled calls must not clean expired workspace entries"
        );
        assert!(!global_dir.join("shared__must-not-write.md").exists());
        assert!(!workspace_dir.join("shared__must-not-write.md").exists());
    }

    // ─── memory_recall ──────────────────────────────────────────────────────
    //
    // `memory_recall` is an *identifier* lookup, so it must not be implemented on
    // top of search. The old body was `search(key, 100).find(|e| e.key == key)`,
    // which failed two independent ways and reported both as the same dead-end
    // "Memory not found: <key>": the substring search could leave an existing
    // entry out of the candidate list, and the byte-exact compare rejected keys
    // that were sanitized on write. The user-visible symptom was the model
    // concluding a memory it had stored was never stored, then writing a duplicate.

    /// The reported failure, end to end through the tool: a key containing `:` is
    /// sanitized to `_` on write, so the stored key can never compare equal to the
    /// requested one. Search-based recall missed it; direct-key recall finds it.
    #[tokio::test(flavor = "current_thread")]
    async fn memory_recall_resolves_a_key_sanitized_on_write() {
        let s = Scratch::new("mem-recall-sanitized");
        let _global = crate::memory::MemoryStore::scoped_test_global(s.0.join("global-memory"));
        let root = s.0.clone();
        let store = crate::memory::MemoryStore::workspace(&root);
        store.store(&entry("ns_scoped_fact")).expect("write");

        // Proof the fixture uses the canonical on-disk key while recall accepts the alias.
        assert_eq!(store.load_all()[0].key, "ns_scoped_fact");

        let ctx = project_ctx(&root, "work-recall");
        let out = MemoryRecallTool
            .execute(serde_json::json!({ "key": "ns:scoped:fact" }), &ctx)
            .await;

        assert!(
            !out.is_error,
            "recall must resolve the sanitized key: {}",
            out.text
        );
        assert!(out.text.contains("ns_scoped_fact"), "{}", out.text);
    }

    /// A miss must not be a dead end. The model needs to know which store was
    /// consulted (the workspace/global fallback is itself a failure mode) and what
    /// else is there, or its only options are to retry the same key or re-store a
    /// duplicate.
    #[tokio::test(flavor = "current_thread")]
    async fn memory_recall_miss_reports_the_store_and_similar_keys() {
        let s = Scratch::new("mem-recall-miss");
        let _global = crate::memory::MemoryStore::scoped_test_global(s.0.join("global-memory"));
        let root = s.0.clone();
        let store = crate::memory::MemoryStore::workspace(&root);
        store
            .store(&entry("credential_affinity_retry"))
            .expect("seed");

        let ctx = project_ctx(&root, "work-recall-miss");
        let out = MemoryRecallTool
            .execute(
                serde_json::json!({ "key": "credential_affinity_retrys" }),
                &ctx,
            )
            .await;

        assert!(out.is_error, "a miss is still an error");
        assert!(out.text.contains("Memory not found"), "{}", out.text);
        // Which store was searched, and how much it holds.
        assert!(
            out.text.contains("entries"),
            "must report the store contents: {}",
            out.text
        );
        assert!(
            out.text.contains(&store.dir().display().to_string()),
            "must name the store that was searched: {}",
            out.text
        );
        // The near-miss key, so the model can correct itself instead of re-storing.
        assert!(
            out.text.contains("credential_affinity_retry"),
            "must suggest the closest key: {}",
            out.text
        );
    }

    /// The happy path is unchanged: content still comes back, and the not-found
    /// diagnostics must not inflate a successful recall (context cost matters).
    #[tokio::test(flavor = "current_thread")]
    async fn memory_recall_hit_returns_content_without_diagnostics() {
        let s = Scratch::new("mem-recall-hit");
        let _global = crate::memory::MemoryStore::scoped_test_global(s.0.join("global-memory"));
        let root = s.0.clone();
        let store = crate::memory::MemoryStore::workspace(&root);
        store.store(&entry("plain_key")).expect("seed");

        let ctx = project_ctx(&root, "work-recall-hit");
        let out = MemoryRecallTool
            .execute(serde_json::json!({ "key": "plain_key" }), &ctx)
            .await;

        assert!(!out.is_error, "{}", out.text);
        assert!(out.text.contains("body of plain_key"), "{}", out.text);
        assert!(
            !out.text.contains("Similar keys"),
            "a hit must carry no diagnostics"
        );
        assert!(
            !out.text.contains("entries)"),
            "a hit must carry no store report"
        );
    }

    /// `key_similarity` ranks a one-segment typo above an unrelated key. If this
    /// ever returns equal scores, the "similar keys" hint degrades to arbitrary
    /// order and stops being a correction signal.
    #[test]
    fn key_similarity_ranks_near_misses_above_unrelated_keys() {
        let target = "credential_affinity_retry";
        let near = key_similarity("credential_affinity_retrys", target);
        let far = key_similarity("scrollbar_unified_scheme", target);
        assert!(near > far, "near={} far={}", near, far);
        assert!(near > 0.5, "a one-char typo must score high: {}", near);
        assert_eq!(
            key_similarity("a", "completely_different"),
            0.0,
            "no shared bigram means no hint"
        );
        assert_eq!(
            key_similarity(target, target),
            1.0,
            "identical keys score 1.0"
        );
    }

    /// Every memory tool must use the centralized ToolContext entry point and
    /// reject disabled memory before resolving or reading a store.
    ///
    /// The guard reads this file via `include_str!`, so there is no path to get
    /// wrong and it cannot silently check a stale copy.
    #[test]
    fn every_memory_tool_uses_context_memory_entrypoint_and_guard() {
        let src = include_str!("mod.rs");

        /// The `execute` body of one tool impl, with comments stripped.
        ///
        /// Two details make this correct rather than accidentally passing:
        ///
        /// 1. The window ends at the **next** `impl Tool for`, not after a fixed
        ///    character count. A fixed window bleeds into the following tool, so
        ///    the assertion would be testing two tools at once and attributing
        ///    one's code to the other.
        /// 2. Comments are stripped before matching. The fix for this very bug
        ///    carries a comment naming `MemoryStore::global()` to explain what
        ///    changed — without stripping, that explanatory text trips the
        ///    negative assertion and the test fails while the code is correct.
        ///    (Stripping also prevents the opposite error: a call that exists
        ///    only inside a comment would satisfy a positive assertion.)
        fn execute_body(src: &str, tool: &str) -> String {
            let start = src
                .find(tool)
                .unwrap_or_else(|| panic!("{} not found in source", tool));
            let rest = &src[start + tool.len()..];
            // Bound at the next tool impl so the window is this tool alone.
            let end = rest.find("impl Tool for").unwrap_or(rest.len());
            let body = &rest[..end];
            strip_line_comments(body)
        }

        fn execute_body_starts_with_guard(body: &str) -> bool {
            let execute = body.find("async fn execute").expect("memory tool execute");
            let body = &body[execute..];
            let first = body
                .lines()
                .skip(1)
                .find(|line| !line.trim().is_empty())
                .unwrap_or_default();
            first.contains("if !ctx.memory_enabled()")
        }

        /// Remove `//` line comments, respecting string literals so a `"//"`
        /// inside a string does not swallow the rest of the file.
        fn strip_line_comments(src: &str) -> String {
            let mut out = String::with_capacity(src.len());
            let mut in_string = false;
            let mut escaped = false;
            let mut chars = src.chars().peekable();
            while let Some(c) = chars.next() {
                if in_string {
                    out.push(c);
                    if escaped {
                        escaped = false;
                    } else if c == '\\' {
                        escaped = true;
                    } else if c == '"' {
                        in_string = false;
                    }
                    continue;
                }
                match c {
                    '"' => {
                        in_string = true;
                        out.push(c);
                    }
                    '/' if chars.peek() == Some(&'/') => {
                        // Skip to end of line.
                        while let Some(n) = chars.next() {
                            if n == '\n' {
                                out.push(n);
                                break;
                            }
                        }
                    }
                    _ => out.push(c),
                }
            }
            out
        }

        for (tool, entrypoint) in [
            (
                "impl Tool for MemoryExtractTool",
                "ctx.memory_store_for_kind(kind)",
            ),
            ("impl Tool for MemorySearchTool", "ctx.memory_entries()"),
            ("impl Tool for MemoryRecallTool", "ctx.memory_get(key)"),
        ] {
            let body = execute_body(src, tool);
            assert!(
                body.contains(entrypoint),
                "{} must use {}; body was: {}",
                tool,
                entrypoint,
                &body[..body.len().min(500)]
            );
            assert!(
                !body.contains("MemoryStore::global()"),
                "{} must not bypass ToolContext with a direct global store",
                tool
            );
            assert!(
                body.contains("ctx.memory_enabled()"),
                "{} must honor the memoryEnabled switch",
                tool
            );
            assert!(
                execute_body_starts_with_guard(&body),
                "{} must guard before parsing args or resolving a memory store",
                tool
            );
        }
    }

    // ─── PowerShell transport (prepare_powershell) ───────────────────────────

    /// Decode the base64 payload of an `-EncodedCommand` argv back into the
    /// UTF-16LE string PowerShell will actually run.
    fn decode_encoded_command(argv: &[std::ffi::OsString]) -> String {
        use base64::Engine;
        let i = argv
            .iter()
            .position(|a| a == "-EncodedCommand")
            .expect("no -EncodedCommand in argv");
        let b64 = argv[i + 1].to_str().unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        let u16s: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16(&u16s).unwrap()
    }

    /// A short command must go the `-EncodedCommand` route: no file, no
    /// ExecutionPolicy dependency, exact `-Command` exit-code semantics.
    #[test]
    fn prepare_powershell_short_uses_encoded_command() {
        let command = "Get-Location";
        let p = prepare_powershell(command).unwrap();
        let argv_str: Vec<String> = p
            .argv
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(argv_str[0], "powershell");
        assert!(
            argv_str.contains(&"-NoProfile".to_string()),
            "{:?}",
            argv_str
        );
        assert!(
            argv_str.contains(&"-NonInteractive".to_string()),
            "{:?}",
            argv_str
        );
        assert!(
            !argv_str.contains(&"-Command".to_string()),
            "must not use -Command: {:?}",
            argv_str
        );
        assert!(
            p.temp_script.is_none(),
            "encoded path must not touch the disk"
        );

        let full = decode_encoded_command(&p.argv);
        assert!(
            full.starts_with(POWERSHELL_PREAMBLE),
            "preamble missing: {:?}",
            &full[..40]
        );
        assert!(
            full.ends_with(command),
            "command not appended verbatim: {:?}",
            full
        );
    }

    /// Over-long commands fall back to a BOM-prefixed .ps1 with policy bypass.
    #[test]
    fn prepare_powershell_long_falls_back_to_ps1() {
        // Each char is 2 UTF-16 bytes -> base64 grows ~2.7x per char, so 40k
        // chars is far past MAX_ENCODED_COMMAND_CHARS.
        let command = "a".repeat(40_000);
        let p = prepare_powershell(&command).unwrap();
        let argv_str: Vec<String> = p
            .argv
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(
            argv_str.iter().any(|a| a == "-File"),
            "{:?}",
            &argv_str[..4]
        );
        assert!(
            argv_str.iter().any(|a| a == "-ExecutionPolicy"),
            "{:?}",
            argv_str
        );
        assert!(argv_str.iter().any(|a| a == "Bypass"), "{:?}", argv_str);
        assert!(
            !argv_str.iter().any(|a| a == "-EncodedCommand"),
            "{:?}",
            argv_str
        );

        let script = p
            .temp_script
            .clone()
            .expect("long path must write a script");
        assert!(script.exists(), "script not written: {:?}", script);
        let bytes = std::fs::read(&script).unwrap();
        assert_eq!(
            &bytes[..3],
            &[0xEF, 0xBB, 0xBF],
            "PS 5.1 needs the UTF-8 BOM"
        );
        assert!(String::from_utf8_lossy(&bytes[3..]).ends_with(&command));
        // Java's createTempScript path is absolute; -File resolves against the
        // child's cwd, so an absolute path is a hard requirement.
        assert!(script.is_absolute(), "{:?}", script);

        let _ = std::fs::remove_file(&script);
        assert!(!script.exists());
    }

    /// The preamble is what normalizes encoding; it must prefix every payload.
    #[test]
    fn prepare_powershell_preamble_is_prepended() {
        let p = prepare_powershell("Write-Output $env:TEMP").unwrap();
        let full = decode_encoded_command(&p.argv);
        assert!(full.starts_with(POWERSHELL_PREAMBLE));
        // Sanity on the preamble itself: these are the four decision points the
        // Java javadoc enumerates, any of them missing reintroduces a class of
        // garbling that no decoder downstream can repair.
        for want in [
            "$OutputEncoding = New-Object System.Text.UTF8Encoding $false",
            "[Console]::OutputEncoding",
            "[Console]::InputEncoding",
            "$PSDefaultParameterValues",
            "Get-Content",
            "Out-File",
        ] {
            assert!(
                POWERSHELL_PREAMBLE.contains(want),
                "preamble missing {want}"
            );
        }
    }

    /// Non-ASCII must survive the round trip: this is one of the two defects the
    /// transport change exists to fix (the old path lost characters).
    #[test]
    fn prepare_powershell_preserves_non_ascii() {
        let command = "Write-Output \"中文 — émoji 😀\"";
        let p = prepare_powershell(command).unwrap();
        let full = decode_encoded_command(&p.argv);
        assert!(full.ends_with(command), "got: {:?}", full);
    }

    /// The guard must delete the script exactly once and tolerate an empty one
    /// (the -EncodedCommand path has no file to clean).
    #[test]
    fn temp_script_guard_removes_the_file() {
        let dir = std::env::temp_dir().join(format!("gwork-guard-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("dropped.ps1");
        std::fs::write(&f, "x").unwrap();
        {
            let _g = TempScriptGuard(Some(f.clone()));
            assert!(f.exists(), "guard must not delete eagerly");
        }
        assert!(!f.exists(), "guard did not delete");
        drop(TempScriptGuard(None)); // no-op, must not panic
        drop(TempScriptGuard(Some(dir.join("never-existed.ps1")))); // tolerate
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The items the server reuses must be crate-visible, otherwise
    /// execute_approved_command could not build the same transport.
    #[test]
    fn prepared_ps_fields_are_reachable_from_server() {
        let p = prepare_powershell("Get-Date").unwrap();
        let _argv: &[std::ffi::OsString] = &p.argv;
        let _temp: Option<std::path::PathBuf> = p.temp_script;
        let _g = TempScriptGuard(_temp);
    }

    // ─── Shell selection (Git Bash primary, PowerShell fallback) ─────────────
    //
    // The user-facing guarantee: a Windows box WITHOUT Git Bash must still get a
    // working shell (PowerShell), and the WSL launcher must never be mistaken for
    // Git Bash. These pin the probe, the wrapper, and the cwd round-trip.

    #[test]
    fn wsl_launcher_is_never_git_bash() {
        assert!(is_wsl_bash(Path::new("C:\\Windows\\System32\\bash.exe")));
        assert!(is_wsl_bash(Path::new("C:\\Windows\\SysWOW64\\bash.exe")));
        assert!(is_wsl_bash(Path::new("c:\\windows\\system32\\bash.exe"))); // case-insensitive
        assert!(!is_wsl_bash(Path::new(
            "C:\\Program Files\\Git\\bin\\bash.exe"
        )));
        assert!(!is_wsl_bash(Path::new("/usr/bin/bash")));
    }

    /// 2026-12 real-machine incident: the user's machine had WSL installed
    /// (docker-desktop as default distro) and the shell tool died with
    /// `WSL Relay: execvpe(/bin/bash) failed` — i.e. the launcher at
    /// `System32\bash.exe` was being executed as if it were Git Bash, and its
    /// exit-1 failure shape is NOT covered by the run-time fallback (the
    /// process starts and exits; only the no-start shape is detected). The
    /// probe must refuse the launcher at BOTH layers: the candidate filter
    /// (`retain(!is_wsl_bash)`) and the spawn guard (this test).
    #[test]
    fn probe_never_spawns_the_wsl_launcher() {
        // Layer 1: candidate filter must exist and reference is_wsl_bash.
        let src = include_str!("mod.rs");
        let anchor = String::from("candidates.retain(|p| !is_wsl_b") + "ash(p));";
        assert!(
            src.contains(&anchor),
            "git_bash_exe must filter out the WSL launcher before probing"
        );
        // Layer 2: git_bash_is_runnable must refuse the launcher outright —
        // even if it is handed System32\bash.exe directly (which exists on
        // this box), it must return false without spawning it.
        let launcher = Path::new("C:\\Windows\\System32\\bash.exe");
        if launcher.is_file() {
            assert!(
                !git_bash_is_runnable(launcher),
                "the WSL launcher must never be probed as Git Bash"
            );
        }
        // The spawn guard is present (source anchor,拼接防 include_str 自匹配).
        // Anchors must survive CRLF checkouts: match each statement separately
        // (no literal may embed a newline), and require the guard statement to
        // appear BEFORE the first spawn of the candidate (line-order check).
        let guard_if = String::from("if is_wsl_bash(exe) {");
        let guard_ret = String::from("return false;");
        let spawn_anchor = String::from("Command::new(exe)");
        let gi = src.find(&guard_if).expect("guard if");
        let gr = src.find(&guard_ret).expect("guard return");
        let sp = src.find(&spawn_anchor).expect("spawn");
        assert!(
            gi < gr && gr < sp,
            "git_bash_is_runnable must guard against the launcher before spawning"
        );
    }

    #[test]
    fn shell_kind_matches_platform_and_probe() {
        let kind = shell_kind();
        if cfg!(windows) {
            // The hard requirement: no Git Bash -> PowerShell, never a broken spawn.
            if git_bash_exe().is_none() {
                assert_eq!(kind, ShellKind::PowerShell);
            } else {
                assert_eq!(kind, ShellKind::GitBash);
            }
            assert_ne!(kind, ShellKind::Sh);
        } else {
            assert_eq!(kind, ShellKind::Sh);
        }
    }

    #[test]
    fn prepare_shell_argv_matches_kind() {
        let start = std::env::temp_dir();
        let p = prepare_shell("echo hi", &start).unwrap();
        assert!(!p.argv.is_empty());
        // Every branch must now capture the working directory: a fallback that
        // silently dropped `cd` continuity would make "Git Bash broke" cost a
        // capability, not just a dialect.
        assert!(p.cwd_file.is_some(), "all shells must persist cwd");
        match shell_kind() {
            ShellKind::PowerShell => {
                let exe = p.argv[0].to_string_lossy().to_lowercase();
                assert!(exe.contains("powershell"), "got {exe}");
            }
            ShellKind::GitBash | ShellKind::Sh => {
                assert_eq!(p.argv[1].to_string_lossy(), "-c");
                let script = p.argv[2].to_string_lossy();
                assert!(script.contains("echo hi"));
                assert!(script.contains("pwd -P"));
            }
        }
    }

    /// The PowerShell wrapper must preserve the command's exit code and write a
    /// readable capture path.
    ///
    /// The ordering is the whole point, and the obvious version is wrong:
    /// `$ec = $LASTEXITCODE; $ok = $?` reads `$?` AFTER an assignment has already
    /// clobbered it, so it is always `True` and every failing cmdlet was reported
    /// as success (measured: `Get-Item Z:\missing` exited 0 through the wrapper,
    /// 1 without it). `$?` must be the first statement after the command.
    #[test]
    fn powershell_wrapper_captures_cwd_and_exit_code() {
        let wrapped = wrap_powershell_cwd(
            "Get-Item x",
            Path::new("C:\\some dir\\proj"),
            Path::new("C:\\tmp\\cwd capture"),
        );
        // Paths are single-quoted, so a space in them cannot split the argument.
        assert!(wrapped.contains("'C:\\some dir\\proj'"), "{wrapped}");
        assert!(wrapped.contains("'C:\\tmp\\cwd capture'"), "{wrapped}");
        // `$?` must be read by its own statement, immediately after the command
        // and BEFORE any assignment that would reset it.
        let cmd_at = wrapped.find("Get-Item x").unwrap();
        let ok_at = wrapped.find("$__gwork_ok = $?").unwrap();
        let ec_at = wrapped.find("$__gwork_ec = $LASTEXITCODE").unwrap();
        let out_file = wrapped.find("Out-File").unwrap();
        assert!(
            cmd_at < ok_at,
            "$? must be read right after the command: {wrapped}"
        );
        assert!(
            ok_at < ec_at,
            "$? must be read BEFORE $LASTEXITCODE is assigned: {wrapped}"
        );
        assert!(
            ec_at < out_file,
            "both must be read before Out-File clobbers them"
        );
        // The broken one-statement form must never come back.
        assert!(
            !wrapped.contains("$LASTEXITCODE; $__gwork_ok = $?"),
            "one-statement capture is the defect: {wrapped}"
        );
        // UTF-8 explicitly: 5.1's Out-File default is UTF-16LE, which the reader
        // would mis-parse as a path.
        assert!(wrapped.contains("-Encoding UTF8"), "{wrapped}");
        assert!(
            wrapped.trim_end().ends_with("exit $__gwork_ec"),
            "{wrapped}"
        );
        // A failing cmdlet leaves $LASTEXITCODE at 0, so $? must force non-zero.
        assert!(wrapped.contains("-not $__gwork_ok"), "{wrapped}");
    }

    /// End-to-end proof of the exit-code fix, through the real PowerShell.
    ///
    /// Without a live PowerShell this cannot run (and must not pretend to), so it
    /// is `#[ignore]`d rather than silently passing on Linux/macOS.
    #[test]
    #[cfg_attr(not(windows), ignore = "requires Windows PowerShell")]
    fn powershell_wrapper_reports_a_failing_cmdlet_as_failure() {
        let f = std::env::temp_dir().join(format!("gwork-ps-ec-{}.txt", uuid::Uuid::new_v4()));
        let wrapped = wrap_powershell_cwd(
            "Get-Item Z:\\definitely-missing-xyz",
            &std::env::temp_dir(),
            &f,
        );
        let p = prepare_powershell(&wrapped).unwrap();
        let out = std::process::Command::new(&p.argv[0])
            .args(&p.argv[1..])
            .output();
        let _ = std::fs::remove_file(&f);
        let Ok(out) = out else { return }; // no powershell on PATH: nothing to prove
        assert_eq!(
            out.status.code(),
            Some(1),
            "a failing cmdlet must not report success: stderr={}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// The capture file is written by 5.1 with a UTF-8 BOM, and `str::trim()`
    /// does not remove `U+FEFF` — so a naive read turned every PowerShell `cd`
    /// into `is_dir() == false` and discarded it silently.
    #[tokio::test]
    async fn persist_cwd_strips_the_utf8_bom() {
        let base = std::env::temp_dir().join(format!("gwork-bom-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let sess = format!("bom-{}", uuid::Uuid::new_v4());
        let cap = base.join("cap");
        // Exactly what `Out-File -Encoding UTF8` produces: BOM + path + newline.
        let mut bytes = vec![0xEFu8, 0xBB, 0xBF];
        bytes.extend_from_slice(base.to_string_lossy().as_bytes());
        bytes.push(b'\n');
        std::fs::write(&cap, &bytes).unwrap();

        persist_cwd(&sess, Some(cap)).await;
        assert_eq!(
            start_cwd(&sess, Path::new("Z:\\nowhere")).await,
            base,
            "a BOM-prefixed capture must still resolve to the directory"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn powershell_wrapper_survives_a_deleted_start_dir() {
        // A vanished cwd must not abort the command: the wrapper's
        // Set-Location has to be non-fatal, exactly like the POSIX `2>/dev/null`.
        let wrapped = wrap_powershell_cwd("cmd", Path::new("C:\\gone"), Path::new("C:\\t\\f"));
        assert!(
            wrapped.contains("-ErrorAction SilentlyContinue"),
            "{wrapped}"
        );
    }

    // ─── Broken Git Bash must degrade, never disable the tool ───────────────
    //
    // The user-reported failure: on a machine whose Git Bash is damaged, the
    // shell tool became unusable as a whole. These pin both halves of the fix —
    // a candidate that exists but cannot run is rejected by the probe, and a
    // probe result that goes stale mid-run falls back at spawn time.

    #[test]
    fn a_bash_that_cannot_execute_is_rejected() {
        // `is_file()` is true for every one of these, so a probe that only stats
        // the path would select it and then fail on every single command.
        let bogus = vec![
            PathBuf::from("Z:\\definitely\\missing\\bash.exe"),
            std::env::temp_dir().join("gwork-not-a-shell.exe"),
        ];
        for p in &bogus {
            assert!(
                !git_bash_is_runnable(p),
                "must reject unrunnable {}",
                p.display()
            );
        }
        // A file that exists but is not a shell at all: this is the shape a
        // damaged install leaves behind.
        let dir = std::env::temp_dir().join(format!("gwork-broken-bash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("bash.exe");
        std::fs::write(&fake, b"this is not a shell").unwrap();
        assert!(fake.is_file(), "precondition: the fake must exist on disk");
        assert!(
            !git_bash_is_runnable(&fake),
            "an unrunnable bash.exe must be rejected"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The registry lookup must answer on a machine whose Git lives outside every
    /// hard-coded standard location — this box installs to `D:\Apps\Git`, so all
    /// four `ProgramFiles`-style candidates miss and only `InstallPath` can find
    /// it. Asserted conditionally so the test stays meaningful on a box with no
    /// Git at all: there the lookup must simply return `None` without panicking.
    #[test]
    fn registry_install_path_resolves_a_non_standard_git_install() {
        let Some(install) = git_install_path_from_registry() else {
            // No Git for Windows registered here — nothing to resolve, and the
            // caller must fall through to the standard paths / PowerShell.
            assert!(git_install_path_from_registry().is_none());
            return;
        };
        let bash = install.join("bin").join("bash.exe");
        println!("registry InstallPath = {}", install.display());
        println!("  -> bash.exe exists = {}", bash.is_file());
        assert!(
            bash.is_file(),
            "InstallPath pointed at a directory with no bin\\bash.exe: {}",
            bash.display()
        );
        // And it must actually run — a registered but broken install is exactly
        // what the liveness probe exists to catch.
        assert!(
            git_bash_is_runnable(&bash),
            "registered bash.exe must be executable: {}",
            bash.display()
        );
        // It must never be the WSL launcher.
        assert!(
            !is_wsl_bash(&bash),
            "registry must not resolve to the WSL launcher"
        );
    }

    /// The WSL launcher must never be selectable. Asserted on the path classifier
    /// only — the old test also asserted `!git_bash_is_runnable(System32\bash.exe)`,
    /// which passed on this machine only because the file does not exist here; on
    /// a box WITH WSL installed the launcher runs fine and that assertion failed.
    #[test]
    fn probe_rejects_wsl_launcher_before_it_can_be_verified() {
        assert!(is_wsl_bash(Path::new("C:\\Windows\\System32\\bash.exe")));
        assert!(is_wsl_bash(Path::new("C:\\Windows\\SysWOW64\\bash.exe")));
        assert!(is_wsl_bash(Path::new("c:\\windows\\system32\\bash.exe")));
        assert!(!is_wsl_bash(Path::new(
            "C:\\Program Files\\Git\\bin\\bash.exe"
        )));
        assert!(!is_wsl_bash(Path::new("D:\\Apps\\Git\\bin\\bash.exe")));
    }

    /// The sentinel must be the wrapper's FIRST statement, so its absence proves
    /// the shell died before reaching the user's command. If it were written
    /// after the command, `exit 0` / `exec` / `set -e` would look like a dead
    /// shell — which is what demoted healthy Git Bash and re-ran commands.
    #[test]
    fn posix_wrapper_stamps_the_sentinel_before_the_command() {
        let sent = std::env::temp_dir().join("gwork-live-test");
        let wrapped = wrap_posix_cwd(
            "echo hi",
            Path::new("C:\\proj"),
            Path::new("C:\\tmp\\cap"),
            Some(&sent),
        );
        let probe_at = wrapped.find(SENTINEL_MARKER).unwrap();
        let cmd_at = wrapped.find("echo hi").unwrap();
        let cd_at = wrapped.find("cd ").unwrap();
        assert!(probe_at < cd_at, "sentinel must precede the cd: {wrapped}");
        assert!(
            probe_at < cmd_at,
            "sentinel must precede the command: {wrapped}"
        );
        // Without a sentinel the wrapper is byte-identical to the old form.
        let plain = wrap_posix_cwd(
            "echo hi",
            Path::new("C:\\proj"),
            Path::new("C:\\tmp\\cap"),
            None,
        );
        assert!(!plain.contains(SENTINEL_MARKER), "{plain}");
        assert!(plain.starts_with("cd "), "{plain}");
    }

    /// The detector consumes the sentinel and requires the marker, not mere
    /// existence — the file is pre-created empty by the kernel so that an
    /// unwritable temp dir cannot be mistaken for a dead shell (which would
    /// re-run an already-executed command).
    #[tokio::test]
    async fn sentinel_requires_the_marker_not_just_the_file() {
        let f = std::env::temp_dir().join(format!("gwork-live-{}", uuid::Uuid::new_v4()));
        std::fs::write(&f, b"").unwrap();
        assert!(
            !sentinel_ran(&Some(f.clone())).await,
            "empty pre-created file means not run"
        );
        assert!(!f.exists(), "the sentinel must be removed either way");

        let f2 = std::env::temp_dir().join(format!("gwork-live-{}", uuid::Uuid::new_v4()));
        std::fs::write(&f2, SENTINEL_MARKER.as_bytes()).unwrap();
        assert!(
            sentinel_ran(&Some(f2.clone())).await,
            "marker means the wrapper ran"
        );
        assert!(!f2.exists());

        assert!(!sentinel_ran(&None).await);
    }

    #[tokio::test]
    async fn spawn_failure_on_git_bash_still_returns_a_usable_result() {
        // Whatever shell this machine resolves, a command must produce a real
        // result — never the old "every call fails" behaviour. With a healthy
        // shell this is a plain success; the guarantee under test is that the
        // fallback path cannot degrade into a hard error.
        let s = Scratch::new("gitbash-fallback");
        let ctx = tool_ctx_for(&s.0);
        let out = BashTool
            .execute(
                json!({
                    "command": match shell_kind() {
                        ShellKind::PowerShell => "Write-Output 'FALLBACK-OK'",
                        _ => "echo FALLBACK-OK",
                    }
                }),
                &ctx,
            )
            .await;
        assert!(
            out.text.contains("FALLBACK-OK"),
            "shell tool must stay usable: {}",
            out.text
        );
        assert!(
            !out.text.contains("Both shells failed"),
            "no double-failure may be reported on a healthy shell: {}",
            out.text
        );
    }

    #[test]
    fn posix_wrapper_preserves_exit_code_and_quotes_paths() {
        let start = Path::new("C:\\some dir\\proj");
        let file = Path::new("C:\\tmp\\cwd capture");
        let wrapped = wrap_posix_cwd("cd sub && ls", start, file, None);
        // Backslashes become POSIX separators; spaces are single-quoted. The
        // replace happens regardless of host, so this holds on Unix too.
        assert!(wrapped.contains("'C:/some dir/proj'"), "{wrapped}");
        assert!(wrapped.contains("'C:/tmp/cwd capture'"), "{wrapped}");
        // The command runs, then its exit code is captured and re-raised.
        assert!(wrapped.contains("cd sub && ls"));
        assert!(wrapped.contains("__gwork_ec=$?"));
        assert!(wrapped.contains("exit $__gwork_ec"));
        // pwd capture happens AFTER the command, so a `cd` inside it is recorded.
        let cmd_at = wrapped.find("cd sub && ls").unwrap();
        let pwd_at = wrapped.find("pwd -P").unwrap();
        assert!(cmd_at < pwd_at);
    }

    #[tokio::test]
    async fn cwd_round_trips_and_isolates_sessions() {
        let base = std::env::temp_dir().join(format!("gwork-cwd-test-{}", uuid::Uuid::new_v4()));
        let dir_a = base.join("a");
        std::fs::create_dir_all(&dir_a).unwrap();
        let workspace = base.clone();

        let sess_a = format!("cwd-a-{}", uuid::Uuid::new_v4());
        let sess_b = format!("cwd-b-{}", uuid::Uuid::new_v4());

        // No persisted cwd yet -> workspace.
        assert_eq!(start_cwd(&sess_a, &workspace).await, workspace);

        // Simulate a capture file written by the wrapper for session A.
        let cap_a = base.join("cap-a");
        std::fs::write(&cap_a, dir_a.to_string_lossy().as_bytes()).unwrap();
        persist_cwd(&sess_a, Some(cap_a.clone())).await;
        assert!(!cap_a.exists(), "capture file must be removed after read");
        assert_eq!(start_cwd(&sess_a, &workspace).await, dir_a);

        // Session B is unaffected by A's cwd.
        assert_eq!(start_cwd(&sess_b, &workspace).await, workspace);

        // A non-directory capture must NOT clobber the previous value.
        let cap_bad = base.join("cap-bad");
        std::fs::write(
            &cap_bad,
            base.join("does-not-exist").to_string_lossy().as_bytes(),
        )
        .unwrap();
        persist_cwd(&sess_a, Some(cap_bad)).await;
        assert_eq!(start_cwd(&sess_a, &workspace).await, dir_a);

        // A missing capture file (pwd failed) leaves the previous value untouched.
        persist_cwd(&sess_a, Some(base.join("never-written"))).await;
        assert_eq!(start_cwd(&sess_a, &workspace).await, dir_a);

        // None (PowerShell fallback) is a no-op.
        persist_cwd(&sess_a, None).await;
        assert_eq!(start_cwd(&sess_a, &workspace).await, dir_a);

        let _ = std::fs::remove_dir_all(&base);
    }

    // ─── todowrite / todoread contract tests ─────────────────────────────────────
    //
    // End-to-end guards for the checklist defect these tools used to ship: a
    // JSON-envelope argument was written verbatim, so TODO.md became one long line;
    // `/web/chat/todos` then parsed 0 items, the panel's task chip blinked out, and
    // the tool answered "[继续] 还有未完成事项" — an instruction the model could never
    // satisfy, so the run worked until it hit max_turns.
    //
    // These exercise the real tool bodies rather than only `crate::todo`: every one
    // of those failures lived in the wiring, not in the parser.

    /// Scratch session directory. `ToolContext::todo_file()` resolves into it,
    /// matching how the kernel routes TODO.md per session.
    struct TodoScratch(ToolContext, PathBuf);

    impl TodoScratch {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().format_todo_dir(tag);
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let ctx = ToolContext {
                access_override: None,
                workspace: dir.clone(),
                session_dir: Some(dir.clone()),
                root_session_dir: None,
                session_id: "work-todo-test".into(),
                tool_call_id: "call-test".into(),
                run_id: "run-test".into(),
                frame_tx: None,
                access_mode: "full".into(),
                cancel: tokio_util::sync::CancellationToken::new(),
                hitl_approved: true,
                change_ledger: None,
                gate: None,
                subagent_depth: 0,
                root_session_id: "work-todo-test".into(),
                thinking: None,
                context_length: 0,
                model: Default::default(),
                settings: Default::default(),
                bash_exempt_dirs: Vec::new(),
                resume_calibration: false,
            };
            Self(ctx, dir)
        }

        fn todo_path(&self) -> PathBuf {
            // Through the same helper the tools use, so a change to where the
            // checklist lives cannot silently split writer and reader again.
            self.0.todo_file()
        }

        fn saved(&self) -> String {
            std::fs::read_to_string(self.todo_path()).unwrap_or_default()
        }
    }

    impl Drop for TodoScratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.1);
        }
    }

    trait TempDirExt {
        fn format_todo_dir(&self, tag: &str) -> PathBuf;
    }
    impl TempDirExt for PathBuf {
        fn format_todo_dir(&self, tag: &str) -> PathBuf {
            self.join(format!(
                "gwork-todo-{}-{}-{}",
                tag,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.subsec_nanos())
                    .unwrap_or(0)
            ))
        }
    }

    async fn write_todos(s: &TodoScratch, todos: serde_json::Value) -> String {
        TodoWriteTool
            .execute(json!({ "todos": todos }), &s.0)
            .await
            .text
    }

    /// The JSON envelope found in 26 of 405 real TODO.md files: repaired before
    /// it reaches disk, so the panel and the footer see the true item count.
    #[tokio::test]
    async fn todowrite_repairs_a_json_envelope_before_writing() {
        let s = TodoScratch::new("envelope");
        let dirty = "[{\"todos\": \"- [x] 现场取证\\n- [ ] 代码取证\"}]";
        let result = write_todos(&s, serde_json::json!(dirty)).await;

        let saved = s.saved();
        assert_eq!(2, crate::todo::count_checkbox_lines(&saved), "{saved}");
        assert!(saved.contains('\n'), "still one line: {saved}");
        assert!(
            !saved.contains("\"todos\""),
            "envelope left behind: {saved}"
        );
        assert!(result.contains("total: 2"), "{result}");
        assert!(!result.contains("[Format Warning]"), "{result}");
    }

    /// The exact defect: an argument with no recognisable task line must not be
    /// answered with "[继续]", which the old code did anyway.
    #[tokio::test]
    async fn todowrite_reports_a_format_warning_instead_of_a_false_continue() {
        let s = TodoScratch::new("warn");
        let result = write_todos(&s, serde_json::json!("随便一句话，没有任务行")).await;

        assert!(result.contains("[Format Warning]"), "{result}");
        assert!(result.contains("progress tally is 0"), "{result}");
        assert!(!s.todo_path().exists());
        assert!(
            !result.contains("[Continue]"),
            "unsatisfiable push is back: {result}"
        );
        assert!(!result.contains("[Done]"), "{result}");
    }

    /// An empty argument used to truncate TODO.md and still report success:
    /// list destroyed, progress zeroed, no warning. The file must be untouched.
    #[tokio::test]
    async fn todowrite_refuses_to_destroy_the_list_with_an_empty_argument() {
        let s = TodoScratch::new("empty");
        let keep = "- [ ] 原有任务\n";
        std::fs::write(s.todo_path(), keep).unwrap();

        for blank in ["", "   \n  "] {
            let result = write_todos(&s, serde_json::json!(blank)).await;
            assert!(result.contains("TODO not saved"), "{result}");
            assert!(result.contains("[Format Warning]"), "{result}");
            assert_eq!(keep, s.saved(), "list clobbered by {:?}", blank);
        }
    }

    /// A missing `todos` key took the `unwrap_or_default()` path, so an argument
    /// glitch alone could erase a checklist.
    #[tokio::test]
    async fn todowrite_treats_a_missing_argument_as_empty() {
        let s = TodoScratch::new("missing");
        std::fs::write(s.todo_path(), "- [ ] 保留\n").unwrap();

        let out = TodoWriteTool.execute(json!({}), &s.0).await;
        assert!(out.text.contains("TODO not saved"), "{}", out.text);
        assert!(out.is_error, "an invalid argument must not read as success");
        assert_eq!("- [ ] 保留\n", s.saved());
    }

    /// Normalisation must never rewrite work that is already correct.
    #[tokio::test]
    async fn todowrite_leaves_a_correct_checklist_untouched() {
        let s = TodoScratch::new("clean");
        let ok = "## 阶段\n- [x] 已完成\n- [/] 进行中\n- [ ] 待办\n";
        let result = write_todos(&s, serde_json::json!(ok)).await;

        assert_eq!(ok, s.saved());
        assert!(result.contains("total: 3"), "{result}");
        assert!(
            result.contains("[Continue] 2 item(s) still unfinished"),
            "{result}"
        );
        assert!(result.contains("[Next] 进行中"), "{result}");
    }

    /// Literal `\r\n` sequences collapse into real lines the panel can read.
    #[tokio::test]
    async fn todowrite_repairs_literal_crlf_sequences() {
        let s = TodoScratch::new("crlf");
        let result = write_todos(&s, serde_json::json!("- [x] A\\r\\n- [ ] B")).await;

        let saved = s.saved();
        assert!(!saved.contains("\\n"), "literal newline survived: {saved}");
        assert_eq!(2, crate::todo::count_checkbox_lines(&saved), "{saved}");
        assert!(result.contains("total: 2"), "{result}");
    }

    /// The primary contract: a JSON array of item objects writes straight
    /// through to Markdown, statuses mapped, groups emitted as headings.
    #[tokio::test]
    async fn todowrite_accepts_a_json_array_argument() {
        let s = TodoScratch::new("array");
        let result = write_todos(
            &s,
            json!([
                {"content": "现场取证", "status": "done"},
                {"content": "代码取证", "status": "in_progress", "header": "取证"},
                {"content": "补测试", "status": "pending"}
            ]),
        )
        .await;

        let saved = s.saved();
        assert_eq!(3, crate::todo::count_checkbox_lines(&saved), "{saved}");
        assert!(saved.contains("## 取证"), "{saved}");
        assert!(saved.contains("- [x] 现场取证"), "{saved}");
        assert!(saved.contains("- [/] 代码取证"), "{saved}");
        assert!(result.contains("total: 3"), "{result}");
        assert!(!result.contains("[Format Warning]"), "{result}");
    }

    /// The screenshot defect end to end: a degenerate envelope whose items are
    /// placeholders must not yield an invented task row, and the progress note
    /// it carries must survive.
    #[tokio::test]
    async fn todowrite_rejects_placeholder_only_input_without_overwriting() {
        let s = TodoScratch::new("placeholder");
        let keep = "- [ ] old task
";
        std::fs::write(s.todo_path(), keep).unwrap();
        let result = write_todos(
            &s,
            json!([{"todos_note": "承接自审：已完成 6 项，继续剩余 5 项", "content": "placeholder", "id": "x"}]),
        )
        .await;

        assert!(result.contains("TODO not saved"), "{result}");
        assert_eq!(s.saved(), keep);
    }

    /// A checkbox with no text is a row the panel cannot render. A list made
    /// only of those used to replace a real checklist and answer "[Done]", so it
    /// must be refused with an explanation and leave the file alone.
    #[tokio::test]
    async fn todowrite_rejects_textless_rows_without_overwriting() {
        let s = TodoScratch::new("textless");
        let keep = "- [ ] old task\n";
        std::fs::write(s.todo_path(), keep).unwrap();

        for arg in ["- [x]", "- [ ]\n- [/]\n"] {
            let out = TodoWriteTool.execute(json!({ "todos": arg }), &s.0).await;
            assert!(out.is_error, "must not read as success: {}", out.text);
            assert!(out.text.contains("TODO not saved"), "{}", out.text);
            assert!(out.text.contains("no task text"), "{}", out.text);
            assert!(!out.text.contains("[Done]"), "{}", out.text);
            assert_eq!(keep, s.saved(), "list clobbered by {arg:?}");
        }
    }

    /// Mixed input keeps every real row, drops the textless ones and says so —
    /// the model must be able to tell a cleaned-up list from the bytes it sent.
    #[tokio::test]
    async fn todowrite_drops_textless_rows_and_reports_it() {
        let s = TodoScratch::new("textless-mixed");
        let result = write_todos(&s, serde_json::json!("- [ ] real\n- [x]\n- [/] next")).await;

        assert_eq!("- [ ] real\n- [/] next\n", s.saved());
        assert!(
            result.contains("1 textless task row(s) dropped"),
            "{result}"
        );
        assert!(result.contains("total: 2"), "{result}");
    }

    /// Read-side self-healing: a checklist stored as a JSON envelope by an
    /// older kernel is repaired in place, so the model and the panel see the
    /// same real list instead of "empty".
    #[tokio::test]
    async fn todoread_heals_a_stored_json_envelope_in_place() {
        let s = TodoScratch::new("heal");
        std::fs::write(
            s.todo_path(),
            r#"[{"content": "读取源码", "status": "done"}, {"content": "补测试", "status": "pending"}]"#,
        )
        .unwrap();

        let out = TodoReadTool.execute(json!({}), &s.0).await;
        assert!(out.text.contains("[Progress] total: 2"), "{}", out.text);
        assert!(out.text.contains("- [x] 读取源码"), "{}", out.text);
        let saved = s.saved();
        assert_eq!(2, crate::todo::count_checkbox_lines(&saved), "{saved}");
    }

    /// `todoread` carries the same footer as `todowrite`: the model decides
    /// whether it may stop from that footer, so the two must not disagree.
    #[tokio::test]
    async fn todoread_appends_the_progress_footer() {
        let s = TodoScratch::new("read");
        std::fs::write(s.todo_path(), "- [x] A\n- [ ] B\n").unwrap();

        let out = TodoReadTool.execute(json!({}), &s.0).await;
        assert!(out.text.contains("[Progress] total: 2"), "{}", out.text);
        assert!(out.text.contains("[Continue]"), "{}", out.text);
        assert!(out.text.contains("- [ ] B"), "{}", out.text);
    }

    /// No checklist yet is a normal state, not a failure.
    #[tokio::test]
    async fn todoread_reports_storage_errors() {
        let s = TodoScratch::new("read-error");
        std::fs::create_dir(s.todo_path()).unwrap();
        let out = TodoReadTool.execute(json!({}), &s.0).await;
        assert!(out.is_error);
        assert!(out.text.starts_with("Failed to read TODO:"));
    }

    #[tokio::test]
    async fn todoread_on_a_missing_file_is_not_an_error() {
        let s = TodoScratch::new("noread");
        let out = TodoReadTool.execute(json!({}), &s.0).await;
        assert!(!out.is_error);
        assert!(out.text.contains("todowrite"), "{}", out.text);
    }

    /// Upstream cause of the malformed files: a model never told the line syntax
    /// reproduces the JSON shape it has seen everywhere else.
    #[test]
    fn todowrite_parameter_description_states_the_format_contract() {
        let desc = TodoWriteTool.parameters_schema()["properties"]["todos"]["description"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        assert!(desc.contains("[ ]") && desc.contains("[x]"), "{desc}");
        assert!(desc.to_lowercase().contains("markdown"), "{desc}");
        assert!(desc.contains("JSON"), "envelope not discouraged: {desc}");
    }

    /// Both system prompts must carry the guide; a model running the other
    /// locale would otherwise never see the rules.
    #[test]
    fn system_prompts_carry_the_planning_guide() {
        let en = crate::react::prompt::build_system_prompt(
            &crate::config::Settings::default(),
            "/tmp/ws",
            true,
        );
        // The prompt is English for every locale now; the guide must be there
        // regardless of the user's language choice.
        let mut cn_settings = crate::config::Settings::default();
        cn_settings.general.locale = "zh-CN".into();
        let cn = crate::react::prompt::build_system_prompt(&cn_settings, "/tmp/ws", true);

        assert!(en.contains("Task Planning Guide"), "EN guide missing");
        assert!(
            cn.contains("Task Planning Guide"),
            "guide missing for a zh-CN user"
        );
        assert!(
            !cn.contains("任务规划指南"),
            "the Chinese guide must be gone"
        );
        // The format contract is the whole point.
        assert!(en.contains("[ ]") && cn.contains("[ ]"));
    }

    // ─── 契约 §1.4：ask_user 可渲染校验（非法不挂起）─────────────────────────

    fn ask_ctx() -> ToolContext {
        let dir = std::env::temp_dir().join(format!("gwork-ask-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        ToolContext {
            access_override: None,
            workspace: dir.clone(),
            session_dir: Some(dir),
            root_session_dir: None,
            session_id: "work-ask-test".into(),
            tool_call_id: "call-ask-1".into(),
            run_id: "run-ask-test".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-ask-test".into(),
            thinking: None,
            context_length: 0,
            model: std::sync::Arc::new(crate::config::ModelConfig::default()),
            settings: std::sync::Arc::new(crate::config::Settings::default()),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        }
    }

    /// 合法 questions → 挂起（发 question 帧的语义由 suspend 标记承载）。
    #[tokio::test]
    async fn ask_user_valid_questions_suspend() {
        let args = json!({"questions":[{"header":"选哪个方案？","options":[{"label":"A"},{"label":"B"}]}]});
        let out = AskUserTool.execute(args, &ask_ctx()).await;
        assert!(out.suspend.is_some(), "valid questions must suspend");
        assert!(!out.is_error);
    }

    /// 契约 §1.4：非法 questions 不挂起、返回错误 ToolOutput，文案给正确形态与退路。
    #[tokio::test]
    async fn ask_user_invalid_questions_do_not_suspend() {
        let ctx = ask_ctx();
        for bad in [
            json!({}),                                          // 缺 questions
            json!({"questions":[]}),                            // 空数组
            json!({"questions":[{"header":"   "}]}),            // header 全空白
            json!({"questions":[{"options":[{"label":"A"}]}]}), // 无 header
            json!({"questions":"not-an-array"}),                // 类型错
        ] {
            let out = AskUserTool.execute(bad.clone(), &ctx).await;
            assert!(out.suspend.is_none(), "must NOT suspend on {bad}");
            assert!(out.is_error, "must be an error on {bad}");
            assert!(
                out.text.contains("did not suspend"),
                "must say not suspended: {}",
                out.text
            );
            assert!(
                out.text.contains("questions"),
                "must give the correct shape: {}",
                out.text
            );
        }
    }

    /// 契约 §1.4：超长 header/label 不拦（Qwen PR#7063 教训：硬拒会让弹层整个不出现）。
    #[tokio::test]
    async fn ask_user_overlong_header_is_not_rejected() {
        let long = "方".repeat(500);
        let args = json!({"questions":[{"header":long,"options":[{"label":"A"}]}]});
        let out = AskUserTool.execute(args, &ask_ctx()).await;
        assert!(
            out.suspend.is_some(),
            "overlong header must still suspend (soft guidance only)"
        );
        assert!(!out.is_error);
    }

    /// 可渲染判据的纯函数边界：至少一条 header 非空白即可。
    #[test]
    fn has_renderable_question_boundaries() {
        assert!(has_renderable_question(
            &json!({"questions":[{"header":"Q1"},{"header":"  "}]})
        ));
        assert!(!has_renderable_question(
            &json!({"questions":[{"header":""},{"header":"\t"}]})
        ));
        assert!(!has_renderable_question(&json!({"questions":null})));
        assert!(!has_renderable_question(&json!({})));
    }

    /// 契约 §1.1：description 逐字采用 CN 主文案；schema 含 multiSelect 可选布尔。
    #[test]
    fn ask_user_description_and_schema_match_contract() {
        let desc = AskUserTool.description();
        assert!(
            desc.contains("Ask the user a structured question"),
            "{desc}"
        );
        assert!(desc.contains("[Must use]"), "{desc}");
        assert!(desc.contains("multiSelect=true"), "{desc}");
        let schema = AskUserTool.parameters_schema();
        let ms = &schema["properties"]["questions"]["items"]["properties"]["multiSelect"];
        assert_eq!(
            ms["type"], "boolean",
            "multiSelect must be an optional boolean: {schema}"
        );
        // 可选：不在 required 里。
        let required = schema["properties"]["questions"]["items"]["required"]
            .as_array()
            .unwrap();
        assert!(!required.iter().any(|r| r == "multiSelect"));
    }

    // ─── 契约 §4：complete_task 工具 ─────────────────────────────────────────

    /// execute 返回 ok(summary)；空 summary 报错不结束。
    #[tokio::test]
    async fn complete_task_returns_ok_summary_and_rejects_empty() {
        let ctx = ask_ctx();
        let out = CompleteTaskTool
            .execute(json!({"summary":"## 完成\n改好了。"}), &ctx)
            .await;
        assert!(!out.is_error);
        assert_eq!(out.text, "## 完成\n改好了。");
        assert!(out.suspend.is_none());
        for bad in [json!({}), json!({"summary":""}), json!({"summary":"   "})] {
            let out = CompleteTaskTool.execute(bad.clone(), &ctx).await;
            assert!(out.is_error, "empty summary must error: {bad}");
        }
    }

    /// 契约 §4.1：name/description/schema 逐字。
    #[test]
    fn complete_task_definition_matches_contract() {
        assert_eq!(CompleteTaskTool.name(), "complete_task");
        let desc = CompleteTaskTool.description();
        assert!(
            desc.contains("Submit the final user-facing summary"),
            "{desc}"
        );
        assert!(desc.contains("summary IS the final answer"), "{desc}");
        let schema = CompleteTaskTool.parameters_schema();
        assert_eq!(schema["properties"]["summary"]["type"], "string");
        assert_eq!(
            schema["properties"]["summary"]["description"],
            "The full final answer (Markdown)"
        );
        assert_eq!(schema["required"], json!(["summary"]));
    }

    /// 契约 §4.1：complete_task 注册进主代理默认 registry（子代理排除由
    /// agents/mod.rs 的展开通配守护，见那边的测试）。
    #[test]
    fn complete_task_is_registered_for_the_main_agent() {
        let reg = crate::tools::ToolRegistry::default_registry();
        let defs = reg.definitions(&crate::config::PermissionSettings::default(), None);
        assert!(
            defs.iter().any(|d| d.function.name == "complete_task"),
            "complete_task must be visible to the main agent"
        );
    }

    // ─── recall_history matching ────────────────────────────────────────────

    fn msg(role: &str, body: &str, created_at: i64) -> crate::session::StoredMessage {
        crate::session::StoredMessage {
            role: role.to_string(),
            content: body.to_string(),
            text: None,
            blocks: None,
            created_at,
            metadata: None,
        }
    }

    #[test]
    fn recall_history_matches_keyword_case_insensitively() {
        let msgs = vec![
            msg("USER", "deploy the Kubernetes cluster", 1),
            msg("ASSISTANT", "unrelated reply", 2),
        ];
        let hits = search_history(&msgs, "kubernetes", 3);
        assert_eq!(hits.len(), 1);
        assert!(hits[0].body().contains("Kubernetes"));
    }

    #[test]
    fn recall_history_returns_newest_first_and_respects_limit() {
        // Stored oldest→newest; the tool must surface the most recent mentions
        // first and cap at `limit`.
        let msgs = vec![
            msg("USER", "token A first", 1000),
            msg("ASSISTANT", "token A second", 2000),
            msg("USER", "token A third", 3000),
        ];
        let hits = search_history(&msgs, "token", 2);
        assert_eq!(hits.len(), 2);
        assert!(hits[0].body().contains("third"), "newest must come first");
        assert!(hits[1].body().contains("second"));
    }

    #[test]
    fn recall_history_skips_pending_notices_and_empty_bodies() {
        // `is_pending_notice` is an EXACT match on the suspension placeholder text
        // ("等待用户回答" / "敏感操作，需要人工介入确认"), not a substring test. So the
        // query must be a substring of that exact text for the placeholder to be a
        // candidate at all — which is precisely why it needs filtering: without it,
        // searching "等待" would surface a UI placeholder as if it were content.
        let msgs = vec![
            msg("ASSISTANT", "等待用户回答", 1),  // exact pending notice
            msg("USER", "", 2),                   // empty body
            msg("USER", "等待真正的历史细节", 3), // real content containing the keyword
        ];
        let hits = search_history(&msgs, "等待", 10);
        assert_eq!(
            hits.len(),
            1,
            "pending notice and empty body must be excluded"
        );
        assert!(
            hits[0].body().contains("真正的历史细节"),
            "got: {}",
            hits[0].body()
        );
    }

    #[test]
    fn recall_history_empty_query_matches_nothing() {
        let msgs = vec![msg("USER", "anything", 1)];
        assert!(search_history(&msgs, "", 3).is_empty());
        assert!(search_history(&msgs, "   ", 3).is_empty());
    }

    #[test]
    fn recall_history_renders_timestamp_prefix_and_separator() {
        // 1_700_000_000_000 ms == 2023-11-14 22:13:20 UTC.
        let m1 = msg("USER", "first fact", 1_700_000_000_000);
        let m2 = msg("USER", "second fact", 1_700_000_060_000);
        let out = format_history_matches(&[&m2, &m1]);
        assert!(
            out.contains("[2023-11-14 22:13:20] first fact"),
            "got: {}",
            out
        );
        assert!(
            out.contains("[2023-11-14 22:14:20] second fact"),
            "got: {}",
            out
        );
        assert!(
            out.contains("\n\n---\n\n"),
            "matches must be rule-separated: {}",
            out
        );
    }

    fn tool_ctx_for(dir: &Path) -> ToolContext {
        ToolContext {
            access_override: None,
            workspace: dir.to_path_buf(),
            session_dir: None,
            root_session_dir: None,
            session_id: "work-t".into(),
            tool_call_id: "c1".into(),
            run_id: "r".into(),
            frame_tx: None,
            access_mode: "full".into(),
            cancel: tokio_util::sync::CancellationToken::new(),
            hitl_approved: true,
            change_ledger: None,
            gate: None,
            subagent_depth: 0,
            root_session_id: "work-t".into(),
            thinking: None,
            context_length: 0,
            model: Default::default(),
            settings: Default::default(),
            bash_exempt_dirs: Vec::new(),
            resume_calibration: false,
        }
    }
}
