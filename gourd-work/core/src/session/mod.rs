//! session — Session management and ndjson persistence.
//!
//! Compatible with the Java kernel's session storage format:
//! `~/.gwork/sessions/<sessionId>/<sessionId>.messages.ndjson`
//! Each line is a JSON message with role/content/createdAt/metadata.
//!
//! Additionally, streaming frames are persisted to:
//! `~/.gwork/sessions/<sessionId>/<sessionId>.stream.ndjson`
//! enabling replay (the frontend's /web/chat/replay endpoint reads these).

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::config::Settings;
use crate::llm::{ChatMessage, Role};
use crate::protocol::Frame;

/// Run a blocking closure **off** the async worker thread.
///
/// WHY THIS EXISTS (measured failure mode, not a guess): every method in this
/// module is synchronous and is called directly from `async` axum handlers.
/// `list_sessions_in` reads *every* session's ndjson (383 files / 95 MB on the
/// benchmark home); `load_stream_frames` slurps a single file that reaches
/// **84 MB**. Blocking a tokio worker stalls every other task pinned to it — the
/// measured shape of that failure elsewhere in this repo is `/web/chat/meta`
/// going 1 ms → 2178 ms while `usage/stats` scanned 179 MB, and 0.23 ms →
/// 85.85 ms under 8 concurrent blocking git calls.
///
/// This module was the last one without the helper: `gitops`, `filer`, `changes`,
/// `memory`, `skills` and `projects` all have their own copy, and it backs seven
/// endpoints (`sessions`, `messages`, `replay`, `replay/full`, `tool-usage`,
/// `channel/sessions`, `rewind`).
///
/// `block_in_place` rather than `spawn_blocking` so the public API stays
/// synchronous (no caller signature changes, no `'static` bound on the closure).
/// It panics on a `current_thread` runtime, hence the flavour check; outside a
/// multi-thread runtime the closure runs inline, exactly as before — which keeps
/// the unit tests below and the CLI path working.
fn offload<F, R>(f: F) -> R
where
    F: FnOnce() -> R,
{
    let multi_thread = tokio::runtime::Handle::try_current()
        .map(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
        .unwrap_or(false);
    if multi_thread {
        tokio::task::block_in_place(f)
    } else {
        f()
    }
}

/// Which slice of a session's stream a replay request wants.
///
/// The three variants map 1:1 to `chat_replay`'s three branches. They share
/// one sequential scan in [`SessionStore::load_replay_window`] so no branch
/// ever materialises the full parsed frame tree again.
#[derive(Clone, Debug)]
pub enum ReplayMode {
    /// Paginated history: the last `rounds` conversation rounds whose frames
    /// are strictly older than `before_seq` (a `user` frame seq).
    ///
    /// `max_bytes` caps the **response body** (sum of the returned window's
    /// raw line lengths): the mobile relay carries one replay answer in a
    /// single websocket frame with a 16 MB device-side read limit, so an
    /// over-budget page would kill the device link and degrade the client to
    /// a text snapshot. When the window exceeds the budget its head is
    /// dropped (the tail — newest rounds, final text, `done` — is kept) and
    /// the dropped rounds are reported through `remaining_rounds`/`hasMore`
    /// so the client pages them back with `before_seq`. `None` = uncapped
    /// (desktop kernels call the endpoint directly).
    Rounds {
        before_seq: Option<i64>,
        rounds: usize,
        max_bytes: Option<u64>,
    },
    /// Live-stream recovery: frames with `eventSeq > after_seq`, capped at
    /// `limit` (plus one extra line so `hasMore` stays exact).
    ///
    /// `max_bytes` caps the response body like [`ReplayMode::Rounds`], but the
    /// cut keeps the **head** and drops the tail: recovery resumes from the
    /// returned page's max seq, and `total_after > events.len()` keeps
    /// `hasMore` truthful so the client's paging loop continues where the
    /// budget stopped.
    After {
        after_seq: i64,
        limit: Option<usize>,
        max_bytes: Option<u64>,
    },
    /// One historical run, used to rehydrate a compacted process view on demand.
    /// This is a filter, not another retained conversation: only matching lines
    /// are parsed and the response is bounded just like a mobile replay page.
    Run {
        run_id: String,
        max_bytes: Option<u64>,
    },
    /// Legacy parameter-less request: the last `cap` frames.
    Tail { cap: usize },
}

/// Result of one replay window scan. `events` holds **only** the frames in the
/// requested window; every other line was probed as raw text.
#[derive(Default)]
pub struct ReplayWindow {
    pub events: Vec<serde_json::Value>,
    /// Conversation rounds in the eligible window (before `Rounds` paging).
    pub total_rounds: usize,
    /// Rounds older than the returned page.
    pub remaining_rounds: usize,
    /// Highest `eventSeq` in the whole file (not just the window).
    pub latest_seq: i64,
    /// `runId` of the most recent frame that carries one.
    pub last_run_id: Option<String>,
    /// Total frames after `after_seq` before `limit` was applied.
    pub total_after: usize,
    /// The requested window exceeded the caller's byte budget, so only its
    /// **tail** was returned (the head is paged via `before_seq` like older
    /// rounds). `remaining_rounds` then also counts the rounds the budget
    /// dropped, keeping `hasMore` truthful for the client's paging loop.
    pub truncated: bool,
    /// A `Run` request found its owner. This lets a lazy UI distinguish an
    /// absent run from a missing/old backend instead of mistaking either for
    /// an empty process history.
    pub run_id_matched: bool,
}

/// Read a bare top-level `eventSeq` number out of a raw NDJSON line without
/// building a `serde_json::Value`.
///
/// `chat_replay` used to deserialize **every** line of an 84 MB stream just to
/// pick a few hundred. Parsing is the bottleneck (a parsed `Value` tree is
/// 2-4x the raw JSON, and `#[serde(flatten)]` forces serde's `Content` slow
/// path), while a sequential read of 25 MB / 115k lines measured only 186 ms.
/// `eventSeq` is always a bare i64 on our wire, so a key lookup + digit scan
/// is exact, allocation-free, and independent of field order (positions must
/// not be assumed because frames carry a flattened `extra` map).
///
/// Whitespace-tolerant around the colon: the Rust kernel writes compact
/// `"eventSeq":2`, but the Java kernel's writer can emit `"eventSeq" : 2`.
fn probe_event_seq(line: &str) -> Option<i64> {
    const KEY: &str = "\"eventSeq\"";
    let mut from = 0;
    loop {
        let rel = line[from..].find(KEY)?;
        let at = from + rel + KEY.len();
        let trimmed = line[at..].trim_start();
        if !trimmed.starts_with(':') {
            from = at;
            continue;
        }
        let rest = trimmed[1..].trim_start();
        let b = rest.as_bytes();
        let mut i = 0;
        if i < b.len() && (b[i] == b'-' || b[i] == b'+') {
            i += 1;
        }
        let digits_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == digits_start {
            from = at;
            continue;
        }
        return rest[..i].parse::<i64>().ok();
    }
}

/// Read a bare string field (`"type"`, `"runId"`, or an `args` attribution key)
/// out of a raw line.
///
/// Whitespace-tolerant around the colon: the Rust kernel writes compact
/// `"type":"text"`, the Java kernel can emit `"type" : "text"`. Whichever
/// writer produced the file, the FIRST match is the top-level discriminator —
/// serde serializes declared fields first and the `#[serde(flatten)] extra`
/// map last, so a nested `type` inside `args` can never win the `find`. That
/// matters: a loose `contains("\"type\":\"text\"")` would misclassify a tool
/// frame whose args contain that substring and silently swallow it into a
/// delta run.
fn probe_string_field(line: &str, key: &str) -> Option<String> {
    let quoted = format!("\"{}\"", key);
    let mut from = 0;
    while let Some(rel) = line[from..].find(&quoted) {
        let at = from + rel + quoted.len();
        let tail = &line[at..];
        // ASCII fast path: the writers we probe emit compact JSON where the
        // next byte after the key is the colon, and in the `#[serde(flatten)]
        // extra` payload the JSON structural characters are always ASCII.
        // `trim_start` would scan a multi-byte-aware whitespace table per byte
        // — on a 37 MB pass-1 that alone measured double-digit milliseconds —
        // while JSON whitespace is exactly ` ` `\t` `\r` `\n`.
        let trimmed = match tail.as_bytes().first() {
            Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n') => tail.trim_start(),
            _ => tail,
        };
        if !trimmed.starts_with(':') {
            from = at;
            continue;
        }
        let after_colon = trimmed[1..].trim_start();
        if !after_colon.starts_with('"') {
            from = at;
            continue;
        }
        let rest = &after_colon[1..];
        let end = rest.find('"')?;
        return Some(rest[..end].to_string());
    }
    None
}

/// Read one attribution key from the `args` object of a raw line.
///
/// Restricting the probe to the substring after `"args"` matters: `text` is
/// serialized before the flattened `extra` map, so a delta whose content
/// happens to contain the literal `"agentName":"..."` must not be mistaken for
/// a sub-agent frame (or worse, borrow another agent's bucket). Main-line
/// frames have no `args` and get the same empty-string fields as before.
fn probe_args_string_field(line: &str, key: &str) -> Option<String> {
    const ARGS_KEY: &str = "\"args\"";
    let at = line.find(ARGS_KEY)? + ARGS_KEY.len();
    probe_string_field(&line[at..], key)
}

/// Which delta kind a frame is, if any.
///
/// Both main-line and sub-agent `text`/`reason` deltas are append-only on the
/// frontend, so **any** run of consecutive same-owner deltas is safe to
/// coalesce. The old implementation dropped every frame carrying `agentName`
/// from coalescing (`line.contains("\"agentName\"") => None`) to avoid mixing
/// different agents' text into one card — but that left 50-66% of the lines in
/// real long sessions (sub-agent reasoning) completely uncoalesced: a 158k-line
/// session returned ~80k replay frames and blew the frontend's 12s loading
/// budget. Ownership is now expressed by [`delta_owner_of`] instead: deltas from
/// different agents / invocations / runs / phases form separate buckets.
fn delta_kind_of(frame_type: Option<&str>) -> Option<&'static str> {
    match frame_type {
        Some("text") => Some("text"),
        Some("reason") => Some("reason"),
        _ => None,
    }
}

/// Ownership bucket for a delta frame, as a hash. Two deltas may only be
/// merged when this key is identical, so text never lands in the wrong agent
/// card.
///
/// The frontend routes a delta into the card keyed by `args.invocationId`, or
/// (for old frames) `agentName + ':' + description`. Two deltas may share a
/// bucket only when the whole tuple below matches, so text never lands in the
/// wrong card and deltas from two turns/invocations never merge. Main-line
/// frames have none of the `args` attribution fields and fall back to empty
/// strings. `runId`/`phase` are top-level but also participate in the bucket.
///
/// `probe_args_string_field` finds the first quoted value for a key inside
/// `args`, without building a `serde_json::Value` tree in pass 1. `runId` and
/// `phase` are declared `Frame` fields, so their first match is the top-level
/// value. There are no `unwrap`s: a field missing from either kernel's JSON
/// simply contributes an empty string to the bucket.
///
/// The bucket is reduced to a 64-bit FNV-1a hash so the cached index can hold
/// it inline instead of as a heap `String` per line. Length-prefixing every
/// component before hashing keeps distinct tuples distinct (a value containing
/// `|` can never make two different tuples hash the same input), and the
/// residual collision odds (2^-64 on adjacent lines) are far below the
/// corruption rates every other heuristic in this file accepts.
fn delta_owner_of(line: &str, run_id: Option<&str>) -> u64 {
    let field = |key: &str| probe_args_string_field(line, key).unwrap_or_default();
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    let mut feed = |value: &str| {
        for b in value.len().to_string().bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x1000_0000_01b3);
        }
        h ^= u64::from(b':');
        h = h.wrapping_mul(0x1000_0000_01b3);
        for b in value.bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x1000_0000_01b3);
        }
        h ^= u64::from(b'|');
        h = h.wrapping_mul(0x1000_0000_01b3);
    };
    feed(run_id.unwrap_or(""));
    feed(&field("agentName"));
    feed(&field("description"));
    feed(&field("invocationId"));
    feed(&probe_string_field(line, "phase").unwrap_or_default());
    h
}

// ── Replay probe index cache ───────────────────────────────────────────────
//
// WHY THIS EXISTS (measured, 2026-11-25 mobile "every task opens slow and
// degraded" report): `.stream.ndjson` grows without bound (82 MB / 115k lines
// observed on a real session) and **every** replay request re-read the whole
// file line by line to rebuild the probe index — ~1.5 s of pure I/O per call,
// with mobile issuing 3+ calls per open (first page, running probe, catch-up).
// The file is append-only in practice (rewind only touches the *messages*
// file; nothing truncates or rewrites the stream), so the probe index of the
// already-written prefix never changes: cache it and continue the scan from
// the cached byte length.
//
// Invalidation is by file length: a longer file appends (continue the scan);
// any other length (shrink = rewrite/truncate, or same-length rewrite which we
// cannot distinguish from an append-without-growth) drops the entry and
// rebuilds from zero. A wrong-but-accepted index would mis-page history, so
// the conservative rule wins over a clever one.
//
// Memory is bounded: entries are evicted least-recently-used past
// `INDEX_CACHE_MAX_ENTRIES`, and any file whose *index alone* would exceed
// `INDEX_CACHE_MAX_BYTES` is not cached at all (scanning stays correct, just
// uncached). The index keeps only probe scalars — never the raw lines — so an
// 82 MB file costs a few MB of index, not 82 MB.
#[derive(Clone)]
struct CachedProbe {
    seq: Option<i64>,
    kind: Option<&'static str>,
    /// FNV-1a hash of the ownership bucket (see [`owner_hash`]). Equality of the
    /// hash is what decides whether two adjacent deltas may be coalesced, so a
    /// whole 548k-line stream's index costs ~50 B/line instead of ~175 B with
    /// two heap `String`s per probe — the difference between fitting the
    /// `INDEX_CACHE_MAX_BYTES` budget (cached, ~0.1 s) and not (rescanned on
    /// every open, ~0.85 s on an 84 MB file).
    owner: u64,
    is_user: bool,
    /// Sub-frame seqs of a durable coalesced delta line (`"seqs"` on the
    /// line), `None` for every ordinary line. Only merged lines carry it — a
    /// handful per run — so the `Arc` costs nothing on the 99% path, and
    /// `After` mode needs the exact seqs to count and page **sub-frames**.
    subs: Option<std::sync::Arc<Vec<i64>>>,
    /// Byte offset of this line in the stream file and its length without the
    /// line terminator. The window selected in pass 1 is read back in pass 2
    /// as one contiguous `[off, off+len)` range — no whole-file slurp.
    off: u64,
    len: u32,
}

struct StreamIndex {
    /// Byte length of the file the cached probes cover exactly.
    covered_len: u64,
    /// File mtime captured right after the scan that reached `covered_len`.
    /// Same length + same mtime = unchanged (reuse without scanning); same
    /// length + different mtime = rewrite (rebuild). Length alone cannot tell
    /// the two apart, and treating every same-length hit as a rewrite would
    /// rescan the whole file on **every** re-open of a finished session — the
    /// exact mobile symptom this cache exists to remove.
    mtime: Option<std::time::SystemTime>,
    /// Shared so committing an index never memcpy's 548k probes (≈27 MB) while
    /// holding the **process-wide** cache mutex. That clone was measured to
    /// stretch an 8-way concurrent replay from 0.55 s to 1.86 s: every other
    /// session's scan blocked on a lock held for a pure memory copy. With
    /// `Arc` the commit is an atomic increment.
    probes: std::sync::Arc<Vec<CachedProbe>>,
    /// `latest_seq` / `last_run_id` of the covered prefix.
    latest_seq: i64,
    last_run_id: Option<String>,
    last_used: std::time::Instant,
    /// Allocation-capacity snapshot computed before the global cache lock.
    resident_bytes: u64,
}

const INDEX_CACHE_MAX_ENTRIES: usize = 64;
/// Per-file ceiling. It is not a process-wide bound: 64 such entries could
/// otherwise retain almost 4 GiB of probe indexes across long-lived sessions.
const INDEX_CACHE_MAX_BYTES: u64 = 64 << 20;
/// Shared across every stream. Misses fall back to the sidecar/full scan and do
/// not alter replay results; only resident index memory is bounded here.
const INDEX_CACHE_TOTAL_MAX_BYTES: u64 = 128 << 20;

fn new_stream_index(
    covered_len: u64,
    mtime: Option<std::time::SystemTime>,
    probes: std::sync::Arc<Vec<CachedProbe>>,
    latest_seq: i64,
    last_run_id: Option<String>,
) -> StreamIndex {
    // Scan only the optional sub-frame arrays here, before the global lock;
    // the common no-subs vector needs no element-wise traversal at all.
    let has_subs = probes.iter().any(|p| p.subs.is_some());
    let resident_bytes = cached_probe_vec_bytes(&probes, has_subs)
        + last_run_id.as_ref().map_or(0, |s| s.capacity() as u64);
    StreamIndex {
        covered_len,
        mtime,
        probes,
        latest_seq,
        last_run_id,
        last_used: std::time::Instant::now(),
        resident_bytes,
    }
}

fn cached_probe_vec_bytes(probes: &std::sync::Arc<Vec<CachedProbe>>, include_subs: bool) -> u64 {
    (std::mem::size_of::<StreamIndex>() + std::mem::size_of::<Vec<CachedProbe>>()) as u64
        + (probes.capacity() * std::mem::size_of::<CachedProbe>()) as u64
        + if include_subs {
            probes
                .iter()
                .map(|p| {
                    p.subs
                        .as_ref()
                        .map(|s| (std::mem::size_of::<Vec<i64>>() + s.capacity() * 8) as u64)
                        .unwrap_or(0)
                })
                .sum()
        } else {
            0
        }
}

fn cached_index_bytes(index: &StreamIndex) -> u64 {
    index.resident_bytes
}

fn cached_index_entry_bytes(path: &PathBuf, index: &StreamIndex) -> u64 {
    path.capacity() as u64 + cached_index_bytes(index)
}

fn stream_index_cache_bytes(cache: &std::collections::HashMap<PathBuf, StreamIndex>) -> u64 {
    (cache.capacity() * std::mem::size_of::<(PathBuf, StreamIndex)>()) as u64
        + cache
            .iter()
            .map(|(path, index)| cached_index_entry_bytes(path, index))
            .sum::<u64>()
}

/// Insert/replace then apply BOTH entry and total-byte LRU budgets. The hot
/// entry is preferred, but is not exempt: a single oversized entry is evicted
/// too. Probe sizes are calculated once before taking the global cache lock.
fn cache_stream_index(
    cache: &mut std::collections::HashMap<PathBuf, StreamIndex>,
    path: PathBuf,
    index: StreamIndex,
) {
    cache.insert(path.clone(), index);
    let mut bytes = stream_index_cache_bytes(cache);
    while !cache.is_empty()
        && (cache.len() > INDEX_CACHE_MAX_ENTRIES || bytes > INDEX_CACHE_TOTAL_MAX_BYTES)
    {
        let Some(oldest) = cache
            .iter()
            .filter(|(key, _)| **key != path)
            .min_by_key(|(_, index)| index.last_used)
            .map(|(key, _)| key.clone())
            .or_else(|| Some(path.clone()))
        else {
            break;
        };
        if let Some(evicted) = cache.remove(&oldest) {
            // HashMap capacity does not shrink on removal, so subtract only the
            // entry's owned allocations instead of rescanning every probe.
            bytes = bytes.saturating_sub(cached_index_entry_bytes(&oldest, &evicted));
        }
    }
}

// ── On-disk index sidecar ────────────────────────────────────────────────
//
// WHY (measured, 2026-12-08, real 80.5 MB / 548k-line session): the in-memory
// index cache only helps a process that has ALREADY scanned the file. The
// desktop kernel restarts (and a phone opening a session after one) pay the
// full 1.95 s cold scan again, and the mobile request shape
// (`rounds=4&maxBytes=8MB`, 157 ms warm) is dominated by it at 2.16 s cold.
// Persisting the index next to the stream turns that into a ~40 ms sidecar
// read, so the cold path stops scaling with stream size at all.
//
// The sidecar is strictly a cache: every field is re-validated against the
// live file, and anything that does not match exactly falls back to the full
// scan. It is written atomically (temp file + rename) so a crash can never
// leave a half-written index that would be trusted.
const INDEX_SIDECAR_SUFFIX: &str = ".idx";
const INDEX_SIDECAR_MAGIC: &[u8; 8] = b"GWKIDX01";
/// Bump when `CachedProbe`'s meaning or layout changes, so a sidecar written
/// by an older kernel is rejected instead of mis-paged.
///
/// v2（2026-12-24）：`is_user` 的含义从「只有 `user` 帧」扩成「`user` 或 `user_input`」
/// （定时任务指令帧）。旧 sidecar 里定时会话的 `is_user` 全是 false，必须整体作废，
/// 否则老索引会让「只显示最近一次」继续失效。
const INDEX_SIDECAR_VERSION: u32 = 2;

fn index_sidecar_path(stream: &PathBuf) -> PathBuf {
    let mut s = stream.as_os_str().to_os_string();
    s.push(INDEX_SIDECAR_SUFFIX);
    PathBuf::from(s)
}

fn system_time_to_nanos(t: Option<std::time::SystemTime>) -> u64 {
    t.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

/// FNV-1a over the payload: a corrupt or truncated sidecar must never be
/// trusted, because a wrong index silently mis-pages history.
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x1000_0000_01b3);
    }
    h
}

/// Sidecar write throttle.
///
/// 【为什么必须限频 · 2026-12 排查】`persist` 只在「本次扫描推进了覆盖」时置位，而
/// **运行中的会话每帧都在让文件变长**：于是每一次 replay / meta=1 探针 / afterSeq 补帧
/// 都会把整份 sidecar 重写一遍（548k probe ≈ 23 MB 序列化 + 整份拷贝 + 落盘 + rename），
/// 就在请求线程上，与真正的扫描抢同一块磁盘；桌面端 15s 一次的运行态对账探针同样中招。
///
/// sidecar 只是一个**前缀缓存**，读回时逐字段重新校验（magic/版本/校验和/覆盖长度/
/// 逐 probe 边界），落后只会让下次冷启动多扫一段尾巴，**永远不会读出错数据**——所以
/// 跳过写入永远是安全的。规则：无 sidecar 时必写（那正是它存在的理由：把 1.95s 冷扫
/// 变成 ~40ms 读回）；已有 sidecar 时，只有覆盖推进 ≥ 8 MiB 或距上次落盘 ≥ 120s 才重写。
const SIDECAR_MIN_ADVANCE_BYTES: u64 = 8 << 20;
const SIDECAR_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(120);
/// Cap on the throttle bookkeeping map (see `should_persist_sidecar`).
const SIDECAR_WRITE_LOG_MAX_ENTRIES: usize = 1024;

fn sidecar_write_log(
) -> &'static Mutex<std::collections::HashMap<PathBuf, (u64, std::time::Instant)>> {
    static LOG: OnceLock<Mutex<std::collections::HashMap<PathBuf, (u64, std::time::Instant)>>> =
        OnceLock::new();
    LOG.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// Whether this coverage advance is worth rewriting the whole sidecar for.
/// Always true when no sidecar exists yet (cold-restart path), otherwise
/// throttled by `SIDECAR_MIN_ADVANCE_BYTES` / `SIDECAR_MIN_INTERVAL`.
fn should_persist_sidecar(stream: &PathBuf, covered_len: u64) -> bool {
    if !index_sidecar_path(stream).exists() {
        return true;
    }
    let now = std::time::Instant::now();
    let mut guard = sidecar_write_log()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some((last_len, last_at)) = guard.get(stream) {
        let advanced = covered_len.saturating_sub(*last_len);
        if advanced < SIDECAR_MIN_ADVANCE_BYTES
            && now.duration_since(*last_at) < SIDECAR_MIN_INTERVAL
        {
            return false;
        }
    }
    guard.insert(stream.clone(), (covered_len, now));
    // Bound the log: one entry per stream path ever persisted, and a desktop
    // process can touch thousands of sessions over a long run. Losing the
    // throttle state only costs one extra sidecar write, so dropping it is
    // strictly cheaper than an unbounded map.
    if guard.len() > SIDECAR_WRITE_LOG_MAX_ENTRIES {
        guard.clear();
        guard.insert(stream.clone(), (covered_len, now));
    }
    true
}

/// Write the index sidecar atomically. Best-effort: a failure here only costs
/// the next process its cold scan, so it must never fail a replay request.
fn write_index_sidecar(
    stream: &PathBuf,
    covered_len: u64,
    mtime: Option<std::time::SystemTime>,
    probes: &[CachedProbe],
    latest_seq: i64,
    last_run_id: Option<&str>,
) {
    use std::io::Write;
    let mut payload: Vec<u8> = Vec::with_capacity(probes.len() * 24 + 32);
    let put = |payload: &mut Vec<u8>, v: u64| payload.extend_from_slice(&v.to_le_bytes());
    put(&mut payload, latest_seq as u64);
    put(&mut payload, covered_len);
    put(&mut payload, system_time_to_nanos(mtime));
    let run = last_run_id.unwrap_or("");
    put(&mut payload, run.len() as u64);
    payload.extend_from_slice(run.as_bytes());
    put(&mut payload, probes.len() as u64);
    for p in probes {
        payload.push(match p.kind {
            None => 0u8,
            Some("text") => 1,
            Some("reason") => 2,
            Some(_) => 0,
        });
        payload.push(u8::from(p.is_user));
        payload.extend_from_slice(&p.owner.to_le_bytes());
        // `None` seq is encoded as i64::MIN + 1 so 0 stays a real seq.
        payload.extend_from_slice(&p.seq.unwrap_or(i64::MIN + 1).to_le_bytes());
        payload.extend_from_slice(
            &(p.subs.as_ref().map(|s| s.len()).unwrap_or(0) as u64).to_le_bytes(),
        );
        payload.extend_from_slice(&p.off.to_le_bytes());
        payload.extend_from_slice(&(p.len as u64).to_le_bytes());
        if let Some(subs) = p.subs.as_ref() {
            for s in subs.iter() {
                payload.extend_from_slice(&s.to_le_bytes());
            }
        }
    }

    let mut out: Vec<u8> = Vec::with_capacity(payload.len() + 32);
    out.extend_from_slice(INDEX_SIDECAR_MAGIC);
    out.extend_from_slice(&INDEX_SIDECAR_VERSION.to_le_bytes());
    out.extend_from_slice(&fnv1a(&payload).to_le_bytes());
    out.extend_from_slice(&payload);

    let target = index_sidecar_path(stream);
    let tmp = target.with_extension("idx.tmp");
    let ok = std::fs::File::create(&tmp)
        .and_then(|mut f| f.write_all(&out))
        .and_then(|_| std::fs::rename(&tmp, &target));
    if ok.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Read and fully validate a persisted index. Returns `None` on ANY doubt —
/// bad magic, wrong version, checksum mismatch, truncation, or a probe whose
/// recorded offset/length does not match the live file — so the caller falls
/// back to a real scan. A stale sidecar can only ever cost time, never
/// correctness.
fn read_index_sidecar(
    stream: &PathBuf,
    file_len: u64,
    mtime: Option<std::time::SystemTime>,
) -> Option<(Vec<CachedProbe>, i64, Option<String>, u64)> {
    let raw = std::fs::read(index_sidecar_path(stream)).ok()?;
    if raw.len() < 8 + 4 + 8 {
        return None;
    }
    if &raw[..8] != INDEX_SIDECAR_MAGIC {
        return None;
    }
    let version = u32::from_le_bytes(raw[8..12].try_into().ok()?);
    if version != INDEX_SIDECAR_VERSION {
        return None;
    }
    let stored_sum = u64::from_le_bytes(raw[12..20].try_into().ok()?);
    let payload = &raw[20..];
    if fnv1a(payload) != stored_sum {
        return None;
    }

    let mut at = 0usize;
    // An explicit cursor rather than a closure: the loop below reads `at`
    // between reads, which a closure capturing `&mut at` forbids.
    fn take(payload: &[u8], at: &mut usize, n: usize) -> Option<u64> {
        let end = at.checked_add(n)?;
        let slice = payload.get(*at..end)?;
        *at = end;
        let mut b = [0u8; 8];
        b.copy_from_slice(slice);
        Some(u64::from_le_bytes(b))
    }
    let latest_seq = take(payload, &mut at, 8)? as i64;
    let covered_len = take(payload, &mut at, 8)?;
    let stored_mtime = take(payload, &mut at, 8)?;
    let run_len = take(payload, &mut at, 8)? as usize;
    let run_bytes = payload.get(at..at.checked_add(run_len)?)?;
    at += run_len;
    let last_run_id = std::str::from_utf8(run_bytes).ok().map(|s| s.to_string());
    let count = take(payload, &mut at, 8)? as usize;

    // The sidecar may only cover a prefix of the live file (append-only
    // growth). A shrink or a same-length rewrite is a rewrite we cannot
    // distinguish from an append, so the conservative rule rebuilds.
    if covered_len > file_len {
        return None;
    }
    if covered_len == file_len && stored_mtime != system_time_to_nanos(mtime) {
        return None;
    }
    // Bound the work a corrupt `count` could cause before allocating.
    if count > (payload.len() / 38).max(1) + 1 {
        return None;
    }

    let mut probes: Vec<CachedProbe> = Vec::with_capacity(count);
    for _ in 0..count {
        let meta = payload.get(at..at.checked_add(2 + 8 + 8 + 8 + 8 + 8)?)?;
        at += 2 + 8 + 8 + 8 + 8 + 8;
        let kind = match meta[0] {
            1 => Some("text"),
            2 => Some("reason"),
            _ => None,
        };
        let is_user = meta[1] != 0;
        let rd = |o: usize| -> u64 {
            let mut b = [0u8; 8];
            b.copy_from_slice(&meta[o..o + 8]);
            u64::from_le_bytes(b)
        };
        let owner = rd(2);
        let raw_seq = rd(10) as i64;
        let seq = if raw_seq == i64::MIN + 1 {
            None
        } else {
            Some(raw_seq)
        };
        let subs_len = rd(18) as usize;
        let off = rd(26);
        let len = rd(34) as u32;
        let subs = if subs_len == 0 {
            None
        } else {
            let bytes = subs_len.checked_mul(8)?;
            let s = payload.get(at..at.checked_add(bytes)?)?;
            at += bytes;
            let v: Vec<i64> = s
                .chunks_exact(8)
                .map(|c| i64::from_le_bytes(c.try_into().unwrap_or([0; 8])))
                .collect();
            Some(std::sync::Arc::new(v))
        };
        // A probe may never point past the bytes the sidecar claims to cover:
        // pass 2 seeks to `[off, off+len)` and would read another line.
        if off.checked_add(len as u64)? > covered_len {
            return None;
        }
        probes.push(CachedProbe {
            seq,
            kind,
            owner,
            is_user,
            subs,
            off,
            len,
        });
    }
    if at != payload.len() {
        return None;
    }
    Some((probes, latest_seq, last_run_id, covered_len))
}

fn stream_index_cache() -> &'static Mutex<std::collections::HashMap<PathBuf, StreamIndex>> {
    static CACHE: OnceLock<Mutex<std::collections::HashMap<PathBuf, StreamIndex>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// Borrowed, allocation-free frame header used by replay probes.
///
/// The previous substring scanner accepted `"runId"` inside message text and
/// stopped at escaped quotes. A borrowed serde struct preserves the streaming
/// benefit (no `Value` tree for the whole file) while giving JSON's actual
/// object, nesting and escaping rules their correct meaning.
#[derive(Debug, Deserialize)]
struct ReplayHeader<'a> {
    #[serde(rename = "type")]
    frame_type: Option<&'a str>,
    #[serde(rename = "runId", borrow)]
    run_id: Option<std::borrow::Cow<'a, str>>,
    #[serde(rename = "eventSeq")]
    event_seq: Option<i64>,
    #[serde(default, borrow)]
    args: ReplayArgs<'a>,
    #[serde(rename = "parentRunId", borrow)]
    parent_run_id: Option<std::borrow::Cow<'a, str>>,
}

#[derive(Debug, Default, Deserialize)]
struct ReplayArgs<'a> {
    #[serde(rename = "invocationId")]
    invocation_id: Option<&'a str>,
}

/// Probe one raw line into its cacheable scalars (shared by the cold scan and
/// the incremental continuation so both paths can never drift apart).
fn probe_line_at(line: &str, off: u64, len: usize) -> (CachedProbe, Option<String>) {
    let header = serde_json::from_str::<ReplayHeader<'_>>(line).unwrap_or(ReplayHeader {
        frame_type: None,
        run_id: None,
        event_seq: None,
        args: ReplayArgs::default(),
        parent_run_id: None,
    });
    let run_id = header.run_id.map(|id| id.into_owned());
    let frame_type = header.frame_type;
    let kind = delta_kind_of(frame_type);
    let owner = if kind.is_some() {
        delta_owner_of(line, run_id.as_deref())
    } else {
        0
    };
    // `run_id` is folded into the aggregates by the caller and deliberately
    // NOT kept per probe: a `String` per line is a third of the index budget.
    let subs = if line.contains("\"seqs\":") {
        serde_json::from_str::<serde_json::Value>(line)
            .ok()
            .and_then(|v| {
                v.get("seqs")?
                    .as_array()?
                    .iter()
                    .map(|s| s.as_i64())
                    .collect::<Option<Vec<i64>>>()
            })
            .map(std::sync::Arc::new)
    } else {
        None
    };
    (
        CachedProbe {
            seq: header.event_seq,
            kind,
            owner,
            // 【2026-12-24 用户报障 · P0】定时任务的指令帧是 `user_input`（scheduled_runner 用
            // `Frame::user_input_in` 落盘），交互路径才是 `user`。旧判定只认 `user`，
            // 于是**定时任务执行会话里一个轮次边界都找不到**：`Rounds` 模式退化成
            // 「全窗投影」（见 `starts.is_empty()` 分支），前端 `rounds=N` 对定时会话
            // 完全失效 —— 点进任务会话就把该任务**所有轮次**的执行全画出来。
            // 两种帧语义相同（都是「一轮开始」），且 `user_input` 全仓只有定时任务
            // 这一处生产者（team 转发链显式丢弃它），故并入轮次边界。
            is_user: matches!(frame_type.as_deref(), Some("user") | Some("user_input")),
            subs,
            off,
            len: len as u32,
        },
        run_id,
    )
}

fn cached_probe_memory(p: &CachedProbe) -> u64 {
    std::mem::size_of::<CachedProbe>() as u64
        + p.subs.as_ref().map(|s| s.len() as u64 * 8).unwrap_or(0)
}

/// Fold one probe into the running `latest_seq` / `last_run_id` aggregates
/// (forward scan keeps the LAST runId, matching the old handler's
/// `all.iter().rev().find_map(...)`). `run_id` is the `runId` the probe read.
fn fold_probe_meta(meta: &mut (i64, Option<String>), p: &CachedProbe, run_id: Option<String>) {
    if let Some(s) = p.seq {
        meta.0 = meta.0.max(s);
    }
    if let Some(r) = run_id {
        meta.1 = Some(r);
    }
}

// ── Write-side delta coalescing ───────────────────────────────────────────
//
// See `SessionStore::append_stream_frame` for the measured why. One pending
// batch per stream file; the lock is only ever held for an O(1) merge or a
// single `write!`, never across a file scan.

/// Flush a merged delta line once its text reaches this size. Chosen so one
/// line stays well inside any sane WS/relay frame limit while still cutting
/// the per-token metadata by ~99% (an average reasoning run is ~127 KB of
/// text, so it becomes ~4 lines instead of ~870).
const DELTA_FLUSH_BYTES: usize = 32 * 1024;
/// Flush a batch this old when the next frame arrives. Bounds what a kernel
/// crash can lose to the same window the live UI already showed, and keeps a
/// slow stream (seconds between tokens) from holding text off disk.
const DELTA_FLUSH_AGE: std::time::Duration = std::time::Duration::from_millis(1000);

struct PendingDelta {
    kind: Option<&'static str>,
    owner: u64,
    /// The merged line as it will be written, built incrementally.
    frame: Frame,
    seqs: Vec<i64>,
    lens: Vec<usize>,
    text_len: usize,
    first_seen: std::time::Instant,
}

impl PendingDelta {
    fn new(frame: &Frame, kind: Option<&'static str>, owner: u64, now: std::time::Instant) -> Self {
        // Owner fields come from the first frame (as in the replay projection);
        // its text is re-added by `absorb` below, so start from an empty one
        // to avoid doubling it.
        let mut head = frame.clone();
        head.text = None;
        let mut p = Self {
            kind,
            owner,
            frame: head,
            seqs: Vec::new(),
            lens: Vec::new(),
            text_len: 0,
            first_seen: now,
        };
        p.absorb(frame);
        p
    }

    /// Append one delta: text concatenates, the cursor (`eventSeq`) moves to
    /// the newest sub-frame, and the bookkeeping arrays grow in lockstep.
    /// Owner fields stay those of the first frame, as in the projection.
    fn absorb(&mut self, frame: &Frame) {
        let text_len = frame.text.as_deref().map(|t| t.len()).unwrap_or(0);
        self.lens.push(text_len);
        self.text_len += text_len;
        self.seqs.push(frame.event_seq.unwrap_or(0));
        if let Some(s) = frame.event_seq {
            self.frame.event_seq = Some(s);
        }
        if let Some(t) = frame.text.as_deref() {
            match self.frame.text.as_deref() {
                Some(existing) => {
                    let mut joined = String::with_capacity(existing.len() + t.len());
                    joined.push_str(existing);
                    joined.push_str(t);
                    self.frame.text = Some(joined);
                }
                None => self.frame.text = Some(t.to_string()),
            }
        }
    }

    /// Serialise with the sub-frame bookkeeping as top-level fields. `Frame`'s
    /// `extra` is `#[serde(flatten)]`, so inserting there puts `seqs`/`lens`
    /// next to `type`/`eventSeq` exactly like every other frame field.
    fn to_line(&self) -> String {
        let mut f = self.frame.clone();
        if let Some(obj) = f.extra.as_object_mut() {
            obj.insert("seqs".into(), serde_json::json!(self.seqs));
            obj.insert("lens".into(), serde_json::json!(self.lens));
        }
        f.to_json()
    }
}

fn delta_buffers() -> &'static Mutex<std::collections::HashMap<PathBuf, PendingDelta>> {
    static BUFS: OnceLock<Mutex<std::collections::HashMap<PathBuf, PendingDelta>>> =
        OnceLock::new();
    BUFS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// Serialize mutations for one session without making unrelated sessions wait on
/// a disk write. The old global delta-buffer mutex was also used as the delete
/// barrier, which made a flush of one huge stream block every other task. A small
/// per-directory lock preserves append/delete ordering while keeping concurrency
/// across sessions. Entries are removed once no caller still owns the Arc.
fn session_mutation_locks() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

// IDs are never reused after deletion. Persist compact tombstones on disk rather
// than keeping one process-lifetime HashSet entry per deleted session (which
// would itself grow without bound in a long-lived kernel).
fn session_tombstone_path(dir: &PathBuf) -> PathBuf {
    let id = dir.file_name().unwrap_or_default();
    dir.parent()
        .unwrap_or_else(|| Path::new("."))
        .join("deleted-sessions")
        .join(id)
}

fn create_session_tombstone(dir: &PathBuf) -> std::io::Result<PathBuf> {
    let marker = session_tombstone_path(dir);
    if let Some(parent) = marker.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&marker, b"deleted")?;
    Ok(marker)
}

fn session_deleted(dir: &PathBuf) -> bool {
    session_tombstone_path(dir).exists()
}

fn session_mutation_lock(dir: &PathBuf) -> Arc<Mutex<()>> {
    let mut locks = session_mutation_locks()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    locks
        .entry(dir.clone())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn release_session_mutation_lock(dir: &PathBuf, lock: &Arc<Mutex<()>>) {
    let mut locks = session_mutation_locks()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let removable = locks
        .get(dir)
        .map(|current| Arc::ptr_eq(current, lock) && Arc::strong_count(current) == 2)
        .unwrap_or(false);
    if removable {
        locks.remove(dir);
    }
}

fn with_session_mutation<T>(dir: &PathBuf, f: impl FnOnce() -> T) -> T {
    let lock = session_mutation_lock(dir);
    let result = {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        f()
    };
    release_session_mutation_lock(dir, &lock);
    result
}

fn take_delta_buffer_line(path: &PathBuf) -> Option<String> {
    let mut bufs = delta_buffers().lock().unwrap_or_else(|e| e.into_inner());
    bufs.remove(path).map(|pending| pending.to_line())
}

fn flush_delta_buffer(path: &PathBuf) {
    let dir = path.parent().map(PathBuf::from).unwrap_or_default();
    with_session_mutation(&dir, || {
        if session_deleted(&dir) {
            let _ = take_delta_buffer_line(path);
            return;
        }
        if let Some(line) = take_delta_buffer_line(path) {
            // The global map lock is released before disk I/O; the per-session
            // lock above still keeps this flush ordered with append/delete.
            write_stream_line(path, &line);
        }
    });
}

fn write_stream_line(path: &PathBuf, line: &str) {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{}", line);
    }
}

/// Split a durable coalesced delta line back into its original per-token
/// frames. `None` when the line carries no (consistent) bookkeeping — a plain
/// per-token line or a legacy file — in which case the caller returns it as is.
///
/// Used by `ReplayMode::After` only: its `limit`/`hasMore` contract is
/// frame-for-frame and a client resuming mid-batch must receive exactly the
/// sub-frames past its cursor. `Rounds` keeps the merged line (and re-merges
/// in the projection) because that path is about payload size, not cursors.
fn split_coalesced_delta(v: &serde_json::Value) -> Option<Vec<serde_json::Value>> {
    let seqs = v.get("seqs")?.as_array()?;
    let lens = v.get("lens")?.as_array()?;
    if seqs.is_empty() || seqs.len() != lens.len() {
        return None;
    }
    let text = v.get("text")?.as_str()?;
    let mut out = Vec::with_capacity(seqs.len());
    let mut byte_off = 0usize;
    for (s, l) in seqs.iter().zip(lens.iter()) {
        let seq = s.as_i64()?;
        let len = l.as_u64()? as usize;
        // `lens` are UTF-8 byte lengths; cut on char boundaries.
        let end = text.len().min(byte_off.checked_add(len)?);
        let piece = text.get(byte_off..end).or_else(|| {
            // Defensive: a length that lands mid-char (hand-edited file) —
            // fall back to a char-boundary walk so we never panic on replay.
            let mut e = end;
            while e > byte_off && !text.is_char_boundary(e) {
                e -= 1;
            }
            text.get(byte_off..e)
        })?;
        byte_off = end;
        let mut sub = v.clone();
        let obj = sub.as_object_mut()?;
        obj.insert("eventSeq".into(), serde_json::json!(seq));
        obj.insert("text".into(), serde_json::Value::String(piece.to_string()));
        obj.remove("seqs");
        obj.remove("lens");
        obj.remove("seqFrom");
        obj.remove("coalesced");
        out.push(sub);
    }
    Some(out)
}

/// Build the probe index for `path`, reusing the cached prefix when the file
/// has only grown. Returns `(probes, latest_seq, last_run_id)`.
///
/// Concurrency contract (code review 2026-11-26):
/// - The scan runs **outside** the cache lock. The old implementation held the
///   global mutex for the entire scan, so one cold multi-second scan of a huge
///   stream stalled replay requests for *every other session* — reintroducing
///   the very latency this cache exists to remove.
/// - `covered_len` is the offset just past the last **newline-terminated**
///   line the scan consumed — never the metadata length captured before the
///   scan. A writer appending concurrently can extend the file past that
///   pre-scan length while the reader (open on the same inode) already sees
///   the new bytes; committing the stale length while the probes cover more
///   would make the next continuation scan re-probe the overlap — duplicate
///   frames in replay. Symmetrically, a partial line at EOF (no `\n` yet) is
///   NOT indexed: the writer may still append to it, and a cached short `len`
///   would make pass 2 read a truncated JSON line and silently drop the frame.
/// - Commit never overwrites an entry that already covers more bytes (two
///   concurrent scans of the same file: the longer coverage wins; the other's
///   work is discarded, never mixed in).
fn probe_index(path: &PathBuf) -> (std::sync::Arc<Vec<CachedProbe>>, i64, Option<String>) {
    let Ok(file) = std::fs::File::open(path) else {
        return (std::sync::Arc::new(Vec::new()), 0, None);
    };
    let Ok(meta) = file.metadata() else {
        return (std::sync::Arc::new(Vec::new()), 0, None);
    };
    let len = meta.len();

    // Snapshot (and take ownership of) any cached prefix under the lock, then
    // release it before scanning. Reuse rules:
    // - strictly longer file → append-only growth: continue the scan from the
    //   cached prefix;
    // - same length AND same mtime → unchanged: reuse as-is, no scan at all
    //   (this is the finished-session re-open path; length alone cannot tell
    //   "unchanged" from "same-length rewrite", which is why the mtime is
    //   recorded — treating every same-length hit as a rewrite would rescan
    //   the whole file on every re-open, defeating the cache);
    // - anything else (shrink, or same length with a newer mtime) → rewrite
    //   or truncation: drop the entry and rebuild from zero.
    let cached: Option<StreamIndex> = {
        let mut guard = stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.remove(path).filter(|e| {
            if len > e.covered_len {
                return true;
            }
            if len == e.covered_len {
                let mtime_now = meta.modified().ok();
                return match (&e.mtime, &mtime_now) {
                    (Some(a), Some(b)) => a == b,
                    // No mtime on either side: cannot prove "unchanged"; the
                    // conservative rule rebuilds.
                    _ => false,
                };
            }
            false
        })
    };

    // Prefix reuse without copying: the cached `Arc` is shared, and only a
    // file that actually grew needs a fresh vector (`Arc::make_mut` clones
    // once, when the prefix is still referenced).
    let mut probes: Vec<CachedProbe> = Vec::new();
    let mut agg: (i64, Option<String>) = (0, None);
    let mut covered: u64 = 0;
    let mut shared: Option<std::sync::Arc<Vec<CachedProbe>>> = None;
    let mut cached = cached;
    if cached.is_none() {
        // No in-process entry — this process has never scanned the file. Try
        // the persisted sidecar before paying the full scan: a desktop restart
        // or a phone's first open is exactly this path, and it measured 1.95 s
        // cold on a real 80.5 MB / 548k-line session versus ~40 ms to read the
        // sidecar back.
        //
        // The sidecar is a PREFIX, exactly like an in-memory entry: it feeds the
        // normal reuse path below rather than returning early, so a file that
        // grew since the sidecar was written still gets its tail scanned and
        // its index advanced. (Returning early here would freeze the index at
        // the persisted coverage and silently drop every later frame.)
        if let Some((p, latest, run, cov)) = read_index_sidecar(path, len, meta.modified().ok()) {
            cached = Some(new_stream_index(
                cov,
                meta.modified().ok(),
                std::sync::Arc::new(p),
                latest,
                run,
            ));
        }
    }
    if let Some(e) = cached.take() {
        agg = (e.latest_seq, e.last_run_id);
        covered = e.covered_len;
        if covered >= len {
            // Unchanged (or a shrink we cannot trust — but `cached` was already
            // filtered to append-growth/same-len-same-mtime, so this is the
            // hot re-open path): return the shared index as-is, zero copies.
            let latest = agg.0;
            let run = agg.1;
            let arc = e.probes;
            // Re-insert under the session barrier: deletion may have happened
            // while this scan retained its Arc, but that result is caller-only.
            let dir = path.parent().map(PathBuf::from).unwrap_or_default();
            let mtime = e.mtime;
            with_session_mutation(&dir, || {
                if session_deleted(&dir) {
                    return;
                }
                let mut guard = stream_index_cache()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let keep_existing = guard
                    .get(path)
                    .map(|existing| existing.covered_len >= covered)
                    .unwrap_or(false);
                if !keep_existing {
                    cache_stream_index(
                        &mut guard,
                        path.clone(),
                        new_stream_index(covered, mtime, arc.clone(), latest, run.clone()),
                    );
                }
            });
            return (arc, latest, run);
        }
        shared = Some(e.probes);
    }
    if let Some(arc) = shared.take() {
        probes = match std::sync::Arc::try_unwrap(arc) {
            Ok(v) => v,
            Err(a) => (*a).clone(),
        };
    }

    // `None` = do not store (seek failed, or the tail exceeded the memory
    // budget for this call).
    let mut new_covered: Option<u64> = Some(covered);
    if covered < len {
        use std::io::{Seek, SeekFrom};
        let mut reader = BufReader::new(file);
        if reader.seek(SeekFrom::Start(covered)).is_ok() {
            let mut pending: Vec<CachedProbe> = Vec::new();
            let mut pending_bytes: u64 = 0;
            // Byte-exact walk (read_until, not `lines()`): pass 2 reads the
            // selected window back as one contiguous [off, off+len) range, so
            // every probe must carry its true file offset.
            let mut off: u64 = covered;
            let mut buf: Vec<u8> = Vec::new();
            loop {
                buf.clear();
                let n = match std::io::BufRead::read_until(&mut reader, b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n as u64,
                };
                let line_off = off;
                let terminated = buf.last() == Some(&b'\n');
                off += n;
                if !terminated {
                    // Partial line at EOF: a writer may still be appending to
                    // it. Do not index it; the next scan resumes exactly here.
                    off = line_off;
                    break;
                }
                while matches!(buf.last(), Some(&b'\n') | Some(&b'\r')) {
                    buf.pop();
                }
                // Borrow the trimmed line instead of cloning the whole buffer
                // into a second String: one large tool-result line must not
                // momentarily occupy three full copies during replay indexing.
                let Ok(text) = std::str::from_utf8(&buf) else {
                    continue;
                };
                // Same raw-line emptiness rule as the historical cold scan:
                // whitespace-only lines cannot start with `{`.
                if text.is_empty() {
                    continue;
                }
                let (p, run_id) = probe_line_at(text, line_off, text.len());
                fold_probe_meta(&mut agg, &p, run_id);
                pending_bytes += cached_probe_memory(&p);
                pending.push(p);
            }
            // Commit only when the whole tail fits the memory budget; a
            // partial commit would desync `covered_len` from the probes.
            let total = probes.iter().map(cached_probe_memory).sum::<u64>() + pending_bytes;
            if total <= INDEX_CACHE_MAX_BYTES {
                probes.append(&mut pending);
                new_covered = Some(off);
            } else {
                // Uncached path: the tail probes are still needed for *this*
                // request, so keep them out of the cache but return them.
                probes.append(&mut pending);
                new_covered = None; // marker: do not store
            }
        } else {
            new_covered = None;
        }
    }
    let (latest_seq, last_run_id) = (agg.0, agg.1);
    let probes = std::sync::Arc::new(probes);
    // Whether THIS scan is the one that advanced the cached coverage, and
    // therefore the one allowed to persist the sidecar.
    let mut persist: Option<(u64, Option<std::time::SystemTime>)> = None;
    if let Some(covered_len) = new_covered {
        let now = std::time::Instant::now();
        // Fresh mtime at commit (not the pre-scan one): if a writer appended
        // during the scan, the stored stamp must reflect the file as it is
        // *now*, or the very next open of this still-settled file would see a
        // "changed" mtime and rebuild from zero once for nothing. (`file` was
        // moved into the reader, so re-stat by path.)
        let mtime = std::fs::metadata(path).ok().and_then(|m| m.modified().ok());
        let dir = path.parent().map(PathBuf::from).unwrap_or_default();
        let should_persist = with_session_mutation(&dir, || {
            if session_deleted(&dir) {
                return false;
            }
            let mut guard = stream_index_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            // A concurrent scan may already have committed a longer coverage for
            // this path; never regress it.
            let keep_existing = guard
                .get(path)
                .map(|existing| existing.covered_len >= covered_len)
                .unwrap_or(false);
            if !keep_existing {
                cache_stream_index(
                    &mut guard,
                    path.clone(),
                    new_stream_index(
                        covered_len,
                        mtime,
                        std::sync::Arc::clone(&probes),
                        latest_seq,
                        last_run_id.clone(),
                    ),
                );
            } else if let Some(existing) = guard.get_mut(path) {
                existing.last_used = now;
            }
            !keep_existing
        });
        if should_persist {
            persist = Some((covered_len, mtime));
        }
    }
    // 【2026-12-08 code review P1】Persist the sidecar **after** releasing the
    // process-wide cache mutex. It used to be written while still holding it:
    // serialising 548k probes (~23 MB) + write + rename under a global lock is
    // strictly worse than the 27 MB memcpy this change set out to remove — it
    // re-introduced exactly the "every other session waits on a lock held for
    // something that is not the cache" stall, with a disk write on top.
    //
    // Correctness does not depend on the in-memory entry and the sidecar being
    // written in lockstep: the sidecar is re-validated on every read (magic,
    // version, checksum, coverage vs. live length/mtime, per-probe bounds), so
    // a reader can only ever see a valid-but-older prefix — which the normal
    // append-reuse path then extends — or reject it and rescan.
    if let Some((covered_len, mtime)) = persist {
        let dir = path.parent().map(PathBuf::from).unwrap_or_default();
        with_session_mutation(&dir, || {
            if !session_deleted(&dir) && should_persist_sidecar(path, covered_len) {
                write_index_sidecar(
                    path,
                    covered_len,
                    mtime,
                    &probes,
                    latest_seq,
                    last_run_id.as_deref(),
                );
            }
        });
    }
    (probes, latest_seq, last_run_id)
}

/// The scan behind [`SessionStore::load_replay_window`].
///
/// Two passes over the same raw-line buffer. Holding 25 MB of `String`s is
/// cheap next to holding 115k parsed `Value` trees (50-100 MB), and it lets
/// the window selection stay exact without seeking: `eventSeq`/`type` are
/// read by substring probes, and only lines inside the selected window are
/// JSON-parsed.
fn load_replay_window_at(path: &PathBuf, mode: &ReplayMode) -> ReplayWindow {
    flush_delta_buffer(path);
    let (probes, latest_seq, last_run_id) = probe_index(path);
    let mut out = ReplayWindow::default();
    out.latest_seq = latest_seq;
    out.last_run_id = last_run_id;
    if probes.is_empty() {
        return out;
    }

    if let ReplayMode::Run {
        ref run_id,
        max_bytes,
    } = mode
    {
        return load_run_replay_at(path, &probes, out, run_id, *max_bytes);
    }

    // `After` (live-stream recovery) is kept frame-for-frame: it is small by
    // construction and its `limit`/`hasMore` contract is seq-based, so
    // coalescing there would change the recovery cursor semantics.
    // `After` (live-stream recovery) is kept **logical frame for logical
    // frame**: it is small by construction and its `limit`/`hasMore` contract
    // is seq-based, so coalescing there would change the recovery cursor
    // semantics. A durable coalesced delta line therefore counts as its
    // sub-frames here and is split back before it is returned.
    if let ReplayMode::After {
        after_seq,
        limit,
        max_bytes,
    } = *mode
    {
        // These are small cursor options, borrowed Copy fields only; the
        // session frames and the Run filter's String remain owned by caller.
        // How many logical frames of `p` sit past the cursor: 1 for an
        // ordinary line, the matching sub-frame count for a merged line.
        let subs_after = |p: &CachedProbe| -> usize {
            match &p.subs {
                Some(subs) => subs.iter().filter(|s| **s > after_seq).count(),
                None => usize::from(p.seq.map(|s| s > after_seq).unwrap_or(false)),
            }
        };
        let mut matching: usize = 0;
        let mut first_idx: Option<usize> = None;
        let mut last_idx: usize = 0;
        for (i, p) in probes.iter().enumerate() {
            let n = subs_after(p);
            if n == 0 {
                continue;
            }
            matching += n;
            if first_idx.is_none() {
                first_idx = Some(i);
            }
            last_idx = i;
        }
        out.total_after = matching;
        let Some(begin) = first_idx else { return out };
        let take = match limit {
            Some(n) if n > 0 => n,
            _ => usize::MAX,
        };
        // Read only as far as the lines holding the first `take` logical
        // frames (plus the non-matching lines interleaved before them). The
        // old code read the WHOLE matching range — with `afterSeq=0&limit=500`
        // on a 115k-line stream that slurped ~82 MB of raw lines to return 500
        // frames. A line that fails JSON parse is skipped (not counted toward
        // `taken`); the client then pages forward from the max returned seq
        // and re-covers the gap, so nothing is lost on pathological files.
        let mut read_end = begin;
        {
            let mut seen = 0usize;
            for i in begin..=last_idx {
                seen += subs_after(&probes[i]);
                if seen >= take {
                    read_end = i + 1;
                    break;
                }
            }
            if seen < take {
                read_end = last_idx + 1;
            }
        }
        let mut taken: usize = 0;
        let mut used: u64 = 0;
        // 【预算只能截尾，绝不能留洞】`read_probe_range` 的闭包无法中止迭代：超预算
        // 那一行被跳过后 `used` 不再增长，后面任何「放得下剩余预算」的小行都会被重新
        // 收进来，于是这一页在中间缺帧；而客户端按本页最大 seq 续拉（补帧链靠 seq
        // 连续推进），缺的那几帧永久丢失——正是「中间一段消息永远加载不出来」的形态。
        // 因此一旦超预算就整页截断成**连续前缀**，hasMore 仍由 total_after 保持诚实。
        let mut budget_exhausted = false;
        read_probe_range(path, &probes, begin, read_end, |line, idx| {
            let p = &probes[idx];
            if subs_after(p) == 0 {
                return;
            }
            if taken >= take {
                return; // still counted in total_after, just not returned
            }
            if let Some(budget) = max_bytes {
                if budget_exhausted {
                    return;
                }
                let need = used + p.len as u64;
                // Keep at least the head frame: an empty recovery page stalls
                // the client's zero-progress guard worse than a fat one, and
                // `total_after > events.len()` keeps hasMore truthful so the
                // paging loop resumes exactly where the budget stopped.
                if need > budget && taken > 0 {
                    budget_exhausted = true;
                    return;
                }
                used = need;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
                return;
            };
            // A merged line: keep only the sub-frames past the cursor, so a
            // client that resumed mid-batch gets exactly what it has not
            // seen — never the whole batch (which would re-render text it
            // already showed). An ordinary line: itself, unchanged.
            let parts = split_coalesced_delta(&v).unwrap_or_else(|| vec![v]);
            for sub in parts {
                let seq = sub
                    .get("eventSeq")
                    .and_then(|s| s.as_i64())
                    .unwrap_or(i64::MIN);
                if seq <= after_seq {
                    continue;
                }
                if taken >= take {
                    break;
                }
                out.events.push(sub);
                taken += 1;
            }
        });
        return out;
    }

    let (start, end) = match mode {
        ReplayMode::Rounds {
            before_seq, rounds, ..
        } => {
            // Eligible window: frames strictly older than the cursor. We keep
            // the full slice and re-check the predicate in pass 2 so a file
            // with out-of-order seqs still matches the old `filter` exactly.
            let eligible_end = match before_seq {
                Some(b) => probes
                    .iter()
                    .rposition(|p| p.seq.map(|s| s < *b).unwrap_or(false))
                    .map(|i| i + 1)
                    .unwrap_or(0),
                None => probes.len(),
            };
            let starts: Vec<usize> = probes[..eligible_end]
                .iter()
                .enumerate()
                .filter(|(_, p)| {
                    p.is_user
                        && before_seq
                            .map(|b| p.seq.map(|s| s < b).unwrap_or(false))
                            .unwrap_or(true)
                })
                .map(|(i, _)| i)
                .collect();
            out.total_rounds = starts.len();
            if starts.is_empty() {
                // 【无 user 帧 ≠ 无历史】续跑段/被截断的流/纯附件轮可能一条 user
                // 帧都没有（真实流实锤）。旧实现直接回空窗口 → handler 回
                // empty_envelope(events:[]) → 移动端把「空窗口」当「加载失败」
                // 降级 /messages 纯文本快照，过程轨迹全丢（用户三轮报障
                // 「历史只剩最终正文」）。回落为全窗投影：把全部合格帧当作
                // 一个无头轮返回（total_rounds=1 供 hasMore/remaining 契约自洽，
                // remaining=0 不再有可翻的更早页）。before_seq 过滤在 pass 2
                // 逐帧复核，语义与有 user 帧时完全一致。
                if eligible_end == 0 {
                    return out;
                }
                out.total_rounds = 1;
                out.remaining_rounds = 0;
                (0, eligible_end)
            } else {
                let want = if *rounds > 0 { *rounds } else { starts.len() };
                let take_from = starts.len().saturating_sub(want);
                out.remaining_rounds = take_from;
                (starts[take_from], eligible_end)
            }
        }
        ReplayMode::Tail { cap } => (probes.len().saturating_sub(*cap), probes.len()),
        ReplayMode::After { .. } | ReplayMode::Run { .. } => unreachable!("handled above"),
    };
    if start >= end {
        return out;
    }
    let (before_seq, max_bytes) = match mode {
        ReplayMode::Rounds {
            before_seq,
            max_bytes,
            ..
        } => (*before_seq, *max_bytes),
        _ => (None, None),
    };

    // ── Byte budget: keep the window's TAIL, page the head ────────────────
    // 【2026-11-25 移动端「过程与产物暂不可用」+ 加载慢真因之二】中继协议把整个
    // replay 响应装进【单个 WS res 帧】，后台设备侧读上限 16MB：一页 rounds 的
    // 合帧投影一旦超限，设备连接被切断 → 移动端 36s 超时 → 降级纯文本快照。
    // 响应体必须自限：超预算时丢掉窗口【头部】（保留含最终正文/done 的尾部），
    // 被丢的轮计入 remaining_rounds 并由 handler 置 hasMore，客户端用现成的
    // beforeSeq 翻页把头部逐页补回——不新增任何协议字段。
    // 尾行单独超预算也保留（空响应比超预算更糟：会触发降级快照丢全过程）。
    let mut page_start = start;
    if let Some(budget) = max_bytes {
        let mut used: u64 = 0;
        let mut cut = end; // first kept index
        for i in (start..end).rev() {
            let need = used + probes[i].len as u64;
            if need > budget && cut < end {
                break;
            }
            used = need;
            cut = i;
        }
        if cut > start {
            // Rounds dropped by the budget become pageable earlier rounds.
            // Headless streams have no user frames to count, but the dropped
            // head must still stay pageable: count one synthetic round so
            // `hasMore` remains truthful (the client pages it back with
            // `beforeSeq = firstSeq`, which works on any frame, user or not).
            let dropped_users = probes[start..cut].iter().filter(|p| p.is_user).count();
            out.remaining_rounds += if dropped_users > 0 { dropped_users } else { 1 };
            out.truncated = true;
            page_start = cut;
        }
    }
    if page_start >= end {
        return out;
    }

    // Pass 2: read only the selected byte range and parse only those lines. A
    // run of consecutive deltas with the same (kind, owner) is coalesced; any
    // other frame or a different owner flushes the run first, preserving
    // ordering and round boundaries exactly.
    //
    // WHY NOT "parse every line, then merge" (measured, 2026-12-08, 80.5 MB /
    // 548k-line real stream, debug build): pass 1 cold was 2.04 s and warm
    // 20 ms, yet a full `Rounds` window still cost **4.89 s warm** — i.e. the
    // bottleneck was never the scan, it was building a `serde_json::Value`
    // tree for every line of the window only to merge most of them away. A
    // coalesced delta run of N lines keeps ONE head `Value` and concatenates
    // the rest as raw text, so only the run head (plus every non-delta frame)
    // is ever parsed. `DeltaRun` keeps the identical projection contract as
    // `push_coalesced` — same `text`, same max `eventSeq`, same `coalesced`
    // count, same `seqs`/`lens` — it just gets there without the intermediate
    // trees.
    let mut run = DeltaRun::default();
    let mut delta_kind: Option<&'static str> = None;
    let mut delta_owner: u64 = 0;
    read_probe_range(path, &probes, page_start, end, |line, i| {
        let p = &probes[i];
        if let Some(b) = before_seq {
            if !p.seq.map(|s| s < b).unwrap_or(false) {
                return;
            }
        }
        if p.kind != delta_kind || (p.kind.is_some() && p.owner != delta_owner) {
            run.flush(&mut out.events);
            delta_kind = p.kind;
            delta_owner = p.owner;
        }
        if p.kind.is_some() {
            run.push(line, p);
        } else {
            // A non-delta frame must never be merged, so the run is already
            // flushed above; parse it as its own event.
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                out.events.push(v);
            }
        }
    });
    run.flush(&mut out.events);
    out
}

/// Re-read only one run from the existing seekable probe index. The UI retains
/// just the final answer while its process is compacted; expanding that answer
/// uses this view as the source of truth instead of retaining a second copy of
/// every tool result, reasoning buffer and sub-agent DOM in the renderer.
fn load_run_replay_at(
    path: &PathBuf,
    probes: &[CachedProbe],
    mut out: ReplayWindow,
    run_id: &str,
    max_bytes: Option<u64>,
) -> ReplayWindow {
    // Discover lineage before selecting lines. A grandchild can reach the disk
    // before its parent's first frame (parallel delegation), so a single
    // forward filter would permanently omit it. This map is REQUEST-scoped and
    // holds only the handful of lines with explicit parentRunId: no runId
    // String is added to every cached probe.
    let mut parent_by_run = std::collections::HashMap::<String, String>::new();
    let mut legacy_subagents = false;
    read_probe_range(path, probes, 0, probes.len(), |line, _| {
        if line.contains("\"parentRunId\"") {
            if let Ok(header) = serde_json::from_str::<ReplayHeader<'_>>(line) {
                if let (Some(id), Some(parent)) = (header.run_id, header.parent_run_id) {
                    // A cycle cannot gain membership through this relation:
                    // selection always starts at the exact requested run.
                    parent_by_run
                        .entry(id.into_owned())
                        .or_insert_with(|| parent.into_owned());
                }
            }
        } else if line.contains("\"invocationId\"") && line.contains("\"sub-") {
            if let Ok(header) = serde_json::from_str::<ReplayHeader<'_>>(line) {
                legacy_subagents |= header.args.invocation_id.is_some()
                    && header
                        .run_id
                        .as_deref()
                        .is_some_and(|id| id.starts_with("sub-"));
            }
        }
    });

    let is_descendant = |id: &str| {
        let mut current = id;
        let mut remaining = parent_by_run.len() + 1;
        while remaining > 0 {
            remaining -= 1;
            if current == run_id {
                return true;
            }
            let Some(parent) = parent_by_run.get(current) else {
                return false;
            };
            current = parent.as_str();
        }
        false
    };

    // Pass two uses the existing seekable offsets. Only selected JSON lines
    // are materialised, and the selected range, not the full log, is reread.
    let mut matching = std::collections::VecDeque::new();
    let mut first: Option<usize> = None;
    let mut last = 0usize;
    let mut used = 0u64;
    let mut legacy_parent_active = false;
    let mut incomplete_legacy = false;
    read_probe_range(path, probes, 0, probes.len(), |line, i| {
        let Ok(header) = serde_json::from_str::<ReplayHeader<'_>>(line) else {
            return;
        };
        let own = header.run_id.as_deref() == Some(run_id);
        let direct_child = header.parent_run_id.as_deref() == Some(run_id);
        let child = direct_child || header.run_id.as_deref().is_some_and(is_descendant);
        if header.frame_type == Some("user") {
            legacy_parent_active = false;
        } else if let Some(id) = header.run_id.as_deref() {
            if !id.starts_with("sub-") {
                legacy_parent_active = id == run_id;
            }
        }
        if own && header.frame_type == Some("done") {
            legacy_parent_active = false;
        }
        if legacy_subagents
            && legacy_parent_active
            && header.args.invocation_id.is_some()
            && header
                .run_id
                .as_deref()
                .is_some_and(|id| id.starts_with("sub-"))
            && header.parent_run_id.is_none()
        {
            // There is no durable parent field, so never guess from adjacency.
            incomplete_legacy = true;
        }
        if !(own || child) {
            return;
        }
        out.run_id_matched = true;
        first.get_or_insert(i);
        last = i;
        if max_bytes.is_none() {
            matching.push_back(i);
            return;
        }
        used = used.saturating_add(probes[i].len as u64);
        let budget = max_bytes.unwrap_or(0);
        while used > budget && !matching.is_empty() {
            let remove = matching.pop_front().expect("non-empty tail window");
            used = used.saturating_sub(probes[remove].len as u64);
            out.truncated = true;
        }
        matching.push_back(i);
    });
    if incomplete_legacy {
        out.truncated = true;
    }
    if first.is_none() {
        return out;
    };
    if matching.is_empty() {
        // The unlimited path already holds all offsets. This is only reachable
        // for a malformed zero-budget request; preserve one tail frame.
        matching.push_back(last);
        out.truncated = true;
    }
    let start = matching[0];
    let mut next = 0usize;
    let mut run = DeltaRun::default();
    let mut delta_kind: Option<&'static str> = None;
    let mut delta_owner = 0;
    read_probe_range(path, probes, start, last + 1, |line, i| {
        if matching.get(next).copied() != Some(i) {
            return;
        }
        next += 1;
        let p = &probes[i];
        if p.kind != delta_kind || (p.kind.is_some() && p.owner != delta_owner) {
            run.flush(&mut out.events);
            delta_kind = p.kind;
            delta_owner = p.owner;
        }
        if p.kind.is_some() {
            run.push(line, p);
        } else if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            out.events.push(v);
        }
    });
    run.flush(&mut out.events);
    out
}

/// The `text` of a delta line, borrowed from the input when it has no escapes.
///
/// `serde_json` hands back `Cow::Borrowed` for an escape-free string (the
/// common case for a token delta) and `Cow::Owned` only when it actually has to
/// unescape — so this is both **correct** for `\"` / `\n` / `\uXXXX` and
/// allocation-free on the hot path. A substring scan would have been faster
/// still, but it returns the *raw* (still-escaped) bytes and would corrupt
/// every frame containing an escape.
#[derive(serde::Deserialize)]
struct TextOnly<'a> {
    #[serde(borrow, default)]
    text: Option<std::borrow::Cow<'a, str>>,
}

/// The fields of a **non-head** delta member that the coalesced projection
/// needs. Deserialising into this instead of a `serde_json::Value` is the whole
/// point: serde skips every other field with `IgnoredAny` (no allocation, no
/// tree), so the 548k lines that used to each build a `Value` — 2-4x the raw
/// JSON in size — now cost one small struct.
#[derive(serde::Deserialize)]
struct DeltaMember {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    seqs: Option<Vec<i64>>,
    #[serde(default)]
    lens: Option<Vec<u64>>,
    #[serde(default)]
    coalesced: Option<u64>,
}

/// Streaming accumulator for one run of consecutive same-owner deltas.
///
/// Replaces the old "parse every line into a `Vec<Value>`, then merge" shape
/// (measured 4.89 s warm on an 80.5 MB / 548k-line real stream, while pass 1
/// was only 20 ms). Only the run **head** is parsed into a `Value` — it
/// carries the owner fields (`phase`, `runId`, `createdAt`, `args`) every
/// member would otherwise duplicate — and every following member contributes
/// just its text and bookkeeping. The emitted frame is identical to what
/// `push_coalesced` produced from fully parsed trees.
#[derive(Default)]
struct DeltaRun {
    head: Option<serde_json::Value>,
    /// Members seen so far — NOT the same as `merged_count`, which sums each
    /// member's own `coalesced` sub-frame count.
    members: usize,
    text: String,
    max_seq: i64,
    merged_count: usize,
    seqs: Vec<serde_json::Value>,
    lens: Vec<serde_json::Value>,
}

impl DeltaRun {
    fn push(&mut self, line: &str, p: &CachedProbe) {
        // A durable **merged** line (the index flagged it via `subs`) carries
        // its own `seqs`/`lens`/`coalesced`, so it needs the typed parse. Every
        // other line is a single sub-frame of its own: its `seqs`/`lens` entries
        // are derived from the probe and its `text` from a typed borrow, so the
        // wider deserialise (which allocates up to two `Vec`s per line) is
        // skipped. That is the 548k-line path this exists for.
        if p.subs.is_none() {
            self.merged_count += 1;
            self.members += 1;
            if let Some(s) = p.seq {
                self.seqs.push(serde_json::json!(s));
            }
            let text = serde_json::from_str::<TextOnly>(line)
                .ok()
                .and_then(|m| m.text);
            self.lens.push(serde_json::json!(text
                .as_deref()
                .map(|t| t.len())
                .unwrap_or(0)));
            if self.head.is_none() {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                    // The head contributes every owner field; its `text` is
                    // re-assembled in `flush` from `text` + the appended tail.
                    self.head = Some(v);
                    if let Some(s) = p.seq {
                        self.max_seq = s;
                    }
                }
                return;
            }
            if let Some(t) = text {
                self.text.push_str(&t);
            }
            if let Some(s) = p.seq {
                self.max_seq = self.max_seq.max(s);
            }
            return;
        }

        let member = serde_json::from_str::<DeltaMember>(line).ok();
        let member_count = member
            .as_ref()
            .and_then(|m| m.coalesced)
            .map(|c| c as usize)
            .unwrap_or(1);
        self.merged_count += member_count;
        self.members += 1;

        match member
            .as_ref()
            .and_then(|m| m.seqs.as_ref().zip(m.lens.as_ref()))
        {
            Some((s, l)) if s.len() == l.len() && !s.is_empty() => {
                self.seqs.extend(s.iter().map(|x| serde_json::json!(x)));
                self.lens.extend(l.iter().map(|x| serde_json::json!(x)));
            }
            // Bookkeeping present but inconsistent: derive it from the frame.
            _ => {
                if let Some(s) = p.seq {
                    self.seqs.push(serde_json::json!(s));
                }
                let text_len = member
                    .as_ref()
                    .and_then(|m| m.text.as_deref())
                    .map(|t| t.len())
                    .unwrap_or(0);
                self.lens.push(serde_json::json!(text_len));
            }
        }

        if self.head.is_none() {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                // The head contributes every owner field; its `text` is
                // re-assembled in `flush` from `text` + the appended tail.
                self.head = Some(v);
                if let Some(s) = p.seq {
                    self.max_seq = s;
                }
            }
            return;
        }
        // Non-head member: append its unescaped text and move the run cursor.
        if let Some(t) = member.as_ref().and_then(|m| m.text.as_deref()) {
            self.text.push_str(t);
        }
        if let Some(s) = p.seq {
            self.max_seq = self.max_seq.max(s);
        }
    }

    fn flush(&mut self, out: &mut Vec<serde_json::Value>) {
        let Some(mut first) = self.head.take() else {
            *self = DeltaRun::default();
            return;
        };
        // A single-member run is emitted unchanged — exactly what
        // `push_coalesced` did with `run.len() == 1` (no `coalesced` marker,
        // no `seqs`/`lens`, no text rewrite).
        if self.members <= 1 {
            out.push(first);
            *self = DeltaRun::default();
            return;
        }
        if let Some(obj) = first.as_object_mut() {
            let mut text = String::new();
            if let Some(t) = obj.get("text").and_then(|v| v.as_str()) {
                text.push_str(t);
            }
            text.push_str(&self.text);
            obj.insert("text".into(), serde_json::Value::String(text));
            if self.max_seq > 0 {
                obj.insert("eventSeq".into(), serde_json::json!(self.max_seq));
            }
            // Derived-view marker: the durable log is never rewritten. The
            // frontend ignores unknown fields.
            obj.insert("coalesced".into(), serde_json::json!(self.merged_count));
            // Keep the sub-frame arrays consistent with the merged text so the
            // result can be re-projected (older page / second pass) losslessly.
            if !self.seqs.is_empty() {
                obj.insert(
                    "seqs".into(),
                    serde_json::Value::Array(std::mem::take(&mut self.seqs)),
                );
                obj.insert(
                    "lens".into(),
                    serde_json::Value::Array(std::mem::take(&mut self.lens)),
                );
            }
        }
        out.push(first);
        *self = DeltaRun::default();
    }
}

/// Walk the raw lines covering probe indices `[begin, end)` with one
/// contiguous seek+read: the stream file is written in probe order, so the
/// window is a single byte range `[probes[begin].off, probes[end-1].off +
/// probes[end-1].len)`. Lines that are not valid UTF-8 are skipped exactly as
/// the historical `BufReader::lines()` pass did (they could never parse as
/// JSON either), and the index walk stays in lockstep because the scan that
/// built the index skipped them too.
///
/// Streaming (`FnMut(&str, usize)`) rather than returning a `Vec<String>`:
/// the old shape allocated a `String` per line — a full `clone` of the read
/// buffer plus the `Vec` holding all of them — before the caller parsed a
/// single one. On an 80.5 MB window that is 548k allocations and a second full
/// copy of the payload, for lines that are then mostly merged away. `i` is the
/// probe index of the line, so callers pair each line with its probe without a
/// second walk.
///
/// ## Pairing is by BYTE OFFSET, never by counting
///
/// 【2026-12-08 code review P0】This used to pair the Nth physical line with
/// `probes[begin + N]`. That is only correct while every physical line has a
/// probe, and pass 1 deliberately does NOT give one to an **empty** line
/// (`if text.is_empty() { continue; }` — it cannot start with `{`) nor to an
/// **invalid-UTF-8** line. A single blank line anywhere in the window therefore
/// shifted every later line onto its neighbour's probe: a `text` delta got a
/// `reason` probe's `kind`/`owner`/`seq`, so runs merged across owners and the
/// cursor moved wrong — and at the end of the range the index ran past
/// `probes.len()` and **panicked** (`index out of bounds: the len is 5 but the
/// index is 5`), taking down the request.
///
/// The probe's own `off` is the authoritative anchor: it is the exact file
/// offset pass 1 recorded for that line, so walking by offset can never
/// desync no matter what pass 1 chose to skip. Offsets are monotonic, so this
/// is an O(1) advance per line with no extra scan.
fn read_probe_range<F>(path: &PathBuf, probes: &[CachedProbe], begin: usize, end: usize, mut f: F)
where
    F: FnMut(&str, usize),
{
    if begin >= end || begin >= probes.len() {
        return;
    }
    let end_idx = end.min(probes.len()) - 1;
    let from = probes[begin].off;
    let to = probes[end_idx].off + probes[end_idx].len as u64;
    let Ok(file) = std::fs::File::open(path) else {
        return;
    };
    let mut reader = BufReader::new(file);
    {
        use std::io::{Seek, SeekFrom};
        if reader.seek(SeekFrom::Start(from)).is_err() {
            return;
        }
    }
    let mut off = from;
    // Cursor into `probes`, advanced by matching `probes[idx].off` against the
    // offset of the line just read. Starts at `begin`, whose probe is by
    // construction the one anchored at `from`.
    let mut idx = begin;
    let mut buf: Vec<u8> = Vec::new();
    while off < to {
        buf.clear();
        let line_off = off;
        let n = match std::io::BufRead::read_until(&mut reader, b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n as u64,
        };
        off += n;
        // Trim the terminator in place: no allocation, the same buffer serves
        // the next line.
        let mut len = buf.len();
        while len > 0 && (buf[len - 1] == b'\n' || buf[len - 1] == b'\r') {
            len -= 1;
        }
        // Skip forward to the probe that actually owns this byte offset. A
        // line pass 1 refused to index (empty, invalid UTF-8, or a partial
        // tail) simply has no probe at `line_off`, so this advances past it
        // instead of consuming a probe that belongs to a later line.
        while idx < probes.len() && probes[idx].off < line_off {
            idx += 1;
        }
        if idx >= probes.len() || probes[idx].off != line_off {
            // No probe anchors this exact offset: pass 1 skipped this line, so
            // there is nothing to pair it with. Do NOT consume a probe.
            continue;
        }
        let Ok(text) = std::str::from_utf8(&buf[..len]) else {
            continue;
        };
        if text.is_empty() {
            continue;
        }
        let i = idx;
        idx += 1;
        f(text, i);
    }
}

/// Unified session directory prefix, identical to the Java kernel's
/// `SessionLocator.PREFIX_WORK`. Session folders are the only `work-`
/// prefixed entries under a sessions root; anything else (scheduled task files,
/// tool scratch dirs) must never be listed as a session.
pub const PREFIX_WORK: &str = "work-";

/// Per-session task-checklist file name (Java's `TodoTalent.TODO_FILE_NAME`).
///
/// Lives **inside the session directory**, next to `<sid>.messages.ndjson` —
/// not in the workspace. Keeping the name in one place is what stops the
/// `todowrite` tool and the `/web/chat/todos` endpoint from drifting apart
/// again (see `ToolContext::todo_file`).
pub const TODO_FILE_NAME: &str = "TODO.md";

/// Resolve the checklist path: the session directory when known, otherwise the
/// legacy workspace path. The single source for `ToolContext::todo_file`, the
/// ReAct staleness reminder, and any other consumer — keeping the resolution in
/// one place is what stops them drifting apart (a list written by one reader
/// invisible to another was the original bug).
pub fn todo_path(session_dir: Option<&std::path::Path>, workspace: &std::path::Path) -> PathBuf {
    match session_dir {
        Some(dir) => dir.join(TODO_FILE_NAME),
        None => workspace.join(".gwork").join(TODO_FILE_NAME),
    }
}

/// Directory name that holds every delegated run's scratch checklist **inside
/// the owning session's directory**.
pub const SUBAGENTS_DIR_NAME: &str = "subagents";

/// Private scratch directory for one delegated run's checklist.
///
/// A sub-agent has no session storage of its own, so [`todo_path`] handed
/// **every** one of them the workspace-level `.gwork/TODO.md` — a single file
/// shared by all parallel sub-agents of a run and by every CLI/ACP session in
/// the workspace. `todowrite` replaces the whole file, so two `general`
/// sub-agents planning at the same time overwrote each other's lists, and a
/// sub-agent's list showed up as (or wiped) another run's. Each delegated run
/// therefore gets its own directory.
///
/// It lives **inside the owning session's directory**
/// (`<session_dir>/subagents/<run_id>`), not under `<workspace>/.gwork/`: a run
/// that dies abnormally (crash, kill, power loss) leaves its scratch list
/// behind, and a workspace-level directory has no owner to clean it up — every
/// such run would add another permanent directory to the workspace. Deleting the
/// session removes the whole tree (`SessionStore::delete_session` →
/// `remove_dir_all`), so leftovers disappear with the conversation that made
/// them.
///
/// `session_dir` is the **owning** session's directory — the real conversation's,
/// for a nested delegation too. Callers with no session storage at all (CLI
/// one-shots, ACP) pass `None` and fall back to `<workspace>/.gwork/subagents/`,
/// which keeps those modes working.
pub fn subagent_scratch_dir(
    session_dir: Option<&std::path::Path>,
    workspace: &std::path::Path,
    run_id: &str,
) -> PathBuf {
    let root = match session_dir {
        Some(dir) => dir.join(SUBAGENTS_DIR_NAME),
        None => workspace.join(".gwork").join(SUBAGENTS_DIR_NAME),
    };
    root.join(sanitise_run_id(run_id))
}

/// [`subagent_scratch_dir`] plus the checklist file name.
pub fn subagent_todo_path(
    session_dir: Option<&std::path::Path>,
    workspace: &std::path::Path,
    run_id: &str,
) -> PathBuf {
    subagent_scratch_dir(session_dir, workspace, run_id).join(TODO_FILE_NAME)
}

/// Drop one delegated run's scratch directory, then the `subagents` parent when
/// it is now empty. Best effort by design: a failed removal only leaves a stale
/// directory behind, and it is removed with the session anyway.
pub fn remove_subagent_scratch(
    session_dir: Option<&std::path::Path>,
    workspace: &std::path::Path,
    run_id: &str,
) {
    let dir = subagent_scratch_dir(session_dir, workspace, run_id);
    let _ = std::fs::remove_dir_all(&dir);
    // `remove_dir` (not `remove_dir_all`) succeeds only on an empty directory,
    // so a sibling sub-agent's scratch list is never touched.
    if let Some(parent) = dir.parent() {
        let _ = std::fs::remove_dir(parent);
    }
}

/// Directory name of one run's private scratch area, inside the owning
/// session's directory (`<session_dir>/scratch/<run_id>`).
///
/// This is where a run's throwaway files belong: probe scripts, one-off
/// diagnostics, intermediate dumps. It used to have no home at all, so models
/// dropped them at the workspace root (`probe.js`, `_mut_*.cjs`,
/// `.tmp_*.js`…) and the user had to hand-delete them before every commit.
/// The earlier fix only hid those names from the change panel; the files
/// stayed on disk and in `git status`. A session-owned directory has an
/// owner: the run deletes it on completion, and deleting the session removes
/// whatever a crash left behind.
pub const SCRATCH_DIR_NAME: &str = "scratch";
/// Directory name of the no-session fallback (`<workspace>/.gwork/scratch`).
///
/// CLI one-shots and ACP runs have no session storage. Their scratch still
/// must not land at the workspace root, and `.gwork` is already gitignored
/// and excluded from the change ledger, so leftovers there never show up in a
/// commit.
pub const WORKSPACE_SCRATCH_DIR_NAME: &str = ".gwork";

/// Private scratch directory for one run's throwaway files.
///
/// `session_dir` is the **owning** session's directory — the real
/// conversation's, for a delegated run too (a sub-agent's own `session_dir`
/// is `None`; passing the parent's is what keeps its scratch inside the
/// conversation that spawned it). Callers with no session storage at all
/// (CLI one-shots, ACP) pass `None` and fall back to
/// `<workspace>/.gwork/scratch/<run_id>`.
///
/// `run_id` is caller data, so it is sanitised: a path assembled from it can
/// never leave the scratch root.
pub fn run_scratch_dir(
    session_dir: Option<&std::path::Path>,
    workspace: &std::path::Path,
    run_id: &str,
) -> PathBuf {
    let root = match session_dir {
        Some(dir) => dir.join(SCRATCH_DIR_NAME),
        None => workspace
            .join(WORKSPACE_SCRATCH_DIR_NAME)
            .join(SCRATCH_DIR_NAME),
    };
    root.join(sanitise_run_id(run_id))
}

/// Drop one run's scratch directory, then the `scratch` parent when it is now
/// empty. Best effort by design: a failed removal only leaves a stale
/// directory behind, and a session-owned one is removed with the session
/// anyway.
pub fn remove_run_scratch(
    session_dir: Option<&std::path::Path>,
    workspace: &std::path::Path,
    run_id: &str,
) {
    let dir = run_scratch_dir(session_dir, workspace, run_id);
    let _ = std::fs::remove_dir_all(&dir);
    // `remove_dir` (not `remove_dir_all`) succeeds only on an empty directory,
    // so a sibling run's scratch is never touched.
    if let Some(parent) = dir.parent() {
        let _ = std::fs::remove_dir(parent);
    }
}

/// Deletes one run's scratch directory on unwind, unless [`finish`](Self::finish)
/// already did.
///
/// The cleanup used to be a bare call after `agent.run().await`. A normal
/// return reaches it; a panic inside the run unwinds past it and the directory
/// the prompt just advertised stays on disk. Arming the guard *before* the run
/// starts makes unwind fire the same removal.
///
/// It must not fire on every drop. A suspension (ask_user / HITL) keeps the
/// run id, and the resumed segment's prompt names the same directory — deleting
/// it at the suspension boundary would wipe files the model was told would
/// still be there. Callers therefore [`finish`](Self::finish) only when the run
/// is actually over, and [`retain`](Self::retain) when a later segment still
/// owns the directory. Drop is the panic backstop, not the normal path.
///
/// Best effort, same as [`remove_run_scratch`]: a removal that fails leaves one
/// stale directory, and a session-owned one still dies with the session.
pub struct RunScratchGuard {
    session_dir: Option<std::path::PathBuf>,
    workspace: std::path::PathBuf,
    run_id: String,
    armed: bool,
}

impl RunScratchGuard {
    pub fn arm(
        session_dir: Option<&std::path::Path>,
        workspace: &std::path::Path,
        run_id: &str,
    ) -> Self {
        Self {
            session_dir: session_dir.map(|p| p.to_path_buf()),
            workspace: workspace.to_path_buf(),
            run_id: run_id.to_string(),
            armed: true,
        }
    }

    /// The run is over (completed, cancelled, errored, turn ceiling). Delete
    /// now rather than waiting for drop, so a caller can assert the directory
    /// is gone before this guard goes out of scope.
    pub fn finish(&mut self) {
        if self.armed {
            self.armed = false;
            remove_run_scratch(
                self.session_dir.as_deref(),
                &self.workspace,
                &self.run_id,
            );
        }
    }

    /// A later segment of the same run still advertises this directory (a
    /// suspension resumes with the same run id). Dropping this guard must not
    /// delete it.
    pub fn retain(&mut self) {
        self.armed = false;
    }
}

impl Drop for RunScratchGuard {
    fn drop(&mut self) {
        if self.armed {
            remove_run_scratch(
                self.session_dir.as_deref(),
                &self.workspace,
                &self.run_id,
            );
        }
    }
}

/// `run_id` becomes a directory name, so every character that is not a plain
/// name character is folded to `_`. The kernel builds the ids itself (`sub-<8
/// hex>`), but a path assembled from caller data must never be able to leave the
/// scratch root (`../`, an absolute path, a drive letter, a separator).
fn sanitise_run_id(run_id: &str) -> String {
    let cleaned: String = run_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "run".to_string()
    } else {
        cleaned
    }
}

/// A stored message in ndjson format (compatible with Java kernel).
///
/// ## Two body fields, on purpose
///
/// The Java kernel persists the two roles with *different* field names:
/// `AssistantMessage` writes its body under `text` (its `getText()` falls back
/// to `content` only when `text` is absent), while `UserMessage` writes both a
/// `blocks` array and a flat `content` string. A reader that only knows
/// `content` therefore sees every historical assistant line as empty — which
/// is exactly the defect that made reopened sessions show user bubbles with
/// blank assistant replies.
///
/// So: **read** `text` first, fall back to `content`; **write** both fields
/// (Java's `getText()` prefers `text`, its messages endpoint reads `content`,
/// so dual-writing keeps both kernels' readers satisfied in both directions).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredMessage {
    pub role: String,
    #[serde(default)]
    pub content: String,
    /// Java `AssistantMessage` body field. Absent on lines written by this
    /// kernel before the dual-write fix and on `UserMessage` lines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Java `UserMessage` content blocks. Written so the Java kernel's
    /// polymorphic `ChatMessage.fromJson` can rebuild user messages from
    /// lines this kernel appended (it deserializes `blocks`, not `content`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocks: Option<Vec<serde_json::Value>>,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
}

impl StoredMessage {
    /// Effective message body: Java's `text` field wins, `content` is the
    /// fallback (mirrors `AssistantMessage.getText()`'s own precedence).
    pub fn body(&self) -> &str {
        match self.text.as_deref() {
            Some(t) if !t.is_empty() => t,
            _ => &self.content,
        }
    }

    /// True for suspension placeholders ("waiting for user answer" lines the
    /// Java kernel persists when a run suspends). They must stay visible in
    /// the message list (they are the history anchor of question cards) but
    /// must never enter the LLM working memory — see Java
    /// `PendingNoticeFilter` for the same rule.
    pub fn is_pending_notice(&self) -> bool {
        if self.role != "ASSISTANT" {
            return false;
        }
        let flagged = self
            .metadata
            .as_ref()
            .and_then(|m| m.get("_pendingNotice"))
            .map(|v| v.as_i64().unwrap_or(0) != 0)
            .unwrap_or(false);
        if flagged {
            return true;
        }
        let body = self.body().trim();
        body == "等待用户回答" || body == "敏感操作，需要人工介入确认"
    }
}

/// Session metadata (list entry).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionMeta {
    pub id: String,
    pub title: String,
    #[serde(rename = "lastActivity")]
    pub last_activity: i64,
}

/// One page of a paged session listing (see [`SessionStore::list_sessions_paged`]).
///
/// `total` counts every session the filter admitted, so a client can size its
/// "load more" affordance without walking the rest of the list.
#[derive(Debug, Clone)]
pub struct SessionPage {
    pub items: Vec<SessionMeta>,
    /// Sessions admitted by the filter, before the window was cut.
    pub total: usize,
    /// More sessions remain after this window.
    pub has_more: bool,
}

/// 【2026-12-13】引擎工具记录的标题行。
///
/// 这个字符串是**注入侧与剥离侧的契约锚点**：注入端（轮次边界注记）用它开头，
/// 剥离端（[`strip_engine_tool_trace`]）用它定位整块并删除。
pub const ENGINE_TOOL_TRACE_MARKER: &str = "【上一轮实际执行的工具记录】";

/// 【2026-12-13】剥离侧的判据短语——刻意不含【】，这样模型把标题写成
/// `**【上一轮实际执行的工具记录】**`、`上一轮实际执行的工具记录：` 等各种变体也能命中。
const ENGINE_TOOL_TRACE_PHRASE: &str = "上一轮实际执行的工具记录";

/// 【2026-12-13】把「引擎工具记录」整块从**模型输出/落盘正文**里剥掉。
///
/// WHY 必须有这一层（用户报障「有时回答最后会输出这种的，不需要输出这种」）：
/// 2026-12-08 的假完成修复把 `metadata.toolTrace` 渲染成一段「【上一轮实际执行的
/// 工具记录】…」**直接粘在 ASSISTANT 正文尾巴上**再进历史。模型读到的就是「我自己
/// 上一轮的回复长这样」——纯粹的 in-context 格式模仿，于是它在下一轮回复末尾照样
/// 吐一段同款记录（实锤：`.gwork/sessions/work-mxndpzjc`、`work-mxg17j9h`、
/// `work-mxesgqwk` 的 ASSISTANT 行正文里都有这段，work-mxg17j9h 里出现 4 次）。
/// 更糟的是它会**落盘**：落盘后的正文又成了下一轮的被注入对象，于是越滚越多。
///
/// 注入点已迁到 user 角色的引擎注记（见 `server/mod.rs::turn_boundary_note`），
/// 这一层是防复发的兜底：模型偶尔仍会仿写时，正文与落盘里一律不留痕迹。
///
/// 保守规则：只删「标题行 + 紧跟的 `- ` 列表行 / 空轨迹说明行」，块外的正文原样保留
/// （模型可能在块后面又写了几句真话，不能整段砍掉）。没有该短语时逐字节零改动。
pub fn strip_engine_tool_trace(text: &str) -> String {
    if !text.contains(ENGINE_TOOL_TRACE_PHRASE) {
        return text.to_string();
    }
    let mut kept: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in text.lines() {
        let t = line.trim_start();
        if t.contains(ENGINE_TOOL_TRACE_PHRASE) {
            skipping = true;
            continue;
        }
        if skipping {
            // 列表项（`- bash（成功）：…`）与空轨迹说明（`（本轮未执行任何工具…）`）
            // 属于同一块；块在第一条别的正文行处结束。
            if t.starts_with("- ") || t.starts_with("（本轮未执行任何工具") {
                continue;
            }
            skipping = false;
        }
        kept.push(line);
    }
    kept.join("\n").trim_end().to_string()
}

/// 【2026-12-08】把一条 ASSISTANT 行的 `metadata.toolTrace` 渲染成**引擎注记**文本。
///
/// 返回 None 的两种情况（都退化为改动前的逐字行为）：
/// 1. 非 ASSISTANT 行；
/// 2. 老会话——该字段在改动前不存在。
///
/// 空数组**不是** None：它表示「上一轮一个工具都没跑」，恰恰是最该让模型知道的事实，
/// 所以渲染成一句明确的「本轮未执行任何工具」，不能静默丢弃。
///
/// 文案刻意写成**事实陈述**而非指令：模型需要的只是「上一轮到底跑没跑工具」这个
/// 客观记录，指令性内容（必须重新验证）由轮次边界注入统一负责（见
/// `server/mod.rs` 的 `turn_boundary_note`）。
///
/// 【2026-12-13】这段文字**只允许出现在 user 角色的引擎注记里**，绝不能再拼回
/// ASSISTANT 正文——那正是模型照着仿写「上一轮实际执行的工具记录」的示范源。
fn tool_trace_summary(m: &StoredMessage) -> Option<String> {
    if m.role != "ASSISTANT" {
        return None;
    }
    let trace = m.metadata.as_ref()?.get("toolTrace")?;
    render_tool_trace(trace.as_array()?)
}

/// 【2026-12-24】把 `metadata.toolTrace` 数组（`[{tool, ok, summary}]`）渲染成引擎注记。
///
/// 抽出来是因为定时任务改成「每轮只带上一轮」之后，跨轮工具证据的来源变了：原来是
/// 「会话里最后一条 ASSISTANT 行」，现在必须**按 runId** 取上一轮那一条（见
/// [`SessionStore::last_tool_trace_of_run`]）。两条路径共用同一份渲染，口径才不会分叉。
pub fn render_tool_trace(arr: &[serde_json::Value]) -> Option<String> {
    let mut lines = Vec::with_capacity(arr.len());
    for item in arr.iter().take(TOOL_TRACE_MAX_ENTRIES) {
        let name = item.get("tool").and_then(|v| v.as_str()).unwrap_or("?");
        let ok = item.get("ok").and_then(|v| v.as_bool()).unwrap_or(true);
        let summary = item.get("summary").and_then(|v| v.as_str()).unwrap_or("");
        let mark = if ok { "成功" } else { "失败" };
        if summary.is_empty() {
            lines.push(format!("- {name}（{mark}）"));
        } else {
            lines.push(format!("- {name}（{mark}）：{summary}"));
        }
    }
    let overflow = arr.len().saturating_sub(TOOL_TRACE_MAX_ENTRIES);
    if overflow > 0 {
        lines.push(format!("- ……另有 {overflow} 次工具调用未列出"));
    }
    let body = if lines.is_empty() {
        "（本轮未执行任何工具——上面的结论没有任何工具输出作为依据）".to_string()
    } else {
        lines.join("\n")
    };
    Some(format!(
        "{ENGINE_TOOL_TRACE_MARKER}以下是上一轮（本条回复生成时）真实调用过的工具及其结果摘要，\
         供你判断上面的结论是否有据：\n{body}\n\
         （本段是内核自动附加的历史注记，不是你写过的文字：不得在你的回复里复述标题、\
         引用这份列表或仿写这种记录格式。）"
    ))
}

/// 【2026-12 DeepSeek】把落盘的 `metadata.reasoningContent` 还原成消息上的
/// `reasoning_content`。
///
/// WHY 必须还原：官方 thinking mode 规定，带 tools 的请求要把**所有先前轮次**的
/// `reasoning_content` 完整回传，缺一条就 400（`The reasoning_content in the
/// thinking mode must be passed back to the API`）。而跨轮历史是本函数重建的——
/// 若这里恒为 `None`，用户直接配官方 API 时**第二句话**就会 400，与用不用中转无关。
///
/// 老会话没有该字段 → `None` → wire 上逐字节零变化。非 ASSISTANT 行也恒为 `None`：
/// 思维链只可能由 assistant 产出，user/system 行带它只会被严格网关判未知字段。
fn stored_reasoning(m: &StoredMessage) -> Option<String> {
    if m.role != "ASSISTANT" {
        return None;
    }
    let raw = m.metadata.as_ref()?.get("reasoningContent")?.as_str()?;
    // 空串按「没有」处理：写入侧已经跳过空值，这里再兜一次，保证任何来源的
    // 空值都不会变成一个 `reasoning_content: ""` 字段发出去。
    (!raw.is_empty()).then(|| raw.to_string())
}

/// 【2026-12 DeepSeek】该 ASSISTANT 行是否由**内核代写**（错误提示 / 撞顶通知），
/// 而不是模型自己的输出。
///
/// WHY 必须能区分：官方 thinking mode 规定，带 tools 的请求里**任何一条**先前
/// assistant 消息缺 `reasoning_content` 都直接 400（`The reasoning_content in the
/// thinking mode must be passed back to the API.`，且官方明确「即使那一轮没有工具
/// 调用也一样」）。而内核代写的提示行**不可能**有对应的思维链——它不是模型生成的。
/// 把它留在重放历史里，就等于每轮都往请求里塞一条必然缺字段的 assistant 消息：
/// 直连官方必 400；走中转则被补成一个单空格占位符，模型那一轮等于零 CoT，
/// 只能重头推理。
///
/// 处理方式与 `is_pending_notice` 同形：**落盘照旧**（UI 历史与 messages 端点
/// 仍要看到这条提示），**只是不进 LLM 工作记忆**。「上一轮跑挂了」这个信息不会
/// 因此丢失——`ctx.interrupted` + `resume_calibration` 已经在轮次边界注记里
/// 承载同一事实。
pub fn is_engine_generated(m: &StoredMessage) -> bool {
    m.role == "ASSISTANT"
        && m.metadata
            .as_ref()
            .and_then(|md| md.get("engineGenerated"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
}

/// 【2026-12-08】注入历史的工具轨迹最多列几条。
///
/// 逐条列全会在 30 条历史窗口里吃掉大量 token（每条轨迹都带一段结果摘要），
/// 而模型真正需要的是「有没有证据、大概是什么工具、结果如何」这个量级。超出的
/// 部分只给计数。
const TOOL_TRACE_MAX_ENTRIES: usize = 12;

/// 【2026-12-08】每条轨迹保留多少字符的结果摘要。
const TOOL_TRACE_SUMMARY_CHARS: usize = 200;

/// 【2026-12-08】从一次 run 结束时的 `messages` 派生工具轨迹，写入 ASSISTANT 行的
/// `metadata.toolTrace`。
///
/// WHY 走 `messages` 而不是给 `ReActResult` 加字段：`ReActResult` 有 17 处构造点，
/// 加字段要把每一条 return 都补一遍，漏一处就是编译错误或静默丢数据。而从消息数组
/// 派生是**无损**的——`to_chat_messages` 重建的历史里 `tool_calls` 恒为 None，所以
/// 任何带 `tool_calls` 的消息必然来自本次真实执行。
///
/// 生命周期/记账类工具（complete_task / ask_user / todowrite / todoread /
/// recall_history）被排除：它们不观测外部世界，记进去会让「我 todowrite 了所以我
/// 验证过」这种误判成立。
///
/// 调用方负责在**本轮新增**的消息范围内调用——历史前缀可能含上一轮 resume 带回的
/// 真实 tool_calls，重复计入会让轨迹虚增。
pub fn build_tool_trace(messages: &[crate::llm::ChatMessage]) -> Vec<serde_json::Value> {
    const NON_EVIDENCE: [&str; 5] = [
        "complete_task",
        "ask_user",
        "todowrite",
        "todoread",
        "recall_history",
    ];
    // tool_call_id → (工具名, 是否成功, 结果摘要)，按调用顺序保留。
    let mut order: Vec<(String, String, bool, String)> = Vec::new();
    for m in messages {
        if let Some(calls) = m.tool_calls.as_ref() {
            for tc in calls {
                if NON_EVIDENCE.contains(&tc.function.name.as_str()) {
                    continue;
                }
                order.push((
                    tc.id.clone(),
                    tc.function.name.clone(),
                    false,
                    String::new(),
                ));
            }
        }
        // tool 结果消息：按 tool_call_id 回填。`content` 是工具输出正文。
        if m.role == crate::llm::Role::Tool {
            let id = m.tool_call_id.clone().unwrap_or_default();
            let text = m.content_text();
            let failed = tool_result_looks_failed(&text);
            let summary = tool_result_tail_summary(&text, TOOL_TRACE_SUMMARY_CHARS);
            for entry in order.iter_mut() {
                if entry.0 == id {
                    entry.2 = !failed;
                    entry.3 = summary.clone();
                    break;
                }
            }
        }
    }
    order
        .into_iter()
        .map(|(_, name, ok, summary)| {
            serde_json::json!({ "tool": name, "ok": ok, "summary": summary })
        })
        .collect()
}

/// 【2026-12-08 code review P2 修复】工具结果是否看起来失败。
///
/// 旧实现是 `text.contains("[exit_code=1]") || starts_with("错误"/"Error"/"error:")`，
/// 有两个硬缺陷：
/// 1. **bash 根本不发那个串**。`tools/builtin/mod.rs` 的 `format_output` /
///    `run_background` 写的是 `[exit code: N]`（带空格、冒号），所以 `contains` 永远
///    匹配不到 —— 任何非零退出码都被记成「成功」。`=2` / `=127` 同理全漏。
/// 2. **`starts_with` 猜字符串**只覆盖了极少数文案（内置工具的错误前缀是
///    `operation failed:` / `Read failed:` / `Write failed:` / `File not found:` …），
///    一样全漏。
///
/// 注入给下一轮模型的是**方向性证据**，标错比不注入更糟（模型会以为上次验证通过了）。
/// 这里改为认 bash 的真实格式并解析退出码数字，**任何非 0 都算失败**（不再只认 1）。
/// 内置工具的错误文案只保留最稳的一条前缀匹配，不做全量猜测。
pub(crate) fn tool_result_looks_failed(text: &str) -> bool {
    if let Some(code) = parse_exit_code(text) {
        return code != 0;
    }
    // 无退出码的非 bash 工具：只认最稳的两条错误前缀（宁漏勿误判）。
    text.starts_with("错误") || text.starts_with("operation failed:")
}

/// 解析 bash 观测里的 `[exit code: N]`。只认最后一次出现（`run_background` 可能
/// 先由 `format_command_result` 写一次、再补一次），找不到返回 None。
fn parse_exit_code(text: &str) -> Option<i64> {
    const OPEN: &str = "[exit code:";
    let mut found = None;
    let mut rest = text;
    while let Some(at) = rest.find(OPEN) {
        rest = &rest[at + OPEN.len()..];
        let digits: String = rest
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '-')
            .collect();
        if let Ok(code) = digits.parse::<i64>() {
            found = Some(code);
        }
    }
    found
}

/// 【2026-12-08 code review P2 修复】结果摘要取**尾部**而非头部。
///
/// 旧实现取头部 200 字符——那是最没信息量的部分（`compress.rs` 自己写明「工具结论在
/// 尾部：`[exit_code=N]`、`BUILD SUCCESS`、`Tests run:`」，并为此把 tail 权重设得比 head
/// 高）。摘要的作用是让下一轮模型判断「上次这个工具到底成没成」，所以必须给结论那一段。
pub(crate) fn tool_result_tail_summary(text: &str, max_chars: usize) -> String {
    let flat = text.replace('\n', " ");
    let total = flat.chars().count();
    if total <= max_chars {
        return flat;
    }
    let tail: String = flat.chars().skip(total - max_chars).collect();
    format!("…{tail}")
}

/// Session manager handling persistence.
#[derive(Clone)]
pub struct SessionStore {
    base_dir: PathBuf,
}

impl SessionStore {
    pub fn new() -> Self {
        Self {
            base_dir: Settings::sessions_dir(),
        }
    }

    pub fn with_base(base: PathBuf) -> Self {
        Self { base_dir: base }
    }

    /// Validate a session ID (no path traversal).
    pub fn is_valid_id(id: &str) -> bool {
        !id.is_empty()
            && !id.contains("..")
            && !id.contains('/')
            && !id.contains('\\')
            && id.len() <= 128
    }

    /// Resolve a session's directory, **guaranteed to stay inside `base_dir`**.
    ///
    /// This is the single funnel every path in this module goes through
    /// (`messages_file`, `stream_file`, `context_file`, `session_dir_pub`, ...),
    /// so sanitizing here is what makes traversal impossible regardless of which
    /// HTTP handler forgot to validate. Handlers still validate up front — the
    /// Java kernel answers 400 for a bad `sessionId` and the frontend depends on
    /// that — but a missed check degrades to "writes into a flattened, harmless
    /// directory name" instead of "writes outside the sessions root".
    ///
    /// Confirmed exploitable before this guard: `POST /web/chat/context/select`
    /// with `sessionId=..\traversal-probe` created
    /// `~/.gwork/traversal-probe/context.json`. The attachment endpoints were
    /// worse, since they write user-supplied file bytes under the same path.
    fn session_dir(&self, id: &str) -> PathBuf {
        self.base_dir.join(sanitize_id(id))
    }

    /// Public accessor for the session directory (used by attachment/change APIs).
    pub fn session_dir_pub(&self, id: &str) -> PathBuf {
        self.session_dir(id)
    }

    fn messages_file(&self, id: &str) -> PathBuf {
        // The id is interpolated into the *file name* too, so it must be
        // sanitized here as well — a `..\x` id would otherwise escape through
        // the file-name segment even with a sanitized directory.
        let safe = sanitize_id(id);
        self.session_dir(id)
            .join(format!("{}.messages.ndjson", safe))
    }

    fn stream_file(&self, id: &str) -> PathBuf {
        let safe = sanitize_id(id);
        self.session_dir(id).join(format!("{}.stream.ndjson", safe))
    }

    /// List all sessions, sorted by last activity (newest first).
    ///
    /// Only `work-` prefixed directories are sessions: the Java kernel scans
    /// with the same `PREFIX_WORK` filter, and the sessions directory also
    /// holds non-session entries (`scheduled-tasks.json`, stray tool dirs) that
    /// would otherwise surface as phantom sessions in the sidebar.
    pub fn list_sessions(&self) -> Vec<SessionMeta> {
        self.list_sessions_in(&self.base_dir)
    }

    /// List sessions under an explicit directory (project-scoped listing).
    ///
    /// ## One read per session, not three
    ///
    /// The previous body did, for **every** session directory:
    ///   1. `read_to_string(msg_file)` purely to count non-blank lines;
    ///   2. `read_title_in` → `label.txt` / `title.txt` probes;
    ///   3. when neither existed, `load_messages_from_dir` read the **same**
    ///      ndjson a second time and `serde_json`-parsed **every** line just to
    ///      find the first `USER` message.
    ///
    /// On the benchmark home (383 sessions, 95 MB) that is two full reads plus a
    /// complete JSON parse of the whole corpus per `/web/chat/sessions` request —
    /// and the sidebar fires that request on every load, concurrently with a dozen
    /// project-scoped variants. It is the same defect class as `usage/stats`
    /// (which took `/web/chat/meta` from 1 ms to 2178 ms), just smaller.
    ///
    /// Now the file is read **once** and both the line count and the auto-title are
    /// derived from that single buffer, with the title scan stopping at the first
    /// `USER` line instead of parsing the entire history.
    pub fn list_sessions_in(&self, dir: &std::path::Path) -> Vec<SessionMeta> {
        // One `read_dir` plus one full ndjson read **per session**: the heaviest
        // request in the kernel, and the sidebar fires it on every load
        // concurrently with a dozen project-scoped variants. Off the worker.
        offload(move || self.list_sessions_in_blocking(dir))
    }

    /// Paged listing: only the requested window pays the title-resolution cost.
    ///
    /// ## Why this exists
    ///
    /// `list_sessions_in` resolves a title for **every** session on every call
    /// (`label.txt` probe, else a streaming scan of the ndjson). Mobile used to
    /// call it once per workspace root up front, so opening the sidebar cost
    /// `N_roots × N_sessions` file reads before a single row could render.
    ///
    /// Paging keeps the cheap part (a `read_dir` plus four `stat` calls per
    /// session) but defers title resolution to the window actually returned:
    /// the sidebar renders the newest `limit` rows immediately and pulls the
    /// rest on demand.
    ///
    /// `include` is applied **before** the window is cut, so a filtered-out
    /// session never consumes a slot and pages stay exactly `limit` long.
    /// An "empty shell" (no USER message) is still dropped after the cut — it
    /// cannot be detected without reading the ndjson — so a page may come back
    /// slightly short; `has_more` remains exact either way.
    ///
    /// `dir: None` lists the store's own base directory (the global area).
    ///
    /// The sort key is `(last_activity desc, id asc)`. The id tiebreak is not
    /// cosmetic: `read_dir` order is arbitrary, so two sessions sharing a
    /// millisecond could swap between two calls and make a row appear on both
    /// pages (or neither).
    pub fn list_sessions_paged(
        &self,
        dir: Option<&std::path::Path>,
        offset: usize,
        limit: usize,
        include: &dyn Fn(&str) -> bool,
    ) -> SessionPage {
        offload(move || self.list_sessions_paged_blocking(dir, offset, limit, include))
    }

    fn list_sessions_paged_blocking(
        &self,
        dir: Option<&std::path::Path>,
        offset: usize,
        limit: usize,
        include: &dyn Fn(&str) -> bool,
    ) -> SessionPage {
        let dir = dir.unwrap_or(&self.base_dir);
        let mut entries: Vec<(String, std::path::PathBuf, i64)> = Vec::new();
        let Ok(read) = std::fs::read_dir(dir) else {
            return SessionPage {
                items: Vec::new(),
                total: 0,
                has_more: false,
            };
        };
        for entry in read.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let id = entry.file_name().to_string_lossy().to_string();
            if !id.starts_with(PREFIX_WORK) {
                continue;
            }
            if !Self::is_valid_id(&id) {
                continue;
            }
            if !include(&id) {
                continue;
            }
            let last_activity = last_activity_of(&path, &id);
            entries.push((id, path, last_activity));
        }
        entries.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
        let total = entries.len();
        let start = offset.min(total);
        let end = start.saturating_add(limit).min(total);
        let mut items = Vec::new();
        for (id, path, last_activity) in entries.into_iter().skip(start).take(end - start) {
            // `None` = empty shell, skipped exactly as `list_sessions_in` skips it.
            let Some(title) = self.title_from_dir(&path, &id) else {
                continue;
            };
            items.push(SessionMeta {
                id,
                title,
                last_activity,
            });
        }
        SessionPage {
            items,
            total,
            has_more: end < total,
        }
    }

    fn list_sessions_in_blocking(&self, dir: &std::path::Path) -> Vec<SessionMeta> {
        let mut sessions = Vec::new();
        let Ok(entries) = std::fs::read_dir(dir) else {
            return sessions;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let id = entry.file_name().to_string_lossy().to_string();
            if !id.starts_with(PREFIX_WORK) {
                continue;
            }
            if !Self::is_valid_id(&id) {
                continue;
            }
            // Title resolution no longer reads the whole ndjson. `title_from_dir`
            // tries `label.txt`/`title.txt` first (tiny files) and only falls back
            // to a **streaming** scan that stops at the first `USER` line — the
            // Java kernel's `collectSessions` + `extractFirstUserMessage` shape.
            // A renamed session therefore costs zero ndjson reads, and an
            // auto-titled one costs a couple of lines instead of the full history.
            //
            // `None` means "empty shell" (no messages file, or one with no user
            // message): skipped, exactly as Java skips it, so the sidebar never
            // shows "New Session" ghosts.
            let Some(title) = self.title_from_dir(&path, &id) else {
                continue;
            };
            let last_activity = last_activity_of(&path, &id);
            sessions.push(SessionMeta {
                id,
                title,
                last_activity,
            });
        }
        sessions.sort_by(|a, b| b.last_activity.cmp(&a.last_activity));
        sessions
    }

    /// Resolve a session's display title, reading as little as possible.
    ///
    /// Precedence is unchanged (`label.txt` > `title.txt` > first user message >
    /// "New Session"), but the ndjson fallback is now **streaming**: it opens the
    /// file and stops at the first parsable `USER` line instead of slurping the
    /// whole history into a `String`. On the benchmark home (383 sessions, 95 MB)
    /// the old form read all 95 MB per `/web/chat/sessions` request — and the
    /// sidebar fires that request on every load, concurrently with a dozen
    /// project-scoped variants.
    ///
    /// Returns `None` for an empty shell (no messages file, or a file with no
    /// parsable content), which the caller skips.
    fn title_from_dir(&self, dir: &std::path::Path, id: &str) -> Option<String> {
        // 1. Custom label wins, and costs no ndjson read at all.
        for name in ["label.txt", "title.txt"] {
            let f = dir.join(name);
            if let Ok(custom) = std::fs::read_to_string(&f) {
                let t = custom.lines().next().unwrap_or("").trim().to_string();
                if !t.is_empty() {
                    return Some(truncate_label(&t));
                }
            }
        }
        // 2. Stream the ndjson, stopping at the first USER message.
        let msg_file = dir.join(format!("{}.messages.ndjson", id));
        let file = std::fs::File::open(&msg_file).ok()?;
        let reader = std::io::BufReader::new(file);
        let mut saw_content = false;
        for line in reader.lines() {
            let Ok(line) = line else { continue };
            if line.trim().is_empty() {
                continue;
            }
            saw_content = true;
            // Unparsable lines are skipped exactly as `load_messages_from_dir`
            // skips them, so the chosen message is the same one it would find.
            let Ok(m) = serde_json::from_str::<StoredMessage>(&line) else {
                continue;
            };
            if m.role == "USER" {
                return Some(truncate_label(
                    &m.body().chars().take(50).collect::<String>(),
                ));
            }
        }
        // A non-empty file with no USER message keeps the historical placeholder
        // rather than vanishing from the list; a truly empty file is a shell.
        if saw_content {
            Some("New Session".into())
        } else {
            None
        }
    }

    /// Read session title (label.txt > title.txt > first user message).
    ///
    /// `label.txt` is the Java kernel's rename target and takes priority;
    /// `title.txt` is this kernel's historical rename target, kept readable
    /// so renames made by older builds survive.
    ///
    /// Resolves through [`Self::session_dir`], so it is the store-relative
    /// counterpart of [`Self::read_title_in`] (used by the listing, which already
    /// holds the directory). Covered by `read_title_resolves_through_session_dir`.
    ///
    /// Production caller: `server::broadcast_task_finished` puts the title on the
    /// `session_task_finished` notification frame, so clients can show it in a
    /// system notification without pulling the session list first.
    pub(crate) fn read_title(&self, id: &str) -> String {
        self.read_title_in(&self.session_dir(id), id)
    }

    fn read_title_in(&self, dir: &std::path::Path, id: &str) -> String {
        for name in ["label.txt", "title.txt"] {
            let f = dir.join(name);
            if let Ok(custom) = std::fs::read_to_string(&f) {
                let t = custom.lines().next().unwrap_or("").trim().to_string();
                if !t.is_empty() {
                    return truncate_label(&t);
                }
            }
        }
        // `dir` IS the session directory: both callers pass `sessions_root/<id>`
        // (`list_sessions_in` hands over `entry.path()`, `read_title` hands over
        // `session_dir(id)`). Routing through `load_messages_in` here would join
        // `id` a *second* time and look for `<dir>/<id>/<id>.messages.ndjson`,
        // which never exists — so every auto-title silently degraded to
        // "New Session" while renamed sessions (label.txt branch, which joins
        // correctly) still looked fine. Read the file straight from `dir`.
        let msgs = load_messages_from_dir(dir, id);
        msgs.iter()
            .find(|m| m.role == "USER")
            .map(|m| truncate_label(&m.body().chars().take(50).collect::<String>()))
            .unwrap_or_else(|| "New Session".into())
    }

    /// Load all messages for a session.
    pub fn load_messages(&self, id: &str) -> Vec<StoredMessage> {
        let path = self.messages_file(id);
        offload(move || load_messages_from_path(&path))
    }

    /// 会话是否已有 USER 消息（流式扫到首个 USER 即停，与 `title_from_dir` 同口径）。
    ///
    /// 列表（`list_sessions`）只收录「有 USER 消息」的会话（空壳不显示），所以
    /// 这也是「该会话是否已出现在侧栏」的判定。`/web/chat/input` 用它区分
    /// 「首次出现于列表」与「续聊」：前者要向列表订阅者广播变更提示
    /// （移动端侧栏据此刷新），后者不必。只看目录存在不够——桌面端新建会话
    /// 可能先建目录再发首条消息，那一刻才是列表真正多出一行的时刻。
    pub fn has_user_message(&self, id: &str) -> bool {
        let path = self.messages_file(id);
        let Ok(file) = std::fs::File::open(&path) else {
            return false;
        };
        let reader = std::io::BufReader::new(file);
        for line in reader.lines() {
            let Ok(line) = line else { continue };
            if line.trim().is_empty() {
                continue;
            }
            let Ok(m) = serde_json::from_str::<StoredMessage>(&line) else {
                continue;
            };
            if m.role == "USER" {
                return true;
            }
        }
        false
    }

    /// Load all messages of a session stored under an explicit **sessions root**.
    ///
    /// `dir` is the parent of the session directory (i.e. `<dir>/<id>/` holds the
    /// ndjson files). Callers that already hold the session directory itself must
    /// use [`load_messages_from_dir`] instead — mixing the two doubles the `<id>`
    /// path segment and silently yields an empty list.
    pub fn load_messages_in(&self, dir: &std::path::Path, id: &str) -> Vec<StoredMessage> {
        let session_dir = dir.join(id);
        let id = id.to_string();
        offload(move || load_messages_from_dir(&session_dir, &id))
    }

    /// Append a message to the session's ndjson file.
    pub fn append_message(&self, id: &str, msg: &StoredMessage) -> std::io::Result<()> {
        let dir = self.session_dir(id);
        let path = self.messages_file(id);
        let line = serde_json::to_string(msg).unwrap_or_default();
        offload(move || {
            with_session_mutation(&dir, || {
                if session_deleted(&dir) {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        "session was deleted",
                    ));
                }
                std::fs::create_dir_all(&dir)?;
                use std::io::Write;
                let mut file = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)?;
                writeln!(file, "{}", line)?;
                Ok(())
            })
        })
    }

    /// Rename a session (stores the custom label in `label.txt`, the file
    /// the Java kernel's rename endpoint writes and reads).
    pub fn rename_session(&self, id: &str, title: &str) {
        let dir = self.session_dir(id);
        let title = title.to_string();
        offload(move || {
            with_session_mutation(&dir, || {
                if session_deleted(&dir) {
                    return;
                }
                let meta_file = dir.join("label.txt");
                let _ = std::fs::create_dir_all(&dir);
                let _ = std::fs::write(&meta_file, title);
            })
        })
    }

    /// Convert stored messages to LLM ChatMessages (for feeding into ReAct).
    ///
    /// 【2026-12-08】每条 ASSISTANT 行带 `metadata.toolTrace` —— 该轮**实际执行过**的
    /// 工具轨迹（工具名 / 是否成功 / 结果摘要）。这是跨轮唯一留存的工具证据：本函数把
    /// `tool_calls` 与 `Role::Tool` 全部丢弃（见下），若不再补这段事实，新一轮模型看到
    /// 的历史就只剩「用户问了什么 + 助手答了什么」，结构上等于声明「这件事已经做完
    /// 了」——用户报障的「多轮之后零工具却宣称完成、还编造 `298/298 PASS`」正是这么
    /// 来的。
    ///
    /// 【2026-12-13】但这段轨迹**绝不能再拼回 ASSISTANT 正文**（旧实现就是
    /// `format!("{body}\n\n{trace}")`）。拼回正文后模型读到的是「我自己上一轮的回复
    /// 长这样」，于是照着在回复末尾派发一段同款「上一轮实际执行的工具记录」——
    /// 用户报障「有时最后会输出这种的，不需要输出这种」。现在由
    /// [`SessionStore::last_tool_trace`] 交给轮次边界的 **user 角色引擎注记**承载
    /// （`server/mod.rs::turn_boundary_note`），assistant 正文保持纯模型输出。
    ///
    /// 同时把老会话（已被污染落盘）正文里的记录块剥掉：否则那份落盘正文既会被模型
    /// 继续仿写，又会被下一轮的注入再加一次（实锤 `.gwork/sessions/work-mxg17j9h`
    /// 单条会话里出现 4 次）。
    pub fn to_chat_messages(&self, id: &str, window: usize) -> Vec<ChatMessage> {
        let stored = self.load_messages(id);
        let start = stored.len().saturating_sub(window);
        stored[start..]
            .iter()
            .filter_map(|m| {
                let role = match m.role.as_str() {
                    "USER" => Role::User,
                    "ASSISTANT" => Role::Assistant,
                    "SYSTEM" => Role::System,
                    _ => return None,
                };
                // Suspension placeholders must not reach the provider: an
                // assistant-terminated message array is rejected by some
                // gateways (400 prefill) and pollutes the model's view of the
                // conversation. Same rule as Java PendingNoticeFilter.
                //
                // 【2026-12 DeepSeek】内核代写的提示行同理不进工作记忆：它没有、
                // 也不可能有 `reasoning_content`，带 tools 的请求里出现这样一条
                // assistant 消息就是官方 400（或中转补空格占位 → 该轮零 CoT）。
                if m.is_pending_notice() || is_engine_generated(m) {
                    return None;
                }
                // 【2026-12-13】历史重放同样剥离引擎记录块（用户行不改：只有模型输出
                // 才可能被污染，而 user 行的引擎注记是内核自己写的、本就要给模型看）。
                let body = if role == Role::Assistant {
                    strip_engine_tool_trace(m.body())
                } else {
                    m.body().to_string()
                };
                if body.is_empty() {
                    return None;
                }
                Some(ChatMessage {
                    role,
                    content: Some(crate::llm::MessageContent::Text(body)),
                    tool_calls: None,
                    tool_call_id: None,
                    name: None,
                    reasoning_content: stored_reasoning(m),
                })
            })
            .collect()
    }

    /// 【2026-12-13】历史窗口里**上一条真实回复**的工具记录，渲染成可直接塞进 user
    /// 角色引擎注记的文本（见 [`tool_trace_summary`]）。
    ///
    /// 语义要精确到「上一轮」而不是「窗口里最近一条带轨迹的行」：
    /// - 只认窗口内**最后一条非占位 ASSISTANT 行**（`is_pending_notice` 的挂起占位行
    ///   在 `to_chat_messages` 里本就被丢弃，模型看不见它们）；
    /// - 该行没有 `toolTrace`（老会话 / 短于该特性的历史）→ `None`，绝不回退去拿更早
    ///   某轮的数据冒充「上一轮」。谎报比不给更坏：注记会被模型当成本轮事实的依据。
    ///
    /// 为什么只取一条：轮次边界注记要回答的问题只有一个——「上一轮到底跑没跑工具」。
    /// 把 30 条历史里的每条轨迹都塞进同一条注记，等于把整个上下文窗口再抄一遍（每条
    /// 都带结果摘要），token 成本与噪声都不可接受。
    pub fn last_tool_trace(&self, id: &str, window: usize) -> Option<String> {
        let stored = self.load_messages(id);
        let start = stored.len().saturating_sub(window);
        let last_reply = stored[start..]
            .iter()
            .rev()
            .find(|m| m.role == "ASSISTANT" && !m.is_pending_notice())?;
        tool_trace_summary(last_reply)
    }

    /// Delete a session.
    /// Delete a session directory.
    ///
    /// Returns whether a directory was actually removed, so the caller can tell
    /// "deleted" from "there was nothing there" — the HTTP layer reports 404 for
    /// the latter instead of claiming success.
    pub fn delete_session(&self, id: &str) -> std::io::Result<bool> {
        let stream_path = self.stream_file(id);
        let dir = self.session_dir(id);
        offload(move || {
            with_session_mutation(&dir, || {
                // A missing directory is not a deletion event: do not tombstone an
                // ID that may legitimately be created by its first message later.
                // Pending delta batches are buffered BEFORE the first write creates
                // the directory, so they must still be dropped here: leaving them
                // alive would let a later flush recreate a directory for the id the
                // caller just deleted.
                if !dir.exists() {
                    let _ = take_delta_buffer_line(&stream_path);
                    stream_index_cache()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&stream_path);
                    return Ok(false);
                }
                // Persist the tombstone while holding the session lock: queued writers
                // re-check it after acquiring that same lock and cannot recreate this ID.
                let marker = create_session_tombstone(&dir)?;
                // The per-session mutation lock is shared by message/stream append,
                // rename and deletion. It closes the old race where append created
                // the directory before waiting on the delta map lock, then recreated
                // it after delete had already returned.
                if let Some(line) = take_delta_buffer_line(&stream_path) {
                    write_stream_line(&stream_path, &line);
                }
                stream_index_cache()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&stream_path);
                let _ = std::fs::remove_file(index_sidecar_path(&stream_path));
                match std::fs::remove_dir_all(&dir) {
                    Ok(()) => Ok(true),
                    Err(error) => {
                        // A failed delete must not permanently poison an otherwise
                        // live session. The lock prevents a writer entering between
                        // rollback and this operation's completion.
                        let _ = std::fs::remove_file(marker);
                        Err(error)
                    }
                }
            })
        })
    }

    /// Rewind: remove the last `count` messages from the session's ndjson file.
    /// Returns the number of messages actually removed.
    pub fn rewind(&self, id: &str, count: usize) -> usize {
        let path = self.messages_file(id);
        let dir = self.session_dir(id);
        offload(move || {
            with_session_mutation(&dir, || {
                if session_deleted(&dir) {
                    return 0;
                }
                let msgs = load_messages_from_path(&path);
                if msgs.is_empty() {
                    return 0;
                }
                let keep = msgs.len().saturating_sub(count);
                let removed = msgs.len() - keep;
                if removed > 0 {
                    let kept: Vec<StoredMessage> = msgs.into_iter().take(keep).collect();
                    let lines: Vec<String> = kept
                        .iter()
                        .map(|m| serde_json::to_string(m).unwrap_or_default())
                        .collect();
                    let _ = std::fs::write(&path, lines.join("\n") + "\n");
                }
                removed
            })
        })
    }

    /// Remove every stored message of a session (`/clear`).
    ///
    /// Written as an empty file rather than a file containing one blank line:
    /// `rewind(id, usize::MAX)` would go through the `lines.join("\n") + "\n"`
    /// path and leave a lone newline behind, which every reader then has to
    /// tolerate. Truncating is unambiguous.
    ///
    /// Returns how many messages were dropped, so the caller can report it.
    pub fn clear_messages(&self, id: &str) -> usize {
        let path = self.messages_file(id);
        let dir = self.session_dir(id);
        with_session_mutation(&dir, || {
            if session_deleted(&dir) {
                return 0;
            }
            let existing = load_messages_from_path(&path);
            if existing.is_empty() {
                return 0;
            }
            // Best effort: a failure to truncate leaves the history intact, which is
            // the safe direction — reporting "cleared" while the messages survived
            // would desync the UI from the store.
            if std::fs::write(&path, "").is_err() {
                return 0;
            }
            existing.len()
        })
    }

    /// Create a new session ID.
    pub fn new_session_id() -> String {
        format!("work-{}", &uuid::Uuid::new_v4().to_string()[..8])
    }

    // ─── Stream persistence (for replay) ─────────────────────────────────

    /// Append a frame to the session's stream ndjson file.
    ///
    /// ## Deltas are coalesced before they reach disk (2026-11-30)
    ///
    /// Measured on a real 84 MB session: 548k lines, of which **537k were
    /// `reason` deltas carrying 75 MB — 89% of the file — at ~146 bytes per
    /// line for two characters of payload**. The other ~120 bytes were the
    /// same `sessionId`/`runId`/`eventSeq`/`phase`/`createdAt` repeated per
    /// token. Every replay request paid a full scan of that, and the probe
    /// index of such a file overran the cache budget, so it was rebuilt on
    /// every open.
    ///
    /// Consecutive `text`/`reason` deltas of the **same owner bucket** (the
    /// exact key the replay projection uses, see [`delta_owner_of`]) are now
    /// buffered and written as one line. The merged line keeps the first
    /// frame's owner fields and the last frame's `eventSeq` (same contract as
    /// the projection), plus two compact arrays — `seqs` (each sub-frame's
    /// seq) and `lens` (each sub-frame's UTF-8 text length) — so the `After`
    /// replay mode can split it back into the original per-token frames.
    /// That split is what keeps reconnect recovery exact: a client resuming at
    /// `afterSeq=5` inside a batch that spans 2..8 must not be handed the
    /// whole batch (the text of 2..5 would render twice).
    ///
    /// Flush boundaries — order on disk is always arrival order:
    /// * any non-delta frame (tools, `done`, `user`, ...) flushes first;
    /// * an owner change (new run / phase / agent / invocation) flushes first;
    /// * one merged line reaches [`DELTA_FLUSH_BYTES`];
    /// * the batch is older than [`DELTA_FLUSH_AGE`] when the next frame of any
    ///   kind arrives, so a slow stream never holds back its tokens for long
    ///   and a crash loses at most that window;
    /// * every reader flushes first ([`Self::flush_stream_deltas`]).
    ///
    /// The live broadcast is untouched: `relay_frame` still hands every frame
    /// to the websocket as it arrives. Only the durable log changes.
    pub fn append_stream_frame(&self, id: &str, frame: &Frame) {
        // Ephemeral frames (progress-only) are not persisted.
        //
        // `action_draft` belongs here for the same reason Java's `ofActionDraft`
        // documents ("不落盘"): it is a skeleton placeholder whose only job is to
        // fill the argument-streaming gap in a *live* stream. On replay the card
        // is rebuilt in full from `action_start` + `action_end`, so persisting
        // the draft would only add a redundant frame per tool call to files that
        // already reach tens of megabytes — and the frontend explicitly notes its
        // replay path "theoretically never sees" this type.
        // Ephemeral frames (progress-only) are not persisted.
        //
        // `tps_progress` is emitted up to twice a second while a model is
        // streaming; persisting it would both bloat files that already reach
        // tens of megabytes and make replay re-render every historical speed
        // window. Replay is driven by the authoritative `context_size` frame.
        if matches!(
            frame.frame_type.as_str(),
            "action_args"
                | "action_draft"
                | "agent_progress"
                | "reason_start"
                | "tps_progress"
                | "bg_polling"
                | "bg_running"
                | "bg_done"
        ) {
            return;
        }
        let path = self.stream_file(id);
        let dir = path.parent().map(PathBuf::from).unwrap_or_default();
        let line = frame.to_json();
        with_session_mutation(&dir, || {
            if session_deleted(&dir) {
                return;
            }
            // Delta coalescing happens BEFORE the write: see
            // `append_stream_frame`'s doc. Everything that is not a mergeable
            // delta flushes the pending batch first, so on-disk order always
            // equals arrival order. The per-session lock is also the delete
            // barrier: an append cannot recreate a directory after deletion
            // has removed it.
            let (probe, _) = probe_line_at(&line, 0, line.len());
            let is_delta = probe.kind.is_some();
            let now = std::time::Instant::now();
            let due = {
                let bufs = delta_buffers().lock().unwrap_or_else(|e| e.into_inner());
                bufs.get(&path)
                    .map(|p| {
                        p.owner != probe.owner
                            || p.kind != probe.kind
                            || !is_delta
                            || p.text_len >= DELTA_FLUSH_BYTES
                            || now.duration_since(p.first_seen) >= DELTA_FLUSH_AGE
                    })
                    .unwrap_or(false)
            };
            if due {
                // Remove the batch while holding only the global map lock, then
                // write after releasing it. Other sessions never wait on this
                // session's disk latency; the per-session lock preserves order.
                let pending = {
                    let mut bufs = delta_buffers().lock().unwrap_or_else(|e| e.into_inner());
                    bufs.remove(&path)
                };
                if let Some(pending) = pending {
                    write_stream_line(&path, &pending.to_line());
                }
            }
            if is_delta {
                let mut bufs = delta_buffers().lock().unwrap_or_else(|e| e.into_inner());
                match bufs.get_mut(&path) {
                    Some(p) if p.owner == probe.owner && p.kind == probe.kind => {
                        p.absorb(frame);
                    }
                    _ => {
                        bufs.insert(
                            path.clone(),
                            PendingDelta::new(frame, probe.kind, probe.owner, now),
                        );
                    }
                }
                return;
            }
            write_stream_line(&path, &line);
        });
    }

    /// Force any delta batch still held in memory for `id` onto disk.
    ///
    /// The writer coalesces `text`/`reason` deltas (see `append_stream_frame`)
    /// and a batch is only flushed by a later frame, a size or an age bound.
    /// Every **reader** of the stream file calls this first so that what it
    /// returns is the complete log rather than "the log minus the last second
    /// of tokens" — in particular `max_stream_seq` seeds the next run's seq
    /// counter from the file, and a pending batch would otherwise let it seed
    /// below seqs the frontend has already seen.
    pub fn flush_stream_deltas(&self, id: &str) {
        flush_delta_buffer(&self.stream_file(id));
    }

    /// The stream's **scalars only**: highest `eventSeq` and the most recent
    /// `runId`. Flushes the pending delta batch, then reads the probe index and
    /// nothing else — no line of the window is read back or JSON-parsed.
    ///
    /// This is the mobile "is this session running?" probe (open-time, idle
    /// reconcile every 15 s, run watchdog). Those callers read exactly
    /// `running`/`runId`/`latestSeq` and throw the whole `events` array away,
    /// yet they used to go through `replay?rounds=1`, which parses the last
    /// round and ships its full text over the relay — hundreds of KB per probe
    /// on a long final answer, every 15 s, on a link whose round trip is the
    /// bottleneck. The probe index is cached after the first scan, so a warm
    /// call here is microseconds.
    pub fn stream_meta(&self, id: &str) -> (i64, Option<String>) {
        let path = self.stream_file(id);
        flush_delta_buffer(&path);
        let (_, latest_seq, last_run_id) = offload(move || probe_index(&path));
        (latest_seq, last_run_id)
    }

    /// Read only the frames a replay request actually needs.
    ///
    /// Replaces [`Self::load_stream_frames`] for `chat_replay`. That method
    /// parsed **every** line of the stream into a `serde_json::Value` before
    /// the handler picked a page out of it — on a 25 MB / 115k-line session
    /// 99% of that work was thrown away, and every "load earlier" click paid
    /// it again. It also returned 115k delta frames to the browser, which the
    /// replay loop consumes 50 per animation frame (~38 s of rAF budget).
    ///
    /// This does two sequential raw-text passes and never builds a `Value`
    /// tree for a line outside the requested window:
    ///  * pass 1 probes `eventSeq` / `type` / `runId` and the agent attribution
    ///    fields with substring scans (no JSON parse) to locate the window's line
    ///    range and count rounds;
    ///  * pass 2 parses only the lines in that range, then **projects**
    ///    consecutive `text`/`reason` deltas from the same owner bucket into one
    ///    frame. Main-line and sub-agent streams, and different agents /
    ///    invocations / runs / phases, are never mixed.
    ///
    /// The projection is a *derived view*, not the durable log: it keeps the
    /// last delta's `eventSeq`/`createdAt` so `lastEventSeq` and the live
    /// dedupe gate stay correct (that gate drops `seq <= lastEventSeq`, and
    /// GWork's seqs are monotonic but need not be contiguous). Round
    /// boundaries (`user` frames) and all non-delta frames are untouched.
    /// Old files benefit without any rewrite; new files still append raw
    /// deltas, so the on-disk format and the Java kernel stay compatible.
    pub fn load_replay_window(&self, id: &str, mode: ReplayMode) -> ReplayWindow {
        let path = self.stream_file(id);
        offload(move || load_replay_window_at(&path, &mode))
    }

    /// Load all persisted stream frames for replay.
    ///
    /// Streamed line-by-line through a `BufReader` rather than `read_to_string`:
    /// a single stream file reaches **84 MB** on a long session, and slurping it
    /// into a `String` *and then* building a `Vec<Value>` holds two full copies at
    /// once (the parsed `Value` tree is 2-4x the raw JSON). Reading line-by-line
    /// keeps only the growing `Vec` — the raw `String` peak is gone. Off the
    /// worker via [`offload`]; see that helper for the measured stall this avoids.
    ///
    /// NOTE: this still returns every frame, so `chat_replay` on an 84 MB session
    /// still holds the full parsed tree. The Java kernel caps that with a ring
    /// window (`SessionStreamStore.loadWithMeta`); porting the window is a
    /// separate change to `chat_replay`'s seq/hasMore contract. The two callers
    /// that do *not* need every frame — `replay/full` and `tool-usage` — use the
    /// dedicated streaming methods below and never build the full Vec at all.
    pub fn load_stream_frames(&self, id: &str) -> Vec<serde_json::Value> {
        let path = self.stream_file(id);
        flush_delta_buffer(&path);
        offload(move || {
            let Ok(file) = std::fs::File::open(&path) else {
                return Vec::new();
            };
            let reader = BufReader::new(file);
            reader
                .lines()
                .filter_map(|l| l.ok())
                .filter(|l| !l.trim().is_empty())
                .filter_map(|line| serde_json::from_str::<serde_json::Value>(&line).ok())
                .collect()
        })
    }

    /// Stream frames whose `eventSeq >= seq`, for `/web/chat/replay/full`.
    ///
    /// The endpoint only ever returns a *tail* of the stream (everything from the
    /// client's last-seen seq onward), yet the naive form parsed all ~450k lines
    /// of an 84 MB file to keep a handful. This scans line-by-line and parses only
    /// the lines that survive the seq filter, so peak memory is O(returned frames)
    /// rather than O(file). Mirrors the Java kernel's `loadFull`, which likewise
    /// skips lines below the target seq without parsing them.
    ///
    /// `eventSeq` is read with a cheap substring probe before the full parse: the
    /// overwhelming majority of lines are text/reasoning deltas that carry a seq
    /// far below the resume point, and rejecting them without a JSON parse is the
    /// bulk of the saving.
    pub fn load_stream_frames_from_seq(&self, id: &str, seq: i64) -> Vec<serde_json::Value> {
        let path = self.stream_file(id);
        flush_delta_buffer(&path);
        offload(move || {
            let Ok(file) = std::fs::File::open(&path) else {
                return Vec::new();
            };
            let reader = BufReader::new(file);
            let mut out = Vec::new();
            for line in reader.lines().filter_map(|l| l.ok()) {
                if line.is_empty() {
                    continue;
                }
                // Probe first: the overwhelming majority of lines are
                // text/reasoning deltas whose seq sits far below the resume
                // point, so rejecting them without a JSON parse is the bulk
                // of the saving. `probe_event_seq` is whitespace-tolerant
                // (Java kernel writes `"eventSeq" : 2`).
                let Some(s) = probe_event_seq(&line) else {
                    continue;
                };
                if s < seq {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    out.push(v);
                }
            }
            out
        })
    }

    /// The highest `eventSeq` currently persisted in the session's stream file,
    /// or -1 when the file is absent or carries no sequenced frame.
    ///
    /// This is the kernel's own resume watermark. The frontend rebuilds its
    /// dedupe cursor (`lastEventSeq`) from this same file on every replay
    /// (app-history.js), and the live gate silently drops any frame whose
    /// `eventSeq` is at or below that cursor (app-streaming.js
    /// `applySequencedGateChunk`). A counter that restarts at zero after a
    /// kernel reboot therefore emits frames the UI discards without a trace:
    /// the run executes, tools update, and the main area spins on "waiting
    /// for response" until the run ends and history replay finally shows it.
    /// New sessions are unaffected: an absent or empty stream file reads as
    /// -1, so the seeded counter still starts at exactly 0 — which is the
    /// reported split between fresh and old conversations.
    ///
    /// Scanning is line-wise with a substring probe, mirroring
    /// `load_stream_frames_from_seq`, so an 84 MB session costs a sequential
    /// read rather than a full JSON parse of every line.
    ///
    /// The probe (`probe_event_seq`) does not build a `serde_json::Value` at
    /// all: measured on a real 37 MB / 184k-line stream, the full-parse form
    /// of this scan took **322 ms** while the probe form takes ~110 ms — this
    /// runs on every `seq_for` (i.e. once per run start, including every
    /// reconnect during a long session), so the saving lands on the critical
    /// path of "why does my next turn feel slow". Whitespace-tolerant because
    /// the Java kernel writes `"eventSeq" : 2`.
    pub fn max_stream_seq(&self, id: &str) -> i64 {
        let path = self.stream_file(id);
        flush_delta_buffer(&path);
        offload(move || {
            let Ok(file) = std::fs::File::open(&path) else {
                return -1;
            };
            let mut max_seq = -1i64;
            for line in BufReader::new(file).lines().filter_map(|l| l.ok()) {
                if line.is_empty() {
                    continue;
                }
                if let Some(s) = probe_event_seq(&line) {
                    max_seq = max_seq.max(s);
                }
            }
            max_seq
        })
    }

    fn issued_seq_file(&self, id: &str) -> PathBuf {
        let safe = sanitize_id(id);
        self.session_dir(id).join(format!("{}.issued-seq", safe))
    }

    /// The highest `eventSeq` this kernel process lineage has *handed out* for
    /// the session, or -1 when never recorded.
    ///
    /// Companion to [`Self::max_stream_seq`]: the stream file only carries
    /// persisted frames, but transient frames (`action_args`, `action_draft`,
    /// `agent_progress`, `reason_start` — see `append_stream_frame`) and
    /// slash-command frames are broadcast with a seq and never written there.
    /// The frontend cursor advances on every frame it sees, so after a kernel
    /// restart *without a page reload* the in-memory cursor sits above the
    /// persisted watermark and the live gate silently drops the next run's
    /// opening frames. Recording the issued high-water mark closes that gap;
    /// `seq_for` seeds from `max(persisted, issued)`.
    ///
    /// A corrupt or missing file reads as -1 (never as a high value): the
    /// seed then falls back to the persisted watermark, the safe direction —
    /// an over-high issued value would push the seed past frames the frontend
    /// has not seen yet and leave a visible hole instead of a silent drop.
    pub fn read_issued_seq(&self, id: &str) -> i64 {
        let path = self.issued_seq_file(id);
        offload(move || {
            let Ok(text) = std::fs::read_to_string(&path) else {
                return -1;
            };
            text.trim().parse::<i64>().unwrap_or(-1)
        })
    }

    /// Persist the issued high-water mark. Monotonic by construction: a lower
    /// value than what is already on disk is ignored, so an out-of-order or
    /// stale flush can never regress the resume seed.
    pub fn write_issued_seq(&self, id: &str, seq: i64) {
        let path = self.issued_seq_file(id);
        offload(move || {
            let current = std::fs::read_to_string(&path)
                .ok()
                .and_then(|t| t.trim().parse::<i64>().ok())
                .unwrap_or(-1);
            if seq <= current {
                return;
            }
            // The session directory may not exist yet (first frame of a fresh
            // session): without this the write fails silently and the resume
            // seed falls back to the persisted watermark.
            if std::fs::create_dir_all(path.parent().unwrap_or(path.as_path())).is_err() {
                return;
            }
            let _ = std::fs::write(&path, seq.to_string());
        })
    }

    /// One-pass tool-usage aggregation for `/web/chat/session/tool-usage`.
    ///
    /// Data source priority mirrors Java's `SessionToolUsageService` minus the
    /// per-session usage ledger this kernel does not keep:
    /// stream `action_start` frames > messages-file `toolCalls`. The two are
    /// **never mixed** (Java: 三者只取其一，绝不混读以免重复计数) — when the
    /// stream exists it is authoritative, and messages are read only for
    /// sessions the stream never saw.
    ///
    /// ## Rust persistence facts (read before editing — the Java kernel differs)
    ///
    /// Unlike Java, where `WebToolVisibilityPolicy` filters memory-tool frames
    /// out of the frontend *and* the stream, this kernel's
    /// `append_stream_frame` skip-list covers only the five transient frame
    /// types (`action_args`/`action_draft`/`agent_progress`/`reason_start`/
    /// `tps_progress`) — **every** `action_start` lands on disk, memory and
    /// skill tools included, with its full `args`. The stream is therefore a
    /// complete tool-call fact source here, and the messages fallback exists
    /// only for sessions created before a stream was ever written (or written
    /// by another kernel under the same shared session directory whose frames
    /// were filtered).
    ///
    /// Line-level failures degrade to skipping the line (same discipline as
    /// `usage_ledger`): a half-written tail line is normal while a run is in
    /// flight, and failing the whole read would blank the panel for the
    /// duration of every active session. `exists` stays false when neither
    /// file is on disk so the frontend renders its structured empty state.
    pub fn tool_usage_stats(&self, id: &str) -> ToolUsageStats {
        let stream_path = self.stream_file(id);
        let messages_path = self.messages_file(id);
        offload(move || {
            if let Ok(file) = std::fs::File::open(&stream_path) {
                ToolUsageStats::from_stream(file)
            } else if let Ok(file) = std::fs::File::open(&messages_path) {
                ToolUsageStats::from_messages(file)
            } else {
                ToolUsageStats::default()
            }
        })
    }
}

/// One-pass tool-usage aggregation for one session — the payload behind the
/// `/web/chat/session/tool-usage` response (memory object + skills array +
/// total tool-call count), extracted from a **single** sequential scan.
///
/// Previous shape: three separate full-file scans (`tool_call_total` /
/// `skill_usage` / `memory_usage`) per poll of the monitor panel — the same
/// ndjson (tens of MB on long sessions) walked three times per request.
/// The aggregation rules are unchanged; only the traversal count dropped 3→1.
#[derive(Debug, Default, Clone)]
pub struct ToolUsageStats {
    /// Total `action_start` count across **all** tools (the response's
    /// `toolCallCount`), kept for contract parity even though the panel does
    /// not display it today.
    pub tool_call_count: u64,
    /// `memory_*` aggregates (the response's `memory` object).
    pub memory: MemoryUsage,
    /// Skill-call aggregates (the response's `skills` array).
    pub skills: SkillUsage,
    /// True when either data-source file existed on disk; false makes the
    /// frontend render its structured empty state instead of guessing.
    pub exists: bool,
}

impl ToolUsageStats {
    /// Stream source: walk `action_start` frames. Substring pre-filter on
    /// `"action_start"` keeps the scan cost at the same order as
    /// `usage_ledger` on files that reach tens of megabytes.
    fn from_stream(file: std::fs::File) -> Self {
        let mut stats = Self {
            exists: true,
            ..Self::default()
        };
        let reader = BufReader::new(file);
        for line in reader.lines().filter_map(|l| l.ok()) {
            if !line.contains("\"action_start\"") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if v.get("type").and_then(|t| t.as_str()) != Some("action_start") {
                continue;
            }
            let Some(tool) = v.get("toolName").and_then(|t| t.as_str()) else {
                continue;
            };
            // Full args ride on `action_start` (only the transient draft/
            // args-progress frames are filtered from persistence), so the
            // skill identifier is extractable here — never from the frontend
            // broadcast, which Java filters for memory tools.
            let args = v.get("args").and_then(|a| a.as_object());
            stats.record(tool, args);
        }
        stats
    }

    /// Messages source: assistant messages declare calls in
    /// `toolCalls[{name}]`. `deserialize` of `ChatMessage` is avoided — the
    /// raw shape is stable and this must not fail on messages that carry
    /// fields the struct has not modelled. Skill identifiers are *not*
    /// recoverable here (the per-call `arguments` this kernel persists lack
    /// the parsed-args guarantee the stream has); Java's `argumentsStr`
    /// parsing exists for this path, and this kernel mirrors only its
    /// `name`/`query`/`skill` probe for parity where the key happens to be
    /// present as a string.
    fn from_messages(file: std::fs::File) -> Self {
        let mut stats = Self {
            exists: true,
            ..Self::default()
        };
        let reader = BufReader::new(file);
        for line in reader.lines().filter_map(|l| l.ok()) {
            if !line.contains("toolCalls") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            let Some(calls) = v.get("toolCalls").and_then(|t| t.as_array()) else {
                continue;
            };
            for call in calls {
                let Some(name) = call.get("name").and_then(|n| n.as_str()) else {
                    continue;
                };
                let args = call.get("arguments").and_then(|a| a.as_object());
                stats.record(name, args);
            }
        }
        stats
    }

    /// Record one tool-call fact (both sources share this tail).
    ///
    /// Mirrors Java `accumulateTool`: memory tools and skill tools are
    /// mutually exclusive branches; every tool counts toward
    /// `tool_call_count` regardless of category.
    fn record(&mut self, tool: &str, args: Option<&serde_json::Map<String, serde_json::Value>>) {
        self.tool_call_count += 1;
        if tool.starts_with("memory_") {
            self.memory.record(tool);
            return;
        }
        // `skillsearch` / `skillrefresh` / `skilllist` stay in the match even
        // though no such tool exists any more: usage rows are replayed from
        // historical sessions, and dropping the names would lose the recorded
        // call facts for those older runs.
        if matches!(
            tool,
            "skillread" | "skillsearch" | "skillrefresh" | "skilllist"
        ) {
            let skill = args
                .and_then(|a| {
                    ["name", "query", "skill"]
                        .iter()
                        .find_map(|k| a.get(*k).and_then(|x| x.as_str()))
                })
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    // Java `fallbackSkillName`: keep the call fact even when
                    // the identifier is missing — "(unknown)" for tools that
                    // *should* carry one, the bare tool name otherwise.
                    if tool == "skillread" || tool == "skillsearch" {
                        "(unknown)".to_string()
                    } else {
                        tool.to_string()
                    }
                });
            self.skills.record(&skill, tool);
        }
    }
}

/// Aggregated skill-call usage for one session (the `skills` array of the
/// `/web/chat/session/tool-usage` response).
///
/// Rows are kept in first-seen order and grouped by (skill, tool), mirroring
/// Java's `skillGroups: Map<skill, Map<tool, count>>` — the panel renders one
/// row per group with a `×count`.
#[derive(Debug, Default, Clone)]
pub struct SkillUsage {
    /// (skill name, tool name) → count, insertion-ordered.
    rows: Vec<((String, String), u64)>,
}

impl SkillUsage {
    fn record(&mut self, skill: &str, tool: &str) {
        if let Some(entry) = self
            .rows
            .iter_mut()
            .find(|((s, t), _)| s == skill && t == tool)
        {
            entry.1 += 1;
            return;
        }
        self.rows.push(((skill.to_string(), tool.to_string()), 1));
    }

    /// Rows as (skill, tool, count), sorted by count desc then skill asc —
    /// the panel renders them as-is with no client-side sort.
    pub fn sorted_rows(self) -> Vec<(String, String, u64)> {
        let mut rows: Vec<(String, String, u64)> =
            self.rows.into_iter().map(|((s, t), c)| (s, t, c)).collect();
        rows.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
        rows
    }
}

/// Aggregated memory-tool usage for one session (the `memory` object of the
/// `/web/chat/session/tool-usage` response).
#[derive(Debug, Default, Clone)]
pub struct MemoryUsage {
    pub extract_count: u64,
    pub total_count: u64,
    /// Distinct memory tool names seen, in first-seen order.
    pub names: Vec<String>,
}

impl MemoryUsage {
    fn record(&mut self, tool: &str) {
        self.total_count += 1;
        if tool == "memory_extract" {
            self.extract_count += 1;
        }
        if !self.names.iter().any(|n| n == tool) {
            self.names.push(tool.to_string());
        }
    }
}

impl Default for SessionStore {
    fn default() -> Self {
        Self::new()
    }
}

/// Sessions root for a workspace root: `<root>/.gwork/sessions/`.
///
/// Identical layout to the Java kernel (`SessionLocator.doSessionsRoot`), so
/// both kernels see the same session directories for a given project.
pub fn sessions_root_for(root: &str) -> PathBuf {
    PathBuf::from(root).join(".gwork").join("sessions")
}

/// Global sessions root (`~/.gwork/sessions/`).
pub fn global_sessions_root() -> PathBuf {
    Settings::sessions_dir()
}

/// Per-session UI context (selected model / thinking depth / context window /
/// access mode). The Java kernel keeps these in the session snapshot; this
/// kernel persists them next to the session so a restart restores the same
/// values the picker shows.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SessionContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_length: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_mode: Option<String>,
    /// One-shot "compress on the next turn regardless of the threshold" flag,
    /// set by `/compact` (Java `HarnessEngine.requestCompact`).
    ///
    /// Automatic compression only fires at the trigger threshold, but the user
    /// often knows earlier that the exploration so far is dead weight. Persisted
    /// here rather than held in memory so the request survives a kernel restart
    /// between the command and the next turn.
    ///
    /// Consumed (cleared) by the run that acts on it, so it cannot silently
    /// re-compress every subsequent turn.
    #[serde(
        rename = "forceCompact",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub force_compact: Option<bool>,
    /// Optional focus instruction for that compression (Java `setCompactFocus`).
    ///
    /// `/compact only keep the migration conclusions` should make the compression
    /// prefer that material. Java feeds this to an LLM summariser that can
    /// semantically choose what to keep; this kernel's compressor is the zero-cost
    /// path (sweep + trim), which cannot make that semantic choice. What it *can*
    /// do — and now does — is inject the focus into the retained window as an
    /// explicit focus turn (see `compress::compress` and `ReActConfig::compact_focus`),
    /// so the model steers the next turn by it. It is consumed with the same
    /// first-turn-only lifetime as `forceCompact`.
    #[serde(
        rename = "compactFocus",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub compact_focus: Option<String>,
    /// Set when a run ends abnormally (cancelled / max-turns / error) and
    /// consumed by the very next turn, which injects the TODO resume calibration
    /// (Java keeps this on `ReActTrace` as `abnormal` / `userInterrupted`; this
    /// kernel has no cross-turn trace object, so the flag rides in the same
    /// persisted context that already carries `forceCompact`).
    ///
    /// Consumed rather than left set, mirroring `force_compact`: an unrelated
    /// later turn must not see a stale snapshot and start "correcting" work it
    /// never did.
    #[serde(
        rename = "interrupted",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub interrupted: Option<bool>,
    /// Connectors the user enabled for THIS conversation (composer picker,
    /// WorkBuddy-style). Server directory names from settings.json
    /// `mcpServers`.
    ///
    /// Semantics (2026-11 user decision "默认不启用"):
    /// * `None` — never touched by the picker. Interactive chat treats this
    ///   as "no connectors" (fresh conversations start clean); non-chat
    ///   callers (CLI/ACP/loop) never read it and keep all enabled servers.
    /// * `Some([])` — user explicitly unchecked everything: no connectors.
    /// * `Some([...])` — only these servers' tools enter the run's toolset,
    ///   enforced at BOTH the definitions and the execute boundary via
    ///   `ToolGate::mcp_servers`.
    #[serde(
        rename = "mcpServers",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub mcp_servers: Option<Vec<String>>,
    /// 电脑控制（Computer Use）在本会话是否打开——输入框下方那个开关。
    ///
    /// **默认关闭**（`None` 与 `Some(false)` 等价）：它能点用户的屏幕、敲用户的
    /// 键盘，爆炸半径是整台机器而不是工作区，所以必须由用户显式打开。
    ///
    /// 与 `mcp_servers` 同样的持久化理由：开关状态必须活过内核重启，否则用户
    /// 重启后看到开关是灭的、而会话还带着上次的能力——或者反过来。
    #[serde(
        rename = "computerUse",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub computer_use: Option<bool>,
}

/// Serialises `context.json` read-modify-write across the whole process.
///
/// WHY THIS EXISTS (measured, not hypothetical): the four `/web/chat/*/select`
/// handlers each did `let mut ctx = read_context(); ctx.field = ...; write_context()`.
/// `inheritSelectionToSession` on the welcome page fires model + thinking +
/// context selects **concurrently**; all three read an empty/absent file, each
/// writes back a whole `SessionContext` carrying only its own field, and the last
/// rename wins. A 30-round live probe against the real kernel produced 0/30
/// sessions with all three fields (14 lost model, 13 lost context, 2 lost all),
/// so the picker fell back to `auto` + 256K right after sending. The Java kernel
/// stores the same state in an in-memory `Map.put(key, value)`, which merges per
/// field and can never lose a sibling write — this lock restores that property
/// for the file-backed Rust kernel.
///
/// Global rather than per-`SessionStore`: handlers create a fresh `SessionStore`
/// per request (`bind_session_cwd` / `store_for`), so a lock held on one instance
/// would not exclude another. The critical section is a few microsecond file IO;
/// a single process-wide mutex is both correct and cheaper than keying by path.
fn context_write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

impl SessionStore {
    fn context_file(&self, id: &str) -> PathBuf {
        self.session_dir(id).join("context.json")
    }

    /// Read the persisted per-session UI context (missing/corrupt → default).
    pub fn read_context(&self, id: &str) -> SessionContext {
        let _guard = context_write_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.read_context_unlocked(id)
    }

    /// Unlocked read. Only for use **inside** [`SessionStore::update_context`]
    /// while the caller already holds the lock.
    fn read_context_unlocked(&self, id: &str) -> SessionContext {
        let Ok(raw) = std::fs::read_to_string(self.context_file(id)) else {
            return SessionContext::default();
        };
        serde_json::from_str::<SessionContext>(&raw).unwrap_or_default()
    }

    /// Atomically read, mutate and persist the per-session UI context.
    ///
    /// Every caller that changes one field must go through this instead of
    /// `read_context` + `write_context`: the earlier split let concurrent
    /// requests overwrite each other's fields wholesale. The closure runs under
    /// the process-wide lock, so it always sees the latest committed document.
    ///
    /// Returns the resulting context so callers that need the value (e.g. the
    /// run path reading `thinking` / `context_length`) can use it directly.
    pub fn update_context<F>(&self, id: &str, mutate: F) -> SessionContext
    where
        F: FnOnce(&mut SessionContext),
    {
        let _guard = context_write_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut ctx = self.read_context_unlocked(id);
        mutate(&mut ctx);
        self.write_context_unlocked(id, &ctx);
        ctx
    }

    /// Persist the per-session UI context (best effort).
    ///
    /// Atomic temp+rename, the same discipline as `persist_suspension`. A bare
    /// `fs::write` here was observable on a real home as a truncated file —
    /// `{ "model": ..., "thinking": "high" }00000\n}` — because two pickers can
    /// be saved back-to-back (model + thinking on one click path) and the second
    /// write can interleave with the first. A truncated `context.json` then
    /// parses as "no context", and `read_context` silently returns default:
    /// the user's chosen thinking level / context window vanishes with no error.
    ///
    /// Prefer [`SessionStore::update_context`] when only some fields change;
    /// a direct whole-document write is only safe for callers that already own
    /// the complete state (tests, migrations).
    pub fn write_context(&self, id: &str, ctx: &SessionContext) {
        let _guard = context_write_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.write_context_unlocked(id, ctx);
    }

    /// Unlocked write. Only for use while the caller already holds the lock.
    fn write_context_unlocked(&self, id: &str, ctx: &SessionContext) {
        let path = self.context_file(id);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(ctx) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }
}

/// Parse a session's `<id>.messages.ndjson` from an explicit **session directory**.
///
/// Shared by [`SessionStore::load_messages_in`] (which owns the sessions root and
/// joins `<id>` itself) and [`SessionStore::read_title_in`] (which is already
/// handed the session directory). Keeping the join in exactly one place is what
/// prevents the doubled-path bug that made every auto-title "New Session".
fn load_messages_from_dir(session_dir: &std::path::Path, id: &str) -> Vec<StoredMessage> {
    let path = session_dir.join(format!("{}.messages.ndjson", sanitize_id(id)));
    load_messages_from_path(&path)
}

/// Read and parse one ndjson messages file. Unparsable lines are skipped, not
/// fatal: a single corrupt line must not blank the whole history (Java parity).
fn load_messages_from_path(path: &std::path::Path) -> Vec<StoredMessage> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    content
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<StoredMessage>(line).ok())
        .collect()
}

/// Flatten a session id into a single, safe path segment.
///
/// Defence in depth behind [`SessionStore::is_valid_id`]: HTTP handlers reject a
/// malformed id with 400 (Java parity), but this module is also reachable from
/// internal callers, and one unchecked path is enough to write outside the
/// sessions root. Rather than failing, the id is *flattened* — separators and
/// traversal sequences are replaced — so the worst case is a harmless
/// oddly-named directory inside the root.
///
/// A single `.` is preserved on purpose: it cannot traverse, and rewriting it
/// would remap an otherwise-legal id to a different directory. Only the `..`
/// sequence and path separators are neutralized.
///
/// Length is capped for the same reason `is_valid_id` caps it: an unbounded id
/// would produce a path the filesystem refuses, turning a bad request into an
/// opaque I/O error.
pub fn sanitize_id(id: &str) -> String {
    const MAX_LEN: usize = 128;
    // Neutralize separators and Windows-reserved characters first, then collapse
    // any `..` the replacements may have produced (e.g. `.\.` → `._.` is fine,
    // but `..` must not survive). Looping handles overlapping cases like `...`.
    let mut flat: String = id
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if (c as u32) < 0x20 => '_',
            c => c,
        })
        .collect();
    while flat.contains("..") {
        flat = flat.replace("..", "_");
    }
    let flat: String = flat.chars().take(MAX_LEN).collect();
    if flat.is_empty() {
        "_invalid_".to_string()
    } else {
        flat
    }
}

/// Truncate a sidebar label the way the Java kernel does (>30 chars → 30 + "...").
fn truncate_label(label: &str) -> String {
    let chars: Vec<char> = label.chars().collect();
    if chars.len() > 30 {
        let head: String = chars[..30].iter().collect();
        format!("{}...", head)
    } else {
        label.to_string()
    }
}

/// Last-activity timestamp: max mtime over the session's data files
/// (messages / snapshot / stream / usage), falling back to the directory
/// mtime. Same file set as the Java kernel's `lastActivityOf`; directory
/// mtime alone would go stale on appends and refresh on unrelated writes.
fn last_activity_of(dir: &std::path::Path, id: &str) -> i64 {
    let suffixes = [
        ".messages.ndjson",
        ".snapshot.json",
        ".stream.ndjson",
        ".usage.ndjson",
    ];
    let mut latest: i64 = 0;
    for s in suffixes {
        let f = dir.join(format!("{}{}", id, s));
        if let Ok(md) = f.metadata() {
            if let Ok(t) = md.modified() {
                if let Ok(d) = t.duration_since(std::time::UNIX_EPOCH) {
                    latest = latest.max(d.as_millis() as i64);
                }
            }
        }
    }
    if latest > 0 {
        return latest;
    }
    dir.metadata()
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// sessionId → workspace root registry, shared with the Java kernel through
/// `~/.gwork/session-roots.json`.
///
/// The frontend declares a session's owning project via the `X-Session-Cwd`
/// header on `/web/chat/input`; the Java kernel records that binding here and
/// uses it to split the global session list from per-project lists. Without
/// the same registry this kernel would list every session (including project
/// ones) under the global view and show empty project groups.
#[derive(Debug)]
pub struct SessionRoots {
    inner: std::sync::Mutex<std::collections::HashMap<String, String>>,
    /// Where the registry is persisted. Injectable so tests never write to a
    /// real installation's `~/.gwork/session-roots.json` — that file holds every
    /// session→project binding the user has accumulated, and a test that
    /// silently replaced it would orphan all of their project sessions.
    index: PathBuf,
}

impl Default for SessionRoots {
    fn default() -> Self {
        Self {
            inner: std::sync::Mutex::new(std::collections::HashMap::new()),
            index: Self::default_index_file(),
        }
    }
}

impl SessionRoots {
    fn default_index_file() -> PathBuf {
        Settings::gwork_home().join("session-roots.json")
    }

    /// Load the registry from disk (corrupt/missing file → empty, never fatal).
    pub fn load() -> Self {
        Self::load_from(Self::default_index_file())
    }

    /// Load from an explicit index file (tests point this at a scratch path).
    pub fn load_from(index: PathBuf) -> Self {
        let mut map = std::collections::HashMap::new();
        if let Ok(raw) = std::fs::read_to_string(&index) {
            if let Ok(obj) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(obj) = obj.as_object() {
                    for (k, v) in obj {
                        if let Some(s) = v.as_str() {
                            if !s.is_empty() {
                                map.insert(k.clone(), s.to_string());
                            }
                        }
                    }
                }
            }
        }
        Self {
            inner: std::sync::Mutex::new(map),
            index,
        }
    }

    /// Owning root of a session, if bound.
    pub fn bound_root(&self, session_id: &str) -> Option<String> {
        self.inner.lock().unwrap().get(session_id).cloned()
    }

    /// Record a binding (first binding wins, mirroring the Java kernel's
    /// "already bound → ignore rebind" rule) and persist.
    pub fn bind(&self, session_id: &str, root: &str) {
        if session_id.is_empty() || root.is_empty() {
            return;
        }
        let mut map = self.inner.lock().unwrap();
        if map.contains_key(session_id) {
            return;
        }
        map.insert(session_id.to_string(), root.to_string());
        drop(map);
        self.save();
    }

    /// Drop a binding (used when a session is deleted, so a later session that
    /// reuses the id is not routed to a stale root) and persist.
    pub fn unbind(&self, session_id: &str) {
        if session_id.is_empty() {
            return;
        }
        let removed = self.inner.lock().unwrap().remove(session_id).is_some();
        if removed {
            self.save();
        }
    }

    /// Every distinct root that has at least one bound session.
    ///
    /// Mirrors Java's `SessionLocator.registeredRoots()`
    /// (`new LinkedHashSet<>(boundRoots.values())`). Sorted rather than
    /// insertion-ordered because the backing map is a `HashMap`; callers use it
    /// as a set of directories to scan, where order is irrelevant (the usage
    /// ledger dedups by session id, not by root).
    ///
    /// **This is not the same as the project list.** `projects.json` holds only
    /// the projects the user explicitly registered (12 on the developer
    /// machine), while this registry holds every root a session was ever bound
    /// to (22 distinct roots across 556 bindings). Scanning only the project
    /// list silently under-reports usage — measured 4.53 B tokens vs the Java
    /// kernel's 4.64 B, 171 sessions vs 180.
    pub fn registered_roots(&self) -> Vec<String> {
        let map = self.inner.lock().unwrap();
        let mut roots: Vec<String> = map.values().cloned().collect();
        roots.sort();
        roots.dedup();
        roots
    }

    /// Number of bound sessions (diagnostics / tests).
    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().len()
    }

    /// Whether no session is bound.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn save(&self) {
        let map = self.inner.lock().unwrap();
        let value = serde_json::to_value(&*map).unwrap_or_default();
        if let Some(parent) = self.index.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string(&value) {
            let _ = std::fs::write(&self.index, json);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Keep the existing fixture call shape while production borrows its small
    // cursor enum. This forwards a reference; no events/history are cloned.
    fn load_replay_window_at(path: &PathBuf, mode: ReplayMode) -> ReplayWindow {
        super::load_replay_window_at(path, &mode)
    }

    /// Scratch sessions root, unique per test (no tempfile dev-dependency here).
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "gwork-session-test-{}-{}",
                tag,
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        /// Create `<root>/<id>/<id>.messages.ndjson` with the given ndjson lines.
        fn session(&self, id: &str, lines: &[&str]) -> PathBuf {
            let dir = self.0.join(id);
            std::fs::create_dir_all(&dir).unwrap();
            let body = lines.join("\n") + "\n";
            std::fs::write(dir.join(format!("{}.messages.ndjson", id)), body).unwrap();
            dir
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn user_line(text: &str) -> String {
        serde_json::json!({
            "role": "USER",
            "content": text,
            "createdAt": 1_700_000_000_000_i64
        })
        .to_string()
    }

    fn assistant_line(text: &str) -> String {
        serde_json::json!({
            "role": "ASSISTANT",
            "text": text,
            "content": text,
            "createdAt": 1_700_000_000_001_i64
        })
        .to_string()
    }

    /// 带 `metadata.toolTrace` 的 ASSISTANT 行（2026-12-08 起的落盘形态）。
    fn assistant_line_with_trace(text: &str, trace: serde_json::Value) -> String {
        serde_json::json!({
            "role": "ASSISTANT",
            "text": text,
            "content": text,
            "createdAt": 1_700_000_000_001_i64,
            "metadata": { "toolTrace": trace }
        })
        .to_string()
    }

    // ── 2026-12 DeepSeek：内核代写的 ASSISTANT 行不得进工作记忆 ──────────────

    /// 带 `metadata.reasoningContent` 的 ASSISTANT 行（2026-12 DeepSeek 起的落盘形态）。
    fn assistant_line_with_reasoning(text: &str, reasoning: &str) -> String {
        serde_json::json!({
            "role": "ASSISTANT",
            "text": text,
            "content": text,
            "createdAt": 1_700_000_000_001_i64,
            "metadata": { "reasoningContent": reasoning }
        })
        .to_string()
    }

    /// 带 `metadata.engineGenerated` 的 ASSISTANT 行（错误提示 / 撞顶通知的落盘形态）。
    fn assistant_line_engine_generated(text: &str) -> String {
        serde_json::json!({
            "role": "ASSISTANT",
            "text": text,
            "content": text,
            "createdAt": 1_700_000_000_002_i64,
            "metadata": { "engineGenerated": true, "toolTrace": [] }
        })
        .to_string()
    }

    /// 内核代写的提示行**不可能**有 `reasoning_content`，而官方 thinking mode 规定带
    /// tools 的请求里任何一条先前 assistant 消息缺这个字段都直接 400（即使那一轮没有
    /// 工具调用）。所以它必须像挂起占位行一样：落盘与 UI 照旧，只是不进工作记忆。
    #[test]
    fn engine_generated_assistant_rows_never_reach_the_model() {
        let s = Scratch::new("engine-generated");
        let store = SessionStore::with_base(s.0.clone());
        s.session(
            "work-err",
            &[
                &user_line("跑一下测试"),
                &assistant_line_with_reasoning("第一轮正常回复。", "第一轮的思考"),
                &user_line("再跑一次"),
                &assistant_line_engine_generated("LLM stream failed after partial output (…)。"),
                &user_line("继续"),
            ],
        );

        let hist = store.to_chat_messages("work-err", 10);
        let bodies: Vec<String> = hist.iter().map(|m| m.content_text()).collect();
        assert!(
            !bodies.iter().any(|b| b.contains("LLM stream failed")),
            "内核代写的错误行不得进工作记忆: {bodies:?}"
        );
        assert_eq!(
            hist.len(),
            4,
            "只剩 2 条 user + 1 条真实 assistant + 末尾 user: {bodies:?}"
        );

        // 判据本身：非 ASSISTANT 行、带老 metadata 的行都不得被误判。
        let user_only: StoredMessage =
            serde_json::from_str(&user_line("hi")).expect("user line parses");
        assert!(!is_engine_generated(&user_only));
        let legacy: StoredMessage =
            serde_json::from_str(&assistant_line("hello")).expect("assistant line parses");
        assert!(
            !is_engine_generated(&legacy),
            "老会话（无该键）必须逐字保持原行为"
        );
        let engine: StoredMessage = serde_json::from_str(&assistant_line_engine_generated("boom"))
            .expect("engine line parses");
        assert!(is_engine_generated(&engine));
    }

    /// 引擎代写行**带着**真实 `toolTrace` 时，`last_tool_trace` 仍必须命中它：
    /// 「上一轮跑了哪些工具」是事实，代写行只是正文不是模型写的。把它一并排除会让
    /// 注记回退去拿更早某轮的轨迹冒充「上一轮」——那正是注释里说的「谎报比不给更坏」。
    #[test]
    fn engine_generated_rows_still_carry_the_last_turn_tool_trace() {
        let s = Scratch::new("engine-generated-trace");
        let store = SessionStore::with_base(s.0.clone());
        s.session(
            "work-err-trace",
            &[
                &user_line("跑一下测试"),
                &assistant_line_with_trace(
                    "第一轮改完了。",
                    serde_json::json!([{ "tool": "bash", "ok": true, "summary": "cargo test 旧" }]),
                ),
                &serde_json::json!({
                    "role": "ASSISTANT",
                    "text": "Stopped after 20 turns (context window exhausted).",
                    "content": "Stopped after 20 turns (context window exhausted).",
                    "createdAt": 1_700_000_000_003_i64,
                    "metadata": {
                        "engineGenerated": true,
                        "toolTrace": [{ "tool": "bash", "ok": false, "summary": "cargo test 新" }]
                    }
                })
                .to_string(),
            ],
        );

        let note = store
            .last_tool_trace("work-err-trace", 10)
            .expect("代写行带着 toolTrace，必须能渲染出注记");
        assert!(
            note.contains("cargo test 新"),
            "注记必须是**这一轮**的轨迹，不能回退去拿更早那轮: {note}"
        );
    }

    // ── 2026-12-13：引擎工具记录不再进 ASSISTANT 正文 ──────────────────────

    /// 模型仿写出来的「【上一轮实际执行的工具记录】…」必须整块剥掉，正文原样保留。
    ///
    /// 实锤样本取自 `.gwork/sessions/work-mxndpzjc` 的 ASSISTANT 行。
    #[test]
    fn strip_engine_tool_trace_removes_the_echoed_record_only() {
        let echoed = "正文末句。\n\n【上一轮实际执行的工具记录】以下是本条回复生成时真实调用过的工具及其\
                     结果摘要，供你判断上面的结论是否有据：\n- bash（成功）：gourdwork.com [exit code: 0]\n\
                     - websearch（成功）：Gwork 官网\n- ……另有 3 次工具调用未列出";
        assert_eq!(
            strip_engine_tool_trace(echoed),
            "正文末句。",
            "整块记录（含标题与列表）必须消失，正文原样保留"
        );
        // 变体：markdown 加粗标题 / 块后还有正文 —— 只删块，块后的正文要留下。
        let variant = "**上一轮实际执行的工具记录**：\n- bash（成功）：x\n收尾一句话。";
        assert_eq!(strip_engine_tool_trace(variant), "收尾一句话。");
        // 空轨迹说明行同理。
        let empty_trace =
            "已修复。\n\n上一轮实际执行的工具记录：\n（本轮未执行任何工具——上面的结论没有\
                           任何工具输出作为依据）";
        assert_eq!(strip_engine_tool_trace(empty_trace), "已修复。");
        // 没有该短语时逐字节零改动（老会话与正常回答不受影响）。
        let clean = "普通回答，结尾一句。\n- 一个不属于任何记录的列表项";
        assert_eq!(strip_engine_tool_trace(clean), clean);
    }

    /// 历史重建（`to_chat_messages`）不得再把 `metadata.toolTrace` 拼进 ASSISTANT 正文
    /// —— 那正是模型照着仿写的样板来源；同时老会话里已被污染的正文要被剥干净。
    #[test]
    fn to_chat_messages_keeps_the_trace_out_of_the_assistant_body() {
        let s = Scratch::new("trace-not-in-body");
        let store = SessionStore::with_base(s.0.clone());
        s.session(
            "work-trace",
            &[
                &user_line("帮我查一下 gourdwork.com"),
                &assistant_line_with_trace(
                    "查完了。",
                    serde_json::json!([{ "tool": "bash", "ok": true, "summary": "nslookup … [exit code: 0]" }]),
                ),
                // 老会话：记录已被模型仿写进正文（work-mxg17j9h 的形态）。
                &assistant_line(
                    "已核对。\n\n【上一轮实际执行的工具记录】以下是本条回复生成时真实调用过的工具及其\
                     结果摘要，供你判断上面的结论是否有据：\n- bash（成功）：ls",
                ),
            ],
        );

        let hist = store.to_chat_messages("work-trace", 10);
        let bodies: Vec<String> = hist.iter().map(|m| m.content_text()).collect();
        assert!(
            !bodies
                .iter()
                .any(|b| b.contains("上一轮实际执行的工具记录")),
            "ASSISTANT 正文里不能再出现引擎记录块: {bodies:?}"
        );
        assert!(
            !bodies.iter().any(|b| b.contains("nslookup")),
            "toolTrace 不得再被拼进正文: {bodies:?}"
        );
        assert_eq!(bodies[1], "查完了。");
        assert_eq!(bodies[2], "已核对。");

        // 记录改由 `last_tool_trace` 取（轮次边界把 user 角色引擎注记拼在它里面）。
        s.session(
            "work-note",
            &[
                &user_line("帮我查一下 gourdwork.com"),
                &assistant_line_with_trace(
                    "查完了。",
                    serde_json::json!([{ "tool": "bash", "ok": true, "summary": "nslookup … [exit code: 0]" }]),
                ),
            ],
        );
        let note = store
            .last_tool_trace("work-note", 10)
            .expect("上一轮带 toolTrace 的 ASSISTANT 行必须能渲染出注记");
        assert!(note.starts_with(ENGINE_TOOL_TRACE_MARKER), "{note}");
        assert!(note.contains("nslookup"), "轨迹内容要保留给模型看: {note}");
        assert!(
            note.contains("不得在你的回复里复述"),
            "注记自身要带「这不是你写的」约束: {note}"
        );
        // 上一条回复没有 toolTrace（老会话 / 无该字段的落盘行）→ None，绝不回退去拿
        // 更早某轮的轨迹冒充「上一轮」；调用方按改动前行为逐字退化。
        assert!(
            store.last_tool_trace("work-trace", 10).is_none(),
            "work-trace 的最后一条回复没有 toolTrace，不得拿上一轮的冒充"
        );
        s.session("work-legacy", &[&user_line("hi"), &assistant_line("hello")]);
        assert!(store.last_tool_trace("work-legacy", 10).is_none());

        // 「上一轮」的判据与模型看到的历史**同一口径**：挂起占位行（is_pending_notice）
        // 在 `to_chat_messages` 里本就被丢弃、模型看不见，所以它后面的「上一轮」就是
        // 占位行之前那条真实回复——轨迹必须跟着一起命中它。
        // 反过来（见上方 work-trace）：最后一条回复若没有 toolTrace，就只能给 None，
        // 不能回退去拿更早某轮的数据冒充「上一轮」。
        s.session(
            "work-suspended",
            &[
                &user_line("帮我改代码"),
                &assistant_line_with_trace(
                    "第一轮改完了。",
                    serde_json::json!([{ "tool": "bash", "ok": true, "summary": "cargo test" }]),
                ),
                &user_line("那就接着跑"),
                &serde_json::json!({
                    "role": "ASSISTANT",
                    "text": "等待用户回答",
                    "content": "等待用户回答",
                    "createdAt": 1_700_000_000_002_i64,
                    "metadata": { "_pendingNotice": 1 }
                })
                .to_string(),
            ],
        );
        let note = store
            .last_tool_trace("work-suspended", 10)
            .expect("占位行前的最后一条真实回复仍应被采纳");
        assert!(note.contains("cargo test"), "{note}");
    }

    /// Regression guard for the doubled-path bug: `read_title_in` is handed the
    /// session directory itself, so routing it through `load_messages_in` (which
    /// joins `<id>` again) looked for `<dir>/<id>/<id>.messages.ndjson` and every
    /// auto-title silently degraded to "New Session".
    #[test]
    fn auto_title_is_the_first_user_message_not_new_session() {
        let s = Scratch::new("auto-title");
        s.session("work-a1", &[&user_line("请只回复四个字：验证通过")]);

        let store = SessionStore::with_base(s.0.clone());
        let list = store.list_sessions_in(&s.0);

        assert_eq!(list.len(), 1);
        assert_eq!(
            list[0].title, "请只回复四个字：验证通过",
            "auto-title must come from the first USER message"
        );
        assert_ne!(list[0].title, "New Session");
    }

    /// `label.txt` (the Java kernel's rename target) outranks the auto-title.
    #[test]
    fn label_txt_outranks_first_user_message() {
        let s = Scratch::new("label-wins");
        let dir = s.session("work-b1", &[&user_line("原始首条消息")]);
        std::fs::write(dir.join("label.txt"), "我改过的名字").unwrap();

        let store = SessionStore::with_base(s.0.clone());
        let list = store.list_sessions_in(&s.0);

        assert_eq!(list[0].title, "我改过的名字");
    }

    /// Long auto-titles are truncated the way the Java kernel does (>30 → 30 + "...").
    #[test]
    fn long_auto_title_is_truncated_to_30_chars() {
        let s = Scratch::new("truncate");
        let long: String = "字".repeat(45);
        s.session("work-c1", &[&user_line(&long)]);

        let store = SessionStore::with_base(s.0.clone());
        let list = store.list_sessions_in(&s.0);

        let expected: String = "字".repeat(30) + "...";
        assert_eq!(list[0].title, expected);
        assert_eq!(list[0].title.chars().count(), 33);
    }

    /// The assistant body lives under `text` in Java-written lines; a title
    /// fallback must not mistake it for a user message.
    #[test]
    fn assistant_only_session_falls_back_to_new_session() {
        let s = Scratch::new("assistant-only");
        s.session("work-d1", &[&assistant_line("只有助手消息")]);

        let store = SessionStore::with_base(s.0.clone());
        let list = store.list_sessions_in(&s.0);

        assert_eq!(list[0].title, "New Session");
    }

    /// Contract lock on the two loaders: `load_messages_in` takes the **sessions
    /// root** (it joins `<id>` itself), `load_messages_from_dir` takes the
    /// **session directory**. Swapping them yields an empty list, not an error.
    #[test]
    fn the_two_message_loaders_take_different_base_dirs() {
        let s = Scratch::new("loaders");
        let dir = s.session("work-e1", &[&user_line("hello"), &assistant_line("hi")]);

        let store = SessionStore::with_base(s.0.clone());
        assert_eq!(
            store.load_messages_in(&s.0, "work-e1").len(),
            2,
            "root-based loader"
        );
        assert_eq!(
            load_messages_from_dir(&dir, "work-e1").len(),
            2,
            "dir-based loader"
        );

        // Cross-wiring must come back empty (this is exactly the bug shape).
        assert!(store.load_messages_in(&dir, "work-e1").is_empty());
        assert!(load_messages_from_dir(&s.0, "work-e1").is_empty());
    }

    /// Empty-shell directories (no messages file) are not listed as sessions.
    #[test]
    fn session_dir_without_messages_file_is_skipped() {
        let s = Scratch::new("shell");
        std::fs::create_dir_all(s.0.join("work-f1")).unwrap();
        s.session("work-f2", &[&user_line("real")]);

        let store = SessionStore::with_base(s.0.clone());
        let list = store.list_sessions_in(&s.0);

        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "work-f2");
    }

    // ── Paged listing ─────────────────────────────────────────────────────

    /// Walking every page must reproduce the full listing exactly once — no
    /// duplicate and no dropped row. `read_dir` order is arbitrary and
    /// `last_activity` is a millisecond timestamp, so without the id tiebreak
    /// two sessions sharing a millisecond could land on both pages (or neither)
    /// between two calls.
    #[test]
    fn paging_walks_every_session_exactly_once() {
        let s = Scratch::new("paging-walk");
        for n in 0..7 {
            s.session(&format!("work-p{n}"), &[&user_line(&format!("会话 {n}"))]);
        }
        let store = SessionStore::with_base(s.0.clone());
        let all = store.list_sessions_in(&s.0);
        assert_eq!(all.len(), 7);

        let mut walked: Vec<String> = Vec::new();
        let mut offset = 0usize;
        loop {
            let page = store.list_sessions_paged(Some(&s.0), offset, 3, &|_id: &str| true);
            page.items.iter().for_each(|m| walked.push(m.id.clone()));
            assert!(page.items.len() <= 3, "a page must never exceed the limit");
            if !page.has_more {
                break;
            }
            offset += 3;
        }

        let mut expected: Vec<String> = all.iter().map(|m| m.id.clone()).collect();
        expected.sort();
        walked.sort();
        assert_eq!(walked, expected);
    }

    /// `total` counts what the filter admitted (not the window), and the filter
    /// runs before the cut so a rejected session never eats a slot.
    #[test]
    fn paged_total_counts_filtered_candidates_and_window_is_full() {
        let s = Scratch::new("paging-filter");
        for n in 0..5 {
            s.session(&format!("work-q{n}"), &[&user_line(&format!("会话 {n}"))]);
        }
        let store = SessionStore::with_base(s.0.clone());

        let page = store.list_sessions_paged(Some(&s.0), 0, 2, &|id: &str| id != "work-q0");

        assert_eq!(
            page.total, 4,
            "total counts admitted sessions, not the window"
        );
        assert_eq!(
            page.items.len(),
            2,
            "a rejected session must not consume a slot"
        );
        assert!(page.has_more);
        assert!(page.items.iter().all(|m| m.id != "work-q0"));
    }

    /// An offset past the end is an empty page, not a panic, and `has_more`
    /// stays false so a client paging to the end stops instead of looping.
    #[test]
    fn paged_offset_past_the_end_is_empty_and_terminal() {
        let s = Scratch::new("paging-past-end");
        s.session("work-r0", &[&user_line("唯一会话")]);
        let store = SessionStore::with_base(s.0.clone());

        let page = store.list_sessions_paged(Some(&s.0), 50, 10, &|_id: &str| true);

        assert!(page.items.is_empty());
        assert!(!page.has_more);
        assert_eq!(page.total, 1);
    }

    /// A missing sessions directory must degrade to an empty page rather than
    /// an error — mobile lists a workspace the moment it appears in the project
    /// registry, before any session has ever been written under it.
    #[test]
    fn paged_listing_of_a_missing_dir_is_empty_not_an_error() {
        let s = Scratch::new("paging-missing");
        let store = SessionStore::with_base(s.0.clone());
        let gone = s.0.join("never-created");

        let page = store.list_sessions_paged(Some(&gone), 0, 10, &|_id: &str| true);

        assert!(page.items.is_empty());
        assert_eq!(page.total, 0);
        assert!(!page.has_more);
    }

    /// Empty shells are still skipped in a paged listing — the sidebar must
    /// never show "New Session" ghosts just because paging deferred the read.
    #[test]
    fn paged_listing_still_skips_empty_shells() {
        let s = Scratch::new("paging-shell");
        std::fs::create_dir_all(s.0.join("work-s1")).unwrap();
        s.session("work-s2", &[&user_line("real")]);
        let store = SessionStore::with_base(s.0.clone());

        let page = store.list_sessions_paged(Some(&s.0), 0, 10, &|_id: &str| true);

        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].id, "work-s2");
    }

    // ── Path-traversal defence ────────────────────────────────────────────

    #[test]
    fn sanitize_neutralizes_separators_and_traversal() {
        // `..\escape` → the separator becomes `_`, then the surviving `..`
        // collapses to `_`, giving `__escape`. What matters is that no separator
        // and no `..` sequence survives — the exact spelling is an artifact.
        for evil in [
            "..\\escape",
            "../escape",
            "..",
            "a/../../b",
            "....\\....\\x",
        ] {
            let flat = sanitize_id(evil);
            assert!(
                !flat.contains('\\'),
                "{:?} kept a backslash: {}",
                evil,
                flat
            );
            assert!(!flat.contains('/'), "{:?} kept a slash: {}", evil, flat);
            assert!(
                !flat.contains(".."),
                "{:?} kept a traversal sequence: {}",
                evil,
                flat
            );
            assert!(!flat.is_empty());
        }
        // Windows-reserved characters cannot appear in a file name.
        assert_eq!(sanitize_id("a:b*c?d"), "a_b_c_d");
        // Control characters are flattened too.
        assert_eq!(sanitize_id("a\u{0}b"), "a_b");
    }

    /// A single dot is legal in a file name and must survive: rewriting it
    /// would remap an otherwise-valid id to a different directory.
    #[test]
    fn sanitize_preserves_a_single_dot() {
        assert_eq!(sanitize_id("work-v1.2"), "work-v1.2");
        assert_eq!(sanitize_id("plain"), "plain");
    }

    #[test]
    fn sanitize_caps_length_and_never_returns_empty() {
        let long = "a".repeat(400);
        assert_eq!(sanitize_id(&long).len(), 128);
        assert_eq!(sanitize_id(""), "_invalid_");
        assert_eq!(sanitize_id("///"), "___");
    }

    /// The exploit that was confirmed live before the guard: a traversal id
    /// must not produce a path outside the sessions root.
    ///
    /// Asserted structurally rather than via `canonicalize`, because on Windows
    /// `canonicalize` returns a `\\?\` verbatim prefix that a plain path does
    /// not carry, so comparing the two always fails even when the path is fine.
    #[test]
    fn session_dir_cannot_escape_the_sessions_root() {
        let s = Scratch::new("traversal");
        let store = SessionStore::with_base(s.0.clone());

        for evil in [
            "..\\escape",
            "../escape",
            "..",
            "a/../../b",
            "....\\....\\x",
            "..",
        ] {
            let dir = store.session_dir_pub(evil);
            assert!(
                dir.starts_with(&s.0),
                "id {:?} escaped the root: {}",
                evil,
                dir.display()
            );
            assert!(
                !dir.components()
                    .any(|c| matches!(c, std::path::Component::ParentDir)),
                "id {:?} produced a path containing `..`: {}",
                evil,
                dir.display()
            );
            // Exactly one segment below the root: a sanitized id can never
            // introduce a separator, so it cannot nest either.
            assert_eq!(
                dir.strip_prefix(&s.0).unwrap().components().count(),
                1,
                "id {:?} nested below the root: {}",
                evil,
                dir.display()
            );
        }
    }

    /// Writing through a traversal id must land inside the root, not beside it.
    #[test]
    fn write_context_with_a_traversal_id_stays_inside_the_root() {
        let s = Scratch::new("traversal-write");
        let store = SessionStore::with_base(s.0.clone());

        store.write_context("..\\pwned", &SessionContext::default());

        // Nothing may appear as a sibling of the sessions root.
        let sibling = s.0.parent().unwrap().join("pwned");
        assert!(
            !sibling.exists(),
            "traversal wrote outside the root: {}",
            sibling.display()
        );

        // The flattened directory is inside the root instead.
        let inside = store.session_dir_pub("..\\pwned");
        assert!(
            inside.starts_with(&s.0),
            "flattened dir {} is outside the root",
            inside.display()
        );
        assert!(
            inside.join("context.json").exists(),
            "expected context.json at {}",
            inside.display()
        );
    }

    /// `write_context` must be atomic (temp + rename), not a bare `fs::write`.
    ///
    /// Why this is a test and not a comment: a real user's home contained a
    /// literally corrupt context.json —
    ///   { "model": "...", "thinking": "high" }00000
    ///   }
    /// i.e. a valid document followed by a stale tail. `read_context` cannot parse
    /// that, falls back to `SessionContext::default()` **silently**, and the user
    /// sees their chosen thinking level and context window reset to "default" +
    /// 256K. The write path is reachable twice in quick succession (model + level
    /// saved on one click path), so a torn write is not hypothetical.
    ///
    /// Locked here: after writing, no temp file may linger, and the result must
    /// round-trip through `read_context`.
    #[test]
    fn context_write_is_atomic_and_leaves_no_temp_file() {
        let s = Scratch::new("context-atomic");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-atomic-probe";

        let ctx = SessionContext {
            model: Some("GourdWork-test".into()),
            thinking: Some("high".into()),
            context_length: Some(1_000_000),
            ..Default::default()
        };
        store.write_context(id, &ctx);

        let dir = store.session_dir_pub(id);
        let final_path = dir.join("context.json");
        assert!(
            final_path.exists(),
            "context.json missing at {}",
            final_path.display()
        );

        // No sidecar may survive a successful write: a leftover *.json.tmp is the
        // signature of a non-atomic path (or of a rename that silently failed).
        let leftovers: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp file(s) left behind after write_context: {:?}",
            leftovers
        );

        // The bytes on disk must be exactly one parseable document — the old bug
        // produced a file that started as valid JSON and then carried a tail.
        let raw = std::fs::read_to_string(&final_path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw)
            .unwrap_or_else(|e| panic!("context.json is not valid JSON: {e}\n{raw}"));
        assert_eq!(parsed["thinking"], "high");
        // Field name is the raw snake_case on purpose: SessionContext carries no
        // #[serde(rename)] on context_length (only forceCompact/compactFocus do),
        // which is exactly what the files on disk show — "context_length": 256000.
        assert_eq!(parsed["context_length"], 1_000_000);

        let back = store.read_context(id);
        assert_eq!(back.thinking.as_deref(), Some("high"));
        assert_eq!(back.context_length, Some(1_000_000));

        // Rewriting (a second pick on the same session) must replace, not append.
        let ctx2 = SessionContext {
            thinking: Some("low".into()),
            ..Default::default()
        };
        store.write_context(id, &ctx2);
        let back2 = store.read_context(id);
        assert_eq!(
            back2.thinking.as_deref(),
            Some("low"),
            "second write must not corrupt"
        );

        let _ = std::fs::remove_dir_all(&s.0);
    }

    /// Conversation connector selection must round-trip through context.json
    /// with all three states distinguishable: never picked (`None`, key
    /// absent — legacy files load unchanged), explicitly none (`Some([])`),
    /// and a real selection. The run gate keys off exactly this distinction
    /// (`None`/`Some([])` → no connectors in chat; `Some([...])` → only those).
    #[test]
    fn context_mcp_servers_round_trips_all_three_states() {
        let s = Scratch::new("context-mcp-servers");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-mcp-pick";

        // Legacy file without the key: loads as None, siblings intact.
        let dir = store.session_dir_pub(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("context.json"),
            r#"{"model":"m1","thinking":"high"}"#,
        )
        .unwrap();
        let legacy = store.read_context(id);
        assert_eq!(legacy.mcp_servers, None);
        assert_eq!(legacy.model.as_deref(), Some("m1"));

        // Explicit empty selection persists as [] — NOT skipped like None.
        store.update_context(id, |ctx| ctx.mcp_servers = Some(Vec::new()));
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("context.json")).unwrap())
                .unwrap();
        assert_eq!(
            raw["mcpServers"],
            serde_json::json!([]),
            "Some([]) must be written, not omitted"
        );
        assert_eq!(store.read_context(id).mcp_servers, Some(Vec::new()));

        // A real selection round-trips and a sibling picker write keeps it.
        store.update_context(id, |ctx| {
            ctx.mcp_servers = Some(vec!["memory".into(), "deepwiki".into()])
        });
        store.update_context(id, |ctx| ctx.thinking = Some("low".into()));
        let back = store.read_context(id);
        assert_eq!(
            back.mcp_servers,
            Some(vec!["memory".to_string(), "deepwiki".to_string()])
        );
        assert_eq!(
            back.thinking.as_deref(),
            Some("low"),
            "sibling field write must not clobber the selection"
        );

        let _ = std::fs::remove_dir_all(&s.0);
    }

    /// Concurrent field-level picker writes must merge, not overwrite each
    /// other's fields.
    ///
    /// Regression for the "切到新增任务页后发送，思考等级与上下文长度全变默认"
    /// defect: `inheritSelectionToSession` fires model/thinking/context selects
    /// in parallel. With the old `read_context()` + `write_context()` split each
    /// request read an empty document and wrote back only its own field, so the
    /// last rename silently erased the other two (measured 0/30 sessions with
    /// all three fields on the real kernel). Java's in-memory `Map.put` merges
    /// per field and never had this failure mode.
    #[test]
    fn concurrent_context_updates_preserve_every_field() {
        let s = Scratch::new("context-concurrent");
        let id = "work-concurrent-probe";

        // Each thread owns a fresh SessionStore, exactly like an axum handler
        // constructing one via `bind_session_cwd` / `store_for`. A per-store
        // lock would not exclude them — this asserts the lock is process-wide.
        let writers: Vec<std::thread::JoinHandle<()>> = vec![
            std::thread::spawn({
                let base = s.0.clone();
                move || {
                    SessionStore::with_base(base).update_context(id, |ctx| {
                        ctx.model = Some("GourdWork-test".into());
                    });
                }
            }),
            std::thread::spawn({
                let base = s.0.clone();
                move || {
                    SessionStore::with_base(base).update_context(id, |ctx| {
                        ctx.thinking = Some("high".into());
                    });
                }
            }),
            std::thread::spawn({
                let base = s.0.clone();
                move || {
                    SessionStore::with_base(base).update_context(id, |ctx| {
                        ctx.context_length = Some(1_000_000);
                    });
                }
            }),
        ];
        for w in writers {
            w.join().expect("context writer panicked");
        }

        let ctx = SessionStore::with_base(s.0.clone()).read_context(id);
        assert_eq!(ctx.model.as_deref(), Some("GourdWork-test"), "model lost");
        assert_eq!(ctx.thinking.as_deref(), Some("high"), "thinking lost");
        assert_eq!(ctx.context_length, Some(1_000_000), "context_length lost");

        // Also lock down the field-level semantics: a later single-field update
        // must leave its siblings untouched.
        SessionStore::with_base(s.0.clone()).update_context(id, |ctx| ctx.interrupted = Some(true));
        let ctx = SessionStore::with_base(s.0.clone()).read_context(id);
        assert_eq!(ctx.interrupted, Some(true));
        assert_eq!(ctx.thinking.as_deref(), Some("high"));
        assert_eq!(ctx.context_length, Some(1_000_000));

        let _ = std::fs::remove_dir_all(&s.0);
    }

    /// The message file name is built from the id as well, so it needs the same
    /// treatment — a sanitized directory with an unsanitized file name would
    /// still escape.
    #[test]
    fn messages_file_name_is_sanitized_too() {
        let s = Scratch::new("traversal-filename");
        let store = SessionStore::with_base(s.0.clone());

        let msg = StoredMessage {
            role: "USER".into(),
            content: "x".into(),
            text: None,
            blocks: None,
            created_at: 1,
            metadata: None,
        };
        store.append_message("..\\..\\escaped", &msg).unwrap();

        // The two-levels-up target must not exist.
        let grandparent = s.0.parent().unwrap().parent().unwrap().to_path_buf();
        assert!(
            !grandparent.join("escaped.messages.ndjson").exists(),
            "message file escaped two levels up"
        );
        assert!(
            !s.0.parent()
                .unwrap()
                .join("escaped.messages.ndjson")
                .exists(),
            "message file escaped one level up"
        );

        // And the message must be readable back through the same (flattened) id,
        // proving it landed inside the root rather than being discarded.
        let back = store.load_messages("..\\..\\escaped");
        assert_eq!(back.len(), 1, "message did not round-trip inside the root");
        assert_eq!(back[0].content, "x");
    }

    /// `read_title` is the store-relative accessor (it joins `session_dir`
    /// itself), while `read_title_in` is handed the directory. Both must agree,
    /// and both must honour the label.txt > title.txt > first-message order.
    #[test]
    fn read_title_resolves_through_session_dir() {
        let s = Scratch::new("read-title");
        let dir = s.session("work-t1", &[&user_line("首条消息内容")]);
        let store = SessionStore::with_base(s.0.clone());

        // No label file: falls back to the first user message.
        assert_eq!(store.read_title("work-t1"), "首条消息内容");
        assert_eq!(
            store.read_title_in(&dir, "work-t1"),
            store.read_title("work-t1")
        );

        // This kernel's historical rename target.
        std::fs::write(dir.join("title.txt"), "旧版标题").unwrap();
        assert_eq!(store.read_title("work-t1"), "旧版标题");

        // The Java kernel's rename target outranks it.
        std::fs::write(dir.join("label.txt"), "新版标题").unwrap();
        assert_eq!(store.read_title("work-t1"), "新版标题");

        // An empty label file must not blank the title out.
        std::fs::write(dir.join("label.txt"), "   \n").unwrap();
        assert_eq!(store.read_title("work-t1"), "旧版标题");
    }

    /// A session id that cannot resolve must not panic and must not read
    /// outside the root.
    #[test]
    fn read_title_on_unknown_session_is_new_session() {
        let s = Scratch::new("read-title-unknown");
        let store = SessionStore::with_base(s.0.clone());
        assert_eq!(store.read_title("work-does-not-exist"), "New Session");
        assert_eq!(store.read_title("..\\escape"), "New Session");
    }

    /// `delete_session` must distinguish "removed something" from "nothing was
    /// there": the HTTP layer answers 200 vs 404 based on this, and reporting
    /// success for a missing directory is what made a failed delete look fine.
    #[test]
    fn delete_session_reports_whether_it_removed_anything() {
        let s = Scratch::new("delete");
        s.session("work-del1", &[&user_line("hello")]);
        let store = SessionStore::with_base(s.0.clone());

        assert!(
            store.delete_session("work-del1").unwrap(),
            "first delete removes the dir"
        );
        assert!(!s.0.join("work-del1").exists());
        assert!(
            !store.delete_session("work-del1").unwrap(),
            "second delete finds nothing"
        );
        assert!(!store.delete_session("work-never-existed").unwrap());
    }

    #[test]
    fn delete_session_shares_the_append_mutation_lock() {
        let s = Scratch::new("delete-mutation-lock");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-del-lock";
        s.session(id, &[&user_line("hello")]);
        let dir = store.session_dir(id);
        let append_lock = session_mutation_lock(&dir);
        let delete_lock = session_mutation_lock(&store.session_dir(id));
        assert!(Arc::ptr_eq(&append_lock, &delete_lock));

        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let held_dir = dir.clone();
        let holder = std::thread::spawn(move || {
            with_session_mutation(&held_dir, || {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            });
        });
        entered_rx.recv().unwrap();

        let (deleted_tx, deleted_rx) = std::sync::mpsc::channel();
        let deleting_store = SessionStore::with_base(s.0.clone());
        let deleting = std::thread::spawn(move || {
            deleted_tx
                .send(deleting_store.delete_session(id).unwrap())
                .unwrap();
        });
        assert!(
            deleted_rx
                .recv_timeout(std::time::Duration::from_millis(50))
                .is_err(),
            "delete must wait for a mutation already holding the session lock"
        );
        release_tx.send(()).unwrap();
        holder.join().unwrap();
        assert!(deleted_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap());
        deleting.join().unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn delete_tombstone_rejects_writer_queued_on_session_lock() {
        let s = Scratch::new("delete-queued-writer");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-delete-queued";
        s.session(id, &[&user_line("old")]);
        let dir = store.session_dir(id);
        let lock = session_mutation_lock(&dir);
        let held = lock.lock().unwrap();

        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (write_tx, write_rx) = std::sync::mpsc::channel();
        let queued_store = SessionStore::with_base(s.0.clone());
        let queued = std::thread::spawn(move || {
            ready_tx.send(()).unwrap();
            let msg = StoredMessage {
                role: "USER".into(),
                content: "late".into(),
                text: None,
                blocks: None,
                created_at: 2,
                metadata: None,
            };
            write_tx
                .send(queued_store.append_message(id, &msg))
                .unwrap();
        });
        ready_rx.recv().unwrap();
        // The writer has been launched while the mutex is held. Delete cannot
        // overtake it; after it completes, deletion leaves a durable tombstone.
        drop(held);
        let _ = write_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap();
        queued.join().unwrap();
        assert!(store.delete_session(id).unwrap());
        let msg = StoredMessage {
            role: "USER".into(),
            content: "stale".into(),
            text: None,
            blocks: None,
            created_at: 3,
            metadata: None,
        };
        assert_eq!(
            store.append_message(id, &msg).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        assert!(!dir.exists());
    }

    #[test]
    fn deleted_session_rejects_late_append_and_rename() {
        let s = Scratch::new("delete-barrier-late");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-delete-barrier";
        s.session(id, &[&user_line("old")]);
        assert!(store.delete_session(id).unwrap());
        let msg = StoredMessage {
            role: "USER".into(),
            content: "late".into(),
            text: None,
            blocks: None,
            created_at: 2,
            metadata: None,
        };
        assert_eq!(
            store.append_message(id, &msg).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        store.rename_session(id, "late title");
        store.append_stream_frame(id, &Frame::new("text").session(id).text("late"));
        assert!(
            !s.0.join(id).exists(),
            "stale operations must not recreate deleted session"
        );
    }

    #[test]
    fn delete_session_flushes_pending_delta_and_evicts_stream_caches() {
        let s = Scratch::new("delete-stream-cache");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-del-stream";
        let path = store.stream_file(id);
        let frame: Frame = serde_json::from_value(serde_json::json!({
            "type": "text", "createdAt": 0, "text": "pending"
        }))
        .unwrap();
        store.append_stream_frame(id, &frame);
        stream_index_cache().lock().unwrap().insert(
            path.clone(),
            new_stream_index(0, None, std::sync::Arc::new(Vec::new()), 0, None),
        );

        store.delete_session(id).unwrap();
        assert!(!delta_buffers().lock().unwrap().contains_key(&path));
        assert!(!stream_index_cache().lock().unwrap().contains_key(&path));
        assert!(
            !path.exists(),
            "session directory removal follows the pending flush"
        );
    }

    /// `has_user_message` 是「该会话是否已出现在侧栏」的判定（列表只收录有 USER
    /// 消息的会话）。`/web/chat/input` 用它决定是否向移动端广播列表变更提示：
    /// 判错方向会把「电脑端新建任务」漏成不刷新（用户报障），或把每次续聊都当成新建。
    #[test]
    fn has_user_message_matches_sidebar_visibility() {
        let s = Scratch::new("has-user");
        let store = SessionStore::with_base(s.0.clone());
        // 从未落盘 / 只有空目录：都算「尚未出现」
        assert!(!store.has_user_message("work-none"));
        std::fs::create_dir_all(s.0.join("work-emptydir")).unwrap();
        assert!(
            !store.has_user_message("work-emptydir"),
            "empty dir is not yet in the sidebar"
        );
        // 只有 AI 行（无 USER）：列表会跳过它，这里也必须为 false
        s.session("work-aionly", &[&assistant_line("orphan answer")]);
        assert!(
            !store.has_user_message("work-aionly"),
            "AI-only session is skipped by list_sessions"
        );
        // 有 USER 行（哪怕前面还有 AI 行 / 空行）：true
        s.session("work-u1", &[&user_line("hello")]);
        assert!(store.has_user_message("work-u1"));
        s.session(
            "work-mixed",
            &["", &assistant_line("first"), &user_line("question")],
        );
        assert!(
            store.has_user_message("work-mixed"),
            "first USER line anywhere counts"
        );
    }

    /// Deleting through a traversal id must not touch anything outside the root.
    #[test]
    fn delete_session_cannot_escape_the_root() {
        let s = Scratch::new("delete-traversal");
        let store = SessionStore::with_base(s.0.clone());
        // A sibling directory that must survive.
        let sibling = s.0.parent().unwrap().join("gwork-must-survive");
        std::fs::create_dir_all(&sibling).unwrap();

        let _ = store.delete_session("..\\gwork-must-survive");
        assert!(
            sibling.exists(),
            "traversal delete escaped the sessions root"
        );
        let _ = std::fs::remove_dir_all(&sibling);
    }

    /// `unbind` drops a binding and persists, so a re-created session with the
    /// same id is not routed to a stale root.
    ///
    /// Uses `load_from` with a scratch index: `bind`/`unbind` persist on every
    /// call, and the default index is the real `~/.gwork/session-roots.json`,
    /// which holds every binding the user has accumulated. A test writing there
    /// would orphan all of their project sessions.
    #[test]
    fn session_roots_bind_and_unbind_round_trip() {
        let s = Scratch::new("roots");
        let index = s.0.join("session-roots.json");
        let roots = SessionRoots::load_from(index.clone());

        roots.bind("work-x", "D:\\proj-a");
        assert_eq!(roots.bound_root("work-x").as_deref(), Some("D:\\proj-a"));
        assert!(index.exists(), "bind must persist");

        // First binding wins (Java parity): a rebind must not move the session.
        roots.bind("work-x", "D:\\proj-b");
        assert_eq!(roots.bound_root("work-x").as_deref(), Some("D:\\proj-a"));

        roots.unbind("work-x");
        assert_eq!(roots.bound_root("work-x"), None);

        // After unbind a fresh binding to a different root is accepted.
        roots.bind("work-x", "D:\\proj-b");
        assert_eq!(roots.bound_root("work-x").as_deref(), Some("D:\\proj-b"));

        // Unbinding an unknown/empty id is a no-op, not a panic.
        roots.unbind("work-never-bound");
        roots.unbind("");

        // A reload sees the persisted state.
        let reloaded = SessionRoots::load_from(index);
        assert_eq!(reloaded.bound_root("work-x").as_deref(), Some("D:\\proj-b"));
    }

    /// Empty/invalid inputs must not create a binding.
    #[test]
    fn session_roots_ignores_empty_inputs() {
        let s = Scratch::new("roots-empty");
        let roots = SessionRoots::load_from(s.0.join("session-roots.json"));
        roots.bind("", "D:\\proj");
        roots.bind("work-y", "");
        assert_eq!(roots.bound_root(""), None);
        assert_eq!(roots.bound_root("work-y"), None);
    }

    // ─── Transient (progress-only) frames are not persisted ────────────────
    //
    // The skip list in `append_stream_frame` is a silent-failure surface: adding
    // a frame type to it makes that frame vanish from history replay with no
    // error anywhere, and *removing* one bloats stream files that already reach
    // tens of megabytes. Both directions are pinned here.

    /// Read back the persisted frame types for a session.
    fn persisted_types(store: &SessionStore, id: &str) -> Vec<String> {
        let path = store.stream_file(id);
        if !path.exists() {
            return Vec::new();
        }
        std::fs::read_to_string(&path)
            .unwrap_or_default()
            .lines()
            .filter(|l| !l.trim().is_empty())
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .filter_map(|v| v.get("type").and_then(|t| t.as_str()).map(String::from))
            .collect()
    }

    #[test]
    fn progress_only_frames_are_not_written_to_the_stream_file() {
        let s = Scratch::new("transient");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-transient";

        // One of each transient type, plus two frames that MUST survive so the
        // test cannot pass by simply writing nothing.
        store.append_stream_frame(id, &Frame::action_draft(id, "write", "c1"));
        store.append_stream_frame(id, &Frame::action_args(id, "c1", 128));
        store.append_stream_frame(id, &Frame::agent_progress(id, "explore", "d", "i1", "read"));
        store.append_stream_frame(id, &Frame::reason_start(id, 0));
        store.append_stream_frame(id, &Frame::tps_progress(id, 500, 40, Some(860)));
        store.append_stream_frame(id, &Frame::bg_polling(id, "call_aw", 2, true));
        store.append_stream_frame(
            id,
            &Frame::bg_running(id, "bash", "bg-ab12", "cargo build", "running"),
        );
        store.append_stream_frame(id, &Frame::bg_done(id, "bg-ab12", 0));
        store.append_stream_frame(
            id,
            &Frame::action_start(id, "write", "c1", serde_json::json!({})),
        );
        store.append_stream_frame(id, &Frame::done(id));

        let types = persisted_types(&store, id);
        for transient in [
            "action_draft",
            "action_args",
            "agent_progress",
            "reason_start",
            "tps_progress",
            "bg_polling",
            "bg_running",
            "bg_done",
        ] {
            assert!(
                !types.contains(&transient.to_string()),
                "{} is progress-only and must not be persisted; got {:?}",
                transient,
                types
            );
        }
        // The non-transient frames must still be there — otherwise the assertions
        // above would pass vacuously on an empty file.
        assert!(
            types.contains(&"action_start".to_string()),
            "got {:?}",
            types
        );
        assert!(types.contains(&"done".to_string()), "got {:?}", types);
        assert_eq!(
            types.len(),
            2,
            "exactly the two durable frames: {:?}",
            types
        );
    }

    /// `action_draft` specifically: it is a skeleton placeholder whose only job
    /// is to fill the argument-streaming gap in a *live* stream. On replay the
    /// card is rebuilt from `action_start` + `action_end`, and the frontend notes
    /// its replay path "theoretically never sees" this type. Java's
    /// `ofActionDraft` documents the same ("不落盘").
    #[test]
    fn action_draft_is_transient_but_action_start_is_durable() {
        let s = Scratch::new("draft-transient");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-draft";

        // The real lifecycle: draft → args progress → start → end.
        store.append_stream_frame(id, &Frame::action_draft(id, "write", "c1"));
        store.append_stream_frame(id, &Frame::action_args(id, "c1", 64));
        store.append_stream_frame(
            id,
            &Frame::action_start(id, "write", "c1", serde_json::json!({})),
        );
        store.append_stream_frame(id, &Frame::action_end(id, "write", "c1", "ok"));

        let types = persisted_types(&store, id);
        assert_eq!(
            types,
            vec!["action_start".to_string(), "action_end".to_string()],
            "replay must rebuild the card from start+end only"
        );
    }

    // ─── Write-side delta coalescing ───────────────────────────────────────
    //
    // The shape of the durable log changed (one line per owner-bounded delta
    // run instead of one line per token) and two consumers depend on it:
    // the replay *projection* (must still be lossless and in order) and the
    // `After` *cursor* (must still be exact per logical frame). These pin both.

    /// `text_replace` is durable and **never** a delta: it must land as its own
    /// line on disk, must not be merged into an adjacent `text` delta run, and
    /// must survive a replay in the same order. If it were treated as a delta
    /// it would be absorbed into the preceding prose and replayed as an
    /// *append*, putting the answer back on screen twice — the exact defect this
    /// frame exists to remove.
    #[test]
    fn text_replace_is_durable_and_never_coalesced_with_text_deltas() {
        let s = Scratch::new("text-replace-durable");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-replace";

        store.append_stream_frame(id, &Frame::new("text").session(id).text("改完了。").seq(1));
        store.append_stream_frame(
            id,
            &Frame::text_replace(id, "## 完成\n改动已落地，测试全绿。").seq(2),
        );
        store.append_stream_frame(
            id,
            &Frame::new("text").session(id).text("补充一句。").seq(3),
        );

        // `persisted_lines` flushes the delta buffer first; the two `text`
        // deltas must stay on separate lines with the replacement between them,
        // which is only true if `text_replace` broke the coalescing run (a
        // delta kind would have absorbed seq 1 and 3 into one line).
        let lines = persisted_lines(&store, id);
        assert_eq!(
            lines
                .iter()
                .filter_map(|l| l.get("type").and_then(|t| t.as_str()))
                .collect::<Vec<_>>(),
            vec!["text", "text_replace", "text"],
            "text_replace must be its own durable line and must break the delta run"
        );
        // Order is preserved and the replacement keeps its own text and seq.
        assert_eq!(lines[1]["text"], "## 完成\n改动已落地，测试全绿。");
        assert_eq!(lines[1]["eventSeq"], 2);
        assert_eq!(lines[0]["text"], "改完了。");
        assert_eq!(lines[2]["text"], "补充一句。");
    }

    /// Raw persisted lines of a session, parsed.
    fn persisted_lines(store: &SessionStore, id: &str) -> Vec<serde_json::Value> {
        store.flush_stream_deltas(id);
        let path = store.stream_file(id);
        std::fs::read_to_string(&path)
            .unwrap_or_default()
            .lines()
            .filter(|l| !l.trim().is_empty())
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .collect()
    }

    fn delta(t: &str, seq: i64, phase: &str) -> Frame {
        Frame::new("reason")
            .session("work-coalesce")
            .with_phase(phase)
            .text(t)
            .seq(seq)
    }

    #[test]
    fn consecutive_same_owner_deltas_are_one_line_with_sub_frame_bookkeeping() {
        let s = Scratch::new("coalesce-write");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-coalesce";
        for (i, t) in ["让", "我", "理解", "一下"].iter().enumerate() {
            store.append_stream_frame(id, &delta(t, i as i64, "thinking"));
        }
        store.append_stream_frame(id, &Frame::done(id).seq(4));

        let lines = persisted_lines(&store, id);
        assert_eq!(lines.len(), 2, "one merged line + done: {:?}", lines);
        assert_eq!(lines[0]["type"], "reason");
        assert_eq!(lines[0]["text"], "让我理解一下");
        assert_eq!(
            lines[0]["eventSeq"], 3,
            "cursor is the LAST sub-frame's seq"
        );
        assert_eq!(lines[0]["seqs"], serde_json::json!([0, 1, 2, 3]));
        assert_eq!(
            lines[0]["lens"],
            serde_json::json!([3, 3, 6, 6]),
            "UTF-8 byte lengths"
        );
        assert_eq!(lines[1]["type"], "done");
        assert_eq!(lines[1]["eventSeq"], 4);
    }

    /// Flush boundaries. Every non-delta frame, and every owner change (phase
    /// here — the same applies to run/agent/invocation), must start a new line
    /// so on-disk order equals arrival order and no text crosses a boundary.
    #[test]
    fn delta_batches_split_on_owner_change_and_on_other_frames() {
        let s = Scratch::new("coalesce-bounds");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-coalesce";
        store.append_stream_frame(id, &delta("a", 0, "thinking"));
        store.append_stream_frame(id, &delta("b", 1, "thinking"));
        store.append_stream_frame(id, &delta("c", 2, "text")); // phase change
        store.append_stream_frame(
            id,
            &Frame::action_start(id, "read", "c1", serde_json::json!({})).seq(3),
        );
        store.append_stream_frame(id, &Frame::action_end(id, "read", "c1", "ok").seq(4));
        store.append_stream_frame(
            id,
            &Frame::new("text")
                .session(id)
                .with_phase("text")
                .text("d")
                .seq(5),
        );
        // Same phase as "c" but a tool frame sits between them: never merged.
        store.append_stream_frame(
            id,
            &Frame::new("reason")
                .session(id)
                .with_phase("text")
                .text("e")
                .seq(6),
        );

        let lines = persisted_lines(&store, id);
        let shape: Vec<(&str, Option<i64>)> = lines
            .iter()
            .map(|l| (l["type"].as_str().unwrap_or(""), l["eventSeq"].as_i64()))
            .collect();
        assert_eq!(
            shape,
            vec![
                ("reason", Some(1)),
                ("reason", Some(2)),
                ("action_start", Some(3)),
                ("action_end", Some(4)),
                ("text", Some(5)),
                ("reason", Some(6)),
            ],
            "{:?}",
            lines
        );
        assert_eq!(lines[0]["text"], "ab");
        assert_eq!(lines[1]["text"], "c");
        assert_eq!(lines[4]["text"], "d");
        assert_eq!(lines[5]["text"], "e");
    }

    /// A merged line reaching the size bound is flushed even though the next
    /// delta has the same owner — no line grows without bound.
    #[test]
    fn delta_batch_flushes_at_the_size_bound() {
        let s = Scratch::new("coalesce-size");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-coalesce";
        let big = "x".repeat(DELTA_FLUSH_BYTES);
        store.append_stream_frame(id, &delta(&big, 0, "thinking"));
        // `big` alone is exactly at the bound: the next same-owner delta
        // must land on a NEW line, not be appended to it.
        store.append_stream_frame(id, &delta("y", 1, "thinking"));
        let lines = persisted_lines(&store, id);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["text"].as_str().unwrap().len(), DELTA_FLUSH_BYTES);
        assert_eq!(lines[1]["text"], "y");
    }

    /// Readers never observe a half-written batch: every stream reader flushes
    /// first, so `max_stream_seq` (which seeds the next run's counter) and the
    /// replay window both see the pending tokens immediately.
    #[test]
    fn readers_flush_pending_deltas_before_reading() {
        let s = Scratch::new("coalesce-read");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-coalesce";
        store.append_stream_frame(id, &delta("a", 10, "thinking"));
        store.append_stream_frame(id, &delta("b", 11, "thinking"));
        // Nothing else was appended: the batch is still in memory.
        assert_eq!(
            store.max_stream_seq(id),
            11,
            "must not seed below a seq the UI saw"
        );
        let w = load_replay_window_at(&store.stream_file(id), ReplayMode::Tail { cap: 10 });
        assert_eq!(w.events.len(), 1);
        assert_eq!(w.events[0]["text"], "ab");
    }

    /// The `After` cursor contract is per **logical** frame: a client resuming
    /// in the middle of a merged line gets exactly the sub-frames past its
    /// cursor — never the whole batch (which would render the text it already
    /// showed twice), and never nothing.
    #[test]
    fn after_mode_splits_a_merged_line_at_the_cursor() {
        let s = Scratch::new("coalesce-after");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-coalesce";
        for (i, t) in ["一", "二", "三", "四"].iter().enumerate() {
            store.append_stream_frame(id, &delta(t, i as i64, "thinking"));
        }
        store.append_stream_frame(id, &Frame::done(id).seq(4));
        let path = store.stream_file(id);

        let mid = load_replay_window_at(
            &path,
            ReplayMode::After {
                after_seq: 1,
                limit: None,
                max_bytes: None,
            },
        );
        let seqs: Vec<i64> = mid
            .events
            .iter()
            .map(|e| e["eventSeq"].as_i64().unwrap())
            .collect();
        assert_eq!(seqs, vec![2, 3, 4], "sub-frames past the cursor, then done");
        let texts: Vec<&str> = mid
            .events
            .iter()
            .take(2)
            .map(|e| e["text"].as_str().unwrap())
            .collect();
        assert_eq!(texts, vec!["三", "四"]);
        assert_eq!(mid.total_after, 3, "counts logical frames, not lines");
        for e in &mid.events {
            assert!(
                e.get("seqs").is_none() && e.get("lens").is_none(),
                "split frames carry no bookkeeping"
            );
        }

        // Limit is also logical. `afterSeq` is strict, so past seq 0 the
        // first two logical frames are tokens 1 and 2 (existing semantics:
        // the client's cursor starts at 0 = nothing seen, and replay-from-
        // zero uses the Rounds path, not After).
        let two = load_replay_window_at(
            &path,
            ReplayMode::After {
                after_seq: -1,
                limit: Some(2),
                max_bytes: None,
            },
        );
        assert_eq!(two.events.len(), 2);
        assert_eq!(two.events[0]["text"], "一");
        assert_eq!(two.events[1]["text"], "二");
        assert_eq!(two.total_after, 5, "four sub-frames + done");
    }

    /// 【回归护栏 · 2026-12 code review】After 的字节预算只能把这一页截成**连续前缀**。
    ///
    /// 旧实现超预算时只是 `return`（跳过这一行），而 `read_probe_range` 的闭包无法中止
    /// 迭代：`used` 不再增长，后面任何「放得下剩余预算」的小行都会被重新收进来，页面
    /// 中间就缺了帧。客户端按本页最大 seq 续拉，缺的那几帧永久丢失。
    /// 移动端把 After 单页帧数从 500 放大到 5000 后，字节预算成为真正的约束条件，
    /// 这条路径从「几乎碰不到」变成「长轮次必然碰到」，必须有护栏。
    #[test]
    fn after_budget_truncates_to_a_contiguous_prefix() {
        let s = Scratch::new("after-budget");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-after-budget";
        let path = store.stream_file(id);
        let big = "x".repeat(4000);
        write_stream_line(
            &path,
            &format!(r#"{{"type":"text","sessionId":"{id}","eventSeq":1,"text":"a"}}"#),
        );
        write_stream_line(
            &path,
            &format!(r#"{{"type":"text","sessionId":"{id}","eventSeq":2,"text":"{big}"}}"#),
        );
        // 放得下剩余预算的小行：旧实现会把它收进来，在 seq 2 处留洞。
        write_stream_line(
            &path,
            &format!(r#"{{"type":"text","sessionId":"{id}","eventSeq":3,"text":"b"}}"#),
        );

        let w = load_replay_window_at(
            &path,
            ReplayMode::After {
                after_seq: 0,
                limit: None,
                max_bytes: Some(500),
            },
        );
        let seqs: Vec<i64> = w
            .events
            .iter()
            .map(|e| e["eventSeq"].as_i64().unwrap())
            .collect();
        assert_eq!(seqs, vec![1], "预算截断必须留下连续前缀，绝不能在中间缺帧");
        assert_eq!(w.total_after, 3, "total_after 保持诚实 → hasMore 仍为真");
    }

    /// The `Rounds` projection over a merged line is lossless and keeps the
    /// arrays consistent with the merged text (so the line can be re-split).
    #[test]
    fn rounds_projection_of_merged_lines_is_lossless() {
        let s = Scratch::new("coalesce-rounds");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-coalesce";
        store.append_stream_frame(id, &Frame::new("user").session(id).text("q").seq(0));
        // Two merged lines of the same owner (tool frame in between is NOT
        // here, so these merge into one on disk); then an old-style raw line.
        for (i, t) in ["a", "b", "c"].iter().enumerate() {
            store.append_stream_frame(id, &delta(t, 1 + i as i64, "thinking"));
        }
        store.append_stream_frame(id, &Frame::done(id).seq(4));
        // Append a legacy per-token line directly (what files written before
        // this change look like), same owner as the merged run.
        let legacy = Frame::new("reason")
            .session(id)
            .with_phase("thinking")
            .text("d")
            .seq(5);
        flush_delta_buffer(&store.stream_file(id));
        write_stream_line(&store.stream_file(id), &legacy.to_json());

        let w = load_replay_window_at(
            &store.stream_file(id),
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 1,
                max_bytes: None,
            },
        );
        // user, merged reason (a b c d), done, (legacy d is after done -> its own run)
        let reasons: Vec<&serde_json::Value> =
            w.events.iter().filter(|e| e["type"] == "reason").collect();
        assert_eq!(reasons.len(), 2, "{:?}", w.events);
        assert_eq!(reasons[0]["text"], "abc");
        assert_eq!(reasons[0]["seqs"], serde_json::json!([1, 2, 3]));
        assert_eq!(reasons[0]["lens"], serde_json::json!([1, 1, 1]));
        assert_eq!(reasons[1]["text"], "d");
        assert_eq!(reasons[1]["eventSeq"], 5);
    }

    /// Regression for the cache-budget miss: the probe index of a long stream
    /// must stay small enough to be cached. Measured shape — one probe per
    /// line — so this pins the per-probe footprint, not an implementation.
    #[test]
    fn probe_index_footprint_stays_small_enough_to_cache() {
        assert!(
            std::mem::size_of::<CachedProbe>() <= 64,
            "CachedProbe grew to {} bytes; a 548k-line stream's index must fit INDEX_CACHE_MAX_BYTES",
            std::mem::size_of::<CachedProbe>()
        );
        // And the owner hash must still separate every distinct bucket.
        let run = |phase: &str, agent: Option<&str>| {
            let line = serde_json::json!({
                "type": "reason", "runId": "r1", "phase": phase,
                "args": agent.map(|a| serde_json::json!({"agentName": a})).unwrap_or(serde_json::json!({})),
                "text": "x"
            })
            .to_string();
            delta_owner_of(&line, Some("r1"))
        };
        assert_ne!(run("thinking", None), run("text", None));
        assert_ne!(run("thinking", Some("a")), run("thinking", Some("b")));
        assert_ne!(run("thinking", None), run("thinking", Some("a")));
        assert_eq!(run("thinking", None), run("thinking", None));
    }

    /// Phase-split benchmark against a REAL stream file, measuring the two
    /// costs `load_replay_window_at` actually pays — pass 1 (index build) and
    /// pass 2 (window read + parse) — separately, cold and warm, plus the
    /// 8-way concurrent contention that the global cache mutex causes.
    ///
    /// Run with:
    /// ```text
    /// GWORK_BENCH_STREAM=<path>.stream.ndjson cargo test --lib --release -- --ignored bench_replay_phases --nocapture
    /// ```
    #[test]
    #[ignore]
    fn bench_replay_phases() {
        let Ok(src) = std::env::var("GWORK_BENCH_STREAM") else {
            return;
        };
        let src = PathBuf::from(src);
        if !src.exists() {
            return;
        }
        let size = std::fs::metadata(&src).unwrap().len();
        let clear = || {
            stream_index_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear()
        };

        // ── pass 1 only: cold index build ──
        // Start from a genuinely cold process: no in-memory entry AND no
        // sidecar, so this measures the full scan the first ever open pays.
        let _ = std::fs::remove_file(index_sidecar_path(&src));
        clear();
        let t = std::time::Instant::now();
        let (probes, _, _) = probe_index(&src);
        let pass1_cold = t.elapsed();
        let n = probes.len();

        // ── pass 1 after a "process restart": memory empty, sidecar present ──
        clear();
        let t = std::time::Instant::now();
        let _ = probe_index(&src);
        let pass1_restart = t.elapsed();

        // ── pass 1 warm: cached index, no scan ──
        let t = std::time::Instant::now();
        let _ = probe_index(&src);
        let pass1_warm = t.elapsed();

        // ── control: raw I/O only, no probe / parse at all ──
        // Isolates how much of the warm cost is unavoidable disk read vs. the
        // probe walk and the per-line parse on top of it.
        let t = std::time::Instant::now();
        let mut raw = 0usize;
        {
            use std::io::Read;
            let mut f = std::fs::File::open(&src).unwrap();
            let mut chunk = vec![0u8; 1 << 20];
            loop {
                match f.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => raw += n,
                }
            }
        }
        let io_only = t.elapsed();

        // ── control: window bytes actually covered by pass 2 ──
        let (probes2, _, _) = probe_index(&src);
        let window_bytes: u64 = probes2.iter().map(|p| p.len as u64).sum();

        // ── the shape the MOBILE client actually sends ──
        // `useConversations.ts` opens a session with `rounds=4&maxBytes=8MB`
        // (HISTORY_PAGE_ROUNDS / REPLAY_MAX_BYTES). The unbounded `rounds=10`
        // window above is a worst case, not what a phone pays.
        let mobile = ReplayMode::Rounds {
            before_seq: None,
            rounds: 4,
            max_bytes: Some(8 * 1024 * 1024),
        };
        clear();
        let t = std::time::Instant::now();
        let wm = load_replay_window_at(&src, mobile.clone());
        let mobile_cold = t.elapsed();
        let t = std::time::Instant::now();
        let _ = load_replay_window_at(&src, mobile.clone());
        let mobile_warm = t.elapsed();

        // ── the mobile shape after a "process restart" (sidecar only) ──
        clear();
        let t = std::time::Instant::now();
        let _ = load_replay_window_at(&src, mobile.clone());
        let mobile_restart = t.elapsed();

        // ── full window, cold / warm ──
        clear();
        let t = std::time::Instant::now();
        let w = load_replay_window_at(
            &src,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        let full_cold = t.elapsed();
        let t = std::time::Instant::now();
        let _ = load_replay_window_at(
            &src,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        let full_warm = t.elapsed();

        // ── 8-way concurrent cold: cache-mutex contention ──
        clear();
        let t = std::time::Instant::now();
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let p = src.clone();
                std::thread::spawn(move || {
                    let t = std::time::Instant::now();
                    let _ = load_replay_window_at(
                        &p,
                        ReplayMode::Rounds {
                            before_seq: None,
                            rounds: 10,
                            max_bytes: None,
                        },
                    );
                    t.elapsed()
                })
            })
            .collect();
        let per: Vec<std::time::Duration> =
            handles.into_iter().map(|h| h.join().unwrap()).collect();
        let wall = t.elapsed();
        let worst = per.iter().max().unwrap();

        eprintln!(
            "PHASES size={:.1}MB lines={} | pass1 cold={:?} restart={:?} warm={:?} | full cold={:?} warm={:?} events={} | io_only={:?} raw={}MB window={:.1}MB | 8-way wall={:?} worst={:?}",
            size as f64 / 1048576.0, n, pass1_cold, pass1_restart, pass1_warm, full_cold, full_warm, w.events.len(),
            io_only, raw / 1048576, window_bytes as f64 / 1048576.0, wall, worst
        );
        eprintln!(
            "MOBILE rounds=4 maxBytes=8MB | cold={:?} restart={:?} warm={:?} events={} truncated={} remaining={}",
            mobile_cold, mobile_restart, mobile_warm, wm.events.len(), wm.truncated, wm.remaining_rounds
        );
    }

    /// End-to-end benchmark against a REAL legacy stream file. Ignored by
    /// default (needs a path); run explicitly with:
    ///
    /// ```text
    /// GWORK_BENCH_STREAM=<path>.stream.ndjson cargo test --lib -- --ignored bench_replay_real_stream --nocapture
    /// ```
    ///
    /// It re-persists the legacy file's frames through the new writer, then
    /// checks (a) the new file's size / line count, (b) that `After` mode
    /// yields exactly the original logical frame sequence (type, seq, text)
    /// — i.e. the durable format change is lossless for every reader — and
    /// (c) cold-scan replay latency on both files.
    #[test]
    #[ignore]
    fn bench_replay_real_stream() {
        let Ok(src) = std::env::var("GWORK_BENCH_STREAM") else {
            return;
        };
        let src = PathBuf::from(src);
        if !src.exists() {
            return;
        }
        let s = Scratch::new("bench");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-bench";

        let t0 = std::time::Instant::now();
        let mut original: Vec<serde_json::Value> = Vec::new();
        let mut appended = 0usize;
        for line in BufReader::new(std::fs::File::open(&src).unwrap())
            .lines()
            .map_while(Result::ok)
        {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            let Ok(f) = serde_json::from_value::<Frame>(v.clone()) else {
                continue;
            };
            original.push(v);
            store.append_stream_frame(id, &f);
            appended += 1;
        }
        store.flush_stream_deltas(id);
        let write_elapsed = t0.elapsed();

        let src_len = std::fs::metadata(&src).unwrap().len();
        let dst = store.stream_file(id);
        let dst_len = std::fs::metadata(&dst).unwrap().len();
        let dst_lines = BufReader::new(std::fs::File::open(&dst).unwrap())
            .lines()
            .count();

        // (b) lossless for the frame-for-frame reader: everything after -1.
        stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let w = load_replay_window_at(
            &dst,
            ReplayMode::After {
                after_seq: -1,
                limit: None,
                max_bytes: None,
            },
        );
        assert_eq!(
            w.events.len(),
            original.len(),
            "logical frame count must be preserved"
        );
        for (a, b) in original.iter().zip(w.events.iter()) {
            assert_eq!(a["type"], b["type"], "type");
            assert_eq!(
                a["eventSeq"], b["eventSeq"],
                "seq at {:?}: {:?} vs {:?}",
                a["type"], a["eventSeq"], b["eventSeq"]
            );
            assert_eq!(a["text"], b["text"], "text at seq {:?}", a["eventSeq"]);
        }

        // (c) cold scan each file once.
        stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let t = std::time::Instant::now();
        let _ = load_replay_window_at(
            &src,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        let cold_old = t.elapsed();
        stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let t = std::time::Instant::now();
        let _ = load_replay_window_at(
            &dst,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        let cold_new = t.elapsed();
        let cached_bytes = stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&dst)
            .map(|e| e.probes.iter().map(cached_probe_memory).sum::<u64>())
            .unwrap_or(0);
        let t = std::time::Instant::now();
        let _ = load_replay_window_at(
            &dst,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        let warm_new = t.elapsed();

        eprintln!(
            "BENCH src={:.1}MB lines={} -> dst={:.2}MB lines={} (re-persisted in {:?})",
            src_len as f64 / 1048576.0,
            original.len(),
            dst_len as f64 / 1048576.0,
            dst_lines,
            write_elapsed
        );
        eprintln!("BENCH replay rounds=10: old cold={:?} | new cold={:?} warm={:?} | new index cached={} ({:.1}MB)", cold_old, cold_new, warm_new, cached_bytes > 0, cached_bytes as f64 / 1048576.0);
        let _ = appended;
    }

    /// The divider frame is the one metadata frame that **must** survive: it is
    /// part of the conversation's history shape, so replay has to redraw the
    /// compression boundary where it really happened. Adding it to the transient
    /// skip list would be a silent failure — the live view shows a divider that
    /// disappears after a reload.
    #[test]
    fn context_compacted_is_durable_unlike_the_progress_frames() {
        let s = Scratch::new("compacted-durable");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-compacted";

        store.append_stream_frame(id, &Frame::tps_progress(id, 500, 40, Some(860)));
        store.append_stream_frame(id, &Frame::context_compacted(id, 40, 12, 90_000, 30_000));
        store.append_stream_frame(id, &Frame::reason_start(id, 0));

        let types = persisted_types(&store, id);
        assert_eq!(
            types,
            vec!["context_compacted".to_string()],
            "only the divider is durable here: {:?}",
            types
        );

        // Its `args` must round-trip too: the frontend degrades to a bare label
        // without them, so a lossy write would silently drop "40 → 12".
        let path = store.stream_file(id);
        let line = std::fs::read_to_string(&path)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .to_string();
        let v: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["args"]["beforeMessages"], 40);
        assert_eq!(v["args"]["afterMessages"], 12);
        assert_eq!(v["args"]["beforeTokens"], 90_000);
        assert_eq!(v["args"]["afterTokens"], 30_000);
    }

    // ─── stream seq watermark (kernel-restart resume) ─────────────────────
    //
    // The frontend rebuilds its dedupe cursor from this file and the live gate
    // drops every frame at or below that cursor, so the kernel's own counter
    // must never fall behind what is already persisted.

    /// The watermark is the highest persisted `eventSeq`, not the line count
    /// and not the last line's seq: unsequenced frames, corrupt tails and
    /// out-of-order appends must not lower it.
    #[test]
    fn max_stream_seq_is_the_highest_persisted_event_seq() {
        let s = Scratch::new("max-seq");
        let store = SessionStore::with_base(s.0.clone());
        assert_eq!(store.max_stream_seq("work-seq"), -1, "absent file");
        let dir = s.0.join("work-seq");
        std::fs::create_dir_all(&dir).unwrap();
        let lines = [
            serde_json::json!({"type":"text","text":"a","eventSeq":7}).to_string(),
            "not json at all".to_string(),
            serde_json::json!({"type":"text","text":"b","eventSeq":42}).to_string(),
            serde_json::json!({"type":"text","text":"c"}).to_string(),
            serde_json::json!({"type":"text","text":"d","eventSeq":19}).to_string(),
        ];
        std::fs::write(dir.join("work-seq.stream.ndjson"), lines.join("\n") + "\n").unwrap();
        assert_eq!(store.max_stream_seq("work-seq"), 42);
    }

    /// An empty stream file (session created, nothing streamed yet) must read
    /// as -1 so the seeded counter starts at exactly zero — the
    /// fresh-conversation behaviour must not move.
    #[test]
    fn max_stream_seq_of_an_empty_stream_is_minus_one() {
        let s = Scratch::new("max-seq-empty");
        let store = SessionStore::with_base(s.0.clone());
        let dir = s.0.join("work-empty");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("work-empty.stream.ndjson"), "").unwrap();
        assert_eq!(store.max_stream_seq("work-empty"), -1);
    }

    /// The issued mark records what was *handed out*, which runs ahead of the
    /// persisted watermark because transient and slash frames never reach the
    /// stream file.
    #[test]
    fn issued_seq_round_trips_and_absent_reads_minus_one() {
        let s = Scratch::new("issued-seq");
        let store = SessionStore::with_base(s.0.clone());
        assert_eq!(store.read_issued_seq("work-iss"), -1, "never recorded");
        store.write_issued_seq("work-iss", 57);
        assert_eq!(store.read_issued_seq("work-iss"), 57);
    }

    /// Monotonic by construction: a stale flush must never lower the resume
    /// seed, or the next run would replay seqs the frontend already consumed.
    #[test]
    fn issued_seq_never_regresses_on_a_stale_flush() {
        let s = Scratch::new("issued-seq-mono");
        let store = SessionStore::with_base(s.0.clone());
        store.write_issued_seq("work-issm", 90);
        store.write_issued_seq("work-issm", 12);
        assert_eq!(store.read_issued_seq("work-issm"), 90);
    }

    /// A corrupt file degrades to the persisted-watermark fallback (-1), never
    /// to a high value that would punch a visible hole in the next run.
    #[test]
    fn issued_seq_of_a_corrupt_file_reads_minus_one() {
        let s = Scratch::new("issued-seq-corrupt");
        let store = SessionStore::with_base(s.0.clone());
        let dir = s.0.join("work-issc");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("work-issc.issued-seq"), "not a number\n").unwrap();
        assert_eq!(store.read_issued_seq("work-issc"), -1);
    }

    // ─── /clear ────────────────────────────────────────────────────────────
    //
    // Destructive and irreversible: it deletes the user's conversation history.
    // Covered end-to-end as well, but the store-level contract belongs here so a
    // regression is caught without standing up a kernel.

    fn stored(_id: &str, n: usize) -> Vec<StoredMessage> {
        (0..n)
            .map(|i| StoredMessage {
                role: if i % 2 == 0 {
                    "USER".into()
                } else {
                    "ASSISTANT".into()
                },
                content: format!("m{}", i),
                text: None,
                blocks: None,
                created_at: 1_700_000_000_000 + i as i64,
                metadata: None,
            })
            .collect()
    }

    #[test]
    fn clear_messages_empties_the_history_and_reports_the_count() {
        let s = Scratch::new("clear");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-clear";
        for m in stored(id, 4) {
            store.append_message(id, &m).unwrap();
        }
        assert_eq!(store.load_messages(id).len(), 4, "fixture must be seeded");

        assert_eq!(
            store.clear_messages(id),
            4,
            "must report how many were dropped"
        );
        assert!(
            store.load_messages(id).is_empty(),
            "history must actually be gone"
        );
    }

    #[test]
    fn clear_messages_leaves_no_stray_blank_line() {
        // Written as an empty file, not as `lines.join("\n") + "\n"` over an empty
        // vec — that path would leave a lone newline every reader has to tolerate,
        // and a subsequent append would start on line 2.
        let s = Scratch::new("clear-blank");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-clear-blank";
        for m in stored(id, 2) {
            store.append_message(id, &m).unwrap();
        }
        store.clear_messages(id);

        let path = store.messages_file(id);
        let raw = std::fs::read_to_string(&path).unwrap();
        assert_eq!(raw, "", "file must be truly empty, got {:?}", raw);

        // And a later append must produce exactly one line, not a leading blank.
        store.append_message(id, &stored(id, 1)[0]).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert_eq!(raw.lines().count(), 1, "got {:?}", raw);
        assert_eq!(store.load_messages(id).len(), 1);
    }

    #[test]
    fn clear_messages_on_an_empty_session_is_a_noop() {
        // Must not create the file as a side effect: a session that never existed
        // should still not exist afterwards, or `/clear` on a fresh session would
        // materialise an empty one in the sidebar.
        let s = Scratch::new("clear-empty");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-never-used";

        assert_eq!(store.clear_messages(id), 0);
        assert!(
            !store.messages_file(id).exists(),
            "must not create the file"
        );
    }

    #[test]
    fn clear_messages_does_not_touch_other_sessions() {
        // The id is interpolated into both the directory and the file name, so a
        // sanitisation slip here would clear the wrong conversation.
        let s = Scratch::new("clear-scope");
        let store = SessionStore::with_base(s.0.clone());
        for m in stored("work-a", 3) {
            store.append_message("work-a", &m).unwrap();
        }
        for m in stored("work-b", 2) {
            store.append_message("work-b", &m).unwrap();
        }

        assert_eq!(store.clear_messages("work-a"), 3);
        assert!(store.load_messages("work-a").is_empty());
        assert_eq!(
            store.load_messages("work-b").len(),
            2,
            "other session must survive"
        );
    }

    #[test]
    fn clear_messages_cannot_escape_the_sessions_root() {
        // Same traversal guard the rest of the store relies on: a hostile id must
        // not reach outside the root and delete something else.
        let s = Scratch::new("clear-traversal");
        let store = SessionStore::with_base(s.0.clone());
        let outside = s.0.parent().unwrap().join("clear-escape-victim.ndjson");
        std::fs::write(&outside, "precious").unwrap();

        let _ = store.clear_messages("../../clear-escape-victim");
        assert!(
            outside.exists(),
            "a traversal id must not delete files outside the root"
        );
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "precious");
        let _ = std::fs::remove_file(&outside);
    }

    #[test]
    fn a_failed_clear_reports_zero_rather_than_claiming_success() {
        // The failure branch is the reason `clear_messages` returns a count at
        // all: if the truncate fails the history is still there, and reporting
        // "cleared N" would desync the UI (which removes its rows on the frame)
        // from the store (which kept them). A reload would then show messages the
        // user was told were gone.
        //
        // Forced by making the file read-only: the read still succeeds, so the
        // early `is_empty` return is not taken, and only the write fails.
        let s = Scratch::new("clear-readonly");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-clear-ro";
        for m in stored(id, 3) {
            store.append_message(id, &m).unwrap();
        }
        let path = store.messages_file(id);

        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&path, perms).unwrap();

        let reported = store.clear_messages(id);

        // Restore write permission before asserting, so the Scratch cleanup can
        // delete the file on every platform.
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_readonly(false);
        std::fs::set_permissions(&path, perms).unwrap();

        let survived = store.load_messages(id).len();
        if survived == 3 {
            // The write genuinely failed: the count must not claim success.
            assert_eq!(
                reported, 0,
                "a failed clear must report 0, not {}",
                survived
            );
        } else {
            // Some filesystems ignore the read-only bit (or the test runs as a
            // user who can override it). Then the clear legitimately succeeded
            // and must report the real count — assert that instead of passing
            // vacuously.
            assert_eq!(survived, 0, "partial clear is not acceptable");
            assert_eq!(reported, 3, "a successful clear must report the count");
        }
    }

    /// Backward compatibility for the `interrupted` flag.
    ///
    /// Every `context.json` written before this field existed lacks the key. The
    /// struct derives `Deserialize` with `#[serde(default)]` at the container
    /// level, so a missing key is tolerated — but `read_context` swallows a
    /// deserialisation failure into `SessionContext::default()`, so a mistake in
    /// the attribute (a missing `default`, a renamed key) would not fail loudly:
    /// it would silently discard the user's selected model, thinking depth and
    /// access mode, and the resume calibration would never fire because the flag
    /// read back as `None`. Assert the two directions explicitly.
    #[test]
    fn context_without_the_interrupted_key_still_loads() {
        let s = Scratch::new("context-legacy-interrupted");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-legacy-ctx";

        // Exactly what the previous kernel version writes.
        // snake_case keys, exactly as SessionContext serialises them (no
        // container-level rename): this is the byte-for-byte shape the previous
        // kernel version leaves on disk.
        let legacy = r#"{"model":"GourdWork-test","thinking":"high","access_mode":"full"}"#;
        std::fs::create_dir_all(store.session_dir_pub(id)).unwrap();
        std::fs::write(store.session_dir_pub(id).join("context.json"), legacy).unwrap();

        let ctx = store.read_context(id);
        assert_eq!(
            ctx.model.as_deref(),
            Some("GourdWork-test"),
            "legacy fields lost"
        );
        assert_eq!(ctx.thinking.as_deref(), Some("high"));
        assert_eq!(ctx.access_mode.as_deref(), Some("full"));
        assert_eq!(ctx.interrupted, None, "absent key must read as None");
    }

    /// The flag must survive a write/read round-trip, or an abnormal exit that
    /// crosses a kernel restart never produces a calibration.
    #[test]
    fn interrupted_flag_round_trips_and_is_omitted_when_unset() {
        let s = Scratch::new("context-interrupted-roundtrip");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-interrupted-ctx";

        // Unset writes nothing: no key may leak into the stored file for sessions
        // that never aborted (the same skip_serializing_if discipline the other
        // optional fields use).
        store.write_context(id, &SessionContext::default());
        let raw = std::fs::read_to_string(store.session_dir_pub(id).join("context.json")).unwrap();
        assert!(!raw.contains("interrupted"), "unset flag serialised: {raw}");

        let ctx = SessionContext {
            interrupted: Some(true),
            ..Default::default()
        };
        store.write_context(id, &ctx);
        let back = store.read_context(id);
        assert_eq!(back.interrupted, Some(true), "flag lost in round-trip");
    }

    // ── load_replay_window (chat_replay fast path) ──────────────────────────

    fn frame(t: &str, text: &str, seq: i64) -> String {
        serde_json::json!({
            "type": t, "sessionId": "work-rp", "runId": "run-1",
            "eventSeq": seq, "phase": "text", "text": text,
            "createdAt": 1_700_000_000_000_i64 + seq
        })
        .to_string()
    }

    struct StreamScratch(PathBuf);
    impl StreamScratch {
        fn new(tag: &str, lines: &[String]) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "gwork-replay-test-{}-{}",
                tag,
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join("work-rp.stream.ndjson");
            std::fs::write(&file, lines.join("\n") + "\n").unwrap();
            Self(file)
        }
    }
    impl Drop for StreamScratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
        }
    }

    #[test]
    fn replay_window_coalesces_delta_runs_losslessly() {
        let lines = vec![
            frame("user", "第一问", 1),
            frame("reason", "只", 2),
            frame("reason", "是", 3),
            frame("reason", "测试", 4),
            frame("action_start", "read", 5),
            frame("text", "答", 6),
            frame("text", "案", 7),
            frame("done", "", 8),
        ];
        let f = StreamScratch::new("coalesce", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(w.total_rounds, 1);
        assert_eq!(w.latest_seq, 8);
        assert_eq!(
            w.events.len(),
            5,
            "delta runs must collapse: {:?}",
            w.events
        );
        assert_eq!(w.events[0]["type"], "user");
        assert_eq!(w.events[1]["type"], "reason");
        assert_eq!(w.events[1]["text"], "只是测试");
        assert_eq!(w.events[1]["eventSeq"], 4, "group max seq must survive");
        assert_eq!(w.events[1]["createdAt"], 1_700_000_000_002_i64);
        assert_eq!(w.events[1]["coalesced"], 3);
        assert_eq!(w.events[2]["type"], "action_start");
        assert_eq!(w.events[3]["text"], "答案");
        assert_eq!(w.events[3]["eventSeq"], 7);
        assert_eq!(w.events[4]["type"], "done");
    }

    #[test]
    fn replay_window_before_seq_pages_by_round() {
        let lines = vec![
            frame("user", "问1", 1),
            frame("text", "答1", 2),
            frame("done", "", 3),
            frame("user", "问2", 4),
            frame("text", "答2", 5),
            frame("done", "", 6),
            frame("user", "问3", 7),
            frame("text", "答3", 8),
            frame("done", "", 9),
        ];
        let f = StreamScratch::new("pages", &lines);
        let first = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 2,
                max_bytes: None,
            },
        );
        assert_eq!(first.total_rounds, 3);
        assert_eq!(first.remaining_rounds, 1);
        assert_eq!(
            first.events[0]["eventSeq"], 4,
            "page starts at round 2's user frame"
        );
        let older = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: Some(4),
                rounds: 2,
                max_bytes: None,
            },
        );
        assert_eq!(older.total_rounds, 1);
        assert_eq!(older.remaining_rounds, 0);
        assert_eq!(older.events[0]["eventSeq"], 1);
        assert_eq!(older.latest_seq, 9, "latestSeq spans the whole file");
    }

    /// 【无 user 帧 ≠ 无历史】续跑段/截断流：Rounds 必须回落全窗投影而不是
    /// 空信封——移动端把空信封当「加载失败」降级纯文本快照，过程轨迹全丢
    /// （用户三轮报障「历史只剩最终正文」的内核侧根因）。
    #[test]
    fn replay_window_rounds_without_user_frames_falls_back_to_full_window() {
        let lines = vec![
            frame("reason", "思", 2),
            frame("reason", "考", 3),
            frame("action_start", "read", 4),
            frame("text", "答", 5),
            frame("text", "案", 6),
            frame("done", "", 7),
        ];
        let f = StreamScratch::new("no-user", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(w.total_rounds, 1, "headless stream counts as one round");
        assert_eq!(w.remaining_rounds, 0);
        assert_eq!(w.latest_seq, 7);
        assert_eq!(w.events.len(), 4, "coalesced full window: {:?}", w.events);
        assert_eq!(w.events[0]["type"], "reason");
        assert_eq!(w.events[0]["text"], "思考");
        assert_eq!(w.events[1]["type"], "action_start");
        assert_eq!(w.events[2]["text"], "答案");
        assert_eq!(w.events[3]["type"], "done");
        // before_seq 过滤语义保持一致：只取 < before 的帧，仍是一个无头轮
        let older = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: Some(5),
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(older.total_rounds, 1);
        assert_eq!(
            older.events.len(),
            2,
            "reason run + action_start: {:?}",
            older.events
        );
        assert_eq!(older.latest_seq, 7, "latestSeq still spans the whole file");
        // before_seq 早于全部帧：真正无可展示内容，保持空窗
        let none = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: Some(1),
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(none.total_rounds, 0);
        assert!(none.events.is_empty());
    }

    /// The persisted index must give a **byte-identical** window to a real
    /// scan, and must be rejected outright when it is corrupt. This is the
    /// safety net for the sidecar: a wrong index would silently mis-page
    /// history, so anything doubtful has to fall back to scanning.
    #[test]
    fn index_sidecar_round_trips_and_corruption_is_rejected() {
        let lines = vec![
            frame("user", "问1", 1),
            frame("reason", "思", 2),
            frame("reason", "考", 3),
            frame("action_start", "read", 4),
            frame("text", "答", 5),
            frame("done", "", 6),
        ];
        let f = StreamScratch::new("sidecar", &lines);
        let mode = ReplayMode::Rounds {
            before_seq: None,
            rounds: 10,
            max_bytes: None,
        };

        // Reference: a real scan, with the sidecar removed first.
        let _ = std::fs::remove_file(index_sidecar_path(&f.0));
        stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let scanned = load_replay_window_at(&f.0, mode.clone());
        assert!(
            index_sidecar_path(&f.0).exists(),
            "a scan must persist the index"
        );

        // Drop every in-process cache: the next read must come from the sidecar.
        stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let persisted = load_replay_window_at(&f.0, mode.clone());
        assert_eq!(
            persisted.events, scanned.events,
            "sidecar window must match the scan exactly"
        );
        assert_eq!(persisted.latest_seq, scanned.latest_seq);
        assert_eq!(persisted.total_rounds, scanned.total_rounds);

        // Corruption: flip one payload byte → checksum mismatch → full rescan,
        // and the answer must still be right.
        let side = index_sidecar_path(&f.0);
        let mut raw = std::fs::read(&side).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0xFF;
        std::fs::write(&side, &raw).unwrap();
        stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let after_corruption = load_replay_window_at(&f.0, mode.clone());
        assert_eq!(
            after_corruption.events, scanned.events,
            "a corrupt sidecar must never be trusted"
        );

        // Truncation must be rejected too.
        std::fs::write(&side, &raw[..raw.len() / 2]).unwrap();
        stream_index_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        assert_eq!(load_replay_window_at(&f.0, mode).events, scanned.events);
    }

    /// 【code review】An **empty line** inside the stream must not desync pass 2
    /// from the index. Pass 1 drops an empty line WITHOUT pushing a probe, while
    /// pass 2 walks `[begin, end)` by reading every physical line and pairing it
    /// with `probes[idx]`. If pass 2 also skipped the empty line without
    /// advancing `idx`, every later line would be paired with the WRONG probe
    /// (its neighbour's `kind`/`owner`/`seq`), silently mis-projecting history.
    #[test]
    fn blank_line_does_not_desync_probe_walk() {
        let lines = vec![
            frame("user", "问", 1),
            frame("reason", "思", 2),
            String::new(), // an empty physical line — no probe in pass 1
            frame("reason", "考", 3),
            frame("text", "答", 4),
            frame("done", "", 5),
        ];
        // `StreamScratch` joins with "\n" + a trailing "\n", so the blank entry
        // really is an empty line on disk.
        assert!(lines[2].is_empty());
        let f = StreamScratch::new("blank-desync", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );

        let texts: Vec<String> = w
            .events
            .iter()
            .filter_map(|e| {
                e.get("text")
                    .and_then(|t| t.as_str())
                    .map(|s| s.to_string())
            })
            .collect();
        // `思考` is the proof the pairing is right: the two `reason` deltas sit
        // on either side of the blank line, so they only merge if each was
        // paired with its OWN probe. Under the old count-based walk the second
        // one inherited the `text` probe's kind/owner and landed in the wrong
        // bucket. The trailing `""` is the `done` frame.
        assert_eq!(
            texts,
            vec!["问", "思考", "答", ""],
            "blank line must not shift the probe pairing"
        );
        assert_eq!(w.latest_seq, 5);
    }

    #[test]
    fn replay_window_after_seq_keeps_every_frame() {
        let lines = vec![
            frame("user", "问", 1),
            frame("text", "A", 2),
            frame("text", "B", 3),
            frame("text", "C", 4),
            frame("done", "", 5),
        ];
        let f = StreamScratch::new("after", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::After {
                after_seq: 1,
                limit: Some(2),
                max_bytes: None,
            },
        );
        assert_eq!(w.total_after, 4);
        assert_eq!(w.events.len(), 2);
        assert_eq!(w.events[0]["text"], "A", "no coalescing in recovery path");
        assert_eq!(w.events[1]["text"], "B");
        assert!(w.events.iter().all(|e| e.get("coalesced").is_none()));
    }

    #[test]
    fn replay_window_does_not_misread_nested_type_field() {
        let tool = serde_json::json!({
            "type": "action_start", "eventSeq": 3, "runId": "run-1",
            "createdAt": 1_700_000_000_003_i64,
            "args": { "type": "text", "note": "nested discriminator" }
        })
        .to_string();
        let lines = vec![
            frame("user", "问", 1),
            frame("text", "正文", 2),
            tool,
            frame("text", "续", 4),
        ];
        let f = StreamScratch::new("nested-type", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 5,
                max_bytes: None,
            },
        );
        assert_eq!(w.events.len(), 4, "tool frame must survive: {:?}", w.events);
        assert_eq!(w.events[2]["type"], "action_start");
        assert_eq!(w.events[2]["args"]["type"], "text");
    }

    /// Helper: a delta owned by a sub-agent, mirroring the real wire shape
    /// (`args.agentName` / `args.invocationId` + top-level runId / phase).
    fn agent_delta(text: &str, seq: i64, run: &str, agent: &str, inv: &str, phase: &str) -> String {
        serde_json::json!({
            "type": "reason", "eventSeq": seq, "runId": run, "phase": phase,
            "createdAt": 1_700_000_000_000_i64 + seq,
            "text": text,
            "args": { "agentName": agent, "invocationId": inv }
        })
        .to_string()
    }

    #[test]
    fn replay_window_coalesces_agent_deltas_per_owner() {
        // Regression for the "some tasks load forever / white screen" report:
        // 77k+ sub-agent deltas in a 158k-line session were returned one-by-one
        // because the old probe excluded every frame carrying "agentName".
        let lines = vec![
            frame("user", "问", 1),
            agent_delta("子", 2, "sub-a", "explore", "inv-1", "thinking"),
            agent_delta("代理", 3, "sub-a", "explore", "inv-1", "thinking"),
            agent_delta("输出", 4, "sub-a", "explore", "inv-1", "thinking"),
            frame("done", "", 5),
        ];
        let f = StreamScratch::new("agent-coalesce", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 5,
                max_bytes: None,
            },
        );
        assert_eq!(
            w.events.len(),
            3,
            "agent run must collapse into one frame: {:?}",
            w.events
        );
        assert_eq!(w.events[1]["text"], "子代理输出");
        assert_eq!(w.events[1]["eventSeq"], 4, "group max seq must survive");
        assert_eq!(w.events[1]["coalesced"], 3);
        assert_eq!(w.events[1]["runId"], "sub-a", "owner fields must survive");
        assert_eq!(w.events[1]["args"]["agentName"], "explore");
        assert_eq!(w.events[1]["args"]["invocationId"], "inv-1");
        assert_eq!(w.events[1]["phase"], "thinking");
        assert_eq!(w.events[2]["type"], "done");
    }

    #[test]
    fn replay_window_never_merges_different_agent_owners() {
        let lines = vec![
            frame("user", "问", 1),
            agent_delta("A1", 2, "sub-a", "explore", "inv-1", "thinking"),
            agent_delta("A2", 3, "sub-a", "explore", "inv-1", "thinking"),
            // different agent
            agent_delta("B1", 4, "sub-b", "general", "inv-2", "thinking"),
            // same agent, different invocation
            agent_delta("C1", 5, "sub-a", "explore", "inv-3", "thinking"),
            // same agent/invocation but different phase
            agent_delta("D1", 6, "sub-a", "explore", "inv-3", "text"),
            frame("done", "", 7),
        ];
        let f = StreamScratch::new("agent-owner-buckets", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 5,
                max_bytes: None,
            },
        );
        assert_eq!(
            w.events.len(),
            6,
            "user + 4 owner buckets + done: {:?}",
            w.events
        );
        assert_eq!(w.events[1]["text"], "A1A2");
        assert_eq!(w.events[1]["coalesced"], 2);
        assert_eq!(w.events[2]["text"], "B1");
        assert_eq!(w.events[2]["args"]["agentName"], "general");
        assert_eq!(w.events[3]["text"], "C1");
        assert_eq!(w.events[3]["args"]["invocationId"], "inv-3");
        assert_eq!(w.events[4]["text"], "D1");
        assert_eq!(w.events[4]["phase"], "text");
        for e in &w.events[2..5] {
            assert!(
                e.get("coalesced").is_none(),
                "single-frame buckets stay unmarked"
            );
        }
    }

    #[test]
    fn replay_window_keeps_mainline_and_agent_deltas_separate() {
        let lines = vec![
            frame("user", "问", 1),
            frame("text", "主", 2),
            frame("text", "线", 3),
            agent_delta("子1", 4, "sub-a", "explore", "inv-1", "thinking"),
            agent_delta("子2", 5, "sub-a", "explore", "inv-1", "thinking"),
            frame("text", "续", 6),
            frame("done", "", 7),
        ];
        let f = StreamScratch::new("agent-mixed", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 5,
                max_bytes: None,
            },
        );
        assert_eq!(
            w.events.len(),
            5,
            "user + main + agent + main + done: {:?}",
            w.events
        );
        assert_eq!(w.events[1]["text"], "主线");
        assert!(
            w.events[1].get("args").is_none(),
            "main-line frame unchanged"
        );
        assert_eq!(w.events[2]["text"], "子1子2");
        assert_eq!(w.events[2]["args"]["agentName"], "explore");
        assert_eq!(w.events[3]["text"], "续");
        assert!(w.events[3].get("coalesced").is_none());
        assert_eq!(w.events[4]["type"], "done");
    }

    #[test]
    fn replay_window_ignores_fake_agent_keys_in_delta_text() {
        // `text` is serialized before the flattened `extra`/`args` map. A
        // full-line probe would read this quoted content as attribution and
        // could let two different agents share one bucket.
        let spoof = |seq: i64| {
            serde_json::json!({
                "type": "text", "eventSeq": seq, "runId": "run-main",
                "phase": "text", "createdAt": 1_700_000_000_000_i64 + seq,
                "text": "literal \"agentName\":\"spoof\" and \"invocationId\":\"inv-x\"",
            })
            .to_string()
        };
        let lines = vec![frame("user", "问", 1), spoof(2), spoof(3)];
        let f = StreamScratch::new("fake-agent-keys", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 5,
                max_bytes: None,
            },
        );
        assert_eq!(
            w.events.len(),
            2,
            "main-line deltas still coalesce: {:?}",
            w.events
        );
        assert!(w.events[1].get("args").is_none());
        assert_eq!(w.events[1]["coalesced"], 2);
        assert_eq!(w.events[1]["runId"], "run-main");
    }

    #[test]
    fn replay_window_agent_deltas_still_frame_by_frame_in_after_mode() {
        // `After` is the live recovery cursor: it must stay un-coalesced.
        let lines = vec![
            frame("user", "问", 1),
            agent_delta("A", 2, "sub-a", "explore", "inv-1", "thinking"),
            agent_delta("B", 3, "sub-a", "explore", "inv-1", "thinking"),
        ];
        let f = StreamScratch::new("agent-after", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::After {
                after_seq: 1,
                limit: None,
                max_bytes: None,
            },
        );
        assert_eq!(w.total_after, 2);
        assert_eq!(w.events.len(), 2);
        assert_eq!(w.events[0]["text"], "A");
        assert_eq!(w.events[1]["text"], "B");
        assert!(w.events.iter().all(|e| e.get("coalesced").is_none()));
    }

    #[test]
    fn replay_window_tail_caps_frames() {
        let lines: Vec<String> = (1..=10).map(|i| frame("text", "x", i)).collect();
        let f = StreamScratch::new("tail", &lines);
        let w = load_replay_window_at(&f.0, ReplayMode::Tail { cap: 3 });
        assert_eq!(w.events.len(), 1, "last 3 deltas coalesce into one frame");
        assert_eq!(w.events[0]["text"], "xxx");
        assert_eq!(w.events[0]["eventSeq"], 10);
    }

    /// Both kernels write the same stream directory: Rust uses compact JSON,
    /// the Java writer can emit spaces around the colon. The raw-text probes
    /// must handle both, or `eventSeq` becomes 0 and `type` becomes None —
    /// which would silently disable paging and coalescing for Java sessions.
    #[test]
    fn replay_window_handles_java_spaced_json() {
        let lines = vec![
            r#"{"type" : "user", "eventSeq" : 1, "runId" : "run-j", "createdAt" : 1700000000001, "text" : "问"}"#.to_string(),
            r#"{"type" : "text", "eventSeq" : 2, "runId" : "run-j", "createdAt" : 1700000000002, "text" : "A"}"#.to_string(),
            r#"{"type" : "text", "eventSeq" : 3, "runId" : "run-j", "createdAt" : 1700000000003, "text" : "B"}"#.to_string(),
            r#"{"type" : "done", "eventSeq" : 4, "runId" : "run-j"}"#.to_string(),
        ];
        let f = StreamScratch::new("java-spaced", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: Some(4),
                rounds: 3,
                max_bytes: None,
            },
        );
        assert_eq!(w.latest_seq, 4, "spaced eventSeq must be probed");
        assert_eq!(w.total_rounds, 1, "spaced type=user must be probed");
        assert_eq!(
            w.events.len(),
            2,
            "user + coalesced text (done@4 is excluded by beforeSeq)"
        );
        assert_eq!(w.events[1]["text"], "AB");
        assert_eq!(w.events[1]["eventSeq"], 3);
        assert_eq!(w.last_run_id.as_deref(), Some("run-j"));
    }

    // ─── Byte-budget paging & incremental probe index (2026-11-25) ────────
    //
    // Two contracts the mobile "every task opens degraded + slow" fix rests on:
    // (1) an over-budget Rounds page keeps the window TAIL and reports the
    // dropped head as pageable rounds (hasMore/remainingRounds), so a single
    // relay frame can never exceed the device-side 16 MB read limit;
    // (2) the probe index is reused across calls on an append-only file and
    // invalidated on any non-growth length change.

    #[test]
    fn rounds_byte_budget_keeps_tail_and_pages_head() {
        // Three rounds; round 1 carries a fat text line so the budget can
        // only fit rounds 2+3.
        let fat = "X".repeat(400);
        let lines = vec![
            frame("user", "问1", 1),
            frame("text", &fat, 2),
            frame("done", "", 3),
            frame("user", "问2", 4),
            frame("text", "答2", 5),
            frame("done", "", 6),
            frame("user", "问3", 7),
            frame("text", "答3", 8),
            frame("done", "", 9),
        ];
        let f = StreamScratch::new("budget", &lines);
        let budget: u64 = lines[3..].iter().map(|l| l.len() as u64 + 1).sum();
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: Some(budget),
            },
        );
        assert!(w.truncated, "the fat head must be dropped by the budget");
        assert_eq!(w.total_rounds, 3);
        assert_eq!(w.remaining_rounds, 1, "dropped round 1 must stay pageable");
        let first_seq = w.events[0]["eventSeq"].as_i64().unwrap();
        assert_eq!(first_seq, 4, "tail starts at round 2's user frame");
        assert_eq!(w.events.last().unwrap()["type"], "done");
        assert_eq!(w.events.last().unwrap()["eventSeq"], 9);

        // Paging the head back with beforeSeq=firstSeq returns exactly round 1.
        let head = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: Some(first_seq),
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(head.total_rounds, 1);
        assert_eq!(head.remaining_rounds, 0);
        assert_eq!(head.events[0]["eventSeq"], 1);
        assert_eq!(head.events[1]["text"], fat, "fat line must survive intact");

        // A generous budget truncates nothing.
        let full = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: Some(1 << 20),
            },
        );
        assert!(!full.truncated);
        assert_eq!(full.events.len(), 9);
    }

    #[test]
    fn stream_index_cache_enforces_global_byte_lru_not_only_entry_count() {
        let mut cache = std::collections::HashMap::new();
        let probe = CachedProbe {
            seq: Some(1),
            off: 0,
            len: 1,
            kind: Some("text"),
            owner: 0,
            is_user: false,
            subs: None,
        };
        // Match the compact production representation; 40k probes is not 64MiB.
        let probes_per_entry =
            (INDEX_CACHE_MAX_BYTES / cached_probe_memory(&probe)).max(1) as usize + 1;
        let mk = |seq| {
            new_stream_index(
                1,
                None,
                std::sync::Arc::new(
                    (0..probes_per_entry)
                        .map(|off| CachedProbe {
                            seq: Some(seq),
                            off: off as u64,
                            subs: probe.subs.clone(),
                            ..probe
                        })
                        .collect(),
                ),
                seq,
                None,
            )
        };
        for i in 0..5 {
            cache_stream_index(
                &mut cache,
                PathBuf::from(format!("stream-{i}.ndjson")),
                mk(i),
            );
            std::thread::sleep(std::time::Duration::from_millis(2));
            assert!(stream_index_cache_bytes(&cache) <= INDEX_CACHE_TOTAL_MAX_BYTES);
        }
        assert!(
            cache.len() < 5,
            "large entries must not accumulate to 5 x ~64MiB: {}",
            cache.len()
        );
        assert!(
            cache.contains_key(Path::new("stream-4.ndjson")),
            "newest entry stays hot"
        );
        assert!(
            !cache.contains_key(Path::new("stream-0.ndjson")),
            "oldest entry is evicted first"
        );
        cache.clear();
        cache_stream_index(&mut cache, PathBuf::from("only.ndjson"), mk(9));
        assert!(
            !cache.is_empty() && stream_index_cache_bytes(&cache) <= INDEX_CACHE_TOTAL_MAX_BYTES,
            "an ordinary hot entry stays cached when it fits"
        );

        let reserved = Vec::<CachedProbe>::with_capacity(
            (INDEX_CACHE_TOTAL_MAX_BYTES / std::mem::size_of::<CachedProbe>() as u64) as usize + 1,
        );
        let oversized = new_stream_index(1, None, std::sync::Arc::new(reserved), 1, None);
        assert!(cached_index_bytes(&oversized) > INDEX_CACHE_TOTAL_MAX_BYTES);
        cache_stream_index(&mut cache, PathBuf::from("oversized.ndjson"), oversized);
        assert!(
            cache.is_empty(),
            "even the newest oversized entry is evicted"
        );
        assert!(stream_index_cache_bytes(&cache) < INDEX_CACHE_TOTAL_MAX_BYTES);

        let mut reserved = Vec::new();
        reserved.reserve(4096);
        reserved.push(probe);
        let index = new_stream_index(1, None, std::sync::Arc::new(reserved), 1, None);
        assert!(
            cached_index_bytes(&index) > (4096 * std::mem::size_of::<CachedProbe>()) as u64,
            "resident accounting includes spare Vec capacity, not only probe.len()"
        );
    }

    #[test]
    fn run_replay_filters_before_building_the_response_and_honours_its_budget() {
        let mut lines = Vec::new();
        for (run, seq, text) in [
            ("r1", 1, "old"),
            ("r1", 2, " answer"),
            ("r2", 4, "new"),
            ("r2", 5, " answer"),
        ] {
            lines.push(
                serde_json::json!({
                    "type": "text", "runId": run, "eventSeq": seq, "text": text,
                    "createdAt": seq as u64,
                })
                .to_string(),
            );
            if seq == 2 || seq == 5 {
                lines.push(
                    serde_json::json!({
                        "type": "done", "runId": run, "eventSeq": seq + 1,
                    })
                    .to_string(),
                );
            }
        }
        let f = StreamScratch::new("lazy-run", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Run {
                run_id: "r2".to_string(),
                max_bytes: Some(8 << 20),
            },
        );
        assert!(w.run_id_matched);
        assert_eq!(w.events.len(), 2, "coalesced text + done");
        assert_eq!(w.events[0]["text"], "new answer");
        assert!(w.events.iter().all(|e| e["runId"] == "r2"));
        assert!(!w.truncated);
        assert_eq!(w.latest_seq, 6, "metadata still covers the whole stream");

        let missing = load_replay_window_at(
            &f.0,
            ReplayMode::Run {
                run_id: "does-not-exist".to_string(),
                max_bytes: Some(8 << 20),
            },
        );
        assert!(!missing.run_id_matched);
        assert!(missing.events.is_empty());

        let tail = load_replay_window_at(
            &f.0,
            ReplayMode::Run {
                run_id: "r2".to_string(),
                max_bytes: Some(1),
            },
        );
        assert!(tail.truncated);
        assert_eq!(tail.events.len(), 1);
        assert_eq!(tail.events[0]["type"], "done");
    }

    #[test]
    fn run_replay_includes_explicit_subagents_without_guessing_legacy_ownership() {
        let lines = vec![
            serde_json::json!({"type":"text", "sessionId":"work-a", "runId":"r1", "eventSeq":1, "text":"before"}).to_string(),
            serde_json::json!({"type":"agent_start", "sessionId":"work-a", "eventSeq":2,
                "parentRunId":"r1", "args":{"invocationId":"task-1", "agentName":"explore"}}).to_string(),
            serde_json::json!({"type":"reason", "sessionId":"work-a", "runId":"sub-task-1", "eventSeq":3,
                "parentRunId":"r1", "text":"child thought", "args":{"invocationId":"task-1", "agentName":"explore"}}).to_string(),
            serde_json::json!({"type":"text", "sessionId":"work-a", "runId":"r2", "eventSeq":4, "text":"other"}).to_string(),
            serde_json::json!({"type":"text", "sessionId":"work-a", "runId":"r1", "eventSeq":5, "text":"after"}).to_string(),
            serde_json::json!({"type":"done", "sessionId":"work-a", "runId":"r1", "eventSeq":6}).to_string(),
        ];
        let f = StreamScratch::new("lazy-run-subagent-lineage", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Run {
                run_id: "r1".into(),
                max_bytes: None,
            },
        );
        assert!(w.run_id_matched);
        assert!(!w.truncated, "new explicit lineage is complete");
        assert_eq!(
            w.events.len(),
            5,
            "two main text runs, start, child reason and done"
        );
        assert_eq!(w.events[0]["text"], "before");
        assert_eq!(w.events[1]["type"], "agent_start");
        assert_eq!(w.events[2]["text"], "child thought");
        assert_eq!(w.events[3]["text"], "after");
        assert_eq!(w.events[4]["type"], "done");
        assert!(w
            .events
            .iter()
            .all(|e| e["runId"] == "r1" || e["parentRunId"] == "r1"));

        let legacy = vec![
            serde_json::json!({"type":"text", "runId":"r1", "eventSeq":1, "text":"before"})
                .to_string(),
            serde_json::json!({"type":"reason", "runId":"sub-old", "eventSeq":2,
                "text":"unknown owner", "args":{"invocationId":"old"}})
            .to_string(),
            serde_json::json!({"type":"done", "runId":"r1", "eventSeq":3}).to_string(),
        ];
        let f = StreamScratch::new("lazy-run-legacy-lineage", &legacy);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Run {
                run_id: "r1".into(),
                max_bytes: None,
            },
        );
        assert!(
            w.truncated,
            "ambiguous pre-lineage content must not be presented as complete"
        );
        assert_eq!(w.events.len(), 2);
        assert!(w.events.iter().all(|e| e["runId"] == "r1"));
    }

    #[test]
    fn run_replay_follows_nested_child_lineage_without_crossing_runs() {
        let lines = vec![
            serde_json::json!({"type":"text", "runId":"r1", "eventSeq":1, "text":"main"}).to_string(),
            serde_json::json!({"type":"text", "runId":"sub-one", "parentRunId":"r1", "eventSeq":2, "text":"one", "args":{"invocationId":"one"}}).to_string(),
            serde_json::json!({"type":"text", "runId":"sub-two", "parentRunId":"sub-one", "eventSeq":3, "text":"two", "args":{"invocationId":"two"}}).to_string(),
            serde_json::json!({"type":"text", "runId":"sub-other", "parentRunId":"r2", "eventSeq":4, "text":"other", "args":{"invocationId":"other"}}).to_string(),
            serde_json::json!({"type":"done", "runId":"r1", "eventSeq":5}).to_string(),
        ];
        let f = StreamScratch::new("lazy-run-nested-lineage", &lines);
        let w = load_replay_window_at(
            &f.0,
            ReplayMode::Run {
                run_id: "r1".into(),
                max_bytes: None,
            },
        );
        assert!(!w.truncated);
        let text = w
            .events
            .iter()
            .filter_map(|e| e["text"].as_str())
            .collect::<Vec<_>>();
        assert_eq!(text, ["main", "one", "two"]);
    }

    #[test]
    fn replay_header_obeys_json_escaping_and_ignores_nested_impostors() {
        let (probe, run) = probe_line_at(
            r#"{"type":"action_start","runId":"r1","eventSeq":9,"text":"\"runId\":\"r2\"","args":{"type":"text","runId":"r3"}}"#,
            0,
            128,
        );
        assert_eq!(run.as_deref(), Some("r1"));
        assert_eq!(probe.seq, Some(9));
        assert_eq!(
            probe.kind, None,
            "nested args.type must not turn a tool frame into text"
        );
        let (_, escaped) = probe_line_at(
            r#"{"type":"text","runId":"r\u0031","eventSeq":10,"text":"ok"}"#,
            0,
            64,
        );
        assert_eq!(
            escaped.as_deref(),
            Some("r1"),
            "JSON Unicode escapes must decode"
        );
    }

    #[test]
    fn probe_index_reuses_prefix_on_append_and_invalidates_on_rewrite() {
        let lines = vec![
            frame("user", "问1", 1),
            frame("text", "答1", 2),
            frame("done", "", 3),
        ];
        let f = StreamScratch::new("index", &lines);
        let w1 = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(w1.total_rounds, 1);
        assert_eq!(w1.latest_seq, 3);

        // Append a second round: the cached prefix must be reused (the result
        // is identical either way, so assert the cache entry advanced).
        let mut more = std::fs::read_to_string(&f.0).unwrap();
        more.push_str(&(frame("user", "q2", 4) + "\n"));
        more.push_str(&(frame("text", "ans2", 5) + "\n"));
        more.push_str(&(frame("done", "", 6) + "\n"));
        std::fs::write(&f.0, &more).unwrap();
        let w2 = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(w2.total_rounds, 2);
        assert_eq!(w2.latest_seq, 6);
        {
            let cache = stream_index_cache().lock().unwrap();
            let e = cache.get(&f.0).expect("grown file must keep a cache entry");
            assert_eq!(e.covered_len, more.len() as u64);
            assert_eq!(e.probes.len(), 6);
        }

        // Same-length rewrite (swap payload bytes 1:1, ASCII so byte length
        // is preserved): length did not grow, so reuse now hinges on mtime —
        // advance it explicitly (coarse-tick filesystems could otherwise stamp
        // both writes identically and make this test flaky) and assert the
        // entry is dropped and rebuilt from the new content.
        let rewritten = more.replace("ans2", "ZZZZ");
        assert_eq!(
            rewritten.len(),
            more.len(),
            "the rewrite must be byte-length preserving"
        );
        std::fs::write(&f.0, &rewritten).unwrap();
        let future = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        std::fs::File::options()
            .write(true)
            .open(&f.0)
            .unwrap()
            .set_modified(future)
            .unwrap();
        let w3 = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(
            w3.events[4]["text"], "ZZZZ",
            "same-length rewrite must invalidate the index"
        );

        // Unchanged re-open (same length AND same mtime): the finished-session
        // path. The entry must be reused, not rebuilt — assert via the cache
        // entry surviving with full coverage.
        let w4 = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(w4.events[4]["text"], "ZZZZ");
        {
            let cache = stream_index_cache().lock().unwrap();
            let e = cache.get(&f.0).expect("unchanged file must stay cached");
            assert_eq!(e.covered_len, rewritten.len() as u64);
        }
    }

    /// A partial line at EOF (writer mid-append, no `\n` yet) must NOT enter
    /// the cached index, and `covered_len` must stop at the last complete
    /// line: committing the pre-scan metadata length while the probes cover
    /// more would make the next continuation scan re-probe the overlap and
    /// duplicate frames in replay. Completing the line must then pick it up.
    #[test]
    fn probe_index_does_not_cache_a_partial_last_line() {
        let lines = vec![
            frame("user", "问1", 1),
            frame("text", "答1", 2),
            frame("done", "", 3),
        ];
        let f = StreamScratch::new("partial", &lines);
        // Append a half-written line (no terminator): simulates a writer that
        // has not finished the record yet.
        let half = frame("user", "问2", 4);
        {
            use std::io::Write;
            let mut fh = std::fs::OpenOptions::new().append(true).open(&f.0).unwrap();
            fh.write_all(half.as_bytes()).unwrap();
        }
        let w1 = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(
            w1.total_rounds, 1,
            "the unterminated line must not be indexed"
        );
        assert_eq!(w1.latest_seq, 3);
        let complete_prefix: u64 = (lines.join("\n").len() + 1) as u64;
        {
            let cache = stream_index_cache().lock().unwrap();
            let e = cache.get(&f.0).expect("complete prefix must be cached");
            assert_eq!(
                e.covered_len, complete_prefix,
                "coverage must stop at the last newline"
            );
            assert_eq!(e.probes.len(), 3);
        }
        // The writer finishes the record: the continuation scan must index it
        // exactly once (no duplicate from re-probing the overlap).
        {
            use std::io::Write;
            let mut fh = std::fs::OpenOptions::new().append(true).open(&f.0).unwrap();
            fh.write_all(b"\n").unwrap();
        }
        let w2 = load_replay_window_at(
            &f.0,
            ReplayMode::Rounds {
                before_seq: None,
                rounds: 10,
                max_bytes: None,
            },
        );
        assert_eq!(w2.total_rounds, 2);
        assert_eq!(w2.latest_seq, 4);
        assert_eq!(
            w2.events
                .iter()
                .filter(|e| e.get("eventSeq").and_then(|s| s.as_i64()) == Some(4))
                .count(),
            1,
            "the completed line must appear exactly once"
        );
    }

    // ─── Structured `failed` flag on replay ────────────────────────────────
    //
    // The frontend's `appendActionEndChunk` reads only `chunk.failed === true`.
    // A replay that drops or nests the flag silently turns every failed tool
    // card green, so the read path belongs here alongside the write contract
    // pinned in `protocol::tests`.

    /// Replay contract for the tool-card flag: `load_stream_frames` parses each
    /// `.stream.ndjson` line into a whole `serde_json::Value` and must preserve
    /// the top-level `failed` key. If a reload dropped or nested that field,
    /// every failed tool in a re-opened conversation would show a green dot.
    /// A success frame on the same path must still have no `failed` field at all.
    #[test]
    fn load_stream_frames_preserves_the_top_level_failed_flag() {
        let s = Scratch::new("failed-flag-replay");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-failed-flag";
        let dir = s.0.join(id);
        std::fs::create_dir_all(&dir).unwrap();

        // Mirror the real writer: `append_stream_frame` appends `frame.to_json()`
        // verbatim, one frame per line. Build both lines through the protocol
        // constructors so this exercises the exact serialization replay sees.
        let failed_line = Frame::action_end_failed(id, "bash", "call_failed", "boom").to_json();
        let ok_line = Frame::action_end(id, "bash", "call_ok", "ok").to_json();
        std::fs::write(
            dir.join(format!("{}.stream.ndjson", id)),
            format!("{}\n{}\n", failed_line, ok_line),
        )
        .unwrap();

        let events = store.load_stream_frames(id);
        assert_eq!(events.len(), 2, "两行都必须被解析出来: {:?}", events);
        assert_eq!(events[0]["type"], "action_end");
        assert_eq!(events[0]["failed"], true, "回放后失败帧必须保留顶层 failed");
        assert!(
            events[0].get("extra").is_none(),
            "failed 不得下沉到 extra 嵌套"
        );
        assert_eq!(events[1]["type"], "action_end");
        assert!(
            events[1].get("failed").is_none(),
            "回放后成功帧不得凭空出现 failed 字段"
        );
    }

    // ─── tool-usage aggregation (memory + skills) ──────────────────────────
    //
    // Contract source: Java `SessionToolUsageService` + the shared frontend
    // `app-task-monitor.js` (renderSkills / renderMemory). The Rust port once
    // answered `[{tool,count}]`, which `data.skills`/`data.memory` turned into
    // a permanent empty state — the reported "技能调用了但右侧没统计".
    // These tests pin the aggregation semantics the endpoint relies on.

    fn stream_session(scratch: &Scratch, id: &str, lines: &[String]) -> SessionStore {
        let dir = scratch.0.join(id);
        std::fs::create_dir_all(&dir).unwrap();
        let body = lines.join("\n") + "\n";
        std::fs::write(dir.join(format!("{}.stream.ndjson", id)), body).unwrap();
        SessionStore::with_base(scratch.0.clone())
    }

    fn start_frame(tool: &str, args: serde_json::Value) -> String {
        serde_json::json!({
            "type": "action_start",
            "sessionId": "work-x",
            "runId": "run-x",
            "eventSeq": 1,
            "phase": "tool",
            "toolName": tool,
            "toolTitle": tool,
            "actionId": "call-1",
            "createdAt": 1_700_000_000_000_i64,
            "args": args
        })
        .to_string()
    }

    /// Skill rows group by the **skill identifier** (skillread's `name` arg),
    /// not by tool — one row per skill with a count, sorted count-desc.
    #[test]
    fn skill_usage_groups_by_skill_name_arg() {
        let s = Scratch::new("skill-usage-groups");
        let store = stream_session(
            &s,
            "work-s",
            &[
                start_frame("skillread", serde_json::json!({"name": "agent-browser"})),
                start_frame("skillread", serde_json::json!({"name": "agent-browser"})),
                start_frame("skillread", serde_json::json!({"name": "another"})),
                start_frame("grep", serde_json::json!({"pattern": "x"})),
            ],
        );
        let stats = store.tool_usage_stats("work-s");
        let rows = stats.skills.sorted_rows();
        assert_eq!(rows.len(), 2, "普通工具不进技能统计: {:?}", rows);
        assert_eq!(rows[0], ("agent-browser".into(), "skillread".into(), 2));
        assert_eq!(rows[1], ("another".into(), "skillread".into(), 1));
    }

    /// `skillsearch` groups by its `query` arg; a missing identifier falls
    /// back to the `(unknown)` placeholder so the call fact is never lost
    /// (same rule as Java `fallbackSkillName`).
    #[test]
    fn skill_usage_search_by_query_and_unknown_placeholder() {
        let s = Scratch::new("skill-usage-query");
        let store = stream_session(
            &s,
            "work-s",
            &[
                start_frame("skillsearch", serde_json::json!({"query": "浏览器 自动化"})),
                start_frame("skillread", serde_json::json!({})),
            ],
        );
        let rows = store.tool_usage_stats("work-s").skills.sorted_rows();
        assert_eq!(rows.len(), 2);
        // 同计数按技能名升序："(unknown)" 是 ASCII '('，排在 UTF-8 中文之前
        // （与 Java result() 的排序口径一致：count desc → name asc）。
        assert_eq!(rows[0], ("(unknown)".into(), "skillread".into(), 1));
        assert_eq!(rows[1], ("浏览器 自动化".into(), "skillsearch".into(), 1));
    }

    /// `memory.updated` is driven by `memory_extract` only (Java
    /// `MEMORY_EXTRACT_TOOL`): memory_search alone must not flip it, or the
    /// panel would claim "AI 沉淀了新认知" when nothing was written.
    #[test]
    fn memory_usage_updated_requires_memory_extract() {
        let s = Scratch::new("memory-usage-extract");
        let store = stream_session(
            &s,
            "work-m",
            &[
                start_frame("memory_search", serde_json::json!({"query": "x"})),
                start_frame("memory_search", serde_json::json!({"query": "y"})),
            ],
        );
        let stats = store.tool_usage_stats("work-m");
        assert!(stats.exists);
        assert_eq!(
            stats.memory.extract_count, 0,
            "只读的 memory_search 不得算成已更新"
        );
        assert_eq!(stats.memory.total_count, 2);

        let s2 = Scratch::new("memory-usage-extract-2");
        let store2 = stream_session(
            &s2,
            "work-m",
            &[start_frame(
                "memory_extract",
                serde_json::json!({"key": "k"}),
            )],
        );
        let stats2 = store2.tool_usage_stats("work-m");
        assert_eq!(stats2.memory.extract_count, 1);
        assert_eq!(stats2.memory.names, vec!["memory_extract".to_string()]);
    }

    /// When no stream exists, memory facts must still be recoverable from
    /// the messages file (assistant `toolCalls`) — the Java fallback order
    /// (ledger > stream > messages) ends here for this kernel, which has no
    /// per-session usage ledger. The messages source must also count plain
    /// tools toward `toolCallCount` and keep `exists=true`.
    #[test]
    fn memory_usage_falls_back_to_messages_tool_calls() {
        let s = Scratch::new("memory-usage-fallback");
        let line = serde_json::json!({
            "role": "ASSISTANT",
            "content": "",
            "createdAt": 1_i64,
            "toolCalls": [
                {"id": "c1", "name": "memory_extract"},
                {"id": "c2", "name": "read"}
            ]
        })
        .to_string();
        s.session("work-m2", &[&line]);
        let store = SessionStore::with_base(s.0.clone());
        let stats = store.tool_usage_stats("work-m2");
        assert!(stats.exists, "messages 文件存在时 exists 必须为 true");
        assert_eq!(stats.memory.extract_count, 1);
        assert_eq!(stats.memory.total_count, 1, "非 memory 工具不进记忆统计");
        assert_eq!(stats.tool_call_count, 2, "messages 源也要计入全工具总数");
    }

    /// A session with neither stream nor messages answers `exists=false` —
    /// the frontend renders its structured empty state instead of guessing.
    #[test]
    fn memory_usage_missing_session_reports_not_exists() {
        let s = Scratch::new("memory-usage-missing");
        let store = SessionStore::with_base(s.0.clone());
        let stats = store.tool_usage_stats("work-nope");
        assert!(!stats.exists);
        assert_eq!(stats.memory.extract_count, 0);
    }

    /// `toolCallCount` counts every tool's action_start, not just the
    /// memory/skill subset — the field stays in the contract for parity.
    #[test]
    fn tool_call_total_counts_all_action_starts() {
        let s = Scratch::new("tool-call-total");
        let store = stream_session(
            &s,
            "work-t",
            &[
                start_frame("grep", serde_json::json!({})),
                start_frame("skillread", serde_json::json!({"name": "a"})),
                start_frame("memory_extract", serde_json::json!({})),
                "{\"type\":\"action_end\",\"toolName\":\"grep\"}".to_string(),
            ],
        );
        assert_eq!(store.tool_usage_stats("work-t").tool_call_count, 3);
    }

    /// One-pass regression: memory + skills + total from the *same* scan must
    /// agree with the three-scans-behind-them semantics — a mixed session
    /// (skill + memory + plain tool, with an action_end that must not count)
    /// exercises all three aggregates off one file.
    #[test]
    fn tool_usage_stats_one_pass_mixed_session() {
        let s = Scratch::new("tool-usage-mixed");
        let store = stream_session(
            &s,
            "work-x",
            &[
                start_frame("skillread", serde_json::json!({"name": "agent-browser"})),
                start_frame("skillread", serde_json::json!({"name": "agent-browser"})),
                start_frame("skillsearch", serde_json::json!({"query": "浏览器"})),
                start_frame("skilllist", serde_json::json!({})),
                start_frame("memory_extract", serde_json::json!({"key": "k"})),
                start_frame("memory_search", serde_json::json!({"query": "q"})),
                start_frame("bash", serde_json::json!({"command": "ls"})),
                "{\"type\":\"action_end\",\"toolName\":\"bash\"}".to_string(),
                // 非 action_start 且不含 "action_start" 子串的行必须整体跳过
                "{\"type\":\"text\",\"text\":\"action_start mentioned in prose\"}".to_string(),
            ],
        );
        let stats = store.tool_usage_stats("work-x");
        assert!(stats.exists);
        assert_eq!(
            stats.tool_call_count, 7,
            "7 个 action_start，end/prose 不计"
        );
        assert_eq!(stats.memory.extract_count, 1);
        assert_eq!(stats.memory.total_count, 2);
        assert_eq!(stats.memory.names.len(), 2);
        let rows = stats.skills.sorted_rows();
        assert_eq!(
            rows.len(),
            3,
            "agent-browser / query / skilllist: {:?}",
            rows
        );
        assert_eq!(rows[0], ("agent-browser".into(), "skillread".into(), 2));
        // skilllist 无参 → 按工具名聚合（Java fallbackSkillName）
        assert!(rows
            .iter()
            .any(|r| r.0 == "skilllist" && r.1 == "skilllist"));
    }

    /// `After` paging across a merged line is **logical-frame** exact under
    /// `limit` and `max_bytes` together (code review 2026-11-30): the cursor
    /// resumes from the page's max seq, so every combination must hand back a
    /// contiguous, non-overlapping run of sub-frames. An empty-text sub-frame
    /// (models do emit `""` chunks) must keep its seq and its slot.
    #[test]
    fn after_mode_limit_and_budget_page_merged_lines_by_logical_frame() {
        let s = Scratch::new("coalesce-after-paging");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-coalesce";
        for (i, t) in ["A", "B", "C"].iter().enumerate() {
            store.append_stream_frame(id, &delta(t, i as i64, "p"));
        }
        store.append_stream_frame(id, &Frame::done(id).seq(3));
        let path = store.stream_file(id);
        let texts = |w: &ReplayWindow| -> Vec<Option<String>> {
            w.events
                .iter()
                .map(|e| e["text"].as_str().map(|t| t.to_string()))
                .collect()
        };
        let seqs = |w: &ReplayWindow| -> Vec<i64> {
            w.events
                .iter()
                .map(|e| e["eventSeq"].as_i64().unwrap())
                .collect()
        };

        // limit=1 past seq 0 → exactly [B], and the page cursor is 1.
        let w = load_replay_window_at(
            &path,
            ReplayMode::After {
                after_seq: 0,
                limit: Some(1),
                max_bytes: None,
            },
        );
        assert_eq!(seqs(&w), vec![1]);
        assert_eq!(texts(&w), vec![Some("B".into())]);
        assert_eq!(w.total_after, 3, "B, C, done");

        // Walk the whole file page by page with limit=1: contiguous, no dupes.
        let mut cursor = -1i64;
        let mut walked = Vec::new();
        loop {
            let w = load_replay_window_at(
                &path,
                ReplayMode::After {
                    after_seq: cursor,
                    limit: Some(1),
                    max_bytes: None,
                },
            );
            if w.events.is_empty() {
                break;
            }
            cursor = *w
                .events
                .last()
                .and_then(|e| e["eventSeq"].as_i64())
                .as_ref()
                .unwrap_or(&cursor);
            walked.extend(seqs(&w));
        }
        assert_eq!(walked, vec![0, 1, 2, 3]);

        // A byte budget smaller than the merged line still returns at least the
        // head sub-frame (an empty page would stall the client's zero-progress
        // guard) and keeps `total_after` truthful.
        let w = load_replay_window_at(
            &path,
            ReplayMode::After {
                after_seq: 0,
                limit: None,
                max_bytes: Some(2),
            },
        );
        assert_eq!(seqs(&w), vec![1, 2]);
        assert_eq!(w.total_after, 3);
    }

    /// An empty-text delta keeps its seq inside the merged line and splits back
    /// out as an empty sub-frame: dropping it would shift every later `lens`
    /// cut and corrupt the text of all following sub-frames.
    #[test]
    fn empty_text_sub_frame_is_preserved_by_the_split() {
        let s = Scratch::new("coalesce-empty-sub");
        let store = SessionStore::with_base(s.0.clone());
        let id = "work-coalesce";
        store.append_stream_frame(id, &delta("", 0, "p"));
        store.append_stream_frame(id, &delta("x", 1, "p"));
        store.append_stream_frame(id, &Frame::done(id).seq(2));
        let lines = persisted_lines(&store, id);
        assert_eq!(lines[0]["lens"], serde_json::json!([0, 1]));
        let w = load_replay_window_at(
            &store.stream_file(id),
            ReplayMode::After {
                after_seq: -1,
                limit: None,
                max_bytes: None,
            },
        );
        let seqs: Vec<i64> = w
            .events
            .iter()
            .map(|e| e["eventSeq"].as_i64().unwrap())
            .collect();
        assert_eq!(seqs, vec![0, 1, 2]);
        assert_eq!(w.events[0]["text"], "");
        assert_eq!(w.events[1]["text"], "x");
    }

    // ── delegated-run scratch checklists ───────────────────────────────────

    /// A delegated run's scratch list must live **inside the owning session's
    /// directory**, so deleting the session removes every leftover. Under
    /// `<workspace>/.gwork/` there is no owner to clean it up: each abnormal
    /// exit would add one permanent directory to the workspace.
    #[test]
    fn subagent_scratch_lives_inside_the_owning_session() {
        let session = PathBuf::from("/sessions/root/work-abc");
        let workspace = PathBuf::from("/kernel/workspace");
        assert_eq!(
            subagent_todo_path(Some(&session), &workspace, "sub-abc123"),
            session
                .join(SUBAGENTS_DIR_NAME)
                .join("sub-abc123")
                .join(TODO_FILE_NAME)
        );
        // No session storage at all (CLI one-shots, ACP): the workspace fallback.
        assert_eq!(
            subagent_todo_path(None, &workspace, "sub-abc123"),
            workspace
                .join(".gwork")
                .join(SUBAGENTS_DIR_NAME)
                .join("sub-abc123")
                .join(TODO_FILE_NAME)
        );
        // A run id is caller data: it can never walk out of the scratch root.
        let escaped = subagent_todo_path(Some(&session), &workspace, "../../escape");
        assert_eq!(escaped.file_name().unwrap(), TODO_FILE_NAME);
        assert_eq!(
            escaped.parent().and_then(|p| p.parent()),
            Some(session.join(SUBAGENTS_DIR_NAME).as_path())
        );
        assert!(!escaped
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir)));
    }

    /// Removing one run's scratch must leave a sibling run's list alone, and the
    /// `subagents` directory must disappear once the last one is gone.
    #[test]
    fn removing_one_scratch_run_keeps_the_siblings() {
        let s = Scratch::new("scratch");
        let session = s.0.join("work-owner");
        let workspace = s.0.join("workspace");
        std::fs::create_dir_all(&session).unwrap();
        let a = subagent_todo_path(Some(&session), &workspace, "sub-a");
        let b = subagent_todo_path(Some(&session), &workspace, "sub-b");
        std::fs::create_dir_all(a.parent().unwrap()).unwrap();
        std::fs::create_dir_all(b.parent().unwrap()).unwrap();
        std::fs::write(&a, "- [ ] a\n").unwrap();
        std::fs::write(&b, "- [ ] b\n").unwrap();

        remove_subagent_scratch(Some(&session), &workspace, "sub-a");
        assert!(!a.exists());
        assert!(b.exists(), "a sibling run's list must survive");
        assert!(
            session.join(SUBAGENTS_DIR_NAME).is_dir(),
            "the parent stays while a sibling is alive"
        );

        remove_subagent_scratch(Some(&session), &workspace, "sub-b");
        assert!(
            !session.join(SUBAGENTS_DIR_NAME).exists(),
            "the empty parent is pruned"
        );
        assert!(
            session.is_dir(),
            "the session directory itself is never touched"
        );
    }

    // ── per-run scratch directories ────────────────────────────────────────

    /// A run's throwaway files must live **inside the owning session's
    /// directory**, so deleting the session removes every leftover. At the
    /// workspace root there is no owner to clean them up, and that is exactly
    /// where they used to pile up (`probe.js`, `_mut_*.cjs`) for the user to
    /// hand-delete before every commit.
    #[test]
    fn run_scratch_lives_inside_the_owning_session() {
        let session = PathBuf::from("/sessions/root/work-abc");
        let workspace = PathBuf::from("/kernel/workspace");
        assert_eq!(
            run_scratch_dir(Some(&session), &workspace, "run-1"),
            session.join(SCRATCH_DIR_NAME).join("run-1")
        );
        // No session storage at all (CLI one-shots, ACP): the gitignored
        // workspace fallback, never the workspace root.
        assert_eq!(
            run_scratch_dir(None, &workspace, "run-1"),
            workspace
                .join(WORKSPACE_SCRATCH_DIR_NAME)
                .join(SCRATCH_DIR_NAME)
                .join("run-1")
        );
        // A run id is caller data: it can never walk out of the scratch root.
        let escaped = run_scratch_dir(Some(&session), &workspace, "../../escape");
        assert_eq!(
            escaped.parent(),
            Some(session.join(SCRATCH_DIR_NAME).as_path())
        );
        assert!(!escaped
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir)));
        // An empty id still yields a usable directory name.
        assert!(run_scratch_dir(Some(&session), &workspace, "")
            .parent()
            .unwrap()
            .ends_with(SCRATCH_DIR_NAME));
    }

    /// Removing one run's scratch must leave a sibling run's files alone, and
    /// the `scratch` directory must disappear once the last one is gone —
    /// without ever touching the session directory itself.
    #[test]
    fn removing_one_run_scratch_keeps_the_siblings() {
        let s = Scratch::new("run-scratch");
        let session = s.0.join("work-owner");
        let workspace = s.0.join("workspace");
        std::fs::create_dir_all(&session).unwrap();
        let a = run_scratch_dir(Some(&session), &workspace, "run-a");
        let b = run_scratch_dir(Some(&session), &workspace, "run-b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("probe.js"), "a\n").unwrap();
        std::fs::write(b.join("probe.js"), "b\n").unwrap();

        remove_run_scratch(Some(&session), &workspace, "run-a");
        assert!(!a.exists(), "the finished run's scratch must be gone");
        assert!(
            b.join("probe.js").exists(),
            "a sibling run's scratch must survive"
        );
        assert!(
            session.join(SCRATCH_DIR_NAME).is_dir(),
            "the parent stays while a sibling is alive"
        );

        remove_run_scratch(Some(&session), &workspace, "run-b");
        assert!(
            !session.join(SCRATCH_DIR_NAME).exists(),
            "the empty parent is pruned"
        );
        assert!(
            session.is_dir(),
            "the session directory itself is never touched"
        );
        // The workspace root must not have grown a scratch directory either.
        assert!(!workspace.join(SCRATCH_DIR_NAME).exists());
    }

    /// The guard is what makes the cleanup survive a panic: a bare call after
    /// `run().await` is skipped by unwind, and that is exactly how a scratch
    /// directory the prompt had just advertised used to be left behind.
    ///
    /// `finish` is the normal end of a run. `retain` is a suspension: the
    /// resumed segment keeps the run id and still advertises the directory, so
    /// dropping the suspended segment's guard must not delete it. Drop without
    /// either call is the panic backstop and must still delete.
    #[test]
    fn run_scratch_guard_finishes_retains_and_cleans_up_on_drop() {
        let s = Scratch::new("run-scratch-guard");
        let session = s.0.join("work-owner");
        let workspace = s.0.join("workspace");
        std::fs::create_dir_all(&session).unwrap();

        let finished = run_scratch_dir(Some(&session), &workspace, "run-done");
        std::fs::create_dir_all(&finished).unwrap();
        std::fs::write(finished.join("probe.js"), "done\n").unwrap();
        let mut guard = RunScratchGuard::arm(Some(&session), &workspace, "run-done");
        guard.finish();
        assert!(!finished.exists(), "finish must delete before drop");
        drop(guard);
        assert!(!finished.exists(), "a second drop must not resurrect it");

        let retained = run_scratch_dir(Some(&session), &workspace, "run-wait");
        std::fs::create_dir_all(&retained).unwrap();
        std::fs::write(retained.join("probe.js"), "wait\n").unwrap();
        let mut guard = RunScratchGuard::arm(Some(&session), &workspace, "run-wait");
        guard.retain();
        drop(guard);
        assert!(
            retained.join("probe.js").is_file(),
            "a suspended segment must keep the directory its resume still advertises"
        );

        let panicked = run_scratch_dir(Some(&session), &workspace, "run-panic");
        std::fs::create_dir_all(&panicked).unwrap();
        std::fs::write(panicked.join("probe.js"), "panic\n").unwrap();
        let guard = RunScratchGuard::arm(Some(&session), &workspace, "run-panic");
        drop(guard);
        assert!(
            !panicked.exists(),
            "dropping an armed guard (the panic path) must still delete"
        );
        // The retained sibling must have survived the other two cleanups, and
        // the session directory itself must never be the thing removed.
        assert!(retained.join("probe.js").is_file());
        assert!(session.is_dir());
    }
}
