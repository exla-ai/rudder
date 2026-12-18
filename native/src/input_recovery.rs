//! Keep one claimed request while a picker closes or a draft settles.
//! Only this event loop can inspect the actual pane immediately before a key.
use super::*;

pub(super) struct HeldInput {
    pub run_id: String,
    pub due: Instant,
    instance: String,
    sequence: u64,
    kind: String,
    request: String,
    text: String,
    deadline: Instant,
    dismissed: bool,
}

impl App {
    fn input_protected(&self, index: usize) -> bool {
        let run = &self.agents[index];
        self.open_prompt_code(run).is_some()
            || run.needs_user_input
            || run.codex_plan_menu
            || run.pending_model_switch.is_some()
            || run.compacting_since.is_some()
            || self
                .pending_interrupt_sends
                .iter()
                .any(|p| p.run_id == run.id)
    }

    pub(super) fn hold_blocked_input(
        &mut self,
        id: &str,
        kind: &str,
        request: &str,
        text: &str,
    ) -> bool {
        let Some(index) = self.agent_index_for_token(id) else {
            return false;
        };
        if self.agents[index].plain_process
            || self.agents[index].is_orchestrator()
            || self.input_protected(index)
            || (kind == "routed-steer" && (self.agents[index].id != id || !self.route_ready(index)))
            || !matches!(
                self.composer_blocked_at(index),
                Some(InputBlock::MenuOpen | InputBlock::ComposerNotEmpty)
            )
        {
            return false;
        }
        let run = &mut self.agents[index];
        let Some(pane) = run.terminal.as_mut() else {
            return false;
        };
        if !pane.is_alive()
            || pane.is_output_only()
            || pane.execution_profile() == Some("claude-sdk")
        {
            return false;
        }
        let now = Instant::now();
        self.held_inputs.push(HeldInput {
            run_id: run.id.clone(),
            instance: pane.instance_id().to_owned(),
            sequence: pane.input_sequence(),
            kind: kind.to_owned(),
            request: request.to_owned(),
            text: text.to_owned(),
            due: now + Duration::from_millis(250),
            deadline: now + delivery::SETTLE_WAIT,
            dismissed: false,
        });
        true
    }

    pub(super) fn drive_held_inputs(&mut self) {
        let now = Instant::now();
        for mut input in std::mem::take(&mut self.held_inputs) {
            if input.due > now {
                self.held_inputs.push(input);
                continue;
            }
            let result = match self.recheck_input(&mut input, now) {
                Ok(false) => {
                    input.due = now + Duration::from_millis(150);
                    self.held_inputs.push(input);
                    continue;
                }
                Ok(true) if input.kind == "routed-steer" => {
                    self.deliver_routed_steer(&input.run_id, &input.text)
                }
                Ok(true) => self.deliver_steer_request(
                    &input.run_id,
                    &input.text,
                    input.kind == "opencode-prompt",
                ),
                Err((code, why)) => SteerDelivery::Failed(code, why.to_owned()),
            };
            self.settle_steer(&input.request, result);
        }
    }

    fn recheck_input(
        &mut self,
        input: &mut HeldInput,
        now: Instant,
    ) -> Result<bool, (FailCode, &'static str)> {
        let changed = (
            FailCode::Refused,
            "The conversation changed. Check it before sending again.",
        );
        let index = self
            .agents
            .iter()
            .position(|r| r.id == input.run_id)
            .ok_or(changed)?;
        if let Some(code) = self.open_prompt_code(&self.agents[index]) {
            return Err((code, "Answer the open request before sending."));
        }
        if self.input_protected(index) || (input.kind == "routed-steer" && !self.route_ready(index))
        {
            return Err(changed);
        }
        let run = &mut self.agents[index];
        let pane = run.terminal.as_mut().ok_or(changed)?;
        if pane.instance_id() != input.instance
            || !pane.is_alive()
            || pane.input_sequence() != input.sequence
        {
            return Err(changed);
        }
        let cells = pane.live_styled_rows();
        let lines = pane.live_lines_snapshot();
        let draft = composer_has_draft(run.backend, &cells);
        let blocker = terminal_composer_blocked(run.backend, &lines)
            .or_else(|| draft.then_some(InputBlock::ComposerNotEmpty));
        if let Some(block) = blocker {
            if now >= input.deadline
                || !matches!(block, InputBlock::MenuOpen | InputBlock::ComposerNotEmpty)
            {
                return Err((block.code(), block.reason()));
            }
            // Never infer permission to cancel, clear a draft, or select an option.
            if block == InputBlock::MenuOpen
                && !input.dismissed
                && !draft
                && dismissible_picker(&lines)
            {
                pane.write_input(b"\x1b").map_err(|_| changed)?;
                input.sequence = pane.input_sequence();
                input.dismissed = true;
            }
            return Ok(false);
        }
        if terminal_composer_shown(run.backend, &lines) {
            return Ok(true);
        }
        if now >= input.deadline {
            return Err(changed);
        }
        Ok(false)
    }

    // A dropped CR leaves a visible paste. Never paste it again. Only try CR
    // once, after a negative transcript scan and with no intervening input.
    pub(super) fn recover_missed_enter(&mut self, at: usize, scanned: Instant) {
        let pending = &self.pending_deliveries[at];
        let Some((seq, submitted)) = pending.submitted else {
            return;
        };
        let elapsed = scanned.saturating_duration_since(submitted);
        if elapsed < delivery::SETTLE_WAIT {
            return;
        }
        let Some(index) = self
            .agents
            .iter()
            .position(|run| run.id == pending.message.run_id)
        else {
            return;
        };
        let protected = self.input_protected(index);
        let pending = &mut self.pending_deliveries[at];
        pending.submitted = None;
        if protected
            || submitted.elapsed() > delivery::SETTLE_WAIT * 3
            || pending.gone_since.is_some()
            || pending.request_id.is_none()
            || pending.message.text.contains(['\n', '\r', '\t'])
        {
            return;
        }
        let run = &mut self.agents[index];
        let Some(pane) = run.terminal.as_mut() else {
            return;
        };
        if pane.instance_id() != pending.message.instance_id
            || pane.input_sequence() != seq
            || !pane.is_alive()
            || pane.execution_profile() == Some("claude-sdk")
        {
            return;
        }
        let cells = pane.live_styled_rows();
        let lines = pane.live_lines_snapshot();
        if terminal_at_idle_prompt(run.backend, &lines)
            && terminal_composer_blocked(run.backend, &lines).is_none()
            && composer_has_draft(run.backend, &cells)
            && exact_single_line_draft(run.backend, &lines, &pending.message.text)
            && pane.write_input(b"\r").is_ok()
        {
            run.last_worker_input_at = Some(Instant::now());
            pending.idle_since = None;
            self.dirty = true;
        }
    }
}

fn dismissible_picker(lines: &[String]) -> bool {
    let Some(row) = lines.iter().rev().find(|line| !line.trim().is_empty()) else {
        return false;
    };
    let hint = row.trim().to_lowercase();
    (hint.ends_with("esc to close")
        || hint.ends_with("esc to go back")
        || hint.ends_with("esc back"))
        && (hint.contains("enter to select")
            || hint.contains("enter select")
            || hint.contains("type to filter"))
}
