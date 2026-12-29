#![allow(unused_imports)]
//! Git, workspace, run-record persistence, and filesystem helpers.
use super::*;
use std::cell::RefCell;
use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// Git state cache — invalidated by WATCHED FILE MTIMES, not by a timer.
//
// A TTL cache re-runs its subprocess every N seconds whether or not anything
// changed; git state in a repo nobody is committing to is unchanged for hours,
// so that work is almost entirely wasted. Instead, stamp the files git itself
// writes when the answer would change and recompute only when a stamp moves:
//
//   .git/HEAD   — branch switches, detached HEAD
//   .git/config — remote URL changes
//   .git/refs   — new commits move a loose ref inside this directory
//
// A stat is microseconds against a subprocess's ~10-25ms, so the steady state
// costs effectively nothing. (This mirrors Claude Code's GitFileWatcher; its
// Node `watchFile` is itself an interval stat-poller, so stamping is the same
// mechanism without pulling in a filesystem-notification dependency.)
// ---------------------------------------------------------------------------

type GitStamps = [Option<std::time::SystemTime>; 3];

fn git_state_stamps(repo_root: &Path) -> GitStamps {
    let git_dir = repo_root.join(".git");
    let stamp = |path: PathBuf| {
        std::fs::metadata(path)
            .ok()
            .and_then(|meta| meta.modified().ok())
    };
    [
        stamp(git_dir.join("HEAD")),
        stamp(git_dir.join("config")),
        stamp(git_dir.join("refs")),
    ]
}

#[allow(clippy::type_complexity)]
fn git_state_cache(
) -> &'static std::sync::Mutex<HashMap<(PathBuf, &'static str), (GitStamps, Option<String>)>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<HashMap<(PathBuf, &'static str), (GitStamps, Option<String>)>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// Cached git value for `repo_root`, recomputed only when a watched file moved.
fn cached_git_state(
    repo_root: &Path,
    key: &'static str,
    compute: impl FnOnce() -> Option<String>,
) -> Option<String> {
    let stamps = git_state_stamps(repo_root);
    let cache_key = (repo_root.to_path_buf(), key);
    if let Ok(cache) = git_state_cache().lock() {
        if let Some((seen, value)) = cache.get(&cache_key) {
            if *seen == stamps {
                return value.clone();
            }
        }
    }
    let value = compute();
    if let Ok(mut cache) = git_state_cache().lock() {
        cache.insert(cache_key, (stamps, value.clone()));
    }
    value
}

/// Drop every cached git answer. For tests, and for any path that knowingly
/// rewrites git state behind the stamps.
pub(crate) fn clear_git_state_cache() {
    if let Ok(mut cache) = git_state_cache().lock() {
        cache.clear();
    }
}

pub(crate) fn current_branch_at(cwd: &Path) -> Option<String> {
    cached_git_state(cwd, "branch", || current_branch_uncached(cwd))
}

fn current_branch_uncached(cwd: &Path) -> Option<String> {
    let output = Command::new("git")
        .args(["branch", "--show-current"])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if branch.is_empty() {
        None
    } else {
        Some(branch)
    }
}

pub(crate) fn native_runs_dir(repo_root: &Path) -> PathBuf {
    repo_root.join(".rudder").join("runs")
}

pub(crate) fn native_run_dir(repo_root: &Path, run_id: &str) -> PathBuf {
    native_runs_dir(repo_root).join(run_id)
}

/// Closed chats' records (agent_life.rs). Outside `runs`, so nothing that
/// lists agents (the phone, the CLI, a restart) sees them.
pub(crate) fn closed_runs_dir(repo_root: &Path) -> PathBuf {
    repo_root.join(".rudder").join("closed")
}

pub(crate) fn closed_run_dir(repo_root: &Path, run_id: &str) -> PathBuf {
    closed_runs_dir(repo_root).join(run_id)
}

pub(crate) fn graph_json_path(repo_root: &Path) -> PathBuf {
    repo_root.join(".rudder").join("graph.json")
}

pub(crate) const RUDDER_SHARED_CONTEXT_FILE: &str = "RUDDER_SHARED.md";

pub(crate) fn shared_context_path(repo_root: &Path) -> PathBuf {
    repo_root.join(RUDDER_SHARED_CONTEXT_FILE)
}

/// A parsed, query-friendly view of `.rudder/graph.json`. The daemon (TS side)
/// owns writing this file; the TUI only reads it. The index lets us answer "what
/// are this run's hard/soft parent node ids" without re-walking JSON per agent.
#[derive(Clone, Debug, Default)]
pub(crate) struct GraphIndex {
    /// node id -> (hard parent node ids, soft parent node ids).
    parents_by_node: HashMap<String, (Vec<String>, Vec<String>)>,
    /// runId -> node id (so a run with a known runId resolves to its node).
    node_by_run: HashMap<String, String>,
}

impl GraphIndex {
    /// Build the index from a parsed graph.json value. Resolves each node's
    /// incoming edge ids (`deps`) through `edges` into parent node ids, split by
    /// edge `type`. Unknown edge ids are skipped.
    pub(crate) fn from_value(value: &serde_json::Value) -> Self {
        let mut index = GraphIndex::default();
        let Some(nodes) = value.get("nodes").and_then(serde_json::Value::as_object) else {
            return index;
        };
        let edges = value.get("edges").and_then(serde_json::Value::as_object);

        // edge id -> from node id (the parent), with type.
        let resolve_edge = |edge_id: &str| -> Option<(String, bool)> {
            let edge = edges?.get(edge_id)?;
            let from = edge.get("from").and_then(serde_json::Value::as_str)?;
            if from.trim().is_empty() {
                return None;
            }
            let is_hard = edge
                .get("type")
                .and_then(serde_json::Value::as_str)
                .map(|kind| kind.trim().eq_ignore_ascii_case("hard"))
                .unwrap_or(false);
            Some((from.to_string(), is_hard))
        };

        for (node_id, node) in nodes {
            let mut hard = Vec::new();
            let mut soft = Vec::new();
            if let Some(deps) = node.get("deps").and_then(serde_json::Value::as_array) {
                for dep in deps {
                    let Some(edge_id) = dep.as_str() else {
                        continue;
                    };
                    if let Some((parent, is_hard)) = resolve_edge(edge_id) {
                        if is_hard {
                            hard.push(parent);
                        } else {
                            soft.push(parent);
                        }
                    }
                }
            }
            index.parents_by_node.insert(node_id.clone(), (hard, soft));

            if let Some(run_id) = node.get("runId").and_then(serde_json::Value::as_str) {
                if !run_id.trim().is_empty() {
                    index
                        .node_by_run
                        .insert(run_id.to_string(), node_id.clone());
                }
            }
        }

        index
    }

    /// Hard and soft parent node ids for a run, looked up first by its runId then
    /// by treating the run id itself as a node id. Returns empty vectors when the
    /// run has no node in the graph (flat behavior).
    pub(crate) fn deps_for_run(&self, run_id: &str) -> (Vec<String>, Vec<String>) {
        let node_id = self
            .node_by_run
            .get(run_id)
            .map(String::as_str)
            .unwrap_or(run_id);
        self.parents_by_node
            .get(node_id)
            .cloned()
            .unwrap_or_default()
    }
}

thread_local! {
    /// Per-repo cache of the parsed graph index, refreshed at most once per short
    /// window so a single `load_persisted_agents` pass reads graph.json once.
    static GRAPH_INDEX_CACHE: RefCell<Option<(PathBuf, Instant, GraphIndex)>> =
        const { RefCell::new(None) };
}

const GRAPH_INDEX_TTL: Duration = Duration::from_millis(500);

/// Load `.rudder/graph.json` for a repo as a [`GraphIndex`], reading from disk at
/// most once per [`GRAPH_INDEX_TTL`] window per repo. Absent or invalid graph.json
/// yields an empty index (flat behavior).
pub(crate) fn cached_graph_index(repo_root: &Path) -> GraphIndex {
    GRAPH_INDEX_CACHE.with(|cell| {
        if let Some((cached_root, loaded_at, index)) = cell.borrow().as_ref() {
            if cached_root == repo_root && loaded_at.elapsed() < GRAPH_INDEX_TTL {
                return index.clone();
            }
        }
        let index = load_graph_index(repo_root);
        *cell.borrow_mut() = Some((repo_root.to_path_buf(), Instant::now(), index.clone()));
        index
    })
}

fn load_graph_index(repo_root: &Path) -> GraphIndex {
    let Ok(raw) = fs::read_to_string(graph_json_path(repo_root)) else {
        return GraphIndex::default();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return GraphIndex::default();
    };
    GraphIndex::from_value(&value)
}

pub(crate) fn read_migration_manifest(repo_root: &Path) -> Vec<MigratedAgent> {
    let manifest_path = repo_root.join(".rudder").join("migration.json");
    let Ok(raw) = fs::read_to_string(&manifest_path) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    let agents = value
        .get("agents")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for agent in agents {
        let run_id = agent
            .get("runId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let session_id = agent
            .get("sessionId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let workspace_path = agent
            .get("workspacePath")
            .and_then(|v| v.as_str())
            .map(PathBuf::from)
            .unwrap_or_else(|| repo_root.to_path_buf());
        let fresh_prompt = agent
            .get("freshPrompt")
            .and_then(|v| v.as_str())
            .filter(|v| !v.trim().is_empty())
            .map(ToOwned::to_owned);
        if run_id.is_empty() {
            continue;
        }
        out.push(MigratedAgent {
            run_id,
            session_id,
            workspace_path,
            fresh_prompt,
        });
    }
    out
}

pub(crate) fn create_main_agent(
    repo_root: &Path,
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    prompt: &str,
) -> AgentRun {
    let branch = current_branch_at(repo_root).unwrap_or_else(|| "HEAD".to_string());
    let task_summary = if prompt.trim().is_empty() {
        branch
    } else {
        summarize_task(prompt)
    };
    let now = now_stamp();
    AgentRun {
        pinned: false,
        id: new_run_id("main branch"),
        created_at: now.clone(),
        mode: AgentMode::Main,
        task: if prompt.trim().is_empty() {
            "main branch".to_string()
        } else {
            prompt.trim().to_string()
        },
        task_summary,
        current_prompt: prompt.trim().to_string(),
        turns: Vec::new(),
        last_user_input_at: now,
        backend,
        model: model.to_string(),
        effort,
        // Every caller makes a new row: it starts on the backend's default account.
        account: new_agent_account(backend, model),
        status: AgentStatus::Stopped,
        cwd: repo_root.to_path_buf(),
        workspace_path: None,
        workspace_name: None,
        jj_change_id: None,
        integration: IntegrationEvidence::default(),
        publish: PublishEvidence::default(),
        delivery: DeliveryEvidence::for_task(prompt),
        session_id: None,
        execution_profile: None,
        terminal: None,
        terminal_size: None,
        last_output_at: Instant::now(),
        completed_at: None,
        autosteered: false,
        plain_process: false,
        interactive_orchestrator: false,
        needs_permission: false,
        needs_user_input: false,
        codex_plan_menu: false,
        pending_model_switch: None,
        codex_goal_menu: None,
        codex_rate_limit_menu: None,
        compacting_since: None,
        background: Default::default(),
        wait_signal: None,
        worker_exit_note: None,
        parked: None,
        last_error: None,
        worker_input_draft: String::new(),
        worker_input_cursor: 0,
        worker_input_is_prompt: false,
        last_drain_at: None,
        review_source_ids: Vec::new(),
        deps: Vec::new(),
        soft_deps: Vec::new(),
        node_id: None,
        plan_id: None,
        reviewed_at: None,
        reconcile_planner: false,
        resume_turn: false,
        plan_stream: None,
        plan_output_cache: None,
        last_worker_input_at: None,
        merge_resolver: false,
        merge_requested: false,
        merge_conflict: false,
        merge_conflict_files: Vec::new(),
        had_merge_conflict: false,
        done_summary: None,
        tokens_in: 0,
        tokens_out: 0,
        tokens_due: false,
        parent_run: None,
    }
}

/// Build a ONE-OFF agent: a single conversational agent that runs in the MAIN checkout
/// (no jj workspace, no DAG node) for a question or a small self-contained change. Mirrors
/// `create_main_agent` but with `AgentMode::OneOff` and the task seeded from the request.
/// `status` starts Stopped/`terminal` None; `start_oneoff_task` spawns the PTY.
pub(crate) fn create_oneoff_agent(
    repo_root: &Path,
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    prompt: &str,
) -> AgentRun {
    let now = now_stamp();
    let mut run = create_main_agent(repo_root, backend, model, effort, prompt);
    run.id = new_run_id("one-off");
    run.created_at = now.clone();
    run.mode = AgentMode::OneOff;
    run.task = prompt.trim().to_string();
    run.task_summary = summarize_task(prompt);
    run.current_prompt = prompt.trim().to_string();
    run
}

pub(crate) fn load_persisted_agents(repo_root: &Path) -> Vec<AgentRun> {
    let Ok(entries) = fs::read_dir(native_runs_dir(repo_root)) else {
        return Vec::new();
    };
    let mut agents: Vec<AgentRun> = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let path = entry.path().join("run.json");
        // A missing/corrupt/partial run.json used to make the agent silently vanish on
        // reload (filter_map swallowed it). Log the path + reason so a lost agent is
        // diagnosable; still skip it (we cannot reconstruct a malformed record).
        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(_) => continue,
        };
        let mut record = match serde_json::from_str::<serde_json::Value>(&raw) {
            Ok(record) => record,
            Err(error) => {
                eprintln!("rudder: skipping unreadable {}: {error}", path.display());
                continue;
            }
        };
        heal_moved_repo_paths(&mut record, repo_root);
        match agent_from_run_record(repo_root, record) {
            Some(agent) => agents.push(agent),
            None => eprintln!("rudder: skipping {} (run record missing required fields)", path.display()),
        }
    }
    // Drop any TRANSIENT reconcile planner left on disk (e.g. by a crash mid-reconcile,
    // or an older build that never deleted them). They are ephemeral helpers, not the
    // pinned orchestrator: reloading one as a RudderPlan row would surface a phantom
    // second orchestrator in the agent pane. The real planner has reconcile_planner=false.
    agents.retain(|run| !run.reconcile_planner);
    agents.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    // ONE ORCHESTRATOR PER PLAN on reload: keep the NEWEST pinned planner for each
    // plan id (rows are sorted desc, so the first one seen per plan wins) and drop
    // older rows of the SAME plan. Every plan ever run persists its planner row and
    // `is_orchestrator()` is true for all of them, so without this a long-lived repo
    // reloads a phantom orchestrator per past refine/rebase.
    //
    // This used to keep exactly one orchestrator overall, which was right when only
    // one plan could exist. With concurrent plans it silently collapsed them: two
    // live plans survived in memory but came back as one after any restart, so the
    // second plan's row — and the way into its pane — was gone. Rows predating plan
    // ids carry None and still collapse to the newest, which is the old behavior and
    // the only safe reading of an unowned planner.
    //
    // Orchestrators whose plan no longer exists are dropped by the caller, which is
    // the only place that knows which plans were restored. In-memory only; nothing
    // is written to disk during a read.
    let mut seen_plans: HashSet<Option<String>> = HashSet::new();
    agents.retain(|run| {
        if run.is_orchestrator() {
            return seen_plans.insert(run.plan_id.clone());
        }
        true
    });
    agents
}

pub(crate) fn stop_request_path(repo_root: &Path, run_id: &str) -> PathBuf {
    native_run_dir(repo_root, run_id).join("stop-request.json")
}

pub(crate) fn stop_requested(repo_root: &Path, run_id: &str) -> bool {
    stop_request_path(repo_root, run_id).is_file()
}

pub(crate) fn clear_stop_request(repo_root: &Path, run_id: &str) {
    let _ = fs::remove_file(stop_request_path(repo_root, run_id));
}

/// Recorded absolute paths survive a repo RENAME or MOVE; the repo does not.
/// A run record's workspace and cwd live INSIDE the repo and moved with it, so
/// when the record's `repoRoot` disagrees with the root the record was read
/// from, every stored path under the old root has an exact counterpart under
/// the new one. Rewriting the prefix makes the record true again — without
/// this, one `mv` of the repo directory made every relaunch spawn into a
/// nonexistent cwd and die with "agent process exited (exit 1)". (jj survives
/// the same rename because its workspace pointers are relative; this is the
/// derive-don't-cache principle applied to our own records.)
pub(crate) fn heal_moved_repo_paths(record: &mut serde_json::Value, actual_root: &Path) {
    let current = actual_root.to_string_lossy().to_string();
    // Rule 1: prefix-remap against the STORED root, when it disagrees.
    let stored_root = record
        .get("repoRoot")
        .and_then(serde_json::Value::as_str)
        .filter(|root| !root.is_empty() && *root != current)
        .map(ToString::to_string);
    // Rule 2 exists because rule 1 is not enough: a later save can rewrite
    // repoRoot alone (observed in the field: repoRoot said the new name while
    // workspace.path still said the old one), which makes the stored root
    // USELESS as a key. Workspaces always live at
    // <root>/.rudder-workspaces/..., so whatever precedes that marker in a
    // stored path is some spelling of the root — rebase it onto the real one.
    remap_strings(record, stored_root.as_deref(), &current);
    // Rule 3: a record inside <root>/.rudder/runs belongs to <root> by
    // construction; the field is derivable, so derive it.
    if let Some(root_field) = record.get_mut("repoRoot") {
        if root_field.is_string() {
            *root_field = serde_json::Value::String(current);
        }
    }
}

/// Directory inside the repo holding one jj workspace per agent.
pub(crate) const AGENT_WORKSPACES_DIR: &str = ".rudder-workspaces";
/// The pre-rename name for the same directory. Still recognized wherever a path
/// is CLASSIFIED, because a jj workspace stays registered under the absolute
/// path it was created at. Only NEW workspaces use AGENT_WORKSPACES_DIR.
pub(crate) const LEGACY_AGENT_WORKSPACES_DIR: &str = ".rudder-worktrees";

/// Every jj workspace Rudder adds is named `rudder-<run id>`, or `rudder-<id>-<hash>`
/// for a plan node or an older run (`workspaceNameFor`
/// in src/jj.ts; a moved agent keeps its laptop name). Any other name was made by
/// someone else, and the workspace GC must leave it and its directory alone.
pub(crate) const RUDDER_WORKSPACE_NAME_PREFIX: &str = "rudder-";

/// `jj workspace list` as the workspace GC reads it.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct WorkspaceRegistry {
    /// Rudder's own workspaces that no live row owns, with their root when jj
    /// says where it is.
    pub(crate) orphans: Vec<(String, Option<PathBuf>)>,
    /// Roots of workspaces somebody else made.
    pub(crate) foreign_roots: Vec<PathBuf>,
    /// Somebody else's workspace is registered but jj did not say where it is,
    /// so no directory can be told apart from it.
    pub(crate) foreign_root_unknown: bool,
}

/// Sort a `jj workspace list` listing. `with_roots` means each line is
/// `name\troot` (the `-T` template); otherwise it is jj's default `name: ...`.
/// A row owns its workspace by name or, for records that never stored the name,
/// by root.
pub(crate) fn classify_registered_workspaces(
    listing: &str,
    with_roots: bool,
    live_names: &HashSet<String>,
    live_roots: &HashSet<PathBuf>,
) -> WorkspaceRegistry {
    let mut registry = WorkspaceRegistry::default();
    for line in listing.lines() {
        let (name, root) = if with_roots {
            let (name, root) = line.split_once('\t').unwrap_or((line, ""));
            let root = root.trim();
            (name.trim(), (!root.is_empty()).then(|| canonical_or_raw(Path::new(root))))
        } else {
            (line.split(':').next().unwrap_or("").trim(), None)
        };
        if name.is_empty() || name == "default" || live_names.contains(name) {
            continue;
        }
        if root.as_ref().is_some_and(|root| live_roots.contains(root)) {
            continue;
        }
        if name.starts_with(RUDDER_WORKSPACE_NAME_PREFIX) {
            registry.orphans.push((name.to_string(), root));
        } else if let Some(root) = root {
            registry.foreign_roots.push(root);
        } else {
            registry.foreign_root_unknown = true;
        }
    }
    registry
}

/// The canonical path when it resolves, so `/tmp` and `/private/tmp` compare equal.
pub(crate) fn canonical_or_raw(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// A directory that is a checkout of its own (a jj workspace or a git worktree).
pub(crate) fn is_checkout_dir(path: &Path) -> bool {
    path.join(".jj").exists() || path.join(".git").exists()
}

/// True when `path` sits inside either spelling of the agent-workspaces dir.
pub(crate) fn is_under_agent_workspaces(path: &Path) -> bool {
    path.components().any(|component| {
        component.as_os_str() == AGENT_WORKSPACES_DIR
            || component.as_os_str() == LEGACY_AGENT_WORKSPACES_DIR
    })
}

const WORKSPACES_MARKERS: [&str; 2] = ["/.rudder-workspaces/", "/.rudder-worktrees/"];

fn remap_strings(value: &mut serde_json::Value, old_root: Option<&str>, new_root: &str) {
    match value {
        serde_json::Value::String(text) => {
            if let Some(old_root) = old_root {
                if text == old_root {
                    *text = new_root.to_string();
                    return;
                }
                if let Some(rest) = text.strip_prefix(&format!("{old_root}/")) {
                    *text = format!("{new_root}/{rest}");
                    return;
                }
            }
            for marker in WORKSPACES_MARKERS {
                if let Some(index) = text.find(marker) {
                    // Only a path is rebased. Prose that mentions a workspace
                    // path (a prompt, the task, a summary) keeps every word.
                    let root_part = &text[..index];
                    let is_path = root_part.starts_with('/')
                        && !root_part.contains(char::is_whitespace);
                    if is_path && !text.starts_with(new_root) {
                        *text = format!("{new_root}{}", &text[index..]);
                    }
                    break;
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                remap_strings(item, old_root, new_root);
            }
        }
        serde_json::Value::Object(map) => {
            for (_, item) in map.iter_mut() {
                remap_strings(item, old_root, new_root);
            }
        }
        _ => {}
    }
}

pub(crate) fn agent_from_run_record(
    repo_root: &Path,
    record: serde_json::Value,
) -> Option<AgentRun> {
    parse_agent_run_record(repo_root, record)
}

fn parse_agent_run_record(repo_root: &Path, record: serde_json::Value) -> Option<AgentRun> {
    let id = record.get("id")?.as_str()?.to_string();
    let task = record.get("task")?.as_str()?.to_string();
    let raw_task_summary = record
        .get("taskSummary")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(ToOwned::to_owned);
    let default_task_summary = summarize_task(&task);
    let task_summary = match (
        raw_task_summary.as_deref(),
        rudder_plan_worker_title_from_prompt(&task),
    ) {
        (Some(summary), Some(title))
            if summary == default_task_summary || summary.contains("rudder-plan coordinator") =>
        {
            truncate_chars(&title, 56)
        }
        (Some(summary), _) => summary.to_string(),
        (None, Some(title)) => truncate_chars(&title, 56),
        (None, None) => default_task_summary,
    };
    let backend = record
        .get("backend")
        .and_then(|value| value.as_str())
        .and_then(Backend::parse)
        .unwrap_or(Backend::Claude);
    let model = record
        .get("model")
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| default_model_for(backend).to_string());
    let effort = record
        .get("effort")
        .and_then(|value| value.as_str())
        .and_then(EffortLevel::parse);
    let account = record
        .get("account")
        .and_then(serde_json::Value::as_str)
        .filter(|account| *account != MAIN_ACCOUNT)
        .map(ToOwned::to_owned);
    let status = agent_status_from_record(record.get("status").and_then(|value| value.as_str()));
    let created_at = record
        .get("createdAt")
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned)
        .unwrap_or_else(now_stamp);
    let turns = turns_from_run_record(&record, &created_at, &task);
    let current_prompt = record
        .get("currentPrompt")
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned)
        .or_else(|| turns.last().map(|turn| turn.prompt.clone()))
        .unwrap_or_else(|| task.clone());
    let last_user_input_at = record
        .get("lastUserInputAt")
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned)
        .or_else(|| {
            turns
                .iter()
                .rev()
                .find(|turn| turn.source == "user")
                .map(|turn| turn.ts.clone())
        })
        .unwrap_or_else(|| created_at.clone());
    let mode = record
        .get("mode")
        .and_then(|value| value.as_str())
        .and_then(AgentMode::parse)
        .unwrap_or(AgentMode::Execute);
    let workspace = record.get("workspace");
    let workspace_enabled = workspace
        .and_then(|value| value.get("enabled"))
        .and_then(|value| value.as_bool())
        .unwrap_or(false);
    let cwd = workspace
        .and_then(|value| value.get("path"))
        .and_then(|value| value.as_str())
        // An EMPTY string is not a usable cwd. Without this filter a record
        // whose workspace.path is "" (corruption, a half-written record, an
        // interrupted rename) loads with an empty cwd, and every spawn against
        // that row fails silently — a row that is simply "not working" with no
        // error. Fall through to the repo root, the right home for a
        // main-checkout agent anyway.
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| repo_root.to_path_buf());
    let workspace_path = workspace_enabled.then_some(cwd.clone());
    let workspace_name = workspace
        .and_then(|value| value.get("workspaceName"))
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(ToOwned::to_owned);
    let jj_change_id = workspace
        .and_then(|value| value.get("jjChangeId"))
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(ToOwned::to_owned);
    let integration = integration_evidence_from_record(&record);
    let publish = publish_evidence_from_record(&record);
    let delivery = record
        .get("delivery")
        .and_then(|value| DeliveryEvidence::from_json(value, true))
        .unwrap_or_else(|| DeliveryEvidence::for_task(&task));
    let session_id = record
        .get("session")
        .and_then(|value| value.get("nativeSessionId"))
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned);
    let review_source_ids = record
        .get("reviewSourceIds")
        .and_then(|value| value.as_array())
        .map(|values| {
            values
                .iter()
                .filter_map(|value| value.as_str())
                .map(ToOwned::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    // Typed dependencies from the daemon-owned graph.json (read-only here). When
    // absent or the node is not found, both vectors stay empty (flat behavior).
    let (mut deps, soft_deps) = cached_graph_index(repo_root).deps_for_run(&id);

    // Plan node identity persisted by the scheduler-launch path. When present it
    // takes precedence so a restored plan-launched run keeps its gating + the id
    // that unblocks dependents on merge.
    let node_id = record
        .get("nodeId")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(ToOwned::to_owned);
    // The owning plan, when the record was written by a version that knew about it.
    // Absent on older records; `App::new` adopts those into the single restored plan.
    let plan_id = record
        .get("planId")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(ToOwned::to_owned);
    // The review gate has to survive a restart: a crash between reviewing and
    // merging must not silently re-arm the gate, or the user reviews twice and
    // learns to distrust it.
    let reviewed_at = record
        .get("reviewedAt")
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(ToOwned::to_owned);
    if deps.is_empty() {
        if let Some(plan_deps) = record.get("planDeps").and_then(|value| value.as_array()) {
            deps = plan_deps
                .iter()
                .filter_map(|value| value.as_str())
                .map(ToOwned::to_owned)
                .collect();
        }
    }

    let autosteered = record
        .get("autoSteer")
        .and_then(|value| value.get("count"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0)
        > 0;
    let reconcile_planner = record
        .get("reconcilePlanner")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let resume_turn = record
        .get("resumeTurn")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let merge_requested = record
        .get("mergeRequested")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let merge_resolver = record
        .get("mergeResolver")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or_else(|| record.get("resolverFor").is_some());
    let merge_state = record.get("merge");
    let sync_state = record.get("sync");
    let merge_status = merge_state
        .and_then(|value| value.get("status"))
        .and_then(serde_json::Value::as_str);
    let sync_status = sync_state
        .and_then(|value| value.get("status"))
        .and_then(serde_json::Value::as_str);
    let record_status = record.get("status").and_then(serde_json::Value::as_str);
    let merge_conflict = record_status == Some("merge-conflict")
        || merge_status == Some("conflict")
        || sync_status == Some("conflict");
    // Durable conflict history: the explicit marker, or (back-compat with records
    // written before it existed) a still-live conflict state.
    let had_merge_conflict = record
        .get("hadMergeConflict")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
        || merge_conflict;
    let conflict_files_from = |state: Option<&serde_json::Value>| {
        state
            .and_then(|value| value.get("conflictedFiles"))
            .and_then(serde_json::Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(ToOwned::to_owned))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    let mut merge_conflict_files = conflict_files_from(merge_state);
    if merge_conflict_files.is_empty() {
        merge_conflict_files = conflict_files_from(sync_state);
    }
    // Token usage persisted at completion (or by the TS __worker path). Read it
    // back so a post-reload save (merge, rename) does not drop the cost signal.
    let tokens_in = record
        .get("tokens")
        .and_then(|value| value.get("input"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let tokens_out = record
        .get("tokens")
        .and_then(|value| value.get("output"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let interactive_orchestrator = record
        .get("interactiveOrchestrator")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or_else(|| {
            // Back-compat for records written before `interactiveOrchestrator` existed:
            // interactive orchestrators were non-autosteered and stayed running
            // (or stopped after approval). Headless planners generally complete/exit.
            mode == AgentMode::RudderPlan
                && !reconcile_planner
                && !autosteered
                && matches!(status, AgentStatus::Running | AgentStatus::Stopped)
        });

    // Records from the removed managed runtime stay on disk untouched and are
    // never restored as ordinary checkout runs.
    if record.get("managedLocal").is_some() { return None; }
    let parked = ParkedNote::from_record(&record);
    let mut run = AgentRun {
        pinned: record.get("pinned").and_then(serde_json::Value::as_bool).unwrap_or(false),
        plain_process: false,
        id,
        created_at,
        mode,
        plan_id,
        reviewed_at,
        task,
        task_summary,
        current_prompt,
        turns,
        last_user_input_at,
        backend,
        model,
        effort,
        account,
        status,
        cwd,
        workspace_path,
        workspace_name,
        jj_change_id,
        integration,
        publish,
        delivery,
        session_id,
        execution_profile: Some(record.get("executionProfile").and_then(serde_json::Value::as_str).unwrap_or("native").to_string()),
        terminal: None,
        terminal_size: None,
        last_output_at: Instant::now(),
        completed_at: None,
        autosteered,
        interactive_orchestrator,
        needs_permission: false,
        needs_user_input: false,
        codex_plan_menu: false,
        pending_model_switch: record.get("pendingModelSwitch").and_then(serde_json::Value::as_str).map(ToOwned::to_owned),
        codex_goal_menu: None,
        codex_rate_limit_menu: None,
        compacting_since: None,
        background: Default::default(),
        wait_signal: None,
        worker_exit_note: parked.as_ref().map(ParkedNote::card_note),
        parked,
        last_error: None,
        worker_input_draft: String::new(),
        worker_input_cursor: 0,
        worker_input_is_prompt: false,
        last_drain_at: None,
        review_source_ids,
        deps,
        soft_deps,
        node_id,
        // A reconcile planner is a TRANSIENT row that should never reload as a pinned
        // orchestrator. Read the persisted discriminator (absent in old records →
        // false, the real planner); load_persisted_agents filters true ones out.
        reconcile_planner,
        resume_turn,
        plan_stream: None,
        plan_output_cache: None,
        last_worker_input_at: None,
        merge_resolver,
        merge_requested,
        merge_conflict,
        merge_conflict_files,
        had_merge_conflict,
        done_summary: record
            .get("doneSummary")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned),
        tokens_in,
        tokens_out,
        tokens_due: record.get("tokensDue").and_then(serde_json::Value::as_bool).unwrap_or(false),
        parent_run: record.get("parentRunId").and_then(serde_json::Value::as_str).map(ToOwned::to_owned),
    };
    // A record persisted with the resolver labels ("Resolve merge conflicts: …")
    // and merged out of band (records written before the merge-time restore
    // existed, or a labeled run merged via the CLI while the dashboard was
    // closed) would otherwise reload with the clobbered title forever: the
    // restore in mark_agent_and_review_sources_merged only runs at the merge
    // transition. In-memory only (no disk mutation during a read); conflict
    // telemetry rides the durable had_merge_conflict marker, not the label.
    if run.status == AgentStatus::Merged {
        run.restore_pre_conflict_identity();
    }
    Some(run)
}

pub(crate) fn turns_from_run_record(
    record: &serde_json::Value,
    created_at: &str,
    task: &str,
) -> Vec<AgentTurn> {
    let mut turns = record
        .get("turns")
        .and_then(|value| value.as_array())
        .map(|values| {
            values
                .iter()
                .filter_map(turn_from_json)
                .collect::<Vec<AgentTurn>>()
        })
        .unwrap_or_default();

    if turns.is_empty() {
        turns.push(AgentTurn {
            ts: created_at.to_string(),
            prompt: task.to_string(),
            source: "user".to_string(),
        });
    }

    turns
}

pub(crate) fn turn_from_json(value: &serde_json::Value) -> Option<AgentTurn> {
    let prompt = value.get("prompt")?.as_str()?.to_string();
    let ts = value
        .get("ts")
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned)
        .unwrap_or_else(now_stamp);
    let source = value
        .get("source")
        .and_then(|value| value.as_str())
        .unwrap_or("user")
        .to_string();

    Some(AgentTurn { ts, prompt, source })
}

pub(crate) fn agent_status_from_record(status: Option<&str>) -> AgentStatus {
    match status {
        Some("completed") => AgentStatus::Done,
        Some("merged") => AgentStatus::Merged,
        Some("failed") => AgentStatus::Failed,
        Some("running") | Some("steering") | Some("verifying") | Some("created") => {
            AgentStatus::Running
        }
        // A conflicted merge means the WORK finished and only integration is
        // pending: reload it as Done (review bucket, mergeable with m) rather
        // than Stopped, which buried it in "closed" looking cancelled.
        Some("merge-conflict") => AgentStatus::Done,
        Some("cancelled") => AgentStatus::Stopped,
        Some("paused") => AgentStatus::Paused,
        Some("orphaned") => AgentStatus::Orphaned,
        Some("migrated") => AgentStatus::Migrated,
        _ => AgentStatus::Stopped,
    }
}

pub(crate) fn integration_evidence_from_record(record: &serde_json::Value) -> IntegrationEvidence {
    let merge = record.get("merge");
    let text = |field: &str| {
        merge
            .and_then(|value| value.get(field))
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .map(ToOwned::to_owned)
    };
    IntegrationEvidence {
        changes: match record.pointer("/workspace/hasChanges").and_then(serde_json::Value::as_bool) {
            Some(true) => WorkspaceChanges::Changed,
            Some(false) => WorkspaceChanges::Empty,
            None => WorkspaceChanges::Unknown,
        },
        operation_id: text("operationId"),
        // Derived, never loaded: whether the work is still in trunk is a question
        // for jj on every tick, not a flag that can go stale on disk.
        in_trunk: None,
        phase: match record
            .get("lifecyclePhase")
            .and_then(serde_json::Value::as_str)
        {
            Some("integrating") => IntegrationPhase::Integrating,
            Some("resolving") => IntegrationPhase::Resolving,
            Some("pushed") => IntegrationPhase::Pushed,
            Some("merged-local") | Some("merged-locally") => IntegrationPhase::MergedLocal,
            _ if merge
                .and_then(|value| value.get("pushed"))
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false) =>
            {
                IntegrationPhase::Pushed
            }
            _ if merge
                .and_then(|value| value.get("status"))
                .and_then(serde_json::Value::as_str)
                == Some("merged") =>
            {
                IntegrationPhase::MergedLocal
            }
            _ => IntegrationPhase::Pending,
        },
        bookmark: text("targetBranch"),
        merge_change_id: text("mergeChangeId"),
        git_commit: text("localCommit"),
        pushed: merge
            .and_then(|value| value.get("pushed"))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
    }
}

pub(crate) fn run_record_status(status: AgentStatus) -> &'static str {
    match status {
        AgentStatus::Running => "running",
        AgentStatus::Done => "completed",
        AgentStatus::Merged => "merged",
        AgentStatus::Failed => "failed",
        AgentStatus::Stopped => "cancelled",
        AgentStatus::Paused => "paused",
        AgentStatus::Orphaned => "orphaned",
        AgentStatus::Migrated => "migrated",
    }
}

/// Every session a run record names: the ones it left (an edited message, a
/// rewind, a move to another harness), oldest first, then the one it is on.
/// Deleting the agent deletes all of them; a handoff lists them in order.
pub(crate) fn recorded_session_ids(record: &serde_json::Value) -> Vec<String> {
    let session = record.get("session");
    let mut ids: Vec<String> = session
        .and_then(|value| value.get("previousSessionIds"))
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .map(ToOwned::to_owned)
        .collect();
    if let Some(current) = session
        .and_then(|value| value.get("nativeSessionId"))
        .and_then(serde_json::Value::as_str)
    {
        ids.push(current.to_string());
    }
    // In the order they were left: the first time an id appears is where it stays.
    let mut seen = std::collections::HashSet::new();
    ids.retain(|id| !id.trim().is_empty() && seen.insert(id.clone()));
    ids
}

/// Conversations this dashboard made: a Claude session it launched with
/// `--session-id`, an edited chat's or a branch's copy, a Codex fork, and the
/// Codex session its own launch started. A run's record keeps the ones it was
/// on as `session.rudderSessionIds`, and deleting the agent deletes those and
/// no other: a conversation it was switched to (`/resume`, a restored
/// session) belongs to the person.
static RUDDER_SESSIONS: std::sync::Mutex<std::collections::BTreeSet<String>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

pub(crate) fn note_rudder_session(id: &str) {
    RUDDER_SESSIONS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(id.to_string());
}

pub(crate) fn is_rudder_session(id: &str) -> bool {
    RUDDER_SESSIONS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains(id)
}

/// A new Claude session id for a conversation Rudder starts.
pub(crate) fn new_rudder_session_id() -> String {
    let id = uuid::Uuid::new_v4().to_string();
    note_rudder_session(&id);
    id
}

fn string_list(record: &serde_json::Value, key: &str) -> Vec<String> {
    record
        .get("session")
        .and_then(|value| value.get(key))
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// The sessions a run record says Rudder made for that run: the only ones
/// deleting the agent may delete.
pub(crate) fn rudder_session_ids(record: &serde_json::Value) -> Vec<String> {
    string_list(record, "rudderSessionIds")
}

/// The record's `session`: the current id, every id the record named before
/// it, so no conversation the run had is forgotten when it moves on, and which
/// of them Rudder made.
fn session_record(existing: &serde_json::Value, current: Option<&str>) -> serde_json::Value {
    let mut previous = recorded_session_ids(existing);
    previous.retain(|id| Some(id.as_str()) != current);
    let mut made = rudder_session_ids(existing);
    for id in previous.iter().map(String::as_str).chain(current) {
        if is_rudder_session(id) && !made.iter().any(|known| known == id) {
            made.push(id.to_string());
        }
    }
    let mut session = serde_json::Map::new();
    if let Some(current) = current {
        session.insert("nativeSessionId".to_string(), serde_json::json!(current));
    }
    if !previous.is_empty() {
        session.insert("previousSessionIds".to_string(), serde_json::json!(previous));
    }
    if !made.is_empty() {
        session.insert("rudderSessionIds".to_string(), serde_json::json!(made));
    }
    if session.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::Value::Object(session)
    }
}

/// Run folders whose run.json a `rudder merge` child is writing. The dashboard's
/// own save reads the file and writes it back, which could drop the outcome the
/// CLI recorded in between, so it leaves these alone; what changed meanwhile is
/// saved when the merge is applied.
fn records_in_cli() -> std::sync::MutexGuard<'static, HashSet<PathBuf>> {
    static RECORDS: std::sync::OnceLock<std::sync::Mutex<HashSet<PathBuf>>> = std::sync::OnceLock::new();
    RECORDS.get_or_init(Default::default).lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct RecordInCli(PathBuf);

impl RecordInCli {
    fn take(run_dir: PathBuf) -> Self {
        records_in_cli().insert(run_dir.clone());
        Self(run_dir)
    }
}

impl Drop for RecordInCli {
    fn drop(&mut self) {
        records_in_cli().remove(&self.0);
    }
}

pub(crate) fn save_native_run_record(repo_root: &Path, run: &AgentRun) -> Result<()> {
    let run_dir = native_run_dir(repo_root, &run.id);
    if records_in_cli().contains(&run_dir) {
        return Ok(());
    }
    fs::create_dir_all(&run_dir)?;
    let record_path = run_dir.join("run.json");
    let existing_record = fs::read_to_string(&record_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    let target_branch = existing_record
        .get("targetBranch")
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| current_branch_at(repo_root).unwrap_or_else(|| "HEAD".to_string()));
    let base_commit = existing_record
        .get("baseCommit")
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            git_output(repo_root, ["rev-parse", "HEAD"])
                .map(|value| value.trim().to_string())
                .unwrap_or_default()
        });
    let now = now_stamp();
    let turns = run
        .turns
        .iter()
        .map(|turn| {
            serde_json::json!({
                "ts": turn.ts,
                "prompt": turn.prompt,
                "source": turn.source,
            })
        })
        .collect::<Vec<_>>();
    // A workspace's IDENTITY is written once and never unwritten. An in-memory row
    // that has lost its name or change id (reloaded from a partial record, rebuilt
    // by a path that does not carry them) must not erase what disk already knows:
    // without those fields the row cannot be merged, and the orphan sweep stops
    // recognising its directory as owned — which is how a finished-but-unmerged
    // workspace disappeared from a live repo.
    let recorded_workspace_name = existing_record
        .get("workspace")
        .and_then(|value| value.get("workspaceName"))
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned);
    let recorded_change_id = existing_record
        .get("workspace")
        .and_then(|value| value.get("jjChangeId"))
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned);
    let workspace_name = run.workspace_name.clone().or(recorded_workspace_name);
    let jj_change_id = run.jj_change_id.clone().or(recorded_change_id);
    let mut workspace = serde_json::json!({
        "enabled": run.workspace_path.is_some(),
        "path": run.cwd,
        "hasChanges": match (run.status, run.integration.changes) {
            (AgentStatus::Done, WorkspaceChanges::Changed) => Some(true),
            (AgentStatus::Done, WorkspaceChanges::Empty) => Some(false),
            _ => None,
        },
    });
    if let Some(map) = workspace.as_object_mut() {
        if let Some(name) = workspace_name.as_ref() {
            map.insert("workspaceName".to_string(), serde_json::json!(name));
        }
        if let Some(change_id) = jj_change_id.as_ref() {
            map.insert("jjChangeId".to_string(), serde_json::json!(change_id));
        }
    }
    let record_status = if run.status == AgentStatus::Done && run.merge_conflict {
        "merge-conflict"
    } else {
        run_record_status(run.status)
    };
    let mut record = serde_json::json!({
        "id": run.id,
        "status": record_status,
        "lifecyclePhase": run.lifecycle_label(),
        // What a live row is waiting on, for readers outside the dashboard (the
        // phone app): the flags themselves are in-memory only.
        "attention": run_attention(run),
        // The turn ended while work it started still runs in the background
        // (background.rs): `{shells, agents, teammates}`, null otherwise.
        "background": (run.status == AgentStatus::Running && run.wait_signal == Some(WaitSignal::Background))
            .then(|| run.background.to_json()),
        // The phone shows a Codex plan's card only while this is true: Esc on
        // the menu writes nothing to the rollout (`App::poll_codex_rollouts`).
        "codexPlanMenu": run.codex_plan_menu,
        "codexGoalMenu": run.codex_goal_menu,
        "codexRateLimitMenu": run.codex_rate_limit_menu,
        // Claude's compaction spinner is on the pane (`App::poll_agents`): the
        // phone's "Compacting context" row, from this moment (Unix ms).
        "compactingSince": run.compacting_since,
        "mode": run.mode.as_str(),
        // Whether this RudderPlan row is a TRANSIENT reconcile planner (vs the pinned
        // orchestrator). Persisted so an orphan left by a crash mid-reconcile is
        // identifiable on reload and filtered out instead of resurfacing as a second
        // orchestrator. Absent in old records → defaults to false (the real planner).
        "reconcilePlanner": run.reconcile_planner,
        "interactiveOrchestrator": run.interactive_orchestrator,
        "task": run.task,
        "pinned": run.pinned,
        "taskSummary": run.task_summary,
        "backend": run.backend.as_str(),
        "executionProfile": run.terminal.as_ref().and_then(TerminalPane::execution_profile).or(run.execution_profile.as_deref()).unwrap_or("native"),
        "model": run.model,
        "effort": run.effort.map(|effort| effort.as_str()),
        "createdAt": run.created_at,
        "updatedAt": now,
        "repoRoot": repo_root,
        "targetBranch": target_branch,
        "baseCommit": base_commit,
        "workspace": workspace,
        "currentPrompt": run.current_prompt,
        "turns": turns,
        "lastUserInputAt": run.last_user_input_at,
        "autoSteer": { "count": if run.autosteered { 1 } else { 0 }, "max": 2 },
        "reviewSourceIds": run.review_source_ids,
        "mergeResolver": run.merge_resolver,
        // Durable conflict history for telemetry: unlike the `merge` object below
        // (live state, dropped once the conflict resolves), this survives a
        // successful resolution so mergeConflictRate counts resolved conflicts.
        "hadMergeConflict": run.had_merge_conflict || run.merge_conflict,
        // The worker's own completion note summary, shown in the finished-worker
        // card (objective + what it did) and refreshed on every completion.
        "doneSummary": run.done_summary,
        // Plan node identity for scheduler-launched runs. `nodeId` enters the
        // merged set when this run merges; `planDeps` are the hard-dep node ids
        // this run was launched against (so a restored run keeps its gating).
        "nodeId": run.node_id,
        // The plan this run belongs to. Node ids repeat across concurrent plans, so
        // without this a restart could not tell whose node `nodeId` names.
        "planId": run.plan_id,
        "reviewedAt": run.reviewed_at,
        "planDeps": run.deps,
        "delivery": run.delivery.to_json(),
        "session": session_record(&existing_record, run.session_id.as_deref()),
        // Written every time (null once awake): the carry-over below keeps any
        // key this projection leaves out, which would keep a woken row asleep.
        "parked": run.parked.as_ref().map(ParkedNote::to_json),
    });
    // The agent that started this one as its helper (helpers.rs). Set
    // outside the literal above, which is at json!'s recursion limit.
    record["parentRunId"] = serde_json::json!(run.parent_run);
    // Why a turn failed, as the agent's own hook said it ("Individual quota
    // reached ... Resets in 1h50m"): the app says so instead of a bare "Turn failed".
    record["attentionDetail"] = serde_json::json!(run_attention_detail(run));
    record["pendingModelSwitch"] = serde_json::json!(run.pending_model_switch);
    // Native and TS commands share run.json. Preserve fields owned by the TS
    // merge/undo/verifier layers instead of replacing the document with the
    // native projection on every UI transition.
    if let (Some(record_map), Some(existing_map)) =
        (record.as_object_mut(), existing_record.as_object())
    {
        for (key, value) in existing_map {
            record_map
                .entry(key.clone())
                .or_insert_with(|| value.clone());
        }
    }
    if run.backend == Backend::Antigravity {
        record["antigravityRemoteControl"] = run
            .terminal
            .as_ref()
            .zip(run.session_id.as_deref())
            .and_then(|(terminal, conversation_id)| {
                let previous = &existing_record["antigravityRemoteControl"];
                let previous_url = (previous["terminalId"].as_str() == Some(terminal.instance_id()))
                    .then(|| previous["url"].as_str())
                    .flatten();
                antigravity::remote_control_url(
                    terminal.output_log_snapshot(),
                    conversation_id,
                    previous_url,
                )
                .map(|url| serde_json::json!({ "terminalId": terminal.instance_id(), "url": url }))
            })
            .unwrap_or(serde_json::Value::Null);
    } else if let Some(map) = record.as_object_mut() {
        map.remove("antigravityRemoteControl");
    }
    if let Some(pid) = run
        .terminal
        .as_ref()
        .and_then(TerminalPane::child_process_id)
    {
        record["process"] = serde_json::json!({
            "pid": pid,
            "controllerPid": pid,
            "backendPid": pid,
            "owner": "native-pty",
        });
    } else if let Some(map) = record.as_object_mut() {
        // A native-owned process exists only while this dashboard owns a live PTY.
        // Never preserve the previous process object after shutdown/reconciliation:
        // that was the source of dead PIDs being presented as running work.
        map.remove("process");
    }
    if run.merge_conflict {
        if let Some(map) = record.as_object_mut() {
            map.insert(
                "merge".to_string(),
                serde_json::json!({
                    "status": "conflict",
                    "conflictedFiles": run.merge_conflict_files,
                }),
            );
        }
    } else if run.status == AgentStatus::Merged {
        let mut merge = existing_record
            .get("merge")
            .cloned()
            .filter(serde_json::Value::is_object)
            .unwrap_or_else(|| serde_json::json!({}));
        merge["status"] = serde_json::json!("merged");
        if let Some(map) = merge.as_object_mut() {
            map.remove("conflictedFiles");
            if let Some(bookmark) = run.integration.bookmark.as_ref() {
                map.insert("targetBranch".to_string(), serde_json::json!(bookmark));
            }
            if let Some(change) = run.integration.merge_change_id.as_ref() {
                map.insert("mergeChangeId".to_string(), serde_json::json!(change));
            }
            if let Some(commit) = run.integration.git_commit.as_ref() {
                map.insert("localCommit".to_string(), serde_json::json!(commit));
            }
            map.insert(
                "pushed".to_string(),
                serde_json::json!(run.integration.pushed),
            );
            if run.integration.pushed && !map.contains_key("pushedAt") {
                map.insert("pushedAt".to_string(), serde_json::json!(now));
            }
        }
        record["merge"] = merge;
    } else if let Some(map) = record.as_object_mut() {
        // A live conflict is the only non-terminal integration state native
        // owns. Do not retain an old conflict object after re-goal/retry.
        if map
            .get("merge")
            .and_then(|value| value.get("status"))
            .and_then(serde_json::Value::as_str)
            == Some("conflict")
        {
            map.remove("merge");
        }
    }
    if run.terminal.is_none() && run.status != AgentStatus::Running {
        if let Some(map) = record.as_object_mut() {
            map.remove("process");
        }
    }
    // Written only while set. The carry-over above keeps keys this projection
    // leaves out, so a cleared flag must be removed explicitly or it would come
    // back on the next boot.
    if let Some(map) = record.as_object_mut() {
        if run.resume_turn {
            map.insert("resumeTurn".to_string(), serde_json::json!(true));
        } else {
            map.remove("resumeTurn");
        }
        // The turn ended and its token scan has not: a dashboard that stops
        // now leaves the scan to the next one.
        if run.tokens_due {
            map.insert("tokensDue".to_string(), serde_json::json!(true));
        } else {
            map.remove("tokensDue");
        }
        if run.merge_requested {
            map.insert("mergeRequested".to_string(), serde_json::json!(true));
        } else {
            map.remove("mergeRequested");
        }
        match run.account.as_ref() {
            Some(account) => map.insert("account".to_string(), serde_json::json!(account)),
            None => map.remove("account"),
        };
    }
    // What Rudder DID when it published this row: the branch it pushed and the PR
    // it opened. The PR's state (draft/open/merged/closed) is GitHub's to answer:
    // native logic re-derives it on a poll and never loads it back (§12.7). It is
    // still WRITTEN, as `observedState` + `observedAt`, so readers that cannot run
    // `gh` themselves (the cloud supervisor, the phone) see the last answer with
    // its age. A cache for remote readers, never an input to native decisions.
    if run.publish.is_published() || run.publish.branch.is_some() {
        let mut published = serde_json::json!({});
        let recorded_publish = existing_record.get("publish");
        if let Some(map) = published.as_object_mut() {
            if let Some(branch) = run.publish.branch.as_ref() {
                map.insert("branch".to_string(), serde_json::json!(branch));
            }
            if let Some(number) = run.publish.number {
                map.insert("number".to_string(), serde_json::json!(number));
            }
            if let Some(url) = run.publish.url.as_ref() {
                map.insert("url".to_string(), serde_json::json!(url));
            }
            match run.publish.state.as_ref() {
                Some(state) => {
                    map.insert("observedState".to_string(), serde_json::json!(state));
                    let at = run
                        .publish
                        .observed_at
                        .clone()
                        .unwrap_or_else(|| now.clone());
                    map.insert("observedAt".to_string(), serde_json::json!(at));
                }
                // Not asked yet this session (state is never loaded): keep the last
                // observation on disk instead of erasing it until the next poll.
                None => {
                    for key in ["observedState", "observedAt"] {
                        if let Some(value) = recorded_publish.and_then(|value| value.get(key)) {
                            map.insert(key.to_string(), value.clone());
                        }
                    }
                }
            }
        }
        if let Some(map) = record.as_object_mut() {
            map.insert("publish".to_string(), published);
        }
    }
    // Best-effort token usage captured from the backend's session log at
    // completion. Like the TS __worker path, a run with no usage leaves the
    // `tokens` field absent rather than persisting zeros.
    if run.tokens_in + run.tokens_out > 0 {
        if let Some(map) = record.as_object_mut() {
            map.insert(
                "tokens".to_string(),
                serde_json::json!({ "input": run.tokens_in, "output": run.tokens_out }),
            );
        }
    }
    // `updatedAt` means "something about this run changed". Re-saving an
    // unchanged row (reconcile passes, repaints, the PR poll) used to stamp it
    // anyway, which reshuffled the phone's lists and pulled week-old rows back
    // into its recent groups. Unchanged content is not written at all.
    if record_content_unchanged(&record, &existing_record) {
        return Ok(());
    }
    // A new name is not activity either: a renamed row kept jumping to the
    // top of every list, out from under the pointer in the app's sidebar. Nor
    // are the token totals of a turn whose end is already recorded.
    if same_apart_from(&record, &existing_record, &["updatedAt", "taskSummary", "tokens", "tokensDue"]) {
        if let (Some(map), Some(at)) =
            (record.as_object_mut(), existing_record.get("updatedAt"))
        {
            map.insert("updatedAt".to_string(), at.clone());
        }
    }
    write_run_record(&record_path, &record)
}

/// run.json key holding the workspace path a row was reported missing at, so
/// a vanished workspace is reported once rather than on every dashboard start.
const WORKSPACE_MISSING_REPORTED: &str = "workspaceMissingReported";

pub(crate) fn workspace_missing_reported(repo_root: &Path, run_id: &str) -> Option<String> {
    let raw = fs::read_to_string(native_run_dir(repo_root, run_id).join("run.json")).ok()?;
    let record = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    record.get(WORKSPACE_MISSING_REPORTED)?.as_str().map(ToOwned::to_owned)
}

pub(crate) fn note_workspace_missing_reported(repo_root: &Path, run_id: &str, workspace: &str) -> Result<()> {
    let path = native_run_dir(repo_root, run_id).join("run.json");
    let mut record: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path)?)?;
    record
        .as_object_mut()
        .context("run.json is not an object")?
        .insert(WORKSPACE_MISSING_REPORTED.to_string(), serde_json::json!(workspace));
    write_run_record(&path, &record)
}

fn write_run_record(record_path: &Path, record: &serde_json::Value) -> Result<()> {
    let temp = record_path.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    ));
    fs::write(
        &temp,
        format!("{}\n", serde_json::to_string_pretty(record)?),
    )?;
    fs::rename(temp, record_path)?;
    Ok(())
}

/// Whether a freshly built run record says the same thing as the one on disk,
/// ignoring `updatedAt` (which the builder always stamps with now).
pub(crate) fn record_content_unchanged(
    record: &serde_json::Value,
    existing: &serde_json::Value,
) -> bool {
    same_apart_from(record, existing, &["updatedAt"])
}

/// Whether a run record says the same thing as the one on disk once `keys`
/// are left out of both.
fn same_apart_from(
    record: &serde_json::Value,
    existing: &serde_json::Value,
    keys: &[&str],
) -> bool {
    let strip = |value: &serde_json::Value| {
        let mut value = value.clone();
        if let Some(map) = value.as_object_mut() {
            for key in keys {
                map.remove(*key);
            }
        }
        value
    };
    existing.as_object().is_some_and(|map| !map.is_empty()) && strip(record) == strip(existing)
}

/// Read the `merge` (or `sync`) state object back from a run's run.json. The TS
/// `rudder merge`/`rudder sync` commands record their outcome there and exit 0
/// even on conflict, so the native side reads the recorded status rather than
/// the process exit code to tell merged/synced from conflict.
pub(crate) fn read_run_record_field(
    repo_root: &Path,
    run_id: &str,
    field: &str,
) -> Option<serde_json::Value> {
    let path = native_run_dir(repo_root, run_id).join("run.json");
    let raw = fs::read_to_string(path).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    value.get(field).cloned()
}

/// Hard cap on a `rudder merge`/`rudder sync` shell-out: it runs on the UI thread, so a
/// hung jj/node child must be killed rather than freeze the TUI forever.
const RUDDER_JJ_CLI_TIMEOUT: Duration = Duration::from_secs(120);

/// Outcome of shelling out to a `rudder merge`/`rudder sync` jj run.
pub(crate) enum JjCliOutcome {
    Ok { integration: IntegrationEvidence },
    Conflict { files: Vec<String> },
    Failed { error: String },
}

/// Kills a child and everything it started: a hung jj left alive would keep the
/// child's pipes open, and whoever reads them would wait for good.
fn kill_with_descendants(child: &mut std::process::Child) {
    let listed = Command::new("ps").args(["-axo", "pid=,ppid="]).output();
    let _ = child.kill();
    let Ok(listed) = listed else { return };
    let table: Vec<(u32, u32)> = String::from_utf8_lossy(&listed.stdout)
        .lines()
        .filter_map(|line| {
            let mut ids = line.split_whitespace().map(str::parse);
            Some((ids.next()?.ok()?, ids.next()?.ok()?))
        })
        .collect();
    let mut tree = vec![child.id()];
    let mut next = 0;
    while next < tree.len() {
        let parent = tree[next];
        tree.extend(table.iter().filter(|(_, of)| *of == parent).map(|(pid, _)| *pid));
        next += 1;
    }
    for pid in &tree[1..] {
        // SAFETY: a plain signal to a process this command started.
        unsafe { libc::kill(*pid as libc::pid_t, libc::SIGKILL) };
    }
}

/// Run `rudder <command> <run_id>` synchronously (the TS command routes through
/// the jj merge/sync helpers and captures op-log for undo), then
/// read back run.json to classify the outcome. Mirrors the cloudio.rs
/// locate_rudder_cli + Command::output pattern.
pub(crate) fn run_rudder_jj_command(
    repo_root: &Path,
    command: &str,
    run_id: &str,
    state_field: &str,
) -> JjCliOutcome {
    let Some(rudder) = locate_rudder_cli() else {
        return JjCliOutcome::Failed {
            error: "rudder CLI not found on PATH".to_string(),
        };
    };
    // A merge from the TUI is an explicit user action; allow a dirty target. The
    // merge lands on the main bookmark and the checkout's own edits are rebased on
    // top, still uncommitted (undoable via `rudder undo`), so the git-style dirty
    // gate would only get in the way. (Rudder's own files never count as dirty;
    // see jj.ts.)
    // `merge-auto` is automatic integration: same merge, but a conflict restores
    // the pre-merge operation so nothing half-merged is left in the checkout.
    let (command, extra): (&str, &[&str]) = match command {
        // Merge first: the project's quick check runs once after the merge
        // lands (off the UI thread), never as a gate in front of it.
        "merge" => ("merge", &["--allow-dirty", "--skip-checks"]),
        "merge-auto" => ("merge", &["--allow-dirty", "--abort-on-conflict", "--skip-checks"]),
        other => (other, &[]),
    };
    let _record = RecordInCli::take(native_run_dir(repo_root, run_id));
    // Never `Command::output()` (unbounded wait): a hung jj/node child would hold
    // up every later merge, so spawn + poll with a deadline and kill the child if
    // it blows through it.
    let mut child = match Command::new(&rudder)
        .arg(command)
        .arg(run_id)
        .args(extra)
        .current_dir(repo_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            return JjCliOutcome::Failed {
                error: format!("failed to run rudder {command}: {error}"),
            };
        }
    };
    // Drain both pipes from threads so a chatty child can never fill a pipe buffer and
    // deadlock against the wait loop (and so the readers see EOF after a kill).
    let read_pipe = |pipe: Option<Box<dyn Read + Send>>| {
        pipe.map(|mut pipe| {
            thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = pipe.read_to_end(&mut buf);
                buf
            })
        })
    };
    let stdout_reader = read_pipe(child.stdout.take().map(|p| Box::new(p) as _));
    let stderr_reader = read_pipe(child.stderr.take().map(|p| Box::new(p) as _));
    let deadline = Instant::now() + RUDDER_JJ_CLI_TIMEOUT;
    let timed_out = loop {
        match child.try_wait() {
            Ok(Some(_)) => break false,
            Ok(None) => {
                if Instant::now() >= deadline {
                    kill_with_descendants(&mut child);
                    let _ = child.wait(); // reap; closes the pipes so the readers finish
                    break true;
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return JjCliOutcome::Failed {
                    error: format!("failed to run rudder {command}: {error}"),
                };
            }
        }
    };
    let join = |reader: Option<thread::JoinHandle<Vec<u8>>>| {
        reader
            .and_then(|handle| handle.join().ok())
            .unwrap_or_default()
    };
    let (cli_stdout, cli_stderr) = (join(stdout_reader), join(stderr_reader));
    if timed_out {
        return JjCliOutcome::Failed {
            error: format!(
                "rudder {command} timed out after {}s; the jj workspace may need attention",
                RUDDER_JJ_CLI_TIMEOUT.as_secs()
            ),
        };
    }

    let state = read_run_record_field(repo_root, run_id, state_field);
    let status = state
        .as_ref()
        .and_then(|value| value.get("status"))
        .and_then(serde_json::Value::as_str);
    match status {
        Some("merged") | Some("synced") => {
            let record = fs::read_to_string(native_run_dir(repo_root, run_id).join("run.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                .unwrap_or_else(|| serde_json::json!({}));
            JjCliOutcome::Ok {
                integration: integration_evidence_from_record(&record),
            }
        }
        Some("conflict") => {
            let files = state
                .as_ref()
                .and_then(|value| value.get("conflictedFiles"))
                .and_then(serde_json::Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(ToOwned::to_owned))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            JjCliOutcome::Conflict { files }
        }
        _ => {
            let recorded = state
                .as_ref()
                .and_then(|value| value.get("error"))
                .and_then(serde_json::Value::as_str)
                .map(ToOwned::to_owned);
            let stderr = String::from_utf8_lossy(&cli_stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&cli_stdout).trim().to_string();
            let error = recorded
                .filter(|value| !value.is_empty())
                .or(Some(stderr).filter(|value| !value.is_empty()))
                .or(Some(stdout).filter(|value| !value.is_empty()))
                .unwrap_or_else(|| format!("rudder {command} failed"));
            JjCliOutcome::Failed { error }
        }
    }
}

/// The `status` a run's record has on disk right now. The move CLIs write
/// "migrated" there once the other machine has the agent; the dashboard reads
/// that rather than deciding success itself.
pub(crate) fn read_run_record_status(repo_root: &Path, run_id: &str) -> Option<String> {
    let raw = fs::read_to_string(native_run_dir(repo_root, run_id).join("run.json")).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    value.get("status")?.as_str().map(ToOwned::to_owned)
}

/// Did `rudder cloud move` hand this run to the home machine? (It records
/// `movedTo: {kind: "home"}` in the laptop's copy of the record.)
pub(crate) fn run_moved_home(repo_root: &Path, run_id: &str) -> bool {
    fs::read_to_string(native_run_dir(repo_root, run_id).join("run.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|value| {
            value
                .get("movedTo")
                .and_then(|moved| moved.get("kind"))
                .and_then(serde_json::Value::as_str)
                .map(|kind| kind == "home")
        })
        .unwrap_or(false)
}

pub(crate) fn remove_native_run_record(repo_root: &Path, run_id: &str) -> Result<()> {
    let dir = native_run_dir(repo_root, run_id);
    if dir.exists() {
        fs::remove_dir_all(dir)?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub(crate) struct WorkspaceInfo {
    pub(crate) id: String,
    pub(crate) path: PathBuf,
    pub(crate) path_is_workspace: bool,
    /// jj workspace name for the run (e.g. `rudder-launch-video-k3f9q`). Present for new
    /// runs isolated in a jj workspace; `None` for the dedicated main agent.
    pub(crate) workspace_name: Option<String>,
    /// The jj change id of the workspace's working-copy commit at launch.
    pub(crate) jj_change_id: Option<String>,
}

impl WorkspaceInfo {
    pub(crate) fn current(path: PathBuf) -> Self {
        Self {
            id: new_run_id("task"),
            path,
            path_is_workspace: false,
            workspace_name: None,
            jj_change_id: None,
        }
    }
}

/// Is this change still an ancestor of trunk (or of the working copy)? The
/// question "did this merge land, and is it STILL landed?" belongs to jj, which
/// answers it exactly and cheaply. Rudder used to store the answer as a flag at
/// merge time and never look again — so a row went on claiming "merged" after
/// history was rewritten under it. None means jj could not be asked.
pub(crate) fn jj_change_in_trunk(repo_root: &Path, change_id: &str) -> Option<bool> {
    let change_id = change_id.trim();
    if change_id.is_empty() || !is_git_repo(repo_root) {
        return None;
    }
    let output = Command::new(jj_program())
        .args([
            "log",
            "--no-graph",
            "--ignore-working-copy",
            "-r",
            &format!("{change_id} & ::(trunk() | @)"),
            "-T",
            "change_id.short()",
        ])
        .current_dir(repo_root)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(!String::from_utf8_lossy(&output.stdout).trim().is_empty())
}

/// Which of `change_ids` are still reachable from trunk, answered in ONE jj call.
///
/// The per-row version spawned a `jj log` for every merged row on every reconcile
/// tick. jj's own work here is trivial; the cost is process startup, so it scaled
/// with the number of merged rows and ran on the UI thread — measured at ~206ms
/// for 16 rows versus ~10ms for the same question asked once. A repo with a long
/// history of merged agents turned that into a visible periodic stall.
///
/// Ids absent from the answer are reported false. An id jj cannot resolve at all
/// is simply absent, which is the same conclusion the per-row version reached.
pub(crate) fn jj_changes_in_trunk(
    repo_root: &Path,
    change_ids: &[String],
) -> HashMap<String, bool> {
    let mut out = HashMap::new();
    let ids: Vec<&str> = change_ids
        .iter()
        .map(|id| id.trim())
        .filter(|id| !id.is_empty())
        .collect();
    if ids.is_empty() || !is_git_repo(repo_root) {
        return out;
    }
    // Chunked so a repo with hundreds of merged rows cannot build a revset long
    // enough to hit an argument-length limit.
    const CHUNK: usize = 128;
    for chunk in ids.chunks(CHUNK) {
        let union = chunk.join("|");
        let Ok(output) = Command::new(jj_program())
            .args([
                "log",
                "--no-graph",
                "--ignore-working-copy",
                "-r",
                &format!("({union}) & ::(trunk() | @)"),
                "-T",
                "change_id.short() ++ \"\\n\"",
            ])
            .current_dir(repo_root)
            .stdin(Stdio::null())
            .output()
        else {
            continue;
        };
        if !output.status.success() {
            // A single unresolvable id fails the whole revset, so fall back to
            // asking per id rather than silently reporting the batch as gone.
            for id in chunk {
                if let Some(answer) = jj_change_in_trunk(repo_root, id) {
                    out.insert((*id).to_string(), answer);
                }
            }
            continue;
        }
        let found: Vec<String> = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.is_empty())
            .collect();
        for id in chunk {
            // jj prints a SHORT change id; the stored one may be the full id, so
            // match on whichever is the prefix of the other.
            let present = found
                .iter()
                .any(|value| value.starts_with(*id) || id.starts_with(value.as_str()));
            out.insert((*id).to_string(), present);
        }
    }
    out
}

/// Where a new workspace's files start.
#[derive(Clone, Copy)]
pub(crate) enum WorkspaceStart<'a> {
    /// The repo's base (src/warm-snapshot.ts `currentBaseCommit`).
    Trunk,
    /// This jj change.
    Change(&'a str),
    /// A copy of this agent's files, uncommitted edits included
    /// (src/jj.ts `copyWorkingCopy`).
    CopyOf(&'a Path),
}

/// Isolate a worker in its own jj workspace, named for the run id the caller
/// chose: the dashboard shows a launch's row before its workspace exists, so
/// both must agree on the id from the start. Shells out to `rudder
/// __launch-node`, which owns the jj logic (src/jj.ts) and may run several
/// times at once. A failure is reported, never worked around with plain Git.
pub(crate) fn prepare_jj_workspace_as(
    cwd: &Path,
    task: &str,
    start: WorkspaceStart<'_>,
    run_id: &str,
) -> Result<WorkspaceInfo> {
    let repo = dashboard_root(cwd);
    if !is_git_repo(&repo) {
        let mut info = WorkspaceInfo::current(cwd.to_path_buf());
        info.id = run_id.to_string();
        return Ok(info);
    }

    let id = run_id.to_string();
    let started = Instant::now();
    let rudder = locate_rudder_cli()
        .context("rudder CLI not found on PATH; cannot create a jj workspace for the run")?;
    let mut launch = Command::new(&rudder);
    launch
        .arg("__launch-node")
        .arg("--repo")
        .arg(&repo)
        .arg("--task")
        .arg(task)
        .arg("--node")
        .arg(&id);
    match start {
        WorkspaceStart::Trunk => {}
        WorkspaceStart::Change(change) => {
            launch.arg("--base").arg(change);
        }
        WorkspaceStart::CopyOf(files) => {
            launch.arg("--copy-of").arg(files);
        }
    }
    let output = launch
        .current_dir(&repo)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .context("failed to run rudder __launch-node")?;
    if !output.status.success() {
        // `[rudder]` lines are progress; the error is what follows them.
        let message = String::from_utf8_lossy(&output.stderr)
            .lines()
            .filter(|line| !line.starts_with("[rudder]"))
            .collect::<Vec<_>>()
            .join(" ")
            .trim()
            .trim_start_matches("rudder: ")
            .to_string();
        anyhow::bail!(if message.is_empty() {
            "rudder __launch-node failed".to_string()
        } else {
            message
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .rev()
        .find(|line| line.trim_start().starts_with('{'))
        .context("rudder __launch-node printed no JSON line")?;
    let value: serde_json::Value =
        serde_json::from_str(line.trim()).context("could not parse rudder __launch-node output")?;
    if value["unmanaged"] == true {
        let mut info = WorkspaceInfo::current(cwd.to_path_buf());
        info.id = id;
        return Ok(info);
    }
    let path = value
        .get("path")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .context("rudder __launch-node output is missing a workspace path")?
        .to_string();
    let workspace_name = value
        .get("workspaceName")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    let jj_change_id = value
        .get("jjChangeId")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);

    crate::timeline::append_timeline_event(
        &repo,
        &id,
        serde_json::json!({ "kind": "workspace", "ms": started.elapsed().as_millis() as u64 }),
    );
    Ok(WorkspaceInfo {
        id,
        path: PathBuf::from(path),
        path_is_workspace: true,
        workspace_name,
        jj_change_id,
    })
}

/// The dashboard opened `cwd`: `rudder __warm-start` colocates jj and starts
/// the project's warm builder when its base has no snapshot yet, so the first
/// task finds one ready instead of waiting about 3 s for its build. Returns
/// why it failed. A folder that is not a Git repo has nothing to warm.
pub(crate) fn start_warm_builder(cwd: &Path) -> Option<String> {
    let repo = dashboard_root(cwd);
    if !is_git_repo(&repo) {
        return None;
    }
    let Some(rudder) = locate_rudder_cli() else {
        return Some("warm snapshot: rudder CLI not found on PATH".to_string());
    };
    let output = Command::new(&rudder)
        .arg("__warm-start")
        .arg("--repo")
        .arg(&repo)
        .current_dir(&repo)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output();
    match output {
        Ok(output) if output.status.success() => None,
        Ok(output) => Some(format!("warm snapshot: {}", String::from_utf8_lossy(&output.stderr).trim())),
        Err(error) => Some(format!("warm snapshot: could not run rudder __warm-start: {error}")),
    }
}

pub(crate) fn repo_root(cwd: &Path) -> PathBuf {
    git_output(cwd, ["rev-parse", "--show-toplevel"])
        .map(|root| PathBuf::from(root.trim()))
        .unwrap_or_else(|_| cwd.to_path_buf())
}

pub(crate) fn dashboard_root(cwd: &Path) -> PathBuf {
    let repo = repo_root(cwd);
    main_workspace_root(&repo).unwrap_or(repo)
}

pub(crate) fn main_workspace_root(repo: &Path) -> Option<PathBuf> {
    let output = git_output_args(repo, &["worktree", "list", "--porcelain"]).ok()?;
    main_worktree_from_porcelain(&output)
}

pub(crate) fn main_worktree_from_porcelain(output: &str) -> Option<PathBuf> {
    let mut current_path: Option<PathBuf> = None;
    for line in output.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            current_path = Some(PathBuf::from(path));
            continue;
        }
        if line.trim() == "branch refs/heads/main" {
            return current_path.clone();
        }
    }
    None
}

pub(crate) fn is_git_repo(cwd: &Path) -> bool {
    // Whether a path is inside a work tree changes only when a repo is created or
    // removed under it, yet this was a subprocess on EVERY call — 68 of them in a
    // single traced session. Same stamp-keyed cache as the other git answers.
    cached_git_state(cwd, "is-work-tree", || {
        Some(
            git_output(cwd, ["rev-parse", "--is-inside-work-tree"])
                .map(|value| value.trim() == "true")
                .unwrap_or(false)
                .to_string(),
        )
    })
    .as_deref()
        == Some("true")
}

pub(crate) fn git_output<const N: usize>(cwd: &Path, args: [&str; N]) -> Result<String> {
    let output = Command::new("git").args(args).current_dir(cwd).output()?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
        anyhow::bail!(if message.is_empty() {
            "git command failed".to_string()
        } else {
            message
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub(crate) fn git_output_args(cwd: &Path, args: &[&str]) -> Result<String> {
    let output = Command::new("git").args(args).current_dir(cwd).output()?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
        anyhow::bail!(if message.is_empty() {
            "git command failed".to_string()
        } else {
            message
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub(crate) fn jj_workspace_change_id(cwd: &Path) -> Option<String> {
    let output = Command::new(jj_program())
        .args(["log", "--no-graph", "-r", "@", "-T", "change_id"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Files with unresolved jj conflicts in `cwd` (via `jj resolve --list`). Empty when
/// the working copy is conflict-free. `jj resolve --list` exits non-zero and prints
/// to stderr when there are no conflicts, so a failed/empty stdout means "none".
/// The repo-relative paths a jj workspace has modified in its working-copy change
/// (`jj diff --name-only`), excluding Rudder's own coordination files. Cheap; used
/// to predict cross-agent collisions before they reach a merge. Empty on any error
/// or non-jj cwd. This polls running agents, so a stale workspace is read as last
/// saved instead of updating files under its agent.
pub(crate) fn jj_touched_files(cwd: &Path) -> Vec<String> {
    let stdout = match run_jj_read(cwd, &["diff", "--name-only", "--no-pager"]) {
        Err(stderr) if stderr.contains("stale") => {
            run_jj_read(cwd, &["--ignore-working-copy", "diff", "--name-only", "--no-pager"])
        }
        result => result,
    };
    let Ok(stdout) = stdout else {
        return Vec::new();
    };
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|line| {
            // Rudder writes RUDDER.md / DECISIONS.md as coordination surfaces; they
            // are not real cross-agent collisions.
            !line.ends_with("RUDDER.md") && !line.ends_with("DECISIONS.md")
        })
        .map(ToOwned::to_owned)
        .collect()
}

/// The worker's working-copy diff as git-format text, capped to `max_chars` (the caller
/// bounds the summarizer prompt). Used by the completion-note backstop to reconstruct a
/// report for an agent that finished without filing one. Empty on any failure.
pub(crate) fn jj_diff_text(cwd: &Path, max_chars: usize) -> String {
    let Some(text) = run_jj_with_stale_recovery(cwd, &["diff", "--no-pager", "--git"]) else {
        return String::new();
    };
    if text.chars().count() > max_chars {
        let head: String = text.chars().take(max_chars).collect();
        format!("{head}\n...(diff truncated)...")
    } else {
        text
    }
}

/// Run a read-only jj command in `cwd`, recovering ONCE from a stale working
/// copy. Sibling workspaces snapshotting concurrently routinely leave a worker
/// workspace stale; without recovery every jj read here returns empty and the
/// UI silently shows "no changes" for a workspace full of edits. The newest
/// edits are only on disk, so `--ignore-working-copy` could not show them. Uses
/// the command of the TS-side recoverStaleWorkspace (src/jj.ts), which keeps
/// them. None on any other failure.
fn run_jj_with_stale_recovery(cwd: &Path, args: &[&str]) -> Option<String> {
    match run_jj_read(cwd, args) {
        Err(stderr) if stderr.contains("stale") => {
            run_jj_read(cwd, &["rudder-update-stale"]).ok()?;
            run_jj_read(cwd, args).ok()
        }
        result => result.ok(),
    }
}

/// jj's stdout, or its stderr when it fails.
fn run_jj_read(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new(jj_program())
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).into_owned())
    }
}

/// jj authors every commit Rudder makes and reads only its own config, never
/// git's user.name/email (checked on jj 0.40.0); without one the commits say
/// "JJ_EMPTY_STRING". The dashboard's notice at launch, worded as `rudder
/// doctor`'s fix line (src/auth.ts `jjIdentityFix`). It names the user's git
/// identity when there is one and never sets anything on their behalf. Runs
/// jj and git: call it off the App loop.
pub(crate) fn jj_identity_problem(cwd: &Path) -> Option<String> {
    // `unset_exit`: the status that means "no value" (`git config` exits 1).
    let value = |program: std::ffi::OsString, args: &[&str], unset_exit: Option<i32>| {
        let shown = format!("{} {}", program.to_string_lossy(), args.join(" "));
        let output = Command::new(&program)
            .args(args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .output()
            .map_err(|error| format!("could not run {shown}: {error}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        } else if unset_exit.is_some() && output.status.code() == unset_exit {
            Ok(String::new())
        } else {
            Err(format!(
                "{shown} failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    };
    let identity = || -> Result<Option<String>, String> {
        let name = value(jj_program(), &["config", "get", "user.name"], None)?;
        let email = value(jj_program(), &["config", "get", "user.email"], None)?;
        if !name.is_empty() && !email.is_empty() {
            return Ok(None);
        }
        let quote = |text: &str| format!("'{}'", text.replace('\'', "'\\''"));
        let mut commands = Vec::new();
        if name.is_empty() {
            let git = value("git".into(), &["config", "user.name"], Some(1))?;
            let git = if git.is_empty() { "Your Name".to_string() } else { git };
            commands.push(format!("jj config set --user user.name {}", quote(&git)));
        }
        if email.is_empty() {
            let git = value("git".into(), &["config", "user.email"], Some(1))?;
            let git = if git.is_empty() { "you@example.com".to_string() } else { git };
            commands.push(format!("jj config set --user user.email {}", quote(&git)));
        }
        let missing = match (name.is_empty(), email.is_empty()) {
            (true, true) => "name or email",
            (true, false) => "name",
            _ => "email",
        };
        Ok(Some(format!(
            "jj has no author {missing}, so Rudder's commits are authored by \"JJ_EMPTY_STRING\". Set yours: {}",
            commands.join(" && ")
        )))
    };
    identity().unwrap_or_else(|error| Some(format!("could not read jj's author identity: {error}")))
}

/// Tear down a closed/merged jj workspace: forget it from jj's registry AND
/// take its on-disk directory (a full working-copy checkout) away. The files are
/// only set aside; `delete_set_aside_workspaces` deletes them. The interactive
/// `dd` delete used to run `git worktree remove` here, which fails on a jj
/// workspace and leaked both the directory and the registry entry.
///
/// SAFETY: only ever removes a directory that sits under `.rudder-workspaces`.
/// A record with a bad/empty path can never delete the main checkout or an
/// unrelated tree — the function refuses and returns an error instead.
pub(crate) fn forget_jj_workspace(
    repo_root: &Path,
    workspace_name: &str,
    path: &Path,
) -> Result<()> {
    if !is_under_agent_workspaces(path) {
        anyhow::bail!(
            "refusing to remove a workspace outside .rudder-workspaces: {}",
            path.display()
        );
    }
    // Forget from jj first. A name jj already dropped is only a warning there.
    // Any failure keeps the directory: a registered workspace must never point
    // at a deleted checkout. Forgetting needs only the repo view, so it does
    // not snapshot the user's checkout, which could fail for its own reasons.
    if !workspace_name.trim().is_empty() {
        let output = Command::new(jj_program())
            .args(["--ignore-working-copy", "workspace", "forget", workspace_name])
            .current_dir(repo_root)
            .stdin(Stdio::null())
            .output()
            .map_err(|error| anyhow::anyhow!("could not run jj workspace forget {workspace_name}: {error}"))?;
        if !output.status.success() {
            anyhow::bail!(
                "jj workspace forget {workspace_name} failed, kept {}: {}",
                path.display(),
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
    }
    // No update may put a file in the folder while it is being moved.
    context_written().insert(path.to_path_buf(), u64::MAX);
    let moved = set_aside_workspace(path);
    // A folder that could not be moved gets updates again.
    context_written().insert(path.to_path_buf(), next_context_sequence());
    Ok(moved?)
}

/// Record a workspace's on-disk edits in its jj working-copy commit. Forgetting
/// a workspace abandons its commit only when that commit is empty with no
/// description, so after this the agent's work stays in `jj log` when its
/// directory is removed. Without it, edits jj had not yet seen were lost.
pub(crate) fn snapshot_jj_workspace(path: &Path) -> Result<()> {
    let output = Command::new(jj_program())
        .args(["util", "snapshot"])
        .current_dir(path)
        .stdin(Stdio::null())
        .output()?;
    if !output.status.success() {
        anyhow::bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(())
}

/// Saves everything in a workspace nobody uses any more in its jj commit, before
/// a sweep forgets and deletes it. Fails when anything might not be saved: jj
/// itself exits 0 for files it left out and for a workspace it has forgotten.
/// The rules are those of `saveWorkspace` in cloud/worker/cleanup.mjs. Reads the
/// whole tree, so never on the App loop.
pub(crate) fn save_workspace(path: &Path) -> Result<()> {
    if let Some(repo) = repo_inside(path)? {
        anyhow::bail!("{} is a repo of its own", repo.display());
    }
    if let Some(layer) = missing_layer(path)? {
        anyhow::bail!("its warm snapshot {} is gone", layer.display());
    }
    // `-R .`: without a .jj here jj would snapshot the project's own checkout.
    let jj = |args: &[&str]| run_jj_checked(Command::new(jj_program()).args(["-R", "."]).args(args).current_dir(path));
    let mut saved = jj(&["util", "snapshot"]);
    if saved.as_ref().is_err_and(|error| error.to_string().contains("stale")) {
        // Another workspace rewrote its commit. A fork's files can only be
        // updated inside its mount.
        let mut state = path.as_os_str().to_owned();
        state.push(".fork");
        let enter = PathBuf::from(state).join("enter");
        let mut update = if enter.is_file() {
            let mut command = Command::new(enter);
            command.arg(jj_program());
            command
        } else {
            Command::new(jj_program())
        };
        run_jj_checked(update.arg("rudder-update-stale").current_dir(path))?;
        saved = jj(&["util", "snapshot"]);
    }
    let said = saved?;
    if said.contains("Refused to snapshot") {
        anyhow::bail!("{}", said.split("\nHint:").next().unwrap_or(&said));
    }
    jj(&["log", "--ignore-working-copy", "--no-graph", "-r", "@", "-T", "commit_id"]).map(drop)
}

/// What jj wrote to stderr, as the error when it failed.
fn run_jj_checked(command: &mut Command) -> Result<String> {
    let output = command.stdin(Stdio::null()).output()?;
    let said = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        anyhow::bail!("{said}");
    }
    Ok(said)
}

/// A Git or jj repo inside a workspace, outside build output. Its commits are
/// nowhere else, and jj leaves its files out.
fn repo_inside(workspace: &Path) -> Result<Option<PathBuf>> {
    let own = workspace.join(".jj");
    if own.join("repo").is_dir() {
        return Ok(Some(own));
    }
    let upper = own.join("working_copy").join("upper");
    let mut roots = vec![workspace.to_path_buf()];
    if upper.is_dir() {
        roots.push(upper);
    }
    let mut stack = roots.clone();
    while let Some(dir) = stack.pop() {
        let is_root = roots.contains(&dir);
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let (name, is_dir) = (entry.file_name(), entry.file_type()?.is_dir());
            if if is_root { name == ".git" && is_dir } else { name == ".git" || name == ".jj" } {
                return Ok(Some(entry.path()));
            }
            if is_dir && ![".jj", "target", "node_modules", "dist"].iter().any(|skip| name == *skip) {
                stack.push(entry.path());
            }
        }
    }
    Ok(None)
}

/// A layer under an overlay fork that no longer exists. Its .gitignore files go
/// with it, so a snapshot would record ignored files, secrets included.
fn missing_layer(workspace: &Path) -> Result<Option<PathBuf>> {
    let state = workspace.join(".jj").join("working_copy");
    if !state.join("upper").exists() {
        return Ok(None);
    }
    let lower = PathBuf::from(fs::read_to_string(state.join("lower"))?.trim());
    if !lower.exists() {
        return Ok(Some(lower));
    }
    let mut list = fs::canonicalize(&lower)?.into_os_string();
    list.push(".lowerdir");
    let list = PathBuf::from(list);
    if !list.exists() {
        return Ok(None);
    }
    Ok(fs::read_to_string(list)?
        .split([':', '\n'])
        .filter(|layer| !layer.is_empty())
        .map(PathBuf::from)
        .find(|layer| !layer.exists()))
}

/// OverlayFS leaves a mode-000 `work/work` that blocks recursive removal.
fn unlock_overlay_work(work: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let _ = fs::set_permissions(work.join("work"), fs::Permissions::from_mode(0o700));
}

/// Where a workspace's files wait to be deleted, beside it so the move is one
/// rename. It is no checkout itself, so no sweep takes it for a workspace.
const DELETING_DIR: &str = ".deleting";

/// Moves a workspace and its overlay fork's `<workspace>.fork/` state (see
/// src/warm-snapshot.ts) into the group's `.deleting/`. A rename takes the same
/// moment for any number of files, so the App loop can do it. The workspace goes
/// first: one that cannot be moved keeps its fork state and still works.
pub(crate) fn set_aside_workspace(workspace: &Path) -> std::io::Result<()> {
    let mut state = workspace.as_os_str().to_owned();
    state.push(".fork");
    for path in [workspace.to_path_buf(), PathBuf::from(state)] {
        if !path.is_dir() {
            continue;
        }
        let deleting = path.with_file_name(DELETING_DIR);
        fs::create_dir_all(&deleting)?;
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        fs::rename(&path, deleting.join(format!("{name}-{stamp}")))?;
    }
    Ok(())
}

/// Deletes what `set_aside_workspace` moved away under these workspace groups,
/// and what an earlier dashboard left when it closed first. Seconds for a big
/// tree, so never on the App loop. One caller at a time: two would trip over
/// each other's files. One that cannot be deleted does not hold up the rest.
pub(crate) fn delete_set_aside_workspaces(groups: &[PathBuf]) -> Result<()> {
    static ONE_AT_A_TIME: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut result = Ok(());
    for group in groups {
        for path in set_aside_in(group) {
            unlock_overlay_work(&path.join("work"));
            unlock_overlay_work(&path.join(".jj").join("working_copy").join("work"));
            if let Err(error) = fs::remove_dir_all(&path) {
                result = Err(anyhow::anyhow!("could not delete {}: {error}", path.display()));
            }
        }
    }
    result
}

/// The folders of agent workspaces under a repo. Both spellings: a repo that ran
/// a pre-rename Rudder still has workspaces under the legacy path. A checkout
/// placed straight under .rudder-workspaces is not a group: its folders are its
/// own files.
pub(crate) fn workspace_groups(repo: &Path) -> Vec<PathBuf> {
    [AGENT_WORKSPACES_DIR, LEGACY_AGENT_WORKSPACES_DIR]
        .iter()
        .filter_map(|dir| fs::read_dir(repo.join(dir)).ok())
        .flat_map(|groups| groups.flatten().map(|group| group.path()))
        .filter(|group| !is_checkout_dir(group))
        .collect()
}

/// The folders waiting to be deleted in a workspace group.
pub(crate) fn set_aside_in(group: &Path) -> Vec<PathBuf> {
    fs::read_dir(group.join(DELETING_DIR))
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect())
        .unwrap_or_default()
}

/// `rudder-jj` next to this executable (jj plus Rudder's store backend and
/// overlay working copy, needed for fork workspaces), else stock `jj`.
/// `RUDDER_JJ_BIN` overrides; an empty value forces stock jj.
pub(crate) fn jj_program() -> std::ffi::OsString {
    static PROGRAM: std::sync::OnceLock<std::ffi::OsString> = std::sync::OnceLock::new();
    PROGRAM
        .get_or_init(|| {
            if let Some(value) = std::env::var_os("RUDDER_JJ_BIN") {
                return if value.is_empty() { "jj".into() } else { value };
            }
            std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|dir| dir.join("rudder-jj")))
                .filter(|path| path.is_file())
                .map(|path| path.into_os_string())
                .unwrap_or_else(|| "jj".into())
        })
        .clone()
}

const INTEGRATION_CHECK_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const INTEGRATION_OUTPUT_LINES: usize = 40;

/// The project's quick check command, from `rudder.toml`:
///
/// ```toml
/// [verification]
/// command = "npm test"
/// ```
pub(crate) fn project_check_command(repo_root: &Path) -> Option<String> {
    let raw = fs::read_to_string(repo_root.join("rudder.toml")).ok()?;
    parse_project_check_command(&raw)
}

pub(crate) fn parse_project_check_command(raw: &str) -> Option<String> {
    let mut in_section = false;
    for line in raw.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_section = line == "[verification]";
            continue;
        }
        if !in_section {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != "command" {
            continue;
        }
        let value = value.trim();
        let unquoted = value
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .map(|v| v.replace("\\\"", "\""))
            .or_else(|| {
                value
                    .strip_prefix('\'')
                    .and_then(|v| v.strip_suffix('\''))
                    .map(ToOwned::to_owned)
            })?;
        return (!unquoted.trim().is_empty()).then_some(unquoted);
    }
    None
}

fn output_tail(text: &str) -> String {
    let lines: Vec<&str> = text.trim_end().lines().collect();
    let start = lines.len().saturating_sub(INTEGRATION_OUTPUT_LINES);
    lines[start..].join("\n")
}

/// The one quick check that runs AFTER a merge, in the worker's own workspace
/// (never the user's checkout). `None` means it passed; otherwise the failure
/// tail. Blocking: call it off the UI thread.
pub(crate) fn run_post_merge_check(workspace: &Path, command: &str) -> Option<String> {
    let mut child = match Command::new("sh")
        .arg("-c")
        .arg(format!("{command} 2>&1"))
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return Some(format!("could not run `{command}`: {error}")),
    };
    let reader = child.stdout.take().map(|mut pipe| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let deadline = Instant::now() + INTEGRATION_CHECK_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => thread::sleep(Duration::from_millis(100)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let output = reader
        .and_then(|handle| handle.join().ok())
        .map(|buf| String::from_utf8_lossy(&buf).into_owned())
        .unwrap_or_default();
    match status {
        Some(status) if status.success() => None,
        Some(_) => Some(format!("`{command}` failed:\n{}", output_tail(&output))),
        None => Some(format!(
            "`{command}` did not finish within {} minutes:\n{}",
            INTEGRATION_CHECK_TIMEOUT.as_secs() / 60,
            output_tail(&output)
        )),
    }
}

/// Why `merge_run` did not land. `files` are the ones left conflicted; empty
/// when the merge could not run at all.
pub(crate) struct MergeFailure {
    pub(crate) files: Vec<String>,
    pub(crate) error: String,
}

/// Clear the MECHANICAL conflicts already sitting in the main checkout, so a
/// stale collision cannot block every later merge. Returns how many went.
/// package.json, DECISIONS.md and lock files have an unambiguous answer;
/// anything else still blocks the merge. A no-op while a resolver is live: that
/// agent is mid-edit on these files, and rewriting them would bury its work.
/// Blocking: call it off the UI thread.
pub(crate) fn clear_mechanical_integration_conflicts(cwd: &Path, resolver_live: bool) -> usize {
    if resolver_live {
        return 0;
    }
    let preexisting = jj_unresolved_conflicts(cwd);
    if preexisting.is_empty() {
        return 0;
    }
    let remaining = auto_resolve_mechanical_conflicts(cwd, &preexisting);
    preexisting.len().saturating_sub(remaining.len())
}

/// Merge a run through the TS `rudder merge <id>` command, which captures the
/// op-log for `rudder undo`, records its outcome in run.json and exits 0 even
/// on conflict. `auto` is automatic integration: the CLI restores the pre-merge
/// operation on conflict, so there is no conflicted merge to settle here.
/// Blocking: call it off the UI thread.
pub(crate) fn merge_run(cwd: &Path, run_id: &str, auto: bool) -> std::result::Result<IntegrationEvidence, MergeFailure> {
    let failed = |files: Vec<String>, error: &str| Err(MergeFailure { files, error: error.to_string() });
    let files = match run_rudder_jj_command(cwd, if auto { "merge-auto" } else { "merge" }, run_id, "merge") {
        JjCliOutcome::Ok { integration } => return Ok(integration),
        JjCliOutcome::Failed { error } => return failed(Vec::new(), &error),
        JjCliOutcome::Conflict { files } => files,
    };
    if auto {
        return failed(files, "merge into the main change conflicts; nothing was merged");
    }
    // Before falling back to a multi-minute LLM resolver, settle the MECHANICAL
    // conflicts directly in jj (package.json/.gitignore union, lock files).
    let remaining = auto_resolve_mechanical_conflicts(cwd, &files);
    if !remaining.is_empty() {
        return failed(remaining, "jj merge created conflicts");
    }
    // The mechanical edits only clean the existing jj merge change. Re-enter the
    // TS merge transaction so it moves the bookmark, exports to Git, and records
    // durable integration evidence.
    match run_rudder_jj_command(cwd, "merge", run_id, "merge") {
        JjCliOutcome::Ok { integration } => Ok(integration),
        JjCliOutcome::Conflict { files } => failed(files, "jj merge still has conflicts after automatic resolution"),
        JjCliOutcome::Failed { error } => failed(Vec::new(), &error),
    }
}

/// What re-merging a conflicted run for its resolver found. Produced off the UI
/// thread by `merge_for_conflict_resolution`; the App applies it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ConflictMerge {
    /// The merge landed (trunk moved, or only mechanical files collided).
    Merged { integration: IntegrationEvidence },
    /// The run's merge change is in the main checkout with these files still
    /// conflicted; a resolver works on it in place.
    Conflict { files: Vec<String> },
    /// The main checkout holds another run's unresolved merge, so nothing new
    /// can merge until that one is settled.
    Blocked { files: Vec<String> },
    /// The merge could not run at all (no CLI, timeout, missing workspace).
    Failed { error: String },
}

/// Merge a conflicted run against the current main change and leave any real
/// conflict in place for a resolver. Mechanical files (DECISIONS.md,
/// package.json, lock files) are settled first. When the main checkout already
/// holds a conflicted merge, it is this run's own (its resolver was interrupted
/// or gave up) if one of the merge change's parents is the run's change; the
/// resolver then resumes on it instead of merging again. `own_changes` are the
/// run's change ids (recorded and current). Blocking: call it off the UI thread.
pub(crate) fn merge_for_conflict_resolution(
    repo_root: &Path,
    run_id: &str,
    own_changes: &[String],
) -> ConflictMerge {
    let existing = jj_unresolved_conflicts(repo_root);
    if !existing.is_empty() {
        let left = auto_resolve_mechanical_conflicts(repo_root, &existing);
        if !left.is_empty() {
            let own = jj_parent_revs(repo_root).iter().any(|parent| {
                own_changes
                    .iter()
                    .any(|change| !parent.is_empty() && change.starts_with(parent.as_str()))
            }) || own_changes
                .iter()
                .any(|change| merge_parent_descends_from(repo_root, change));
            return if own {
                ConflictMerge::Conflict { files: left }
            } else {
                ConflictMerge::Blocked { files: left }
            };
        }
    }
    let attempt = |command: &str| match run_rudder_jj_command(repo_root, command, run_id, "merge") {
        JjCliOutcome::Ok { integration } => ConflictMerge::Merged { integration },
        JjCliOutcome::Conflict { files } => ConflictMerge::Conflict { files },
        JjCliOutcome::Failed { error } => ConflictMerge::Failed { error },
    };
    match attempt("merge") {
        ConflictMerge::Conflict { files } => {
            let left = auto_resolve_mechanical_conflicts(repo_root, &files);
            if left.is_empty() {
                // The mechanical edits cleaned the merge change; the same command
                // finalizes it (bookmark, Git export, integration evidence).
                attempt("merge")
            } else {
                ConflictMerge::Conflict { files: left }
            }
        }
        other => other,
    }
}

/// Whether a parent of the main checkout's merge change descends from `change`
/// (the worker committed on top of the change Rudder recorded for it).
fn merge_parent_descends_from(repo_root: &Path, change: &str) -> bool {
    if change.is_empty() || !change.chars().all(|c| c.is_ascii_alphanumeric()) {
        return false;
    }
    Command::new(jj_program())
        .args(["log", "--no-graph", "-r", &format!("@- & ({change}::)"), "-T", "change_id"])
        .current_dir(repo_root)
        .stdin(Stdio::null())
        .output()
        .is_ok_and(|out| out.status.success() && !out.stdout.trim_ascii().is_empty())
}

pub(crate) fn jj_unresolved_conflicts(cwd: &Path) -> Vec<String> {
    let Ok(output) = Command::new(jj_program())
        .args(["resolve", "--list"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        // `jj resolve --list` lines look like "path/to/file    2-sided conflict";
        // take the leading path token.
        .filter_map(|line| line.split_whitespace().next())
        .map(ToOwned::to_owned)
        .collect()
}

/// Change ids of the working-copy commit's parents. A 2-sided merge conflict has
/// exactly two parents (the two sides being integrated); octopus merges have more.
pub(crate) fn jj_parent_revs(cwd: &Path) -> Vec<String> {
    let Ok(output) = Command::new(jj_program())
        .args([
            "log",
            "--no-graph",
            "--no-pager",
            "-r",
            "@-",
            "-T",
            "change_id.short() ++ \"\\n\"",
        ])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// Contents of `path` at revision `rev`, or None if the file does not exist there
/// (e.g. one side of a modify/delete conflict).
pub(crate) fn jj_file_show(cwd: &Path, rev: &str, path: &str) -> Option<String> {
    let output = Command::new(jj_program())
        .args(["file", "show", "--no-pager", "-r", rev, path])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Resolve the MECHANICAL conflicts in `conflicted` directly, before any LLM resolver
/// is spawned, and return the conflicts that still remain. The mechanical cases are the
/// ones that collide on nearly every parallel feature merge yet have an unambiguous
/// answer: `.gitignore` (union of both sides' rules) and `package.json` (deep-union of
/// dependencies/scripts). Regenerable lock files take the larger side. Everything else
/// is left untouched for the LLM resolver, so the worst case is exactly today's behavior.
///
/// Resolutions are written into the working copy; jj records them on the next snapshot
/// (the trailing `jj_unresolved_conflicts` call), which also yields the authoritative
/// remaining set.
pub(crate) fn auto_resolve_mechanical_conflicts(cwd: &Path, conflicted: &[String]) -> Vec<String> {
    let parents = jj_parent_revs(cwd);
    // Need at least two sides to merge. Handles N-SIDED conflicts (a stacked octopus merge
    // can record 3+ sides), folding the mechanical merge across every parent.
    if parents.len() < 2 || conflicted.is_empty() {
        return conflicted.to_vec();
    }
    let mut resolved_any = false;
    for path in conflicted {
        let Some(merged) = mechanical_merge_for(cwd, path, &parents) else {
            continue;
        };
        // NEVER snapshot a "resolution" that still carries conflict markers (e.g. a
        // side that was itself conflicted). Doing so would commit literal
        // <<<<<<</=======/>>>>>>> lines into history and a reader before reinstall
        // would see a corrupt file. Leave it to the LLM resolver instead.
        if contains_conflict_markers(&merged) {
            continue;
        }
        if std::fs::write(cwd.join(path), merged).is_ok() {
            resolved_any = true;
        }
    }
    if !resolved_any {
        return conflicted.to_vec();
    }
    // Snapshot + re-list: jj is the source of truth for what is still conflicted.
    jj_unresolved_conflicts(cwd)
}

/// The mechanical resolution for one conflicted path across ALL parent sides, or None to
/// leave it to the LLM resolver. Keyed on file name so it works at any depth in the tree.
fn mechanical_merge_for(cwd: &Path, path: &str, parents: &[String]) -> Option<String> {
    let name = std::path::Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    // Each side's content (a side that lacks the file reads as empty — fine for union/longest).
    let sides: Vec<String> = parents
        .iter()
        .map(|rev| jj_file_show(cwd, rev, path).unwrap_or_default())
        .collect();
    match name {
        // Rudder's own coordination files are NEVER a real product conflict and must never
        // block integration: RUDDER.md is regenerated by the orchestrator immediately after
        // the merge, DECISIONS.md is a union of agent-authored entries, and RUDDER_SHARED.md
        // is an append-style local context file. This is the dominant cause of N-sided
        // conflict pileups, since every worker workspace carries its own copy.
        "DECISIONS.md" => merge_decisions_sides(&sides),
        "RUDDER.md" | "RUDDER_SHARED.md" => sides
            .into_iter()
            .filter(|side| !contains_conflict_markers(side))
            .max_by_key(String::len),
        // .gitignore (and nested *.gitignore): append-only rule lists; union all sides.
        ".gitignore" => Some(
            sides
                .iter()
                .fold(String::new(), |acc, side| union_gitignore_like(&acc, side)),
        ),
        // package.json: deep-union deps/devDeps/scripts across every side; scalar ties keep
        // the earlier side. Bail (None -> LLM resolver) if any non-empty side is invalid JSON.
        "package.json" => {
            let mut acc = String::from("{}");
            let mut saw = false;
            for side in &sides {
                if side.trim().is_empty() {
                    continue;
                }
                acc = merge_package_json(&acc, side)?;
                saw = true;
            }
            saw.then_some(acc)
        }
        // Regenerable lock files: take the most complete side; install/build rebuilds it.
        "package-lock.json" | "pnpm-lock.yaml" | "yarn.lock" => sides
            .into_iter()
            .filter(|side| !contains_conflict_markers(side))
            .max_by_key(String::len),
        _ => None,
    }
}

/// True if `content` still carries conflict markers — either git's
/// (`<<<<<<<` / `=======` / `>>>>>>>`) or jj's materialized form
/// (`<<<<<<<` / `%%%%%%%` / `+++++++` / `>>>>>>>`). A mechanical "resolution"
/// containing any of these must be rejected so it is never written back into the
/// working copy and snapshotted as history.
pub(crate) fn contains_conflict_markers(content: &str) -> bool {
    content.lines().any(is_conflict_marker_line)
}

pub(crate) fn merge_decisions_sides(sides: &[String]) -> Option<String> {
    let mut seen = std::collections::HashSet::new();
    let mut entries = Vec::new();
    for side in sides {
        for entry in extract_decision_entries(side) {
            let normalized = entry.trim();
            if normalized.is_empty() || contains_conflict_markers(normalized) {
                continue;
            }
            if seen.insert(normalized.to_string()) {
                entries.push(normalized.to_string());
            }
        }
    }
    if entries.is_empty() {
        return sides
            .iter()
            .filter(|side| !contains_conflict_markers(side))
            .max_by_key(|side| side.len())
            .cloned();
    }
    let mut out = String::from("# Decisions\n\nShared, agent-authored log of cross-cutting decisions the fleet must honor. The conductor records plan/steer decisions here; workers record interface contracts + adjustments. Read relevant entries once; revisit when a relevant topic changes or before integration.\n\n");
    out.push_str(&entries.join("\n\n"));
    out.push('\n');
    Some(out)
}

fn extract_decision_entries(content: &str) -> Vec<String> {
    let mut entries = Vec::new();
    let mut current: Vec<String> = Vec::new();
    for line in content.lines() {
        if is_conflict_marker_line(line) {
            continue;
        }
        if line.starts_with("## ") {
            if !current.is_empty() {
                entries.push(current.join("\n"));
            }
            current = vec![line.to_string()];
            continue;
        }
        if !current.is_empty() {
            current.push(line.to_string());
        }
    }
    if !current.is_empty() {
        entries.push(current.join("\n"));
    }
    entries
}

fn is_conflict_marker_line(line: &str) -> bool {
    line.starts_with("<<<<<<<")
        || line.starts_with("=======")
        || line.starts_with(">>>>>>>")
        || line.starts_with("%%%%%%%")
        || line.starts_with("+++++++")
}

/// Union two `.gitignore`-style files: keep the left side's lines in order, then append
/// any of the right side's lines not already present. Dedupes by trimmed content and
/// collapses runs of blank lines so the result stays tidy.
pub(crate) fn union_gitignore_like(left: &str, right: &str) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for line in left.lines().chain(right.lines()) {
        let key = line.trim();
        if key.is_empty() {
            if out.last().map(|l| l.trim().is_empty()).unwrap_or(true) {
                continue; // collapse leading / consecutive blanks
            }
            out.push(String::new());
        } else if seen.insert(key.to_string()) {
            out.push(line.to_string());
        }
    }
    while out.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
        out.pop();
    }
    let mut s = out.join("\n");
    s.push('\n');
    s
}

/// Deep-union two `package.json` documents: objects merge key-by-key (so dependencies,
/// devDependencies, and scripts accumulate from both sides), arrays union preserving
/// order, and scalar conflicts keep the left (base) side. Returns None if either side is
/// not valid JSON, in which case the LLM resolver handles it.
pub(crate) fn merge_package_json(left: &str, right: &str) -> Option<String> {
    let l: serde_json::Value = serde_json::from_str(left).ok()?;
    let r: serde_json::Value = serde_json::from_str(right).ok()?;
    let merged = deep_merge_json(&l, &r);
    let mut s = serde_json::to_string_pretty(&merged).ok()?;
    s.push('\n');
    Some(s)
}

fn deep_merge_json(left: &serde_json::Value, right: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match (left, right) {
        (Value::Object(l), Value::Object(r)) => {
            let mut out = l.clone();
            for (k, rv) in r {
                let merged = match out.get(k) {
                    Some(lv) => deep_merge_json(lv, rv),
                    None => rv.clone(),
                };
                out.insert(k.clone(), merged);
            }
            Value::Object(out)
        }
        (Value::Array(l), Value::Array(r)) => {
            let mut out = l.clone();
            for item in r {
                if !out.contains(item) {
                    out.push(item.clone());
                }
            }
            Value::Array(out)
        }
        // Scalar (or type mismatch): keep the base/left side for determinism.
        _ => left.clone(),
    }
}

pub(crate) fn diff_short_summary_at(cwd: &Path) -> Option<String> {
    // Worker cwds are jj workspaces under .rudder-workspaces with no .git of
    // their own; git silently walks UP to the enclosing repo and reports the
    // MAIN checkout's diff on every worker row. Ask jj about jj workspaces.
    if cwd.join(".jj").is_dir() && !cwd.join(".git").exists() {
        return jj_diff_short_summary(cwd);
    }
    let status = git_output(cwd, ["status", "--short"]).ok()?;
    if status.trim().is_empty() {
        return None;
    }
    let stat = git_output_args(cwd, &["diff", "--shortstat", "HEAD"]).ok();
    if let Some(stat) = stat
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return Some(stat);
    }
    let files = status.lines().count();
    Some(format!(
        "{files} file{} changed",
        if files == 1 { "" } else { "s" }
    ))
}

/// The roll-up line of `jj diff --stat` for the workspace's working-copy
/// change ("3 files changed, 10 insertions(+), 2 deletions(-)"). None when the
/// change is empty or jj fails.
fn jj_diff_short_summary(cwd: &Path) -> Option<String> {
    jj_stat_roll_up(&run_jj_with_stale_recovery(cwd, &["diff", "--stat", "--no-pager"])?)
}

/// Compare against the common base with the target branch, so intermediate
/// commits count but unrelated changes on main do not. A failed read must
/// never count as an empty diff. Reuse the sidebar's off-thread stat query.
pub(crate) fn finished_workspace_stat(cwd: &Path, branch: Option<&str>) -> Option<String> {
    if !cwd.join(".jj").is_dir() {
        return None;
    }
    let mut args = vec!["diff", "--stat", "--no-pager", "--color=never"];
    let base;
    if let Some(branch) = branch {
        // Git names an unborn branch before it has a jj bookmark. Include
        // the workspace parent unless it is already in the target history.
        // This also keeps the diff empty when the target already contains @.
        let target = format!("bookmarks(exact:{})", serde_json::to_string(branch).ok()?);
        base = format!("fork_point(@ | {target} | (@- ~ ::{target}))");
        args.extend(["--from", &base, "--to", "@"]);
    }
    args.push(r#"all() ~ (root-file:"RUDDER.md" | root-file:"DECISIONS.md")"#);
    let output = run_jj_with_stale_recovery(cwd, &args)?;
    let summary = output.lines().rev().map(str::trim).find(|line| !line.is_empty())?;
    let (count, detail) = summary.split_once(' ')?;
    count.parse::<usize>().ok()?;
    (detail.starts_with("file changed") || detail.starts_with("files changed"))
        .then(|| summary.to_owned())
}

/// The same roll-up for one change, read from the workspace at `cwd`. A merged
/// run's workspace sits on a fresh empty change after the merge (src/jj.ts
/// `sealRunWorkspace`), so its work is the change it recorded, not `@`.
pub(crate) fn change_diff_short_summary(cwd: &Path, change: &str) -> Option<String> {
    jj_stat_roll_up(&run_jj_with_stale_recovery(cwd, &["diff", "--stat", "--no-pager", "-r", change])?)
}

fn jj_stat_roll_up(stdout: &str) -> Option<String> {
    let summary = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())?
        .to_string();
    if summary.starts_with("0 files changed") {
        return None;
    }
    Some(summary)
}

pub(crate) fn play_completion_sound() {
    if !config::completion_sound_enabled() {
        return;
    }
    let Some(sound_path) = completion_sound_path() else {
        return;
    };

    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("afplay")
            .arg(sound_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = Command::new("ffplay")
            .args(["-nodisp", "-autoexit", "-loglevel", "quiet"])
            .arg(sound_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

pub(crate) fn completion_sound_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("RUDDER_COMPLETION_SOUND").map(PathBuf::from) {
        if path.is_file() {
            return Some(path);
        }
    }

    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("assets/sounds/ping.mp3"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(native_dir) = exe.parent() {
            candidates.push(native_dir.join("../../assets/sounds/ping.mp3"));
            candidates.push(native_dir.join("../../../assets/sounds/ping.mp3"));
        }
    }

    candidates.into_iter().find(|path| path.is_file())
}

/// What Rudder did with the control markers the orchestrator most recently wrote,
/// newest first. Rudder strips marker lines from this file as it consumes them, so
/// without this section the conductor cannot distinguish "acted" from "rejected":
/// a marker aimed at a stale node id vanishes exactly like one that worked, and the
/// conductor goes on to report a success that never happened.
pub(crate) fn append_control_results(body: &mut String, control_results: &[(String, String)]) {
    if control_results.is_empty() {
        return;
    }
    body.push_str("\n## Your last control markers, and what they did (newest first)\n\nRudder removes each marker line from this file as it runs it, so a missing line only means it was CONSUMED, not that it succeeded. These are the actual outcomes. Check them before telling the user an action landed, and re-issue anything that reports a failure or a zero count.\n");
    for (marker, outcome) in control_results.iter().rev().take(10) {
        body.push_str(&format!("- `{marker}` -> {outcome}\n"));
    }
}

const MAX_READY_CONTEXT_ROWS: usize = 8;
const MAX_COMPLETED_CONTEXT_ROWS: usize = 4;
const READY_CONTEXT_MAX_AGE_SECS: u64 = 2 * 60 * 60;
const READY_CONTEXT_MAX_AGE_MS: u128 = (READY_CONTEXT_MAX_AGE_SECS as u128) * 1000;
const MIN_REAL_EPOCH_MS: u128 = 1_577_836_800_000; // 2020-01-01T00:00:00Z
pub(crate) const MAX_RUDDER_MD_GENERATED_BYTES: usize = 3500;

fn current_epoch_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn parse_epoch_ms(value: &str) -> Option<u128> {
    value.trim().parse::<u128>().ok()
}

fn agent_recency_key(agent: &AgentRun) -> u128 {
    parse_epoch_ms(&agent.last_user_input_at)
        .max(parse_epoch_ms(&agent.created_at))
        .unwrap_or(0)
}

fn agent_is_stale_ready(agent: &AgentRun, now_ms: u128) -> bool {
    if let Some(completed_at) = agent.completed_at {
        return completed_at.elapsed() > Duration::from_secs(READY_CONTEXT_MAX_AGE_SECS);
    }
    let ts = agent_recency_key(agent);
    ts >= MIN_REAL_EPOCH_MS && now_ms.saturating_sub(ts) > READY_CONTEXT_MAX_AGE_MS
}

fn agents_have_active_plan(agents: &[AgentRun]) -> bool {
    agents.iter().any(|agent| {
        (agent.is_orchestrator() && agent_is_live_for_context(agent))
            || ((agent.plan_id.is_some() || agent.node_id.is_some())
                && (agent_is_live_for_context(agent) || agent_awaits_action_for_context(agent)))
    })
}

fn agents_have_any_plan_row(agents: &[AgentRun]) -> bool {
    agents
        .iter()
        .any(|agent| agent.is_orchestrator() || agent.plan_id.is_some())
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn format_agent_context_line(agent: &AgentRun) -> String {
    let mut line = String::new();
    append_agent_context_line(&mut line, agent);
    line
}

/// Everything the App knows, rendered now. The push status needs several Git
/// calls, so it is filled in later, off the App loop.
fn render_rudder_context_body(
    agents: &[AgentRun],
    pending: Option<&WorkspaceInfo>,
    recent_instructions: &[String],
    final_gates: &[(FinalGateStatus, Option<&str>)],
    control_results: &[(String, String)],
    now_ms: u128,
) -> impl FnOnce(&str) -> String + Send + 'static {
    let mut intro = String::from("# Rudder-Specific Context\n\nThis file is generated by Rudder. It is not user-authored repo documentation. Use it to coordinate with other Rudder agents in this checkout.\n\n");
    append_global_job_snapshot(&mut intro, agents, pending);
    intro.push_str(SHIP_STATUS_HEADING);
    let mut prefix = String::new();
    append_delivery_status(&mut prefix, agents);
    // One line per PLAN that has reached its gate: several plans run at once and each
    // verifies only its own merged nodes, so a single verdict could not speak for them.
    if !final_gates.is_empty() {
        prefix.push_str("\n## Final plan verification\n");
        for (status, summary) in final_gates {
            prefix.push_str(&format!(
                "- status={}{}\n",
                match status {
                    FinalGateStatus::Idle => "waiting",
                    FinalGateStatus::Running => "running",
                    FinalGateStatus::Passed => "passed",
                    FinalGateStatus::Failed => "failed",
                },
                summary
                    .map(|value| format!(" summary=\"{}\"", preview_text(value, 240)))
                    .unwrap_or_default()
            ));
        }
    }
    // Legend for the `where=` token on every roster row below. Without it a worker
    // reads sibling rows and assumes one shared tree, then looks for a sibling's
    // edits that are not in its workspace, or tries to hand work over by writing a
    // file into a directory nothing else can see. Stated once here rather than per
    // row: RUDDER.md is re-read every turn, so the rows stay one line each.
    prefix.push_str("\n## Where each agent works\n\nEach row names its `cwd`. `where=workspace` is a private jj checkout; its edits reach other agents through integration. `where=main-checkout` shares the user's real files. Do not write into a sibling's workspace.\n");

    let mut active_lines: Vec<String> = agents
        .iter()
        .filter(|agent| agent_is_live_for_context(agent))
        .map(format_agent_context_line)
        .collect();
    if let Some(workspace) = pending {
        active_lines.push(format!(
            "- starting node=- mode=execute status=starting backend=pending model=pending cwd={} where={}\n",
            workspace.path.display(),
            if workspace.path_is_workspace {
                "workspace"
            } else {
                "main-checkout"
            },
        ));
    }

    let all_ready: Vec<&AgentRun> = agents
        .iter()
        .filter(|agent| agent_awaits_action_for_context(agent))
        .collect();
    let ready_total = all_ready.len();
    let mut recent_ready: Vec<&AgentRun> = all_ready
        .into_iter()
        .filter(|agent| !agent_is_stale_ready(agent, now_ms))
        .collect();
    recent_ready.sort_by(|left, right| agent_recency_key(right).cmp(&agent_recency_key(left)));
    let ready_lines: Vec<String> = recent_ready
        .into_iter()
        .take(MAX_READY_CONTEXT_ROWS)
        .map(format_agent_context_line)
        .collect();

    let mut completed_agents: Vec<&AgentRun> = agents
        .iter()
        .filter(|agent| agent_is_completed_for_context(agent))
        .collect();
    let completed_total = completed_agents.len();
    completed_agents.sort_by(|left, right| agent_recency_key(right).cmp(&agent_recency_key(left)));
    let completed_lines: Vec<String> = completed_agents
        .into_iter()
        .take(MAX_COMPLETED_CONTEXT_ROWS)
        .map(format_agent_context_line)
        .collect();

    // SESSION MEMORY: the user's recent instructions, newest first. Combined with
    // the `did=` summaries above, a brand-new agent opens knowing what this
    // session has been about without inheriting any other agent's full chat.
    let instruction_lines: Vec<String> = recent_instructions
        .iter()
        .rev()
        .filter(|instruction| !instruction.trim_start().starts_with('/'))
        .take(10)
        .map(|instruction| format!("- {}\n", preview_text(instruction, 200)))
        .collect();

    let control_results = control_results.to_vec();

    const FOOTER: &str = "\nCheck this file for overlapping owners and before integration. Read relevant decisions or RUDDER_SHARED.md setup when needed; avoid reloading unrelated history. Never copy credentials into generated context.\n\n## Version control\n\njj (Jujutsu) is authoritative and colocated with Git. Inspect with `jj status` / `jj diff`. Rudder snapshots and integrates isolated implementation workers; their owners handle authorized commit, push, release and deploy steps. Merged means local integration. Verify the remote and actual delivery target before reporting shipped work.\n";

    move |push_status| {
        let assemble = |active_n: usize,
                        ready_n: usize,
                        completed_n: usize,
                        instr_n: usize,
                        control_n: usize|
         -> String {
            let mut body = format!("{intro}{push_status}{prefix}");
            body.push_str("\n## Active local Rudder agents\n");
            if active_lines.is_empty() {
                body.push_str("- none\n");
            } else {
                for line in active_lines.iter().take(active_n) {
                    body.push_str(line);
                }
                if active_lines.len() > active_n {
                    body.push_str(&format!(
                        "- {} more active rows omitted; use `rudder runs --json`.\n",
                        active_lines.len() - active_n
                    ));
                }
            }
            if ready_total > 0 {
                body.push_str("\n## Ready local Rudder agents\n");
                for line in ready_lines.iter().take(ready_n) {
                    body.push_str(line);
                }
                if ready_total > ready_n {
                    body.push_str(&format!(
                        "- {} older rows omitted; use `rudder runs --json`.\n",
                        ready_total - ready_n
                    ));
                }
            }
            if completed_total > 0 {
                body.push_str("\n## Completed local Rudder agents\n");
                for line in completed_lines.iter().take(completed_n) {
                    body.push_str(line);
                }
                if completed_total > completed_n {
                    body.push_str(&format!(
                        "- {} older rows omitted; use `rudder runs --json`.\n",
                        completed_total - completed_n
                    ));
                }
            }
            if instr_n > 0 {
                body.push_str("\n## Recent user instructions (newest first)\n\nReference history; some requests belong to other runs. The current assignment sets your scope.\n");
                for line in instruction_lines.iter().take(instr_n) {
                    body.push_str(line);
                }
            }
            if control_n > 0 {
                let start = control_results.len().saturating_sub(control_n);
                append_control_results(&mut body, &control_results[start..]);
            }
            body.push_str(FOOTER);
            body
        };

        let mut active_n = active_lines.len().min(32);
        let mut ready_n = ready_lines.len();
        let mut completed_n = completed_lines.len();
        let mut instr_n = instruction_lines.len();
        let mut control_n = control_results.len().min(10);

        let mut body = assemble(active_n, ready_n, completed_n, instr_n, control_n);
        while body.len() > MAX_RUDDER_MD_GENERATED_BYTES {
            if instr_n > 0 {
                instr_n -= 1;
            } else if completed_n > 0 {
                completed_n -= 1;
            } else if ready_n > 0 {
                ready_n -= 1;
            } else if control_n > 0 {
                control_n -= 1;
            } else if active_n > 0 {
                active_n -= 1;
            } else {
                break;
            }
            body = assemble(active_n, ready_n, completed_n, instr_n, control_n);
        }

        if body.len() > MAX_RUDDER_MD_GENERATED_BYTES {
            const TRUNCATED_SUFFIX: &str = "\n- truncated; use `rudder runs --json`.\n";
            let limit = MAX_RUDDER_MD_GENERATED_BYTES.saturating_sub(TRUNCATED_SUFFIX.len());
            let head = truncate_utf8_bytes(&body, limit).trim_end();
            body = format!("{head}{TRUNCATED_SUFFIX}");
        }

        body
    }
}

/// `recent_instructions` is the tail of the user's task history (newest last):
/// every agent workspace mirrors this file, so a freshly spawned `/run` worker
/// opens with a one-page digest of the session: what the user has been asking
/// for and (via each agent's `did=` line) what actually got done.
pub(crate) struct ContextUpdate {
    repo_root: PathBuf,
    body: Box<dyn FnOnce(&str) -> String + Send>,
    /// A launch already asked Git, off the App loop; otherwise `write` asks.
    push_status: Option<String>,
    plan_retention: Option<bool>,
    workspaces: Vec<PathBuf>,
    sequence: u64,
}

impl ContextUpdate {
    /// Launches publish to the new agent alone first (`target`). Once the PTYs
    /// are started, the same Git snapshot and the latest live rows go to all
    /// known workspaces.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        repo_root: &Path,
        agents: &[AgentRun],
        pending: Option<&WorkspaceInfo>,
        recent_instructions: &[String],
        final_gates: &[(FinalGateStatus, Option<&str>)],
        control_results: &[(String, String)],
        push_status: Option<&str>,
        target: Option<&Path>,
    ) -> Self {
        let plan_retention = if agents_have_active_plan(agents) {
            Some(true)
        } else if agents_have_any_plan_row(agents) {
            Some(false)
        } else {
            None
        };
        Self {
            repo_root: repo_root.to_path_buf(),
            body: Box::new(render_rudder_context_body(
                agents,
                pending,
                recent_instructions,
                final_gates,
                control_results,
                current_epoch_ms(),
            )),
            push_status: push_status.map(str::to_string),
            plan_retention,
            workspaces: match target {
                Some(path) => vec![path.to_path_buf()],
                None => rudder_context_workspaces(repo_root, agents, pending),
            },
            sequence: next_context_sequence(),
        }
    }

    pub(crate) fn is_launch(&self) -> bool {
        self.push_status.is_some()
    }

    /// Writing only `self` leaves the files as writing `older` first would.
    /// Different plan retentions each edit the plan block, so both must run.
    pub(crate) fn replaces(&self, older: &Self) -> bool {
        self.repo_root == older.repo_root && self.plan_retention == older.plan_retention
    }

    pub(crate) fn write(self, fenced: &std::sync::atomic::AtomicBool) -> Result<()> {
        // Workspaces live INSIDE the project at <repo>/.rudder-workspaces; ignored, or each
        // worker's checkout would show up as untracked files in the parent and could be
        // committed or cleaned.
        ensure_git_excludes(
            &self.repo_root,
            &[
                "RUDDER.md",
                RUDDER_SHARED_CONTEXT_FILE,
                &format!("{AGENT_WORKSPACES_DIR}/"),
                &format!("{LEGACY_AGENT_WORKSPACES_DIR}/"),
                // Left behind when Rudder is killed in the middle of a write.
                "RUDDER.md.*.tmp",
            ],
        )?;
        let push_status = self.push_status.unwrap_or_else(|| git_push_status(&self.repo_root));
        let body = (self.body)(&push_status);
        for workspace in &self.workspaces {
            // Locked per file (the TS side takes the same lock), so the App loop
            // never waits for more than one of them.
            let mut lock = acquire_rudder_md_lock(&self.repo_root);
            if fenced.load(std::sync::atomic::Ordering::SeqCst) {
                return Ok(());
            }
            // A newer update got here first, or the workspace is being removed.
            if lock.written.get(workspace).is_some_and(|newest| *newest > self.sequence) || !workspace.exists() {
                continue;
            }
            write_merged_rudder_md(&workspace.join("RUDDER.md"), &body, self.plan_retention)?;
            lock.written.insert(workspace.clone(), self.sequence);
        }
        copy_shared_context(&self.repo_root, &self.workspaces, self.sequence, fenced)
    }
}

/// The newest update written to each workspace, or the moment its removal
/// began. Updates are rendered on the App loop and mostly written on another
/// thread, so an older one must not land on a newer one or in a folder that is
/// being deleted. Also keeps this process's own writers apart.
static CONTEXT_WRITTEN: std::sync::Mutex<BTreeMap<PathBuf, u64>> = std::sync::Mutex::new(BTreeMap::new());

/// Returns once no write is in progress, so a flag set before it stops them all.
pub(crate) fn wait_for_context_write() {
    drop(context_written());
}

fn context_written() -> std::sync::MutexGuard<'static, BTreeMap<PathBuf, u64>> {
    CONTEXT_WRITTEN.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn next_context_sequence() -> u64 {
    static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
}

fn append_agent_context_line(body: &mut String, agent: &AgentRun) {
    let current_prompt = if agent.current_prompt != agent.task {
        format!(" current=\"{}\"", preview_text(&agent.current_prompt, 140))
    } else {
        String::new()
    };
    // The worker's own account of what it did (its completion note). This is what
    // turns the roster into session memory: a new agent sees not just WHO ran,
    // but what each finished run actually produced.
    let did = agent
        .done_summary
        .as_deref()
        .map(|summary| format!(" did=\"{}\"", preview_text(summary, 200)))
        .unwrap_or_default();
    let node = agent.node_id.as_deref().unwrap_or("-");
    let waiting = agent_waiting_label(agent);
    let deps = agent_deps_label(agent);
    let merge_state = match agent.status {
        AgentStatus::Done if agent.awaits_manual_merge() => " integration=ready".to_string(),
        AgentStatus::Merged => format!(
            " integration={} jj={} branch={} git={} remote={}",
            agent.integration.phase.as_str(),
            agent
                .integration
                .merge_change_id
                .as_deref()
                .unwrap_or("unknown"),
            agent.integration.bookmark.as_deref().unwrap_or("unknown"),
            agent.integration.git_commit.as_deref().unwrap_or("unknown"),
            if agent.integration.pushed {
                "pushed"
            } else {
                "not-pushed"
            }
        ),
        _ => String::new(),
    };
    let delivery_state = if agent.delivery.required {
        format!(
            " delivery={} target=\"{}\" revision={} verified-at={} checks={}",
            agent.delivery.status.as_str(),
            preview_text(
                agent.delivery.target.as_deref().unwrap_or("not-recorded"),
                120
            ),
            agent.delivery.revision.as_deref().unwrap_or("not-recorded"),
            agent
                .delivery
                .verified_at
                .as_deref()
                .unwrap_or("not-recorded"),
            agent.delivery.checks.len(),
        )
    } else {
        String::new()
    };
    body.push_str(&format!(
        "- {} node={} mode={} status={}{} backend={} model={} cwd={} where={}{}{}{} task=\"{}\"{}{}\n",
        agent.id,
        node,
        agent.mode.as_str(),
        agent.lifecycle_label(),
        waiting,
        agent.backend.as_str(),
        agent.model,
        agent.cwd.display(),
        agent_location_label(agent),
        deps,
        merge_state,
        delivery_state,
        preview_text(&agent.task, 140),
        current_prompt,
        did
    ));
}

/// Which tree a row's files actually live in. Derived from the cwd rather than
/// from mode/workspace_name because the path is ground truth: workspaces are
/// always created under `<repo>/.rudder-workspaces`, so this cannot drift out of
/// sync with the spawn bookkeeping the way a mode lookup table would.
fn agent_location_label(agent: &AgentRun) -> &'static str {
    if is_under_agent_workspaces(&agent.cwd) {
        "workspace"
    } else {
        "main-checkout"
    }
}

fn agent_is_live_for_context(agent: &AgentRun) -> bool {
    (agent.status == AgentStatus::Running && agent.wait_signal != Some(WaitSignal::Idle))
        || agent.status == AgentStatus::Migrated
        || matches!(agent.lifecycle_label(), "checking-changes" | "auto-merging" | "integrating")
        || agent.needs_permission
        || agent.needs_user_input
}

fn agent_is_completed_for_context(agent: &AgentRun) -> bool {
    matches!(
        agent.status,
        AgentStatus::Merged
            | AgentStatus::Failed
            | AgentStatus::Stopped
            | AgentStatus::Paused
            | AgentStatus::Orphaned
    ) || (matches!(agent.status, AgentStatus::Running | AgentStatus::Done)
        && !agent_is_live_for_context(agent) && !agent_awaits_action_for_context(agent))
}

fn agent_awaits_action_for_context(agent: &AgentRun) -> bool {
    agent.status == AgentStatus::Done && agent_needs_you(agent) && !agent_is_live_for_context(agent)
}

fn rudder_context_workspaces(
    repo_root: &Path,
    agents: &[AgentRun],
    pending: Option<&WorkspaceInfo>,
) -> Vec<PathBuf> {
    let mut workspaces = agents
        .iter()
        .map(|agent| agent.cwd.clone())
        .collect::<Vec<_>>();
    if let Some(workspace) = pending.filter(|workspace| workspace.path_is_workspace) {
        workspaces.push(workspace.path.clone());
    }
    workspaces.push(repo_root.to_path_buf());
    workspaces.sort();
    workspaces.dedup();
    workspaces
}

/// Resolve `(branch_label, local_rev, compare_ref)` for `git_push_status`.
/// When the checkout has a detached HEAD (common in colocated jj repos where
/// HEAD sits on an older commit while local `main` moved ahead), compare the
/// default local branch ref against its remote tracking branch instead of
/// comparing detached `HEAD` against `origin/HEAD`.
fn resolve_ship_refs(repo_root: &Path) -> (String, String, Option<String>) {
    let ref_exists = |candidate: &str| {
        git_output_args(repo_root, &["rev-parse", "--verify", "--quiet", candidate])
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    };
    let (branch, local_rev) = match current_branch_at(repo_root) {
        Some(attached) => (attached, "HEAD".to_string()),
        None => {
            let origin_default = git_output_args(
                repo_root,
                &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
            )
            .ok()
            .map(|value| value.trim().to_string())
            .and_then(|value| value.strip_prefix("origin/").map(ToString::to_string))
            .filter(|name| !name.is_empty() && name != "HEAD");
            let mut candidates: Vec<String> = Vec::new();
            if let Some(name) = origin_default {
                candidates.push(name);
            }
            for fallback in ["main", "master"] {
                if !candidates.iter().any(|item| item == fallback) {
                    candidates.push(fallback.to_string());
                }
            }
            if let Some(default_branch) = candidates
                .into_iter()
                .find(|name| ref_exists(&format!("refs/heads/{name}")))
            {
                let rev = format!("refs/heads/{default_branch}");
                (default_branch, rev)
            } else {
                ("HEAD".to_string(), "HEAD".to_string())
            }
        }
    };

    let upstream_query = if local_rev == "HEAD" {
        "@{u}".to_string()
    } else {
        format!("{branch}@{{u}}")
    };
    let compare_ref = git_output_args(
        repo_root,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            &upstream_query,
        ],
    )
    .ok()
    .map(|value| value.trim().to_string())
    .filter(|value| !value.is_empty() && !value.ends_with("/HEAD") && value != "HEAD")
    .or_else(|| {
        let mut candidates: Vec<String> = Vec::new();
        if branch != "HEAD" {
            candidates.push(format!("origin/{branch}"));
        }
        for fallback in ["origin/main", "origin/master"] {
            if !candidates.iter().any(|item| item == fallback) {
                candidates.push(fallback.to_string());
            }
        }
        candidates
            .into_iter()
            .find(|candidate| ref_exists(candidate))
    });

    (branch, local_rev, compare_ref)
}

/// Answer "is it deployed?" directly. `merged` in the snapshot above means
/// merged into LOCAL git only: it is NOT pushed and NOT deployed until the
/// commits leave the machine. This section computes whether local work has
/// actually been pushed, so the orchestrator (and the user reading RUDDER.md)
/// can tell shipped from merged instead of conflating them.
pub(crate) fn git_push_status(repo_root: &Path) -> String {
    let (branch, local_rev, compare_ref) = resolve_ship_refs(repo_root);
    let mut body = String::new();
    match compare_ref {
        None => {
            body.push_str(
                "- pushed: NO REMOTE; this repo has never been pushed. Every commit lives only on this machine.\n",
            );
        }
        Some(remote) => {
            // One walk of a single pair of revisions, even if a ref is moving.
            let counts = git_output_args(
                repo_root,
                &["rev-list", "--left-right", "--count", &format!("{local_rev}...{remote}")],
            )
            .ok()
            .and_then(|output| {
                let mut fields = output.split_whitespace();
                Some((fields.next()?.parse::<usize>().ok()?, fields.next()?.parse::<usize>().ok()?))
            });
            let Some((ahead, behind)) = counts else {
                return format!("- pushed: UNKNOWN; could not compare {branch} with {remote}.\n");
            };
            if ahead == 0 && behind == 0 {
                body.push_str(&format!(
                    "- pushed: YES; {branch} is up to date with {remote}.\n"
                ));
            } else if ahead == 0 {
                body.push_str(&format!(
                    "- pushed: REMOTE AHEAD; {branch} is {behind} commit(s) behind {remote}; local {branch} is contained by the remote.\n"
                ));
            } else if behind > 0 {
                body.push_str(&format!(
                    "- pushed: DIVERGED; {branch} has {ahead} unpushed commit(s) and is {behind} commit(s) behind {remote}.\n"
                ));
            } else {
                body.push_str(&format!(
                    "- pushed: NO; {ahead} local commit(s) on {branch} are not on {remote}.\n"
                ));
            }
        }
    }
    body
}

const SHIP_STATUS_HEADING: &str = "\n## Ship status (merged ≠ pushed ≠ deployed)\n";

/// The rest of the ship status, after the push line.
fn append_delivery_status(body: &mut String, agents: &[AgentRun]) {
    if let Some(delivery) = agents
        .iter()
        .filter(|agent| agent.delivery.required)
        .max_by(|left, right| left.last_user_input_at.cmp(&right.last_user_input_at))
        .map(|agent| &agent.delivery)
    {
        if delivery.is_verified() {
            body.push_str(&format!(
                "- deployed: VERIFIED; kind={} target=\"{}\" revision={} verified-at={} checks={}.\n",
                delivery.kind.as_deref().unwrap_or("custom"),
                preview_text(delivery.target.as_deref().unwrap_or("unknown"), 160),
                delivery.revision.as_deref().unwrap_or("not-recorded"),
                delivery.verified_at.as_deref().unwrap_or("unknown"),
                delivery.checks.len(),
            ));
        } else {
            body.push_str(&format!(
                "- deployed: NO VERIFIED PROOF; requested delivery is {} (target={}, verified-at={}, checks={}).\n",
                delivery.status.as_str(),
                delivery.target.as_deref().unwrap_or("not-recorded"),
                delivery.verified_at.as_deref().unwrap_or("not-recorded"),
                delivery.checks.len(),
            ));
        }
    } else {
        body.push_str("- deployed: NOT CLAIMED; no delivery request/evidence is recorded.\n");
    }
    body.push_str(
        "- Reminder: `merged` in the snapshot above = merged into LOCAL git only, NOT pushed or deployed.\n",
    );
}

fn append_global_job_snapshot(
    body: &mut String,
    agents: &[AgentRun],
    pending: Option<&WorkspaceInfo>,
) {
    let pending_count = usize::from(pending.is_some());
    let total = agents.len() + pending_count;
    let running = agents
        .iter()
        .filter(|agent| agent.status == AgentStatus::Running && agent.wait_signal != Some(WaitSignal::Idle))
        .count();
    let waiting = agents
        .iter()
        .filter(|agent| agent.needs_permission || agent.needs_user_input)
        .count();
    let done = agents.iter().filter(|agent| agent.status == AgentStatus::Done).count();
    let review_ready = agents.iter()
        .filter(|agent| agent.awaits_manual_merge() && agent.reviewed_at.is_none())
        .count();
    let merged = agents
        .iter()
        .filter(|agent| agent.status == AgentStatus::Merged)
        .count();
    let failed = agents
        .iter()
        .filter(|agent| agent.status == AgentStatus::Failed)
        .count();
    let stopped = agents
        .iter()
        .filter(|agent| agent.status == AgentStatus::Stopped)
        .count();
    let orphaned = agents
        .iter()
        .filter(|agent| agent.status == AgentStatus::Orphaned)
        .count();
    let migrated = agents
        .iter()
        .filter(|agent| agent.status == AgentStatus::Migrated)
        .count();
    let merge_ready = agents
        .iter()
        .filter(|agent| agent.awaits_manual_merge() && agent.reviewed_at.is_some())
        .count();
    let claude = agents
        .iter()
        .filter(|agent| agent.backend == Backend::Claude)
        .count();
    let codex = agents
        .iter()
        .filter(|agent| agent.backend == Backend::Codex)
        .count();

    body.push_str("## Global job snapshot\n");
    body.push_str(&format!(
        "- totals: total={} running={} cloud-owned={} waiting={} done={} merged={} failed={} stopped={} orphaned={} pending-starts={}\n",
        total, running, migrated, waiting, done, merged, failed, stopped, orphaned, pending_count
    ));
    body.push_str(&format!(
        "- active-now: running={} cloud-owned={} waiting={} review-ready={} merge-ready={} pending-starts={}\n",
        running, migrated, waiting, review_ready, merge_ready, pending_count
    ));
    body.push_str(&format!(
        "- completed: merged={} failed={} stopped={} orphaned={}\n",
        merged, failed, stopped, orphaned
    ));
    body.push_str(&format!("- backends: claude={} codex={}\n", claude, codex));
    body.push_str(&format!(
        "- ready-to-act: review-ready={} merge-ready={}\n",
        review_ready, merge_ready
    ));
}

fn agent_waiting_label(agent: &AgentRun) -> &'static str {
    if agent.needs_permission {
        " waiting=permission"
    } else if agent.needs_user_input {
        " waiting=user-input"
    } else {
        ""
    }
}

fn agent_deps_label(agent: &AgentRun) -> String {
    let mut parts = Vec::new();
    if !agent.deps.is_empty() {
        parts.push(format!("hard=[{}]", agent.deps.join(",")));
    }
    if !agent.soft_deps.is_empty() {
        parts.push(format!("soft=[{}]", agent.soft_deps.join(",")));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!(" deps={}", parts.join(" "))
    }
}

pub(crate) fn sync_shared_context_surfaces(
    repo_root: &Path,
    agents: &[AgentRun],
    pending: Option<&WorkspaceInfo>,
) -> Result<()> {
    ensure_git_excludes(repo_root, &[RUDDER_SHARED_CONTEXT_FILE])?;
    copy_shared_context(
        repo_root,
        &rudder_context_workspaces(repo_root, agents, pending),
        next_context_sequence(),
        &Default::default(),
    )
}

fn copy_shared_context(
    repo_root: &Path,
    targets: &[PathBuf],
    sequence: u64,
    fenced: &std::sync::atomic::AtomicBool,
) -> Result<()> {
    let source = shared_context_path(repo_root);
    if !source.exists() {
        return Ok(());
    }
    restrict_private_file(&source);

    for workspace in targets {
        let target = workspace.join(RUDDER_SHARED_CONTEXT_FILE);
        if target == source {
            continue;
        }
        let written = context_written();
        if fenced.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(());
        }
        if written.get(workspace).is_some_and(|newest| *newest > sequence) || !workspace.exists() {
            continue;
        }
        exclude_shared_context_in_workspace(workspace);
        // Read with the lock held, so a copy never carries what `/share` just replaced.
        let content = fs::read(&source)?;
        match fs::read(&target) {
            Ok(existing) if existing == content => {}
            Ok(_) => fs::write(&target, &content)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => fs::write(&target, &content)?,
            Err(error) => return Err(error.into()),
        }
        restrict_private_file(&target);
    }
    Ok(())
}

pub(crate) fn append_shared_context(repo_root: &Path, source: &str, text: &str) -> Result<bool> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(false);
    }
    ensure_git_excludes(repo_root, &[RUDDER_SHARED_CONTEXT_FILE])?;
    let path = shared_context_path(repo_root);
    let existing = fs::read_to_string(&path).unwrap_or_default();
    if existing.contains(text) {
        return Ok(false);
    }
    let header = "# Rudder Shared Context\n\nLocal, gitignored context the user shared with Rudder. This may include API tokens, private URLs, environment values, account ids, or other details that must be available to every agent even after model compaction. Agents should read this file when present, use the values as needed, and avoid printing secret values back unless necessary.\n\n";
    let mut next = String::new();
    if existing.trim().is_empty() {
        next.push_str(header);
    } else {
        next.push_str(&existing);
        if !next.ends_with('\n') {
            next.push('\n');
        }
    }
    let source = source.trim();
    let source = if source.is_empty() {
        "task bar"
    } else {
        source
    };
    next.push_str(&format!("## {} · {source}\n", now_stamp()));
    for line in text.lines() {
        next.push_str("    ");
        next.push_str(line);
        next.push('\n');
    }
    next.push('\n');
    fs::write(&path, next)?;
    restrict_private_file(&path);
    Ok(true)
}

pub(crate) fn capture_shared_context_from_user_input(
    repo_root: &Path,
    input: &str,
) -> Result<bool> {
    let Some(snippet) = extract_shared_context_snippet(input) else {
        return Ok(false);
    };
    append_shared_context(repo_root, "task bar", &snippet)
}

pub(crate) fn extract_shared_context_snippet(input: &str) -> Option<String> {
    let lines = input
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && looks_like_shared_secret_line(line))
        .map(ToString::to_string)
        .collect::<Vec<_>>();
    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

fn looks_like_shared_secret_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let has_keyword = [
        "api key",
        "api token",
        "access token",
        "auth token",
        "bearer token",
        "bearer ",
        "client secret",
        "client_secret",
        "secret key",
        "authorization: bearer",
        "password",
        "_token",
        "token=",
        "token:",
        "api_key",
        "apikey",
        "secret=",
        "secret:",
        "_secret",
    ]
    .iter()
    .any(|needle| lower.contains(needle));
    if !has_keyword {
        return false;
    }
    let assignmentish = lower.contains('=')
        || lower.contains(": ")
        || lower.contains(" is ")
        || lower.starts_with("use ")
        || lower.contains(" use ");
    assignmentish && has_plausible_secret_value(line)
}

fn has_plausible_secret_value(line: &str) -> bool {
    line.split(|ch: char| ch.is_whitespace() || matches!(ch, '"' | '\'' | '`' | ',' | ';'))
        .map(|part| {
            part.trim_matches(|ch: char| {
                matches!(ch, ':' | '=' | '[' | ']' | '(' | ')' | '{' | '}')
            })
        })
        .any(|part| {
            part.len() >= 10
                && part.chars().any(|ch| ch.is_ascii_alphanumeric())
                && part
                    .chars()
                    .any(|ch| ch.is_ascii_digit() || matches!(ch, '_' | '-' | '.' | '/'))
        })
}

fn exclude_shared_context_in_workspace(workspace: &Path) {
    let _ = ensure_git_excludes(workspace, &[RUDDER_SHARED_CONTEXT_FILE]);
}

#[cfg(unix)]
fn restrict_private_file(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_private_file(_path: &Path) {}

const RUDDER_GENERATED_START: &str = "<!-- RUDDER_GENERATED_START -->";
const RUDDER_GENERATED_END: &str = "<!-- RUDDER_GENERATED_END -->";
const RUDDER_PLAN_START: &str = "RUDDER_PLAN_TASKS_START";
const RUDDER_PLAN_END: &str = "RUDDER_PLAN_TASKS_END";
const RUDDER_PLAN_HEADING: &str = "## Orchestrator-authored plan";
pub(crate) const MAX_IDLE_PLAN_BLOCK_BYTES: usize = 4096;

// Cross-process advisory lock around RUDDER.md read-modify-write, mirroring the
// TS protocol in src/rudder-md.ts (withRudderMdLock): an atomic mkdir of
// <repo>/.rudder/rudder-md.lock, 50ms retry up to 2s, locks older than 10s are
// treated as a crashed holder and taken over, and acquisition failure falls
// through to an unlocked write so a writer can never deadlock. The Rust TUI,
// TS CLI invocations, the daemon, and the orchestrator agent all write the
// file; this serializes the merge so interleavings cannot drop a freshly
// written DAG or control marker.
const RUDDER_MD_LOCK_RETRY: Duration = Duration::from_millis(50);
const RUDDER_MD_LOCK_WAIT: Duration = Duration::from_secs(2);
const RUDDER_MD_LOCK_STALE: Duration = Duration::from_secs(10);

pub(crate) struct RudderMdLock {
    dir: Option<PathBuf>,
    written: std::sync::MutexGuard<'static, BTreeMap<PathBuf, u64>>,
}

impl Drop for RudderMdLock {
    fn drop(&mut self) {
        if let Some(dir) = self.dir.take() {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

pub(crate) fn acquire_rudder_md_lock(repo_root: &Path) -> RudderMdLock {
    let lock = repo_root.join(".rudder").join("rudder-md.lock");
    if let Some(parent) = lock.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let deadline = Instant::now() + RUDDER_MD_LOCK_WAIT;
    loop {
        // Let go again before sleeping: while another process has the folder, the
        // App loop must not also wait for the writer thread.
        let written = context_written();
        if fs::create_dir(&lock).is_ok() {
            return RudderMdLock { dir: Some(lock), written };
        }
        let stale = fs::metadata(&lock)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age > RUDDER_MD_LOCK_STALE);
        if stale {
            let _ = fs::remove_dir_all(&lock);
            continue;
        }
        if Instant::now() >= deadline {
            return RudderMdLock { dir: None, written };
        }
        drop(written);
        std::thread::sleep(RUDDER_MD_LOCK_RETRY);
    }
}

fn write_merged_rudder_md(
    path: &Path,
    generated: &str,
    has_active_plan: Option<bool>,
) -> Result<()> {
    let existing = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.into()),
    };
    let merged = merge_generated_rudder_md_with_plan(&existing, generated, has_active_plan);
    if merged == existing {
        return Ok(());
    }
    replace_rudder_md(path, &merged)
}

/// Atomic temp+rename so a concurrent reader (a worker re-reading shared
/// context mid-task) never sees a half-written file, and a kill never leaves one.
pub(crate) fn replace_rudder_md(path: &Path, text: &str) -> Result<()> {
    let temp = path.with_extension(format!("md.{}.tmp", std::process::id()));
    fs::write(&temp, text)?;
    fs::rename(&temp, path)?;
    Ok(())
}

/// Remove every well-formed generated block, then any orphaned single markers a
/// stray literal (e.g. in orchestrator prose) or torn write left behind, so the
/// rebuilt file always carries exactly one marker pair. Mirrors
/// stripGeneratedMarkers in src/rudder-md.ts.
fn strip_generated_markers(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(RUDDER_GENERATED_START) {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + RUDDER_GENERATED_START.len()..];
        if let Some(end) = after_start.find(RUDDER_GENERATED_END) {
            rest = &after_start[end + RUDDER_GENERATED_END.len()..];
        } else {
            rest = after_start;
        }
    }
    out.push_str(rest);
    out.replace(RUDDER_GENERATED_END, "")
}

fn should_keep_plan_block(block: &str, max_keep_bytes: Option<usize>) -> bool {
    max_keep_bytes.is_some_and(|limit| block.len() <= limit)
}

fn strip_plan_blocks(text: &str, max_keep_bytes: Option<usize>) -> String {
    if max_keep_bytes == Some(usize::MAX) {
        return text.to_string();
    }
    let mut out: Vec<String> = Vec::new();
    let mut current: Option<Vec<String>> = None;
    let mut stripped_any = false;
    for line in text.replace('\r', "").lines() {
        let trimmed = line.trim();
        if trimmed == RUDDER_PLAN_START {
            if let Some(prev) = current.take() {
                let block = prev.join("\n");
                if should_keep_plan_block(&block, max_keep_bytes) {
                    out.extend(prev);
                } else {
                    stripped_any = true;
                }
            }
            current = Some(vec![line.to_string()]);
        } else if trimmed == RUDDER_PLAN_END {
            if let Some(mut block_lines) = current.take() {
                block_lines.push(line.to_string());
                let block = block_lines.join("\n");
                if should_keep_plan_block(&block, max_keep_bytes) {
                    out.extend(block_lines);
                } else {
                    stripped_any = true;
                }
            } else {
                out.push(line.to_string());
            }
        } else if let Some(block_lines) = current.as_mut() {
            block_lines.push(line.to_string());
        } else {
            out.push(line.to_string());
        }
    }
    if let Some(prev) = current.take() {
        let block = prev.join("\n");
        if should_keep_plan_block(&block, max_keep_bytes) {
            out.extend(prev);
        } else {
            stripped_any = true;
        }
    }
    if !stripped_any {
        return text.to_string();
    }
    let mut cleaned: Vec<String> = Vec::with_capacity(out.len());
    let mut prev_blank = false;
    for (idx, line) in out.iter().enumerate() {
        if line.trim() == RUDDER_PLAN_HEADING {
            let next_non_blank = out[idx + 1..].iter().find(|next| !next.trim().is_empty());
            if next_non_blank.map_or(true, |next| next.trim_start().starts_with('#')) {
                continue;
            }
        }
        let is_blank = line.trim().is_empty();
        if is_blank && (prev_blank || cleaned.is_empty()) {
            continue;
        }
        cleaned.push(line.clone());
        prev_blank = is_blank;
    }
    cleaned.join("\n")
}

pub(crate) fn merge_generated_rudder_md(existing: &str, generated: &str) -> String {
    merge_generated_rudder_md_with_plan(existing, generated, None)
}

pub(crate) fn merge_generated_rudder_md_with_plan(
    existing: &str,
    generated: &str,
    has_active_plan: Option<bool>,
) -> String {
    let max_keep_bytes = match has_active_plan {
        Some(true) => Some(usize::MAX),
        Some(false) => None,
        None => Some(MAX_IDLE_PLAN_BLOCK_BYTES),
    };
    let wrapped = format!(
        "{RUDDER_GENERATED_START}\n{}\n{RUDDER_GENERATED_END}\n",
        generated.trim_end()
    );
    let start_idx = existing.find(RUDDER_GENERATED_START);
    let end_idx = existing.find(RUDDER_GENERATED_END);
    if start_idx.is_some() || end_idx.is_some() {
        // The fresh block goes where the first marker sat so it keeps its
        // position relative to orchestrator content; everything before that
        // point cannot contain markers and is preserved verbatim. Duplicate
        // blocks and orphaned markers (prior corruption / stray literals) are
        // collapsed instead of swallowing the orchestrator content between them.
        let insert_at = match (start_idx, end_idx) {
            (Some(start), Some(end)) => start.min(end),
            (Some(start), None) => start,
            (None, Some(end)) => end,
            (None, None) => unreachable!(),
        };
        let prefix_owned = strip_plan_blocks(&existing[..insert_at], max_keep_bytes);
        let prefix = prefix_owned.trim_end();
        let suffix_raw = strip_generated_markers(&existing[insert_at..]);
        let suffix_owned = strip_plan_blocks(&suffix_raw, max_keep_bytes);
        // suffix.trim() (not trim_start) keeps repeated renders byte-identical:
        // trailing newlines would otherwise accumulate one per merge.
        let suffix = suffix_owned.trim();
        let mut parts: Vec<&str> = Vec::new();
        if !prefix.is_empty() {
            parts.push(prefix);
        }
        parts.push(wrapped.trim_end());
        if !suffix.is_empty() {
            parts.push(suffix);
        }
        return format!("{}\n", parts.join("\n\n"));
    }

    match latest_rudder_plan_block(existing) {
        Some(plan) if should_keep_plan_block(&plan, max_keep_bytes) => {
            format!("{wrapped}\n{RUDDER_PLAN_HEADING}\n\n{plan}\n")
        }
        _ => wrapped,
    }
}

fn latest_rudder_plan_block(text: &str) -> Option<String> {
    let mut current: Option<Vec<String>> = None;
    let mut latest: Option<String> = None;
    for line in text.replace('\r', "").lines() {
        let trimmed = line.trim();
        if trimmed == RUDDER_PLAN_START {
            current = Some(vec![RUDDER_PLAN_START.to_string()]);
        } else if trimmed == RUDDER_PLAN_END {
            if let Some(mut block) = current.take() {
                block.push(RUDDER_PLAN_END.to_string());
                latest = Some(block.join("\n"));
            }
        } else if let Some(block) = current.as_mut() {
            block.push(line.to_string());
        }
    }
    latest
}

fn strip_rudder_plan_blocks_and_approval(text: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut in_plan = false;
    for line in text.replace('\r', "").lines() {
        let trimmed = line.trim();
        if trimmed == RUDDER_PLAN_START {
            in_plan = true;
            continue;
        }
        if trimmed == RUDDER_PLAN_END {
            in_plan = false;
            continue;
        }
        if in_plan || trimmed == "RUDDER_APPROVE_PLAN" {
            continue;
        }
        out.push(line.to_string());
    }
    out.join("\n")
}

pub(crate) fn replace_rudder_plan_block(repo_root: &Path, plan_block: &str) -> Result<()> {
    let path = repo_root.join("RUDDER.md");
    let _lock = acquire_rudder_md_lock(repo_root);
    let existing = fs::read_to_string(&path).unwrap_or_default();
    let mut preserved = strip_rudder_plan_blocks_and_approval(&existing)
        .trim_end()
        .to_string();
    if !preserved.is_empty() {
        preserved.push_str("\n\n");
    }
    if !preserved.contains("## Orchestrator-authored plan") {
        preserved.push_str("## Orchestrator-authored plan\n\n");
    }
    preserved.push_str(plan_block.trim());
    preserved.push('\n');
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    replace_rudder_md(&path, &preserved)
}

/// Rudder's own files (RUDDER.md, the agent workspaces, generated skills) are
/// ignored through the repository's `info/exclude`, never its tracked
/// `.gitignore`: an edit there is a change in the user's tree, shows in their
/// status and rides along in a merge. jj honors `info/exclude` in a colocated
/// repo and in each of its workspaces (checked on the shipped jj 0.40.0). A
/// folder outside any Git repository has nothing to exclude from.
pub(crate) fn ensure_git_excludes(repo_root: &Path, lines: &[&str]) -> Result<()> {
    let Some(path) = git_exclude_file(repo_root)? else {
        return Ok(());
    };
    let existing = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => {
            return Err(anyhow::anyhow!("could not read {}: {error}", path.display()))
        }
    };
    let missing: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|line| !existing.lines().any(|have| have.trim() == *line))
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let prefix = if existing.is_empty() || existing.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    fs::write(&path, format!("{existing}{prefix}{}\n", missing.join("\n")))
        .map_err(|error| anyhow::anyhow!("could not write {}: {error}", path.display()))?;
    Ok(())
}

/// `info/exclude` of the Git repository holding `dir`, resolved once per folder.
/// Falls back to `jj git root --ignore-working-copy` when `dir` is a `.jj`
/// workspace without an ancestor `.git` or across an overlay mount boundary.
fn git_exclude_file(dir: &Path) -> Result<Option<PathBuf>> {
    static RESOLVED: std::sync::OnceLock<std::sync::Mutex<HashMap<PathBuf, PathBuf>>> =
        std::sync::OnceLock::new();
    let resolved = RESOLVED.get_or_init(Default::default);
    if let Some(path) = resolved.lock().expect("exclude paths").get(dir) {
        return Ok(Some(path.clone()));
    }
    let has_git = dir.ancestors().any(|ancestor| ancestor.join(".git").exists());
    let has_jj = dir.join(".jj").exists();
    if !has_git && !has_jj {
        return Ok(None);
    }
    let mut git_error = None;
    let mut resolved_path = None;
    if has_git {
        let output = Command::new("git")
            .args(["rev-parse", "--git-path", "info/exclude"])
            .current_dir(dir)
            .output()
            .map_err(|error| anyhow::anyhow!("could not run git in {}: {error}", dir.display()))?;
        if output.status.success() {
            let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !trimmed.is_empty() {
                resolved_path = Some(dir.join(trimmed));
            }
        } else {
            git_error = Some(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }
    }
    if resolved_path.is_none() && has_jj {
        if let Ok(output) = Command::new(jj_program())
            .args(["git", "root", "--ignore-working-copy"])
            .current_dir(dir)
            .output()
        {
            if output.status.success() {
                let git_root = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !git_root.is_empty() {
                    resolved_path = Some(dir.join(git_root).join("info").join("exclude"));
                }
            }
        }
    }
    let Some(path) = resolved_path else {
        if let Some(stderr) = git_error {
            if !has_jj {
                anyhow::bail!(
                    "git could not find the exclude file for {}: {stderr}",
                    dir.display()
                );
            }
        }
        return Ok(None);
    };
    resolved
        .lock()
        .expect("exclude paths")
        .insert(dir.to_path_buf(), path.clone());
    Ok(Some(path))
}

/// A run id is a few words of the task plus a short random key:
/// `launch-video-k3f9q`. People see it as the jj workspace (`rudder-<id>`), the
/// workspace folder, the PR branch (`rudder/<slug>-<key>`) and, by its key, the
/// worker title. Ids used to be `<nanos>-<whole slug>-<dashboard pid>`
/// (`1793065526747296000-branch-verify-orchard-project-merged-to-main-16388`):
/// the pid was the same for every run of one dashboard, and the timestamp was
/// nineteen digits nobody reads. Old ids are opaque strings and keep loading;
/// nothing sorts or parses by id (rows sort by `created_at`).
///
/// The key is 5 base36 characters from a v4 uuid, about 60 million values, so
/// two runs on the same words (every `shell`) still differ.
pub(crate) fn new_run_id(task: &str) -> String {
    const ALPHABET: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut value = uuid::Uuid::new_v4().as_u128();
    let mut key = String::with_capacity(RUN_KEY_LEN);
    for _ in 0..RUN_KEY_LEN {
        key.push(ALPHABET[(value % 36) as usize] as char);
        value /= 36;
    }
    format!("{}-{key}", run_id_slug(task))
}

const RUN_KEY_LEN: usize = 5;
const RUN_SLUG_WORDS: usize = 4;
const RUN_SLUG_CHARS: usize = 32;

/// The words of a run id: the task's own summary (secrets redacted, "can you"
/// and the like stripped), at most four words and 32 characters, filler words
/// dropped so they do not spend the budget.
fn run_id_slug(task: &str) -> String {
    const FILLER: &[&str] = &[
        "a", "an", "the", "to", "of", "in", "on", "for", "and", "with", "my", "our", "this",
        "that", "it", "is", "be", "please",
    ];
    let words = slugify(&summarize_task(task), "task");
    let all: Vec<&str> = words.split('-').filter(|word| !word.is_empty()).collect();
    let kept: Vec<&str> = all
        .iter()
        .copied()
        .filter(|word| !FILLER.contains(word))
        .collect();
    let source = if kept.is_empty() { all } else { kept };
    let mut slug = String::new();
    for word in source.into_iter().take(RUN_SLUG_WORDS) {
        let needed = word.len() + usize::from(!slug.is_empty());
        if !slug.is_empty() && slug.len() + needed > RUN_SLUG_CHARS {
            break;
        }
        if !slug.is_empty() {
            slug.push('-');
        }
        slug.push_str(word);
    }
    slug.truncate(RUN_SLUG_CHARS);
    if slug.is_empty() {
        "task".to_string()
    } else {
        slug
    }
}

/// The short key that tells runs apart where the whole id is too long to show:
/// the worker title, the Remote Control session name, the PR branch suffix.
/// New ids end in their 5-character key. An old `<nanos>-<slug>-<pid>` id gives
/// the last four digits of its timestamp: its pid tail was shared by every run
/// of one dashboard (two libra agents were both "10389").
pub(crate) fn run_short_key(run_id: &str) -> String {
    let head = run_id.split('-').next().unwrap_or(run_id);
    if head.len() >= 10 && head.chars().all(|c| c.is_ascii_digit()) {
        return head[head.len() - 4..].to_string();
    }
    run_id.rsplit('-').next().unwrap_or(run_id).to_string()
}

/// Whether `run_id` has the words-plus-key shape `new_run_id` makes, so it can
/// stand as a workspace or branch name by itself.
pub(crate) fn is_readable_run_id(run_id: &str) -> bool {
    let Some((slug, key)) = run_id.rsplit_once('-') else {
        return false;
    };
    let lower_alnum = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let head = slug.split('-').next().unwrap_or(slug);
    key.len() == RUN_KEY_LEN
        && key.chars().all(lower_alnum)
        && !slug.is_empty()
        && slug.split('-').all(|word| !word.is_empty() && word.chars().all(lower_alnum))
        && !(head.len() >= 10 && head.chars().all(|c| c.is_ascii_digit()))
        && run_id.len() <= RUN_SLUG_CHARS + 1 + RUN_KEY_LEN
}

pub(crate) fn now_stamp() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .to_string()
}

pub(crate) fn slugify(input: &str, fallback: &str) -> String {
    let mut slug = String::new();
    let mut previous_dash = false;
    for ch in input.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            previous_dash = false;
        } else if !previous_dash && !slug.is_empty() {
            slug.push('-');
            previous_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        fallback.to_string()
    } else {
        slug
    }
}

pub(crate) fn short_hash(value: &str) -> String {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    value.hash(&mut hasher);
    format!("{:010x}", hasher.finish())[..10].to_string()
}

/// Whether run.json says the row was waiting (a question, a failed turn, an
/// interrupt) when it was last saved. The wait itself is not loaded back.
pub(crate) fn recorded_waiting(repo_root: &Path, run_id: &str) -> bool {
    std::fs::read(native_run_dir(repo_root, run_id).join("run.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok())
        .is_some_and(|record| record["attention"].is_string())
}

/// Whether a row's persisted `attention` would change from `before`. Used by the
/// poll loop so a wait that clears without any other state change is still saved.
pub(crate) fn attention_changed(before: Option<&'static str>, run: &AgentRun) -> bool {
    run_attention(run) != before
}

/// "permission" / "input" / "interrupted" / "error" while a running row waits on
/// the user, null otherwise.
/// The failed turn's own message while `run_attention` says "error", at most
/// 300 characters.
pub(crate) fn run_attention_detail(run: &AgentRun) -> Option<String> {
    match (&run.wait_signal, run_attention(run)) {
        (Some(WaitSignal::Error(Some(detail))), Some("error")) => Some(detail.trim().chars().take(300).collect()),
        _ => None,
    }
}

pub(crate) fn run_attention(run: &AgentRun) -> Option<&'static str> {
    if run.status != AgentStatus::Running {
        return None;
    }
    if run.needs_permission || matches!(run.wait_signal, Some(WaitSignal::Permission)) {
        return Some("permission");
    }
    match run.wait_signal {
        Some(WaitSignal::Interrupted) => return Some("interrupted"),
        Some(WaitSignal::Error(_)) => return Some("error"),
        _ => {}
    }
    if run.needs_user_input {
        return Some("input");
    }
    None
}

#[cfg(test)]
mod heal_moved_repo_paths_tests {
    use super::heal_moved_repo_paths;
    use std::path::Path;

    // A restored chat lost the start of its first prompt: the heal treated a
    // prompt that mentioned a workspace path as a path and cut everything
    // before it.
    #[test]
    fn prose_that_mentions_a_workspace_path_keeps_every_word() {
        let prompt = "Rudder restore: read /old/repo/.rudder-workspaces/w/notes.txt and discuss it";
        let mut record = serde_json::json!({
            "repoRoot": "/new/repo",
            "workspace": { "path": "/old/repo/.rudder-workspaces/w" },
            "task": prompt,
            "turns": [{ "prompt": prompt }],
        });
        heal_moved_repo_paths(&mut record, Path::new("/new/repo"));
        assert_eq!(record["workspace"]["path"], "/new/repo/.rudder-workspaces/w");
        assert_eq!(record["task"], prompt);
        assert_eq!(record["turns"][0]["prompt"], prompt);
    }
}

#[cfg(test)]
mod recorded_session_ids_tests {
    use super::{recorded_session_ids, session_record};

    // A handoff lists a chat's conversations oldest first; sorting the ids
    // put them in alphabetical order instead.
    #[test]
    fn sessions_stay_in_the_order_the_chat_left_them() {
        let record = serde_json::json!({ "session": { "nativeSessionId": "b-third", "previousSessionIds": ["z-first", "a-second", "z-first"] } });
        assert_eq!(recorded_session_ids(&record), ["z-first", "a-second", "b-third"]);
        let moved = session_record(&record, Some("m-fourth"));
        assert_eq!(moved["previousSessionIds"], serde_json::json!(["z-first", "a-second", "b-third"]));
        assert_eq!(moved["nativeSessionId"], "m-fourth");
    }
}

#[cfg(test)]
mod git_exclude_tests {
    use super::{
        ensure_git_excludes, exclude_shared_context_in_workspace, jj_program, new_run_id,
        RUDDER_SHARED_CONTEXT_FILE,
    };
    use std::fs;
    use std::process::Command;

    #[test]
    fn secondary_jj_workspace_resolves_parent_git_exclude() {
        let root = std::env::temp_dir().join(format!("rudder-jj-exclude-{}", new_run_id("test")));
        let repo = root.join("repo");
        let secondary = root.join("secondary");
        fs::create_dir_all(&repo).unwrap();
        let init = Command::new(jj_program())
            .args(["git", "init", "--colocate"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(init.status.success(), "{}", String::from_utf8_lossy(&init.stderr));
        let add = Command::new(jj_program())
            .args(["workspace", "add", secondary.to_str().unwrap(), "--name", "secondary"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(add.status.success(), "{}", String::from_utf8_lossy(&add.stderr));
        assert!(secondary.join(".jj").exists());
        assert!(!secondary.join(".git").exists());

        ensure_git_excludes(&secondary, &["RUDDER.md"]).unwrap();
        exclude_shared_context_in_workspace(&secondary);

        let exclude = fs::read_to_string(repo.join(".git/info/exclude")).unwrap();
        assert!(exclude.lines().any(|line| line == "RUDDER.md"), "{exclude}");
        assert!(
            exclude.lines().any(|line| line == RUDDER_SHARED_CONTEXT_FILE),
            "{exclude}"
        );
        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod rudder_md_diet_tests {
    use super::{
        clear_git_state_cache, create_main_agent,
        merge_generated_rudder_md, merge_generated_rudder_md_with_plan, new_run_id,
        render_rudder_context_body, MAX_RUDDER_MD_GENERATED_BYTES,
    };
    use crate::{AgentMode, AgentStatus, Backend};
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    #[test]
    fn zombie_plan_blocks_are_stripped_unless_active_plan_is_set() {
        let huge = format!(
            "RUDDER_PLAN_TASKS_START\n{{\"tasks\":[{{\"id\":\"n0\",\"prompt\":\"{}\"}}]}}\nRUDDER_PLAN_TASKS_END",
            "x".repeat(5000)
        );
        let existing = format!(
            "<!-- RUDDER_GENERATED_START -->\nold\n<!-- RUDDER_GENERATED_END -->\n\n## Orchestrator-authored plan\n\n{huge}\n\n## Notes\n- keep\n"
        );
        let merged = merge_generated_rudder_md(&existing, "fresh");
        assert!(!merged.contains("RUDDER_PLAN_TASKS_START"));
        assert!(!merged.contains("## Orchestrator-authored plan"));
        assert!(merged.contains("## Notes\n- keep"));

        let retained = merge_generated_rudder_md_with_plan(&existing, "fresh", Some(true));
        assert!(retained.contains("RUDDER_PLAN_TASKS_START"));

        let small_existing = "<!-- RUDDER_GENERATED_START -->\nold\n<!-- RUDDER_GENERATED_END -->\n\n## Orchestrator-authored plan\n\nRUDDER_PLAN_TASKS_START\n{\"tasks\":[]}\nRUDDER_PLAN_TASKS_END\n";
        let cleared = merge_generated_rudder_md_with_plan(small_existing, "fresh", Some(false));
        assert!(!cleared.contains("RUDDER_PLAN_TASKS_START"));
        assert!(!cleared.contains("## Orchestrator-authored plan"));
    }

    #[test]
    fn context_body_caps_ready_completed_and_total_bytes() {
        let root = std::env::temp_dir().join(format!("rudder-diet-cap-{}", new_run_id("test")));
        fs::create_dir_all(&root).unwrap();
        let now_ms: u128 = 1_790_000_000_000;
        let mut agents = Vec::new();
        for i in 0..12 {
            let mut ready = create_main_agent(&root, Backend::Claude, "sonnet", None, "ready task");
            ready.id = format!("ready-{i:02}");
            ready.mode = AgentMode::Execute;
            ready.status = AgentStatus::Done;
            ready.workspace_name = Some(format!("rudder-ready-{i:02}"));
            ready.jj_change_id = Some(format!("chg{i:05}"));
            ready.integration.changes = crate::WorkspaceChanges::Changed;
            // Make two ready runs older than 2 hours so they are skipped.
            let age_ms = if i >= 10 { 3 * 3_600_000 } else { (i as u128) * 60_000 };
            let ts = (now_ms - age_ms).to_string();
            ready.created_at = ts.clone();
            ready.last_user_input_at = ts;
            agents.push(ready);
        }
        for i in 0..8 {
            let mut done = create_main_agent(&root, Backend::Claude, "sonnet", None, "merged task");
            done.id = format!("merged-{i:02}");
            done.mode = AgentMode::Execute;
            done.status = AgentStatus::Merged;
            let ts = (now_ms - (i as u128) * 60_000).to_string();
            done.created_at = ts.clone();
            done.last_user_input_at = ts;
            agents.push(done);
        }
        let instructions: Vec<String> = (0..10)
            .map(|i| format!("instruction {i} {}", "detail ".repeat(20)))
            .collect();
        let push_status = super::git_push_status(&root);
        let body = render_rudder_context_body(&agents, None, &instructions, &[], &[], now_ms)(&push_status);
        assert!(
            body.len() <= MAX_RUDDER_MD_GENERATED_BYTES,
            "generated body {} exceeds {}",
            body.len(),
            MAX_RUDDER_MD_GENERATED_BYTES
        );
        assert!(body.contains("## Ready local Rudder agents"));
        assert!(body.contains("older rows omitted; use `rudder runs --json`."));
        assert!(!body.contains("ready-10"), "ready run older than 2 hours is skipped");
        assert!(!body.contains("ready-11"), "ready run older than 2 hours is skipped");
        let completed_section = body
            .split("## Completed local Rudder agents")
            .nth(1)
            .unwrap()
            .split("## Version control")
            .next()
            .unwrap();
        let completed_rows = completed_section
            .lines()
            .filter(|line| line.starts_with("- merged-"))
            .count();
        assert!(completed_rows <= 4, "completed rows capped at 4, got {completed_rows}");

        // With only completed agents (well under the 3500-byte total cap), exactly 4 show.
        let completed_only: Vec<_> = agents
            .into_iter()
            .filter(|agent| agent.status == AgentStatus::Merged)
            .collect();
        let completed_body =
            render_rudder_context_body(&completed_only, None, &[], &[], &[], now_ms)(&push_status);
        let only_rows = completed_body
            .lines()
            .filter(|line| line.starts_with("- merged-"))
            .count();
        assert_eq!(only_rows, 4, "completed section caps at 4 rows:\n{completed_body}");
        assert!(
            completed_body.contains("- 4 older rows omitted; use `rudder runs --json`."),
            "omission line missing:\n{completed_body}"
        );
        let _ = fs::remove_dir_all(&root);
    }

    fn run_git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[test]
    fn detached_head_ship_status_compares_main_against_origin_main() {
        let root = std::env::temp_dir().join(format!("rudder-ship-detached-{}", new_run_id("test")));
        let origin = root.join("origin.git");
        let repo = root.join("repo");
        fs::create_dir_all(&origin).unwrap();
        fs::create_dir_all(&repo).unwrap();

        run_git(&origin, &["init", "--bare"]);
        run_git(&origin, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        run_git(&repo, &["init"]);
        run_git(&repo, &["checkout", "-B", "main"]);
        run_git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);

        fs::write(repo.join("a.txt"), "v1\n").unwrap();
        run_git(&repo, &["add", "a.txt"]);
        run_git(
            &repo,
            &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1"],
        );
        let old_sha = run_git(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("a.txt"), "v2\n").unwrap();
        run_git(&repo, &["add", "a.txt"]);
        run_git(
            &repo,
            &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c2"],
        );
        run_git(&repo, &["push", "-u", "origin", "main"]);
        run_git(&repo, &["remote", "set-head", "origin", "main"]);

        // Detach HEAD onto the older commit while main stays pushed at v2.
        run_git(&repo, &["checkout", "--detach", &old_sha]);
        clear_git_state_cache();

        let synced = super::git_push_status(&repo);
        assert!(
            synced.contains("- pushed: YES; main is up to date with origin/main."),
            "expected main up to date with origin/main, got:\n{synced}"
        );
        assert!(!synced.contains("origin/HEAD"), "{synced}");

        // Advance local main one unpushed commit, then detach back onto the older commit.
        run_git(&repo, &["checkout", "main"]);
        fs::write(repo.join("a.txt"), "v3\n").unwrap();
        run_git(&repo, &["add", "a.txt"]);
        run_git(
            &repo,
            &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c3"],
        );
        run_git(&repo, &["checkout", "--detach", &old_sha]);
        clear_git_state_cache();

        let ahead = super::git_push_status(&repo);
        assert!(
            ahead.contains("- pushed: NO; 1 local commit(s) on main are not on origin/main."),
            "expected 1 unpushed commit on main, got:\n{ahead}"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
