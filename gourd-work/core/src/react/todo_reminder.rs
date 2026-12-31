//! Advisory checklist nudges for a single ReAct run.

use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::llm::{ChatMessage, ToolDefinition};

const RESUME_STATE_PREFIX: &str = "[GWork Internal Todo Reminder State v1] ";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct ResumeState {
    #[serde(default)]
    create_reminders: u32,
    /// v1 snapshots stored a single "already nudged" flag instead of a count.
    #[serde(default)]
    create_reminded: bool,
    completed_here: bool,
    current_run_checklist: bool,
    work_rounds: u32,
    turns_since_write: u32,
    turns_since_stale_check: u32,
    stale_reminders: u32,
    #[serde(default)]
    evidence_tools: BTreeSet<String>,
    #[serde(default)]
    mutated: bool,
}

const WORK_ROUNDS_BEFORE_CREATE_CHECK: u32 = 3;
/// A run that has only ever used one read-only tool is not yet a multi-stage
/// task — three `read`s and an answer is an ordinary question — so it gets a
/// longer runway before the first nudge.
const WORK_ROUNDS_BEFORE_CREATE_CHECK_SIMPLE: u32 = 6;
/// Extra work rounds between consecutive nudges. Advisory only: a model that
/// genuinely does not need a checklist must be able to ignore all of them, so
/// the chain stops after [`MAX_CREATE_REMINDERS`] instead of repeating forever.
const CREATE_ESCALATION_GAPS: [u32; 2] = [8, 16];
const MAX_CREATE_REMINDERS: u32 = 3;
const MAX_TRACKED_EVIDENCE_TOOLS: usize = 8;
const MUTATING_TOOLS: [&str; 2] = ["write", "edit"];
const STALE_TURNS_SINCE_WRITE: u32 = 10;
const STALE_TURNS_BETWEEN_CHECKS: u32 = 10;
const MAX_STALE_REMINDERS: u32 = 3;

pub(super) const CREATE_REMINDER: &str = "[System Notice: Planning Reminder] If this is a complex or multi-stage task, create a short, valid checklist with todowrite now, then continue the actual work. For simple questions or single-step tasks, continue without a checklist.";

fn create_reminder_text(nth: u32) -> String {
    if nth <= 1 {
        return CREATE_REMINDER.to_owned();
    }
    format!(
        "{CREATE_REMINDER} (Reminder {nth} of {MAX_CREATE_REMINDERS}: if this task really is a simple question, ignore this and finish.)"
    )
}

pub(super) struct TodoReminders {
    path: PathBuf,
    create_reminders: u32,
    completed_here: bool,
    /// Disk state is current only after a successful write, or explicit resume calibration.
    current_run_checklist: bool,
    work_rounds: u32,
    round_has_work: bool,
    turns_since_write: u32,
    turns_since_stale_check: u32,
    stale_reminders: u32,
    /// Distinct evidence tools seen this run — the complexity signal that decides
    /// how soon the first nudge is due.
    evidence_tools: BTreeSet<String>,
    /// Whether the run has already changed something (a successful write/edit).
    mutated: bool,
}

impl TodoReminders {
    pub(super) fn for_session(
        subagent_depth: u32,
        session_dir: Option<&Path>,
        tool_defs: &[ToolDefinition],
        resume_calibration: bool,
    ) -> Option<Self> {
        let dir = session_dir?;
        if subagent_depth != 0 || !tool_defs.iter().any(|def| def.function.name == "todowrite") {
            return None;
        }
        Some(Self {
            path: dir.join(crate::session::TODO_FILE_NAME),
            create_reminders: 0,
            completed_here: false,
            current_run_checklist: resume_calibration,
            work_rounds: 0,
            round_has_work: false,
            turns_since_write: 0,
            turns_since_stale_check: 0,
            stale_reminders: 0,
            evidence_tools: BTreeSet::new(),
            mutated: false,
        })
    }

    /// Keep the snapshot in the persisted suspension transcript, not on the wire.
    /// Put it immediately before the suspended tool-call group so restoring/removing
    /// it cannot break provider-required assistant/tool-result adjacency.
    pub(super) fn save_for_suspend(&self, messages: &mut Vec<ChatMessage>) {
        let snapshot = ResumeState {
            create_reminders: self.create_reminders,
            create_reminded: false,
            completed_here: self.completed_here,
            current_run_checklist: self.current_run_checklist,
            work_rounds: self
                .work_rounds
                .saturating_add(u32::from(self.round_has_work)),
            turns_since_write: self.turns_since_write,
            turns_since_stale_check: self.turns_since_stale_check,
            stale_reminders: self.stale_reminders,
            evidence_tools: self.evidence_tools.clone(),
            mutated: self.mutated,
        };
        // Same "pending group" predicate as `repair_tool_pairing_except_in_last_group`:
        // an assistant message carrying an empty tool-call list is not a group.
        if let (Some(index), Ok(value)) = (
            messages
                .iter()
                .rposition(|m| m.tool_calls.as_ref().is_some_and(|calls| !calls.is_empty())),
            serde_json::to_string(&snapshot),
        ) {
            messages.insert(
                index,
                ChatMessage::system(format!("{RESUME_STATE_PREFIX}{value}")),
            );
        }
    }

    /// Remove **every** marker the suspension transcript carries and restore the
    /// newest parseable one.
    ///
    /// A marker is an internal snapshot, never conversation content, so it must
    /// not reach a provider no matter where it sits: looking only at the slot
    /// before the pending group leaked a raw JSON system message into the
    /// request whenever the transcript was not exactly as `save_for_suspend`
    /// left it. Removal is safe anywhere — the marker is a `system` message, so
    /// deleting it cannot split an assistant tool call from its results.
    pub(super) fn restore_from_suspend(
        reminders: Option<&mut Self>,
        messages: &mut Vec<ChatMessage>,
    ) {
        let mut restored: Option<ResumeState> = None;
        let mut unparseable = false;
        let mut index = 0;
        while index < messages.len() {
            if messages[index].role != crate::llm::Role::System {
                index += 1;
                continue;
            }
            let text = messages[index].content_text();
            let Some(value) = text.strip_prefix(RESUME_STATE_PREFIX) else {
                index += 1;
                continue;
            };
            messages.remove(index);
            match serde_json::from_str::<ResumeState>(value) {
                Ok(state) => restored = Some(state),
                Err(error) => {
                    unparseable = true;
                    tracing::warn!(
                        %error,
                        "todo reminder resume marker is unparseable; removed it and will not nudge again in this run"
                    );
                }
            }
        }

        let Some(r) = reminders else { return };
        match restored {
            Some(state) => {
                r.create_reminders = state.create_reminders.max(u32::from(state.create_reminded));
                r.completed_here = state.completed_here;
                // Resume calibration is an explicit "this run continues the
                // suspended work" signal. The snapshot can predate it, so it may
                // only ever turn the flag on — never back off.
                r.current_run_checklist |= state.current_run_checklist;
                r.work_rounds = state.work_rounds;
                r.turns_since_write = state.turns_since_write;
                r.turns_since_stale_check = state.turns_since_stale_check;
                r.stale_reminders = state.stale_reminders;
                r.evidence_tools = state.evidence_tools;
                r.mutated = state.mutated;
            }
            // Unknown state: a second create reminder could duplicate one the
            // model already saw, so stay silent instead of guessing.
            None if unparseable => r.create_reminders = MAX_CREATE_REMINDERS,
            None => {}
        }
    }

    pub(super) fn start_batch(&mut self) {
        self.turns_since_write = self.turns_since_write.saturating_add(1);
        self.turns_since_stale_check = self.turns_since_stale_check.saturating_add(1);
        self.round_has_work = false;
    }

    pub(super) fn observe_result(&mut self, name: &str, is_error: bool) {
        if is_error {
            return;
        }
        if name == "todowrite" {
            // The tool can report success even when the file has no tracked rows.
            // Check immediately, so a later call in the batch cannot take credit.
            if let Ok(raw) = std::fs::read_to_string(&self.path) {
                let p = crate::todo::measure(&raw);
                if p.total > 0 {
                    self.current_run_checklist = true;
                    self.turns_since_write = 0;
                    // A new write ends the staleness episode, so its reminder
                    // budget starts over (the cap is per episode, not per run).
                    self.stale_reminders = 0;
                    self.work_rounds = 0;
                    self.completed_here = p.done == p.total;
                }
            }
        } else if name != "await_tasks"
            && name != "bash_output"
            && !super::NON_EVIDENCE_TOOLS.contains(&name)
        {
            // Waiting/collecting is not a new round of work: polling a
            // background task (`await_tasks` / `bash_output`) proves nothing was
            // done. Multiple results in one batch still count as one round,
            // regardless of their duration.
            self.round_has_work = true;
            if self.evidence_tools.len() < MAX_TRACKED_EVIDENCE_TOOLS {
                self.evidence_tools.insert(name.to_string());
            }
            if MUTATING_TOOLS.contains(&name) {
                self.mutated = true;
            }
        }
    }

    /// Work rounds that must pass before the next nudge is due.
    ///
    /// The first nudge waits for a complexity signal (two different evidence
    /// tools, or a change already made) so an ordinary "read one file, answer"
    /// question is not nagged; later nudges escalate with wider gaps and then
    /// stop for good.
    fn next_create_threshold(&self) -> u32 {
        match self.create_reminders {
            0 if self.evidence_tools.len() >= 2 || self.mutated => WORK_ROUNDS_BEFORE_CREATE_CHECK,
            0 => WORK_ROUNDS_BEFORE_CREATE_CHECK_SIMPLE,
            n => CREATE_ESCALATION_GAPS
                .get(n as usize - 1)
                .copied()
                .unwrap_or(u32::MAX),
        }
    }

    pub(super) fn finish_batch(&mut self) -> Option<String> {
        if self.round_has_work {
            self.work_rounds = self.work_rounds.saturating_add(1);
        }
        let check_create = self.create_reminders < MAX_CREATE_REMINDERS
            && self.work_rounds >= self.next_create_threshold();
        let check_stale = self.current_run_checklist
            && self.turns_since_write >= STALE_TURNS_SINCE_WRITE
            && self.turns_since_stale_check >= STALE_TURNS_BETWEEN_CHECKS
            && self.stale_reminders < MAX_STALE_REMINDERS;
        if !check_create && !check_stale {
            return None;
        }
        // Space out unsuccessful probes as well as actual reminders.
        if check_create {
            self.work_rounds = 0;
        }
        if check_stale {
            self.turns_since_stale_check = 0;
        }
        match std::fs::read_to_string(&self.path) {
            Ok(raw) if self.current_run_checklist => {
                let p = crate::todo::measure(&raw);
                if p.done < p.total {
                    if check_stale {
                        self.stale_reminders += 1;
                        return Some(crate::todo::stale_reminder(&raw));
                    }
                    return None; // An open list can be resumed, even if written earlier.
                }
                if p.total > 0 && self.completed_here {
                    return None;
                }
            }
            Ok(_) => {} // A prior task's list is not this run's intent.
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(_) => return None, // Unreadable is not the same as missing.
        }
        if check_create {
            self.create_reminders = self.create_reminders.saturating_add(1);
            return Some(create_reminder_text(self.create_reminders));
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Session(PathBuf);

    impl Session {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("todo-reminder-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }

        fn reminders(&self) -> TodoReminders {
            TodoReminders::for_session(0, Some(&self.0), &[todo_def()], false).unwrap()
        }

        fn write(&self, text: &str) {
            std::fs::write(self.0.join(crate::session::TODO_FILE_NAME), text).unwrap();
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn todo_def() -> ToolDefinition {
        ToolDefinition::new("todowrite", "", serde_json::json!({}))
    }

    fn batch(r: &mut TodoReminders, results: &[(&str, bool)]) -> Option<String> {
        r.start_batch();
        for &(name, is_error) in results {
            r.observe_result(name, is_error);
        }
        r.finish_batch()
    }

    /// One work batch that already shows a complexity signal (two different
    /// evidence tools), so the first nudge is due after three rounds.
    const WORK: &[(&str, bool)] = &[("read", false), ("grep", false)];

    #[test]
    fn a_single_tool_run_is_not_nudged_until_it_is_long() {
        let session = Session::new();
        let mut r = session.reminders();
        let read_only: &[(&str, bool)] = &[("read", false)];
        // Three reads and an answer is an ordinary question, not a multi-stage
        // task: the first nudge waits for a complexity signal.
        for _ in 0..5 {
            assert_eq!(batch(&mut r, read_only), None);
        }
        assert_eq!(batch(&mut r, read_only).as_deref(), Some(CREATE_REMINDER));
    }

    fn pending_call() -> crate::llm::ToolCall {
        crate::llm::ToolCall {
            id: "call-pending".into(),
            call_type: "function".into(),
            thought_signature: None,
            function: crate::llm::FunctionCall {
                name: "ask_user".into(),
                arguments: "{}".into(),
            },
        }
    }

    #[test]
    fn todo_creation_escalates_after_work_and_then_stays_silent() {
        let session = Session::new();
        let mut r = session.reminders();
        let bookkeeping = &[
            ("todoread", false),
            ("todowrite", true),
            ("complete_task", true),
            ("recall_history", false),
            ("await_tasks", false),
            ("bash_output", false),
            ("read", true),
        ];
        for _ in 0..12 {
            assert_eq!(batch(&mut r, bookkeeping), None);
        }
        assert_eq!(
            batch(&mut r, &[("read", false), ("grep", false), ("bash", false)]),
            None
        );
        assert_eq!(batch(&mut r, WORK), None);
        assert_eq!(batch(&mut r, WORK).as_deref(), Some(CREATE_REMINDER));
        // A model that ignores the nudge is reminded again after a wider gap,
        // and the chain stops for good after the third time.
        for turn in 1..=40 {
            assert_eq!(
                batch(&mut r, WORK).is_some(),
                matches!(turn, 8 | 24),
                "turn {turn}"
            );
        }
        // A run resumed from the suspension snapshot keeps the count.
        let mut messages = vec![ChatMessage::assistant_with_tools(vec![pending_call()])];
        r.save_for_suspend(&mut messages);
        let mut resumed = session.reminders();
        TodoReminders::restore_from_suspend(Some(&mut resumed), &mut messages);
        for _ in 0..6 {
            assert_eq!(batch(&mut resumed, WORK), None);
        }
    }

    #[test]
    fn todo_staleness_is_reset_only_by_successful_valid_write() {
        let session = Session::new();
        let mut r = TodoReminders::for_session(0, Some(&session.0), &[todo_def()], true).unwrap();
        session.write("- [ ] verify it\n");
        for _ in 0..9 {
            assert_eq!(batch(&mut r, WORK), None);
        }
        let stale = batch(&mut r, &[("todowrite", true)]).unwrap();
        assert!(stale.contains("Current checklist:\n- [ ] verify it"));
        session.write("not a checklist\n");
        assert_eq!(batch(&mut r, &[("todowrite", false)]), None);
        assert_eq!((r.turns_since_write, r.stale_reminders), (11, 1));
        session.write("- [/] verify it\n");
        assert_eq!(batch(&mut r, &[("todowrite", false)]), None);
        assert_eq!((r.turns_since_write, r.stale_reminders), (0, 0));
        for turn in 1..=32 {
            assert_eq!(batch(&mut r, WORK).is_some(), matches!(turn, 10 | 20 | 30));
        }
    }

    #[test]
    fn todo_historical_completion_does_not_mask_missing_current_checklist() {
        let session = Session::new();
        session.write("- [x] old task\n");
        let mut historical = session.reminders();
        assert_eq!(batch(&mut historical, WORK), None);
        assert_eq!(batch(&mut historical, WORK), None);
        assert_eq!(
            batch(&mut historical, WORK).as_deref(),
            Some(CREATE_REMINDER)
        );

        let mut current = session.reminders();
        assert_eq!(batch(&mut current, WORK), None);
        assert_eq!(batch(&mut current, WORK), None);
        session.write("- [x] current task\n");
        assert_eq!(
            batch(&mut current, &[("todowrite", false), ("read", false)]),
            None
        );
        for _ in 0..12 {
            assert_eq!(batch(&mut current, WORK), None);
        }
    }

    #[test]
    fn old_open_checklist_is_not_current() {
        let session = Session::new();
        session.write("- [ ] old work\n");
        let mut r = session.reminders();
        for turn in 1..=32 {
            assert_eq!(
                batch(&mut r, WORK).is_some(),
                matches!(turn, 3 | 11 | 27),
                "turn {turn}"
            );
        }
        let mut r = TodoReminders::for_session(0, Some(&session.0), &[todo_def()], true).unwrap();
        for _ in 0..9 {
            assert_eq!(batch(&mut r, WORK), None);
        }
        assert!(batch(&mut r, WORK).unwrap().contains("old work"));
    }

    #[test]
    fn todo_reminders_require_a_callable_session_tool_and_readable_storage() {
        let session = Session::new();
        let defs = &[todo_def()];
        assert!(TodoReminders::for_session(0, None, defs, false).is_none());
        assert!(TodoReminders::for_session(1, Some(&session.0), defs, false).is_none());
        assert!(TodoReminders::for_session(0, Some(&session.0), &[], false).is_none());
        std::fs::create_dir(session.0.join(crate::session::TODO_FILE_NAME)).unwrap();
        let mut r = session.reminders();
        for _ in 0..12 {
            assert_eq!(batch(&mut r, WORK), None);
        }
    }

    #[test]
    fn suspended_state_round_trips_without_breaking_tool_pairing() {
        let session = Session::new();
        let mut r = session.reminders();
        assert_eq!(batch(&mut r, WORK), None);
        assert_eq!(batch(&mut r, WORK), None);
        // The pending question starts a third tool batch in this run.
        r.start_batch();
        let mut messages = vec![ChatMessage::assistant_with_tools(vec![pending_call()])];
        r.save_for_suspend(&mut messages);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, crate::llm::Role::System);
        assert_eq!(messages[1].role, crate::llm::Role::Assistant);

        let mut resumed = session.reminders();
        TodoReminders::restore_from_suspend(Some(&mut resumed), &mut messages);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].role, crate::llm::Role::Assistant);
        assert_eq!(resumed.work_rounds, 2);
        assert_eq!(batch(&mut resumed, WORK).as_deref(), Some(CREATE_REMINDER));
    }

    #[test]
    fn suspended_state_marker_is_removed_if_todo_tool_is_no_longer_available() {
        let session = Session::new();
        let r = session.reminders();
        let mut messages = vec![ChatMessage::assistant_with_tools(vec![pending_call()])];
        r.save_for_suspend(&mut messages);
        TodoReminders::restore_from_suspend(None, &mut messages);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].role, crate::llm::Role::Assistant);
    }

    #[test]
    fn resume_calibration_survives_the_snapshot() {
        let session = Session::new();
        let mut r = session.reminders();
        assert_eq!(batch(&mut r, WORK), None);
        // The snapshot says `current_run_checklist == false`.
        let mut messages = vec![ChatMessage::assistant_with_tools(vec![pending_call()])];
        r.save_for_suspend(&mut messages);

        // The resumed run is an explicit continuation, so it was calibrated.
        let mut resumed =
            TodoReminders::for_session(0, Some(&session.0), &[todo_def()], true).unwrap();
        TodoReminders::restore_from_suspend(Some(&mut resumed), &mut messages);
        assert!(
            resumed.current_run_checklist,
            "an explicit resume must not be demoted to a first-time run by the snapshot"
        );
    }

    #[test]
    fn a_marker_anywhere_in_the_transcript_is_removed_and_restored() {
        let session = Session::new();
        let mut r = session.reminders();
        assert_eq!(batch(&mut r, WORK), None);
        assert_eq!(batch(&mut r, WORK), None);
        // The suspension happens inside the question's own batch, before that
        // batch is finished — exactly where the run suspends.
        r.start_batch();
        let mut messages = vec![
            ChatMessage::user("hi"),
            ChatMessage::assistant_with_tools(vec![pending_call()]),
        ];
        r.save_for_suspend(&mut messages);
        // A layout this kernel no longer writes: the marker far from the pending
        // group. It must still be stripped before the transcript reaches a
        // provider, and its state must still be restored.
        messages.swap(0, 1);
        assert!(messages[0].content_text().starts_with(RESUME_STATE_PREFIX));

        let mut resumed = session.reminders();
        TodoReminders::restore_from_suspend(Some(&mut resumed), &mut messages);
        assert_eq!(messages.len(), 2);
        assert!(messages
            .iter()
            .all(|m| !m.content_text().contains(RESUME_STATE_PREFIX)));
        assert_eq!(resumed.work_rounds, 2);
    }

    #[test]
    fn an_unparseable_marker_is_removed_and_never_nudges_twice() {
        let session = Session::new();
        let mut resumed = session.reminders();
        let mut messages = vec![
            ChatMessage::user("hi"),
            ChatMessage::system(format!("{RESUME_STATE_PREFIX}not json")),
            ChatMessage::assistant_with_tools(vec![pending_call()]),
        ];
        TodoReminders::restore_from_suspend(Some(&mut resumed), &mut messages);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].role, crate::llm::Role::Assistant);
        for _ in 0..6 {
            assert_eq!(batch(&mut resumed, WORK), None);
        }
    }
}
