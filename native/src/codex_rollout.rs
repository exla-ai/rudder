//! A Codex worker's turn and waiting prompts, read from its rollout
//! (`<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<time>-<thread>[_<segment>].jsonl`).
//!
//! Two facts the dashboard row needs and no hook gives (measured on 0.170):
//! - **The turn.** `task_started` opens one and `task_complete` or
//!   `turn_aborted` closes it. A keystroke that starts nothing (Esc, F2, `/`,
//!   Backspace) writes nothing here, so a Done row reopens only for a real turn,
//!   including the ones no prompt starts (a goal continuing, a plan approved).
//! - **What waits on the user.** `request_user_input`, an accepted
//!   `request_user_input_async` with unanswered questions, and a finished plan
//!   on "Implement this plan?". These rules mirror `pendingCodexAsks` in
//!   cloud/worker/asks.mjs (the phone's cards). Both are pinned to the same
//!   real rollouts and expectations,
//!   tests/fixtures/codex-0.170-rollout*.{jsonl,json}: a rule changed on one
//!   side fails the other side's test until it is mirrored.
//! - **When a plan stops waiting.** That menu belongs to Plan mode, and leaving
//!   Plan mode (Shift+Tab, a `/model` pick) writes `thread_settings_applied`
//!   with the new mode. Esc on the menu, "No, stay in Plan mode", a resumed
//!   session (it does not show the menu again) and "Yes, clear context and
//!   implement" (a new thread) write nothing more here, so the dashboard also
//!   asks the pane's screen (`PLAN_MENU`, see `App::poll_codex_rollouts`) and
//!   records the answer as run.json `codexPlanMenu` for the phone.
//!
//! The scan runs on its own thread and returns typed results; the App loop
//! only applies them (AGENTS.md: no file IO in the loop).
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// How often the dashboard rescans live Codex workers' rollouts.
pub(crate) const SCAN_INTERVAL: Duration = Duration::from_secs(1);
/// asks.mjs `CODEX_TAIL_BYTES`: the turn and its prompts are in the tail.
const TAIL_BYTES: u64 = 512 * 1024;
/// asks.mjs `CODEX_HEAD_BYTES`: a rollout's first line is its `session_meta`.
const HEAD_BYTES: u64 = 16 * 1024;
/// The title of Codex's plan menu, on the pane's live screen while it is up.
pub(crate) const PLAN_MENU: &str = "Implement this plan?";

/// Whether this chat is pursuing a `/goal`: Codex's own row for the thread
/// (`goals_1.sqlite`, 0.170), as cloud/worker/chat-goal.mjs reads it. One key
/// lookup, for the App loop only when a menu opens; it never waits on a lock.
pub(crate) fn goal_active(run: &crate::AgentRun) -> Result<bool, String> {
    let Some(thread) = &run.session_id else {
        return Ok(false);
    };
    let home = match crate::signals::account_env(run.backend, run.account.as_deref()).map_err(|error| error.to_string())? {
        Some((_, dir)) => dir,
        None => crate::chat_edit::codex_home()?,
    };
    let db = home.join("goals_1.sqlite");
    if !db.exists() {
        return Ok(false); // no goal was ever set for this account
    }
    let open = || -> rusqlite::Result<bool> {
        let conn = Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.busy_timeout(Duration::ZERO)?;
        let status: Option<String> = conn
            .query_row("SELECT status FROM thread_goals WHERE thread_id = ?1", [thread], |row| row.get(0))
            .optional()?;
        Ok(status.as_deref() == Some("active"))
    };
    open().map_err(|error| format!("{}: {error}", db.display()))
}

/// A prompt the rollout leaves waiting, named as asks.mjs names the card's `tool`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CodexWait {
    /// `request_user_input`: Plan mode, the pane waits on it.
    Question,
    /// `request_user_input_async`: the turn goes on, the questions wait in the
    /// pane's "Queued follow-up inputs".
    AsyncQuestion,
    /// A finished plan on "Implement this plan?".
    Plan,
}

#[cfg(test)]
impl CodexWait {
    fn tool(self) -> &'static str {
        match self {
            CodexWait::Question => "request_user_input",
            CodexWait::AsyncQuestion => "request_user_input_async",
            CodexWait::Plan => "Plan",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct RolloutFacts {
    /// The running turn: a `task_started` with no `task_complete` or
    /// `turn_aborted` after it.
    pub(crate) open_turn: Option<String>,
    /// Oldest first, in asks.mjs's order: question, async question, plan.
    pub(crate) waits: Vec<CodexWait>,
}

struct AsyncCall {
    call_id: String,
    questions: usize,
    answered: Vec<usize>,
    accepted: bool,
}

struct Plan {
    turn_id: Option<String>,
    has_text: bool,
    done: bool,
}

fn str_at<'a>(value: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(serde_json::Value::as_str)
}

/// The questions of a `request_user_input(_async)` call, or None when Codex
/// would refuse it (no `questions`, an empty list, no call id).
fn call_questions(payload: &serde_json::Value) -> Option<(String, usize)> {
    let arguments: serde_json::Value = serde_json::from_str(str_at(payload, "arguments")?).ok()?;
    let questions = arguments.get("questions")?.as_array()?.len();
    let call_id = str_at(payload, "call_id").filter(|id| !id.is_empty())?;
    (questions > 0).then(|| (call_id.to_string(), questions))
}

/// The (call, question index) pairs a `request_user_input_async` reply answers.
/// Codex sends the reply as a user message:
/// `<send_user_message_question_reply>[{answer, question, questionItemId:
/// "[\"request_user_input_async\",\"<call>\",<index>]"}]</…>`.
fn async_replies(content: Option<&serde_json::Value>) -> Vec<(String, usize)> {
    const OPEN: &str = "<send_user_message_question_reply>";
    const CLOSE: &str = "</send_user_message_question_reply>";
    let mut replies = Vec::new();
    for part in content.and_then(serde_json::Value::as_array).into_iter().flatten() {
        let text = str_at(part, "text").unwrap_or_default();
        let Some(body) = text
            .find(OPEN)
            .map(|start| &text[start + OPEN.len()..])
            .and_then(|rest| rest.find(CLOSE).map(|end| &rest[..end]))
        else {
            continue;
        };
        let Ok(serde_json::Value::Array(items)) = serde_json::from_str(body) else {
            continue;
        };
        for item in items {
            let id = str_at(&item, "questionItemId")
                .and_then(|id| serde_json::from_str::<serde_json::Value>(id).ok());
            let Some([kind, call, index]) = id.as_ref().and_then(|id| id.as_array()).map(Vec::as_slice)
            else {
                continue;
            };
            if kind.as_str() == Some("request_user_input_async") {
                if let (Some(call), Some(index)) = (call.as_str(), index.as_u64()) {
                    replies.push((call.to_string(), index as usize));
                }
            }
        }
    }
    replies
}

/// The turn and the waiting prompts that a rollout's lines leave, by the rules
/// of asks.mjs `pendingCodexAsks` (plus the turn, which asks.mjs does not need).
pub(crate) fn rollout_facts<'a>(lines: impl IntoIterator<Item = &'a str>) -> RolloutFacts {
    let mut open_turn: Option<String> = None;
    let mut question: Option<String> = None;
    let mut plan: Option<Plan> = None;
    // This turn's async calls in call order. Their pane goes when the turn
    // ends, answered or not.
    let mut later: Vec<AsyncCall> = Vec::new();
    for line in lines {
        if !line.contains("\"request_user_input")
            && !line.contains("\"event_msg\"")
            && !line.contains("\"function_call_output\"")
            && !line.contains("send_user_message_question_reply")
        {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let payload = entry.get("payload").cloned().unwrap_or(serde_json::Value::Null);
        let kind = str_at(&payload, "type");
        match str_at(&entry, "type") {
            Some("response_item") => match kind {
                Some("function_call") => {
                    let name = str_at(&payload, "name");
                    if name == Some("request_user_input") {
                        question = call_questions(&payload).map(|(call_id, _)| call_id);
                    } else if name == Some("request_user_input_async") {
                        if let Some((call_id, questions)) = call_questions(&payload) {
                            // A Map.set in asks.mjs: a repeated id keeps its place.
                            let call = AsyncCall { call_id, questions, answered: Vec::new(), accepted: false };
                            match later.iter_mut().find(|known| known.call_id == call.call_id) {
                                Some(known) => *known = call,
                                None => later.push(call),
                            }
                        }
                    }
                }
                Some("function_call_output") => {
                    let call_id = str_at(&payload, "call_id");
                    if call_id.is_some() && call_id == question.as_deref() {
                        question = None;
                    }
                    // `{"accepted":true}` once the pane shows it; anything else
                    // is an error the model gets back, and nothing was asked.
                    if let Some(at) = later.iter().position(|call| Some(call.call_id.as_str()) == call_id) {
                        let accepted = str_at(&payload, "output")
                            .and_then(|output| serde_json::from_str::<serde_json::Value>(output).ok())
                            .is_some_and(|output| output.get("accepted") == Some(&serde_json::Value::Bool(true)));
                        if accepted {
                            later[at].accepted = true;
                        } else {
                            later.remove(at);
                        }
                    }
                }
                Some("message") if str_at(&payload, "role") == Some("user") => {
                    for (call_id, index) in async_replies(payload.get("content")) {
                        if let Some(call) = later.iter_mut().find(|call| call.call_id == call_id) {
                            call.answered.push(index);
                        }
                    }
                }
                _ => {}
            },
            Some("event_msg") => match kind {
                Some("task_started") => {
                    open_turn = str_at(&payload, "turn_id").map(str::to_string);
                    question = None;
                    plan = None;
                    later.clear();
                }
                Some("turn_aborted") => {
                    open_turn = None;
                    question = None;
                    plan = None;
                    later.clear();
                }
                Some("task_complete") => {
                    open_turn = None;
                    question = None;
                    later.clear();
                    let turn_id = str_at(&payload, "turn_id");
                    plan = plan
                        .filter(|plan| plan.turn_id.as_deref() == turn_id)
                        .map(|plan| Plan { done: true, ..plan });
                }
                // A Plan mode menu: applying another mode closes it.
                Some("thread_settings_applied") => {
                    let mode = payload
                        .pointer("/thread_settings/collaboration_mode/mode")
                        .and_then(serde_json::Value::as_str);
                    if mode.is_some_and(|mode| mode != "plan") {
                        plan = None;
                    }
                }
                Some("item_completed") => {
                    let item = payload.get("item");
                    let text = item.and_then(|item| str_at(item, "text"));
                    if item.and_then(|item| str_at(item, "type")) == Some("Plan") {
                        if let Some(text) = text {
                            plan = Some(Plan {
                                turn_id: str_at(&payload, "turn_id").map(str::to_string),
                                has_text: !text.trim().is_empty(),
                                done: false,
                            });
                        }
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
    let mut waits = Vec::new();
    if question.is_some() {
        waits.push(CodexWait::Question);
    }
    if later
        .iter()
        .any(|call| call.accepted && (0..call.questions).any(|index| !call.answered.contains(&index)))
    {
        waits.push(CodexWait::AsyncQuestion);
    }
    if plan.is_some_and(|plan| plan.done && plan.has_text) {
        waits.push(CodexWait::Plan);
    }
    RolloutFacts { open_turn, waits }
}

/// One live Codex worker to scan.
pub(crate) struct ScanRequest {
    pub(crate) run_id: String,
    /// The thread the dashboard recorded for the run.
    pub(crate) session_id: Option<String>,
}

#[derive(Debug)]
pub(crate) struct ScanResult {
    pub(crate) run_id: String,
    /// Taken before the rollout was read. A result read before the row last
    /// completed cannot reopen it: that read may predate the turn's end.
    pub(crate) read_at: Instant,
    /// A turn is running that is not the one the worker last reported done
    /// (its signal script's `<signal>.turn`, written before every `done`).
    pub(crate) new_turn: bool,
    pub(crate) waits: Vec<CodexWait>,
    /// The worker moved to a newer thread (`/new`, `/clear`, "clear context
    /// and implement"): `(pinned, newer)`. The App adopts `newer` only while
    /// the row is still on `pinned`.
    pub(crate) moved: Option<(String, String)>,
    /// The row has no thread yet and its worker's own SessionStart hook named
    /// one that is on disk: the App pins it now, not on the slow reconcile
    /// tick (`ensure_session_ids_recorded`), so the phone's chat and the
    /// context meter find the conversation within a second.
    pub(crate) found: Option<String>,
}

/// Reads each worker's rollout. Runs on the scan thread.
pub(crate) fn scan(requests: &[ScanRequest]) -> Vec<ScanResult> {
    let sessions = crate::chat_edit::codex_home().ok().map(|home| home.join("sessions"));
    requests
        .iter()
        .map(|request| {
            let read_at = Instant::now();
            let signal = crate::signals::signal_path(&request.run_id);
            let sidecar = |suffix: &str| {
                signal
                    .as_ref()
                    .and_then(|path| std::fs::read_to_string(format!("{}.{suffix}", path.display())).ok())
                    .map(|text| text.trim().to_string())
                    .filter(|text| !text.is_empty())
            };
            let rollout = |id: &str| sessions.as_ref().and_then(|sessions| rollout_file(sessions, id));
            let pinned = request.session_id.as_deref().and_then(rollout);
            // The thread this worker's own SessionStart hook last named (the
            // signal script is per run, so no other process writes it).
            let reported = sidecar("session")
                .filter(|id| request.session_id.as_ref() != Some(id))
                .and_then(|id| rollout(&id).map(|path| (id, path)));
            let (read, moved, found) = match (&request.session_id, pinned, reported) {
                // Not pinned yet: the thread its own hook named is the one.
                (None, _, Some((id, path))) => (Some(path), None, Some(id)),
                // A thread begun after the pinned one, in its folder, is where
                // the conversation went. An older one is a report the row has
                // moved past (an edit relaunch pins its fork before the new
                // process reports it).
                (Some(was), Some(pinned), Some((id, path))) if started_after(&pinned, &path) => {
                    (Some(path), Some((was.clone(), id)), None)
                }
                (_, pinned, _) => (pinned, None, None),
            };
            let facts = read.map(|rollout| read_facts(&rollout)).unwrap_or_default();
            // Read after the rollout, so a turn that ended in between is seen
            // ended here.
            let done_turn = sidecar("turn");
            ScanResult {
                run_id: request.run_id.clone(),
                read_at,
                new_turn: facts.open_turn.is_some() && facts.open_turn != done_turn,
                waits: facts.waits,
                moved,
                found,
            }
        })
        .collect()
}

/// Whether `later` began after `earlier` in the same folder.
fn started_after(earlier: &Path, later: &Path) -> bool {
    match (rollout_head(earlier), rollout_head(later)) {
        (Some((then, folder)), Some((now, cwd))) => now > then && cwd == folder,
        _ => false,
    }
}

fn cache<K, V>(cell: &'static OnceLock<Mutex<HashMap<K, V>>>) -> std::sync::MutexGuard<'static, HashMap<K, V>> {
    cell.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Codex can resume a paginated thread in a new file on a later day,
/// leaving the previous file intact. Search newest first, sharing each
/// day's index across scans and threads, scoped to the account's path.
pub(crate) fn rollout_file(sessions: &Path, thread: &str) -> Option<PathBuf> {
    fn newest(dir: &Path, depth: usize, thread: &str) -> Option<PathBuf> {
        if depth == 3 {
            return day_rollout(dir, thread);
        }
        let mut dirs: Vec<_> = std::fs::read_dir(dir).ok()?.flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| entry.path())
            .collect();
        dirs.sort_unstable();
        dirs.iter().rev().find_map(|day| newest(day, depth + 1, thread))
    }
    newest(sessions, 0, thread)
}

fn day_rollout(dir: &Path, thread: &str) -> Option<PathBuf> {
    type Day = (SystemTime, HashMap<String, PathBuf>);
    static DAYS: OnceLock<Mutex<HashMap<PathBuf, Day>>> = OnceLock::new();
    let modified = std::fs::metadata(dir).ok()?.modified().ok()?;
    if let Some((at, files)) = cache(&DAYS).get(dir) {
        if *at == modified {
            return files.get(thread).cloned();
        }
    }
    let mut files = HashMap::<String, PathBuf>::new();
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str()
            .and_then(|name| name.strip_prefix("rollout-"))
            .and_then(|name| name.get(19..)) // YYYY-MM-DDTHH-MM-SS
            .and_then(|name| name.strip_prefix('-'))
            .and_then(|name| name.strip_suffix(".jsonl"))
        else {
            continue;
        };
        let id = match id.split_once('_') {
            Some((id, segment)) if uuid::Uuid::parse_str(segment).is_ok() => id,
            Some(_) => continue,
            None => id,
        };
        let path = entry.path();
        if files.get(id).is_none_or(|known| path > *known) {
            files.insert(id.to_owned(), path);
        }
    }
    let found = files.get(thread).cloned();
    cache(&DAYS).insert(dir.to_owned(), (modified, files));
    found
}

/// The facts of a rollout's tail, reread only when the file changed.
fn read_facts(rollout: &Path) -> RolloutFacts {
    static READ: OnceLock<Mutex<HashMap<PathBuf, (u64, SystemTime, RolloutFacts)>>> = OnceLock::new();
    let Ok(meta) = std::fs::metadata(rollout) else {
        return RolloutFacts::default();
    };
    let modified = meta.modified().unwrap_or(UNIX_EPOCH);
    if let Some((size, at, facts)) = cache(&READ).get(rollout) {
        if *size == meta.len() && *at == modified {
            return facts.clone();
        }
    }
    let Some(text) = read_tail(rollout, TAIL_BYTES) else {
        return RolloutFacts::default();
    };
    let mut lines: Vec<&str> = text.split('\n').collect();
    if meta.len() > TAIL_BYTES && !lines.is_empty() {
        lines.remove(0); // cut mid-line
    }
    let facts = rollout_facts(lines);
    cache(&READ).insert(rollout.to_path_buf(), (meta.len(), modified, facts.clone()));
    facts
}

fn read_tail(path: &Path, bytes: u64) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(size.saturating_sub(bytes))).ok()?;
    let mut buffer = Vec::new();
    file.take(bytes).read_to_end(&mut buffer).ok()?;
    Some(String::from_utf8_lossy(&buffer).into_owned())
}

/// When a rollout's session began and in which folder, read as asks.mjs
/// `codexHead` reads it: the first line's `{"timestamp":"…"` and the first
/// `"cwd"` after `"type":"session_meta","payload":{`. Not a JSON parse: since
/// 0.166 that line carries the base instructions and runs past 20 KiB (26 KiB
/// on 0.170), while `cwd` comes before them. Never changes once written, so it
/// is kept.
fn rollout_head(path: &Path) -> Option<(i64, String)> {
    static HEADS: OnceLock<Mutex<HashMap<PathBuf, (i64, String)>>> = OnceLock::new();
    if let Some(head) = cache(&HEADS).get(path) {
        return Some(head.clone());
    }
    let mut buffer = Vec::new();
    std::fs::File::open(path).ok()?.take(HEAD_BYTES).read_to_end(&mut buffer).ok()?;
    let text = String::from_utf8_lossy(&buffer);
    let head = parse_head(text.lines().next()?)?;
    cache(&HEADS).insert(path.to_path_buf(), head.clone());
    Some(head)
}

fn parse_head(first_line: &str) -> Option<(i64, String)> {
    let stamp = first_line.strip_prefix(r#"{"timestamp":""#)?;
    let started = crate::cloudio::parse_iso8601_millis(&stamp[..stamp.find('"')?])?;
    const META: &str = r#""type":"session_meta","payload":{"#;
    let payload = &first_line[first_line.find(META)? + META.len()..];
    let cwd = &payload[payload.find(r#""cwd":"#)? + r#""cwd":"#.len()..];
    // One JSON string, whatever follows it.
    let cwd = serde_json::Deserializer::from_str(cwd).into_iter::<String>().next()?.ok()?;
    Some((started, cwd))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROLLOUT: &str = include_str!("../../tests/fixtures/codex-0.170-rollout.jsonl");
    const CLEARED: &str = include_str!("../../tests/fixtures/codex-0.170-rollout-cleared.jsonl");
    const EXPECT: &str = include_str!("../../tests/fixtures/codex-0.170-rollout.expect.json");
    const PLAN_LEFT: &str = include_str!("../../tests/fixtures/codex-0.170-rollout-plan-left.jsonl");
    const PLAN_LEFT_EXPECT: &str =
        include_str!("../../tests/fixtures/codex-0.170-rollout-plan-left.expect.json");

    /// Every prefix of two real 0.170 sessions gives the turn and the waits
    /// that asks.mjs gives (its own test reads the same expectations). The
    /// first: a reply, an async question, the same in Plan mode answered in
    /// the pane, a blocking question, two plans. The second: three plans, left
    /// by Shift+Tab out of Plan mode and by a `/model` pick.
    #[test]
    fn a_real_codex_rollout_reads_like_the_phone_cards_at_every_line() {
        for (rollout, expect) in [(ROLLOUT, EXPECT), (PLAN_LEFT, PLAN_LEFT_EXPECT)] {
            let lines: Vec<&str> = rollout.lines().collect();
            let expected: Vec<serde_json::Value> = serde_json::from_str(expect).unwrap();
            assert_eq!(expected.len(), lines.len());
            for step in expected {
                let n = step["lines"].as_u64().unwrap() as usize;
                let facts = rollout_facts(lines[..n].iter().copied());
                assert_eq!(facts.open_turn.as_deref(), step["openTurn"].as_str(), "turn after {n} lines");
                let waits: Vec<&str> = facts.waits.iter().map(|wait| wait.tool()).collect();
                let want: Vec<&str> = step["waits"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
                assert_eq!(waits, want, "waits after {n} lines");
            }
        }
    }

    #[test]
    fn a_row_follows_a_cleared_thread_that_began_later_in_the_same_folder() {
        // Real `session_meta` lines carry the base instructions (26 KiB on
        // 0.170), past the head that is read; the fixtures were trimmed.
        let full_size = |rollout: &str| {
            let (first, rest) = rollout.split_once('\n').unwrap();
            let pad = "x".repeat(26 * 1024);
            format!("{},\"base_instructions\":{{\"text\":\"{pad}\"}}}}}}\n{rest}", first.strip_suffix("}}").unwrap())
        };
        let root = std::env::temp_dir().join(format!("rudder-codex-rollout-{}", std::process::id()));
        let day = root.join("2026").join("11").join("18");
        std::fs::create_dir_all(&day).unwrap();
        let rollout = day.join("rollout-2026-11-18T11-26-51-01a1ee68-da13-7822-a7de-75c3368eeed4.jsonl");
        std::fs::write(&rollout, full_size(ROLLOUT)).unwrap();
        assert_eq!(read_facts(&rollout).waits, vec![CodexWait::Plan]);
        // "Yes, clear context and implement": the new thread's rollout.
        let cleared = day.join("rollout-2026-11-18T11-31-28-01a1ee6d-12ce-7b62-adf4-508197eeb930.jsonl");
        std::fs::write(&cleared, full_size(CLEARED)).unwrap();
        // The row follows it there, and never back.
        assert!(started_after(&rollout, &cleared));
        assert!(!started_after(&cleared, &rollout));
        let _ = std::fs::remove_dir_all(&root);
    }
}
