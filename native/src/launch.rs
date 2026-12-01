#![allow(unused_imports)]
//! Building agent launch/resume commands and review-all runs.
use super::*;

// The orchestrator (decomposer) runs read-only: only inspection tools are available and
// edit/write/shell tools are blocked, so it literally cannot implement — it only decomposes
// the task into a DAG that separate worker agents run. It streams its reasoning + the DAG as
// assistant text (fast, live in the orchestrator pane), instead of real plan mode which is
// slower (extra ToolSearch/ExitPlanMode round-trip + plan-file write) and hides the plan in
// the file rather than streaming it. Comma-joined for --tools/--allowedTools/--disallowedTools.
const CLAUDE_DECOMPOSER_TOOLS: &str = "Read,Grep,Glob,LS,WebSearch,WebFetch";
const CLAUDE_DECOMPOSER_DISALLOWED: &str = "Edit,Write,MultiEdit,NotebookEdit,Bash";
// The standalone /plan FRONT-END pre-approves the read tools PLUS Bash so it can investigate
// without prompts; --permission-mode plan still blocks edits.
const CLAUDE_PLAN_FRONTEND_TOOLS: &str = "Read,Grep,Glob,LS,WebSearch,WebFetch,Bash";
// The gam adversarial reviewer gets the read tools ONLY. No Bash: unlike Codex's
// sandbox (which refuses writes while allowing command exec), a Claude Bash call
// can write any file it likes, so an allowlist that included Bash would not be
// read-only at all.
const GAM_ADVERSARIAL_CLAUDE_TOOLS: &str = "Read,Grep,Glob,LS";
/// Named explicitly as well as omitted from the allowlist. The reviewer runs
/// with prompts disabled, so "not on the allowlist" is the only thing standing
/// between it and a write; saying which tools are forbidden means a future
/// widening of the allowlist cannot silently hand it a pen.
const GAM_ADVERSARIAL_CLAUDE_DENIED: &str = "Edit,Write,NotebookEdit,Bash,Task";
const ORCHESTRATOR_SKILLS_DIR: &str = ".claude/skills";

pub(crate) fn mint_session_id_for(backend: Backend) -> Option<String> {
    match backend {
        Backend::Claude => Some(crate::gitio::new_rudder_session_id()),
        // Codex, opencode and Antigravity mint their own session ids and offer
        // no way to pre-declare one; Rudder learns theirs after the fact
        // (Antigravity's from its SessionStart hook, signals.rs).
        Backend::Codex | Backend::Opencode | Backend::Antigravity => None,
    }
}

pub(crate) fn ensure_orchestrator_skills(repo_root: &Path) -> Result<()> {
    ensure_git_excludes(repo_root, &[".claude/skills/rudder-*/"])?;
    let base = repo_root.join(ORCHESTRATOR_SKILLS_DIR);
    fs::create_dir_all(&base)?;
    for skill in ORCHESTRATOR_SKILLS {
        let dir = base.join(skill.slug);
        fs::create_dir_all(&dir)?;
        fs::write(dir.join("SKILL.md"), skill.render().as_bytes())?;
    }
    Ok(())
}

struct OrchestratorSkill {
    slug: &'static str,
    name: &'static str,
    description: &'static str,
    body: &'static str,
}

impl OrchestratorSkill {
    fn render(&self) -> String {
        format!(
            "---\nname: {}\ndescription: {}\n---\n\n{}\n",
            self.name, self.description, self.body
        )
    }
}

const ORCHESTRATOR_SKILLS: &[OrchestratorSkill] = &[
    OrchestratorSkill {
        slug: "rudder-edit-dag",
        name: "rudder-edit-dag",
        description: "Use when maintaining Rudder's task DAG in RUDDER.md or approving the plan.",
        body: "Before approval, edit RUDDER.md outside the generated block. Keep exactly one full RUDDER_PLAN_TASKS_START / RUDDER_PLAN_TASKS_END block containing the complete task DAG. When the user explicitly approves the plan, write RUDDER_APPROVE_PLAN on its own line in RUDDER.md while keeping the plan block. After approval, do not rewrite the plan block to control running work; use RUDDER_ADD_TASK or RUDDER_REPLAN markers instead.",
    },
    OrchestratorSkill {
        slug: "rudder-model",
        name: "rudder-model",
        description: "Use when the user asks to change the default Claude or Codex model or effort.",
        body: "Write one control line to RUDDER.md: RUDDER_MODEL <provider> <model> [effort]. Provider is claude, codex or antigravity. Effort is optional and may be low, medium, high, xhigh, or max. Rudder consumes the marker and updates the dashboard defaults.",
    },
    OrchestratorSkill {
        slug: "rudder-main",
        name: "rudder-main",
        description: "Use when the user wants a main-checkout agent instead of a DAG worker.",
        body: "Write one control line to RUDDER.md: RUDDER_MAIN <optional prompt>. Leave the prompt empty to start the default main agent bootstrap. Rudder consumes the marker and starts a main-checkout agent.",
    },
    OrchestratorSkill {
        slug: "rudder-goal",
        name: "rudder-goal",
        description: "Use when the user asks to set or forward a /goal to the selected agent.",
        body: "Write one control line to RUDDER.md: RUDDER_GOAL <goal text>. Rudder consumes the marker and forwards /goal to the focused agent.",
    },
    OrchestratorSkill {
        slug: "rudder-usage",
        name: "rudder-usage",
        description: "Use when the user asks for Rudder session token usage or cost.",
        body: "Write RUDDER_USAGE on its own line in RUDDER.md. Rudder consumes the marker and shows the usage summary in the dashboard notice.",
    },
    OrchestratorSkill {
        slug: "rudder-cloud",
        name: "rudder-cloud",
        description: "Use when the user asks for Rudder Cloud login, list, migration of current agents, onload, or other cloud actions.",
        body: "Read RUDDER.md first. When the user asks to take, move, migrate, or run the CURRENT/ACTIVE AGENTS on Rudder Cloud, write RUDDER_CLOUD_MIGRATE on its own line. That action freezes every live isolated worker, snapshots its workspace/session/project environment, and resumes the fleet in one cloud workspace; do not use onload for this because onload transfers only one selected run. For login, write RUDDER_LOGIN. For other cloud actions, write RUDDER_CLOUD <args>, for example RUDDER_CLOUD list. Rudder consumes the marker and starts the corresponding Rudder Cloud command pane.",
    },
    OrchestratorSkill {
        slug: "rudder-monitor-work",
        name: "rudder-monitor-work",
        description: "Use when the user asks to monitor current Claude, Codex, or Rudder jobs and then take follow-up actions when they finish.",
        body: "Read RUDDER.md's generated Global job snapshot plus Active, Ready, and Completed local Rudder agent sections first. Active means live or waiting, Ready means completed work awaiting review or merge, and Completed is terminal history. If relevant jobs are still running or waiting, report a concise status grounded in those rows and keep monitoring by re-reading RUDDER.md; do not invent completion. Finished workers integrate automatically (rebase, project checks, merge); a row that needs you shows its conflict or check output. Use RUDDER_ADD_TASK or RUDDER_RUN for fixes. For repo-specific final steps such as push, publish, release, or deploy, start a main-checkout worker with RUDDER_MAIN <prompt> that names the exact final action. Do not run final release commands directly from the orchestrator.",
    },
    OrchestratorSkill {
        slug: "rudder-review-merge",
        name: "rudder-review-merge",
        description: "Use when the user asks to merge one finished worker by hand.",
        body: "Finished workers integrate automatically. To merge one worker by hand, write RUDDER_MERGE <node-or-run-id> on its own line in RUDDER.md.",
    },
    OrchestratorSkill {
        slug: "rudder-plan-ask",
        name: "rudder-plan-ask",
        description: "Use when the user explicitly asks to force a DAG plan, add work to the running DAG, re-plan the running DAG, force one isolated worker, or run something in the shared main checkout.",
        body: "Write RUDDER_ADD_TASK <task> to append one new task to the running DAG, RUDDER_REPLAN <direction> to structurally revise the running DAG, RUDDER_PLAN <task> to force a fresh DAG planner, RUDDER_RUN <task> to start exactly one isolated mergeable worker with no DAG (this is also what plain user input does), or RUDDER_MAIN <prompt> to start an agent in the shared main checkout, which edits the user's tree directly and has nothing to merge. Rudder consumes the marker and runs the matching action.",
    },
    OrchestratorSkill {
        slug: "rudder-worker-control",
        name: "rudder-worker-control",
        description: "Use when the user asks to control, pause, resume, re-goal, or change the model of a worker.",
        body: "Read RUDDER.md and resolve the requested scope to exact node ids (n0/n1) or run ids. For status, read the current rows without restarting work. RUDDER_INJECT <node-or-run-id> <message> sends an addressed note to a live worker; a failed send does not authorize a restart. RUDDER_STOP <node-or-run-id> pauses a worker while preserving its workspace. For authorized resumption, use RUDDER_RESUME <node-or-run-id> <claude|codex|antigravity> <model> [low|medium|high|xhigh|max|auto] [new direction], or RUDDER_REGOAL <node-or-run-id> <new goal> to resume without changing model. Keep stopped work stopped unless resuming it is authorized. For an explicitly requested pause/model change, STOP then RESUME each named worker. RUDDER_MERGE <node-or-run-id> merges one completed worker. Never target the orchestrator with these controls.",
    },
    OrchestratorSkill {
        slug: "rudder-help",
        name: "rudder-help",
        description: "Use when the user asks what Rudder dashboard commands or orchestrator skills are available.",
        body: "Write RUDDER_HELP on its own line in RUDDER.md. Rudder consumes the marker and shows a short dashboard command hint.",
    },
];

pub(crate) fn can_resume_agent(run: &AgentRun) -> bool {
    match run.backend {
        Backend::Claude | Backend::Codex | Backend::Opencode | Backend::Antigravity => {
            run.session_id.is_some()
        }
    }
}

/// A pane-less agent row whose saved backend conversation can be reopened here.
/// Migrated rows never reopen locally: the live conversation belongs to the
/// cloud workspace now, and `claude --resume` here would run a second,
/// diverging copy of the same session.
pub(crate) fn conversation_can_reopen(run: &AgentRun) -> bool {
    run.terminal.is_none()
        && !run.plain_process
        && !run.is_orchestrator()
        && run.status != AgentStatus::Migrated
        && can_resume_agent(run)
}

/// Wire a reopened conversation's launch with `wire` and give it `prompt` as
/// its next turn. The prompt goes last, after `--`, so text that starts with
/// "-" (a list) is the prompt and not a flag. The managed Claude profile reads
/// its first prompt while it is wired, so there it goes in first.
pub(crate) fn wire_with_launch_prompt(
    command: &mut TerminalCommand,
    prompt: Option<&str>,
    profile: Option<&str>,
    wire: impl FnOnce(&mut TerminalCommand) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let sdk = profile == Some("claude-sdk");
    if let Some(prompt) = prompt.filter(|_| sdk) {
        command.args.push(prompt.to_string());
        command.env.push(("RUDDER_AGENT_INITIAL_PROMPT".to_string(), prompt.to_string()));
    }
    wire(command)?;
    if let Some(prompt) = prompt.filter(|_| !sdk) {
        command.args.push("--".to_string());
        command.args.push(prompt.to_string());
    }
    Ok(())
}

pub(crate) fn claude_resume_command(run: &AgentRun, session_id: &str) -> TerminalCommand {
    claude_session_command(run, "--resume", session_id)
}

/// A new, empty conversation `session_id` for the agent, with the tool
/// policy it resumes with: its chat's first message was edited (chat_edit.rs).
pub(crate) fn claude_new_session_command(run: &AgentRun, session_id: &str) -> TerminalCommand {
    claude_session_command(run, "--session-id", session_id)
}

fn claude_session_command(run: &AgentRun, session_flag: &str, session_id: &str) -> TerminalCommand {
    // A saved conversation does not replace the launch-time tool policy.
    // Historical planners/reviewers keep their original restrictions on resume.
    let mut args = match run.mode {
        AgentMode::Plan => vec![
            "--permission-mode".to_string(),
            "plan".to_string(),
            "--allowedTools".to_string(),
            CLAUDE_PLAN_FRONTEND_TOOLS.to_string(),
        ],
        AgentMode::GamAdversarial => vec![
            "--permission-mode".to_string(),
            "bypassPermissions".to_string(),
            "--allowedTools".to_string(),
            GAM_ADVERSARIAL_CLAUDE_TOOLS.to_string(),
            "--disallowedTools".to_string(),
            GAM_ADVERSARIAL_CLAUDE_DENIED.to_string(),
        ],
        _ => vec![
            "--permission-mode".to_string(),
            "bypassPermissions".to_string(),
        ],
    };
    if !run.model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(run.model.clone());
    }
    if let Some(effort) = run.effort {
        args.push("--effort".to_string());
        args.push(effort.as_str().to_string());
    }
    args.push(session_flag.to_string());
    args.push(session_id.to_string());
    claude_command(args).with_env("CLAUDE_CODE_NO_FLICKER", "0")
}

/// BRANCH a Claude chat: resume the source session but `--fork-session` so the
/// continuation gets a NEW session id and the original conversation is left
/// exactly where it was. The forked pane opens interactive with the full prior
/// context; the user types the new direction as its next turn — or `prompt`
/// supplies it (a handoff carries the next step with it).
pub(crate) fn claude_fork_command(
    model: &str,
    effort: Option<EffortLevel>,
    session_id: &str,
    prompt: Option<&str>,
) -> TerminalCommand {
    let mut args: Vec<String> = vec![
        "--permission-mode".to_string(),
        "bypassPermissions".to_string(),
    ];
    if !model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    if let Some(effort) = effort {
        args.push("--effort".to_string());
        args.push(effort.as_str().to_string());
    }
    args.push("--resume".to_string());
    args.push(session_id.to_string());
    args.push("--fork-session".to_string());
    // Claude takes the first turn as a positional prompt and still opens interactive.
    if let Some(prompt) = prompt.map(str::trim).filter(|value| !value.is_empty()) {
        args.push(prompt.to_string());
    }
    claude_command(args).with_env("CLAUDE_CODE_NO_FLICKER", "0").with_env("RUDDER_EXECUTION_PROFILE", "native")
}

/// BRANCH a Codex chat: `codex fork <session-id>` copies the conversation into a
/// brand-new session (the original stays untouched) and opens it interactive.
/// Same worker flags as `codex_resume_command`'s Execute arm — a branched run is
/// always a worker, never a planner.
pub(crate) fn codex_fork_command(
    model: &str,
    effort: Option<EffortLevel>,
    session_id: &str,
    prompt: Option<&str>,
) -> TerminalCommand {
    let mut args = vec![
        "--no-alt-screen".to_string(),
        "--enable".to_string(),
        "goals".to_string(),
        "--dangerously-bypass-approvals-and-sandbox".to_string(),
    ];
    push_codex_resume_cwd_current(&mut args);
    push_codex_worker_config_overrides(&mut args, effort);
    if !model.trim().is_empty() {
        args.push("-m".to_string());
        args.push(live_codex_model(model).to_string());
    }
    args.push("fork".to_string());
    args.push(session_id.to_string());
    // `codex fork [SESSION_ID] [PROMPT]` — the optional prompt starts the session.
    if let Some(prompt) = prompt.map(str::trim).filter(|value| !value.is_empty()) {
        args.push(prompt.to_string());
    }
    TerminalCommand::with_args(codex_program(), args)
}

pub(crate) fn codex_resume_command(run: &AgentRun, session_id: &str) -> TerminalCommand {
    let mut args = Vec::new();
    push_codex_resume_cwd_current(&mut args);
    match run.mode {
        AgentMode::Execute | AgentMode::ReviewAll | AgentMode::Main | AgentMode::OneOff => {
            args.push("--no-alt-screen".to_string());
            args.push("--enable".to_string());
            args.push("goals".to_string());
            args.push("--dangerously-bypass-approvals-and-sandbox".to_string());
            push_codex_worker_config_overrides(&mut args, run.effort);
        }
        AgentMode::RudderPlan if run.interactive_orchestrator => {
            // A live conductor must be able to update RUDDER.md/RUDDER_SHARED.md.
            // The prompt contract forbids product-file edits.
            push_codex_interactive_orchestrator_args(&mut args, run.effort);
        }
        // The gam reviewer resumes exactly as it launched: read-only, no
        // approvals, so a resumed pane cannot quietly gain write access.
        AgentMode::GamAdversarial | AgentMode::Plan | AgentMode::RudderPlan => {
            args.push("--no-alt-screen".to_string());
            args.push("--enable".to_string());
            args.push("goals".to_string());
            args.push("--sandbox".to_string());
            args.push("read-only".to_string());
            args.push("--ask-for-approval".to_string());
            args.push("never".to_string());
            args.push("--search".to_string());
            push_codex_planner_config_overrides(&mut args, run.effort);
        }
    }
    if !run.model.trim().is_empty() {
        args.push("-m".to_string());
        args.push(live_codex_model(&run.model).to_string());
    }
    args.push("resume".to_string());
    args.push(session_id.to_string());
    TerminalCommand::with_args(codex_program(), args)
}

/// Build the REFINE follow-up command for the orchestrator: RESUME the planner's
/// existing session so it remembers the prior plan + reasoning, and send only the
/// slim feedback prompt (the system prompt is already in the session). Claude:
/// `--resume <sid>`; Codex: `exec resume <sid>`. Same JSON streaming + read-only
/// tool allowlist as the first turn, so plan_stream.rs keeps rendering the live
/// transcript and the revised RUDDER_PLAN_TASKS block parses the same way.
pub(crate) fn rudder_plan_refine_command(
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    feedback_prompt: &str,
    session_id: &str,
) -> TerminalCommand {
    match backend {
        Backend::Claude => {
            // Resume the same decomposer session with the slim feedback. Same read-only
            // streaming profile as the first turn, so plan_stream keeps rendering live and
            // the revised RUDDER_PLAN_TASKS block parses the same way.
            let mut args = vec![
                "-p".to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--include-partial-messages".to_string(),
                "--verbose".to_string(),
                "--permission-mode".to_string(),
                "default".to_string(),
                "--tools".to_string(),
                CLAUDE_DECOMPOSER_TOOLS.to_string(),
                "--allowedTools".to_string(),
                CLAUDE_DECOMPOSER_TOOLS.to_string(),
                "--disallowedTools".to_string(),
                CLAUDE_DECOMPOSER_DISALLOWED.to_string(),
            ];
            if !model.trim().is_empty() {
                args.push("--model".to_string());
                args.push(model.to_string());
            }
            if let Some(effort) = effort {
                args.push("--effort".to_string());
                args.push(effort.as_str().to_string());
            }
            args.push("--resume".to_string());
            args.push(session_id.to_string());
            args.push(feedback_prompt.to_string());
            claude_command(args)
                .with_env("CLAUDE_CODE_NO_FLICKER", "0")
        }
        Backend::Codex => {
            // `codex exec resume [OPTIONS] <SESSION_ID> [PROMPT]`. No --sandbox here:
            // it inherits the read-only sandbox from the resumed session.
            let mut args = vec![
                "exec".to_string(),
                "resume".to_string(),
                "--json".to_string(),
            ];
            push_codex_planner_config_overrides(&mut args, effort);
            if !model.trim().is_empty() {
                args.push("-m".to_string());
                args.push(live_codex_model(model).to_string());
            }
            args.push(session_id.to_string());
            args.push(feedback_prompt.to_string());
            TerminalCommand::with_args(codex_program(), args)
        }
        // opencode resumes the planner session in its TUI and takes the feedback as
        // the next turn; there is no headless streaming mode to parse, so the
        // revised plan block is read out of the pane exactly like the first turn.
        Backend::Opencode => {
            let mut args = vec!["--session".to_string(), session_id.to_string()];
            push_opencode_model(&mut args, model);
            opencode_tui(args, model, effort, Some(OpencodeFirstMessage { session: Some(session_id), text: feedback_prompt }))
        }
        // Antigravity resumes the planner conversation in its TUI, in plan
        // mode, with the feedback as the next turn; the revised block is read
        // out of the pane like the first turn's.
        Backend::Antigravity => {
            let mut args = antigravity_mode_args(AgentMode::RudderPlan, false);
            push_antigravity_model(&mut args, model);
            args.push("--conversation".to_string());
            args.push(session_id.to_string());
            push_antigravity_prompt(&mut args, Some(feedback_prompt));
            TerminalCommand::with_args(antigravity_program(), args)
        }
    }
}

pub(crate) fn agent_command(
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    task: &str,
    mode: AgentMode,
    session_id: Option<&str>,
) -> TerminalCommand {
    agent_command_with_orchestrator_mode(
        backend,
        model,
        effort,
        task,
        mode,
        session_id,
        interactive_orchestrator(),
    )
}

pub(crate) fn agent_command_with_orchestrator_mode(
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    task: &str,
    mode: AgentMode,
    session_id: Option<&str>,
    orchestrator_interactive: bool,
) -> TerminalCommand {
    build_agent_command(
        backend,
        model,
        effort,
        task,
        mode,
        session_id,
        orchestrator_interactive,
        false,
    )
}

/// The `/swarm` orchestrator: the same launch as a `/plan` orchestrator, with the
/// swarm's prompts (competing experiments, one scorer, nothing merges).
pub(crate) fn swarm_orchestrator_command(
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    task: &str,
    session_id: Option<&str>,
    orchestrator_interactive: bool,
) -> TerminalCommand {
    build_agent_command(
        backend,
        model,
        effort,
        task,
        AgentMode::RudderPlan,
        session_id,
        orchestrator_interactive,
        true,
    )
}

/// An agent's first prompt: `task` in Rudder's framing for `mode`. Editing a
/// chat's first message starts it over with this too (chat_edit.rs).
pub(crate) fn launch_prompt(
    backend: Backend,
    task: &str,
    mode: AgentMode,
    orchestrator_interactive: bool,
    swarm: bool,
) -> Option<String> {
    match mode {
        AgentMode::Execute => Some(execution_prompt(task)),
        AgentMode::Plan => Some(plan_prompt(task)),
        AgentMode::RudderPlan if orchestrator_interactive && backend == Backend::Claude => {
            Some(if swarm {
                swarm_orchestrator_prompt(task)
            } else {
                rudder_orchestrator_prompt(task)
            })
        }
        AgentMode::RudderPlan if orchestrator_interactive && backend == Backend::Codex => {
            Some(if swarm {
                codex_swarm_orchestrator_prompt(task)
            } else {
                codex_orchestrator_prompt(task)
            })
        }
        AgentMode::RudderPlan if orchestrator_interactive && backend == Backend::Antigravity => {
            Some(if swarm {
                antigravity_swarm_orchestrator_prompt(task)
            } else {
                antigravity_orchestrator_prompt(task)
            })
        }
        AgentMode::RudderPlan if swarm => Some(swarm_plan_prompt(task)),
        AgentMode::RudderPlan => Some(rudder_plan_prompt(task)),
        AgentMode::ReviewAll => Some(task.to_string()),
        AgentMode::Main => {
            if task.trim().is_empty() {
                None
            } else if all_agents_dashboard() {
                Some(all_agents_task_prompt(task))
            } else {
                Some(main_task_prompt(task))
            }
        }
        AgentMode::OneOff => Some(oneoff_prompt(task)),
        // For the gam reviewer the "task" IS the review packet Rudder assembled.
        AgentMode::GamAdversarial => Some(task.to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_agent_command(
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    task: &str,
    mode: AgentMode,
    session_id: Option<&str>,
    orchestrator_interactive: bool,
    swarm: bool,
) -> TerminalCommand {
    let prompt = launch_prompt(backend, task, mode, orchestrator_interactive, swarm);
    match backend {
        Backend::Claude => {
            let mut args = match mode {
                AgentMode::Execute | AgentMode::ReviewAll | AgentMode::Main | AgentMode::OneOff => {
                    vec![
                        "--permission-mode".to_string(),
                        "bypassPermissions".to_string(),
                    ]
                }
                // The orchestrator is a read-only DECOMPOSER, not a Claude plan-mode
                // session. Plan mode was tried (1.16.0) and reverted: it is SLOWER (an
                // extra ToolSearch/ExitPlanMode round-trip + a plan-file write) and HIDES
                // the plan (written to the plan file, not streamed), so the pane showed
                // only tool activity with no live thinking. The decomposer instead runs
                // read-only by tool allowlist (inspection only; Edit/Write/Bash blocked),
                // permission-mode default so reads auto-run, and STREAMS its reasoning +
                // the RUDDER_PLAN_TASKS block as assistant text — fast and visible live.
                // INTERACTIVE orchestrator (opt-in): a normal Claude Code PTY the user
                // converses with, with the orchestrator system prompt. It writes its DAG to
                // the orchestrator plan file (which Rudder renders above), so no -p/stream.
                AgentMode::RudderPlan if orchestrator_interactive => vec![
                    "--permission-mode".to_string(),
                    "default".to_string(),
                    // Auto-approve read tools + Edit/Write (the prompt restricts writes to
                    // the orchestrator plan file) so planning never stalls on a prompt.
                    "--allowedTools".to_string(),
                    "Read,Grep,Glob,LS,WebSearch,WebFetch,Bash,Edit,Write".to_string(),
                    "--append-system-prompt".to_string(),
                    if swarm {
                        swarm_orchestrator_system_prompt()
                    } else {
                        orchestrator_system_prompt()
                    },
                    "--name".to_string(),
                    if swarm { "rudder-swarm" } else { "rudder-orchestrator" }.to_string(),
                ],
                AgentMode::RudderPlan => vec![
                    // Print mode: run non-interactively so Rudder parses the plan and
                    // the process exits. NOT the interactive Claude Code TUI.
                    "-p".to_string(),
                    // Stream the event log as JSONL so the orchestrator pane can show
                    // the model thinking + inspecting files + writing the plan live
                    // (plain -p hides thinking, leaving a silent gap). plan_stream.rs
                    // parses these events into a transcript and reconstructs the text.
                    "--output-format".to_string(),
                    "stream-json".to_string(),
                    "--include-partial-messages".to_string(),
                    "--verbose".to_string(),
                    "--permission-mode".to_string(),
                    "default".to_string(),
                    "--tools".to_string(),
                    CLAUDE_DECOMPOSER_TOOLS.to_string(),
                    "--allowedTools".to_string(),
                    CLAUDE_DECOMPOSER_TOOLS.to_string(),
                    "--disallowedTools".to_string(),
                    CLAUDE_DECOMPOSER_DISALLOWED.to_string(),
                ],
                // The standalone `/plan` command: a read-only Claude plan-mode session,
                // with the research tools pre-approved so it never stops on a prompt.
                AgentMode::Plan => vec![
                    "--permission-mode".to_string(),
                    "plan".to_string(),
                    "--allowedTools".to_string(),
                    CLAUDE_PLAN_FRONTEND_TOOLS.to_string(),
                    "--name".to_string(),
                    format!("plan:{}", short_task(task)),
                ],
                // The gam adversarial reviewer: read-only by TOOL POLICY, and
                // it must NEVER be able to raise a prompt.
                //
                // This ran under `--permission-mode default`, which asks for
                // approval on anything outside the allowlist. Nobody is there to
                // answer: the reviewer is a background half of a pair, so the
                // first time it reached for a tool it did not have -- Bash to
                // check a claim, or any of the MCP tools its own context gets
                // handed -- it stopped dead on an invisible prompt and the pair
                // hung forever with the row still reading "running". Observed
                // live: 27 minutes, no output, no tool calls, 0% CPU.
                //
                // bypassPermissions removes the prompt; the read-only guarantee
                // moves entirely onto the tool policy, which is named twice so a
                // permissive allowlist can never quietly re-admit a writer.
                AgentMode::GamAdversarial => vec![
                    "--permission-mode".to_string(),
                    "bypassPermissions".to_string(),
                    "--allowedTools".to_string(),
                    GAM_ADVERSARIAL_CLAUDE_TOOLS.to_string(),
                    "--disallowedTools".to_string(),
                    GAM_ADVERSARIAL_CLAUDE_DENIED.to_string(),
                ],
            };
            if !model.trim().is_empty() {
                args.push("--model".to_string());
                args.push(model.to_string());
            }
            if let Some(effort) = effort {
                args.push("--effort".to_string());
                args.push(effort.as_str().to_string());
            }
            // Pass the session id for every mode including RudderPlan: the planner
            // now persists a resumable session so a refinement can `--resume` it as
            // a follow-up turn (the model remembers the prior plan) instead of
            // re-planning from scratch. See rudder_plan_refine_command.
            if let Some(sid) = session_id {
                args.push("--session-id".to_string());
                args.push(sid.to_string());
            }
            let initial_prompt = prompt.clone().unwrap_or_default();
            if let Some(prompt) = prompt {
                args.push(prompt);
            }
            claude_command(args)
                .with_env("CLAUDE_CODE_NO_FLICKER", "0")
                .with_env("RUDDER_AGENT_INITIAL_PROMPT", initial_prompt)
        }
        Backend::Codex => {
            // Interactive orchestrators use the normal Codex TUI and write their plan
            // into RUDDER.md, just like the Claude conductor. Headless helper planners
            // still use `codex exec --json` below so Rudder can parse their output.
            if mode == AgentMode::RudderPlan && orchestrator_interactive {
                let mut args = Vec::new();
                push_codex_interactive_orchestrator_args(&mut args, effort);
                if !model.trim().is_empty() {
                    args.push("-m".to_string());
                    args.push(live_codex_model(model).to_string());
                }
                if let Some(prompt) = prompt {
                    args.push(prompt);
                }
                return TerminalCommand::with_args(codex_program(), args);
            }
            if mode == AgentMode::RudderPlan {
                let mut args = vec![
                    "exec".to_string(),
                    // Emit events as JSONL so plan_stream.rs can render a live
                    // transcript and capture the thread id (for `exec resume`).
                    "--json".to_string(),
                    "--sandbox".to_string(),
                    "read-only".to_string(),
                ];
                push_codex_planner_config_overrides(&mut args, effort);
                if !model.trim().is_empty() {
                    args.push("-m".to_string());
                    args.push(live_codex_model(model).to_string());
                }
                if let Some(prompt) = prompt {
                    args.push(prompt);
                }
                return TerminalCommand::with_args(codex_program(), args);
            }
            let mut args = vec!["--no-alt-screen".to_string()];
            args.push("--enable".to_string());
            args.push("goals".to_string());
            match mode {
                AgentMode::Execute | AgentMode::ReviewAll | AgentMode::Main | AgentMode::OneOff => {
                    args.push("--dangerously-bypass-approvals-and-sandbox".to_string());
                }
                // The reviewer runs under Codex's own filesystem sandbox: it may
                // run commands and read anything, but writes are refused by the
                // runtime, not by prompt discipline alone.
                AgentMode::GamAdversarial => {
                    args.push("--sandbox".to_string());
                    args.push("read-only".to_string());
                    args.push("--ask-for-approval".to_string());
                    args.push("never".to_string());
                }
                AgentMode::Plan | AgentMode::RudderPlan => {
                    args.push("--sandbox".to_string());
                    args.push("read-only".to_string());
                    args.push("--ask-for-approval".to_string());
                    args.push("never".to_string());
                    args.push("--search".to_string());
                }
            }
            match mode {
                AgentMode::Execute | AgentMode::ReviewAll | AgentMode::Main | AgentMode::OneOff => {
                    push_codex_worker_config_overrides(&mut args, effort);
                }
                AgentMode::GamAdversarial | AgentMode::Plan | AgentMode::RudderPlan => {
                    push_codex_planner_config_overrides(&mut args, effort);
                }
            }
            if !model.trim().is_empty() {
                args.push("-m".to_string());
                args.push(live_codex_model(model).to_string());
            }
            // Every mode gets its prompt as an arg.
            {
                if let Some(prompt) = prompt {
                    args.push(prompt);
                }
            }
            TerminalCommand::with_args(codex_program(), args)
        }
        Backend::Opencode => opencode_command(model, effort, prompt.as_deref(), mode),
        Backend::Antigravity => {
            let mut args = antigravity_mode_args(mode, orchestrator_interactive);
            push_antigravity_model(&mut args, model);
            push_antigravity_prompt(&mut args, prompt.as_deref());
            TerminalCommand::with_args(antigravity_program(), args)
        }
    }
}

/// The flags every Antigravity launch carries for `mode`: its permissions and
/// how it takes a message typed while it works.
///
/// agy's default `Queue` holds a message typed mid-turn until the whole turn
/// ends, subagents and background tasks included: a follow-up typed 5 s into
/// a Gemini 4 Neon turn reached the model 51 s later. `send-immediately` joins
/// it to the current turn after the step in flight (5.6 s in the same run),
/// the way Claude and Codex read a message typed while they work.
/// `--settings` applies to this session only and never writes the user's
/// settings.json.
///
/// Workers, main agents and the interactive conductor run with
/// `--dangerously-skip-permissions`, the same unattended footing as Claude's
/// `bypassPermissions` and Codex's bypass flag (the conductor's prompt
/// contract limits it to RUDDER.md). Rules the user wrote under
/// `permissions.ask` or `permissions.deny` in Antigravity's settings still
/// apply, and an `ask` still shows its prompt, which the dashboard flags.
///
/// Planners run in Antigravity's own plan mode (`--mode plan`), which plans
/// before it edits. Antigravity has no read-only sandbox, so it is never the
/// gam reviewer (main.rs refuses that pairing); the arm below only keeps the
/// match whole.
pub(crate) fn antigravity_mode_args(mode: AgentMode, orchestrator_interactive: bool) -> Vec<String> {
    let mut args = match mode {
        AgentMode::Execute | AgentMode::ReviewAll | AgentMode::Main | AgentMode::OneOff => {
            vec!["--dangerously-skip-permissions".to_string()]
        }
        AgentMode::RudderPlan if orchestrator_interactive => {
            vec!["--dangerously-skip-permissions".to_string()]
        }
        AgentMode::RudderPlan | AgentMode::Plan | AgentMode::GamAdversarial => {
            vec!["--mode".to_string(), "plan".to_string()]
        }
    };
    args.push("--settings".to_string());
    args.push(r#"{"queuedMessages":"send-immediately"}"#.to_string());
    args
}

/// `--model` when set: an empty model means the model chosen in
/// Antigravity's own `/model`, a real choice. Never `--effort`: agy lists a
/// slug per effort ("gemini-3.8-flash-high") and refuses `--effort` for a
/// model that takes none, so an effort carried from another harness would
/// fail the launch.
fn push_antigravity_model(args: &mut Vec<String>, model: &str) {
    let model = model.trim();
    if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
}

/// The first turn: `-i` (`--prompt-interactive`) runs it and keeps the
/// session open, which is what a pane needs. `-p` would print and exit.
fn push_antigravity_prompt(args: &mut Vec<String>, prompt: Option<&str>) {
    if let Some(prompt) = prompt.map(str::trim).filter(|value| !value.is_empty()) {
        args.push("-i".to_string());
        args.push(prompt.to_string());
    }
}

/// A plan-mode Antigravity planner running `prompt` as its first turn.
pub(crate) fn antigravity_planner_command(model: &str, prompt: &str) -> TerminalCommand {
    let mut args = antigravity_mode_args(AgentMode::RudderPlan, false);
    push_antigravity_model(&mut args, model);
    push_antigravity_prompt(&mut args, Some(prompt));
    TerminalCommand::with_args(antigravity_program(), args)
}

/// Continue an Antigravity conversation in place with its launch-time
/// permission footing.
pub(crate) fn antigravity_resume_command(run: &AgentRun, session_id: &str) -> TerminalCommand {
    let mut args = antigravity_mode_args(run.mode, run.interactive_orchestrator);
    push_antigravity_model(&mut args, &run.model);
    args.push("--conversation".to_string());
    args.push(session_id.to_string());
    TerminalCommand::with_args(antigravity_program(), args)
}

/// Continue an Antigravity conversation with `prompt` as its next turn. agy
/// drops what is typed into its pane while it starts, so the turn goes in as
/// `-i`, which agy sends into the reopened conversation.
pub(crate) fn antigravity_continue_command(run: &AgentRun, session_id: &str, prompt: &str) -> TerminalCommand {
    let mut command = antigravity_resume_command(run, session_id);
    push_antigravity_prompt(&mut command.args, Some(prompt));
    command
}

/// Start a fresh Antigravity conversation with `run`'s launch-time permission
/// footing and `prompt` as its first turn.
pub(crate) fn antigravity_fresh_command(run: &AgentRun, prompt: &str) -> TerminalCommand {
    let mut args = antigravity_mode_args(run.mode, run.interactive_orchestrator);
    push_antigravity_model(&mut args, &run.model);
    push_antigravity_prompt(&mut args, Some(prompt));
    TerminalCommand::with_args(antigravity_program(), args)
}

/// Open an already-forked Antigravity conversation as a worker, with `prompt`
/// as its next turn when given.
pub(crate) fn antigravity_fork_command(
    model: &str,
    effort: Option<EffortLevel>,
    forked_id: &str,
    prompt: Option<&str>,
) -> TerminalCommand {
    let _ = effort;
    let mut args = antigravity_mode_args(AgentMode::Execute, false);
    push_antigravity_model(&mut args, model);
    args.push("--conversation".to_string());
    args.push(forked_id.to_string());
    push_antigravity_prompt(&mut args, prompt);
    TerminalCommand::with_args(antigravity_program(), args)
}

#[allow(dead_code)]
pub(crate) const ANTIGRAVITY_NO_FORK: &str =
    "Antigravity can't copy a chat into a new agent; type /fork in the agent's pane";

/// FORK a chat into a new session that opens interactive, with `prompt` as
/// its next turn when given. The source conversation is left untouched.
pub(crate) fn fork_command(
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    session_id: &str,
    prompt: Option<&str>,
) -> std::result::Result<TerminalCommand, String> {
    match backend {
        Backend::Claude => Ok(claude_fork_command(model, effort, session_id, prompt)),
        Backend::Codex => Ok(codex_fork_command(model, effort, session_id, prompt)),
        Backend::Opencode => Ok(opencode_fork_command(model, effort, session_id, prompt)),
        Backend::Antigravity => {
            let forked_id = crate::antigravity::fork_antigravity_session(session_id, None)?;
            Ok(antigravity_fork_command(model, effort, &forked_id, prompt))
        }
    }
}

/// The Antigravity executable: the `agy` on PATH. RUDDER_AGY_BIN only points
/// tests at a fake. A missing `agy` fails the launch with its install command
/// (`require_agent_program` in pty_terminal.rs).
pub(crate) fn antigravity_program() -> String {
    env::var("RUDDER_AGY_BIN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "agy".to_string())
}

/// Every opencode launch has the same shape: the interactive TUI, optionally
/// auto-approving, with the first turn passed as `--prompt`.
///
/// opencode has no headless streaming mode Rudder can parse (no `claude -p
/// --output-format stream-json`, no `codex exec --json`), so planner modes run the
/// same TUI and Rudder reads their RUDDER_PLAN_TASKS block out of the pane text,
/// the same path the interactive orchestrator already uses. Planners are launched
/// without `--auto` and follow OpenCode's own permission config (1.19.5 asks for
/// nothing by default).
pub(crate) fn opencode_command(
    model: &str,
    effort: Option<EffortLevel>,
    prompt: Option<&str>,
    mode: AgentMode,
) -> TerminalCommand {
    let mut args: Vec<String> = Vec::new();
    if matches!(
        mode,
        AgentMode::Execute | AgentMode::ReviewAll | AgentMode::Main | AgentMode::OneOff
    ) {
        args.push("--auto".to_string());
    }
    push_opencode_model(&mut args, model);
    if let Some(prompt) = prompt.map(str::trim).filter(|value| !value.is_empty()) {
        args.push("--prompt".to_string());
        args.push(prompt.to_string());
    }
    opencode_tui(args, model, effort, None)
}

/// opencode names models `provider/model`. An empty model means "whatever opencode
/// is configured to use", which is a legitimate choice, so it is simply omitted.
fn push_opencode_model(args: &mut Vec<String>, model: &str) {
    let model = model.trim();
    if !model.is_empty() {
        args.push("-m".to_string());
        args.push(model.to_string());
    }
}

/// A first message for an OpenCode TUI that opens an existing session, which
/// ignores `--prompt` (OpenCode 1.19): into `session`, or without one into
/// the session the launch creates (a `--fork`).
pub(crate) struct OpencodeFirstMessage<'a> {
    pub(crate) session: Option<&'a str>,
    pub(crate) text: &'a str,
}

/// An OpenCode TUI on `model` at `effort`.
///
/// Both an effort and a first message go through Rudder's plugin
/// (opencode_plugin.mjs), loaded by OPENCODE_CONFIG_CONTENT, which OpenCode
/// merges over the user's config, from where the dashboard installs it at
/// start. A worker's own OPENCODE_CONFIG loads the plugin too (signals.rs);
/// it runs once.
///
/// - An effort is the model's variant of that name (`opencode models
///   --verbose` lists each model's; models.rs cached_model_efforts). The TUI
///   has no flag for one and sends the variant it last used with the model in
///   any session, whatever the config says (measured on 1.19.5), so the
///   plugin sets the run's on every message on the run's model.
/// - A first message into a session the TUI opens (it ignores `--prompt`
///   then) is sent by the plugin, on the build agent, Rudder's agents' own.
///
/// src/opencode.ts builds the same environment for CLI-started panes.
fn opencode_tui(
    args: Vec<String>,
    model: &str,
    effort: Option<EffortLevel>,
    first: Option<OpencodeFirstMessage>,
) -> TerminalCommand {
    let model = model.trim();
    let mut command = TerminalCommand::with_args(opencode_program(), args);
    let effort = effort.filter(|_| !model.is_empty());
    let first = first.filter(|first| !first.text.trim().is_empty());
    if effort.is_none() && first.is_none() {
        return command;
    }
    let Some(plugin) = signals::opencode_plugin_path() else {
        return command;
    };
    command = command.with_env(
        "OPENCODE_CONFIG_CONTENT",
        serde_json::json!({ "plugin": [plugin.display().to_string()] }).to_string(),
    );
    if !model.is_empty() {
        command = command.with_env("RUDDER_OPENCODE_MODEL", model);
    }
    if let Some(effort) = effort {
        command = command.with_env("RUDDER_OPENCODE_VARIANT", effort.as_str());
    }
    if let Some(first) = first {
        command = command
            .with_env("RUDDER_OPENCODE_PROMPT", first.text.trim())
            .with_env("RUDDER_OPENCODE_AGENT", "build");
        if let Some(session) = first.session {
            command = command.with_env("RUDDER_OPENCODE_SESSION", session);
        }
    }
    command
}

fn opencode_resume_args(model: &str, session_id: &str) -> Vec<String> {
    let mut args = vec![
        "--auto".to_string(),
        "--session".to_string(),
        session_id.to_string(),
    ];
    push_opencode_model(&mut args, model);
    args
}

/// Continue an opencode conversation in place (same session, no fork).
pub(crate) fn opencode_resume_command(run: &AgentRun, session_id: &str) -> TerminalCommand {
    opencode_tui(opencode_resume_args(&run.model, session_id), &run.model, run.effort, None)
}

/// Continue an opencode conversation in place with a new message as its next turn.
pub(crate) fn opencode_continue_command(
    run: &AgentRun,
    session_id: &str,
    message: &str,
) -> TerminalCommand {
    opencode_tui(
        opencode_resume_args(&run.model, session_id),
        &run.model,
        run.effort,
        Some(OpencodeFirstMessage { session: Some(session_id), text: message }),
    )
}

/// BRANCH an opencode chat: `--session <id> --fork` copies the conversation into a
/// new session and leaves the original untouched, like the other two backends.
/// The first message goes to the fork through Rudder's plugin.
pub(crate) fn opencode_fork_command(
    model: &str,
    effort: Option<EffortLevel>,
    session_id: &str,
    prompt: Option<&str>,
) -> TerminalCommand {
    let mut args = vec![
        "--auto".to_string(),
        "--session".to_string(),
        session_id.to_string(),
        "--fork".to_string(),
    ];
    push_opencode_model(&mut args, model);
    let first = prompt.map(|text| OpencodeFirstMessage { session: None, text });
    opencode_tui(args, model, effort, first)
}

/// Resume an INTERACTIVE orchestrator session as the LIVE CONDUCTOR.
///
/// A structural rebase (`RUDDER_REPLAN`) runs a headless re-decompose over the
/// conductor's session, which tears down the interactive PTY the user was
/// talking to. Once the rebase lands we re-spawn the conductor here so the
/// conversation continues seamlessly. This mirrors the interactive-orchestrator
/// arm of `agent_command_with_orchestrator_mode`, but `--resume`s the existing
/// session (carrying the whole conversation plus the rebase turn) instead of
/// minting a fresh `--session-id`, and submits a short continuation prompt.
pub(crate) fn rudder_orchestrator_resume_command(
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
    session_id: &str,
    continuation: &str,
) -> TerminalCommand {
    match backend {
        Backend::Claude => {
            let mut args = vec![
                // No `-p`: stay in the interactive Claude Code TUI, resuming the session.
                "--resume".to_string(),
                session_id.to_string(),
                "--permission-mode".to_string(),
                "default".to_string(),
                "--allowedTools".to_string(),
                "Read,Grep,Glob,LS,WebSearch,WebFetch,Bash,Edit,Write".to_string(),
                "--append-system-prompt".to_string(),
                orchestrator_system_prompt(),
                "--name".to_string(),
                "rudder-orchestrator".to_string(),
            ];
            if !model.trim().is_empty() {
                args.push("--model".to_string());
                args.push(model.to_string());
            }
            if let Some(effort) = effort {
                args.push("--effort".to_string());
                args.push(effort.as_str().to_string());
            }
            if !continuation.trim().is_empty() {
                args.push(continuation.to_string());
            }
            claude_command(args)
                .with_env("CLAUDE_CODE_NO_FLICKER", "0")
        }
        Backend::Codex => {
            let mut args = Vec::new();
            push_codex_interactive_orchestrator_args(&mut args, effort);
            if !model.trim().is_empty() {
                args.push("-m".to_string());
                args.push(live_codex_model(model).to_string());
            }
            args.push("resume".to_string());
            args.push(session_id.to_string());
            if !continuation.trim().is_empty() {
                args.push(continuation.to_string());
            }
            TerminalCommand::with_args(codex_program(), args)
        }
        Backend::Opencode => {
            let mut args = vec!["--session".to_string(), session_id.to_string()];
            push_opencode_model(&mut args, model);
            opencode_tui(args, model, effort, Some(OpencodeFirstMessage { session: Some(session_id), text: continuation }))
        }
        Backend::Antigravity => {
            let mut args = antigravity_mode_args(AgentMode::RudderPlan, true);
            push_antigravity_model(&mut args, model);
            args.push("--conversation".to_string());
            args.push(session_id.to_string());
            push_antigravity_prompt(&mut args, Some(continuation));
            TerminalCommand::with_args(antigravity_program(), args)
        }
    }
}

/// Answer Codex's "Choose working directory to fork this session" prompt up front.
///
/// A forked/resumed Codex session remembers the directory it ran in, which for a
/// Rudder handoff is the MAIN checkout — while Rudder deliberately spawns it in a
/// fresh jj workspace. Left unanswered, Codex stops and asks, and picking the
/// session directory would send the agent's edits into the main checkout, outside
/// the workspace Rudder merges. Rudder always sets the cwd it means, so: current.
pub(crate) fn push_codex_resume_cwd_current(args: &mut Vec<String>) {
    args.push("-c".to_string());
    args.push("tui.resume_cwd=\"current\"".to_string());
}

pub(crate) fn push_codex_interactive_orchestrator_args(
    args: &mut Vec<String>,
    effort: Option<EffortLevel>,
) {
    args.push("--no-alt-screen".to_string());
    args.push("--enable".to_string());
    args.push("goals".to_string());
    args.push("--sandbox".to_string());
    args.push("workspace-write".to_string());
    args.push("--ask-for-approval".to_string());
    args.push("never".to_string());
    args.push("--search".to_string());
    push_codex_planner_config_overrides(args, effort);
}

/// Config every Rudder Codex CLI launch carries (acpx has no passthrough and
/// gets only the effort default). Must match
/// `CODEX_RUDDER_COMMON_CONFIG_ARGS` in `src/codex-config.ts`; a TS test compares
/// the two. Rudder workers run Codex as a child process, so they do not inherit
/// desktop-app notification hooks that expect the official signed launch chain.
/// Compaction and the output cap come from the v4 session measurement (PLAN.md
/// section 20): context ran to about 451K of a 475K window before compacting,
/// and tokens above 150K per request were 44% of all input. No update check:
/// Codex's "Update available" screen at startup stops an unattended agent.
pub(crate) const CODEX_COMMON_CONFIG: &[&str] = &[
    "notify=[]",
    "model_reasoning_summary=\"detailed\"",
    "model_auto_compact_token_limit=150000",
    "tool_output_token_limit=6000",
    "check_for_update_on_startup=false",
];

fn push_codex_common_config_overrides(args: &mut Vec<String>, effort: Option<EffortLevel>) {
    for value in CODEX_COMMON_CONFIG {
        args.push("-c".to_string());
        args.push((*value).to_string());
    }
    // Always send an effort: unset would fall through to the user's global Codex
    // config, which is how the v4 session ran every step at its highest tier.
    // Codex has no "max" tier; TS normalizes max→xhigh (normalizeEffortForBackend)
    // but this Rust path used to emit the raw value, which Codex rejects —
    // `/model codex gpt-5.5 max` launched a worker that died on startup.
    let effort = match effort.unwrap_or(DEFAULT_EFFORT) {
        EffortLevel::Max => EffortLevel::XHigh,
        effort => effort,
    };
    args.push("-c".to_string());
    args.push(format!("model_reasoning_effort=\"{}\"", effort.as_str()));
    push_codex_tool_cache_env(args);
}

/// The shared tool cache (src/tool-cache.ts, passed down by the TS launcher as
/// `RUDDER_AGENT_TOOL_ENV`) set inside Codex's shell policy. Codex builds its
/// own environment for the commands it runs, and a policy such as
/// `inherit = "core"` drops every other variable, so the PTY env alone does
/// not reach them (src/codex-config.ts `codexShellEnvConfigArgs` does the same
/// for TS launches). Claude passes its environment through unchanged.
fn push_codex_tool_cache_env(args: &mut Vec<String>) {
    let Some(vars) = env::var("RUDDER_AGENT_TOOL_ENV")
        .ok()
        .and_then(|json| serde_json::from_str::<std::collections::BTreeMap<String, String>>(&json).ok())
    else {
        return;
    };
    for (name, value) in vars {
        let valid = name.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !valid {
            continue;
        }
        // A JSON string is a valid TOML basic string.
        let value = serde_json::to_string(&value).unwrap_or_default();
        args.push("-c".to_string());
        args.push(format!("shell_environment_policy.set.{name}={value}"));
    }
}

/// Implementation, review, and shipping agents match a direct Codex session:
/// user-installed plugins and Computer Use are available inside the already
/// unrestricted worker. Explicit true values prevent a stale global setting from
/// silently removing capabilities Rudder promises to workers.
pub(crate) fn push_codex_worker_config_overrides(
    args: &mut Vec<String>,
    effort: Option<EffortLevel>,
) {
    push_codex_common_config_overrides(args, effort);
    args.push("-c".to_string());
    args.push("features.plugins=true".to_string());
    args.push("-c".to_string());
    args.push("features.computer_use=true".to_string());
}

/// Planners and conductors remain externally side-effect-free. Filesystem
/// sandboxing alone cannot constrain a plugin or Computer Use action.
pub(crate) fn push_codex_planner_config_overrides(
    args: &mut Vec<String>,
    effort: Option<EffortLevel>,
) {
    push_codex_common_config_overrides(args, effort);
    args.push("-c".to_string());
    args.push("features.plugins=false".to_string());
    args.push("-c".to_string());
    args.push("features.computer_use=false".to_string());
}

pub(crate) fn opencode_program() -> String {
    env::var("RUDDER_OPENCODE_BIN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "opencode".to_string())
}

/// The Codex executable: the `codex` on PATH. RUDDER_CODEX_BIN only points
/// tests at a fake. A missing `codex` fails the launch with its install
/// command (`require_agent_program` in pty_terminal.rs), as a missing
/// `claude` or `opencode` does.
pub(crate) fn codex_program() -> String {
    env::var("RUDDER_CODEX_BIN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "codex".to_string())
}

/// The orchestrator runs as a normal INTERACTIVE backend PTY the user converses
/// with (real plan-mode feel + visible thinking), writing its DAG to the orchestrator plan
/// file and self-launching on the `RUDDER_APPROVE_PLAN` marker. This is now the DEFAULT
/// ("the main plan mode"); set `RUDDER_INTERACTIVE_ORCHESTRATOR=0` to opt back into the
/// headless decomposer.
pub(crate) fn interactive_orchestrator() -> bool {
    env::var("RUDDER_INTERACTIVE_ORCHESTRATOR")
        .map(|value| value.trim() != "0")
        .unwrap_or(true)
}

/// Every Claude Code launch is built here. A `kimi` or `glm` model makes it a
/// Kimi or GLM agent: the same Claude Code process, routed to OpenRouter by
/// its environment alone (`rudder_native::openrouter`). The key is attached at
/// spawn, never here, so it cannot end up in argv or a saved command.
pub(crate) fn claude_command(args: Vec<String>) -> TerminalCommand {
    let mut command = TerminalCommand::with_args(claude_program(), args);
    rudder_native::openrouter::route_claude_command(&mut command);
    command
}

/// The Claude executable. Overridable via RUDDER_CLAUDE_BIN so the end-to-end TUI
/// harness can inject a fake `claude` (deterministic stream-json, no auth/network),
/// mirroring RUDDER_CODEX_BIN.
pub(crate) fn claude_program() -> String {
    env::var("RUDDER_CLAUDE_BIN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_CLAUDE_PROGRAM.to_string())
}

#[cfg(not(test))]
const DEFAULT_CLAUDE_PROGRAM: &str = "claude";
/// Tests never start the real Claude Code, which costs money and reads the
/// user's own config: a test that does not inject a fake through
/// RUDDER_CLAUDE_BIN gets a program that cannot exist, so its launch fails.
#[cfg(test)]
pub(crate) const DEFAULT_CLAUDE_PROGRAM: &str = "rudder-tests-never-start-the-real-claude";

/// Prompt for the per-node review agent that runs in a finished node's OWN jj
/// workspace before Rudder auto-merges it. It reviews the node's working-copy
/// diff with the installed `thermonuclear` skill, fixes findings in place, then
/// stops — Rudder integrates the (now reviewed + fixed) change.
pub(crate) fn node_review_prompt(node_label: &str) -> String {
    format!(
        "Review and fix this node's work before it merges.\n\
\n\
You are the Rudder per-node review agent for: {node_label}\n\
You are running in the node's own jj workspace; its uncommitted working-copy change IS the work to review.\n\
\n\
Instructions\n\
1. Run `jj diff` to see exactly what this node changed.\n\
2. If the `thermonuclear` code-review skill/plugin is available, invoke it over that diff (use the Skill tool, or type `/thermonuclear` if your CLI exposes it as a command). If it is NOT installed, do an equivalent thorough review yourself — a missing skill is NOT an error, just review manually.\n\
3. Fix real findings directly in this working copy. Keep the change scoped to this node's task; do not expand it.\n\
4. Run the relevant tests/checks for the files you touched. If a check cannot run, say exactly why.\n\
5. Do NOT run jj/git commit/new/merge/branch commands — Rudder snapshots and integrates this change. When the review is clean, stop and say the node is reviewed.\n",
        node_label = node_label
    )
}

