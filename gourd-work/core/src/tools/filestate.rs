//! filestate — per-session read/write state behind the read-before-edit guard,
//! plus the per-path critical section that makes a read-modify-write atomic.
//!
//! `edit` must not rewrite a file the model has never seen, nor one that
//! changed on disk since it was last read (external editor, git checkout,
//! another agent). State is a content hash per (root session, path), not
//! mtime: timestamp granularity differs across platforms and filesystems,
//! and a hash also catches same-second rewrites. Subagents share the root
//! session id, so a read in the parent legitimises an edit in the child.
//!
//! # Why a lock and not just the hash
//!
//! The hash alone is an *optimistic* check, and `edit` used to be
//! check-then-act with no mutual exclusion:
//!
//! ```text
//! guard()  → fs::read() → compute → fs::write() → record()
//! ```
//!
//! Two concurrent writers (parallel sub-agents from `multitask`, a loop task
//! running next to an interactive run, a background `bash` plus an `edit`)
//! can both pass `guard()` on the same bytes and then write in sequence — the
//! later write silently discards the earlier one's change while **both** tool
//! calls report success. That is a lost update, and it is invisible in the
//! transcript.
//!
//! [`lock_path`] closes that window: `write`/`edit` hold one per-path mutex
//! across the whole guard→read→transform→write→record sequence, so a second
//! writer always observes the first one's committed bytes. It re-reads inside
//! the section, so its edit is applied to the true current content (or fails
//! loudly with "old_str not found" when the text it was given is gone) —
//! never to a stale in-memory copy.
//!
//! This is the same shape DSH uses: tool calls are exclusive by default, and
//! the file layer keeps a read-modify-write critical section. It is
//! **in-process** — a second GWork instance on the same workspace is still
//! caught only by the hash check, which fails the edit rather than losing it.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;

use once_cell::sync::Lazy;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

/// Entries are a small struct each; the cap only exists so a long-lived process
/// serving many sessions cannot grow the map without bound. On overflow we
/// keep the current session's entries and drop the rest — losing another
/// session's state merely forces one extra read there.
const MAX_ENTRIES: usize = 16_384;

/// Same bound for the lock table. Eviction only ever drops **idle** entries
/// (see [`lock_path`]); a lock someone holds or is waiting on is never
/// dropped, so eviction can never let two writers into one section.
const MAX_LOCKS: usize = 16_384;

/// What the model is known to have seen for one (session, path).
///
/// `whole_file_ok` answers "did the model see the **whole** file, or only a page
/// of it?". It exists because `read` paginates: the default 2000-line limit on a
/// 9000-line file records the full-file hash while handing the model 2000
/// lines. `edit` is fine with that — its `old_str` must match the real bytes,
/// so a guess about unseen lines fails loudly instead of corrupting anything —
/// but a whole-file `write` would then silently erase the 7000 lines the model
/// never looked at. [`guard_whole_file`] is the check that closes that hole.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Entry {
    hash: String,
    whole_file_ok: bool,
}

static STATES: Lazy<Mutex<HashMap<String, Entry>>> = Lazy::new(|| Mutex::new(HashMap::new()));

static LOCKS: Lazy<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Canonical path string shared by both tables.
///
/// The key must be **the same before and after the file is created**, or a
/// writer that locked a not-yet-existing path and one that locked it a moment
/// later (once it exists) end up in two different critical sections — the exact
/// lost update [`lock_path`] exists to prevent. Falling back to the raw lexical
/// path does not work on Windows: `canonicalize` there returns the extended
/// form `\\?\C:\...`, so "lexical before creation" and "canonical after
/// creation" are two different strings for one file.
///
/// So when the path itself cannot be canonicalised we canonicalise the
/// **parent** and re-attach the file name. A brand-new file is not a symlink,
/// so this yields exactly what `canonicalize` will return once the file
/// exists. When the file does exist we still canonicalise it directly, so two
/// spellings of one symlinked file collapse to a single lock.
///
/// Windows casing is normalised so `A.TXT` and `a.txt` are one lock.
fn canon(path: &Path) -> String {
    let resolved =
        std::fs::canonicalize(path).unwrap_or_else(|_| match (path.parent(), path.file_name()) {
            (Some(parent), Some(name)) if !parent.as_os_str().is_empty() => {
                std::fs::canonicalize(parent)
                    .map(|p| p.join(name))
                    .unwrap_or_else(|_| path.to_path_buf())
            }
            _ => path.to_path_buf(),
        });
    let s = resolved.display().to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

fn key(session: &str, path: &Path) -> String {
    format!("{}\u{0}{}", session, canon(path))
}

fn hash(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

/// Record bytes the model has **seen in full** — a `read` that covered the whole
/// file, or the content it just authored with `write`.
pub fn record(session: &str, path: &Path, bytes: &[u8]) {
    insert(
        session,
        path,
        Entry {
            hash: hash(bytes),
            whole_file_ok: true,
        },
    );
}

/// Record bytes the model has only seen **part of**: a paginated `read`
/// (`offset`/`limit`, or a line wider than the per-line cap). `edit` may proceed
/// on this — its `old_str` has to match the real bytes, so a guess about unseen
/// lines fails loudly — but a whole-file `write` may not, because the model
/// would have to reproduce content it was never shown.
pub fn record_partial(session: &str, path: &Path, bytes: &[u8]) {
    insert(
        session,
        path,
        Entry {
            hash: hash(bytes),
            whole_file_ok: false,
        },
    );
}

/// Record after an `edit`. An edit does **not** reveal the parts of the file the
/// model never read, so the previous `whole_file_ok` is carried over rather than
/// upgraded; otherwise "partial read → edit → whole-file write" would erase the
/// unseen remainder exactly as "partial read → whole-file write" would.
pub fn record_after_edit(session: &str, path: &Path, bytes: &[u8]) {
    let k = key(session, path);
    let mut map = STATES.lock().unwrap();
    let whole_file_ok = map.get(&k).map(|e| e.whole_file_ok).unwrap_or(false);
    insert_locked(
        &mut map,
        session,
        k,
        Entry {
            hash: hash(bytes),
            whole_file_ok,
        },
    );
}

/// Record a file's on-disk state **without** loading it into memory.
///
/// Used by the `read` branch that refuses to hand the model any content (an
/// oversize image). That refusal is deliberate, but it used to leave no state
/// behind, so `write` over the same file kept answering "File has not been read
/// yet" while `read` could never satisfy it: the model looped read → refused →
/// write → refused forever with no way out. Recording the state keeps the
/// protection that matters (a later write still refuses when the file changed
/// underneath) without the deadlock.
///
/// `whole_file_ok` is `true` here for the same reason: the model was shown
/// nothing, so there is no unseen remainder it could be tricked into dropping,
/// and demanding it page through a file `read` will never render would restore
/// the loop.
///
/// Streams in 64 KiB chunks so a multi-gigabyte file costs bounded memory.
pub fn record_path(session: &str, path: &Path) -> std::io::Result<()> {
    let h = record_path_hash(path)?;
    insert(
        session,
        path,
        Entry {
            hash: h,
            whole_file_ok: true,
        },
    );
    Ok(())
}

fn insert(session: &str, path: &Path, value: Entry) {
    let k = key(session, path);
    let mut map = STATES.lock().unwrap();
    insert_locked(&mut map, session, k, value);
}

fn insert_locked(map: &mut HashMap<String, Entry>, session: &str, k: String, value: Entry) {
    if map.len() >= MAX_ENTRIES {
        let prefix = format!("{}\u{0}", session);
        map.retain(|other, _| other.starts_with(&prefix));
    }
    map.insert(k, value);
}

/// Guard for `edit`: the file must have been read or written in this session,
/// and its on-disk content must still match what was recorded.
///
/// Deliberately **not** [`guard_whole_file`]: an `edit` only replaces text it
/// names, so a partial read is enough to make it safe.
pub fn guard(session: &str, path: &Path) -> Result<(), String> {
    let entry = lookup(session, path)?;
    freshness(path, &entry)
}

/// Guard for `write` over an **existing** file: everything [`guard`] requires,
/// plus the model must have seen the file in full.
///
/// `write` replaces every byte. If the model only read the first page, the
/// content it supplies silently drops whatever it never saw — the same class of
/// invisible data loss the freshness hash exists to prevent, with no external
/// writer involved at all. Paging to the end satisfies this, and the refusal
/// says so, so the loop is always escapable.
pub fn guard_whole_file(session: &str, path: &Path) -> Result<(), String> {
    let entry = lookup(session, path)?;
    if !entry.whole_file_ok {
        return Err(format!(
            "Only part of {} has been read. A whole-file write would discard the rest — \
             read it from the first line through to the last (offset/limit until the end), \
             or use edit for a targeted change.",
            path.display()
        ));
    }
    freshness(path, &entry)
}

fn lookup(session: &str, path: &Path) -> Result<Entry, String> {
    let k = key(session, path);
    let recorded = STATES.lock().unwrap().get(&k).cloned();
    recorded.ok_or_else(|| {
        format!(
            "File has not been read yet: {}. Read it first so the change is based on current content.",
            path.display()
        )
    })
}

fn freshness(path: &Path, entry: &Entry) -> Result<(), String> {
    // Hashing streams, so guarding a multi-gigabyte file costs bounded memory —
    // the same reason `record_path` streams.
    let current = match record_path_hash(path) {
        Ok(h) => h,
        Err(e) => return Err(format!("Read failed: {}", e)),
    };
    if current != entry.hash {
        return Err(format!(
            "File has been modified since last read: {}. Re-read it before writing or editing.",
            path.display()
        ));
    }
    Ok(())
}

/// Streamed sha256 of a file, so neither [`guard`] nor [`record_path`] has to
/// hold the whole file in memory.
fn record_path_hash(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

/// Exclusive section for one path. Hold the returned guard across the whole
/// read-modify-write sequence, **including** the [`record`] that follows the
/// write — releasing first would let the next waiter guard against a hash that
/// does not describe the bytes now on disk, turning a correct rebase into a
/// spurious "modified since last read".
///
/// Keyed by path alone, deliberately not by session: two sessions editing the
/// same file are exactly the case this has to serialise.
pub async fn lock_path(path: &Path) -> OwnedMutexGuard<()> {
    let k = canon(path);
    let arc = {
        let mut map = LOCKS.lock().unwrap();
        if map.len() >= MAX_LOCKS && !map.contains_key(&k) {
            // Drop only locks nobody holds and nobody waits on. `strong_count
            // > 1` means a caller already cloned the Arc (holding or about to
            // hold the guard); `try_lock().is_err()` means it is locked.
            map.retain(|_, v| Arc::strong_count(v) > 1 || v.try_lock().is_err());
        }
        map.entry(k)
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    };
    arc.lock_owned().await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gwork-filestate-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn unread_file_is_rejected() {
        let dir = scratch("unread");
        let f = dir.join("a.txt");
        std::fs::write(&f, "hello").unwrap();
        let err = guard("s-unread", &f).unwrap_err();
        assert!(err.contains("not been read"), "got: {}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_then_guard_passes_and_stale_change_is_caught() {
        let dir = scratch("stale");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        record("s-stale", &f, b"v1");
        assert!(guard("s-stale", &f).is_ok());

        // External modification (same size, so mtime-only guards could miss it
        // on coarse-grained filesystems).
        std::fs::write(&f, "v2").unwrap();
        let err = guard("s-stale", &f).unwrap_err();
        assert!(err.contains("modified since last read"), "got: {}", err);

        // Re-reading refreshes the state.
        record("s-stale", &f, b"v2");
        assert!(guard("s-stale", &f).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sessions_are_isolated() {
        let dir = scratch("isolation");
        let f = dir.join("a.txt");
        std::fs::write(&f, "x").unwrap();
        record("s-a", &f, b"x");
        assert!(guard("s-a", &f).is_ok());
        assert!(
            guard("s-b", &f).is_err(),
            "another session must not inherit the read"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The lost-update regression anchor. Two writers that both passed the
    /// hash check used to write in sequence, the second silently discarding
    /// the first. Inside [`lock_path`] the second one observes the first
    /// one's committed bytes.
    #[tokio::test]
    async fn lock_path_serialises_two_writers_on_one_file() {
        let dir = scratch("lock");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();

        let held = lock_path(&f).await;
        let entered = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = entered.clone();
        let path = f.clone();
        let waiter = tokio::spawn(async move {
            let _g = lock_path(&path).await;
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        // Let the waiter reach the lock and block there.
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(
            !entered.load(std::sync::atomic::Ordering::SeqCst),
            "second writer entered while the first still held the section"
        );

        drop(held);
        waiter.await.unwrap();
        assert!(entered.load(std::sync::atomic::Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The lock key must not change when the file comes into existence.
    ///
    /// `write` locks a path that does not exist yet; a concurrent `edit`/`write`
    /// arriving a moment later locks the same path once it does. If the two
    /// spelled the key differently (`\\?\C:\...` vs `C:\...` on Windows) they
    /// would land in two separate critical sections and the lock would protect
    /// nothing.
    #[test]
    fn lock_key_is_stable_across_file_creation() {
        let dir = scratch("key-stable");
        let f = dir.join("new.txt");
        assert!(!f.exists());
        let before = canon(&f);
        std::fs::write(&f, "v1").unwrap();
        let after = canon(&f);
        assert_eq!(
            before, after,
            "the lock key changed once the file existed, so a writer that locked \
             it before creation and one that locked it after would not serialise"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two spellings of one existing file must share a single lock.
    #[test]
    fn lock_key_collapses_equivalent_spellings() {
        let dir = scratch("key-alias");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        let dotted = dir.join(".").join("a.txt");
        assert_eq!(
            canon(&f),
            canon(&dotted),
            "`a.txt` and `./a.txt` must resolve to one lock"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A lock that someone holds or waits on must survive eviction, or two
    /// writers could end up in one section after the table overflows.
    #[tokio::test]
    async fn eviction_never_drops_a_held_lock() {
        let dir = scratch("evict");
        let held_path = dir.join("held.txt");
        std::fs::write(&held_path, "x").unwrap();

        let held = lock_path(&held_path).await;
        // Overflow the table with idle entries.
        for i in 0..MAX_LOCKS + 8 {
            let p = dir.join(format!("idle-{}.txt", i));
            std::fs::write(&p, "x").unwrap();
            drop(lock_path(&p).await);
        }
        // Re-acquiring the same path must still be blocked by the held guard,
        // i.e. the entry was retained rather than replaced by a fresh mutex.
        let entered = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = entered.clone();
        let path = held_path.clone();
        let waiter = tokio::spawn(async move {
            let _g = lock_path(&path).await;
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(
            !entered.load(std::sync::atomic::Ordering::SeqCst),
            "a held lock was evicted, so a second writer got in"
        );
        drop(held);
        waiter.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A partial read must not legitimise a whole-file `write`.
    ///
    /// `read` paginates, so "the model read the file" and "the model read all of
    /// the file" are different facts. `write` replaces every byte, so the second
    /// one is what it needs.
    #[test]
    fn a_partial_read_does_not_authorise_a_whole_file_write() {
        let dir = scratch("partial");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        record_partial("s-partial", &f, b"v1");

        assert!(
            guard("s-partial", &f).is_ok(),
            "edit stays legal on a partial read"
        );
        let err = guard_whole_file("s-partial", &f).unwrap_err();
        assert!(err.contains("Only part of"), "got: {}", err);

        // Paging to the end is the documented way out, so this can never deadlock.
        record("s-partial", &f, b"v1");
        assert!(guard_whole_file("s-partial", &f).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An `edit` does not reveal the parts of the file the model never read, so
    /// it must not upgrade the entry to "seen in full" — otherwise
    /// partial read → edit → whole-file write erases the unseen remainder.
    #[test]
    fn an_edit_does_not_upgrade_a_partial_read() {
        let dir = scratch("edit-upgrade");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        record_partial("s-upgrade", &f, b"v1");
        // The edit really lands on disk, so freshness stays satisfied and only the
        // completeness flag is under test here.
        std::fs::write(&f, "v2").unwrap();
        record_after_edit("s-upgrade", &f, b"v2");

        assert!(guard("s-upgrade", &f).is_ok());
        assert!(
            guard_whole_file("s-upgrade", &f).is_err(),
            "edit must not make an unseen remainder writable over"
        );

        // A full read before the edit keeps the entry full: an edit on a file the
        // model did read end-to-end must stay writable.
        std::fs::write(&f, "v3").unwrap();
        record("s-upgrade", &f, b"v3");
        std::fs::write(&f, "v4").unwrap();
        record_after_edit("s-upgrade", &f, b"v4");
        assert!(guard_whole_file("s-upgrade", &f).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Freshness outranks completeness: a file that changed underneath must be
    /// refused by `guard_whole_file` too, not merely by `guard`.
    #[test]
    fn whole_file_guard_still_checks_freshness() {
        let dir = scratch("whole-stale");
        let f = dir.join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        record("s-whole-stale", &f, b"v1");
        assert!(guard_whole_file("s-whole-stale", &f).is_ok());

        std::fs::write(&f, "v2").unwrap();
        let err = guard_whole_file("s-whole-stale", &f).unwrap_err();
        assert!(err.contains("modified since last read"), "got: {}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
