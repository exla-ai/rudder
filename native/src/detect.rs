#![allow(unused_imports)]
//! Heuristics that read worker output to detect idle/permission/prompt states.
use super::*;

/// Whether post-completion output should re-open a finished agent as a NEW turn.
/// True only when the user sent input (a keystroke) at/after the agent completed;
/// output with no input since completion is a repaint (e.g. the resize when you
/// highlight a finished agent) and must NOT flip done -> in-progress.
pub(crate) fn post_completion_output_is_new_turn(
    last_input_at: Option<Instant>,
    completed_at: Option<Instant>,
) -> bool {
    last_input_at.is_some_and(|input| completed_at.is_none_or(|done| input >= done))
}

/// True if the recent visible lines show a busy spinner ("esc to interrupt" etc.).
/// Used as a backstop to reopen an agent that was mis-flagged done while still
/// working: a live spinner is unambiguous proof the turn never actually ended,
/// whereas an idle resize/repaint shows no spinner.
/// Blank rows are skipped, as the permission and input readers skip them: a
/// pane that is not full yet has empty rows under Claude's footer, and counting
/// them pushed the spinner out of this window while the tip above stayed in
/// theirs. The window starts at the composer (`rows_above_composer`).
pub(crate) fn recent_lines_look_busy(backend: Backend, lines: &[String]) -> bool {
    if backend == Backend::Antigravity && antigravity_turn_active(lines) {
        return true;
    }
    rows_above_composer(backend, lines)
        .iter()
        .rev()
        .filter(|line| !line.trim().is_empty())
        .take(14)
        .any(|line| looks_busy_for(backend, line.as_str()))
}

/// `recent_lines_look_busy`, minus Claude's compaction spinner: the test for
/// "a turn is under way", where `recent_lines_look_busy` asks "is the agent
/// busy". The two differ only while compacting. A manual `/compact` runs
/// between turns and no `Stop` follows it, so reading its spinner as a turn
/// reopened a finished row (and lifted a wait) that nothing then ended: the
/// row said "working" with the agent idle at its prompt. An automatic
/// compaction runs inside a turn its prompt already opened.
pub(crate) fn recent_lines_show_turn_work(backend: Backend, lines: &[String]) -> bool {
    if backend == Backend::Antigravity {
        return antigravity_turn_active(lines) && !antigravity_compacting_from_lines(lines);
    }
    rows_above_composer(backend, lines)
        .iter()
        .rev()
        .filter(|line| !line.trim().is_empty())
        .take(14)
        .any(|line| looks_busy_for(backend, line.as_str()) && !looks_like_claude_compaction(line))
}

fn antigravity_turn_active(lines: &[String]) -> bool {
    let rows: Vec<String> = lines
        .iter()
        .map(|line| normalize_terminal_line(line).to_ascii_lowercase())
        .filter(|line| !line.is_empty())
        .collect();
    antigravity_turn_status_showing(&rows)
}

/// Claude Code's spinner while it compacts (2.1.318), and the hook phases
/// around it: `✻ Compacting conversation… (2s · ↓ 327 tokens)`, `Running
/// PreCompact hooks…`, `Running PostCompact hooks…`, and `Running SessionStart
/// hooks…` (SessionStart fires again with source "compact"). None is a turn.
fn looks_like_claude_compaction(line: &str) -> bool {
    let line = line.trim_start();
    let mut chars = line.chars();
    if !chars.next().is_some_and(is_claude_spinner_glyph) {
        return false;
    }
    let label = chars.as_str().trim_start();
    [
        "Compacting conversation",
        "Running PreCompact hooks",
        "Running PostCompact hooks",
        "Running SessionStart hooks",
    ]
    .iter()
    .any(|phase| label.starts_with(phase))
}

/// Claude Code is compacting the conversation right now: its live spinner
/// above the composer reads `Compacting conversation…`. The hook phases around
/// it (`looks_like_claude_compaction`) are left out, since `SessionStart` hooks
/// also run when a session starts.
pub(crate) fn claude_compacting_from_lines(lines: &[String]) -> bool {
    rows_above_composer(Backend::Claude, lines)
        .iter()
        .rev()
        .filter(|line| !line.trim().is_empty())
        .take(14)
        .any(|line| {
            let mut chars = line.trim_start().chars();
            chars.next().is_some_and(is_claude_spinner_glyph)
                && chars.as_str().trim_start().starts_with("Compacting conversation")
        })
}

/// Codex 0.170's replacement dialog is local to its TUI. The rollout only
/// records the goal change after confirmation. Read the live dialog, including
/// its selection, so a click can never accept the highlighted Cancel option.
pub(crate) fn codex_goal_menu_from_lines(lines: &[String]) -> Option<(String, bool)> {
    use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

    let (header, column) = lines.iter().enumerate().rev().find_map(|(index, row)| {
        let header = row.trim_end().strip_suffix("Replace goal?")?;
        // The selected row's cursor sits two columns before its label.
        Some((index, header.width().saturating_sub(2)))
    })?;
    // Codex centers the dialog on top of the existing screen. Ignore anything
    // to its left, including the previous assistant output and its prompt glyph.
    let rows: Vec<&str> = lines[header + 1..]
        .iter()
        .map(|row| {
            let mut width = 0;
            row.char_indices()
                .find_map(|(offset, ch)| {
                    if width >= column {
                        return Some(row[offset..].trim_end());
                    }
                    width += ch.width().unwrap_or(0);
                    None
                })
                .unwrap_or("")
        })
        .collect();
    let start = rows.first()?.trim().strip_prefix("New objective:")?.trim();
    // The dialog's rows start where its title does. A narrow pane (80
    // columns, 11-23) keeps text of the screen under the dialog further
    // right, on any row: it is neither the objective nor an option.
    let dialog = |row: &str| !row.trim().is_empty() && row.len() - row.trim_start().len() <= 4;
    let option = |row: &str| is_numbered_option(row.strip_prefix('\u{203a}').unwrap_or(row));
    let mut objective = vec![start];
    let mut next = 1;
    while let Some(row) = rows.get(next) {
        let text = row.trim();
        if text.is_empty() || option(text) {
            break;
        }
        if dialog(row) {
            objective.push(text);
        }
        next += 1;
    }
    let objective = objective.join(" ");
    let mut rows = rows[next..].iter().filter(|row| dialog(row)).map(|row| row.trim());
    let first = rows.next()?;
    let second = rows.next()?;
    let selected = if first.starts_with("› 1. Replace current goal") && second.starts_with("2. Cancel") {
        true
    } else if first.starts_with("1. Replace current goal") && second.starts_with("› 2. Cancel") {
        false
    } else {
        return None;
    };
    (rows.any(|row| row.starts_with("enter select · esc back")) && !objective.is_empty())
        .then_some((objective, selected))
}

/// This rate-limit menu is drawn by Codex after a turn and has no rollout event.
pub(crate) fn codex_rate_limit_menu_from_lines(lines: &[String]) -> Option<(&str, usize)> {
    let header = lines.iter().rposition(|row| row.trim() == "Approaching rate limits")?;
    let mut rows = lines[header + 1..].iter().map(|row| row.trim_end()).filter(|row| !row.is_empty()).peekable();
    let model = rows.next()?.trim_start().strip_prefix("Switch to ")?.strip_suffix(" for lower credit usage?")?;
    if model.is_empty() || !model.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'.' | b'_')) {
        return None;
    }

    let mut selected = None;
    for (index, label) in [
        format!("1. Switch to {model}"),
        "2. Keep current model".to_owned(),
        "3. Keep current model (never show again)".to_owned(),
    ].iter().enumerate() {
        let line = rows.next()?;
        let row = line.trim_start();
        let (highlighted, row) = match row.strip_prefix("› ") {
            Some(row) => (true, row),
            None => (false, row),
        };
        let description = row.strip_prefix(label)?;
        if !description.is_empty() {
            if !description.starts_with("  ") {
                return None;
            }
            // Codex wraps help text under its own column on an 80-column
            // pane. Only consume continuations at that exact indentation.
            // The selection chevron takes one terminal cell, not three bytes.
            let column = line.chars().count() - description.trim_start().chars().count();
            while rows.next_if(|next| next.len() - next.trim_start().len() == column).is_some() {}
        }
        if highlighted && selected.replace(index).is_some() {
            return None;
        }
    }
    if rows.next()?.trim_start() != "enter select · esc back" || rows.next().is_some() {
        return None;
    }
    Some((model, selected?))
}

pub(crate) fn mark_run_done(run: &mut AgentRun) {
    finish_turn(run, true);
}

/// A turn that only answered a `/sync` ended: the same bookkeeping, but no
/// review ping and no jj description change. Nothing new is ready for review.
pub(crate) fn mark_run_done_quietly(run: &mut AgentRun) {
    finish_turn(run, false);
}

fn finish_turn(run: &mut AgentRun, announce: bool) {
    if run.status != AgentStatus::Done {
        run.status = AgentStatus::Done;
        run.completed_at = Some(Instant::now());
        // Capture the run's token usage from the backend's own session log now
        // the turn is complete (interactive PTYs expose no usage stream).
        // `poll_token_usage` reads it off the App loop and saves it to run.json
        // as `tokens`, so telemetry has a cost signal; without this native runs
        // report zero.
        run.tokens_due = true;
        // Record where this run's time and tokens went (off the App loop; the
        // thread only writes the run's timeline.jsonl).
        if !cfg!(test) {
            let mut request = crate::timeline::TimelineRequest::for_run(&run.cwd, run);
            std::thread::spawn(move || {
                request.repo_root = dashboard_root(&request.cwd);
                let _ = crate::timeline::compute_timeline(&request);
            });
            // A helper's answer goes to the agent that started it.
            if announce {
                crate::helpers::spawn_helper_reply(run);
            }
        }
        run.needs_permission = false;
        run.needs_user_input = false;
        run.wait_signal = None;
        if announce {
            if agent_awaits_merge(run) && !run.has_merge_conflict() && !run.delivery.required {
                // An empty workspace is common for ordinary conversations.
                // Defer the notification until its own change check returns.
                // Viewing an earlier diff cannot cover edits from this turn.
                run.reviewed_at = None;
                run.integration.changes = WorkspaceChanges::Checking;
            } else {
                announce_finished_run(run);
            }
        }
        // Reflect the transition in the workspace's jj description so `jj log`
        // (and any agent reading it) sees this turn end. Best-effort,
        // jj runs only; skipped for the main agent and in tests (no workspace).
        if announce {
            describe_workspace_status(run, "done");
        }
    }
}

/// Once per completed turn. Reopening a dashboard or looking at the diff
/// again must never fire another notification.
pub(crate) fn announce_finished_run(run: &AgentRun) {
    if !run.pinned && !run.is_pinned_planner() {
        play_completion_sound();
        notify_run(run, agent_status_label(run));
    }
}

/// A manual `/compact` ended (`SignalState::Compacted`) while the row said
/// Running: the agent is at its prompt and no turn is running, and no `Stop` is
/// coming. A wait the row shows (a question, an interrupt, a failed turn) still
/// stands, since compacting answers none of them. Otherwise the row goes back to
/// done without the review ping: a compaction is not new work, and the turn
/// before it already rang. Returns whether the row changed.
pub(crate) fn settle_after_compaction(run: &mut AgentRun) -> bool {
    if run.status != AgentStatus::Running || run.wait_signal.is_some() {
        return false;
    }
    run.status = AgentStatus::Done;
    run.completed_at = Some(Instant::now());
    run.needs_permission = false;
    run.needs_user_input = false;
    true
}

/// A worker whose process exited AFTER its turn had ended (the run was Done and
/// idle). The run STAYS Done: the work it reported is intact and must remain
/// reviewable and mergeable, and a clean exit after completion is not a new
/// failure. What changes is the pane: the caller drops the dead terminal so a
/// keystroke can no longer be swallowed by a corpse, and the static card says
/// what happened instead of showing a frozen screen.
pub(crate) fn mark_worker_gone_after_done(run: &mut AgentRun, exit_code: u32) {
    run.needs_permission = false;
    run.needs_user_input = false;
    run.wait_signal = None;
    run.worker_exit_note = Some(format!(
        "worker exited after finishing its turn ({}); resume to continue the conversation",
        describe_exit_code(exit_code)
    ));
    // The turn already finished and was announced. Keep the exit detail in
    // the card without sending a second, contradictory failure notification.
}

pub(crate) fn terminal_looks_ready_for_input_from_lines(
    backend: Backend,
    lines: &[String],
) -> bool {
    if terminal_needs_permission_from_lines(backend, lines) {
        return false;
    }
    if terminal_needs_user_input_from_lines(backend, lines) {
        // Waiting on a question, not "done".
        return false;
    }
    // At its composer with no spinner above it. Read from the bottom twelve
    // rows, a lead's agent list under Claude's footer hid the spinner while
    // the footer stayed in view, so a working lead read as ready.
    terminal_at_idle_prompt(backend, lines)
}

/// opencode draws its hints as a compact footer strip. Anything appreciably
/// wider than this is the agent talking, not chrome.
const OPENCODE_FOOTER_MAX_WIDTH: usize = 80;

/// Returns true if the given line looks like static footer/chrome text that
/// the agent only renders while idle at its prompt.
pub(crate) fn looks_like_idle_chrome(backend: Backend, line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let common = [
        "shift+tab to cycle",
        "shift+tab for plan",
        "bypass permissions on",
        "bypass permissions off",
        "/help for commands",
        "tab to switch agent",
        "press up to edit",
        "esc to clear",
    ];
    if backend != Backend::Antigravity && common.iter().any(|c| lower.contains(c)) {
        return true;
    }
    match backend {
        // The mode footer leads with the mode's glyph, and drops its
        // "(shift+tab to cycle)" once it lists anything else (2.1.328:
        // `⏸ manual mode on · 1 monitor · ↓ to manage`).
        Backend::Claude => {
            let head = lower.trim_start();
            lower.contains("(shift+tab")
                || head.starts_with("? for shortcuts")
                || head
                    .strip_prefix("\u{23f5}\u{23f5} ")
                    .or_else(|| head.strip_prefix("\u{23f8} "))
                    .is_some_and(|mode| {
                        [
                            "manual mode on",
                            "plan mode on",
                            "accept edits on",
                            "auto mode on",
                            "don't ask on",
                        ]
                        .iter()
                        .any(|label| mode.starts_with(label))
                    })
        }
        Backend::Antigravity => lower
            .trim_start()
            .strip_prefix("? for shortcuts")
            .is_some_and(|rest| {
                rest.is_empty()
                    || rest.starts_with("  ")
                    || line.chars().count() <= OPENCODE_FOOTER_MAX_WIDTH
            }),
        // opencode's idle footer: the status/help hints it draws under the
        // composer. Every one of these used to be a bare substring test against
        // the whole line, so an agent WRITING about "ctrl+c" or "the tab bar" —
        // or any line at all containing "/help" — read as an idle footer. Prose
        // runs long and footers do not, so require footer width first; that
        // alone removes the overwhelming majority of the false hits.
        Backend::Opencode => {
            line.chars().count() <= OPENCODE_FOOTER_MAX_WIDTH
                && (lower.contains("/help")
                    || lower.contains("ctrl+")
                    || lower.starts_with("tab ")
                    || lower.contains(" \u{00b7} opencode"))
        }
        Backend::Codex => {
            // Codex idle markers seen in the wild:
            //   "Worked for 4m 46s"        - turn-end summary line
            //   "/ps to view"              - background-jobs hint
            //   "/stop to close"           - same hint, separate token
            //   "/ for commands"           - slash-help hint
            //   "ctrl+j newline"           - input-area hint
            //   "← for agents · ? for shortcuts"  - 0.170 hint row under the bar
            //   "⚠ 7 warnings · f2 to view"  - warning badge, on the hint row or
            //                                  (older, narrow) the status bar
            //   "<model> <effort> ... · <cwd>"  - bottom status bar
            if lower.contains("worked for ")
                || lower.contains("/ps to view")
                || lower.contains("/stop to close")
                || lower.contains("/ for commands")
                || lower == "esc again to edit previous message"
                || lower.contains("ctrl+j newline")
                || lower.contains("? for shortcuts")
                || lower.contains("f2 to view")
            {
                return true;
            }
            // Status bar pattern: "<model> <effort> ... · <cwd>". Anchored to the
            // bar SHAPE so ordinary output containing " · " and a slash (e.g.
            // "foo · bar /usr/lib") cannot masquerade as the idle status bar — a
            // false "ready" there marks a working Codex agent done mid-turn.
            looks_like_codex_status_bar(&lower)
        }
    }
}

/// True when `lower` is Codex's bottom status bar, which ends with the cwd after a
/// " · " separator, or (Codex 0.169) with the cwd and then the thread's title. We
/// require that cwd segment to be a single path-like token (starts with `~/` or
/// `/`, no embedded spaces) so it matches the real bar and not arbitrary prose
/// that merely contains " · " and a slash somewhere.
fn looks_like_codex_status_bar(lower: &str) -> bool {
    if lower.contains("interrupt") {
        return false;
    }
    let path = |segment: &str| {
        let segment = segment.trim();
        (segment.starts_with("~/") || segment.starts_with('/')) && !segment.contains(' ')
    };
    let after_model: Vec<&str> = lower.split(" \u{00b7} ").skip(1).collect();
    match after_model.as_slice() {
        [] => false,
        [.., cwd, _title] if path(cwd) => true,
        [.., last] => path(last),
    }
}

/// The most recent non-empty lines with the BACKEND'S OWN CHROME removed, newest
/// first.
///
/// Without this, "the last thing on screen" meant something different per
/// backend. Claude's composer floats above blank rows, so its last line really is
/// the agent's last word. Codex pins a status bar and a composer to the bottom of
/// the pane, so its last line is always `gpt-5.5 xhigh · ~/some/path` — the
/// agent's actual closing question sat two rows up and was never once examined.
pub(crate) fn recent_agent_lines(backend: Backend, lines: &[String], take: usize) -> Vec<String> {
    lines
        .iter()
        .rev()
        .map(|line| normalize_terminal_line(line))
        .filter(|line| !line.is_empty())
        .filter(|line| !looks_like_idle_chrome(backend, line))
        .filter(|line| !looks_like_agent_prompt(backend, line))
        .filter(|line| !(backend == Backend::Claude && looks_like_claude_tip(line)))
        .take(take)
        .collect()
}

/// True when an opencode pane looks like it is sitting at rest rather than
/// mid-output, the precondition for reading a trailing line as a question:
/// blank rows under its composer, or its idle footer in the bottom rows.
/// Claude and Codex are at rest when their composer is found
/// (`rows_above_composer`).
pub(crate) fn cursor_at_rest(backend: Backend, lines: &[String]) -> bool {
    let tail_blank = lines
        .iter()
        .rev()
        .take(3)
        .any(|line| normalize_terminal_line(line).is_empty());
    if tail_blank || lines.len() <= 6 {
        return true;
    }
    lines
        .iter()
        .rev()
        .take(4)
        .any(|line| looks_like_idle_chrome(backend, line))
}

pub(crate) fn terminal_needs_user_input_from_lines(backend: Backend, lines: &[String]) -> bool {
    // The most recent lines the AGENT wrote, newest first. Claude and Codex
    // ask at their composer, so these are the rows above it: counted from the
    // screen's bottom, Claude 2.1.328's agent list under its footer stood in
    // for them, so a lead's closing question was never seen and a teammate
    // described as "Which would you pick?" read as one. Their question menus
    // take the composer's place and report through hooks (signals.rs) and the
    // Codex rollout instead.
    let recent_rev = recent_agent_lines(backend, rows_above_composer(backend, lines), 6);
    if recent_rev.is_empty() {
        return false;
    }

    let last = recent_rev[0].as_str();
    // Guard against false positives from chatty multi-paragraph output: the
    // closing line should be short.
    if last.chars().count() > 120 {
        return false;
    }

    // Suppress when the agent is clearly mid-work.
    if recent_rev.iter().any(|line| looks_busy_for(backend, line)) {
        return false;
    }
    // "What should Claude do instead?" is the interrupt receipt, which
    // `terminal_interrupted_from_lines` owns.
    if backend == Backend::Claude && looks_like_interrupt_receipt(last) {
        return false;
    }

    // Is the backend parked at its composer, or still emitting? A Claude or
    // Codex composer on screen is the answer; opencode's has no anchor, so its
    // bottom rows are read. Only an explicit numbered selection menu overrides
    // a "still emitting" read.
    let cursor_near_bottom = backend != Backend::Opencode || cursor_at_rest(backend, lines);
    if !cursor_near_bottom && !has_numbered_menu_pattern(&recent_rev) {
        return false;
    }

    // A trailing '?' is a question prompt ONLY when the cursor is idle at the
    // bottom. Previously any line ending in '?' returned true, so ordinary
    // mid-turn prose ("So what does this do?") spuriously flipped the worker into
    // the amber needs-input state. Gating on `cursor_near_bottom` keeps real
    // questions (which end at an idle prompt) while dropping rhetorical ones.
    if cursor_near_bottom && last.trim_end().ends_with('?') {
        return true;
    }

    let lower = last.to_ascii_lowercase();
    let cues = [
        "what would you like",
        "how should i",
        "which would you",
        "can you clarify",
        "please confirm",
        "choose one",
        "select",
    ];
    if cues.iter().any(|cue| lower.contains(cue)) {
        return true;
    }

    if has_numbered_menu_pattern(&recent_rev) {
        return true;
    }

    false
}

pub(crate) fn has_numbered_menu_pattern(recent_rev: &[String]) -> bool {
    // recent_rev holds the most recent non-empty lines (most recent first).
    // Require at least two DISTINCT numeric options (1 and 2, or 1 and 3, etc.)
    // so a real numbered list inside agent output doesn't trip us. Also accept
    // a leading "❯ N." (cursor) plus another N. as a strong selection signal.
    let mut seen_indices = std::collections::HashSet::new();
    let mut saw_cursor_option = false;
    for line in recent_rev.iter().take(8) {
        let stripped = line
            .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{276f}' || c == '\u{25b8}');
        if line.starts_with("\u{276f} ") || line.starts_with("\u{25b8} ") {
            saw_cursor_option = true;
        }
        for n in 1u8..=9 {
            let prefix_dot = format!("{n}.");
            let prefix_paren = format!("{n})");
            if stripped.starts_with(&prefix_dot) || stripped.starts_with(&prefix_paren) {
                seen_indices.insert(n);
            }
        }
    }
    seen_indices.len() >= 2 || (saw_cursor_option && !seen_indices.is_empty())
}

pub(crate) fn terminal_needs_permission_from_lines(backend: Backend, lines: &[String]) -> bool {
    // Claude's permission dialog replaces its spinner (checked on 2.1.318), so
    // a visible spinner means the turn is running, whatever text sits above it.
    // Without this, a tip or a tool line full of permission words held a working
    // agent at "needs permission" for its whole turn, since this is re-read
    // every tick.
    if backend == Backend::Claude && recent_lines_look_busy(backend, lines) {
        return false;
    }
    // A permission prompt REPLACES the composer, so a pane parked at its
    // composer is not on one, whatever its recent output says. The footer
    // ("bypass permissions on", Codex's status bar) is drawn under the composer
    // only; a menu's "❯ 1. Yes" looks like a composer line, so the composer and
    // the footer under it are the test. Claude explaining that "Apple has to
    // grant the CarPlay permission, which you request", and a Codex diff about
    // "permission to send as the requested address" above its composer, each
    // read as a prompt: the row said so and the phone's reply was refused.
    if idle_footer_showing(backend, lines) {
        return false;
    }
    // Keep the selection cursor: the normal text reader filters out rows
    // starting with it. Ordinary output can discuss permissions or list
    // yes/no choices, even without an idle footer (e.g. during a resize).
    let recent: Vec<String> = lines
        .iter()
        .rev()
        .map(|line| normalize_terminal_line(line).to_ascii_lowercase())
        .filter(|line| !line.is_empty())
        .take(14)
        .collect();
    if looks_like_yes_no_menu(&recent) {
        return true;
    }
    if recent.iter().any(|row| {
        row.starts_with("press enter to approve ") || row.starts_with("press y to approve ")
    }) {
        return true;
    }
    match backend {
        Backend::Claude => {
            recent.iter().any(|row| row.trim_start_matches('❯').trim() == "no, exit")
                && recent.iter().any(|row| row.trim_start_matches('❯').trim() == "yes, i trust this folder")
        }
        Backend::Codex => {
            recent.iter().any(|row| row.starts_with("trust this folder?"))
                && recent.iter().any(|row| row.ends_with(". trust and continue"))
                && recent.iter().any(|row| {
                    row.strip_prefix('›').is_some_and(is_numbered_option)
                })
        }
        Backend::Opencode => {
            recent.iter().any(|row| {
                row.contains("allow once")
                    && (row.contains("always allow") || row.contains("allow always"))
                    && row.contains("reject")
            }) && recent.iter().any(|row| row.starts_with("enter confirm"))
        }
        Backend::Antigravity => recent.iter().any(|row| {
            (row.ends_with("[y/n]") || row.ends_with("(y/n)"))
                && contains_any_word(row, &["allow", "approve", "proceed", "permission"])
        }),
    }
}

/// A cursor on a numbered choice plus Yes and No options. Some permission
/// menus offer several ways to say Yes before the No option.
fn looks_like_yes_no_menu(recent_rev: &[String]) -> bool {
    let mut saw_cursor = false;
    let mut saw_yes_option = false;
    let mut saw_no_option = false;
    for line in recent_rev {
        let option = line.trim_start_matches(['❯', '›', '>']).trim_start();
        if !is_numbered_option(option) {
            continue;
        }
        saw_cursor |= option.len() < line.len();
        let (number, label) = option.split_once(['.', ')']).unwrap();
        let label = label.trim_start();
        let first_word = label.split(|ch: char| !ch.is_ascii_alphabetic()).next();
        saw_yes_option |= number == "1" && first_word == Some("yes");
        saw_no_option |= number != "1"
            && (first_word == Some("no") || label.starts_with("don't ") || label.starts_with("do not "));
    }
    saw_cursor && saw_yes_option && saw_no_option
}

pub(crate) fn looks_busy(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    // Be specific about what "busy" looks like to avoid false positives on
    // status lines that incidentally contain words like "running" (e.g.
    // codex's "1 background terminal running · /ps to view"). The agents'
    // actual busy spinners always advertise an interrupt key.
    lower.contains("esc to interrupt")
        || lower.contains("esc interrupt")
        || lower.contains("esc again to interrupt")
        || lower.contains("ctrl-c to interrupt")
        || lower.contains("ctrl+c to interrupt")
        || lower.contains("thinking...")
        || lower.contains("working...")
        || lower.contains("running...")
        // Spinner timers like "Thinking (15s)" / "Working (3s)": the marker is
        // immediately followed by an elapsed-time DIGIT. Requiring the digit avoids
        // matching prose such as "running (CI)" or "thinking (about X)", which would
        // otherwise hold a genuinely-idle worker out of completion detection.
        || busy_timer_after(&lower, "thinking (")
        || busy_timer_after(&lower, "working (")
        || busy_timer_after(&lower, "running (")
        || looks_like_claude_spinner(line)
}

pub(crate) fn looks_busy_for(backend: Backend, line: &str) -> bool {
    if looks_busy(line) {
        return true;
    }
    match backend {
        Backend::Opencode => {
            let lower = line.to_ascii_lowercase();
            lower.contains("esc interrupt") || lower.contains("esc again to interrupt")
        }
        Backend::Antigravity => line.to_ascii_lowercase().contains("esc to cancel"),
        Backend::Claude | Backend::Codex => false,
    }
}

/// Claude Code's spinner row since its interrupt hint left it (2.1.318):
/// `✢ Bootstrapping… (1s · ↓ 38 tokens)`. A spinner glyph, the verb, an
/// ellipsis, then nothing or the elapsed-time readout. None of the markers
/// above match it, so every "a spinner means it is working" check was dead for
/// Claude. The finished-turn row (`✻ Churned for 4s · done 2:08 AM`) has no
/// ellipsis and never matches.
fn looks_like_claude_spinner(line: &str) -> bool {
    let line = line.trim_start();
    let mut chars = line.chars();
    if !chars.next().is_some_and(is_claude_spinner_glyph) {
        return false;
    }
    let Some((verb, after)) = chars.as_str().trim_start().split_once('\u{2026}') else {
        return false;
    };
    let verb_shaped = !verb.is_empty()
        && verb.chars().count() <= 40
        && verb
            .chars()
            .all(|ch| ch.is_alphabetic() || matches!(ch, ' ' | '-' | '\''));
    let after = after.trim_start();
    verb_shaped
        && (after.is_empty()
            || after
                .strip_prefix('(')
                .is_some_and(|readout| readout.starts_with(|ch: char| ch.is_ascii_digit())))
}

fn is_claude_spinner_glyph(glyph: char) -> bool {
    matches!(glyph, '·' | '✢' | '✳' | '✶' | '✻' | '✽' | '*')
}

/// Claude Code's hint row under its spinner (`⎿  Tip: Use /permissions to
/// pre-approve and pre-deny bash, edit, and MCP tools`). Claude wrote it, not
/// the agent, and that one tip reads as a permission request word for word.
fn looks_like_claude_tip(line: &str) -> bool {
    line.trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{23bf}')
        .starts_with("Tip:")
}

/// True when `marker` (e.g. "thinking (") appears in `lower` immediately followed
/// by a digit — the shape of a spinner's elapsed-time readout, not free prose.
fn busy_timer_after(lower: &str, marker: &str) -> bool {
    lower.split(marker).skip(1).any(|rest| {
        rest.trim_start()
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit())
    })
}

pub(crate) fn looks_like_agent_prompt(backend: Backend, line: &str) -> bool {
    match backend {
        Backend::Claude => {
            line == ">"
                || line.starts_with("> ")
                || line.starts_with("❯ ")
                || line.starts_with("› ")
                || line.contains("Type a message")
        }
        Backend::Codex => {
            line == "›"
                || line.starts_with("› ")
                || line.starts_with("> ")
                || line.contains("Type a message")
        }
        Backend::Opencode => {
            line == ">"
                || line.starts_with("> ")
                || line.starts_with("❯ ")
                || line.contains("Type a message")
        }
        Backend::Antigravity => line == ">" || line.starts_with("> "),
    }
}

pub(crate) fn normalize_terminal_line(line: &str) -> String {
    line.chars()
        .filter(|ch| !ch.is_control() || ch.is_whitespace())
        .collect::<String>()
        .trim()
        .to_string()
}

pub(crate) fn contains_any_word(text: &str, words: &[&str]) -> bool {
    words.iter().any(|word| contains_word(text, word))
}

pub(crate) fn contains_word(text: &str, word: &str) -> bool {
    text.split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(|part| part == word)
}

/// True when a Claude Code pane shows the receipt it prints after the user
/// interrupts a turn (Esc, or rejecting a tool call):
///
///   ⎿  Interrupted · What should Claude do instead?
///
/// The turn is over and the agent is parked at its composer, but NO lifecycle
/// hook says so — verified against claude 2.1.278: neither `Stop` nor the
/// `idle_prompt` notification fires after an interrupt, for as long as you wait.
/// The receipt is the only trace, so this is the one place completion-adjacent
/// state is read off the screen. The `?`-question detector above never caught it
/// because the composer's rule lines sit between the receipt and the cursor.
pub(crate) fn terminal_interrupted_from_lines(backend: Backend, lines: &[String]) -> bool {
    if !matches!(backend, Backend::Claude) {
        return false;
    }
    // Above the composer: with a list of agents under Claude's footer, the
    // receipt left a window counted from the screen's bottom.
    let recent: Vec<String> = rows_above_composer(backend, lines)
        .iter()
        .rev()
        .map(|line| normalize_terminal_line(line))
        .filter(|line| !line.is_empty())
        .take(12)
        .collect();
    // A visible spinner means a NEW turn is under way below an old receipt.
    if recent.iter().any(|line| looks_busy(line)) {
        return false;
    }
    recent.iter().any(|line| looks_like_interrupt_receipt(line))
}

pub(crate) fn looks_like_interrupt_receipt(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let lower = lower.trim_start_matches(|ch: char| {
        ch.is_whitespace() || matches!(ch, '\u{23bf}' | '\u{2514}' | '\u{23a3}' | '\u{2937}')
    });
    lower.starts_with("interrupted")
        && (lower.contains("what should claude do instead")
            || lower.starts_with("interrupted by user")
            || lower == "interrupted")
}

/// True when the pane shows the backend's composer with the footer it draws
/// under the composer only, so nothing (no permission prompt, no question) has
/// replaced it.
///
/// Claude and Codex are found by their composer, not by the screen's last
/// rows. Claude 2.1.328 draws more under its footer: right-aligned status rows
/// (`◎ /goal active (1h)`, `/rc active`), a blank row, then one row per
/// teammate or background agent (`● main`, `◯ antigravity-backend  Waiting for
/// agy authorization code`, `↓ 4 more`). With a few agents the footer left the
/// last three rows, and the keyword reader took an agent's row plus the lead's
/// "no change" for a permission request: the phone's messages to an idle lead
/// were refused.
fn idle_footer_showing(backend: Backend, lines: &[String]) -> bool {
    let rows: Vec<String> = lines.iter().map(|line| normalize_terminal_line(line)).collect();
    match backend {
        Backend::Claude => claude_composer_top(&rows).is_some(),
        Backend::Codex => codex_composer_row(&rows).is_some(),
        Backend::Opencode | Backend::Antigravity => rows
            .iter()
            .rev()
            .filter(|row| !row.is_empty())
            .take(3)
            .any(|row| looks_like_idle_chrome(backend, row)),
    }
}

/// The rows above the backend's composer, where its spinner, its last words
/// and its receipts are. Claude Code 2.1.328 draws a block of varying height
/// under the composer (footer, status rows, one row per agent), so a window
/// counted from the screen's bottom lost the lead's spinner behind its agent
/// list. Claude and Codex draw their composer for the whole of a turn and at
/// rest, and only a dialog takes its place: with no composer on screen there
/// are no rows. opencode and Antigravity draw nothing under their composer
/// that varies, so the whole screen counts.
pub(crate) fn rows_above_composer(backend: Backend, lines: &[String]) -> &[String] {
    let rows = || lines.iter().map(|line| normalize_terminal_line(line)).collect::<Vec<_>>();
    let composer = match backend {
        Backend::Claude => claude_composer_top(&rows()),
        Backend::Codex => codex_composer_row(&rows()),
        Backend::Opencode | Backend::Antigravity => return lines,
    };
    composer.map_or(&[], |row| &lines[..row])
}

/// Whether Claude Code's, Codex's or Antigravity's composer is on screen: the
/// CLI has drawn its input box and text typed now goes into it. A CLI that is
/// still starting has not, and keeps what it is sent, drops the Enter, or
/// rejects built-in slash commands before its session connects.
pub(crate) fn terminal_composer_shown(backend: Backend, lines: &[String]) -> bool {
    let rows = lines.iter().map(|line| normalize_terminal_line(line)).collect::<Vec<_>>();
    match backend {
        Backend::Claude => claude_composer_top(&rows).is_some(),
        // `codex resume` draws its composer under "Resuming session…" at once
        // and loads the conversation about 2 s later (0.170). Its goal dialog
        // comes with the conversation, so what is typed before goes to it.
        Backend::Codex => {
            codex_composer_row(&rows).is_some() && !rows.iter().any(|row| row.starts_with("Resuming session"))
        }
        Backend::Antigravity => antigravity_composer_ready(&rows),
        Backend::Opencode => true,
    }
}

/// After a possible block, require a visible input target. OpenCode accepts
/// input during startup, but that alone does not prove a picker has closed.
pub(crate) fn terminal_input_ready(backend: Backend, lines: &[String]) -> bool {
    match backend {
        Backend::Opencode => terminal_at_idle_prompt(backend, lines),
        _ => terminal_composer_shown(backend, lines),
    }
}

/// Where Claude Code's composer box starts (its top rule), when the box is on
/// screen: its last two rules enclose the `❯` input row (with the rows its
/// text wraps onto), and the mode footer is among the rows under the box. A
/// permission dialog or a menu takes the box's place and keeps at most its top
/// rule under it (2.1.328, labelled `View teammates` when there are
/// teammates), and a menu's `❯ 1. Yes` is an option, never an input row.
fn claude_composer_top(rows: &[String]) -> Option<usize> {
    let bottom = rows.iter().rposition(|row| is_claude_rule(row))?;
    let top = rows[..bottom].iter().rposition(|row| is_claude_rule(row))?;
    let is_input = rows[top + 1..bottom].iter().any(|row| {
        row.strip_prefix('\u{276f}')
            .is_some_and(|text| !is_numbered_option(text))
    });
    let footer = rows[bottom + 1..]
        .iter()
        .any(|row| looks_like_idle_chrome(Backend::Claude, row));
    (is_input && footer).then_some(top)
}

/// A rule Claude Code draws across the pane above and below its composer,
/// with or without a label set into it (`──── View teammates: … ─`).
fn is_claude_rule(row: &str) -> bool {
    row.starts_with("\u{2500}\u{2500}") && row.ends_with('\u{2500}')
}

/// Codex's composer row, when it is on screen: its last `›` row is the input
/// (an approval, the trust dialog and every picker put the cursor on a
/// numbered option instead), and the pane's last row is its status bar or
/// hint row, which Codex draws under the composer only.
fn codex_composer_row(rows: &[String]) -> Option<usize> {
    let input = rows.iter().rposition(|row| row.starts_with('\u{203a}'))?;
    let is_input = !is_numbered_option(&rows[input]['\u{203a}'.len_utf8()..]);
    let footer = rows
        .iter()
        .rev()
        .find(|row| !row.is_empty())
        .is_some_and(|row| looks_like_idle_chrome(Backend::Codex, row));
    (is_input && footer).then_some(input)
}

/// `1. Yes`, `2) No`: a menu option after its cursor glyph.
fn is_numbered_option(text: &str) -> bool {
    let text = text.trim_start();
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    digits > 0 && matches!(text[digits..].chars().next(), Some('.' | ')'))
}

/// What keeps text typed into a pane from reaching the agent as a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InputBlock {
    RateLimitPrompt,
    PermissionPrompt,
    GoalMenu,
    MenuOpen,
    ComposerNotEmpty,
}

impl InputBlock {
    pub(crate) fn code(self) -> FailCode {
        match self {
            Self::RateLimitPrompt => FailCode::RateLimitPrompt,
            Self::PermissionPrompt => FailCode::PermissionPrompt,
            Self::GoalMenu => FailCode::GoalMenu,
            Self::MenuOpen => FailCode::MenuOpen,
            Self::ComposerNotEmpty => FailCode::ComposerNotEmpty,
        }
    }

    pub(crate) fn reason(self) -> &'static str {
        match self {
            Self::RateLimitPrompt => "answer the Codex rate-limit prompt first",
            Self::PermissionPrompt => {
                "the agent is waiting for approval. Open its Terminal to review the prompt, then retry"
            }
            Self::GoalMenu => "Codex is asking whether to replace its goal. Answer it first",
            Self::MenuOpen => "a menu is open. Review it in the terminal before sending",
            Self::ComposerNotEmpty => {
                "its input box already has text. Send or clear it in the Terminal, then retry"
            }
        }
    }
}

/// Why text typed into this pane would NOT reach the agent as a message, if it
/// would not: a permission prompt or a menu (Claude's `/config`, `/model`, a
/// picker, Codex's selection lists and goal dialogs) owns the keyboard, and
/// typing into it filters a search box or picks an option instead. Read off
/// the bottom rows, where every such panel keeps its key hints; the composer's
/// own footer and a running turn's "esc to interrupt" never match. Used before
/// a remote message (the phone, the web board) is typed into a pane.
pub(crate) fn terminal_composer_blocked(backend: Backend, lines: &[String]) -> Option<InputBlock> {
    if backend == Backend::Codex && codex_rate_limit_menu_from_lines(lines).is_some() {
        return Some(InputBlock::RateLimitPrompt);
    }
    if terminal_needs_permission_from_lines(backend, lines) {
        return Some(InputBlock::PermissionPrompt);
    }
    if backend == Backend::Codex && codex_goal_menu_from_lines(lines).is_some() {
        return Some(InputBlock::GoalMenu);
    }
    const MENU_HINTS: [&str; 11] = [
        "esc to close",
        "esc to clear",
        "esc to cancel",
        "esc to exit",
        "esc to go back",
        "enter to select",
        "enter/↓ to select",
        "enter/space to change",
        "enter to confirm",
        "type to filter",
        // Codex 0.170's dialogs ("Resume paused goal?", "Replace goal?"):
        // Enter picks the highlighted option, so a typed message's Enter
        // resumed the old goal and the message was gone.
        "enter select · esc back",
    ];
    let rows: Vec<String> = lines
        .iter()
        .map(|line| normalize_terminal_line(line).to_lowercase())
        .filter(|line| !line.is_empty())
        .collect();
    if backend == Backend::Antigravity {
        let bottom: Vec<&str> = rows.iter().rev().take(12).map(String::as_str).collect();
        let ask_action = bottom
            .iter()
            .any(|line| line.contains("chat about this") || line.contains("submit answers"));
        let ask_nav = bottom
            .iter()
            .any(|line| line.contains("↑/↓ navigate") || line.contains("space toggle"));
        if ask_action && ask_nav {
            return Some(InputBlock::PermissionPrompt);
        }
    }
    // Help text in a previous reply (or in the prompt being pasted) is
    // not a picker. Keep checking beneath the input for live menu hints.
    let footer_start = match backend {
        Backend::Codex => codex_composer_row(&rows).map(|at| at + 1),
        Backend::Claude => claude_composer_top(&rows)
            .and_then(|_| rows.iter().rposition(|row| is_claude_rule(row)))
            .map(|at| at + 1),
        _ => None,
    };
    let menu_open = rows[footer_start.unwrap_or(0)..]
        .iter()
        .rev()
        .take(6)
        .any(|line| {
            MENU_HINTS.iter().any(|&hint| {
                if backend == Backend::Antigravity
                    && matches!(hint, "esc to cancel" | "esc to clear")
                {
                    return false;
                }
                line.contains(hint)
            })
                // Every Antigravity picker and panel has this hint row:
                // `↑/↓ Navigate · enter Select`, `enter Select  esc Go Back`.
                || (backend == Backend::Antigravity
                    && (line.contains("↑/↓ navigate")
                        || line.contains("esc go back")
                        || line.contains("enter select")
                        || line.contains("select a model")))
        });
    menu_open.then_some(InputBlock::MenuOpen)
}

/// Codex 0.170 asks `Resume paused goal?` when it reopens a conversation whose
/// goal is paused, over the composer, with `1. Resume goal` highlighted.
pub(crate) fn codex_paused_goal_dialog(lines: &[String]) -> bool {
    let rows: Vec<String> = lines.iter().map(|line| normalize_terminal_line(line)).collect();
    rows.iter().rposition(|row| row.ends_with("Resume paused goal?")).is_some_and(|title| {
        let below = &rows[title + 1..];
        below.iter().any(|row| row.contains("2. Leave paused"))
            && below.iter().any(|row| row.ends_with("enter select · esc back"))
    })
}

/// Whether the composer already holds text: a draft someone is writing, or a
/// message whose Enter never arrived. A message typed now would be glued onto
/// it. The cells' style tells typed text from hints. Codex (0.170) draws its
/// placeholder dim. Claude Code (2.1.348) draws its placeholder (`Try "…"`),
/// suggested next prompt and `Press up to edit queued messages` in an explicit
/// gray RGB, and typed text, `@` mentions and `[Pasted text #1]` in the
/// default color. Only the name of a typed `/command` gets a color of its own.
pub(crate) fn composer_has_draft(backend: Backend, rows: &[Vec<StyledTerminalCell>]) -> bool {
    let plain: Vec<String> = rows
        .iter()
        .map(|cells| normalize_terminal_line(&cells.iter().map(|cell| cell.contents.as_str()).collect::<String>()))
        .collect();
    let typed = |cells: &[StyledTerminalCell]| {
        cells.iter().any(|cell| !cell.dim && !cell.contents.as_str().trim().is_empty())
    };
    let after = |cells: &[StyledTerminalCell], glyph: &str| {
        cells
            .iter()
            .position(|cell| cell.contents.as_str() == glyph)
            .is_some_and(|at| typed(&cells[at + 1..]))
    };
    match backend {
        Backend::Claude => {
            let Some(top) = claude_composer_top(&plain) else {
                return false;
            };
            let Some(bottom) = plain.iter().rposition(|row| is_claude_rule(row)) else {
                return false;
            };
            let Some(input) = (top + 1..bottom).find(|&row| plain[row].starts_with('\u{276f}')) else {
                return false;
            };
            let plain_typed = |cells: &[StyledTerminalCell]| {
                cells.iter().any(|cell| {
                    !cell.dim && cell.fg == vt100::Color::Default && !cell.contents.as_str().trim().is_empty()
                })
            };
            let Some(prompt) = rows[input].iter().position(|cell| cell.contents.as_str() == "\u{276f}") else {
                return false;
            };
            let first = rows[input][prompt + 1..].iter().find(|cell| !cell.contents.as_str().trim().is_empty());
            // The rows under the input row are the draft's own lines.
            first.is_some_and(|cell| !cell.dim && cell.contents.as_str() == "/")
                || plain_typed(&rows[input][prompt + 1..])
                || rows[input + 1..bottom].iter().any(|cells| plain_typed(cells))
        }
        Backend::Codex => codex_composer_row(&plain).is_some_and(|row| after(&rows[row], "\u{203a}")),
        Backend::Antigravity => {
            let Some((top, bottom)) = antigravity_composer_bounds(&plain) else {
                return false;
            };
            let Some(input) = (top + 1..bottom).find(|&row| plain[row].starts_with('>')) else {
                return false;
            };
            // `agy` renders `> Unknown command: /...` in muted grey RGB while
            // keeping the rejected `/...` token in its edit buffer.
            if plain[input]
                .strip_prefix('>')
                .is_some_and(|rest| rest.trim_start().to_ascii_lowercase().starts_with("unknown command:"))
            {
                return true;
            }
            // Idle `? for shortcuts` only shows while the input box is empty;
            // placeholders (`Auto mode: …`, `Nothing to compact yet.`) use
            // explicit muted RGB whereas typed text uses default foreground.
            if plain[bottom + 1..]
                .iter()
                .any(|row| row.to_ascii_lowercase().starts_with("? for shortcuts"))
            {
                return false;
            }
            let agy_typed = |cells: &[StyledTerminalCell]| {
                cells.iter().any(|cell| {
                    !cell.dim
                        && cell.fg == vt100::Color::Default
                        && !cell.contents.as_str().trim().is_empty()
                })
            };
            let after_prompt = rows[input]
                .iter()
                .position(|cell| cell.contents.as_str() == ">")
                .is_some_and(|at| agy_typed(&rows[input][at + 1..]));
            after_prompt || rows[input + 1..bottom].iter().any(|cells| agy_typed(cells))
        }
        Backend::Opencode => false,
    }
}

/// Only intact, fully visible input is eligible for a missed Enter. A wrapped
/// or collapsed paste, suggestion or draft with another line stays untouched.
pub(crate) fn exact_single_line_draft(backend: Backend, lines: &[String], text: &str) -> bool {
    let rows: Vec<_> = lines.iter().map(|l| normalize_terminal_line(l)).collect();
    match backend {
        Backend::Claude => claude_composer_top(&rows).is_some_and(|top| {
            let mut content = rows[top + 1..].iter().take_while(|row| !is_claude_rule(row));
            content.next().and_then(|row| row.strip_prefix('❯')).is_some_and(|s| s.trim() == text)
                && content.all(|row| row.is_empty())
        }),
        Backend::Codex => codex_composer_row(&rows).is_some_and(|at| {
            rows[at].strip_prefix('›').is_some_and(|s| s.trim() == text)
                && rows[at + 1..].iter().filter(|s| !s.is_empty()).all(|s| looks_like_idle_chrome(backend, s))
        }),
        _ => false,
    }
}

/// The text in Claude Code's composer, its rows joined: the input row after
/// `❯` and the rows the draft wraps or continues onto.
pub(crate) fn claude_composer_text(lines: &[String]) -> Option<String> {
    let rows: Vec<String> = lines.iter().map(|line| normalize_terminal_line(line)).collect();
    let top = claude_composer_top(&rows)?;
    let bottom = rows.iter().rposition(|row| is_claude_rule(row))?;
    let input = (top + 1..bottom).find(|&row| rows[row].starts_with('\u{276f}'))?;
    let mut text = rows[input]['\u{276f}'.len_utf8()..].to_string();
    for row in &rows[input + 1..bottom] {
        text.push(' ');
        text.push_str(row);
    }
    Some(text)
}

fn is_antigravity_rule(row: &str) -> bool {
    row.chars().count() >= 2 && row.chars().all(|ch| ch == '\u{2500}')
}

fn antigravity_composer_bounds(rows: &[String]) -> Option<(usize, usize)> {
    let bottom = rows.iter().rposition(|row| is_antigravity_rule(row))?;
    let top = rows[..bottom].iter().rposition(|row| is_antigravity_rule(row))?;
    let is_input = rows[top + 1..bottom].iter().any(|row| {
        row.strip_prefix('>')
            .is_some_and(|text| !is_numbered_option(text))
    });
    is_input.then_some((top, bottom))
}

/// True when Antigravity rejected a slash command (`> Unknown command: /...`)
/// and left the rejected command text sitting in its edit buffer.
pub(crate) fn antigravity_unknown_command_in_composer(lines: &[String]) -> bool {
    let rows: Vec<String> = lines.iter().map(|line| normalize_terminal_line(line)).collect();
    let Some((top, bottom)) = antigravity_composer_bounds(&rows) else {
        return false;
    };
    rows[top + 1..bottom].iter().any(|row| {
        row.strip_prefix('>')
            .is_some_and(|rest| rest.trim_start().to_ascii_lowercase().starts_with("unknown command:"))
    })
}

/// Antigravity draws its composer rules (`───`, `>`, `───`, `? for shortcuts`)
/// ~170 ms into launch and `Gemini 4 Neon · high` ~800 ms into launch BEFORE
/// its daemon session connects (`Unknown command: /compact`, or a pasted Enter
/// dropped while `--conversation` loads). Once the session is ready, the status
/// bar adds the session mode (`auto · <model> · <effort>`, `plan · …`, etc.) or
/// an active turn (`esc to cancel`), or the input row fills in its mode
/// placeholder (`> Auto mode: …` / `> Plan mode: …`) or text.
fn antigravity_composer_ready(rows: &[String]) -> bool {
    let Some((top, bottom)) = antigravity_composer_bounds(rows) else {
        return false;
    };
    let footer_ready = rows[bottom + 1..].iter().any(|row| {
        let lower = row.to_ascii_lowercase();
        lower.matches(" \u{b7} ").count() >= 2
            || ["auto \u{b7} ", "plan \u{b7} ", "accept edits \u{b7} ", "manual \u{b7} "]
                .iter()
                .any(|mode| lower.contains(mode))
            || lower
                .strip_prefix("esc to cancel")
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
    });
    if footer_ready {
        return true;
    }
    let has_input_text = rows[top + 1..bottom].iter().any(|row| {
        row.strip_prefix('>')
            .is_some_and(|rest| !rest.trim().is_empty())
    });
    if has_input_text {
        return true;
    }
    // Without the startup logo above `top`, the banner already scrolled away
    // (or this is a minimal test screen); require a non-empty footer or prior row.
    let has_banner = rows[..top]
        .iter()
        .any(|row| row.contains("Antigravity CLI ") || row.contains('\u{2580}') || row.contains('\u{2584}'));
    !has_banner
        && (rows[..top].iter().any(|row| !row.is_empty())
            || rows[bottom + 1..].iter().any(|row| !row.is_empty()))
}

/// Antigravity is compacting the conversation right now: `/compact` runs with
/// `Compacting conversation…` above the composer and `esc to cancel` in its
/// status bar, firing neither `PreInvocation` nor `Stop`.
pub(crate) fn antigravity_compacting_from_lines(lines: &[String]) -> bool {
    if !antigravity_turn_active(lines) {
        return false;
    }
    let rows: Vec<String> = lines.iter().map(|line| normalize_terminal_line(line)).collect();
    let end = antigravity_composer_bounds(&rows).map_or(rows.len(), |(top, _)| top);
    rows[..end]
        .iter()
        .rev()
        .filter(|row| !row.is_empty() && !row.starts_with('>'))
        .take(12)
        .any(|row| row.to_ascii_lowercase().contains("compacting conversation"))
}

/// Antigravity's status bar during a turn: `esc to cancel` on the row right
/// under its composer box, where `? for shortcuts` sits when idle. Its
/// `auto · <model> · <effort>` block shares the row only when the pane is
/// wide enough (about 45 columns; a phone is narrower). The composer stays
/// open under a running turn and queues what is typed, so this is not a menu.
/// Menus and panels replace the composer's bottom rule or hide the status
/// bar. Takes normalized, lowercased, non-empty rows.
fn antigravity_turn_status_showing(rows: &[String]) -> bool {
    let start = rows.len().saturating_sub(8);
    rows[start..].windows(2).any(|pair| {
        let [rule, status] = pair else {
            return false;
        };
        let rule = is_antigravity_rule(rule);
        let turn = status
            .strip_prefix("esc to cancel")
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace));
        rule && turn
    })
}

/// True when the pane shows the backend parked at its composer, with no
/// spinner above it. The precondition for `WaitSignal::Idle` (main.rs), the
/// backstop for a turn that ended with no signal at all. Claude and Codex are
/// found by their composer (`idle_footer_showing`); Antigravity requires its
/// idle chrome (`? for shortcuts`), and opencode checks its prompt or idle
/// footer in the bottom rows.
pub(crate) fn terminal_at_idle_prompt(backend: Backend, lines: &[String]) -> bool {
    if recent_lines_look_busy(backend, lines) {
        return false;
    }
    match backend {
        Backend::Claude | Backend::Codex => idle_footer_showing(backend, lines),
        Backend::Antigravity => lines
            .iter()
            .rev()
            .filter(|line| !line.trim().is_empty())
            .take(8)
            .map(|line| normalize_terminal_line(line))
            .any(|line| looks_like_idle_chrome(Backend::Antigravity, &line)),
        Backend::Opencode => lines
            .iter()
            .rev()
            .take(8)
            .map(|line| normalize_terminal_line(line))
            .any(|line| looks_like_idle_chrome(backend, &line) || looks_like_agent_prompt(backend, &line)),
    }
}

/// Automatic account switches replace the pane. Require Codex's empty
/// composer so a draft in that pane is never discarded by the switch.
pub(crate) fn codex_empty_composer_at_idle(lines: &[String]) -> bool {
    if !terminal_at_idle_prompt(Backend::Codex, lines) {
        return false;
    }
    let rows: Vec<_> = lines.iter().map(|line| normalize_terminal_line(line)).collect();
    codex_composer_row(&rows).is_some_and(|row| {
        matches!(rows[row].strip_prefix('›').map(str::trim), Some("" | "Ask Codex to do anything"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(rows: &[&str]) -> Vec<String> {
        rows.iter().map(|row| (*row).to_string()).collect()
    }

    #[test]
    fn antigravity_turn_with_cancel_hint_and_subagent_rows_is_not_blocked_as_menu() {
        let lines = screen(&[
            "> investigate the test failures",
            "⣾  Delegating research (12s · esc to cancel)",
            "──────────────────────────────────────────",
            "> ",
            "──────────────────────────────────────────",
            "esc to cancel   auto · gemini-4-neon · high",
            "  ● subagent-1  Codebase Researcher  (8s · esc to cancel)",
            "  ● subagent-2  Log Inspector        (5s · esc to cancel)",
        ]);
        assert_eq!(terminal_composer_blocked(Backend::Antigravity, &lines), None);
        assert!(recent_lines_look_busy(Backend::Antigravity, &lines));
        assert!(!terminal_at_idle_prompt(Backend::Antigravity, &lines));

        let bare_prompt = screen(&[
            "──────────────────────────────────────────",
            "> ",
            "──────────────────────────────────────────",
        ]);
        assert!(!terminal_at_idle_prompt(Backend::Antigravity, &bare_prompt));

        let ask_ui = screen(&[
            "Which database driver should we use?",
            "  [x] rusqlite",
            "  [ ] sqlx",
            "  Chat about this",
            "  Submit answers",
            "  ↑/↓ Navigate · space Toggle · enter Confirm",
        ]);
        assert_eq!(
            terminal_composer_blocked(Backend::Antigravity, &ask_ui),
            Some(InputBlock::PermissionPrompt)
        );
    }

    #[test]
    fn opencode_esc_interrupt_marks_pane_busy_and_not_idle() {
        let busy = screen(&[
            "> fix the parser",
            "Working on src/parser.rs",
            "esc interrupt                               openai/gpt-5.4 · opencode",
            "> ",
        ]);
        assert!(recent_lines_look_busy(Backend::Opencode, &busy));
        assert!(!terminal_at_idle_prompt(Backend::Opencode, &busy));

        let busy_again = screen(&[
            "> fix the parser",
            "esc again to interrupt                      openai/gpt-5.4 · opencode",
            "> ",
        ]);
        assert!(recent_lines_look_busy(Backend::Opencode, &busy_again));
        assert!(!terminal_at_idle_prompt(Backend::Opencode, &busy_again));
    }
}
