#![allow(unused_imports)]
//! Model/effort tables, the model picker, and suggestion ranking.
use super::*;
use std::sync::Arc;

/// Codex's default model. gpt-5.5 retired on 2026-10-14; Codex then puts up a
/// blocking "Try new model" dialog in every pane launched on it.
pub(crate) const CODEX_DEFAULT_MODEL: &str = "gpt-6.1-sol";

/// Codex models OpenAI has retired. A saved config, a paused run or a resumed
/// session can still name one, and launching it wedges the pane on Codex's
/// upgrade dialog, so it is swapped for the current default at launch.
const RETIRED_CODEX_MODELS: &[&str] = &["gpt-5.5", "gpt-5.5-pro"];

pub(crate) fn live_codex_model(model: &str) -> &str {
    if RETIRED_CODEX_MODELS.contains(&model.trim()) {
        CODEX_DEFAULT_MODEL
    } else {
        model
    }
}

/// Antigravity's flagship and its fast model, as `agy models` names them
/// (each slug carries its effort).
pub(crate) const ANTIGRAVITY_DEFAULT_MODEL: &str = "gemini-4-neon-high";
pub(crate) const ANTIGRAVITY_FAST_MODEL: &str = "gemini-4-hydrogen-low";

pub(crate) fn default_model_for(backend: Backend) -> &'static str {
    match backend {
        Backend::Claude => "sonnet",
        Backend::Codex => CODEX_DEFAULT_MODEL,
        // opencode is a front-end for many providers and already has a configured
        // default; an empty model means "use it" rather than Rudder guessing a
        // provider the user may not even be authenticated for.
        Backend::Opencode => "",
        Backend::Antigravity => ANTIGRAVITY_DEFAULT_MODEL,
    }
}

/// The model `/fast` selects per backend.
///
/// Claude: fast mode is Opus on an accelerated API config (NOT a different or
/// smaller model, and NOT an effort change), so `/fast` selects `opus` and enables
/// the native `fastMode` settings flag — see the `/fast` handler and
/// `signals::claude_settings_json`. Effort is left untouched.
///
/// Codex: has no native fast mode, so the closest equivalent is its flagship run
/// at low reasoning effort (the effort is applied by the `/fast` handler, not here).
pub(crate) fn fast_model_for(backend: Backend) -> &'static str {
    match backend {
        Backend::Claude => "opus",
        Backend::Codex => CODEX_DEFAULT_MODEL,
        // No fast tier to select: opencode's speed is whatever model is configured.
        Backend::Opencode => "",
        // Antigravity has no fast mode either; its low-effort Hydrogen model is the fast one.
        Backend::Antigravity => ANTIGRAVITY_FAST_MODEL,
    }
}

/// Each provider's flagship: what `/gam` reviews with when you do not pick a
/// model, and what a bare provider name ("/gam claude ...") means. For Claude
/// and Codex the same models `/fast` selects, because both mean "the best this
/// provider has"; Antigravity's fast model is a smaller one.
pub(crate) fn flagship_model_for(backend: Backend) -> &'static str {
    match backend {
        Backend::Antigravity => ANTIGRAVITY_DEFAULT_MODEL,
        _ => fast_model_for(backend),
    }
}

/// Rudder's one default reasoning tier. On the measured v4 session (PLAN.md
/// section 20) every step ran the highest tier and output tokens were about
/// 74% of model time. Codex launches send it when no effort is chosen, so a
/// global `~/.codex/config.toml` tier never applies to Rudder agents silently.
pub(crate) const DEFAULT_EFFORT: EffortLevel = EffortLevel::High;

pub(crate) fn default_effort_for(backend: Backend, model: &str) -> Option<EffortLevel> {
    let options = effort_options_for(backend, model);
    if options.contains(&Some(DEFAULT_EFFORT)) {
        Some(DEFAULT_EFFORT)
    } else {
        options.into_iter().next().flatten()
    }
}

pub(crate) fn effort_label(effort: Option<EffortLevel>) -> &'static str {
    effort.map(EffortLevel::as_str).unwrap_or("auto")
}

pub(crate) fn parse_effort_arg(value: &str) -> Option<EffortLevel> {
    if value.eq_ignore_ascii_case("auto") {
        None
    } else {
        EffortLevel::parse(value)
    }
}

/// Claude Code on an OpenRouter model: a Kimi or GLM agent. It is a Claude
/// agent in every way (hooks, signals, resume, `--settings`); only its model
/// alias, its label and its process environment differ. See
/// `rudder_native::openrouter` for the routing and the model ids.
pub(crate) fn openrouter_model(
    backend: Backend,
    model: &str,
) -> Option<rudder_native::openrouter::OpenRouterModel> {
    if backend == Backend::Claude {
        rudder_native::openrouter::OpenRouterModel::parse(model)
    } else {
        None
    }
}

/// What an agent runs on, for titles and notices: `claude opus(high)`, and for
/// Claude Code on OpenRouter just `kimi` / `glm` (with an effort only when one
/// is set), so it never reads as a Claude model.
pub(crate) fn agent_model_label(
    backend: Backend,
    model: &str,
    effort: Option<EffortLevel>,
) -> String {
    match (openrouter_model(backend, model), effort) {
        (Some(routed), None) => routed.alias().to_string(),
        (Some(routed), Some(effort)) => format!("{}({})", routed.alias(), effort.as_str()),
        (None, _) => {
            // An explicit id already says the vendor: `claude fable-5-2(high)`.
            let model = match backend {
                Backend::Claude => model.strip_prefix("claude-").unwrap_or(model),
                _ => model,
            };
            // agy names one id per effort ("gemini-4-neon-low"), so its effort
            // reads where every other harness's does: `antigravity gemini-4-neon(low)`.
            if let Some((base, level)) = (backend == Backend::Antigravity && effort.is_none())
                .then(|| model.rsplit_once('-'))
                .flatten()
                .and_then(|(base, level)| EffortLevel::parse(level).map(|level| (base, level)))
            {
                return format!("{} {base}({})", backend.as_str(), level.as_str());
            }
            format!("{} {model}({})", backend.as_str(), effort_label(effort))
        }
    }
}

/// The model a run should now be labelled (and resumed) with, given the model
/// its session log last answered with. None when the launch model still
/// describes it: an alias of the same family (`opus` on `claude-opus-5-5`),
/// the same id, an OpenRouter route, or an alias Rudder cannot place.
pub(crate) fn observed_model_update(backend: Backend, current: &str, observed: &str) -> Option<String> {
    let observed = observed.trim();
    let current = current.trim();
    if observed.is_empty() || current.is_empty() || openrouter_model(backend, current).is_some() {
        return None;
    }
    match backend {
        Backend::Opencode => None,
        Backend::Codex => (observed != current && live_codex_model(current) != observed)
            .then(|| observed.to_string()),
        Backend::Antigravity => (observed != current).then(|| observed.to_string()),
        Backend::Claude => {
            if !observed.starts_with("claude-") {
                return None;
            }
            let base = current.split('[').next().unwrap_or(current);
            let same = if base.starts_with("claude-") {
                observed == base || dated_duplicate_base(observed).as_deref() == Some(base)
            } else if matches!(base, "fable" | "opus" | "sonnet" | "haiku") {
                observed.contains(base)
            } else {
                true
            };
            (!same).then(|| dated_duplicate_base(observed).unwrap_or_else(|| observed.to_string()))
        }
    }
}

/// A routed launch (Kimi, GLM, Morph) with no key for its provider is refused
/// with this one notice before any work starts. The spawn refuses it too, for
/// every path.
pub(crate) fn openrouter_key_refusal(backend: Backend, model: &str) -> Option<&'static str> {
    let provider = openrouter_model(backend, model)?.provider();
    rudder_native::openrouter::resolve_key(provider)
        .is_none()
        .then_some(provider.missing_key())
}

pub(crate) fn provider_backend(provider: &str) -> Option<Backend> {
    match provider.to_ascii_lowercase().as_str() {
        "claude" | "anthropic" => Some(Backend::Claude),
        "codex" | "openai" => Some(Backend::Codex),
        "opencode" | "oc" => Some(Backend::Opencode),
        "antigravity" | "agy" | "google" | "gemini" => Some(Backend::Antigravity),
        _ => None,
    }
}

/// Whether a bare token names a REAL model (alias or explicit id) across the
/// known tables. Unlike `backend_for_model`, which guesses a default backend
/// for anything, this refuses task words like "fix" or "refactor" so `/gam`
/// never eats the first word of someone's ask as a model id.
pub(crate) fn known_model_backend(model: &str) -> Option<Backend> {
    let query = model.trim();
    if query.is_empty() {
        return None;
    }
    for (backend, candidate, _) in fallback_model_rows() {
        if candidate.eq_ignore_ascii_case(query) {
            return Some(backend);
        }
    }
    maybe_refresh_models_dev_cache();
    // Asked on every frame of a `/gam` preview: never parse here.
    for (backend, candidate, _) in models_dev_catalog_now().rows.iter().cloned() {
        if candidate.eq_ignore_ascii_case(query) {
            return Some(backend);
        }
    }
    for (backend, candidate, _) in cached_codex_local_rows() {
        if candidate.eq_ignore_ascii_case(query) {
            return Some(backend);
        }
    }
    for model in cached_antigravity_models().unwrap_or_default() {
        if model.eq_ignore_ascii_case(query) {
            return Some(Backend::Antigravity);
        }
    }
    // Provider-qualified opencode ids ("anthropic/claude-sonnet-4-5"): a slash
    // whose head is NOT one of our provider keywords.
    if query.contains('/')
        && provider_backend(query.split('/').next().unwrap_or_default()).is_none()
    {
        return Some(Backend::Opencode);
    }
    None
}

/// `model` as `backend`'s known list spells it: an alias or id the model
/// picker offers for that backend (any case), or a Claude one with the
/// `[1m]` context suffix. `None` for anything else, so a stray word never
/// becomes a saved model.
pub(crate) fn known_model(backend: Backend, model: &str) -> Option<String> {
    let model = model.trim();
    let (base, suffix) = match model.strip_suffix("[1m]") {
        Some(base) if backend == Backend::Claude => (base, "[1m]"),
        _ => (model, ""),
    };
    if base.is_empty() {
        return None;
    }
    let choices: Vec<String> = model_suggestions_for(backend, "")
        .into_iter()
        .filter_map(|suggestion| match suggestion.action {
            SuggestionAction::ChooseModel { model: known, .. } => Some(known),
            _ => None,
        })
        .collect();
    if let Some(exact) = choices.iter().find(|known| known.eq_ignore_ascii_case(base)) {
        return Some(format!("{exact}{suffix}"));
    }
    if base.len() >= 3 && base.chars().all(|c| c.is_ascii_alphabetic()) {
        let dash_tier = format!("-{}", base.to_ascii_lowercase());
        if let Some(first) = choices
            .iter()
            .find(|known| known.to_ascii_lowercase().ends_with(&dash_tier))
        {
            return Some(format!("{first}{suffix}"));
        }
    }
    None
}

/// `/model [backend] <model> [effort]`: the backend, the model as its known
/// list spells it and the effort. Anything that is not a backend name, a
/// known model or a valid effort for it is refused with the reason, so an
/// unknown value is never saved.
pub(crate) fn parse_model_args(args: &[&str]) -> Result<(Backend, String, Option<EffortLevel>), String> {
    const USAGE: &str = "usage: /model claude|codex|opencode|antigravity <model> [effort]";
    // A choice being applied must see the whole list, so wait for the
    // models.dev parse here; the palette reads the rows without waiting.
    let _ = models_dev_catalog();
    let Some((first, rest)) = args.split_first() else {
        return Err(USAGE.to_string());
    };
    let (named, rest) = match provider_backend(first) {
        Some(backend) => (Some(backend), rest),
        None => (None, args),
    };
    let (model, effort_arg) = match rest {
        [model] => (*model, None),
        [model, effort] => (*model, Some(*effort)),
        [] => return Err(format!("usage: /model {first} <model> [effort]")),
        _ => return Err(USAGE.to_string()),
    };
    let (backend, model) = match named {
        Some(backend) => known_model(backend, model).map(|known| (backend, known)).ok_or_else(|| {
            // agy's cached list may be the reason: it could not be read.
            if backend == Backend::Antigravity {
                if let Err(reason) = cached_antigravity_models() {
                    return format!("unknown antigravity model: {model}; {reason}");
                }
            }
            format!(
                "unknown {backend} model: {model}; pick one from /model {backend}",
                backend = backend.as_str()
            )
        })?,
        None => [Backend::Claude, Backend::Codex, Backend::Opencode, Backend::Antigravity]
            .into_iter()
            .find_map(|backend| known_model(backend, model).map(|known| (backend, known)))
            .ok_or_else(|| format!("unknown model: {model}; pick one from /model"))?,
    };
    let effort = match effort_arg {
        None => default_effort_for(backend, &model),
        Some(arg) => {
            let effort = parse_effort_arg(arg);
            if effort.is_none() && !arg.eq_ignore_ascii_case("auto") {
                return Err(format!("unknown effort: {arg}"));
            }
            if !effort_options_for(backend, &model).contains(&effort) {
                return Err(format!("{model} cannot run at {arg} effort"));
            }
            effort
        }
    };
    Ok((backend, model, effort))
}

pub(crate) fn effort_options_for(backend: Backend, model: &str) -> Vec<Option<EffortLevel>> {
    // agy lists a slug per effort ("gemini-3.8-flash-high"), so its models
    // take none of their own (launch.rs push_antigravity_model).
    if backend == Backend::Antigravity {
        return vec![None];
    }
    // Claude Code's own list, kept in the catalog, names exactly the levels a
    // model takes; the picker (src/models.ts modelEfforts) reads the same list.
    if let Some(levels) = cached_model_efforts(backend, model) {
        return std::iter::once(None).chain(levels.into_iter().map(Some)).collect();
    }
    if !model_supports_reasoning(backend, model) {
        return vec![None];
    }

    let mut options = vec![
        None,
        Some(EffortLevel::Low),
        Some(EffortLevel::Medium),
        Some(EffortLevel::High),
        Some(EffortLevel::XHigh),
    ];
    if backend == Backend::Claude {
        options.push(Some(EffortLevel::Max));
    }
    options
}

pub(crate) fn effort_detail(backend: Backend, effort: Option<EffortLevel>) -> &'static str {
    match (backend, effort) {
        (Backend::Codex, None) => "Rudder default (high)",
        (_, None) => "let the agent decide",
        (_, Some(EffortLevel::Low)) => "fastest",
        (_, Some(EffortLevel::Medium)) => "balanced",
        (_, Some(EffortLevel::High)) => "deeper reasoning",
        (_, Some(EffortLevel::XHigh)) => "extended reasoning",
        (Backend::Claude | Backend::Antigravity, Some(EffortLevel::Max)) => "maximum reasoning",
        (Backend::Codex, Some(EffortLevel::Max)) => "not used",
        (Backend::Opencode, Some(EffortLevel::Max)) => "maximum reasoning",
    }
}

pub(crate) fn model_supports_reasoning(backend: Backend, model: &str) -> bool {
    if is_reasoning_alias(backend, model) {
        return true;
    }
    let heuristic = match backend {
        Backend::Claude => {
            model.contains("opus")
                || model.contains("sonnet")
                || model.contains("fable")
                || (model.starts_with("claude-") && !model.contains("3-"))
        }
        Backend::Codex => {
            is_gpt_text_model(model) || model.contains("codex") || is_o_series_model(model)
        }
        // An OpenCode model's efforts are exactly its variants
        // (cached_model_efforts); one OpenCode does not list has none.
        Backend::Opencode => false,
        // `agy --effort` applies to every model it lists.
        Backend::Antigravity => true,
    };
    // OR the heuristic with the cache rather than letting the cache override it: a
    // stale or wrong models.dev entry (`reasoning: false`) must never REMOVE the
    // High/XHigh/Max effort options from a family we know reasons. The cache can
    // still ADD reasoning for ids the heuristic doesn't recognize.
    heuristic || models_dev_catalog_now().reasoning.get(&(backend, model.to_string())).copied().unwrap_or(false)
}

pub(crate) fn is_reasoning_alias(backend: Backend, model: &str) -> bool {
    match backend {
        Backend::Claude => matches!(
            model,
            "sonnet" | "sonnet[1m]" | "opus" | "opus[1m]" | "fable" | "fable[1m]"
        ),
        Backend::Codex => {
            is_gpt_text_model(model) || model.contains("codex") || is_o_series_model(model)
        }
        Backend::Opencode | Backend::Antigravity => false,
    }
}

/// The effort levels a model's CLI lists for it: Claude Code's for a Claude
/// model or alias, as the catalog keeps them (`anthropic.models.<id>.efforts`,
/// written by src/models.ts from Claude Code's own model list), and an OpenCode
/// model's variants of those names (`opencode models --verbose`). None when
/// the CLI does not list the model.
pub(crate) fn cached_model_efforts(backend: Backend, model: &str) -> Option<Vec<EffortLevel>> {
    match backend {
        Backend::Claude => models_dev_catalog_now().claude_efforts.get(model).cloned(),
        Backend::Opencode => cached_opencode_models()
            .into_iter()
            .find(|entry| entry.id == model)
            .map(|entry| entry.efforts),
        Backend::Codex | Backend::Antigravity => None,
    }
}

pub(crate) fn collect_claude_code_efforts(data: &serde_json::Value) -> HashMap<String, Vec<EffortLevel>> {
    data.pointer("/anthropic/models")
        .and_then(serde_json::Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(id, model)| {
            let levels = model.get("efforts")?.as_array()?;
            let levels = levels
                .iter()
                .filter_map(|level| level.as_str().and_then(EffortLevel::parse))
                .collect();
            Some((id.clone(), levels))
        })
        .collect()
}

pub(crate) fn suggestions_for(app: &App) -> Vec<Suggestion> {
    // Esc dismissed the palette for exactly this input; stay hidden until the
    // user edits the draft (which makes it a different string again).
    if app.picker_dismissed_input.as_deref() == Some(app.task_input.as_str()) {
        return Vec::new();
    }
    let input = app.task_input.trim_start();
    if !input.starts_with('/') {
        return Vec::new();
    }

    if let Some(rest) = resume_command_rest(input) {
        // Bare `/handoff` submits as-is (hand the SELECTED pane to Rudder
        // Cloud), so Enter must not be captured by the conversation palette —
        // it was silently rewriting the line to `/resume <top candidate>`.
        // The drilldown stays for /resume, and for /handoff once the user
        // starts an argument ("/handoff " + typing an id to adopt).
        if input.starts_with("/handoff") && rest.is_empty() {
            return Vec::new();
        }
        return handoff_suggestions(app, rest);
    }

    if input.starts_with("/model") {
        let mut suggestions =
            model_provider_or_model_suggestions(input.strip_prefix("/model").unwrap_or_default());
        let (backend, model, effort) = app.model_picker_current();
        mark_current_model_suggestions(&mut suggestions, backend, &model, effort);
        return suggestions;
    }

    // Retired standalone workflows and the hidden /plan compatibility alias
    // must not take over Enter or advertise another way to start ordinary work.
    if ["/gam", "/nudge", "/plan", "/m"].iter().any(|command| {
        input == *command || input.strip_prefix(command).is_some_and(|rest| rest.starts_with(char::is_whitespace))
    }) {
        return Vec::new();
    }
    if input == "/" {
        return command_suggestions();
    }
    // Keep existing commands discoverable when searched. Named Cloud/Sync
    // subcommands belong to that family's drill-down, not the global palette.
    let family = input.split_whitespace().next().unwrap_or_default();
    let has_separator = input.contains(char::is_whitespace);
    let suggestions = searchable_command_suggestions().into_iter().filter(|suggestion| {
        if suggestion.label.starts_with("/cloud ") || suggestion.label.starts_with("/sync ") {
            has_separator && suggestion.label.split_whitespace().next() == Some(family)
        } else {
            true
        }
    }).collect();
    rank_suggestions(suggestions, input.trim_start_matches('/'))
}

/// `/resume` (and its `/handoff` alias) with whatever follows it, or None when this
/// input is some other command.
pub(crate) fn resume_command_rest(input: &str) -> Option<&str> {
    let input = input.trim_start();
    for command in RESUME_COMMANDS {
        if let Some(rest) = input.strip_prefix(command) {
            return Some(rest);
        }
    }
    None
}

/// `/resume` is the name; `/handoff` stays a working alias because it is what the
/// CLI half is called (`rudder handoff`) and what early users typed.
pub(crate) const RESUME_COMMANDS: [&str; 2] = ["/resume", "/handoff"];

/// The `/resume` drill-down: this repo's recent CLI conversations, newest first,
/// filtered by whatever the user typed after the command.
///
/// Reads only the cached list (`App::handoff_candidates`); the cache itself is
/// refilled on keystrokes, never here — this runs on every frame.
pub(crate) fn handoff_suggestions(app: &App, rest: &str) -> Vec<Suggestion> {
    let query = rest.trim();
    // Once a concrete session id is present the choice is made: hide the palette so
    // Enter submits the command (and any instruction typed after the id) as written.
    if crate::handoff::valid_session_id(query.split_whitespace().next().unwrap_or_default()) {
        return Vec::new();
    }
    if app.handoff_candidates.is_empty() {
        return vec![Suggestion {
            label: "/resume <session-id>".to_string(),
            detail: "no recent claude, codex, or opencode conversations for this repo".to_string(),
            action: SuggestionAction::Insert("/resume ".to_string()),
        }];
    }
    let now = std::time::SystemTime::now();
    let normalized = normalize_search_text(query);
    let mut ranked: Vec<(i32, Suggestion)> = Vec::new();
    for candidate in &app.handoff_candidates {
        // Score the TITLE only. Every row's detail shares the same handful of words
        // ("claude", "continue this chat"…), and the fuzzy matcher happily finds a
        // subsequence of any short query in them — scoring details would make every
        // conversation match every filter.
        let score = if normalized.is_empty() {
            0
        } else {
            match text_match_score(
                &normalize_search_text(&candidate.title),
                &normalized,
                10_000,
            ) {
                Some(score) => score,
                None => continue,
            }
        };
        ranked.push((
            score,
            Suggestion {
                label: truncate_chars(&candidate.title, 64),
                // Backend + MODEL + WHERE IT RAN + age + the id itself: enough to
                // tell two similar conversations apart, to see what the fork will
                // run on, and to know whether this chat was about the main
                // checkout or a subfolder before it is picked up somewhere else.
                detail: format!(
                    "{} · {}{}{} · {}",
                    candidate.backend.as_str(),
                    candidate
                        .model
                        .as_deref()
                        .map(|model| format!("{} · ", conversation_model_label(model)))
                        .unwrap_or_default(),
                    crate::handoff::origin_label(candidate.cwd.as_deref(), &app.cwd)
                        .map(|origin| format!("{origin} · "))
                        .unwrap_or_default(),
                    crate::handoff::relative_age(candidate.modified, now),
                    short_session_label(&candidate.session_id),
                ),
                // Insert rather than run: it leaves room to type the next step after
                // the id (`/resume <id> now write the tests`) before Enter.
                action: SuggestionAction::Insert(format!("/resume {} ", candidate.session_id)),
            },
        ));
    }
    // Ties keep the incoming order, which is newest-conversation-first.
    ranked.sort_by(|left, right| right.0.cmp(&left.0));
    ranked
        .into_iter()
        .map(|(_, suggestion)| suggestion)
        .collect()
}

/// The model a conversation ran on, shortened for a picker row: drop the vendor
/// prefix and the release stamp, keep the version ("claude-opus-4-5-20251101" ->
/// "opus-4-5"). Deliberately NOT `usage::short_model_label`, which truncates to the
/// major version ("opus-4") — fine for a cost table, lossy for choosing a chat.
pub(crate) fn conversation_model_label(model: &str) -> String {
    let model = model.trim();
    let trimmed = model.strip_prefix("claude-").unwrap_or(model);
    let undated = match trimmed.rsplit_once('-') {
        Some((head, tail)) if tail.len() == 8 && tail.chars().all(|ch| ch.is_ascii_digit()) => head,
        _ => trimmed,
    };
    truncate_chars(undated, 22)
}

/// Session ids are unreadable in full; show the leading chunk that identifies one.
pub(crate) fn short_session_label(session_id: &str) -> String {
    session_id.chars().take(8).collect()
}

pub(crate) fn mark_current_model_suggestions(
    suggestions: &mut [Suggestion],
    current_backend: Backend,
    current_model: &str,
    current_effort: Option<EffortLevel>,
) {
    for suggestion in suggestions {
        if is_current_model_suggestion(suggestion, current_backend, current_model, current_effort)
            && !suggestion.detail.ends_with("· current")
        {
            suggestion.detail.push_str(" · current");
        }
    }
}

pub(crate) fn is_current_model_suggestion(
    suggestion: &Suggestion,
    current_backend: Backend,
    current_model: &str,
    current_effort: Option<EffortLevel>,
) -> bool {
    match &suggestion.action {
        // A Kimi or GLM agent is a Claude backend, but its own row is the current one.
        SuggestionAction::ChooseModelProvider(backend) => {
            *backend == current_backend && openrouter_model(current_backend, current_model).is_none()
        }
        SuggestionAction::ChooseModel { backend, model } => {
            *backend == current_backend && model == current_model
        }
        SuggestionAction::SetModel {
            backend,
            model,
            effort,
        } => *backend == current_backend && model == current_model && *effort == current_effort,
        _ => false,
    }
}

pub(crate) fn rank_suggestions(suggestions: Vec<Suggestion>, query: &str) -> Vec<Suggestion> {
    let query = normalize_search_text(query);
    if query.is_empty() {
        return suggestions;
    }

    let mut ranked = suggestions
        .into_iter()
        .enumerate()
        .filter_map(|(index, suggestion)| {
            suggestion_match_score(&suggestion, &query).map(|score| (index, score, suggestion))
        })
        .collect::<Vec<_>>();
    ranked.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(&right.0)));
    ranked
        .into_iter()
        .map(|(_, _, suggestion)| suggestion)
        .collect()
}

pub(crate) fn suggestion_match_score(suggestion: &Suggestion, query: &str) -> Option<i32> {
    let label = normalize_search_text(&suggestion.label);
    let detail = normalize_search_text(&suggestion.detail);
    [
        text_match_score(&label, query, 10_000),
        text_match_score(&detail, query, 3_000),
    ]
    .into_iter()
    .flatten()
    .max()
}

pub(crate) fn text_match_score(text: &str, query: &str, base: i32) -> Option<i32> {
    if text.is_empty() || query.is_empty() {
        return None;
    }
    if text == query {
        return Some(base + 6_000);
    }
    if text.starts_with(query) {
        return Some(base + 5_000 - text.len() as i32);
    }
    if let Some(position) = text.find(query) {
        return Some(base + 4_000 - (position as i32 * 10) - text.len() as i32);
    }
    if let Some(score) = token_prefix_score(text, query) {
        return Some(base + 3_500 + score);
    }
    if let Some(score) = fuzzy_subsequence_score(text, query) {
        return Some(base + 2_500 + score);
    }

    let distance = bounded_edit_distance(text, query, 3);
    let threshold = ((query.chars().count() + 2) / 3).clamp(1, 3);
    if distance <= threshold {
        return Some(base + 1_500 - (distance as i32 * 200) - text.len() as i32);
    }
    None
}

pub(crate) fn normalize_search_text(value: &str) -> String {
    value
        .trim()
        .trim_start_matches('/')
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn token_prefix_score(text: &str, query: &str) -> Option<i32> {
    let mut tokens = text.split_whitespace();
    let mut score = 0;
    for part in query.split_whitespace() {
        let token = tokens.find(|token| token.starts_with(part))?;
        score += 200 - token.len() as i32;
    }
    Some(score)
}

pub(crate) fn fuzzy_subsequence_score(text: &str, query: &str) -> Option<i32> {
    let query_chars = query
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect::<Vec<_>>();
    if query_chars.is_empty() {
        return None;
    }

    let mut positions = Vec::with_capacity(query_chars.len());
    let mut text_iter = text.char_indices();
    for query_char in query_chars {
        let (position, _) = text_iter.find(|(_, text_char)| *text_char == query_char)?;
        positions.push(position as i32);
    }

    let first = *positions.first().unwrap_or(&0);
    let last = *positions.last().unwrap_or(&first);
    let compactness = 800 - (last - first).max(0) * 20;
    let early = 300 - first * 15;
    Some(compactness + early)
}

pub(crate) fn bounded_edit_distance(left: &str, right: &str, max_distance: usize) -> usize {
    let left = left.chars().take(40).collect::<Vec<_>>();
    let right = right.chars().take(40).collect::<Vec<_>>();
    if left.len().abs_diff(right.len()) > max_distance {
        return max_distance + 1;
    }

    let mut previous = (0..=right.len()).collect::<Vec<_>>();
    let mut current = vec![0; right.len() + 1];
    for (i, left_char) in left.iter().enumerate() {
        current[0] = i + 1;
        let mut row_min = current[0];
        for (j, right_char) in right.iter().enumerate() {
            let substitution_cost = usize::from(left_char != right_char);
            current[j + 1] = (previous[j + 1] + 1)
                .min(current[j] + 1)
                .min(previous[j] + substitution_cost);
            row_min = row_min.min(current[j + 1]);
        }
        if row_min > max_distance {
            return max_distance + 1;
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[right.len()]
}

pub(crate) fn command_suggestions() -> Vec<Suggestion> {
    let commands = searchable_command_suggestions();
    crate::command_surface::registry().slash.iter()
        .filter_map(|label| commands.iter().find(|command| command.label == *label).cloned())
        .collect()
}

pub(crate) fn dashboard_help() -> &'static str {
    concat!(
        "plain input -> one isolated mergeable worker in its own jj workspace; multi-part implementation plans wait for approval. ",
        "/main [task] -> agent in this shared checkout. Send follow-ups in the owning agent's pane. ",
        "/model chooses model/effort · /resume continues a conversation · Show closed on the task pane reopens a deleted chat · /sync tells every agent what the others are doing · /cloud changes new-task location · /help shortcuts. ",
        "Option-1/2/3/4 or ^W panes · Option-h hide agents and task · Enter start/focus · Tab in the agent list shows an agent's subagents or opens the done/earlier drawer · m merge · u undo merge · x stop · $ command opens a shell in this checkout."
    )
}

fn searchable_command_suggestions() -> Vec<Suggestion> {
    vec![
        Suggestion {
            label: "/model".to_string(),
            detail: "pick Claude or Codex model".to_string(),
            action: SuggestionAction::Insert("/model ".to_string()),
        },
        Suggestion {
            label: "/fast".to_string(),
            detail: "fast mode for new agents: flagship model at low effort (claude opus / codex gpt-6.1-sol)"
                .to_string(),
            action: SuggestionAction::RunCommand("/fast".to_string()),
        },
        Suggestion {
            label: "/swarm [n] <task>".to_string(),
            detail: "n competing experiments at one goal (leave n out and the swarm picks), all on the current model; it proposes them, Enter launches, none merges on its own".to_string(),
            action: SuggestionAction::Insert("/swarm ".to_string()),
        },
        Suggestion {
            label: "/resume".to_string(),
            detail:
                "pick a recent claude/codex/opencode chat and continue it as a worker, context intact"
                    .to_string(),
            action: SuggestionAction::Insert("/resume ".to_string()),
        },
        Suggestion {
            label: "/restore <claude|codex|antigravity> <session-id>".to_string(),
            detail: "reopen an existing CLI conversation in a new pane, permissions bypassed".to_string(),
            action: SuggestionAction::Insert("/restore ".to_string()),
        },
        Suggestion {
            label: "/main".to_string(),
            detail: "start an agent in this shared checkout; add task text for its first prompt".to_string(),
            action: SuggestionAction::RunCommand("/main".to_string()),
        },
        Suggestion {
            label: "/goal <text>".to_string(),
            detail: "forward /goal to the focused agent (claude/codex)".to_string(),
            action: SuggestionAction::Insert("/goal ".to_string()),
        },
        Suggestion {
            label: "/verify".to_string(),
            detail: "rerun the final all-integrated repository checks".to_string(),
            action: SuggestionAction::RunCommand("/verify".to_string()),
        },
        Suggestion {
            label: "/notify".to_string(),
            detail: "toggle desktop notifications for unfocused tabs (done/failed/needs you)"
                .to_string(),
            action: SuggestionAction::RunCommand("/notify".to_string()),
        },
        Suggestion {
            label: "/color terminal|paper".to_string(),
            detail: "pick dashboard color mode; terminal uses your terminal background"
                .to_string(),
            action: SuggestionAction::Insert("/color ".to_string()),
        },
        Suggestion {
            label: "/usage".to_string(),
            detail: "tokens and estimated cost this session; `/usage web` or U opens the dashboard"
                .to_string(),
            action: SuggestionAction::RunCommand("/usage".to_string()),
        },
        Suggestion {
            label: "/login".to_string(),
            detail: "authenticate Rudder Cloud in the browser".to_string(),
            action: SuggestionAction::RunCommand("/login".to_string()),
        },
        Suggestion {
            label: "/cloud".to_string(),
            detail: "toggle cloud mode: plain tasks run in Rudder Cloud".to_string(),
            action: SuggestionAction::RunCommand("/cloud".to_string()),
        },
        Suggestion {
            label: "/sync".to_string(),
            detail: "tell every running and review agent what the others are doing (context only, no reply needed)".to_string(),
            action: SuggestionAction::RunCommand("/sync".to_string()),
        },
        Suggestion {
            label: "/sync cloud".to_string(),
            detail: "pull the latest here and on the cloud machine, and sync config".to_string(),
            action: SuggestionAction::RunCommand("/sync cloud".to_string()),
        },
        Suggestion {
            label: "/sync move".to_string(),
            detail: "sync, and move the agents running here to the cloud machine".to_string(),
            action: SuggestionAction::RunCommand("/sync move".to_string()),
        },
        Suggestion {
            label: "/sync all".to_string(),
            detail: "sync every repo on the cloud machine".to_string(),
            action: SuggestionAction::RunCommand("/sync all".to_string()),
        },
        Suggestion {
            label: "/cloud off".to_string(),
            detail: "return plain task input to local workers".to_string(),
            action: SuggestionAction::RunCommand("/cloud off".to_string()),
        },
        Suggestion {
            label: "/cloud list".to_string(),
            detail: "list cloud workers".to_string(),
            action: SuggestionAction::RunCommand("/cloud list".to_string()),
        },
        Suggestion {
            label: "/feedback <what broke>".to_string(),
            detail: "send a report with version, model and recent notices — never your prompts or code"
                .to_string(),
            action: SuggestionAction::Insert("/feedback ".to_string()),
        },
        Suggestion {
            label: "/telemetry".to_string(),
            detail: "show or change anonymous usage events (status|on|off)".to_string(),
            action: SuggestionAction::Insert("/telemetry ".to_string()),
        },
        Suggestion {
            label: "/help".to_string(),
            detail: "show shortcuts".to_string(),
            action: SuggestionAction::ShowHelp,
        },
    ]
}

/// Keep the model list dynamic for LONG-LIVED sessions: the models.dev cache
/// refreshes at dashboard launch, but a dashboard left open for days would
/// otherwise never see a model released mid-session. Opening the /model picker
/// on a stale cache (>24h) fires one detached `rudder __refresh-models`;
/// `models_dev_catalog_now` sees the new file on the next render and parses it
/// in the background, so the picker updates once it lands. At most one spawn
/// per session.
fn maybe_refresh_models_dev_cache() {
    use std::sync::atomic::{AtomicBool, Ordering};
    static REFRESH_STARTED: AtomicBool = AtomicBool::new(false);
    if cfg!(test) {
        return;
    }
    let Some(path) = models_dev_cache_path() else {
        return;
    };
    let stale = fs::metadata(&path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .map(|age| age > Duration::from_secs(24 * 60 * 60))
        .unwrap_or(true);
    if !stale || REFRESH_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let Some(rudder) = locate_rudder_cli() else {
        return;
    };
    if let Ok(mut child) = Command::new(rudder)
        .arg("__refresh-models")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        // Reap off-thread so the child never lingers as a zombie.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

pub(crate) fn model_provider_or_model_suggestions(rest: &str) -> Vec<Suggestion> {
    maybe_refresh_models_dev_cache();
    let rest = rest.trim_start();
    if rest.is_empty() {
        return provider_suggestions("");
    }

    let trailing_space = rest.ends_with(char::is_whitespace);
    let parts = rest.split_whitespace().collect::<Vec<_>>();
    let Some(backend) = parts
        .first()
        .and_then(|provider| provider_backend(provider))
    else {
        return provider_suggestions(parts.first().copied().unwrap_or_default());
    };

    match parts.as_slice() {
        [provider] if !trailing_space => provider_suggestions(provider),
        [_provider] => model_suggestions_for(backend, ""),
        [_provider, model] if trailing_space => effort_suggestions_for(backend, model, ""),
        [_provider, model] => model_suggestions_for(backend, model),
        [_provider, model, effort_query, ..] => {
            effort_suggestions_for(backend, model, effort_query)
        }
        _ => provider_suggestions(""),
    }
}

pub(crate) fn provider_suggestions(query: &str) -> Vec<Suggestion> {
    let suggestions = [
        (Backend::Claude, "Claude Code models"),
        (Backend::Codex, "Codex models"),
        (Backend::Opencode, "opencode models (provider/model)"),
    ]
    .into_iter()
    .map(|(backend, detail)| Suggestion {
        label: backend.as_str().to_string(),
        detail: detail.to_string(),
        action: SuggestionAction::ChooseModelProvider(backend),
    })
    // Kimi and GLM sit beside Claude and Codex: picking one sets the model
    // directly (Claude Code on that OpenRouter model; there is no effort dial).
    .chain(
        rudder_native::openrouter::OpenRouterModel::ALL
            .into_iter()
            .map(|routed| Suggestion {
                label: routed.alias().to_string(),
                detail: format!(
                    "Claude Code on {} via {}",
                    routed.display_name(),
                    routed.provider().name()
                ),
                action: SuggestionAction::SetModel {
                    backend: Backend::Claude,
                    model: routed.alias().to_string(),
                    effort: default_effort_for(Backend::Claude, routed.alias()),
                },
            }),
    )
    .collect();
    rank_suggestions(suggestions, query)
}

/// The reviewer providers `/gam` can run. opencode is left out on purpose: it
/// has no read-only sandbox, so `start_gam_task` refuses it as a reviewer, and
/// offering a row that can only fail was a trap.
const GAM_REVIEWER_BACKENDS: [(Backend, &str); 2] =
    [(Backend::Claude, "Claude Code"), (Backend::Codex, "Codex")];

/// Every provider can WRITE the code.
const GAM_GENERATOR_BACKENDS: [(Backend, &str); 4] = [
    (Backend::Claude, "Claude Code"),
    (Backend::Codex, "Codex"),
    (Backend::Opencode, "opencode"),
    (Backend::Antigravity, "Antigravity"),
];

/// The reviewer provider rows. Each says what the choice is FOR (this picks
/// the model that argues with the generator; it does not touch the dashboard's
/// own model) and what you get if you stop at the provider: its flagship.
fn gam_provider_rows() -> impl Iterator<Item = Suggestion> {
    GAM_REVIEWER_BACKENDS
        .into_iter()
        .map(|(backend, name)| Suggestion {
            label: backend.as_str().to_string(),
            detail: format!(
                "review with {name} · pick its model next (flagship: {})",
                flagship_model_for(backend)
            ),
            action: SuggestionAction::ChooseGamProvider(backend),
        })
}

fn gam_generator_provider_rows() -> impl Iterator<Item = Suggestion> {
    GAM_GENERATOR_BACKENDS
        .into_iter()
        .map(|(backend, name)| Suggestion {
            label: format!("gen {}", backend.as_str()),
            detail: format!("write it with {name} instead · pick its model next"),
            action: SuggestionAction::ChooseGamGeneratorProvider(backend),
        })
}

/// The generator a `/gam` line would run with when it does not say `gen`: the
/// dashboard's own model.
pub(crate) fn dashboard_gam_generator(app: &App) -> GamSide {
    GamSide {
        backend: app.backend,
        model: app.model.clone(),
        effort: app.effort,
    }
}

/// What bare `/gam` shows.
///
/// 1. `/gam <task>`: the do-nothing path, FIRST so the default selection under
///    the cursor keeps whatever the user is typing rather than rewriting the
///    line. Its detail names the pair you get by default, so skipping the
///    picker is an informed choice.
/// 2. The last pair you ran (if any), to reuse with a new task, and `/gam
///    again` to rerun it on the same task.
/// 3. The reviewer providers, which drill into their models.
///
/// Providers rather than every model at once: flattening the catalogue put 19
/// rows on screen and mixed three vendors' naming schemes into one column.
///
/// This appears ONLY on the bare command. The moment a word follows `/gam `,
/// the strict rules in `gam_suggestions` take over, so a task word can never
/// pull the picker back up mid-sentence.
pub(crate) fn gam_reviewer_suggestions(app: &App) -> Vec<Suggestion> {
    let generator = dashboard_gam_generator(app);
    let reviewer = default_gam_reviewer(generator.backend);
    let mut rows = vec![Suggestion {
        label: "/gam <task>".to_string(),
        detail: format!(
            "just type the task · {} writes, {} reviews",
            generator.label(),
            reviewer.label()
        ),
        action: SuggestionAction::Insert("/gam ".to_string()),
    }];
    if let Some(last) = app.gam_last.as_ref() {
        rows.push(Suggestion {
            label: "same pair".to_string(),
            detail: format!(
                "{} writes, {} reviews · then type a new task",
                last.generator.label(),
                last.reviewer.label()
            ),
            action: SuggestionAction::Insert(last.spec_line()),
        });
        if !last.task.trim().is_empty() {
            rows.push(Suggestion {
                label: "/gam again".to_string(),
                detail: format!(
                    "rerun the last pair on \"{}\"",
                    truncate_chars(last.task.trim(), 48)
                ),
                action: SuggestionAction::RunCommand("/gam again".to_string()),
            });
        }
    }
    rows.extend(gam_provider_rows());
    rows
}

/// The reviewer is chosen; offer the optional generator step. The first row
/// keeps the line (so Enter just means "now I type the task") and says who
/// writes the code if you do.
fn gam_generator_step_suggestions(app: &App, line: &str) -> Vec<Suggestion> {
    let generator = dashboard_gam_generator(app);
    let mut rows = vec![Suggestion {
        label: "<task>".to_string(),
        detail: format!(
            "type the task · {} writes it (your model)",
            generator.label()
        ),
        action: SuggestionAction::Insert(line.to_string()),
    }];
    rows.extend(gam_generator_provider_rows());
    rows
}

/// The `/gam` palette for the text after the command.
///
/// A small state machine over the words typed so far, and STRICT: a row shows
/// only while every word is part of a model spec being picked (a provider name
/// being spelled, its model, `gen`, the generator's provider and model). The
/// first word that is not a spec word means the line is task text and the
/// palette goes away, so an ordinary ask never turns into a model chooser.
pub(crate) fn gam_suggestions(app: &App, rest: &str) -> Vec<Suggestion> {
    if rest.trim().is_empty() {
        return gam_reviewer_suggestions(app);
    }
    let trailing = rest.ends_with(char::is_whitespace);
    let all = rest.split_whitespace().collect::<Vec<_>>();
    // A leading `main` only changes where the pair works.
    let words = match all.first() {
        Some(&"main") => &all[1..],
        _ => &all[..],
    };
    let line = format!("/gam {}", rest);
    match words.iter().position(|word| *word == "gen") {
        None => match words {
            [] => gam_provider_rows().collect(),
            [candidate] if !trailing => gam_provider_prefix_suggestions(candidate),
            [provider] => match provider_backend(provider) {
                Some(backend) if GAM_REVIEWER_BACKENDS.iter().any(|(b, _)| *b == backend) => {
                    gam_model_suggestions(backend, "")
                }
                _ => Vec::new(),
            },
            [provider, model] if !trailing => match provider_backend(provider) {
                Some(backend) if GAM_REVIEWER_BACKENDS.iter().any(|(b, _)| *b == backend) => {
                    gam_model_suggestions(backend, model)
                }
                _ => Vec::new(),
            },
            // Reviewer picked (optionally with an effort word): the generator
            // step, which you can skip by just typing.
            [provider, _model] | [provider, _model, _] if trailing => {
                let effort_ok = words
                    .get(2)
                    .is_none_or(|word| word.eq_ignore_ascii_case("auto") || parse_effort_arg(word).is_some());
                if provider_backend(provider).is_some() && effort_ok {
                    gam_generator_step_suggestions(app, &line)
                } else {
                    Vec::new()
                }
            }
            _ => Vec::new(),
        },
        Some(gen_at) => match &words[gen_at + 1..] {
            [] if trailing => gam_generator_provider_rows().collect(),
            [candidate] if !trailing => gam_generator_provider_rows()
                .filter(|row| {
                    row.label
                        .strip_prefix("gen ")
                        .is_some_and(|name| name.starts_with(&candidate.to_ascii_lowercase()))
                })
                .collect(),
            [provider] => provider_backend(provider)
                .map(|backend| gam_generator_model_suggestions(backend, ""))
                .unwrap_or_default(),
            [provider, model] if !trailing => provider_backend(provider)
                .map(|backend| gam_generator_model_suggestions(backend, model))
                .unwrap_or_default(),
            _ => Vec::new(),
        },
    }
}

/// Palette title for the `/gam` picker. The rows are model names, which on
/// their own look exactly like the `/model` picker and read as "this is about
/// to change my model"; the title is what says whose model it is.
pub(crate) fn gam_picker_title(input: &str, selected: usize, total: usize) -> String {
    let rest = input
        .trim_start()
        .strip_prefix("/gam")
        .unwrap_or_default();
    let words = rest
        .split_whitespace()
        .filter(|word| *word != "main")
        .collect::<Vec<_>>();
    let trailing = rest.ends_with(char::is_whitespace);
    let step = if let Some(gen_at) = words.iter().position(|word| *word == "gen") {
        match words.get(gen_at + 1) {
            Some(provider) if provider_backend(provider).is_some() => {
                format!("pick the generator model · {provider}")
            }
            _ => "pick the generator (who writes the code)".to_string(),
        }
    } else {
        match words.as_slice() {
            [] => "pick the adversarial model".to_string(),
            [provider] if provider_backend(provider).is_some() => {
                format!("pick the adversarial model · {provider}")
            }
            [provider, _] if !trailing && provider_backend(provider).is_some() => {
                format!("pick the adversarial model · {provider}")
            }
            [_, _] | [_, _, _] => "optional: pick the generator, or just type the task".to_string(),
            _ => "pick the adversarial reviewer".to_string(),
        }
    };
    format!(" {step} · {selected}/{total} ")
}

/// Reviewer provider rows filtered by what has been typed so far.
///
/// STRICT prefix match, deliberately not the fuzzy ranker every other palette
/// uses. Fuzzy matching surfaced "codex" for "code" and a provider row for any
/// task word that happened to share letters, which turned the opening word of
/// an ordinary ask into a model picker. Here a row appears only when the user
/// is genuinely part-way through spelling that provider's name.
pub(crate) fn gam_provider_prefix_suggestions(query: &str) -> Vec<Suggestion> {
    let query = query.trim().to_ascii_lowercase();
    if query.is_empty() {
        return Vec::new();
    }
    gam_provider_rows()
        .filter(|suggestion| suggestion.label.starts_with(&query))
        .collect()
}

/// The same model rows /model offers, rewritten to insert into a `/gam` line.
///
/// The rows read EXACTLY like the /model picker's: label plus the model's own
/// description. The popup's title is what says these are reviewer candidates
/// (see `gam_picker_title`); stamping "as the adversarial reviewer" onto all
/// nineteen rows repeated what the title already said and pushed the actual
/// model description off the end of the line.
///
/// Effort is not a picker step: it defaults from the model (shown in the
/// task bar's preview of the pair), and an effort word typed after the model
/// overrides it.
pub(crate) fn gam_model_suggestions(backend_filter: Backend, query: &str) -> Vec<Suggestion> {
    model_suggestions_for(backend_filter, query)
        .into_iter()
        .map(|suggestion| match suggestion.action {
            SuggestionAction::ChooseModel { backend, model } => Suggestion {
                action: SuggestionAction::ChooseGamModel { backend, model },
                ..suggestion
            },
            _ => suggestion,
        })
        .collect()
}

/// The generator's model rows, from the same tables.
pub(crate) fn gam_generator_model_suggestions(
    backend_filter: Backend,
    query: &str,
) -> Vec<Suggestion> {
    model_suggestions_for(backend_filter, query)
        .into_iter()
        .map(|suggestion| match suggestion.action {
            SuggestionAction::ChooseModel { backend, model } => Suggestion {
                action: SuggestionAction::ChooseGamGeneratorModel { backend, model },
                ..suggestion
            },
            _ => suggestion,
        })
        .collect()
}

/// The pair a `/gam` line would start, for the task bar to show while you
/// type it. `None` when the line is not a launchable `/gam` yet.
pub(crate) fn gam_line_preview(app: &App, input: &str) -> Option<String> {
    let rest = input.trim_start().strip_prefix("/gam")?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = rest.trim();
    if rest == "again" {
        return Some(match app.gam_last.as_ref() {
            Some(last) => format!(
                "Enter reruns {} writing, {} reviewing, on \"{}\"",
                last.generator.label(),
                last.reviewer.label(),
                truncate_chars(last.task.trim(), 40)
            ),
            None => "no earlier pair to rerun yet".to_string(),
        });
    }
    // Parse as if a task followed, so a half-typed line still previews.
    let request = parse_gam_args(&format!("{rest} \u{2026}"), app.backend).ok()?;
    let generator = request
        .generator
        .clone()
        .unwrap_or_else(|| dashboard_gam_generator(app));
    let reviewer = GamSide {
        backend: request.adversarial_backend,
        model: request.adversarial_model.clone(),
        effort: request.adversarial_effort,
    };
    let mut preview = format!(
        "gam · {} writes · {} reviews (read-only) · {}",
        generator.label(),
        reviewer.label(),
        if request.in_main {
            "in this checkout"
        } else {
            "isolated workspace"
        }
    );
    if matches!(reviewer.backend, Backend::Opencode | Backend::Antigravity) {
        preview = format!(
            "gam: the reviewer must be claude or codex ({} has no read-only sandbox)",
            reviewer.backend.as_str()
        );
    } else if generator.backend == reviewer.backend && generator.model.trim() == reviewer.model.trim() {
        preview.push_str(" · same model on both sides: it will tend to agree with itself");
    }
    Some(preview)
}

pub(crate) fn model_suggestions_for(backend_filter: Backend, query: &str) -> Vec<Suggestion> {
    let mut seen = HashSet::new();
    let mut suggestions = Vec::new();

    // Friendly ALIASES first ("fable", "opus[1m]", …): they always track the
    // newest release of each family, which is how the claude CLI's own /model
    // picker leads. Explicit ids follow, newest-first from models.dev, for
    // pinning a specific release; the static id rows are the no-cache safety net.
    let (alias_rows, id_rows): (Vec<_>, Vec<_>) = fallback_model_rows()
        .into_iter()
        .partition(|(_, model, _)| !model.contains('-'));
    for (backend, model, detail) in alias_rows {
        if backend == backend_filter {
            push_model_suggestion(&mut suggestions, &mut seen, backend, model, detail);
        }
    }
    // Codex's own cache is the authoritative account-specific list and often
    // receives new model families before models.dev. Keep its native ordering.
    if backend_filter == Backend::Codex {
        for (backend, model, detail) in cached_codex_local_rows() {
            push_model_suggestion(&mut suggestions, &mut seen, backend, &model, &detail);
        }
    }
    if backend_filter == Backend::Opencode {
        for (backend, model, detail) in cached_opencode_rows() {
            push_model_suggestion(&mut suggestions, &mut seen, backend, &model, &detail);
        }
    }
    // agy's own list for its account, in its order. A list that cannot be
    // read offers nothing here; `/model antigravity` says why.
    if backend_filter == Backend::Antigravity {
        for model in cached_antigravity_models().unwrap_or_default() {
            push_model_suggestion(&mut suggestions, &mut seen, Backend::Antigravity, &model, "");
        }
    }
    for (backend, model, detail) in models_dev_catalog_now().rows.iter().cloned() {
        if backend == backend_filter {
            push_model_suggestion(&mut suggestions, &mut seen, backend, &model, &detail);
        }
    }
    for (backend, model, detail) in id_rows {
        if backend == backend_filter {
            push_model_suggestion(&mut suggestions, &mut seen, backend, model, detail);
        }
    }

    rank_suggestions(suggestions, query)
}

pub(crate) fn cached_codex_local_rows() -> Vec<(Backend, String, String)> {
    let Some(home) = std::env::var_os("CODEX_HOME").filter(|p| !p.is_empty()).map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".codex"))) else {
        return Vec::new();
    };
    let Ok(raw) = fs::read_to_string(home.join("models_cache.json")) else {
        return Vec::new();
    };
    let Ok(data) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    collect_codex_local_rows(&data)
}

pub(crate) fn collect_codex_local_rows(data: &serde_json::Value) -> Vec<(Backend, String, String)> {
    data.get("models")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let slug = model.get("slug")?.as_str()?.trim();
            if slug.is_empty()
                || slug == "codex-auto-review"
                || model.get("visibility").and_then(serde_json::Value::as_str) == Some("hide")
                || is_excluded_openai_text_model(slug)
            {
                return None;
            }
            let display = model
                .get("display_name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim();
            let description = model
                .get("description")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim();
            let detail = match (display.is_empty(), description.is_empty()) {
                (false, false) => format!("{display} · {description}"),
                (false, true) => display.to_string(),
                (true, false) => description.to_string(),
                (true, true) => "local Codex cache".to_string(),
            };
            Some((Backend::Codex, slug.to_string(), detail))
        })
        .collect()
}

pub(crate) fn effort_suggestions_for(
    backend: Backend,
    model: &str,
    query: &str,
) -> Vec<Suggestion> {
    let suggestions = effort_options_for(backend, model)
        .into_iter()
        .map(|effort| {
            let label = effort_label(effort).to_string();
            Suggestion {
                detail: effort_detail(backend, effort).to_string(),
                label,
                action: SuggestionAction::SetModel {
                    backend,
                    model: model.to_string(),
                    effort,
                },
            }
        })
        .collect();
    rank_suggestions(suggestions, query)
}

pub(crate) fn fallback_model_rows() -> Vec<(Backend, &'static str, &'static str)> {
    vec![
        (Backend::Claude, "opus", "1M context · complex tasks"),
        (Backend::Claude, "fable", "hard, long-running tasks"),
        (Backend::Claude, "sonnet", "efficient routine tasks"),
        (Backend::Claude, "haiku", "fastest quick answers"),
        // Claude Code on OpenRouter models (rudder_native::openrouter).
        (Backend::Claude, "kimi", "Kimi K3.1 Pro via OpenRouter"),
        (Backend::Claude, "glm", "GLM 5.3 via OpenRouter"),
        (Backend::Claude, "morph/kimi", "Kimi K3.1 via Morph"),
        (Backend::Claude, "morph/deepseek", "DeepSeek V4.1 Flash via Morph"),
        (Backend::Claude, "claude-sonnet-5", "explicit id"),
        // Codex rows mirror the ChatGPT-auth account cache (2026-10): the 5.6
        // family ships as capability tiers (sol > terra > luna, by price);
        // gpt-6-astra is listed for ChatGPT auth (it was API-key only at
        // launch); gpt-5.4 and the 5.4/5.3 codex variants were retired from
        // ChatGPT auth.
        (Backend::Codex, "gpt-6.2-astra", "frontier · hardest tasks"),
        (Backend::Codex, "gpt-6.2-sol", "flagship · latest"),
        (Backend::Codex, "gpt-6.1-sol", "flagship · default"),
        (Backend::Codex, "gpt-6.1-terra", "balanced"),
        (Backend::Codex, "gpt-6-astra", "prior frontier"),
        (Backend::Codex, "gpt-5.6-sol", "prior flagship"),
        (Backend::Codex, "gpt-5.6-terra", "balanced"),
        (Backend::Codex, "gpt-5.6-luna", "fast · cheapest"),
        (Backend::Codex, "gpt-5.3-codex-spark", "fast coding"),
    ]
}

pub(crate) fn push_model_suggestion(
    suggestions: &mut Vec<Suggestion>,
    seen: &mut HashSet<String>,
    backend: Backend,
    model: &str,
    detail: &str,
) {
    let key = format!("{}:{model}", backend.as_str());
    if !seen.insert(key) {
        return;
    }
    suggestions.push(Suggestion {
        label: model.to_string(),
        detail: detail.to_string(),
        action: SuggestionAction::ChooseModel {
            backend,
            model: model.to_string(),
        },
    });
}

/// What Rudder reads from the models.dev cache (`models-dev.json`), taken in
/// one parse of the whole file.
#[derive(Default)]
pub(crate) struct ModelsDevCatalog {
    /// The picker's Claude and Codex rows: (backend, model id, detail).
    pub(crate) rows: Vec<(Backend, String, String)>,
    /// Claude Code's effort list per model (`anthropic.models.<id>.efforts`).
    pub(crate) claude_efforts: HashMap<String, Vec<EffortLevel>>,
    /// `reasoning` per Claude and Codex model id.
    pub(crate) reasoning: HashMap<(Backend, String), bool>,
}

/// The parsed catalog and the (path, mtime, length) of the file it came from.
type ModelsDevMemo = Option<(PathBuf, Option<SystemTime>, u64, Arc<ModelsDevCatalog>)>;
static MODELS_DEV_MEMO: std::sync::Mutex<ModelsDevMemo> = std::sync::Mutex::new(None);
/// Held while the cache is parsed, so a caller that must wait for the
/// catalog waits for a parse in flight instead of starting a second one.
static MODELS_DEV_PARSE: std::sync::Mutex<()> = std::sync::Mutex::new(());
static MODELS_DEV_PARSING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The models.dev catalog for the current version of the cache file, waiting
/// for its parse when the memo is older. For a command being applied, which
/// must not reject a model the cache lists.
///
/// The cache is an ~11 MB JSON document and a parse takes about 135 ms, so
/// everything drawn per frame uses `models_dev_catalog_now` instead, and the
/// dashboard parses it once when it opens (`prewarm_models_dev_catalog`).
/// Keyed by (path, mtime, length): a refreshed cache is picked up on the next
/// call.
pub(crate) fn models_dev_catalog() -> Arc<ModelsDevCatalog> {
    // Tests rewrite caches faster than mtime resolution; they parse every time.
    if cfg!(test) {
        return Arc::new(models_dev_stamp().map(|(path, _, _)| parse_models_dev(&path)).unwrap_or_default());
    }
    let _parse = MODELS_DEV_PARSE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some((path, modified, len)) = models_dev_stamp() else {
        return Arc::default();
    };
    if let Some(catalog) = current_models_dev_memo(&path, modified, len) {
        return catalog;
    }
    let catalog = Arc::new(parse_models_dev(&path));
    if let Ok(mut memo) = MODELS_DEV_MEMO.lock() {
        *memo = Some((path, modified, len, Arc::clone(&catalog)));
    }
    catalog
}

/// The models.dev catalog without waiting: the current one, else the one
/// parsed from the previous version of the cache (empty before the first
/// parse) while a background parse brings it up to date. For the palette and
/// previews, which ask on every frame.
pub(crate) fn models_dev_catalog_now() -> Arc<ModelsDevCatalog> {
    if cfg!(test) {
        return models_dev_catalog();
    }
    if let Some((path, modified, len)) = models_dev_stamp() {
        if let Some(catalog) = current_models_dev_memo(&path, modified, len) {
            return catalog;
        }
        prewarm_models_dev_catalog();
    }
    MODELS_DEV_MEMO
        .lock()
        .ok()
        .and_then(|memo| memo.as_ref().map(|(_, _, _, catalog)| Arc::clone(catalog)))
        .unwrap_or_default()
}

/// Parse the models.dev cache on a background thread, one parse at a time.
pub(crate) fn prewarm_models_dev_catalog() {
    use std::sync::atomic::Ordering;
    if cfg!(test) || MODELS_DEV_PARSING.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("rudder-models-dev".to_string())
        .spawn(|| {
            let _ = models_dev_catalog();
            MODELS_DEV_PARSING.store(false, Ordering::SeqCst);
        });
    if spawned.is_err() {
        MODELS_DEV_PARSING.store(false, Ordering::SeqCst);
    }
}

fn models_dev_stamp() -> Option<(PathBuf, Option<SystemTime>, u64)> {
    let path = models_dev_cache_path()?;
    let meta = fs::metadata(&path).ok()?;
    Some((path, meta.modified().ok(), meta.len()))
}

fn current_models_dev_memo(path: &Path, modified: Option<SystemTime>, len: u64) -> Option<Arc<ModelsDevCatalog>> {
    let memo = MODELS_DEV_MEMO.lock().ok()?;
    let (memo_path, memo_modified, memo_len, catalog) = memo.as_ref()?;
    (memo_path == path && *memo_modified == modified && *memo_len == len).then(|| Arc::clone(catalog))
}

fn parse_models_dev(path: &Path) -> ModelsDevCatalog {
    let Ok(raw) = fs::read_to_string(path) else {
        return ModelsDevCatalog::default();
    };
    let Ok(data) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return ModelsDevCatalog::default();
    };
    let mut rows = Vec::new();
    collect_provider_models(&data, "anthropic", Backend::Claude, &mut rows);
    collect_provider_models(&data, "openai", Backend::Codex, &mut rows);
    let mut reasoning = HashMap::new();
    for (provider, backend) in [("anthropic", Backend::Claude), ("openai", Backend::Codex)] {
        let models = data.get(provider).and_then(|provider| provider.get("models")).and_then(serde_json::Value::as_object);
        for (id, model) in models.into_iter().flatten() {
            if let Some(value) = model.get("reasoning").and_then(serde_json::Value::as_bool) {
                reasoning.insert((backend, id.clone()), value);
            }
        }
    }
    ModelsDevCatalog { rows, claude_efforts: collect_claude_code_efforts(&data), reasoning }
}

pub(crate) fn collect_provider_models(
    data: &serde_json::Value,
    provider: &str,
    backend: Backend,
    rows: &mut Vec<(Backend, String, String)>,
) {
    let Some(models) = data
        .get(provider)
        .and_then(|provider| provider.get("models"))
        .and_then(serde_json::Value::as_object)
    else {
        return;
    };

    let mut entries = models
        .iter()
        .filter(|(id, model)| match backend {
            Backend::Claude => is_claude_picker_model(id, model),
            Backend::Codex => is_codex_picker_model(id, model),
            // opencode's own `opencode models` output is the authoritative list for
            // that backend (it knows which providers are authenticated), and
            // `agy models` is Antigravity's.
            Backend::Opencode | Backend::Antigravity => false,
        })
        // A dated snapshot ("claude-opus-4-5-20251101") duplicates its un-dated
        // (latest) twin in the picker; list the twin only.
        .filter(|(id, _)| dated_duplicate_base(id).is_none_or(|base| !models.contains_key(&base)))
        .map(|(id, model)| {
            let name = model
                .get("name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim();
            let release = model
                .get("release_date")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim();
            let context = model
                .get("limit")
                .and_then(|limit| limit.get("context"))
                .and_then(serde_json::Value::as_u64)
                .map(format_context_window);
            let detail = [
                (!name.is_empty()).then(|| name.to_string()),
                context,
                (!release.is_empty()).then(|| release.to_string()),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" · ");
            let detail = if detail.is_empty() {
                "models.dev".to_string()
            } else {
                detail
            };
            // Claude Code lists it (src/models.ts wrote its effort levels).
            let listed = model.get("efforts").is_some();
            (id.clone(), detail, release.to_string(), listed)
        })
        .collect::<Vec<_>>();

    // NEWEST FIRST — the order the claude/codex CLIs themselves present models —
    // then a variant nudge among same-day siblings (codex-tuned up; nano/mini/
    // pro/chat down), then the family score, then id DESC so an un-dated tie
    // still leans newest instead of listing 4-1 above 4-8.
    entries.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| variant_score(backend, &b.0).cmp(&variant_score(backend, &a.0)))
            .then_with(|| score_model(backend, &b.0).cmp(&score_model(backend, &a.0)))
            .then_with(|| b.0.cmp(&a.0))
    });
    // Older catalog models make way; every model Claude Code lists stays.
    for (index, (id, detail, _, listed)) in entries.into_iter().enumerate() {
        if listed || index < 24 {
            rows.push((backend, id, detail));
        }
    }
}

pub(crate) fn format_context_window(tokens: u64) -> String {
    if tokens >= 1_000_000 && tokens.is_multiple_of(1_000_000) {
        format!("{}M context", tokens / 1_000_000)
    } else if tokens >= 1_000 && tokens.is_multiple_of(1_000) {
        format!("{}K context", tokens / 1_000)
    } else {
        format!("{tokens} context")
    }
}

/// For a dated snapshot id like "claude-opus-4-5-20251101", the un-dated base id
/// ("claude-opus-4-5"). None when the id carries no trailing -YYYYMMDD stamp.
pub(crate) fn dated_duplicate_base(id: &str) -> Option<String> {
    let (base, stamp) = id.rsplit_once('-')?;
    if stamp.len() == 8 && stamp.chars().all(|ch| ch.is_ascii_digit()) {
        return Some(base.to_string());
    }
    None
}

/// Nudge among SAME-RELEASE-DAY siblings: coding-tuned ids float above their
/// general twin for the codex picker; nano/mini/pro/chat variants sink below
/// the base model (they are niche picks, not what /model reaches for).
pub(crate) fn variant_score(backend: Backend, id: &str) -> i32 {
    if backend == Backend::Claude {
        return 0;
    }
    let lower = id.to_ascii_lowercase();
    let mut score = 0;
    if lower.contains("codex") {
        score += 10;
    }
    if ["nano", "mini", "-pro", "chat"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        score -= 5;
    }
    score
}

pub(crate) fn is_claude_picker_model(id: &str, model: &serde_json::Value) -> bool {
    // No family-name allowlist: a brand-new model family (fable, and whatever
    // comes after it) must show up in the picker straight from the models.dev
    // cache, without a Rudder release. Only legacy 3.x-generation ids are
    // excluded.
    id.starts_with("claude-")
        && !id.contains("3-")
        && model
            .get("tool_call")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true)
}

pub(crate) fn is_codex_picker_model(id: &str, model: &serde_json::Value) -> bool {
    let text_output = model
        .get("modalities")
        .and_then(|modalities| modalities.get("output"))
        .and_then(serde_json::Value::as_array)
        .is_none_or(|output| output.iter().any(|value| value.as_str() == Some("text")));
    text_output
        && !is_excluded_openai_text_model(id)
        && !id.contains("deep-research")
        && !id.contains("chat-latest")
        && (id.contains("codex") || is_gpt_text_model(id) || is_o_series_model(id))
}

pub(crate) fn score_model(backend: Backend, id: &str) -> i32 {
    match backend {
        Backend::Claude => {
            if id.contains("fable") {
                50
            } else if id.contains("sonnet") {
                40
            } else if id.contains("opus") {
                35
            } else if id.contains("haiku") {
                20
            } else {
                // Unknown family = likely a NEW tier; rank above haiku rather
                // than scoring zero and falling off the top-8 cut.
                30
            }
        }
        Backend::Codex => {
            let mut score = 0;
            if id.contains("codex") {
                score += 40;
            }
            score += gpt_version_score(id);
            if is_o_series_model(id) {
                score += 25;
            }
            score
        }
        // opencode's and agy's own lists are already ordered the way each CLI
        // presents them; Rudder does not second-guess them.
        Backend::Opencode | Backend::Antigravity => 0,
    }
}

/// Where `opencode models --verbose` output is cached for the picker. Running
/// the binary on the render path is not an option, so the list is refreshed in
/// the background.
pub(crate) fn opencode_models_cache_path() -> Option<PathBuf> {
    std::env::var_os("RUDDER_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".rudder")))
        .map(|home| home.join("opencode-models-verbose.txt"))
}

/// One detached `opencode models` refresh per session when the cache is missing or
/// a day old. Mirrors `maybe_refresh_models_dev_cache`: the picker re-reads the
/// file every render, so the list fills in live once the refresh lands.
fn maybe_refresh_opencode_models_cache() {
    use std::sync::atomic::{AtomicBool, Ordering};
    static REFRESH_STARTED: AtomicBool = AtomicBool::new(false);
    if cfg!(test) {
        return;
    }
    let Some(path) = opencode_models_cache_path() else {
        return;
    };
    let stale = fs::metadata(&path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .map(|age| age > Duration::from_secs(24 * 60 * 60))
        .unwrap_or(true);
    if !stale || REFRESH_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    // Write to a temp and rename so a half-written list is never read.
    let script = format!(
        "{program} models --verbose > '{path}'.tmp 2>/dev/null && mv -f '{path}'.tmp '{path}'",
        program = opencode_program(),
        path = path.display()
    );
    if let Ok(mut child) = Command::new("sh")
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

/// Where `agy --output-format json models` is cached for the picker and the
/// `/model antigravity` check. agy lists models only when signed in, so a
/// missing list is asked for again each minute: a sign-in from the phone
/// shows up without a restart.
pub(crate) fn antigravity_models_cache_path() -> Option<PathBuf> {
    std::env::var_os("RUDDER_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".rudder")))
        .map(|home| home.join("antigravity-models.json"))
}

/// A detached `agy models` refresh when the cache is missing, a day old or
/// older than agy's sign-in, at most once a minute. The list depends on the
/// account: a free account lists no Gemini 4 Neon, so a list kept from before
/// a sign-in hid Neon from the picker and refused `/model antigravity` for it.
/// agy keeps its sign-in in `antigravity-oauth-token` where it has no system
/// keyring (Linux homes); a keyring sign-in shows up within the day. agy
/// prints only the list on stdout; signed out it prints none, which leaves
/// the cache as it was.
fn maybe_refresh_antigravity_models_cache() {
    static LAST_TRY: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
    if cfg!(test) {
        return;
    }
    let Some(path) = antigravity_models_cache_path() else {
        return;
    };
    let modified = |path: &Path| fs::metadata(path).and_then(|meta| meta.modified()).ok();
    let signed_in = crate::antigravity::antigravity_cli_dir()
        .and_then(|dir| modified(&dir.join("antigravity-oauth-token")));
    let stale = match modified(&path) {
        None => true,
        Some(cached) => {
            cached.elapsed().is_ok_and(|age| age > Duration::from_secs(24 * 60 * 60))
                || signed_in.is_some_and(|signed_in| signed_in > cached)
        }
    };
    if !stale {
        return;
    }
    {
        let Ok(mut last) = LAST_TRY.lock() else {
            return;
        };
        if last.is_some_and(|at| at.elapsed() < Duration::from_secs(60)) {
            return;
        }
        *last = Some(Instant::now());
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    // Write to a temp and rename so a half-written list is never read.
    let script = format!(
        "{program} --output-format json models > '{path}'.tmp 2>/dev/null && [ -s '{path}'.tmp ] && mv -f '{path}'.tmp '{path}'",
        program = antigravity_program(),
        path = path.display()
    );
    if let Ok(mut child) = Command::new("sh")
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

/// agy's cached list, the slugs `--model` takes: none before agy lists them
/// (not installed, not signed in or not read yet), or why the list could not
/// be read.
pub(crate) fn cached_antigravity_models() -> Result<Vec<String>, String> {
    maybe_refresh_antigravity_models_cache();
    let Some(path) = antigravity_models_cache_path() else {
        return Ok(Vec::new());
    };
    match fs::read_to_string(&path) {
        Ok(raw) => parse_antigravity_models(&raw),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

/// `agy --output-format json models`: the result envelope agy's print mode
/// writes, with the list under `command.data.models` as `{"id": "...",
/// "label": "..."}` (tests/fixtures/agy-1.5.0-models.json). An id is the slug
/// `--model` takes, one per effort ("gemini-3.8-flash-high"), so a listed
/// model offers no effort of its own.
/// src/models.ts parseAntigravityModels reads the same output for the app.
pub(crate) fn parse_antigravity_models(raw: &str) -> Result<Vec<String>, String> {
    let payload: serde_json::Value = serde_json::from_str(raw)
        .map_err(|error| format!("agy --output-format json models printed no JSON: {error}"))?;
    if !payload.is_object() {
        return Err("agy --output-format json models printed no result envelope".to_string());
    }
    let status = payload.get("status").and_then(|status| status.as_str());
    if status != Some("SUCCESS") {
        let reason = payload
            .get("response")
            .and_then(|response| response.as_str())
            .and_then(|response| response.trim().lines().next())
            .map(|line| format!(": {line}"))
            .unwrap_or_default();
        return Err(format!(
            "agy --output-format json models ended {}{reason}",
            payload.get("status").unwrap_or(&serde_json::Value::Null)
        ));
    }
    let command = payload.get("command");
    let list = command
        .filter(|command| command.get("name").and_then(|name| name.as_str()) == Some("models"))
        .and_then(|command| command.pointer("/data/models"))
        .and_then(|models| models.as_array())
        .ok_or_else(|| {
            format!(
                "agy --output-format json models printed no command.data.models (command {})",
                command.and_then(|command| command.get("name")).unwrap_or(&serde_json::Value::Null)
            )
        })?;
    list.iter()
        .map(|entry| {
            entry
                .get("id")
                .and_then(|id| id.as_str())
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .ok_or_else(|| format!("agy --output-format json models listed a model with no id: {entry}"))
        })
        .collect()
}

/// The models `opencode models` reported. That command knows which providers
/// the user is actually authenticated for, which no static table could.
pub(crate) fn cached_opencode_rows() -> Vec<(Backend, String, String)> {
    cached_opencode_models()
        .into_iter()
        .map(|entry| {
            let provider = entry.id.split('/').next().unwrap_or_default().to_string();
            (Backend::Opencode, entry.id, provider)
        })
        .collect()
}

/// One model `opencode models --verbose` lists and the efforts it runs at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OpencodeModel {
    pub(crate) id: String,
    pub(crate) efforts: Vec<EffortLevel>,
}

fn cached_opencode_models() -> Vec<OpencodeModel> {
    maybe_refresh_opencode_models_cache();
    let Some(path) = opencode_models_cache_path() else {
        return Vec::new();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    parse_opencode_models(&raw)
}

/// `opencode models --verbose`: each model's `provider/model` id on a line of
/// its own, then its JSON, closed by a `}` line. A model's `variants` are the
/// reasoning levels it runs at, by name; those Rudder names are its efforts.
/// src/models.ts parseOpencodeModels reads the same output for the app.
pub(crate) fn parse_opencode_models(raw: &str) -> Vec<OpencodeModel> {
    let lines: Vec<&str> = raw.lines().collect();
    let mut models = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let id = lines[index].trim();
        let is_id = id.contains('/')
            && !id.contains(char::is_whitespace)
            && !id.contains(|ch: char| "{}\"".contains(ch));
        if !is_id || lines.get(index + 1) != Some(&"{") {
            index += 1;
            continue;
        }
        let Some(close) = lines[index + 1..].iter().position(|line| *line == "}") else {
            break;
        };
        let end = index + 1 + close;
        let body = lines[index + 1..=end].join("\n");
        let named: Vec<EffortLevel> = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|value| value.get("variants").and_then(|v| v.as_object()).cloned())
            .map(|variants| variants.keys().filter_map(|name| EffortLevel::parse(name)).collect())
            .unwrap_or_default();
        let efforts = [
            EffortLevel::Low,
            EffortLevel::Medium,
            EffortLevel::High,
            EffortLevel::XHigh,
            EffortLevel::Max,
        ]
        .into_iter()
        .filter(|level| named.contains(level))
        .collect();
        models.push(OpencodeModel { id: id.to_string(), efforts });
        index = end + 1;
    }
    models
}

pub(crate) fn is_excluded_openai_text_model(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    [
        "embedding",
        "image",
        "audio",
        "tts",
        "whisper",
        "transcribe",
        "translation",
        "moderation",
        "rerank",
        "realtime",
        "dall-e",
        "search",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

pub(crate) fn is_gpt_text_model(id: &str) -> bool {
    id.strip_prefix("gpt-")
        .and_then(|rest| rest.chars().next())
        .is_some_and(|ch| ch.is_ascii_digit())
}

pub(crate) fn is_o_series_model(id: &str) -> bool {
    id.strip_prefix('o')
        .and_then(|rest| rest.chars().next())
        .is_some_and(|ch| ch.is_ascii_digit())
}

pub(crate) fn gpt_version_score(id: &str) -> i32 {
    let Some(rest) = id.strip_prefix("gpt-") else {
        return 0;
    };
    let mut major = String::new();
    let mut chars = rest.chars().peekable();
    while let Some(ch) = chars.peek().copied() {
        if ch.is_ascii_digit() {
            major.push(ch);
            chars.next();
        } else {
            break;
        }
    }
    if major.is_empty() {
        return 0;
    }
    let mut minor = String::new();
    if matches!(chars.peek(), Some('.') | Some('-')) {
        chars.next();
        while let Some(ch) = chars.peek().copied() {
            if ch.is_ascii_digit() {
                minor.push(ch);
                chars.next();
            } else {
                break;
            }
        }
    }
    let major = major.parse::<i32>().unwrap_or(0);
    let minor = minor.parse::<i32>().unwrap_or(0);
    20 + major * 20 + minor
}

pub(crate) fn models_dev_cache_path() -> Option<PathBuf> {
    // Treat an EMPTY RUDDER_HOME as unset (matching `config.rs`), or the cache would
    // resolve to a cwd-relative `models-dev.json` and split from the config it pairs with.
    std::env::var_os("RUDDER_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".rudder")))
        .map(|home| home.join("models-dev.json"))
}

pub(crate) fn backend_for_model(model: &str) -> Backend {
    // Routed aliases (`morph/kimi`) are Claude Code even with a slash.
    if rudder_native::openrouter::OpenRouterModel::parse(model).is_some() {
        return Backend::Claude;
    }
    // A provider-qualified id ("anthropic/claude-sonnet-4-5") is opencode's shape;
    // neither claude nor codex names a model with a slash.
    if model.contains('/') {
        return Backend::Opencode;
    }
    if model.starts_with("gpt-") || model.contains("codex") || is_o_series_model(model) {
        Backend::Codex
    } else if model.starts_with("gemini-") {
        Backend::Antigravity
    } else {
        Backend::Claude
    }
}

#[cfg(test)]
mod observed_model_tests {
    use super::*;

    #[test]
    fn a_model_switched_inside_the_agent_replaces_the_launch_model() {
        let update = |current, observed| observed_model_update(Backend::Claude, current, observed);
        assert_eq!(update("opus", "claude-fable-5-2"), Some("claude-fable-5-2".into()));
        assert_eq!(update("opus[1m]", "claude-opus-5-5"), None);
        assert_eq!(update("claude-opus-5-5", "claude-opus-5-5-20260801"), None);
        assert_eq!(update("sonnet", "claude-haiku-4-5-20251001"), Some("claude-haiku-4-5".into()));
        assert_eq!(update("kimi", "claude-fable-5-2"), None);
        assert_eq!(update("opusplan", "claude-fable-5-2"), None);
        assert_eq!(
            observed_model_update(Backend::Codex, "gpt-6.1-sol", "gpt-6-astra"),
            Some("gpt-6-astra".into())
        );
        assert_eq!(agent_model_label(Backend::Claude, "claude-fable-5-2", None), "claude fable-5-2(auto)");
    }
}
