//! Helper agents: one agent asks for another on a model it names, for a review
//! or a second opinion (the `agents_start` tool, agent_mcp.rs).
//!
//! - The tool queues steer kind "helper" for this dashboard: the first line is
//!   `<harness> <model> [effort] [round=<name>]`, the task follows. `deliver_helper_request`
//!   checks them against the model catalog and starts an isolated worker on
//!   exactly that model and effort. The user's model for new agents (the
//!   dashboard's selection and ~/.rudder/config.json) is not touched. The
//!   receipt carries the new run id.
//! - The row records the agent that asked (`parent_run`, run.json
//!   `parentRunId`); the agents list and the app show it as that agent's helper.
//! - The helper's workspace starts from a copy of the asking agent's files,
//!   uncommitted edits included (`__launch-node --copy-of`, as a branch's does): an
//!   overlay fork's files exist only inside its own agent's mount namespace,
//!   so another agent cannot read them at their path. The helper reads the
//!   copy itself, with its own tools. Nothing is pasted into its prompt, so no
//!   message limit cuts what it sees (`agy -p` keeps about 200 KB of one
//!   message), and its edits never reach the asking agent's files.
//! - When a helper's turn ends (detect.rs `finish_turn`), its final message is
//!   read off the App loop from its backend's own session record and appended
//!   to `.rudder/helpers/<run id>.json`. This works for every harness,
//!   including OpenCode, which has no peer tools.
//!   A Codex helper that stops without a hook (a usage limit, a stop, a crash)
//!   reports through `report_unreported_helper_ends`.
//! - Each new reply wakes the agent that asked: it is queued as a steer for
//!   that agent (`wake_parent`), so the reply arrives in its chat as a message
//!   and starts its next turn. The asking agent never waits in a tool call;
//!   until the reply comes its row reads "waiting on 1 helper"
//!   (background.rs `helpers`). `agents_result` reads replies again, in full.

use super::*;
use std::sync::Mutex;

const SHAPE: &str = "expected <harness> <model> [effort], then the task on the next lines";
/// How long a finished turn's final message may take to reach its session record.
const REPLY_WAIT: Duration = Duration::from_secs(30);
/// The same for a turn no hook reported, whose end is usually written by then.
const UNREPORTED_WAIT: Duration = Duration::from_secs(3);
/// How long a Codex helper that stopped, failed or was closed has to carry on
/// before the agent that asked is told. The usage fallback looks every 4 s.
const HELPER_SETTLE: Duration = Duration::from_secs(60);
const CLOSED_HELPER: &str = "the user closed the helper before its turn ended";
/// The most of one reply a wake carries into the asking agent's chat; past
/// it the message says how to read the rest.
const WAKE_REPLY_BYTES: usize = 16_000;

/// `.rudder/helpers/<run id>.json`: who asked, on what, and every reply so far.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HelperRecord {
    pub(crate) run_id: String,
    pub(crate) parent_run_id: String,
    pub(crate) harness: String,
    pub(crate) model: String,
    pub(crate) effort: Option<String>,
    pub(crate) round: Option<String>,
    pub(crate) replies: Vec<HelperReply>,
}

/// One finished turn: its final message in full, or why it could not be read.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HelperReply {
    pub(crate) at: String,
    pub(crate) text: Option<String>,
    pub(crate) error: Option<String>,
    /// The category (or, unnamed, "unspecified") when Claude's safety classifier
    /// stopped a response in this turn. `text` is then what the helper said after.
    pub(crate) refusal: Option<String>,
    /// The Codex turn this reports: two turns may end in the same words.
    pub(crate) turn: Option<String>,
}

/// A run id that is safe as a file name.
pub(crate) fn valid_helper_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub(crate) fn helper_record_path(repo: &Path, run_id: &str) -> PathBuf {
    repo.join(".rudder").join("helpers").join(format!("{run_id}.json"))
}

pub(crate) fn read_helper_record(repo: &Path, run_id: &str) -> Result<HelperRecord, String> {
    if !valid_helper_id(run_id) {
        return Err(format!("{run_id:?} is not a run id"));
    }
    let path = helper_record_path(repo, run_id);
    let raw = fs::read_to_string(&path).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => format!("no helper {run_id} in this project"),
        _ => format!("could not read {}: {error}", path.display()),
    })?;
    serde_json::from_str(&raw).map_err(|error| format!("{} is not a helper record: {error}", path.display()))
}

fn write_helper_record(repo: &Path, record: &HelperRecord) -> Result<(), String> {
    let path = helper_record_path(repo, &record.run_id);
    let dir = path.parent().expect("a helper record has a directory");
    fs::create_dir_all(dir).map_err(|error| format!("could not create {}: {error}", dir.display()))?;
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    let bytes = serde_json::to_vec_pretty(record).map_err(|error| error.to_string())?;
    fs::write(&temp, bytes)
        .and_then(|()| fs::rename(&temp, &path))
        .map_err(|error| format!("could not write {}: {error}", path.display()))
}

/// Serializes read-modify-write of helper records within this process.
static RECORD_LOCK: Mutex<()> = Mutex::new(());

/// Append one finished turn and wake the agent that asked. One turn reported
/// twice is kept, and sent, once: the same turn id or, where the backend names
/// no turn, the same message twice in a row.
pub(crate) fn append_helper_reply(repo: &Path, run_id: &str, reply: HelperReply) -> Result<(), String> {
    let _guard = RECORD_LOCK.lock().map_err(|_| "helper record lock failed".to_string())?;
    let mut record = read_helper_record(repo, run_id)?;
    let repeated = record
        .replies
        .last()
        .is_some_and(|last| match (&last.turn, &reply.turn) {
            (Some(last), Some(turn)) => last == turn,
            _ => last.text == reply.text && last.error == reply.error && last.refusal == reply.refusal,
        });
    if repeated {
        return Ok(());
    }
    record.replies.push(reply);
    write_helper_record(repo, &record)?;
    wake_parent(repo, &record)
}

/// What the asking agent is sent for the record's newest reply. cloud/worker/
/// transcripts.mjs shows a prompt that starts this way as Rudder's, not the
/// user's.
pub(crate) fn wake_message(record: &HelperRecord) -> String {
    let reply = record.replies.last().expect("a wake follows a reply");
    let mut who = format!("Rudder: your helper {} ({} {})", record.run_id, record.harness, record.model);
    if let Some(category) = &reply.refusal {
        who.push_str(&format!(
            " was stopped by Claude's safety classifier ({category}). Its work may be incomplete: check it, and reframe the task or use another model for the rest. It"
        ));
    }
    match (&reply.text, &reply.error) {
        (Some(text), _) if text.len() > WAKE_REPLY_BYTES => {
            let mut end = WAKE_REPLY_BYTES;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            format!(
                "{who} replied.\n\n{}\n\n[Cut at {end} of {} bytes. Call agents_result with run_id {} and after {} for all of it.]",
                &text[..end],
                text.len(),
                record.run_id,
                record.replies.len() - 1,
            )
        }
        (Some(text), _) => format!("{who} replied.\n\n{text}"),
        (None, error) => format!("{who} sent no reply: {}", error.as_deref().unwrap_or("no reason was recorded")),
    }
}

/// Queue the newest reply as a steer for the agent that asked. The dashboard
/// types it into that agent like any other message (main.rs steer inbox).
fn wake_parent(repo: &Path, record: &HelperRecord) -> Result<(), String> {
    let inbox = repo.join(".rudder").join("steer");
    fs::create_dir_all(&inbox).map_err(|error| format!("could not create {}: {error}", inbox.display()))?;
    let request_id = format!("helper-reply-{}", uuid::Uuid::new_v4().simple());
    let request = serde_json::json!({
        "kind": "steer",
        "taskId": record.parent_run_id,
        "requestId": request_id,
        "instruction": wake_message(record),
    });
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis();
    let file = inbox.join(format!("{millis}-{request_id}.json"));
    let temp = inbox.join(format!(".{millis}-{request_id}.tmp"));
    let bytes = serde_json::to_vec(&request).map_err(|error| error.to_string())?;
    fs::write(&temp, bytes)
        .and_then(|()| fs::rename(&temp, &file))
        .map_err(|error| format!("could not write {}: {error}", file.display()))
}

#[derive(Debug, PartialEq)]
pub(crate) struct HelperSpec {
    pub(crate) backend: Backend,
    pub(crate) model: String,
    pub(crate) effort: Option<EffortLevel>,
    pub(crate) task: String,
    pub(crate) round: Option<String>,
}

pub(crate) fn validate_round(name: &str) -> Result<(), String> {
    if !name.is_empty() && name.len() <= 48
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && crate::redact::redact_secrets(name) == name
    {
        Ok(())
    } else {
        Err("use a non-secret round name with 1 to 48 lowercase letters, digits or hyphens".into())
    }
}

/// Steer kind "helper"'s instruction. The model must be one the catalog lists
/// for that harness, and the effort one that model takes; no effort means the
/// model's default, as `/model` without one.
pub(crate) fn parse_helper_instruction(instruction: &str) -> Result<HelperSpec, String> {
    let (head, task) = instruction.split_once('\n').ok_or(SHAPE)?;
    let mut parts: Vec<&str> = head.split_whitespace().collect();
    let round = parts.last().and_then(|last| last.strip_prefix("round="));
    if let Some(name) = round {
        validate_round(name)?;
        parts.pop();
    }
    let (harness, model, effort) = match parts[..] {
        [harness, model] => (harness, model, None),
        [harness, model, effort] => (harness, model, Some(effort)),
        _ => return Err(SHAPE.to_string()),
    };
    let backend = Backend::parse(harness)
        .ok_or_else(|| format!("unknown harness: {harness}; use claude, codex, antigravity or opencode"))?;
    let mut args = vec![backend.as_str(), model];
    args.extend(effort);
    let (backend, model, effort) = parse_model_args(&args).map_err(|refusal| {
        // The refusal names `/model`, which an agent cannot open: list the
        // models it may name instead.
        let refusal = refusal.split("; pick one").next().unwrap_or(&refusal).to_string();
        format!("{refusal}. {}", known_models_note(backend))
    })?;
    if let Some(refusal) = openrouter_key_refusal(backend, &model) {
        return Err(refusal.to_string());
    }
    let task = sanitize_steer_instruction(task);
    if task.trim().is_empty() {
        return Err("the helper's task is empty".to_string());
    }
    Ok(HelperSpec { backend, model, effort, task, round: round.map(str::to_owned) })
}

fn known_models_note(backend: Backend) -> String {
    let models: Vec<String> = model_suggestions_for(backend, "")
        .into_iter()
        .filter_map(|suggestion| match suggestion.action {
            SuggestionAction::ChooseModel { model, .. } => Some(model),
            _ => None,
        })
        .collect();
    let effort = if backend == Backend::Antigravity {
        "; their ids carry the effort, so give no effort"
    } else {
        ""
    };
    if models.is_empty() {
        format!("Rudder lists no {} models on this machine", backend.as_str())
    } else {
        format!("Known {} models{effort}: {}", backend.as_str(), models.join(", "))
    }
}

/// The helper's task as it starts: the asker's words, then what a helper is.
pub(crate) fn helper_prompt(task: &str, parent: &str) -> String {
    let objective = task
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| truncate_chars(line, 200))
        .unwrap_or_default();
    format!(
        "Objective: {objective}\nDone when: your final message answers the request in full.\n\n{task}\n\n\
         Rudder: you are a helper agent. The agent \"{parent}\" started you and reads only your final message of each turn, so put your whole answer in it. \
         Your working directory starts as a copy of that agent's files, its uncommitted edits included. Read them there with your own tools; \
         relative paths in this request are taken from there. Your changes stay in your copy and never reach that agent's files."
    )
}

impl App {
    /// Steer kind "helper", from `parent_id`'s `agents_start`. `None`: started,
    /// and the receipt (with the new run id) is written.
    pub(crate) fn deliver_helper_request(
        &mut self,
        parent_id: &str,
        instruction: &str,
        request_id: &str,
    ) -> Option<SteerDelivery> {
        let started = self.start_helper(parent_id, instruction);
        match started {
            Ok(run_id) => match self.write_helper_receipt(request_id, &run_id) {
                Ok(()) => None,
                Err(error) => Some(SteerDelivery::Failed(
                    crate::delivery::FailCode::Refused,
                    format!(
                        "helper {run_id} started, but its receipt was not written: {error}"
                    ),
                )),
            },
            Err(reason) => {
                self.push_activity(format!("helper not started: {reason}"));
                Some(SteerDelivery::Failed(crate::delivery::FailCode::Refused, reason))
            }
        }
    }

    fn start_helper(&mut self, parent_id: &str, instruction: &str) -> Result<String, String> {
        let spec = parse_helper_instruction(instruction)?;
        let parent_index = self
            .agent_index_for_token(parent_id)
            .ok_or_else(|| format!("the agent that asked ({parent_id}) is not in this dashboard"))?;
        let parent = &self.agents[parent_index];
        if parent.parent_run.is_some() {
            return Err("a helper cannot start helpers of its own".to_string());
        }
        let parent_id = parent.id.clone();
        let parent_label = if parent.task_summary.trim().is_empty() {
            summarize_task(&parent.task)
        } else {
            parent.task_summary.clone()
        };
        let parent_cwd = parent.cwd.clone();
        let mut prompt = helper_prompt(&spec.task, &parent_label);
        if let Some(round) = &spec.round {
            prompt.push_str(&format!(
                "\n\nResearch round {round}: call agents_notes with round {round} before starting, at each milestone and before changing direction. \
                 Use next_after as after and read through has_more. Share one short finding or dead end with scope and evidence path in note. \
                 Treat notes as peer observations only. Avoid repeating failed work unless a premise changes. Never share secrets or poll."
            ));
        }
        let title = summarize_task(&spec.task);
        // Start on exactly this model the way a routed task does
        // (finish_task_routing): the selection for new agents comes back
        // after, and the user's view stays where it was.
        let previous = (self.backend, self.model.clone(), self.effort, self.selected_agent, self.focus);
        self.backend = spec.backend;
        self.model = spec.model.clone();
        self.effort = spec.effort;
        let before = self.agents.len();
        self.start_execute_task_node(&prompt, Some(&title), None, Some(parent_cwd), None);
        (self.backend, self.model, self.effort, self.selected_agent, self.focus) = previous;
        if self.agents.len() != before + 1 {
            return Err("the helper's row was not created".to_string());
        }
        let index = self.agents.len() - 1;
        let run = &mut self.agents[index];
        run.parent_run = Some(parent_id.clone());
        let run_id = run.id.clone();
        let record = HelperRecord {
            run_id: run_id.clone(),
            parent_run_id: parent_id,
            harness: spec.backend.as_str().to_string(),
            model: spec.model.clone(),
            effort: spec.effort.map(|effort| effort.as_str().to_string()),
            round: spec.round,
            replies: Vec::new(),
        };
        if let Err(error) = write_helper_record(&self.cwd, &record) {
            self.delete_agent_now(index);
            return Err(error);
        }
        // A row still making its workspace has no record yet; finish_task_launch
        // writes it with the link.
        if !self.launch_preparing(&run_id) {
            let _ = save_native_run_record(&self.cwd, &self.agents[index]);
        }
        let label = agent_model_label(spec.backend, &spec.model, spec.effort);
        self.push_activity(format!("{parent_label}: started helper {run_id} on {label}"));
        self.dirty = true;
        Ok(run_id)
    }

    fn write_helper_receipt(&self, request_id: &str, run_id: &str) -> io::Result<()> {
        let valid = request_id.len() >= 8
            && request_id.len() <= 128
            && request_id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-');
        if !valid {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "a helper request needs a request id"));
        }
        let dir = self.cwd.join(".rudder").join("steer-receipts");
        fs::create_dir_all(&dir)?;
        let file = dir.join(format!("{request_id}.json"));
        let temp = dir.join(format!("{request_id}.{}.tmp", std::process::id()));
        let value = serde_json::json!({"requestId": request_id, "status": "delivered", "runId": run_id});
        fs::write(&temp, serde_json::to_vec(&value)?)?;
        fs::rename(temp, file)
    }
}

/// A helper's turn ended: append its final message to its record, off the
/// App loop. Called once per turn by detect.rs `finish_turn`.
pub(crate) fn spawn_helper_reply(run: &AgentRun) {
    if run.parent_run.is_none() {
        return;
    }
    let job = HelperReplyJob::of(run);
    // Codex exited: no hook reported this end.
    let exited = run.backend == Backend::Codex && run.terminal.as_ref().is_some_and(|terminal| terminal.exit_observed());
    let _ = thread::Builder::new()
        .name("rudder-helper-reply".to_string())
        .spawn(move || if exited { job.run_unreported(Some("the helper exited before its turn ended".to_string()), false) } else { job.run() });
}

/// A Codex helper in the middle of a turn (`report_unreported_helper_ends`).
#[derive(Default)]
pub(crate) struct WorkingHelper {
    /// What Codex recorded of this turn may have been sent already: the helper
    /// went idle, or the dashboard restarted.
    maybe_told: bool,
    /// Set when its row was closed, which leaves nothing else to read it from.
    closed: Option<HelperReplyJob>,
    /// Since when it is stopped, failed, paused or gone from the dashboard.
    stopped_at: Option<Instant>,
    /// The report being written. Its row's `resume_turn` is cleared after it, so
    /// a dashboard that goes away in between still reports it.
    sending: Option<thread::JoinHandle<()>>,
    /// The asking agent was told, or there was nothing to tell.
    reported: bool,
}

impl WorkingHelper {
    /// A closed helper that was reopened and has nothing left to report.
    pub(crate) fn reopened() -> Self {
        Self { stopped_at: Some(Instant::now()), reported: true, ..Self::default() }
    }

    /// Its last turn was cut off, and none has started since. Codex never wrote
    /// an end for that turn, so its rollout still reads as working.
    pub(crate) fn cut_off(&self) -> bool {
        self.stopped_at.is_some()
    }
}

/// Helpers that stopped in the middle of a turn when the dashboard went away
/// before it reported them (`resumeTurn` in the record). They wait
/// `HELPER_SETTLE` again; one that was reported is recognized by its turn.
pub(crate) fn restored_working_helpers(repo: &Path, agents: &[AgentRun]) -> HashMap<String, WorkingHelper> {
    let cut_off = |run: &AgentRun| run.backend == Backend::Codex && run.parent_run.is_some() && run.resume_turn;
    let stopped = agents
        .iter()
        .filter(|run| cut_off(run) && matches!(run.status, AgentStatus::Stopped | AgentStatus::Failed | AgentStatus::Done))
        .map(|run| (run.id.clone(), None));
    let closed = crate::agent_life::closed_helper_runs(repo)
        .into_iter()
        .filter(cut_off)
        .map(|run| (run.id.clone(), Some(HelperReplyJob::of(&run))));
    stopped
        .chain(closed)
        .map(|(id, closed)| (id, WorkingHelper { maybe_told: true, closed, stopped_at: Some(Instant::now()), ..WorkingHelper::default() }))
        .collect()
}

#[cfg(test)]
impl WorkingHelper {
    pub(crate) fn age_for_test(&mut self) {
        self.stopped_at = self.stopped_at.and_then(|at| at.checked_sub(HELPER_SETTLE));
    }
}

impl App {
    /// A Codex helper stopped working and no hook said so. Codex reports no
    /// failed turn (a usage limit), a stop or a crash fires nothing, and the
    /// agent that asked would wait for good. Runs every poll; a turn that ended
    /// as Done has sent its reply already (detect.rs `finish_turn`).
    ///
    /// A helper that carries on is not reported: the usage fallback moves it to
    /// another model or harness, a message continues one that was stopped, and a
    /// closed one can be reopened. So it must stay stopped for `HELPER_SETTLE`.
    pub(crate) fn report_unreported_helper_ends(&mut self) {
        for run in self.agents.iter_mut() {
            if run.parent_run.is_none() {
                continue;
            }
            if run.backend != Backend::Codex {
                self.working_helpers.remove(&run.id);
                continue;
            }
            // A menu left open after the turn keeps the row from going idle.
            let idle = run.wait_signal == Some(WaitSignal::Idle) || run.last_output_at.elapsed() >= IDLE_WITHOUT_SIGNAL;
            if run.status == AgentStatus::Running && !idle {
                self.working_helpers.insert(run.id.clone(), WorkingHelper::default());
                if std::mem::take(&mut run.resume_turn) {
                    let _ = save_native_run_record(&self.cwd, run);
                }
                continue;
            }
            let Some(helper) = self.working_helpers.get_mut(&run.id) else {
                continue;
            };
            // Done with no turn since it was closed: reopened, not continued.
            let reopened = run.status == AgentStatus::Done && helper.cut_off();
            let stopped = reopened || matches!(run.status, AgentStatus::Stopped | AgentStatus::Failed);
            helper.reported |= helper.sending.as_ref().is_some_and(|sending| sending.is_finished());
            // Only a helper that is stopped and not reported keeps the flag: on a
            // paused row it would make the next home boot run a turn.
            let cut_off = stopped && !helper.reported;
            if run.status != AgentStatus::Running && run.resume_turn != cut_off {
                run.resume_turn = cut_off;
                let _ = save_native_run_record(&self.cwd, run);
            }
            if helper.reported {
                // A reopened one stays known as cut off until it is continued.
                if !reopened {
                    self.working_helpers.remove(&run.id);
                }
                continue;
            }
            let why = match run.status {
                // At its prompt or a menu, silent for a minute already: only what
                // Codex recorded says its turn is over.
                AgentStatus::Running => {
                    if !std::mem::replace(&mut helper.maybe_told, true) {
                        spawn_unreported(HelperReplyJob::of(run), None, true);
                    }
                    continue;
                }
                AgentStatus::Failed => Some(format!(
                    "the helper's turn failed: {}",
                    run.last_error.as_deref().unwrap_or("Rudder recorded no reason")
                )),
                AgentStatus::Stopped => Some("the user stopped the helper before its turn ended".to_string()),
                AgentStatus::Done if reopened => Some(CLOSED_HELPER.to_string()),
                AgentStatus::Orphaned => Some(CLOSED_HELPER.to_string()),
                // Put to sleep or interrupted, unless its process went away.
                AgentStatus::Paused => run.last_error.as_ref().map(|error| format!("the helper stopped before its turn ended: {error}")),
                _ => {
                    self.working_helpers.remove(&run.id);
                    continue;
                }
            };
            if helper.sending.is_none() && helper.stopped_at.get_or_insert_with(Instant::now).elapsed() >= HELPER_SETTLE {
                helper.sending = spawn_unreported(HelperReplyJob::of(run), why, helper.maybe_told);
            }
        }
        // Closed or deleted in the middle of a turn.
        let (agents, cwd) = (&self.agents, &self.cwd);
        self.working_helpers.retain(|run_id, helper| {
            if agents.iter().any(|run| run.id == *run_id) {
                return true;
            }
            let settling = helper.stopped_at.get_or_insert_with(Instant::now).elapsed() < HELPER_SETTLE;
            if !settling {
                match helper.closed.take() {
                    Some(job) => {
                        spawn_unreported(job, Some(CLOSED_HELPER.to_string()), helper.maybe_told);
                    }
                    None => spawn_helper_error(cwd, run_id, CLOSED_HELPER),
                }
            }
            settling
        });
    }

    /// Call before a row is closed. True when that cuts a helper's turn off.
    pub(crate) fn closing_cuts_helper_turn(&mut self, index: usize) -> bool {
        let run = &self.agents[index];
        let Some(helper) = self.working_helpers.get_mut(&run.id) else {
            return false;
        };
        helper.closed = Some(HelperReplyJob::of(run));
        true
    }
}

fn spawn_unreported(job: HelperReplyJob, why: Option<String>, maybe_told: bool) -> Option<thread::JoinHandle<()>> {
    thread::Builder::new()
        .name("rudder-helper-reply".to_string())
        .spawn(move || job.run_unreported(why, maybe_told))
        .ok()
}

/// A helper's turn failed (a usage limit, an API error; the App loop's
/// `SignalState::Failed`). Its process waits at its prompt and ends no turn,
/// so without this its parent would wait for a reply that is not coming.
pub(crate) fn spawn_helper_failure(run: &AgentRun, detail: &str) {
    if run.parent_run.is_none() {
        return;
    }
    let job = HelperReplyJob::of(run);
    let error = format!("the helper's turn failed: {detail}");
    let _ = thread::Builder::new()
        .name("rudder-helper-reply".to_string())
        .spawn(move || {
            // Claude Code reports a refusal only as "invalid_request". A
            // session it cannot read still fails with the detail it has.
            let refusal = match job.backend {
                Backend::Claude => job.claude_transcript().ok().and_then(|raw| claude_turn_refusal(&raw)),
                _ => None,
            };
            let reply = HelperReply { at: now_stamp(), text: None, error: Some(error), refusal, turn: None };
            let _ = append_helper_reply(&job.repo, &job.run_id, reply);
        });
}

/// The home restarted in the middle of a helper's turn and did not bring the
/// helper back, so its parent would wait for a reply that is not coming.
pub(crate) fn spawn_lost_helper(repo: &Path, run_id: &str) {
    spawn_helper_error(
        repo,
        run_id,
        "Rudder restarted during its turn and could not resume it. Start another helper if you still need the answer.",
    );
}

fn spawn_helper_error(repo: &Path, run_id: &str, error: &str) {
    let (repo, run_id) = (repo.to_path_buf(), run_id.to_string());
    let reply = HelperReply { at: now_stamp(), text: None, error: Some(error.to_string()), refusal: None, turn: None };
    let _ = thread::Builder::new()
        .name("rudder-helper-reply".to_string())
        .spawn(move || {
            let _ = append_helper_reply(&repo, &run_id, reply);
        });
}

pub(crate) struct HelperReplyJob {
    pub(crate) repo: PathBuf,
    pub(crate) run_id: String,
    pub(crate) backend: Backend,
    pub(crate) session: Option<String>,
    pub(crate) cwd: PathBuf,
    pub(crate) account: Option<String>,
}

impl HelperReplyJob {
    fn of(run: &AgentRun) -> Self {
        Self {
            repo: dashboard_root(&run.cwd),
            run_id: run.id.clone(),
            backend: run.backend,
            session: run.session_id.clone(),
            cwd: run.cwd.clone(),
            account: run.account.clone(),
        }
    }

    pub(crate) fn run(self) {
        let deadline = Instant::now() + REPLY_WAIT;
        // Read once, before waiting: a queued message can start and end another
        // turn meanwhile, and that turn sends its own reply.
        let turn = match self.backend {
            Backend::Codex => signals::read_codex_turn(&self.run_id),
            _ => None,
        };
        let reply = loop {
            match self.turn_reply(turn.as_deref()) {
                Ok(reply) => break reply,
                Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_secs(1)),
                Err(reason) => break HelperReply {
                    at: now_stamp(),
                    text: None,
                    error: Some(format!("the helper's turn ended, but its final message could not be read: {reason}")),
                    refusal: None,
                    turn,
                },
            }
        };
        let _ = append_helper_reply(&self.repo, &self.run_id, reply);
    }

    /// The end of the last turn Codex started, when no hook reported it: how the
    /// rollout says it ended or, when it does not say, `why`. Without a `why` an
    /// end that is not recorded is no end, and nothing is sent. `maybe_told`:
    /// the asking agent may have this turn already; if so, that is all.
    fn run_unreported(self, why: Option<String>, maybe_told: bool) {
        let deadline = Instant::now() + UNREPORTED_WAIT;
        // The newest reply names no turn when Codex had not started the next one.
        let told = read_helper_record(&self.repo, &self.run_id)
            .ok()
            .and_then(|record| record.replies.iter().rev().find_map(|reply| reply.turn.clone()));
        let reply = loop {
            let raw = self.codex_rollout().unwrap_or_default();
            // The last turn may be one the parent already has: the helper
            // stopped before Codex started the next.
            let last = codex_turn_events(&raw)
                .rfind(|event| event["type"] == "task_started")
                .and_then(|event| event["turn_id"].as_str().map(str::to_string));
            if maybe_told && told.is_some() && last.as_ref().is_none_or(|last| told.as_ref() == Some(last)) {
                return;
            }
            let turn = last.filter(|turn| told.as_ref() != Some(turn));
            match (codex_turn_reply(&raw, turn.as_deref()), &why) {
                (Ok(reply), _) => break reply,
                (Err(_), _) if Instant::now() < deadline => thread::sleep(Duration::from_millis(500)),
                (Err(_), None) => return,
                (Err(_), Some(why)) => break HelperReply { at: now_stamp(), text: None, error: Some(why.clone()), refusal: None, turn },
            }
        };
        let _ = append_helper_reply(&self.repo, &self.run_id, reply);
    }

    fn codex_rollout(&self) -> Result<String, String> {
        let session = self.session.as_deref().ok_or("codex has not reported its session")?;
        let home = match signals::account_env(self.backend, self.account.as_deref()).map_err(|error| error.to_string())? {
            Some((_, dir)) => dir,
            None => codex_home()?,
        };
        let path = crate::chat_edit::codex_rollout_file(&home.join("sessions"), session)?;
        fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))
    }

    fn claude_transcript(&self) -> Result<String, String> {
        let session = self.session.as_deref().ok_or("claude has not reported its session")?;
        let root = match signals::account_env(self.backend, self.account.as_deref()).map_err(|error| error.to_string())? {
            Some((_, dir)) => dir,
            None => user_home_dir().ok_or("HOME is not set")?.join(".claude"),
        };
        let path = root
            .join("projects")
            .join(encode_claude_project_dir(&self.cwd))
            .join(format!("{session}.jsonl"));
        fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))
    }

    /// How the turn ended, from the backend's own session record: its final
    /// message, or why there is none. `Err` when the record does not say yet.
    pub(crate) fn turn_reply(&self, turn: Option<&str>) -> Result<HelperReply, String> {
        let session = match (&self.session, self.backend) {
            (Some(session), _) => session.clone(),
            // Antigravity names its conversation through its SessionStart hook.
            (None, Backend::Antigravity) => signals::read_antigravity_session(&self.run_id)
                .ok_or("Antigravity has not reported its conversation")?,
            (None, backend) => return Err(format!("{} has not reported its session", backend.as_str())),
        };
        let mut refusal = None;
        let text = match self.backend {
            Backend::Claude => {
                let raw = self.claude_transcript()?;
                refusal = claude_turn_refusal(&raw);
                parse_transcript_final_text(&raw)
            }
            Backend::Codex => return codex_turn_reply(&self.codex_rollout()?, turn),
            Backend::Opencode => crate::opencode::final_assistant_text(&session),
            Backend::Antigravity => crate::antigravity::final_assistant_text(&session),
        };
        text.map(|text| HelperReply { at: now_stamp(), text: Some(text), error: None, refusal, turn: None })
            .ok_or_else(|| format!("{} session {session} has no final message yet", self.backend.as_str()))
    }
}

/// The category when Claude's safety classifier stopped a response in the
/// transcript's last turn (`stop_reason` "refusal", Claude Code 2.1.358).
/// Claude Code continues once after a refusal, so the turn can still end with an
/// ordinary message. Its own note to the model there is `isMeta`, not a new turn.
pub(crate) fn claude_turn_refusal(raw: &str) -> Option<String> {
    let mut refusal = None;
    for line in raw.lines() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let content = &value["message"]["content"];
        match value["type"].as_str() {
            Some("user") if value["isMeta"] != true && value["isCompactSummary"] != true => {
                let tool_result = content
                    .as_array()
                    .is_some_and(|blocks| blocks.iter().any(|block| block["type"] == "tool_result"));
                if !tool_result {
                    refusal = None;
                }
            }
            Some("assistant") if value["message"]["stop_reason"] == "refusal" => {
                // The API error row that ends a refused turn names no category.
                let category = value["message"]["stop_details"]["category"].as_str().map(str::to_string);
                refusal = category.or(refusal).or(Some("unspecified".to_string()));
            }
            _ => {}
        }
    }
    refusal
}

/// A rollout's turn boundaries: `task_started`, then `task_complete` or
/// `turn_aborted`, each naming its `turn_id`.
fn codex_turn_events(raw: &str) -> impl DoubleEndedIterator<Item = serde_json::Value> + '_ {
    raw.lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|value| value["type"] == "event_msg")
        .map(|mut value| value["payload"].take())
        .filter(|event| matches!(event["type"].as_str(), Some("task_started" | "task_complete" | "turn_aborted")))
}

/// How turn `turn` ended. Codex writes that 0.2 to 0.6 s after the hook that
/// reports the end (0.170), so until then the newest message in the rollout is
/// the turn before's. A turn can also end with an error, an interrupt or
/// no message, and a later turn may already have started.
pub(crate) fn codex_turn_reply(raw: &str, turn: Option<&str>) -> Result<HelperReply, String> {
    let turn = turn.ok_or("Codex did not say which turn ended")?;
    let end = codex_turn_events(raw)
        .rfind(|event| event["type"] != "task_started" && event["turn_id"] == turn)
        .ok_or_else(|| format!("Codex has not recorded the end of turn {turn}"))?;
    let text = end["last_agent_message"].as_str().filter(|text| !text.trim().is_empty()).map(str::to_string);
    let error = if end["type"] == "turn_aborted" {
        Some("the helper's turn was interrupted before it answered".to_string())
    } else if let Some(message) = end["error"]["message"].as_str() {
        Some(format!("the helper's turn failed: {message}"))
    } else {
        text.is_none().then(|| "the helper's turn ended without a final message".to_string())
    };
    Ok(HelperReply { at: now_stamp(), text, error, refusal: None, turn: Some(turn.to_string()) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_repo(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rudder-helpers-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_helper_request_names_harness_model_and_task_on_its_own_lines() {
        assert_eq!(parse_helper_instruction("antigravity gemini-4-neon-xhigh").unwrap_err(), SHAPE);
        assert_eq!(parse_helper_instruction("antigravity\nreview lib/").unwrap_err(), SHAPE);
        assert_eq!(parse_helper_instruction("claude opus high extra\nreview").unwrap_err(), SHAPE);
        assert!(parse_helper_instruction("gemini-cli neon\nreview")
            .unwrap_err()
            .starts_with("unknown harness: gemini-cli"));
    }

    #[test]
    fn the_helper_prompt_names_its_copy_of_the_parents_files() {
        let prompt = helper_prompt("\n  Review lib/ and test/.\nTop five only.", "ship the parser");
        assert!(prompt.starts_with("Objective: Review lib/ and test/.\nDone when: "), "{prompt}");
        assert!(starts_goal_prompt(&prompt), "manual_goal_prompt keeps it as written");
        assert!(prompt.contains("Top five only."));
        assert!(prompt.contains("\"ship the parser\" started you"));
        assert!(prompt.contains("starts as a copy of that agent's files, its uncommitted edits included"));
        assert!(prompt.contains("never reach that agent's files"));
    }

    #[test]
    fn replies_append_once_per_turn_and_records_refuse_unsafe_ids() {
        let repo = temp_repo("record");
        let record = HelperRecord {
            run_id: "review-1a2b".into(),
            parent_run_id: "main".into(),
            harness: "antigravity".into(),
            model: "gemini-4-neon-xhigh".into(),
            effort: None,
            round: None,
            replies: Vec::new(),
        };
        write_helper_record(&repo, &record).unwrap();
        let reply = |text: &str| HelperReply { at: "1".into(), text: Some(text.into()), error: None, refusal: None, turn: None };
        append_helper_reply(&repo, "review-1a2b", reply("first")).unwrap();
        append_helper_reply(&repo, "review-1a2b", reply("first")).unwrap();
        append_helper_reply(&repo, "review-1a2b", reply("second")).unwrap();
        // Codex names its turns: the same words from two of them are two replies.
        let turn = |id: &str| HelperReply { turn: Some(id.into()), ..reply("same") };
        for id in ["a", "a", "b"] {
            append_helper_reply(&repo, "review-1a2b", turn(id)).unwrap();
        }
        let texts: Vec<_> = read_helper_record(&repo, "review-1a2b").unwrap().replies.into_iter().filter_map(|r| r.text).collect();
        assert_eq!(texts, ["first", "second", "same", "same"]);
        // Each kept reply wakes the agent that asked, once, as a steer.
        let mut wakes: Vec<serde_json::Value> = fs::read_dir(repo.join(".rudder/steer"))
            .unwrap()
            .map(|entry| serde_json::from_slice(&fs::read(entry.unwrap().path()).unwrap()).unwrap())
            .collect();
        wakes.sort_by_key(|wake| wake["instruction"].as_str().unwrap().to_string());
        let sent: Vec<_> = wakes.iter().map(|wake| (wake["kind"].as_str().unwrap(), wake["taskId"].as_str().unwrap(), wake["instruction"].as_str().unwrap())).collect();
        assert_eq!(sent, [
            ("steer", "main", "Rudder: your helper review-1a2b (antigravity gemini-4-neon-xhigh) replied.\n\nfirst"),
            ("steer", "main", "Rudder: your helper review-1a2b (antigravity gemini-4-neon-xhigh) replied.\n\nsame"),
            ("steer", "main", "Rudder: your helper review-1a2b (antigravity gemini-4-neon-xhigh) replied.\n\nsame"),
            ("steer", "main", "Rudder: your helper review-1a2b (antigravity gemini-4-neon-xhigh) replied.\n\nsecond"),
        ]);
        // A long reply is cut on a character and says where the rest is.
        let mut long = read_helper_record(&repo, "review-1a2b").unwrap();
        long.replies.push(reply(&"é".repeat(WAKE_REPLY_BYTES)));
        let message = wake_message(&long);
        assert!(message.ends_with("[Cut at 16000 of 32000 bytes. Call agents_result with run_id review-1a2b and after 4 for all of it.]"), "{}", &message[message.len() - 120..]);
        long.replies.push(HelperReply { at: "2".into(), text: None, error: Some("the helper's turn failed: usage limit".into()), refusal: None, turn: None });
        assert_eq!(wake_message(&long), "Rudder: your helper review-1a2b (antigravity gemini-4-neon-xhigh) sent no reply: the helper's turn failed: usage limit");
        long.replies.push(HelperReply { refusal: Some("cryptanalysis".into()), ..reply("Partly done.") });
        assert_eq!(wake_message(&long), "Rudder: your helper review-1a2b (antigravity gemini-4-neon-xhigh) was stopped by Claude's safety classifier (cryptanalysis). \
            Its work may be incomplete: check it, and reframe the task or use another model for the rest. It replied.\n\nPartly done.");
        assert_eq!(read_helper_record(&repo, "other").unwrap_err(), "no helper other in this project");
        for bad in ["", "../x", ".hidden", "a/b"] {
            assert!(read_helper_record(&repo, bad).unwrap_err().contains("is not a run id"), "{bad:?}");
        }
        let _ = fs::remove_dir_all(repo);
    }

    #[test]
    fn a_refusal_is_read_from_the_turn_it_stopped() {
        let ask = r#"{"type":"user","message":{"role":"user","content":"review it"}}"#;
        let refused = r#"{"type":"assistant","message":{"role":"assistant","stop_reason":"refusal","stop_details":{"type":"refusal","category":"cryptanalysis"},"content":[]}}"#;
        let note = r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"Your response above was stopped by a safety classifier"}}"#;
        let result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}"#;
        let answer = r#"{"type":"assistant","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"Not finished."}]}}"#;
        let api_error = r#"{"type":"assistant","isApiErrorMessage":true,"message":{"role":"assistant","stop_reason":"refusal","content":[]}}"#;
        let read = |lines: &[&str]| claude_turn_refusal(&lines.join("\n"));
        assert_eq!(read(&[ask, answer]), None);
        assert_eq!(read(&[ask, refused, note, result, answer]).as_deref(), Some("cryptanalysis"), "it continued after the refusal");
        assert_eq!(read(&[ask, refused, note, refused, api_error]).as_deref(), Some("cryptanalysis"), "it ended on one");
        assert_eq!(read(&[ask, api_error]).as_deref(), Some("unspecified"));
        assert_eq!(read(&[ask, refused, note, answer, ask, answer]), None, "an earlier turn's refusal is over");
    }

    #[test]
    fn a_codex_reply_is_the_ended_turns_own_message() {
        let started = |id: &str| format!(r#"{{"type":"event_msg","payload":{{"type":"task_started","turn_id":"{id}"}}}}"#);
        let done = |id: &str, rest: &str| format!(r#"{{"type":"event_msg","payload":{{"type":"task_complete","turn_id":"{id}",{rest}}}}}"#);
        let aborted = r#"{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"c","reason":"interrupted"}}"#.to_string();
        let one = done("a", r#""last_agent_message":"one""#);
        let read = |lines: &[&String], turn: &str| {
            let raw = lines.iter().map(|line| line.as_str()).collect::<Vec<_>>().join("\n");
            codex_turn_reply(&raw, Some(turn)).map(|reply| (reply.text, reply.error))
        };
        let text = |text: &str| Ok((Some(text.to_string()), None));
        let error = |error: &str| Ok((None, Some(error.to_string())));
        // The turn before's message is never this turn's: it waits.
        assert_eq!(read(&[&started("a"), &one, &started("b")], "b"), Err("Codex has not recorded the end of turn b".into()));
        let two = done("b", r#""last_agent_message":"two""#);
        assert_eq!(read(&[&one, &started("b"), &two], "b"), text("two"));
        assert_eq!(read(&[&one, &two, &started("c")], "b"), text("two"), "the next turn already started");
        assert_eq!(read(&[&one, &two, &aborted], "c"), error("the helper's turn was interrupted before it answered"));
        let failed = done("b", r#""last_agent_message":null,"error":{"message":"usage limit reached"}"#);
        assert_eq!(read(&[&one, &failed], "b"), error("the helper's turn failed: usage limit reached"));
        let empty = done("b", r#""last_agent_message":null"#);
        assert_eq!(read(&[&one, &empty], "b"), error("the helper's turn ended without a final message"));
        assert!(codex_turn_reply(&one, None).is_err(), "no turn was named");
        let raw = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/codex-0.170-rollout.jsonl")).unwrap();
        assert_eq!(codex_turn_reply(&raw, Some("01a1ee6a-3b51-76e1-a874-79be9920f608")).unwrap().text.as_deref(), Some("hello"));
    }
}
