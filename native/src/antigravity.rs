//! What Rudder reads from the Antigravity CLI's (`agy`) own files: whether a
//! conversation exists, its final reply and its token counts. Everything lives
//! under `~/.gemini/antigravity-cli/`; Rudder never writes there except the
//! trusted-folder entry (agent_trust.rs) and its hook entry (signals.rs).

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// `~/.gemini/antigravity-cli`, the CLI's data folder.
pub(crate) fn antigravity_cli_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map(|home| PathBuf::from(home).join(".gemini").join("antigravity-cli"))
}

/// A conversation id as agy prints it: a UUID. Anything else never reaches a
/// path join.
fn valid_conversation_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-')
}

/// A live Remote Control link printed by agy. Opening it lets Google show and
/// answer the current tool prompt using its own request identity. The terminal
/// status OSC only reports a wait and cannot safely route an approval.
pub(crate) fn remote_control_url(
    output: &str,
    conversation_id: &str,
    previous_url: Option<&str>,
) -> Option<String> {
    const DASHBOARD: &str = "https://antigravity.google.com";
    const ROUTE: &str = "https://antigravity.google.com/r/";
    const CONNECTED: &str = "Remote control on for this session.";
    const DISCONNECTED: &str = "Remote control off. This machine is no longer reachable";
    let (output, previous_url) = match output.rsplit_once(DISCONNECTED) {
        Some((_, remaining)) => (remaining, None),
        None => (output, previous_url),
    };
    let notice = output.rsplit_once(CONNECTED)
        .map(|(_, message)| super::strip_ansi_for_plan(message));
    let printed_url = notice.as_deref().and_then(|text| {
        let (_, open) = text.split_once("Open ")?;
        let (link, _) = open.split_once(" on another device")?;
        Some(link.trim())
    });
    let url = printed_url.or(previous_url)?;
    if url == DASHBOARD {
        return Some(url.to_string());
    }
    let (instance, conversation) = url.strip_prefix(ROUTE)?.split_once("?p=c%2F")?;
    (valid_conversation_id(conversation_id)
        && conversation == conversation_id
        && !instance.is_empty()
        && instance.len() <= 128
        && instance.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte)))
        .then(|| url.to_string())
}

/// The folder agy keeps one conversation's working files in.
fn brain_dir(id: &str) -> Option<PathBuf> {
    valid_conversation_id(id).then(|| antigravity_cli_dir()).flatten().map(|dir| dir.join("brain").join(id))
}

/// The conversation's transcript, one JSON object per line. agy's
/// `transcript.jsonl` cuts each step at about 4 KB; `transcript_full.jsonl`
/// beside it has the same steps whole.
pub(crate) fn transcript_path(id: &str) -> Option<PathBuf> {
    brain_dir(id).map(|dir| dir.join(".system_generated").join("logs").join("transcript_full.jsonl"))
}

/// True when agy has this conversation on disk, so `--conversation` can
/// reopen it.
pub(crate) fn antigravity_session_exists(id: &str) -> bool {
    brain_dir(id).is_some_and(|dir| dir.is_dir())
}

/// Every conversation id on disk that starts with `partial`, for `/restore`
/// with an id cut short by a narrow pane.
pub(crate) fn conversation_ids_starting_with(partial: &str) -> Vec<String> {
    let Some(brain) = antigravity_cli_dir().map(|dir| dir.join("brain")) else {
        return Vec::new();
    };
    fs::read_dir(brain)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|id| valid_conversation_id(id) && id.starts_with(partial))
        .collect()
}

/// The last reply the model wrote in this conversation.
pub(crate) fn final_assistant_text(id: &str) -> Option<String> {
    let raw = fs::read_to_string(transcript_path(id)?).ok()?;
    transcript_final_text(&raw)
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TokenUsage {
    pub(crate) input: u64,
    pub(crate) output: u64,
}

/// Input and output tokens over the whole conversation.
pub(crate) fn token_usage(id: &str) -> TokenUsage {
    transcript_path(id)
        .and_then(|path| fs::read_to_string(path).ok())
        .map(|raw| transcript_usage(&raw))
        .unwrap_or_default()
}

/// The transcript's steps, one JSON object per line:
/// `{"step_index":7,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",
/// "model":"…","input_tokens":…,"cache_read_tokens":…,"output_tokens":…,"content":"…"}`.
/// A line that does not parse (one being written) is skipped.
fn steps(raw: &str) -> impl Iterator<Item = serde_json::Value> + '_ {
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
}

fn is_model_reply(step: &serde_json::Value) -> bool {
    step.get("type").and_then(serde_json::Value::as_str) == Some("PLANNER_RESPONSE")
}

/// The last model reply in a transcript.
pub(crate) fn transcript_final_text(raw: &str) -> Option<String> {
    steps(raw)
        .filter(is_model_reply)
        .filter_map(|step| {
            step.get("content")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        })
        .last()
}

/// Summed token counts in a transcript. Input counts cache reads too, the way
/// Rudder counts Claude's.
pub(crate) fn transcript_usage(raw: &str) -> TokenUsage {
    let count = |step: &serde_json::Value, key: &str| step.get(key).and_then(serde_json::Value::as_u64).unwrap_or(0);
    steps(raw).filter(is_model_reply).fold(TokenUsage::default(), |total, step| TokenUsage {
        input: total.input + count(&step, "input_tokens") + count(&step, "cache_read_tokens"),
        output: total.output + count(&step, "output_tokens"),
    })
}

fn replace_bytes(haystack: &[u8], needle: &[u8], replacement: &[u8]) -> Vec<u8> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return haystack.to_vec();
    }
    let mut out = Vec::with_capacity(haystack.len());
    let mut index = 0;
    while index + needle.len() <= haystack.len() {
        if &haystack[index..index + needle.len()] == needle {
            out.extend_from_slice(replacement);
            index += needle.len();
        } else {
            out.push(haystack[index]);
            index += 1;
        }
    }
    out.extend_from_slice(&haystack[index..]);
    out
}

fn filter_transcript_before_step(raw: &str, cut_idx: i64) -> String {
    let mut filtered = String::with_capacity(raw.len());
    for line in raw.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let keep = serde_json::from_str::<serde_json::Value>(line)
            .ok()
            .and_then(|step| step.get("step_index").and_then(serde_json::Value::as_i64))
            .is_some_and(|idx| idx < cut_idx);
        if keep {
            filtered.push_str(line);
            filtered.push('\n');
        }
    }
    filtered
}

/// Copy an Antigravity conversation (`conversations/<source_id>.db` and
/// `brain/<source_id>` transcripts) into a new conversation id, optionally
/// cutting steps with `idx >= cut_idx`. Leaves the source untouched.
pub(crate) fn fork_antigravity_session(
    source_id: &str,
    cut_before_step: Option<i64>,
) -> Result<String, String> {
    if !valid_conversation_id(source_id) {
        return Err(format!("invalid Antigravity conversation id: {source_id}"));
    }
    let cli_dir = antigravity_cli_dir().ok_or_else(|| "HOME is not set".to_string())?;
    fork_antigravity_session_in(&cli_dir, source_id, cut_before_step)
}

pub(crate) fn fork_antigravity_session_in(
    cli_dir: &Path,
    source_id: &str,
    cut_before_step: Option<i64>,
) -> Result<String, String> {
    if !valid_conversation_id(source_id) {
        return Err(format!("invalid Antigravity conversation id: {source_id}"));
    }
    let src_db = cli_dir.join("conversations").join(format!("{source_id}.db"));
    let src_brain = cli_dir.join("brain").join(source_id);
    if !src_db.is_file() && !src_brain.is_dir() {
        return Err(format!("Antigravity conversation {source_id} not found"));
    }

    let new_cid = uuid::Uuid::new_v4().to_string();
    let new_tid = uuid::Uuid::new_v4().to_string();
    let dst_db = cli_dir.join("conversations").join(format!("{new_cid}.db"));
    let dst_brain = cli_dir.join("brain").join(&new_cid);

    let copy_result = (|| -> Result<(), String> {
        let dst_logs = dst_brain.join(".system_generated").join("logs");
        fs::create_dir_all(&dst_logs)
            .map_err(|error| format!("could not create {}: {error}", dst_logs.display()))?;
        let src_logs = src_brain.join(".system_generated").join("logs");
        for name in ["transcript.jsonl", "transcript_full.jsonl"] {
            let src_file = src_logs.join(name);
            if !src_file.is_file() {
                continue;
            }
            let dst_file = dst_logs.join(name);
            match cut_before_step {
                None => {
                    fs::copy(&src_file, &dst_file).map_err(|error| {
                        format!("could not copy {} to {}: {error}", src_file.display(), dst_file.display())
                    })?;
                }
                Some(cut_idx) => {
                    let raw = fs::read_to_string(&src_file)
                        .map_err(|error| format!("could not read {}: {error}", src_file.display()))?;
                    let filtered = filter_transcript_before_step(&raw, cut_idx);
                    fs::write(&dst_file, filtered.as_bytes())
                        .map_err(|error| format!("could not write {}: {error}", dst_file.display()))?;
                }
            }
        }

        if src_db.is_file() {
            if let Some(parent) = dst_db.parent() {
                fs::create_dir_all(parent)
                    .map_err(|error| format!("could not create {}: {error}", parent.display()))?;
            }
            let ro = Connection::open_with_flags(&src_db, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|error| format!("could not open {}: {error}", src_db.display()))?;
            ro.busy_timeout(Duration::from_secs(5))
                .map_err(|error| format!("could not set busy timeout on {}: {error}", src_db.display()))?;
            let dst_db_str = dst_db
                .to_str()
                .ok_or_else(|| format!("non-UTF-8 path: {}", dst_db.display()))?;
            ro.execute("VACUUM INTO ?1", [dst_db_str]).map_err(|error| {
                format!("could not copy {} into {}: {error}", src_db.display(), dst_db.display())
            })?;
            drop(ro);

            let rw = Connection::open(&dst_db)
                .map_err(|error| format!("could not open {}: {error}", dst_db.display()))?;
            rw.busy_timeout(Duration::from_secs(5))
                .map_err(|error| format!("could not set busy timeout on {}: {error}", dst_db.display()))?;

            let old_tid: Option<String> = rw
                .query_row("SELECT trajectory_id FROM trajectory_meta LIMIT 1", [], |row| {
                    row.get::<_, Option<String>>(0)
                })
                .optional()
                .map_err(|error| format!("could not read trajectory_meta in {}: {error}", dst_db.display()))?
                .flatten();
            rw.execute(
                "UPDATE trajectory_meta SET trajectory_id = ?1, cascade_id = ?2",
                rusqlite::params![&new_tid, &new_cid],
            )
            .map_err(|error| format!("could not update trajectory_meta in {}: {error}", dst_db.display()))?;

            if let Some(cut_idx) = cut_before_step {
                for table in [
                    "steps",
                    "gen_metadata",
                    "executor_metadata",
                    "parent_references",
                    "battle_mode_infos",
                ] {
                    let sql = format!("DELETE FROM {table} WHERE idx >= ?1");
                    let _ = rw.execute(&sql, [cut_idx]);
                }
            }

            let blobs: Vec<(String, Vec<u8>)> = {
                let mut stmt = rw
                    .prepare("SELECT id, data FROM trajectory_metadata_blob")
                    .map_err(|error| {
                        format!("could not prepare trajectory_metadata_blob in {}: {error}", dst_db.display())
                    })?;
                let rows = stmt
                    .query_map([], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, Option<Vec<u8>>>(1)?))
                    })
                    .map_err(|error| {
                        format!("could not query trajectory_metadata_blob in {}: {error}", dst_db.display())
                    })?;
                let mut items = Vec::new();
                for row in rows {
                    let (id, data) = row.map_err(|error| {
                        format!("could not read trajectory_metadata_blob in {}: {error}", dst_db.display())
                    })?;
                    if let Some(data) = data {
                        items.push((id, data));
                    }
                }
                items
            };

            for (id, data) in blobs {
                let mut updated = replace_bytes(&data, source_id.as_bytes(), new_cid.as_bytes());
                if let Some(old_tid) = old_tid.as_deref().filter(|tid| tid.len() == 36) {
                    updated = replace_bytes(&updated, old_tid.as_bytes(), new_tid.as_bytes());
                }
                rw.execute(
                    "UPDATE trajectory_metadata_blob SET data = ?1 WHERE id = ?2",
                    rusqlite::params![updated, id],
                )
                .map_err(|error| {
                    format!("could not update trajectory_metadata_blob in {}: {error}", dst_db.display())
                })?;
            }
        }
        Ok(())
    })();

    if let Err(error) = copy_result {
        let _ = fs::remove_file(&dst_db);
        let _ = fs::remove_dir_all(&dst_brain);
        return Err(error);
    }
    Ok(new_cid)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shaped like agy's transcript_full.jsonl lines (step_index, source, type,
    // status, model, token counts, content).
    const TRANSCRIPT: &str = concat!(
        r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-19T05:10:00Z","content":"say pong"}"#, "\n",
        r#"{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-3.8-flash","input_tokens":2233,"cache_read_tokens":46659,"output_tokens":69,"content":"Running it."}"#, "\n",
        r#"{"step_index":3,"source":"MODEL","type":"RUN_COMMAND","status":"DONE"}"#, "\n",
        r#"{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-3.8-flash","input_tokens":2344,"cache_read_tokens":0,"output_tokens":5,"content":"PONG"}"#, "\n",
        r#"{"step_index":5,"source":"MODEL","type":"PLANNER_RESP"#,
    );

    #[test]
    fn the_last_model_reply_is_the_final_text() {
        assert_eq!(transcript_final_text(TRANSCRIPT).as_deref(), Some("PONG"));
        assert_eq!(transcript_final_text(""), None);
    }

    #[test]
    fn usage_sums_model_replies_with_cache_reads_as_input() {
        assert_eq!(transcript_usage(TRANSCRIPT), TokenUsage { input: 2233 + 46659 + 2344, output: 74 });
    }

    #[test]
    fn remote_control_opens_only_the_live_conversation() {
        let conversation = "7f0c2a52-1b9e-4c55-9f43-2d0a8e6c1b10";
        let url = format!("https://antigravity.google.com/r/cli-42?p=c%2F{conversation}");
        let message = format!(
            "Remote control on for this session.\r\nHostname: devbox\r\nOpen \x1b[4m{url}\x1b[0m on another device to continue this conversation.\r\n"
        );
        assert_eq!(remote_control_url(&message, conversation, None), Some(url.clone()));
        assert_eq!(remote_control_url("later output", conversation, Some(&url)), Some(url.clone()));
        let startup = "Remote control on for this session.\nHostname: devbox\nOpen https://antigravity.google.com on another device and look for this hostname.";
        assert_eq!(remote_control_url(startup, conversation, None).as_deref(), Some("https://antigravity.google.com"));
        assert_eq!(remote_control_url(&message, "ab", Some(&url)), None);
        assert_eq!(remote_control_url(&format!("{message}Remote control off. This machine is no longer reachable"), conversation, Some(&url)), None);
        for bad in [
            url.replace(".com/", ".com.evil/"),
            url.replace("cli-42?", "../cli-42?"),
            format!("{url}&p=elsewhere"),
        ] {
            assert_eq!(remote_control_url("", conversation, Some(&bad)), None);
        }
    }

    #[test]
    fn only_conversation_ids_reach_a_path() {
        assert!(valid_conversation_id("7f0c2a52-1b9e-4c55-9f43-2d0a8e6c1b10"));
        assert!(!valid_conversation_id("../../etc"));
        assert!(!valid_conversation_id(""));
    }

    #[test]
    fn fork_antigravity_session_copies_or_cuts_sqlite_and_transcripts() {
        let root = std::env::temp_dir().join(format!("rudder-agy-fork-test-{}", uuid::Uuid::new_v4()));
        let cli_dir = root.join(".gemini").join("antigravity-cli");
        let source_id = "7f0c2a52-1b9e-4c55-9f43-2d0a8e6c1b10";
        let old_tid = "198af256-e941-41e3-875f-acefcd67d489";

        let run_test = (|| {
            let conv_dir = cli_dir.join("conversations");
            let src_logs = cli_dir.join("brain").join(source_id).join(".system_generated").join("logs");
            fs::create_dir_all(&conv_dir).expect("create conversations dir");
            fs::create_dir_all(&src_logs).expect("create logs dir");

            let transcript = concat!(
                r#"{"step_index":0,"type":"USER_INPUT","content":"first"}"#, "\n",
                r#"{"step_index":1,"type":"PLANNER_RESPONSE","content":"reply 1"}"#, "\n",
                r#"{"step_index":2,"type":"USER_INPUT","content":"second"}"#, "\n",
                r#"{"step_index":3,"type":"PLANNER_RESPONSE","content":"reply 2"}"#, "\n",
            );
            fs::write(src_logs.join("transcript.jsonl"), transcript).expect("write transcript");
            fs::write(src_logs.join("transcript_full.jsonl"), transcript).expect("write full transcript");

            let src_db = conv_dir.join(format!("{source_id}.db"));
            let conn = Connection::open(&src_db).expect("open source db");
            conn.execute_batch(
                "CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER);
                 CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER);
                 CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
                 CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
                 CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
                 CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);",
            )
            .expect("create schema");
            conn.execute(
                "INSERT INTO trajectory_meta VALUES (?1, ?2, 4)",
                rusqlite::params![old_tid, source_id],
            )
            .expect("insert trajectory_meta");
            for idx in 0..4_i64 {
                conn.execute("INSERT INTO steps VALUES (?1, 1)", [idx]).expect("insert step");
                conn.execute("INSERT INTO gen_metadata VALUES (?1, X'01')", [idx]).expect("insert gen");
                conn.execute("INSERT INTO executor_metadata VALUES (?1, X'02')", [idx]).expect("insert exec");
                conn.execute("INSERT INTO parent_references VALUES (?1, X'03')", [idx]).expect("insert parent");
            }
            let blob = format!("prefix:{source_id}:mid:{old_tid}:suffix").into_bytes();
            conn.execute(
                "INSERT INTO trajectory_metadata_blob VALUES ('main', ?1)",
                rusqlite::params![blob],
            )
            .expect("insert blob");
            drop(conn);

            // Full fork (cut_before_step = None)
            let full_cid = fork_antigravity_session_in(&cli_dir, source_id, None).expect("full fork");
            assert_ne!(full_cid, source_id);
            assert!(valid_conversation_id(&full_cid));
            let full_db = Connection::open(conv_dir.join(format!("{full_cid}.db"))).expect("open full fork db");
            let (full_tid, full_cascade): (String, String) = full_db
                .query_row("SELECT trajectory_id, cascade_id FROM trajectory_meta", [], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .expect("read forked trajectory_meta");
            assert_eq!(full_cascade, full_cid);
            assert_ne!(full_tid, old_tid);
            let step_count: i64 = full_db
                .query_row("SELECT COUNT(*) FROM steps", [], |r| r.get(0))
                .expect("count full steps");
            assert_eq!(step_count, 4);
            let full_blob: Vec<u8> = full_db
                .query_row("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'", [], |r| r.get(0))
                .expect("read full blob");
            assert_eq!(
                String::from_utf8(full_blob).expect("utf8 blob"),
                format!("prefix:{full_cid}:mid:{full_tid}:suffix")
            );
            let full_transcript = fs::read_to_string(
                cli_dir.join("brain").join(&full_cid).join(".system_generated/logs/transcript_full.jsonl"),
            )
            .expect("read full forked transcript");
            assert_eq!(full_transcript.lines().count(), 4);

            // Cut fork (cut_before_step = Some(2))
            let cut_cid = fork_antigravity_session_in(&cli_dir, source_id, Some(2)).expect("cut fork");
            let cut_db = Connection::open(conv_dir.join(format!("{cut_cid}.db"))).expect("open cut fork db");
            for table in ["steps", "gen_metadata", "executor_metadata", "parent_references"] {
                let idxs: Vec<i64> = cut_db
                    .prepare(&format!("SELECT idx FROM {table} ORDER BY idx"))
                    .expect("prepare")
                    .query_map([], |r| r.get(0))
                    .expect("query")
                    .map(|r| r.expect("idx"))
                    .collect();
                assert_eq!(idxs, vec![0, 1], "unexpected idxs in {table}");
            }
            let cut_transcript = fs::read_to_string(
                cli_dir.join("brain").join(&cut_cid).join(".system_generated/logs/transcript_full.jsonl"),
            )
            .expect("read cut forked transcript");
            assert_eq!(cut_transcript.lines().count(), 2);
            assert!(!cut_transcript.contains("\"second\""));

            // Source DB stays untouched
            let orig_db = Connection::open(&src_db).expect("reopen source db");
            let orig_count: i64 = orig_db
                .query_row("SELECT COUNT(*) FROM steps", [], |r| r.get(0))
                .expect("count orig steps");
            assert_eq!(orig_count, 4);
        })();

        let _ = fs::remove_dir_all(&root);
        run_test
    }
}
