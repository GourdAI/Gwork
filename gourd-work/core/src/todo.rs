//! Task-checklist (TODO.md) primitives — the single place where a checklist is
//! understood, and the Rust counterpart of Java `TodoTalent`.
//!
//! ## Why this module exists
//!
//! `todowrite` used to `fs::write` the model's `todos` argument verbatim. When
//! the model emits the tool-call envelope instead of raw Markdown — a JSON array
//! of `{"content": ..., "status": ...}` objects, or a list whose newlines
//! collapsed into the two-character sequence `\n` — the file became one long
//! line. Every line-anchored consumer downstream (the progress footer,
//! `/web/chat/todos`, the task panel, resume calibration) then parsed **zero**
//! tasks. Users saw the task chip blink out; the model saw `[进度] total: 0`.
//!
//! That is not hypothetical: of 405 `TODO.md` files on disk across real
//! sessions, 26 are JSON envelopes rather than Markdown.
//!
//! Worse, the old footer derived its push from `pending == 0 && in_progress == 0
//! && total > 0`. With `total == 0` that guard is false, so the tool answered a
//! checklist it could not read with `[继续] 还有未完成事项，请继续推进` — an
//! unsatisfiable instruction. The run kept working until `max_turns` and then
//! terminated as "task may be incomplete". [`FORMAT_WARN`] plus the `total == 0`
//! short-circuit below replace that with the truth: nothing parsed, fix your
//! input.
//!
//! ## The two counting rules, kept separate on purpose
//!
//! [`is_checkbox_line`] (strict five-byte prefix form) drives the tool-side
//! footer, matching Java `TodoTalent.isCheckboxLine`. `/web/chat/todos` parses
//! with an anchored regex that requires whitespace and text after `]`, matching
//! Java `WebController.todos`. Java keeps the two apart and so does this kernel —
//! the frontend contract depends on the regex form. The divergence is pinned by
//! `strict_rule_accepts_a_missing_space_before_the_text` so a future change to
//! either side fails a test instead of silently desynchronising the panel from
//! the tool.
//!
//! ## The third envelope: XML item fragments
//!
//! The tool schema offers the model two shapes (`anyOf`: an object array, or a
//! string). A model that takes the string branch while still thinking in
//! objects serialises them as XML instead of Markdown:
//! `<item><content>…</content><status>done</status></item>`. That shape is
//! invisible to every repair path below — `serde_json` rejects the document,
//! there is no `"todos"` key to unwrap, and there is no literal `\n` to
//! restore — so the normaliser returned the bytes unchanged, the file landed on
//! disk as one line, and both the panel and the model read zero tasks. It is
//! not hypothetical: 5 of the 266 real `TODO.md` files on this machine are
//! exactly this shape, two of them truncated mid-argument.
//!
//! [`convert_xml_items`] closes that hole, and the schema's string branch now
//! states the Markdown line syntax so the drift stops at the source too.

/// Parse a checkbox line into `(status, task text)`, or `None` when it is not
/// one. Status is `'x'` (done, either case), `'/'` (in progress) or `' '`
/// (pending).
///
/// The prefix is inspected **by byte** against ASCII literals, so a line whose
/// status slot holds a multi-byte character simply fails to match instead of
/// being reinterpreted.
fn checkbox_of(trimmed: &str) -> Option<(char, &str)> {
    let b = trimmed.as_bytes();
    if b.len() < 5 || &b[0..3] != b"- [" || b[4] != b']' {
        return None;
    }
    let status = match b[3] {
        b'x' | b'X' => 'x',
        b'/' => '/',
        b' ' => ' ',
        _ => return None,
    };
    // Safe: the first five bytes are ASCII, so index 5 is a char boundary.
    Some((status, trimmed[5..].trim()))
}

/// Whether a line is a task row: `- [ ]`, `[/]`, `[x]` or `[X]`.
pub fn is_checkbox_line(trimmed: &str) -> bool {
    checkbox_of(trimmed).is_some()
}

/// Number of recognisable task lines. Splitting follows Java: split on `\n` and
/// trim each line, so a CRLF document still counts correctly.
pub fn count_checkbox_lines(content: &str) -> usize {
    if content.is_empty() {
        return 0;
    }
    content
        .split('\n')
        .filter(|line| is_checkbox_line(line.trim()))
        .count()
}

/// Remove task rows that carry **no text** (`- [x]`, `- [ ]  `), returning the
/// remaining content and how many rows were removed.
///
/// The strict rule above counts such a row, but the `/web/chat/todos` regex
/// (`^\s*-\s*\[( |x|X|/)\]\s+.+$`) needs whitespace *and* text after `]`, so the
/// row is invisible there. An argument made only of such rows would overwrite a
/// real checklist with one the panel cannot render while the footer still
/// reports `total: 1 … [Done]`; in a mixed list the same row inflates the tool's
/// tally above the panel's. Dropping the row is safe in both cases: it carries no
/// task, so nothing the model meant is lost. Every other line — headings, prose,
/// real rows — is copied verbatim.
pub fn drop_textless_items(content: &str) -> (String, usize) {
    let mut dropped = 0;
    let mut kept: Vec<&str> = Vec::new();
    for line in content.split('\n') {
        if checkbox_of(line.trim()).is_some_and(|(_, text)| text.is_empty()) {
            dropped += 1;
            continue;
        }
        kept.push(line);
    }
    (kept.join("\n"), dropped)
}

/// Normalise the `todos` argument before it reaches the disk.
///
/// Models occasionally send the tool-call envelope instead of Markdown, and
/// occasionally collapse real newlines into the literal two characters `\n`.
/// Either way the file ends up on one line and every line-anchored reader sees
/// nothing.
///
/// The repair is **best-of-candidate, tie goes to the original**: the raw text,
/// the unwrapped `todos` field, and the newline-restored variant are each scored
/// by [`count_checkbox_lines`] and the winner is kept. That conservatism is what
/// makes this safe to call unconditionally — an already-correct checklist,
/// including one whose task text legitimately contains a literal `\n`, comes back
/// unchanged, and no input can end up with fewer recognisable tasks than it
/// started with.
///
/// Short-circuiting on "the raw text already parses" would be wrong: a collapsed
/// list often hits one item on its first line, and a JSON envelope carrying real
/// newlines hits one on its last. Both have a better candidate waiting, hence
/// scoring rather than probing.
pub fn sanitize_todo_markdown(raw: &str) -> String {
    let mut text = raw.trim().to_string();
    if text.is_empty() {
        return text;
    }
    // Bounded fixed-point iteration. A *double* envelope (a model that
    // stringified its argument twice) needs two unwraps, and the first unwrap's
    // gain is not a better task count — both shells' tail lines score 1 — but
    // exposing the inner shell so the next pass can reach the tasks. Judging
    // each unwrap on immediate count improvement therefore stops one layer
    // short and silently garbles the list. Iterating to a fixed point fixes
    // that and, as a by-product, makes `sanitize` idempotent: a model that
    // retries by echoing its previous argument can never get a different file.
    // Four passes cover triple envelopes; anything deeper stops here without
    // looping (the guard is a constant, not input-derived).
    for _ in 0..4 {
        let next = sanitize_once(&text);
        if next == text {
            break;
        }
        text = next;
    }
    text
}

/// One normalisation pass: envelope unwrap, JSON-item salvage, newline
/// restoration, best-of-candidate with ties going to the input.
fn sanitize_once(input: &str) -> String {
    let mut text = input.to_string();
    let mut best = count_checkbox_lines(&text);

    // ① The argument carries a JSON envelope: take the `todos` string value
    // (escapes inside it are restored along the way).
    if let Some(unwrapped) = extract_todos_field(&text) {
        let value = unwrapped.trim().to_string();
        let count = count_checkbox_lines(&value);
        // A JSON container (`[` / `{` after trim) is *wholly* an envelope, so
        // decoding its `todos` string can never discard non-envelope content:
        // adopt on a count tie too. Without this a double envelope stalls here
        // (both shells score 0 tasks) and pass ③ then rewrites the still-encoded
        // escapes, corrupting the payload beyond any later decode.
        let container = text.trim_start().starts_with('[') || text.trim_start().starts_with('{');
        if count > best || (container && value != text) {
            if count > best {
                best = count;
            }
            text = value;
        }
    }

    // ② A JSON array of item objects. `extract_todos_field` cannot reach this
    // shape: the checklist lives in the array itself rather than in one string.
    // Without it the model's own structured output still parses to 0 tasks —
    // which is what was actually sitting on disk.
    //
    // Ordered BEFORE the newline restoration on purpose. A literal `\n` inside a
    // JSON string is a valid escape that the parser turns into a real newline;
    // rewriting the raw bytes first would put an actual newline inside a JSON
    // string literal, which is invalid, and the array would then never parse.
    // Restoring newlines is only the fallback for text that is *not* valid JSON.
    if let Some(converted) = convert_json_items(&text) {
        let count = count_checkbox_lines(&converted);
        if count > best {
            best = count;
            text = converted;
        } else if best == 0 && !converted.is_empty() && converted != text {
            // Zero-task salvage (a progress note whose items degenerated into
            // placeholders): nothing in the raw text parses either, so keeping
            // the readable salvage cannot make the checklist worse — and it is
            // what lets `heal_content` replace a JSON envelope with prose the
            // model can actually rebuild from.
            text = converted;
        }
    }

    // ②b XML item fragments — the shape a model emits when it takes the
    // schema's *string* branch while still thinking in objects
    // (`<item><content>…</content><status>done</status></item>`). Neither ① nor
    // ② can see it: it is not JSON, has no `"todos"` key, and carries no
    // literal `\n`. Adopted only on a strict gain, like every other candidate,
    // so text that already parses is never rewritten.
    if let Some(converted) = convert_xml_items(&text) {
        let count = count_checkbox_lines(&converted);
        if count > best {
            best = count;
            text = converted;
        }
    }

    // ③ Literal newline sequences become real ones — covers both "envelope and
    // collapsed" and "no envelope but collapsed".
    //
    // Gated off while the text is still a JSON container: a literal `\n` inside
    // an encoded string is a *double* escape, and rewriting it here corrupts the
    // payload beyond any later decode (the corruption that kept a double
    // envelope garbled). The decode paths ①/② restore escapes correctly; ③ is
    // only the fallback for collapsed text that is not JSON at all.
    let still_container = text.trim_start().starts_with('[') || text.trim_start().starts_with('{');
    if !still_container {
        let unescaped = unescape_literal_newlines(&text);
        if count_checkbox_lines(&unescaped) > best {
            text = unescaped;
        }
    }

    text
}

/// Read-side self-healing for a checklist already on disk.
///
/// `sanitize_todo_markdown` guards the write path; files written **before**
/// that guard existed (or by a kernel that lacked it) still sit on disk as JSON
/// envelopes, and every line-anchored reader sees zero tasks in them — the
/// "task list format abnormal" panel state users keep hitting on old sessions.
///
/// Returns the repaired Markdown when — and only when — the stored content
/// parses to **no** task line yet normalises to something different from what
/// is stored. A file that already carries tasks is never touched (the write
/// path owns it), and prose that normalises to itself is left alone so a
/// reader can never rewrite a human's notes.
pub fn heal_content(raw: &str) -> Option<String> {
    if count_checkbox_lines(raw) > 0 {
        return None;
    }
    let healed = sanitize_todo_markdown(raw);
    let trimmed = raw.trim();
    if healed.is_empty() || healed == trimmed {
        return None;
    }
    Some(healed)
}

/// Salvage a checklist the model wrote as a **JSON array of item objects** — the
/// shape found in 26 of the 405 real `TODO.md` files on this machine.
///
/// Field naming varies by model, so recognition uses a table built from those
/// files: text `content` / `task` / `title` / `description` / `detail` / `text`,
/// state `status` / `state`, boolean `checked` / `done`, grouping `header` /
/// `group` / `section`, progress notes `todos_note` / `note` / `notes` /
/// `summary`. An unrecognised state becomes pending — the conservative
/// direction, since guessing "done" would let a run stop early.
///
/// An item's text is emitted line by line, and a line already carrying a marker
/// is copied verbatim, so an item whose `content` is itself a Markdown list does
/// not end up with two markers. Progress notes are prose rather than tasks and
/// are copied verbatim; placeholder texts (`"content": "placeholder"`) are
/// dropped instead of being promoted into invented task rows.
///
/// Returns `None` when the input is not such an array or no item carries usable
/// text, so the caller keeps the original bytes instead of a guess.
pub fn convert_json_items(text: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    convert_json_value(value)
}

/// The worker behind [`convert_json_items`]; takes an already-parsed value so
/// nested arrays recurse without a string round-trip.
fn convert_json_value(value: serde_json::Value) -> Option<String> {
    let items = match value {
        serde_json::Value::Array(v) => v,
        serde_json::Value::Object(o) => vec![serde_json::Value::Object(o)],
        _ => return None,
    };

    const TEXT_KEYS: [&str; 6] = ["content", "task", "title", "description", "detail", "text"];
    const GROUP_KEYS: [&str; 3] = ["header", "group", "section"];
    /// Free-form progress prose a model stores next to (or instead of) its
    /// items. Seen in the wild as `todos_note` on a degenerate envelope whose
    /// only real information was this note.
    const NOTE_KEYS: [&str; 4] = ["todos_note", "note", "notes", "summary"];

    let mut out = String::new();
    let mut converted = 0usize;
    let mut last_group = String::new();

    for item in &items {
        // A model also emits the checklist as an array of *strings*, each one
        // already a Markdown line (`["## 组", "- [x] done", "- [ ] todo"]`).
        // Such a line passes through verbatim — it is real content and must not
        // be discarded just because the container holds no objects.
        //
        // Restricted to lines that already look like Markdown (`- ` list item or
        // `#` heading): a bare `["junk"]` array would otherwise be promoted into
        // a fabricated task, which is the one thing normalisation may never do.
        if let Some(s) = item.as_str() {
            let mut emitted = false;
            for line in s.split('\n') {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                if !(line.starts_with("- ") || line.starts_with("#")) {
                    continue;
                }
                out.push_str(line);
                out.push('\n');
                emitted = true;
            }
            if emitted {
                converted += 1;
            }
            continue;
        }

        // A non-object element is skipped, not fatal: one stray value in the
        // array must not discard the whole checklist.
        let Some(obj) = item.as_object() else {
            continue;
        };

        // Section heading first, so the note/task lines that follow land under
        // the group they belong to.
        if let Some(g) = GROUP_KEYS.iter().find_map(|k| string_field(obj, k)) {
            if g != last_group {
                out.push_str(&format!("## {}\n", g));
                last_group = g;
            }
        }

        let mut emitted = false;

        // Progress notes are prose, not tasks: copied verbatim so a checklist
        // whose items degenerated into placeholders still keeps the one piece
        // of real information the model wrote.
        if let Some(note) = NOTE_KEYS.iter().find_map(|k| string_field(obj, k)) {
            emitted |= push_lines(&mut out, &note);
        }

        // A nested checklist array (`{"todos": [ ... ]}`): the envelope shape
        // whose list lives one level deeper than `extract_todos_field` can
        // reach — that helper only understands string values.
        if let Some(arr) = obj.get("todos").and_then(|v| v.as_array()) {
            let nested = convert_json_value(serde_json::Value::Array(arr.clone()));
            if let Some(nested) = nested {
                emitted |= push_lines(&mut out, &nested);
            }
        }

        if let Some(text) = TEXT_KEYS.iter().find_map(|k| string_field(obj, k)) {
            // Placeholder payloads are noise a model emits when it gives up on
            // the list; promoting them into task rows would invent work that
            // does not exist.
            if !is_placeholder(&text) {
                let marker = status_of(obj).unwrap_or(' ');
                for line in text.split('\n') {
                    let line = line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    if is_checkbox_line(line) {
                        out.push_str(line);
                    } else {
                        out.push_str(&format!("- [{}] {}", marker, line));
                    }
                    out.push('\n');
                }
                emitted = true;
            }
        }

        if emitted {
            converted += 1;
        }
    }

    if converted == 0 {
        return None;
    }
    let salvaged = out.trim_end().to_string();
    if salvaged.is_empty() {
        return None;
    }
    Some(salvaged)
}

/// Append every non-empty trimmed line of `text` to `out`, verbatim. Returns
/// whether anything was appended.
fn push_lines(out: &mut String, text: &str) -> bool {
    let mut emitted = false;
    for line in text.split('\n') {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        out.push_str(line);
        out.push('\n');
        emitted = true;
    }
    emitted
}

/// Task texts that carry no work: payloads models emit when they abandon the
/// list (`"content": "placeholder"`, `"id": "x"`). Recognised so salvage never
/// promotes them into task rows.
const PLACEHOLDER_TEXTS: &[&str] = &[
    "placeholder",
    "place holder",
    "todo",
    "todos",
    "task",
    "tasks",
    "item",
    "items",
    "x",
    "xx",
    "xxx",
    "-",
    "--",
    ".",
    "..",
    "...",
    "n/a",
    "na",
    "null",
    "none",
    "tbd",
];

fn is_placeholder(text: &str) -> bool {
    let t = text.trim().to_lowercase();
    PLACEHOLDER_TEXTS.contains(&t.as_str())
}

/// A non-empty string field, ignoring numbers, booleans and blanks.
fn string_field(map: &serde_json::Map<String, serde_json::Value>, key: &str) -> Option<String> {
    map.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

/// Map an item's state onto a checkbox marker. `None` means no recognised state.
fn status_of(map: &serde_json::Map<String, serde_json::Value>) -> Option<char> {
    for key in ["checked", "done"] {
        if let Some(b) = map.get(key).and_then(|v| v.as_bool()) {
            return Some(if b { 'x' } else { ' ' });
        }
    }
    let raw = ["status", "state"]
        .iter()
        .find_map(|k| string_field(map, k))?;
    status_char_from_str(&raw)
}

/// Map a state *string* onto a checkbox marker, shared by the JSON and the XML
/// salvage paths so both accept exactly the same vocabulary.
///
/// Case, spaces and underscores all appear across models: `Done`, `done`,
/// `DONE`, `in_progress`, `in progress`.
fn status_char_from_str(raw: &str) -> Option<char> {
    let norm: String = raw
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    match norm.as_str() {
        "x" | "done" | "completed" | "complete" | "finished" => Some('x'),
        "inprogress" | "doing" | "active" | "ongoing" | "started" => Some('/'),
        "pending" | "todo" | "open" | "notstarted" | "incomplete" => Some(' '),
        _ => None,
    }
}

/// Salvage a checklist the model wrote as **XML item fragments** —
/// `<item><content>…</content><status>done</status></item>`.
///
/// This is the shape a model produces when it takes the schema's *string*
/// branch while still thinking in objects: it serialises each object as XML
/// instead of Markdown. Every other repair path is blind to it (`serde_json`
/// rejects the document, there is no `"todos"` key to unwrap, no literal `\n`
/// to restore), so before this the bytes reached disk unchanged and both the
/// panel and the model read zero tasks. 5 of the 266 real `TODO.md` files on
/// this machine are exactly this shape.
///
/// Tag names mirror the JSON field table so both envelopes accept the same
/// vocabulary. An unrecognised state becomes pending — the conservative
/// direction, since guessing "done" would let a run stop early.
///
/// A **truncated** argument (the stream was cut mid-item, which is what two of
/// the real files look like) is salvaged from what did arrive: an unclosed
/// `<content>` runs to the end of its block and an item with no state at all
/// becomes pending. Nothing is invented — an item that carries no usable text
/// is skipped, and `None` is returned when no item yields a row.
pub fn convert_xml_items(text: &str) -> Option<String> {
    if !text.contains("<item") {
        return None;
    }
    const TEXT_TAGS: [&str; 6] = ["content", "task", "title", "description", "detail", "text"];
    const GROUP_TAGS: [&str; 3] = ["header", "group", "section"];
    const STATE_TAGS: [&str; 2] = ["status", "state"];
    const BOOL_TAGS: [&str; 2] = ["checked", "done"];

    let mut out = String::new();
    let mut converted = 0usize;
    let mut last_group = String::new();
    let mut rest = text;

    while let Some(open) = find_xml_item_open(rest) {
        // Whatever sits *outside* the rows is content the model wrote around
        // them — a real Markdown list, a heading. Keep the lines that already
        // look like Markdown and drop prose, exactly as the JSON path does for
        // an array of strings: discarding them would silently lose finished
        // tasks, promoting them would invent work.
        push_leading_markdown(&mut out, &rest[..open], false);

        let after = &rest[open..];
        // Skip the opening tag itself — but only when it is a real tag. A
        // truncated argument can end right after `<item`, and borrowing the
        // next tag's `>` would slice away the `<content>` that follows and
        // silently drop the task. In that case the body starts right after the
        // tag name so the text that did arrive is still read.
        let body_start = xml_open_tag_end(after, "<item".len()).unwrap_or("<item".len());
        let body = &after[body_start..];
        // The block ends at `</item>` **or** at the next row that really
        // starts, whichever comes first. A model that drops one closing tag
        // would otherwise merge every later row into this one: the later tasks
        // vanish and this row steals their state.
        let (block, tail) = match xml_block_end(body, &TEXT_TAGS) {
            (len, true) => (&body[..len], &body[len + "</item>".len()..]),
            (len, false) => (&body[..len], &body[len..]),
        };
        rest = tail;
        // A truncated argument can end mid-tag (`…任务B</cont`); that fragment
        // must never reach the checklist as task text.
        let block = strip_dangling_tag(block);

        if let Some(group) = GROUP_TAGS.iter().find_map(|t| xml_tag_value(block, t)) {
            let group = decode_xml_entities(group.trim());
            if !group.is_empty() && group != last_group {
                out.push_str(&format!("## {}\n", group));
                last_group = group;
            }
        }

        let Some(raw_text) = TEXT_TAGS.iter().find_map(|t| xml_tag_value(block, t)) else {
            continue;
        };
        let raw_text = decode_xml_entities(raw_text);
        if is_placeholder(&raw_text) {
            continue;
        }

        // Boolean tags win over state strings, exactly as in the JSON path.
        let marker = BOOL_TAGS
            .iter()
            .find_map(|t| xml_tag_value(block, t))
            .map(|v| v.trim().eq_ignore_ascii_case("true"))
            .map(|done| if done { 'x' } else { ' ' })
            .or_else(|| {
                STATE_TAGS
                    .iter()
                    .find_map(|t| xml_tag_value(block, t))
                    .and_then(status_char_from_str)
            })
            .unwrap_or(' ');

        let mut emitted = false;
        for line in raw_text.split('\n') {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if is_checkbox_line(line) {
                out.push_str(line);
            } else {
                out.push_str(&format!("- [{}] {}", marker, line));
            }
            out.push('\n');
            emitted = true;
        }
        if emitted {
            converted += 1;
        }
    }

    // Whatever follows the last row is handled by the same rule as the material
    // between rows — this time the final line really is complete.
    push_leading_markdown(&mut out, rest, true);

    if converted == 0 {
        return None;
    }
    let salvaged = out.trim_end().to_string();
    if salvaged.is_empty() {
        return None;
    }
    Some(salvaged)
}

/// Copy through the **complete** lines of `text` that already are Markdown — a
/// checkbox row or a heading — and drop everything else.
///
/// This is the material a model wrote *around* XML rows. The rule mirrors the
/// JSON path's array-of-strings branch: a line that already looks like a task
/// row is real content and must not be discarded just because it arrived next to
/// an envelope, while arbitrary prose must never be promoted into a task.
///
/// `complete_tail` says whether the segment's last line is a whole line (the
/// text ended there) or only the head of the line a row started on. A partial
/// line is never emitted: copying `- [x] 修复 ` out of `- [x] 修复 <item> …`
/// would rewrite a real task into a truncated one, which is worse than leaving
/// the candidate out — and adoption is strict-gain only, so the original text
/// survives whenever this drops something.
fn push_leading_markdown(out: &mut String, text: &str, complete_tail: bool) {
    let mut lines: Vec<&str> = text.split('\n').collect();
    let tail = lines.pop().unwrap_or("");
    for line in lines {
        push_markdown_line(out, line);
    }
    if complete_tail {
        push_markdown_line(out, tail);
    }
}

fn push_markdown_line(out: &mut String, line: &str) {
    let line = line.trim();
    if is_checkbox_line(line) || line.starts_with('#') {
        out.push_str(line);
        out.push('\n');
    }
}

/// Where an item block ends: the byte length of the block, and whether it was
/// closed by `</item>` (the flag decides whether the closer is consumed).
///
/// The block stops at `</item>` **or** at the next `<item` that really opens a
/// row, whichever comes first. Scanning for `</item>` alone is what made one
/// missing closer catastrophic: the first row swallowed every later row, so
/// those tasks vanished and the survivor stole the last one's state.
///
/// The cut at the next row is taken **only** when this block already carries a
/// complete text tag — i.e. it really is a finished row whose closer went
/// missing. Task text that merely mentions `<item>` has no closed pair before
/// it and must never be split there.
fn xml_block_end(body: &str, text_tags: &[&str]) -> (usize, bool) {
    let close = body.find("</item>");
    let next = find_xml_item_open(body);
    match (close, next) {
        (Some(c), Some(n)) if n < c && has_complete_tag(&body[..n], text_tags) => (n, false),
        (Some(c), _) => (c, true),
        (None, Some(n)) if has_complete_tag(&body[..n], text_tags) => (n, false),
        (None, _) => (body.len(), false),
    }
}

/// Whether `block` already holds one complete `<tag>…</tag>` pair from `tags`.
fn has_complete_tag(block: &str, tags: &[&str]) -> bool {
    tags.iter().any(|t| {
        let open = format!("<{}>", t);
        let close = format!("</{}>", t);
        match (block.find(open.as_str()), block.find(close.as_str())) {
            (Some(o), Some(c)) => o + open.len() <= c,
            _ => false,
        }
    })
}

/// Drop a tag fragment left behind by a truncated argument (`…任务B</cont`).
///
/// A stream cut mid-tag leaves `<` plus an incomplete name with no `>`; without
/// this the fragment is written to disk inside the task text. Only a *trailing*
/// unterminated `<…` run is removed — a `<` that is closed later in the text is
/// real content (a model writes task text about tags) and must survive.
fn strip_dangling_tag(block: &str) -> &str {
    match block.rfind('<') {
        Some(i) if !block[i..].contains('>') => block[..i].trim_end(),
        _ => block,
    }
}

/// Locate the next `<item` opening tag.
///
/// The tag name must be followed by `>`, `/`, whitespace, or another `<` —
/// `<items>` (a wrapper a model may emit around the rows) must not be mistaken
/// for a row, while `<item<content>` (an opening tag mangled or cut off before
/// its `>`) must still be, otherwise the task that follows is lost. `None`
/// means the text ends right after `<item`: the row is empty and the scan stops
/// there instead of skipping the tail forever.
fn find_xml_item_open(s: &str) -> Option<usize> {
    const TAG: &str = "<item";
    let mut from = 0usize;
    while let Some(rel) = s[from..].find(TAG) {
        let idx = from + rel;
        // `idx + TAG.len()` is a char boundary: TAG is ASCII.
        match s[idx + TAG.len()..].chars().next() {
            Some('>') | Some('/') | Some('<') => return Some(idx),
            Some(c) if c.is_whitespace() => return Some(idx),
            None => return Some(idx),
            _ => from = idx + TAG.len(),
        }
    }
    None
}

/// End of a well-formed opening tag that starts at `s[..name_end]` (the index
/// just past its name), or `None` when the tag never closes — a truncated
/// argument, or one where a new tag starts before the `>`.
///
/// Scanning bytes is safe here: `<` and `>` are ASCII and cannot occur inside a
/// multi-byte UTF-8 sequence, so every index returned is a char boundary.
fn xml_open_tag_end(s: &str, name_end: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = name_end;
    while i < bytes.len() {
        match bytes[i] {
            b'>' => return Some(i + 1),
            b'<' => return None,
            _ => i += 1,
        }
    }
    None
}

/// Read `<tag>…</tag>` out of an item block. An unclosed tag — a truncated
/// argument — runs to the end of the block rather than discarding the text the
/// model did manage to send.
fn xml_tag_value<'a>(block: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{}>", tag);
    let close = format!("</{}>", tag);
    // `find` returns an index right after an ASCII tag, so both slices below
    // start and end on char boundaries.
    let start = block.find(open.as_str())? + open.len();
    let end = block[start..]
        .find(close.as_str())
        .map(|i| start + i)
        .unwrap_or(block.len());
    Some(&block[start..end])
}

/// Decode the five predefined XML entities. `&amp;` is decoded **last** so an
/// escaped `&amp;lt;` survives as the literal text `&lt;` instead of being
/// decoded twice into `<`.
fn decode_xml_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Locate the `"todos"` key and return its string literal value, escapes
/// restored. `None` when the value is not a string literal or the quote never
/// closes — the caller then falls through to the remaining candidates.
fn extract_todos_field(text: &str) -> Option<String> {
    let key = text.find("\"todos\"")?;
    let bytes = text.as_bytes();
    let mut i = key + "\"todos\"".len();
    while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b':') {
        i += 1;
    }
    if i >= bytes.len() || bytes[i] != b'"' {
        return None;
    }
    let start = i + 1;
    let mut p = start;
    while p < bytes.len() {
        match bytes[p] {
            // A backslash escapes the next byte. JSON escapes are ASCII and a
            // UTF-8 continuation byte is >= 0x80, so stepping by byte cannot
            // land mid-character on the slice returned below.
            b'\\' => p += 2,
            b'"' => return Some(unescape_json_string(&text[start..p])),
            _ => p += 1,
        }
    }
    None
}

/// Restore JSON string escapes (`\n` `\r` `\t` `\"` `\\` `\/` `\b` `\f`
/// `\uXXXX`). An unrecognised escape is kept verbatim — never guess, never
/// destroy.
fn unescape_json_string(s: &str) -> String {
    if !s.contains('\\') {
        return s.to_string();
    }
    let c: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < c.len() {
        if c[i] != '\\' || i + 1 >= c.len() {
            out.push(c[i]);
            i += 1;
            continue;
        }
        let next = c[i + 1];
        i += 2;
        match next {
            'n' => out.push('\n'),
            'r' => out.push('\r'),
            't' => out.push('\t'),
            'b' => out.push('\u{0008}'),
            'f' => out.push('\u{000C}'),
            '"' => out.push('"'),
            '\\' => out.push('\\'),
            '/' => out.push('/'),
            'u' => {
                if i + 4 <= c.len() {
                    let hex: String = c[i..i + 4].iter().collect();
                    match u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) {
                        Some(ch) => {
                            out.push(ch);
                            i += 4;
                        }
                        // A bad code point stays exactly as the model wrote it.
                        None => out.push_str("\\u"),
                    }
                } else {
                    out.push_str("\\u");
                }
            }
            other => {
                out.push('\\');
                out.push(other);
            }
        }
    }
    out
}

/// Turn literally-written newlines (backslash + `n`) into real ones and
/// normalise line endings to LF.
fn unescape_literal_newlines(s: &str) -> String {
    if !s.contains("\\n") && !s.contains("\\r") {
        return s.to_string();
    }
    s.replace("\\r\\n", "\n")
        .replace("\\n", "\n")
        .replace("\\r", "\n")
        .replace("\r\n", "\n")
}

/// Checklist tally plus the first item still open.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct TodoProgress {
    pub total: usize,
    pub done: usize,
    pub in_progress: usize,
    pub pending: usize,
    /// Text of the earliest `[ ]` or `[/]` line. Both the panel and the model
    /// need "what is next", not only "how many are left".
    pub first_unfinished: Option<String>,
}

/// Count a checklist with the strict rule ([`is_checkbox_line`]).
pub fn measure(content: &str) -> TodoProgress {
    let mut p = TodoProgress::default();
    for line in content.split('\n') {
        let Some((status, text)) = checkbox_of(line.trim()) else {
            continue;
        };
        p.total += 1;
        match status {
            'x' => p.done += 1,
            '/' => {
                p.in_progress += 1;
                if p.first_unfinished.is_none() {
                    p.first_unfinished = Some(text.to_string());
                }
            }
            _ => {
                p.pending += 1;
                if p.first_unfinished.is_none() {
                    p.first_unfinished = Some(text.to_string());
                }
            }
        }
    }
    p
}

/// Whether anything is still open (`[ ]` or `[/]`).
pub fn has_unfinished_items(content: &str) -> bool {
    let p = measure(content);
    p.pending > 0 || p.in_progress > 0
}

/// Turn-based staleness nudge, ported from Qoder CLI `todo_reminder`.
///
/// Injected by the ReAct loop when the checklist has gone many turns without a
/// `todowrite`. Unlike [`progress_footer`] — which only reaches a model that
/// already calls `todowrite`/`todoread` — this is independent of the model's own
/// todo discipline, and it carries the current rows so the model can update the
/// exact stale item rather than guess.
///
/// Must never order a final answer or a summary: that phrasing is what turned
/// transitional intent declarations into premature ENDs (the loop reminder's
/// red line). It only asks the model to record status, then keep going.
pub fn stale_reminder(raw: &str) -> String {
    let chars: Vec<char> = raw.trim().chars().collect();
    // 契约 §3.2：截断收紧到 800 字符并加 …[truncated] 标记（原 1500 只加 …）。
    // 提醒是温和 nudge，不是清单全文回放；超长清单挤占上下文得不偿失。
    let list = if chars.len() > 800 {
        format!("{}…[truncated]", chars[..800].iter().collect::<String>())
    } else {
        chars.into_iter().collect()
    };
    format!(
        "[Progress Reminder] The task checklist has not been updated for several turns. If the work you just did changed any item's status, record it with todowrite first (set [/] when you start, [x] once the result lands), then continue; if the checklist no longer matches reality, clean it up or rebuild it. Use this only when it is relevant to the current work — it is a gentle nudge, ignore it when it does not fit.\n\nCurrent checklist:\n{}",
        list
    )
}

pub(crate) fn is_todo_notice(text: &str) -> bool {
    let text = text.trim_start();
    [
        "[System Notice: Planning Reminder]",
        "[Progress Reminder]",
        "[TODO Resume Calibration]",
    ]
    .iter()
    .any(|prefix| text.starts_with(prefix))
}

/// Reply to an empty `todos` argument: nothing is written, and the model is told
/// why. `FORMAT_WARN` is appended by the caller.
pub const NOT_SAVED_EMPTY: &str =
    "TODO not saved: the todos argument is empty (the existing checklist was left unchanged).";

/// Reply when every task row in the argument was a checkbox with no text (see
/// [`drop_textless_items`]): nothing is written, and the model is told to put
/// the task text after the marker. `FORMAT_WARN` is appended by the caller.
pub const NOT_SAVED_TEXTLESS: &str = "TODO not saved: every checkbox row in the argument had no task text (for example `- [x]` with nothing after the marker); the existing checklist was left unchanged. Write the task text after the marker, as in `- [ ] task text`.";

/// `todoread` answer when the session has no checklist yet.
pub const EMPTY_LIST: &str =
    "[] (the task checklist is empty. If the task is complex, use `todowrite` to initialize a plan.)";

/// The `todos` parameter description, mirroring Java `TodoTalent.todoWrite`.
///
/// This is the fix for the **upstream** cause of the 26 malformed files: the old
/// description said only "Full Markdown checklist content", which never told the
/// model the line syntax. A model that has not been given the shape reproduces
/// the JSON object it has seen in a hundred tool schemas, and the panel then
/// shows nothing. Spelling out the three checkbox states and explicitly forbidding
/// a JSON envelope and plain list items is what stops the drift at the source.
///
/// The XML ban is not decoration: a model that takes the schema's *string*
/// branch while still thinking in objects serialises them as
/// `<item><content>…</content><status>done</status></item>` — the shape that
/// 5 of the 266 real `TODO.md` files on this machine still hold. The kernel now
/// salvages it ([`convert_xml_items`]), but the model must not be *encouraged*
/// to produce it, so the ban is stated here as well as in the string branch's
/// own schema description.
pub const PARAM_TODOS_DESC: &str = "Task checklist. Preferred shape: a JSON array of objects - {\"content\": task text (required), \"status\": \"pending\" | \"in_progress\" | \"done\", optional \"header\"/\"group\" for a section}. Also accepted: a raw Markdown string with `##` group headings and one checkbox line per task: `- [ ]` pending, `- [/]` in progress, `- [x]` done, separated by real newlines. Plain list items without a state marker are not tracked. Never literal backslash-n, never XML/HTML tags such as `<item>` or `<content>`, never placeholders like `placeholder`.";

/// Format contract for the schema's **string** branch.
///
/// The `todos` parameter is an `anyOf` of an object array and a string. The
/// shared description above speaks to both, but a model that selects the string
/// branch reads *this* field — and it used to carry no description at all, so
/// the model fell back on the object shape it had in mind and serialised it as
/// XML (`<item><content>…</content></item>`), which no repair path could read.
/// Kept in `todo.rs` next to [`PARAM_TODOS_DESC`] so the two cannot drift.
pub const PARAM_TODOS_STRING_DESC: &str = "Raw Markdown checklist text. Optional `##` group headings, then exactly one task per line: `- [ ]` pending, `- [/]` in progress, `- [x]` done, followed by a space and the task text, lines separated by real newlines. Never XML/HTML tags (`<item>`, `<content>`, `<status>`), never a JSON envelope, never literal backslash-n, never plain list items without a state marker, never placeholders like `placeholder`. Prefer the object array unless you have a reason to pass text.";

// The single planning guide injected into the system prompt. The kernel ships an
// English-only system prompt, so the format contract only has to reach the model
// once — no twin to keep in sync.
// 契约 §3.1 重写：从 7 条 ~904 tokens 精简到 5 条；原第 4 条「下一轮首个动作必须
// todowrite」放宽为「随做随记」（可同轮并行）。
pub const PLANNING_GUIDE: &str = "## Task Planning Guide
1. **Format**: prefer a JSON array for todos, each item {content, status: pending|in_progress|done}, optional header/group; or a Markdown string (one `- [ ]`/`- [/]`/`- [x]` + text per line, real newlines). Never literal backslash-n, XML/HTML tags, placeholders, or unmarked list items.
2. **When to use**: for complex, multi-stage or multi-deliverable tasks, briefly scope, then use todowrite to create a valid checklist before wider exploration or implementation. Skip simple Q&A and single steps. Track verifiable outcomes, not files or commands. Rewrite on material goal changes.
3. **Status discipline**: at most one in_progress; set [/] before starting, [x] as soon as the result lands, record as you go without batching; merge items finished together into one todowrite. Update the matching item immediately after delegation results return.
4. **Resume calibration**: after an interrupt/compression, or when the user says \"continue\", call todoread first and cross-check prior execution evidence before acting; mark genuinely finished items [x] directly — never blindly redo them.
5. **Finish criteria**: the [Progress]/[Continue]/[Done] footer returned by the tool is authoritative; keep working while unfinished items remain, and stop only on a genuine blocker or when a submitted plan awaits the user's decision. Do not restate the whole checklist in prose.
";

/// `todoread` reply: the stored list plus the same footer `todowrite` returns
/// (Java `todoRead` → `content + buildProgressFooter(content)`). The model judges
/// "may I stop?" from that footer alone, so both tools must speak with one voice.
pub fn read_reply(raw: &str, resume_hint: bool) -> String {
    format!("{}{}", raw, progress_footer(&measure(raw), resume_hint))
}

/// Progress footer appended to every `todowrite` / `todoread` result.
///
/// This is the model's only signal about whether it may stop, so the branches
/// matter:
/// * `total == 0` → the tally alone. Adding `[继续]` here is what produced the
///   endless-run bug: nothing parsed, yet the text insisted work remained.
/// * unfinished items → `[继续]` plus `[待办首项]`, and a note that `[/]` rows
///   may be leftovers from an interrupted run.
/// * everything `[x]` → `[完成]`.
///
/// Wording matches Java `TodoTalent.buildProgressFooter`, rendered in English to
/// match the English-only system prompt.
///
/// The `[Progress] total: …` tally line is parsed by the desktop task panel
/// (`desktop/ui/js/app-todos.js`); keep the tag and the field order in sync
/// with that regex.
///
/// 契约 §3.3：`resume_hint` 门控 [Hint] 行——常规 run 传 false（`[/]` 就是模型
/// 自己刚标的进行中项，「可能是上次中断遗留」的提醒是噪声），仅 abnormal-exit
/// 恢复校准路径的首个 run 传 true（那时清单状态确实可能滞后于实际进度）。
pub fn progress_footer(p: &TodoProgress, resume_hint: bool) -> String {
    let mut footer = format!(
        "\n[Progress] total: {}, done: {}, in-progress: {}, pending: {}.",
        p.total, p.done, p.in_progress, p.pending
    );

    let unfinished = p.in_progress + p.pending;
    if p.total == 0 {
        return footer;
    }

    if unfinished > 0 {
        footer.push_str(&format!(
            "\n[Continue] {} item(s) still unfinished, so the task is not over. Do not wrap up or output a summary now — keep working through what remains.",
            unfinished
        ));
        if let Some(first) = p.first_unfinished.as_deref() {
            if !first.is_empty() {
                let chars: Vec<char> = first.chars().collect();
                let next = if chars.len() > 80 {
                    format!("{}...", chars[..80].iter().collect::<String>())
                } else {
                    first.to_string()
                };
                footer.push_str(&format!("\n[Next] {}", next));
            }
        }
        if p.in_progress > 0 && resume_hint {
            footer.push_str(&format!(
                "\n[Hint] {} item(s) are marked `[/]` in progress: if this run is resuming after an abnormal interruption, they may be leftovers from that interrupted run and may in fact be finished. Check whether earlier observations already contain the corresponding result/evidence; if so, mark them [x] with todowrite instead of redoing the work.",
                p.in_progress
            ));
        }
    } else {
        footer.push_str(
            "\n[Done] Every item is [x] — you may wrap up and report the result to the user.",
        );
    }

    footer
}

/// Appended when nothing in the input parses as a task line. It tells the model
/// to fix its argument instead of leaving it with a bare `total: 0`.
///
/// Deliberately contains no dash + bracket-state sequence: the panel's fallback
/// counter would otherwise read the warning itself as a task row and invent a
/// phantom item.
pub const FORMAT_WARN: &str = "\n[Format Warning] No task line could be recognized in the argument, so the progress tally is 0 and the task panel cannot render anything.\
     Pass a JSON array (objects with content and status), or raw Markdown: one task per line, starting with a dash and carrying a bracketed state marker;\
     separate lines with real newlines, never write a newline as a literal backslash-n, never wrap tasks in XML/HTML tags such as `<item>`, and never pass a placeholder such as `placeholder`.";

/// 「恢复校准」message for a run resuming after an abnormal stop.
///
/// TODO.md can lag reality: the model may not have had a chance to call
/// `todowrite` when it was interrupted, so rows still marked `[ ]` / `[/]` may in
/// fact be finished. Without this the agent re-executes completed steps — the
/// failure mode behind "it started the whole task over after I pressed continue".
///
/// `None` means nothing is open, so no calibration is needed.
pub fn build_resume_calibration(content: &str) -> Option<String> {
    if !has_unfinished_items(content) {
        return None;
    }
    Some(format!(
        "[TODO Resume Calibration] The previous run ended abnormally and this run is resuming it. The checklist below is the real state persisted in TODO.md, which may lag behind actual progress (the interrupted run may not have had a chance to call todowrite), so items marked `[ ]` or `[/]` may in fact already be finished:\n\n\
         <todo_snapshot>\n{}\n</todo_snapshot>\n\n\
         Requirement: before acting, verify every unfinished item one by one — check whether earlier observations already contain the corresponding execution result/evidence. For items that are genuinely finished, simply mark them `[x]` with todowrite to confirm; do not re-execute them. Only keep pushing the items that really remain. Never blindly repeat steps that are already done.",
        content.trim()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Production shape seen in the wild: JSON array envelope + literal `\n`.
    const DIRTY_ENVELOPE: &str = "[{\"todos\": \"- [x] 现场取证\\n- [ ] 代码取证\"}]";
    const CLEAN_TWO_ITEMS: &str = "- [x] 现场取证\n- [ ] 代码取证";

    // ── stale_reminder (Qoder todo_reminder port) ───────────────────────────

    #[test]
    fn stale_reminder_carries_nudge_and_current_list() {
        let r = stale_reminder(CLEAN_TWO_ITEMS);
        assert!(
            r.contains("[Progress Reminder]"),
            "must carry the nudge: {r}"
        );
        assert!(r.contains("todowrite"), "must name the tool to update: {r}");
        assert!(
            r.contains("- [ ] 代码取证"),
            "must list the current rows: {r}"
        );
        assert!(
            r.contains("- [x] 现场取证"),
            "must list the current rows: {r}"
        );
    }

    /// Same red line as the loop reminder: a staleness nudge must never order a
    /// final answer or summary — that phrasing turns a transitional intent into
    /// a premature END.
    #[test]
    fn stale_reminder_never_orders_a_final_answer() {
        let r = stale_reminder(CLEAN_TWO_ITEMS);
        for forbidden in ["wrap up", "summar", "Final Answer", "final answer"] {
            assert!(
                !r.contains(forbidden),
                "must not order convergence ({forbidden}): {r}"
            );
        }
    }

    #[test]
    fn stale_reminder_caps_a_long_list() {
        let long = "- [ ] 任务\n".repeat(2000);
        let r = stale_reminder(&long);
        // 契约 §3.2：截断收紧到 800 字符并加 …[truncated] 标记。
        assert!(
            r.contains("…[truncated]"),
            "an over-long list must carry the truncation marker: len={}",
            r.chars().count()
        );
        // The cap is what bounds the injection, not the nudge's own wording: the
        // 800-char list plus a fixed nudge must stay well under the 1500-char
        // budget the original (uncapped) reminder blew through.
        assert!(
            r.chars().count() < 1300,
            "nudge + 800-char capped list must stay bounded: {}",
            r.chars().count()
        );
    }

    /// 契约 §3.2：恰好 800 字符不截断（边界闭区间），801 才截。
    #[test]
    fn stale_reminder_truncation_boundary() {
        let exact = "甲".repeat(800);
        let r = stale_reminder(&exact);
        assert!(
            !r.contains("[truncated]"),
            "800 chars must not be truncated"
        );
        let over = "甲".repeat(801);
        let r2 = stale_reminder(&over);
        assert!(r2.contains("…[truncated]"), "801 chars must be truncated");
    }

    #[test]
    fn stale_reminder_trims_surrounding_whitespace() {
        let r = stale_reminder("\n\n- [ ] A\n\n");
        assert!(r.contains("- [ ] A"), "{r}");
        assert!(
            !r.contains("\n\n\n"),
            "leading/trailing blank runs must be trimmed: {r}"
        );
    }

    // ── dirty input gets repaired ────────────────────────────────────────────

    #[test]
    fn repairs_envelope_with_literal_newlines() {
        assert_eq!(0, count_checkbox_lines(DIRTY_ENVELOPE));
        assert_eq!(CLEAN_TWO_ITEMS, sanitize_todo_markdown(DIRTY_ENVELOPE));
    }

    #[test]
    fn repairs_envelope_with_real_newlines() {
        let dirty = "[{\"todos\": \"- [x] A\n- [ ] B\"}]";
        assert_eq!(1, count_checkbox_lines(dirty), "only the tail line matches");
        assert_eq!("- [x] A\n- [ ] B", sanitize_todo_markdown(dirty));
    }

    #[test]
    fn repairs_object_envelope() {
        let dirty = "{\"todos\": \"## 分组\\n- [/] 进行中\\n- [x] 已完成\"}";
        let result = sanitize_todo_markdown(dirty);
        assert_eq!(2, count_checkbox_lines(&result));
        assert!(result.starts_with("## 分组"), "{result}");
        assert!(!result.contains("todos"), "envelope left behind: {result}");
    }

    #[test]
    fn repairs_bare_collapsed_list() {
        let dirty = "- [x] A\\n- [ ] B";
        assert_eq!(1, count_checkbox_lines(dirty));
        assert_eq!("- [x] A\n- [ ] B", sanitize_todo_markdown(dirty));
    }

    #[test]
    fn repairs_unicode_escapes() {
        let dirty = "[{\"todos\": \"- [x] \\u4e2d\\u6587\\n- [ ] \\u4f60\\u597d\"}]";
        assert_eq!("- [x] 中文\n- [ ] 你好", sanitize_todo_markdown(dirty));
    }

    #[test]
    fn repaired_list_has_unfinished_items() {
        assert!(has_unfinished_items(&sanitize_todo_markdown(
            DIRTY_ENVELOPE
        )));
    }

    /// The shape in the 26 real files: a JSON array of item objects with no
    /// `todos` key. This is now salvaged rather than left as a one-line file the
    /// panel reads as 0 tasks — the state the kernel was actually producing.
    #[test]
    fn json_object_array_is_salvaged() {
        let dirty =
            "[{\"content\": \"读取源码\", \"status\": \"done\"}, {\"content\": \"补测试\", \"status\": \"pending\"}]";
        let out = sanitize_todo_markdown(dirty);
        assert_eq!("- [x] 读取源码\n- [ ] 补测试", out, "{out}");
        assert_eq!(2, count_checkbox_lines(&out));
    }

    /// Every spelling variant observed on disk, mapped from the real files.
    #[test]
    fn json_conversion_handles_the_field_names_found_on_disk() {
        let cases = [
            // status: completed / done / in_progress / pending / "[x]"
            (r#"[{"content":"A","status":"completed"}]"#, "- [x] A"),
            (r#"[{"content":"A","status":"in_progress"}]"#, "- [/] A"),
            (r#"[{"content":"A","status":"pending"}]"#, "- [ ] A"),
            (r#"[{"content":"A","status":"[x]"}]"#, "- [x] A"),
            (r#"[{"content":"A","state":"DONE"}]"#, "- [x] A"),
            (
                r#"[{"content":"A","checked":true,"state":"done"}]"#,
                "- [x] A",
            ),
            (r#"[{"content":"A","done":false}]"#, "- [ ] A"),
            // task / title as the text key; grouping header becomes a section
            (r#"[{"task":"A"}]"#, "- [ ] A"),
            (
                "[{\"content\":\"- [x] 已带标记\\n- [ ] 未带\",\"header\":\"组\"}]",
                "## 组\n- [x] 已带标记\n- [ ] 未带",
            ),
            // Unknown state is conservative: pending, never done.
            (r#"[{"content":"A","status":"weird"}]"#, "- [ ] A"),
        ];
        for (input, expected) in cases {
            assert_eq!(expected, sanitize_todo_markdown(input), "input: {input}");
        }
    }

    /// The degenerate envelope seen in the wild: items collapsed into
    /// placeholders while the only real information sat in `todos_note`.
    /// Salvage must keep the note and drop the placeholder instead of
    /// promoting it into an invented task row.
    #[test]
    fn placeholder_items_are_dropped_and_the_note_is_kept() {
        let dirty = r#"[{"todos_note": "承接自审：已完成 6 项，继续剩余 5 项", "content": "placeholder", "id": "x"}]"#;
        let out = sanitize_todo_markdown(dirty);
        assert!(out.contains("承接自审"), "{out}");
        assert!(!out.to_lowercase().contains("placeholder"), "{out}");
        assert_eq!(
            0,
            count_checkbox_lines(&out),
            "a progress note is prose, not a task: {out}"
        );
    }

    /// A model that stringified its argument twice produces an envelope whose
    /// `todos` value is itself an envelope. The first unwrap's gain is not a
    /// better task count (both shells' tail lines score 1) but exposing the
    /// inner shell — so the normaliser iterates to a fixed point instead of
    /// judging each unwrap on immediate improvement. Stopping one layer short
    /// garbles the tail line and silently drops the first task.
    #[test]
    fn double_envelope_is_fully_unwrapped() {
        let dirty = "[{\"todos\": \"[{\\\"todos\\\": \\\"- [x] A\\\\n- [ ] B\\\"}]\"}]";
        let out = sanitize_todo_markdown(dirty);
        assert_eq!(
            "- [x] A\n- [ ] B", out,
            "double envelope not fully unwrapped: {out}"
        );
        assert_eq!(2, count_checkbox_lines(&out));
    }

    /// A nested checklist array one level inside an object envelope — the shape
    /// `extract_todos_field` cannot reach because it only reads string values.
    #[test]
    fn nested_todos_array_is_salvaged() {
        let dirty = r#"[{"todos": [{"content": "A", "status": "done"}, {"content": "B", "status": "pending"}]}]"#;
        let out = sanitize_todo_markdown(dirty);
        assert_eq!("- [x] A\n- [ ] B", out, "{out}");
    }

    // ── XML item fragments ────────────────────────────────────────────────

    /// The shape sitting in 5 of the 266 real `TODO.md` files on this machine
    /// (work-mxwws52v, work-mxmti545, work-mxx3iumv): a model that took the
    /// schema's string branch while still thinking in objects. Before this
    /// salvage existed, every repair path was blind to it — the file reached
    /// disk as one line and the panel reported "未能识别出任何任务行".
    #[test]
    fn xml_items_are_salvaged() {
        let dirty = "<item><content>定位根因：未知厂商档位表兜底只有 low/medium/high</content><status>done</status></item>\
                     <item><content>修复 selectable_codes 兜底为完整五档 ladder</content><status>done</status></item>\
                     <item><content>处理已落盘的 361 个 high 会话（需用户拍板）</content><status>in_progress</status></item>";
        assert_eq!(
            0,
            count_checkbox_lines(dirty),
            "raw XML must parse to nothing"
        );
        let out = sanitize_todo_markdown(dirty);
        assert_eq!(
            "- [x] 定位根因：未知厂商档位表兜底只有 low/medium/high\n\
             - [x] 修复 selectable_codes 兜底为完整五档 ladder\n\
             - [/] 处理已落盘的 361 个 high 会话（需用户拍板）",
            out,
            "{out}"
        );
        assert_eq!(3, count_checkbox_lines(&out));
    }

    /// Two of the five real files are truncated mid-argument (the stream was
    /// cut inside the first `<content>`). What did arrive must still become a
    /// task row instead of an unreadable one-line file.
    #[test]
    fn truncated_xml_argument_still_yields_the_task() {
        let dirty = "<item><content>评审移动端输入框/底栏/图标改动，定位缺陷";
        let out = sanitize_todo_markdown(dirty);
        assert_eq!(
            "- [ ] 评审移动端输入框/底栏/图标改动，定位缺陷", out,
            "{out}"
        );
        assert_eq!(1, count_checkbox_lines(&out));

        // Cut off *before* the opening tag closes. Borrowing the next tag's `>`
        // would slice away `<content>` and silently drop the task — the text
        // that did arrive must survive.
        let cut_in_tag = "<item<content>任务一</content><status>done</status></item>";
        let out = sanitize_todo_markdown(cut_in_tag);
        assert_eq!("- [x] 任务一", out, "{out}");

        // Cut off inside the tag name: nothing usable, and nothing invented.
        assert_eq!("<item", sanitize_todo_markdown("<item"));
        assert_eq!(None, heal_content("<item"));
    }

    /// Tag vocabulary mirrors the JSON path: alternate text/state/group tags,
    /// boolean states, entities, and an unknown state is conservative (pending).
    #[test]
    fn xml_salvage_matches_the_json_vocabulary() {
        let cases = [
            ("<item><task>A</task></item>", "- [ ] A"),
            (
                "<item><title>A</title><state>DONE</state></item>",
                "- [x] A",
            ),
            (
                "<item><content>A</content><checked>true</checked></item>",
                "- [x] A",
            ),
            (
                "<item><content>A</content><done>false</done></item>",
                "- [ ] A",
            ),
            (
                "<item><content>A</content><status>in_progress</status></item>",
                "- [/] A",
            ),
            // Unknown state must never be read as done.
            (
                "<item><content>A</content><status>weird</status></item>",
                "- [ ] A",
            ),
            // Entities are decoded once; an escaped entity stays literal.
            (
                "<item><content>A &amp; B &lt;tag&gt;</content></item>",
                "- [ ] A & B <tag>",
            ),
            (
                "<item><content>A</content><header>组</header></item>",
                "## 组\n- [ ] A",
            ),
            // Text that already carries markers is not double-marked.
            (
                "<item><content>- [x] 已带标记\n- [ ] 未带</content></item>",
                "- [x] 已带标记\n- [ ] 未带",
            ),
            // A wrapper element must not be mistaken for a row.
            (
                "<items><item><content>A</content><status>done</status></item></items>",
                "- [x] A",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(expected, sanitize_todo_markdown(input), "input: {input}");
        }
    }

    /// XML salvage must never invent work: prose that merely mentions the tag,
    /// a placeholder payload, or an item with no text yields nothing, and text
    /// that already parses is left alone.
    #[test]
    fn xml_salvage_refuses_to_invent_tasks() {
        assert_eq!(None, convert_xml_items("今天讨论了 <item> 标签的用法"));
        assert_eq!(
            None,
            convert_xml_items("<item><status>done</status></item>")
        );
        assert_eq!(
            None,
            convert_xml_items("<item><content>placeholder</content></item>")
        );
        assert_eq!(None, convert_xml_items("<item>"));
        // A real checklist is never rewritten by the XML pass.
        let ok = "- [x] A\n- [ ] B";
        assert_eq!(ok, sanitize_todo_markdown(ok));
        // And an XML fragment carrying no task must not heal into one either.
        assert_eq!(None, heal_content("今天讨论了 <item> 标签的用法"));
    }

    /// A model that drops one `</item>` used to lose **every later row**: the
    /// first block ran to the next closer, so the rows in between vanished and
    /// the survivor stole the last row's state. The block must end at the next
    /// row instead.
    #[test]
    fn a_missing_closing_tag_does_not_swallow_later_rows() {
        let dirty =
            "<item><content>A</content><item><content>B</content><status>done</status></item>";
        let out = sanitize_todo_markdown(dirty);
        assert_eq!("- [ ] A\n- [x] B", out, "{out}");
        assert_eq!(2, count_checkbox_lines(&out), "later rows must survive");

        // The same shape with three rows: one closer missing must cost exactly
        // one row's *closer*, never a task.
        let dirty3 = "<item><content>A</content>\
                      <item><content>B</content><status>in_progress</status></item>\
                      <item><content>C</content><status>done</status></item>";
        let out = sanitize_todo_markdown(dirty3);
        assert_eq!("- [ ] A\n- [/] B\n- [x] C", out, "{out}");

        // Task text that merely *mentions* the tag has no closed pair before it
        // and must not be split there — the split is only taken when the block
        // already carries a complete text tag.
        let mentions = "<item><content>修复 <item> 标签解析</content><status>done</status></item>";
        assert_eq!(
            "- [x] 修复 <item> 标签解析",
            sanitize_todo_markdown(mentions)
        );
    }

    /// A stream cut inside a closing tag used to leak the fragment into the task
    /// text (`- [ ] 任务B</cont`) and write it to disk.
    #[test]
    fn a_truncated_closing_tag_never_leaks_into_task_text() {
        let dirty = "<item><content>任务A</content><status>done</status></item>\
                     <item><content>任务B</cont";
        let out = sanitize_todo_markdown(dirty);
        assert_eq!("- [x] 任务A\n- [ ] 任务B", out, "{out}");
        assert!(!out.contains("</cont"), "tag fragment leaked: {out}");

        // A real `<…>` that does close is content and must survive untouched.
        let keeps = "<item><content>修复 <content> 嵌套</content><status>done</status></item>";
        assert_eq!("- [x] 修复 <content> 嵌套", sanitize_todo_markdown(keeps));
    }

    /// Markdown the model wrote *around* the rows is real content: adopting the
    /// XML candidate must not drop a finished task that sat next to it.
    #[test]
    fn markdown_around_xml_rows_is_kept() {
        let dirty = "- [x] 真任务\n<item><content>XML任务</content><status>done</status></item>";
        let out = sanitize_todo_markdown(dirty);
        assert_eq!("- [x] 真任务\n- [x] XML任务", out, "{out}");
        assert_eq!(2, count_checkbox_lines(&out));

        // Prose around the rows is still never promoted into a task.
        let prose = "这是说明文字\n<item><content>A</content></item>";
        let out = sanitize_todo_markdown(prose);
        assert_eq!("- [ ] A", out, "{out}");
    }

    /// A stored XML envelope heals on read, so the panel repairs an old session
    /// the moment the user opens it.
    #[test]
    fn heal_repairs_a_stored_xml_envelope() {
        let dirty = "<item><content>读取源码</content><status>done</status></item>\
                     <item><content>补测试</content><status>pending</status></item>";
        let healed = heal_content(dirty).expect("XML envelope must heal");
        assert_eq!("- [x] 读取源码\n- [ ] 补测试", healed, "{healed}");
        assert_eq!(2, count_checkbox_lines(&healed));
    }

    /// The format contract now names the XML shape at every channel the model
    /// reads — the parameter description, the string branch's own schema field,
    /// the planning guide and the format warning. Asserted by content because a
    /// rewrite that silently drops one of them restores the drift while keeping
    /// plausible prose.
    #[test]
    fn format_contract_forbids_xml_everywhere() {
        assert!(PARAM_TODOS_DESC.contains("<item>"), "{PARAM_TODOS_DESC}");
        assert!(
            PARAM_TODOS_STRING_DESC.contains("<item>") && PARAM_TODOS_STRING_DESC.contains("[x]"),
            "{PARAM_TODOS_STRING_DESC}"
        );
        assert!(PLANNING_GUIDE.contains("XML"), "{PLANNING_GUIDE}");
        assert!(FORMAT_WARN.contains("<item>"), "{FORMAT_WARN}");
        // The warning itself must still never read as a task row.
        for line in FORMAT_WARN.split('\n') {
            assert_eq!(
                0,
                count_checkbox_lines(line),
                "warning read as a task: {line}"
            );
        }
    }

    // ── read-side self-healing ────────────────────────────────────────────

    /// A stored JSON envelope with real items heals into the Markdown the
    /// panel can parse.
    #[test]
    fn heal_repairs_a_stored_json_envelope() {
        let dirty = r#"[{"content": "读取源码", "status": "done"}, {"content": "补测试", "status": "pending"}]"#;
        let healed = heal_content(dirty).expect("envelope must heal");
        assert_eq!(2, count_checkbox_lines(&healed), "{healed}");
    }

    /// A checklist that already parses is owned by the write path: a reader
    /// must never rewrite it.
    #[test]
    fn heal_leaves_a_parseable_checklist_untouched() {
        assert_eq!(None, heal_content("- [x] A\n- [ ] B"));
        assert_eq!(None, heal_content(""));
        assert_eq!(None, heal_content("纯散文，不是清单也不是 JSON"));
        // Single-task-line boundary: the guard is `> 0`, not `> 1`. A reader
        // that rewrote a one-line checklist would fight the write path on
        // every poll of a perfectly valid file.
        assert_eq!(None, heal_content("- [ ] 唯一一项"));
        assert_eq!(None, heal_content("- [x] 唯一一项"));
    }

    /// Garbage must not become a fabricated checklist.
    #[test]
    fn json_conversion_refuses_to_invent_tasks() {
        // Not an array of objects at all.
        assert_eq!(None, convert_json_items("not json"));
        assert_eq!(None, convert_json_items("[1,2,3]"));
        // Objects with no usable text field.
        assert_eq!(None, convert_json_items(r#"[{"id":"1"},{"id":"2"}]"#));
        // Text fields that are numbers/booleans, not strings.
        assert_eq!(None, convert_json_items(r#"[{"content":42,"done":true}]"#));
        // An empty array.
        assert_eq!(None, convert_json_items("[]"));
        // Bare prose strings are NOT promoted into tasks. A model that emits
        // ["junk"] must not get a fabricated checklist line out of it.
        assert_eq!(None, convert_json_items(r#"["junk"]"#));
        assert_eq!(None, convert_json_items(r#"["just prose","more prose"]"#));
        // Nor a number element.
        assert_eq!(None, convert_json_items("[42]"));
    }

    /// A string-array checklist whose lines are already Markdown is kept as-is —
    /// the real `work-mtojtak3` shape, whose file was a JSON array of Markdown
    /// lines and parsed to 0 tasks before this branch existed.
    #[test]
    fn json_string_array_of_markdown_lines_is_kept() {
        // Plain escaped string rather than a raw one: the payload contains
        // `["## `, and that `"##` sequence closes an r##"..."## raw string.
        let input = "[\"## 组\", \"- [x] done one\", \"- [ ] todo two\"]";
        assert_eq!(
            "## 组\n- [x] done one\n- [ ] todo two",
            convert_json_items(input).unwrap()
        );
        assert_eq!(2, count_checkbox_lines(&sanitize_todo_markdown(input)));
    }

    /// One stray non-object element must not discard the rest of the list.
    #[test]
    fn json_conversion_skips_stray_elements() {
        let out = convert_json_items(r#"[{"content":"A"},"junk",{"content":"B"}]"#).unwrap();
        assert_eq!("- [ ] A\n- [ ] B", out);
    }

    // ── conservatism: good input survives untouched ──────────────────────────

    #[test]
    fn keeps_normal_list_untouched() {
        let ok = "## 方案C 修复\n- [x] 已完成\n- [/] 进行中\n- [ ] 待办\n";
        assert_eq!(ok.trim(), sanitize_todo_markdown(ok));
    }

    #[test]
    fn keeps_literal_newline_inside_task_text() {
        let ok = "## 组\n- [ ] 说明字面 \\n 的用法\n- [x] 完成";
        assert_eq!(ok, sanitize_todo_markdown(ok));
    }

    #[test]
    fn keeps_unrepairable_text_as_is() {
        let junk = "这完全不是一份任务清单";
        assert_eq!(junk, sanitize_todo_markdown(junk));
    }

    #[test]
    fn handles_blank_input() {
        assert_eq!("", sanitize_todo_markdown(""));
        assert_eq!("", sanitize_todo_markdown("   \n  "));
    }

    #[test]
    fn checkbox_rule_is_strict() {
        assert_eq!(0, count_checkbox_lines("- [z] 非法状态符"));
        assert_eq!(0, count_checkbox_lines("-[] 缺少空格"));
        assert_eq!(0, count_checkbox_lines("普通列表项 - [x] 不在行首"));
        assert_eq!(
            4,
            count_checkbox_lines("- [x] a\n- [X] b\n- [/] c\n- [ ] d")
        );
    }

    /// Pins the documented divergence from the `/web/chat/todos` regex, which
    /// requires whitespace and text after `]` and therefore sees 0 here.
    #[test]
    fn strict_rule_accepts_a_missing_space_before_the_text() {
        assert_eq!(1, count_checkbox_lines("- [x]A"));
    }

    /// A checkbox with no text is counted by the strict rule yet invisible to the
    /// panel, so the write path drops it instead of letting it reach disk. Rows
    /// whose text simply lacks the leading space stay: the strict rule owns them.
    #[test]
    fn textless_rows_are_dropped_and_everything_else_is_kept_verbatim() {
        assert_eq!(drop_textless_items("- [x]"), (String::new(), 1));
        assert_eq!(
            drop_textless_items("- [ ] real\n- [x]\n- [ ]  \n## Group\n- [/] next\n"),
            ("- [ ] real\n## Group\n- [/] next\n".to_string(), 2)
        );
        assert_eq!(drop_textless_items("- [x]A"), ("- [x]A".to_string(), 0));
        assert_eq!(drop_textless_items(""), (String::new(), 0));
    }

    // ── footer branches: the run-length bug lives here ───────────────────────

    #[test]
    fn empty_tally_does_not_instruct_the_model_to_continue() {
        let f = progress_footer(&measure("完全不是清单"), false);
        assert!(f.contains("total: 0"), "{f}");
        assert!(!f.contains("[Continue]"), "unsatisfiable push: {f}");
        assert!(!f.contains("[Done]"), "nothing was finished either: {f}");
    }

    #[test]
    fn footer_names_the_first_unfinished_item() {
        let f = progress_footer(&measure("- [x] A\n- [ ] 修复缺陷\n- [ ] B"), false);
        assert!(f.contains("[Next] 修复缺陷"), "{f}");
        assert!(f.contains("[Continue] 2 item(s) still unfinished"), "{f}");
    }

    #[test]
    fn footer_truncates_a_long_task_text() {
        let long = "x".repeat(120);
        let f = progress_footer(&measure(&format!("- [ ] {}", long)), false);
        assert!(f.contains(&"x".repeat(80)), "{f}");
        assert!(f.contains("..."), "{f}");
        assert!(!f.contains(&"x".repeat(81)), "{f}");
    }

    #[test]
    fn footer_warns_about_in_progress_leftovers() {
        // 契约 §3.3：恢复语境（resume_hint=true）才注入 [Hint] 行。
        let f = progress_footer(&measure("- [/] A"), true);
        assert!(f.contains("[Hint] 1 item(s) are marked"), "{f}");
    }

    /// 契约 §3.3：常规 run（resume_hint=false）的 footer 不带恢复 [Hint] 行——
    /// `[/]` 是模型自己刚标的进行中项，「可能是上次中断遗留」是噪声。
    #[test]
    fn footer_omits_resume_hint_on_normal_runs() {
        let f = progress_footer(&measure("- [/] A\n- [ ] B"), false);
        assert!(
            !f.contains("[Hint]"),
            "normal run must not nag about leftovers: {f}"
        );
        // 其余 footer 行不受影响。
        assert!(f.contains("[Progress]"), "{f}");
        assert!(f.contains("[Continue]"), "{f}");
        assert!(f.contains("[Next]"), "{f}");
    }

    /// 契约 §3.3 源码级守护：恢复标记必须真的从 run_react_session 的
    /// abnormal-exit 校准分支传到 ToolContext（纯函数测试全绿但调用点漏接
    /// 是本仓库踩过的坑）。校准只发给「没有新目标的续跑」（`/continue`、磁盘
    /// 挂起恢复）：同会话里的一条新用户消息是新任务，不能继承旧清单的校准，
    /// 两种情况都要消费掉一次性标记。
    #[test]
    fn resume_hint_is_wired_from_the_calibration_branch() {
        let server_src = include_str!("server/mod.rs");
        let norm: String = server_src.split_whitespace().collect();
        assert!(
            norm.contains("letwas_interrupted=session_ctx.interrupted.unwrap_or(false)"),
            "run_react_session must still read the one-shot interrupted flag"
        );
        assert!(
            norm.contains("letresume_calibration=was_interrupted&&input.trim().is_empty()"),
            "calibration must require the interrupted flag and no fresh user goal"
        );
        let react_src = include_str!("react/mod.rs");
        let norm2: String = react_src.split_whitespace().collect();
        assert!(
            norm2.contains("resume_calibration:config.resume_calibration"),
            "the loop must thread resume_calibration into ToolContext"
        );
    }

    #[test]
    fn all_done_grants_permission_to_wrap_up() {
        let f = progress_footer(&measure("- [x] A\n- [X] B"), false);
        assert!(f.contains("[Done] Every item is [x]"), "{f}");
        assert!(!f.contains("[Continue]"), "{f}");
    }

    #[test]
    fn format_warning_is_never_mistaken_for_a_task_line() {
        for line in FORMAT_WARN.split('\n') {
            assert_eq!(
                0,
                count_checkbox_lines(line),
                "warning read as a task: {line}"
            );
        }
    }

    // ── resume calibration ───────────────────────────────────────────────────

    #[test]
    fn calibration_is_skipped_when_nothing_is_open() {
        assert!(build_resume_calibration("- [x] A\n- [x] B").is_none());
        assert!(build_resume_calibration("").is_none());
    }

    #[test]
    fn calibration_carries_the_snapshot_and_forbids_redoing() {
        let c = build_resume_calibration("- [x] A\n- [ ] B").unwrap();
        assert!(c.contains("<todo_snapshot>"), "{c}");
        assert!(c.contains("- [ ] B"), "{c}");
        assert!(c.contains("Never blindly repeat steps"), "{c}");
    }

    // ── line parsing ─────────────────────────────────────────────────────────

    #[test]
    fn checkbox_of_strips_only_the_marker() {
        assert_eq!(Some(('x', "修复缺陷J")), checkbox_of("- [x]   修复缺陷J"));
        assert_eq!(Some((' ', "A")), checkbox_of("- [ ] A"));
        assert_eq!(Some(('/', "B")), checkbox_of("- [/] B"));
        assert_eq!(Some(('x', "C")), checkbox_of("- [X] C"));
        assert_eq!(None, checkbox_of("- [z] bad status char"));
        assert_eq!(None, checkbox_of("- [] A"));
        assert_eq!(None, checkbox_of("* [ ] A"));
        // A non-breaking space in the status slot: Java rejects it in its
        // switch, Rust because byte 4 is no longer ']'. Different route, same
        // verdict — recorded so a future attempt to unify the two parsers does
        // not read it as a divergence.
        assert_eq!(None, checkbox_of("- [\u{00A0}] A"));
        assert!(!is_checkbox_line("\u{1F600}"));
    }

    #[test]
    fn measure_reports_each_state_and_the_first_open_item() {
        let p = measure("- [ ] a\n- [/] b\n- [x] c\n- [X] d\n## 组\nrandom prose");
        assert_eq!(4, p.total);
        assert_eq!(1, p.pending);
        assert_eq!(1, p.in_progress);
        assert_eq!(2, p.done);
        assert_eq!(Some("a".to_string()), p.first_unfinished);
    }

    // ── JSON escape handling ─────────────────────────────────────────────────

    // ── planning guide: the contract's only channel to the model ─────────────

    /// The guide states the checkbox contract, so its own numbering has to be
    /// correct: a skipped or repeated number reads as a deliberate omission and
    /// the model starts treating the rules as interchangeable. `PLANNING_GUIDE`
    /// shipped as `1,2,3,4,5,7,7`, and nothing failed — that gap is the reason
    /// this is asserted rather than eyeballed.
    #[test]
    fn planning_guide_is_numbered_consecutively() {
        fn numbers(guide: &str) -> Vec<usize> {
            guide
                .lines()
                .filter_map(|line| {
                    let t = line.trim_start();
                    // Leading ASCII digits only, so the byte slice below cannot
                    // split a multi-byte character.
                    let digits: String = t.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if digits.is_empty() || !t[digits.len()..].starts_with(". ") {
                        return None;
                    }
                    digits.parse().ok()
                })
                .collect()
        }
        let got = numbers(PLANNING_GUIDE);
        let want: Vec<usize> = (1..=got.len()).collect();
        assert_eq!(want, got, "guide numbering is not consecutive");
        assert_eq!(5, got.len(), "guide lost or gained rules: {got:?}");
    }

    /// The guide must carry the three things the defect actually needed: the
    /// checkbox syntax, the ban on a JSON envelope, and the instruction to read
    /// the list before resuming. Asserted by content because a rewrite that
    /// silently drops one of them restores the original bug while keeping
    /// plausible prose.
    #[test]
    fn guide_carries_the_rules_that_were_being_broken() {
        let guide = PLANNING_GUIDE;
        assert!(guide.contains("[/]"), "lost the in-progress marker");
        assert!(guide.contains("[ ]"), "lost the pending marker");
        assert!(guide.contains("[x]"), "lost the done marker");
        assert!(
            guide.contains("JSON") || guide.contains("json"),
            "no longer forbids the envelope form"
        );
        assert!(
            guide.contains("todoread"),
            "no longer tells the model to read before acting"
        );
        // 契约 §3.1 重写后不再单列 [Format Warning] 规则（格式契约并入第 1 条），
        // 改为守护「禁止占位符/字面换行」这一格式纪律仍在。
        assert!(
            guide.contains("placeholder"),
            "no longer forbids placeholder items"
        );
    }

    /// 契约 §3.1 / §7：指南长度上限 <1400 字符（原 ~904 tokens 的精简目标）。
    /// 超长指南挤占每轮上下文，且规则越多模型越容易挑着执行。
    #[test]
    fn planning_guide_is_within_the_length_budget() {
        let len = PLANNING_GUIDE.chars().count();
        assert!(len < 1400, "planning guide too long: {len} chars");
        // 五条规则齐全（重写不能丢规则）。
        assert!(
            PLANNING_GUIDE.contains("record as you go"),
            "lost the record-as-you-go rule"
        );
        assert!(
            PLANNING_GUIDE.contains("Resume calibration"),
            "lost the resume-calibration rule"
        );
        assert!(
            PLANNING_GUIDE.contains("Finish criteria"),
            "lost the finish-criteria rule"
        );
    }

    #[test]
    fn unescape_keeps_unknown_escapes_verbatim() {
        assert_eq!("\\q", unescape_json_string("\\q"));
        assert_eq!("\\", unescape_json_string("\\"), "trailing backslash kept");
        assert_eq!("\\uZZZZ", unescape_json_string("\\uZZZZ"));
        assert_eq!("\\u4e2", unescape_json_string("\\u4e2"), "short \\u kept");
        assert_eq!(
            "a\nb\t\"c\\d/e",
            unescape_json_string("a\\nb\\t\\\"c\\\\d\\/e")
        );
    }

    // ── dead-loop adversarial corpus ────────────────────────────────────────
    //
    // The todo chain sits on the agent loop's spine: every reader that heals,
    // every writer that normalises, and every poll that writes back must be a
    // *contraction* — apply it twice and the second application is a no-op — or
    // a session can oscillate between two representations forever (panel heals
    // → model rewrites → panel heals again). These cases pin the contraction.

    /// Shapes a real session can hold on disk or receive as an argument.
    fn adversarial_corpus() -> Vec<&'static str> {
        vec![
            // the screenshot envelope: note + placeholder item
            r#"[{"todos_note": "承接自审：已完成 6 项，继续剩余 5 项", "content": "placeholder", "id": "x"}]"#,
            // real items in an array envelope
            r#"[{"content": "读取源码", "status": "done"}, {"content": "补测试", "status": "pending"}]"#,
            // string envelope with literal newlines
            "[{\"todos\": \"- [x] 现场取证\\n- [ ] 代码取证\"}]",
            // string envelope with real newlines
            "[{\"todos\": \"- [x] A\n- [ ] B\"}]",
            // bare collapsed list, no envelope
            "- [x] A\\n- [ ] B",
            // prose a human wrote (must never be rewritten)
            "纯散文，不是清单也不是 JSON",
            // empty and whitespace
            "",
            "   \n  ",
            // CRLF checklist
            "- [x] A\r\n- [ ] B\r\n",
            // tasks hidden inside the note with literal newlines
            r#"[{"todos_note": "- [ ] 真任务一\\n- [ ] 真任务二", "content": "placeholder"}]"#,
            // nested checklist array
            r#"[{"todos": [{"content": "A", "status": "done"}]}]"#,
            // garbage that must not become tasks
            r#"["junk", "more junk"]"#,
            "[1,2,3]",
            // XML item fragments — the real files on disk (work-mxwws52v etc.)
            "<item><content>定位根因</content><status>done</status></item><item><content>修复档位表</content><status>in_progress</status></item>",
            // … truncated mid-item, which is what two of the real files look like
            "<item><content>评审移动端输入框/底栏/图标改动，定位缺陷",
            // … with a group heading and an entity-escaped text
            "<item><content>A &amp; B</content><header>组</header><status>pending</status></item>",
            // a wrapper element must not be mistaken for a row
            "<items><item><content>A</content><status>done</status></item></items>",
            // prose that merely mentions the tag must not become a task
            "今天讨论了 <item> 标签的用法",
        ]
    }

    /// The panel heals on every poll and `todoread` heals on every read: the
    /// healed bytes must be a fixed point of `heal_content`, otherwise each poll
    /// rewrites the file again and the panel/model/disk never agree.
    #[test]
    fn heal_is_a_contraction_on_the_adversarial_corpus() {
        for raw in adversarial_corpus() {
            let Some(healed) = heal_content(raw) else {
                continue;
            };
            // The endpoint/todoread write `healed + "\n"`; the next poll reads
            // exactly that. A second heal must be a no-op.
            let body = format!("{}\n", healed);
            assert_eq!(
                None,
                heal_content(&body),
                "heal not idempotent (poll would rewrite forever): {raw}"
            );
            assert_eq!(
                None,
                heal_content(&healed),
                "heal not idempotent without trailing newline: {raw}"
            );
        }
    }

    /// Cross-writer oscillation guard: the model may feed a healed checklist
    /// back through `todowrite` verbatim (the calibration snapshot invites
    /// exactly that). `sanitize` must then be the identity, or the file would
    /// flip between two representations on every write/read cycle.
    #[test]
    fn sanitize_is_the_identity_on_every_healed_output() {
        for raw in adversarial_corpus() {
            let Some(healed) = heal_content(raw) else {
                continue;
            };
            assert_eq!(
                healed,
                sanitize_todo_markdown(&healed),
                "sanitize moves a healed checklist (write/read oscillation): {raw}"
            );
        }
    }

    /// `sanitize` itself must be a fixed point: the tool result the model sees
    /// is `sanitize(arg)`, and a model that echoes its own previous argument
    /// back (a common retry behaviour) must not get a different file each time.
    #[test]
    fn sanitize_is_idempotent_on_the_adversarial_corpus() {
        for raw in adversarial_corpus() {
            let once = sanitize_todo_markdown(raw);
            let twice = sanitize_todo_markdown(&once);
            assert_eq!(once, twice, "sanitize not idempotent: {raw}");
        }
    }

    /// A model can emit arbitrarily deep JSON. The parser must terminate
    /// (serde caps recursion) instead of blowing the stack inside a tool call.
    /// Array nesting grows linearly; string-escaping nesting would double the
    /// payload per level and is not what models emit.
    #[test]
    fn deeply_nested_envelopes_terminate() {
        // Deeper than serde_json's recursion limit: parsing must fail cleanly.
        let mut deep = String::from("[{\"content\": \"A\"}]");
        for _ in 0..300 {
            deep = format!("[{{\"todos\": {}}}]", deep);
        }
        // Must return, whatever the verdict; a hang or panic here is a DoS on
        // the agent loop.
        let _ = sanitize_todo_markdown(&deep);
        let _ = heal_content(&deep);

        // Under serde_json's recursion limit (128; each wrapper level costs an
        // array AND an object level, so 50 wrappers = 100): the nested-array
        // recursion in `convert_json_value` runs for real and must terminate
        // with the innermost task kept.
        let mut shallow = String::from("[{\"content\": \"A\", \"status\": \"done\"}]");
        for _ in 0..50 {
            shallow = format!("[{{\"todos\": {}}}]", shallow);
        }
        let out = sanitize_todo_markdown(&shallow);
        assert!(out.contains("- [x] A"), "{out}");

        // Past the limit serde_json refuses the document outright; salvage then
        // degrades to the original bytes. That is a graceful stop, not a hang —
        // and `heal_content` must agree (healed == trimmed → None) so no reader
        // rewrites the file on every poll.
        assert_eq!(
            None,
            heal_content(&deep),
            "over-limit input must not oscillate"
        );
    }

    /// An unclosed quote after `"todos":` must not spin the byte scanner: the
    /// scan is a single forward pass and returns None at end of input.
    #[test]
    fn unclosed_quote_after_todos_key_terminates() {
        let pathological = format!("{{\"todos\": \"{}", "x".repeat(200_000));
        assert_eq!(None, extract_todos_field(&pathological));
        assert_eq!(pathological, sanitize_todo_markdown(&pathological));
    }

    #[test]
    fn extract_todos_field_needs_a_string_value() {
        assert_eq!(None, extract_todos_field("[{\"status\": \"done\"}]"));
        assert_eq!(None, extract_todos_field("{\"todos\": 123}"));
        assert_eq!(None, extract_todos_field("{\"todos\": \"never closed"));
        assert_eq!(
            Some("abc".to_string()),
            extract_todos_field("{\"todos\":\"abc\"}")
        );
    }
}
