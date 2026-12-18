//! Keep one claimed request while a picker closes or a draft settles.
//! Only this event loop can inspect the actual pane immediately before a key.
use super::*;
use sha2::{Digest, Sha256};

pub(super) struct HeldInput {
    pub run_id: String,
    pub due: Instant,
    instance: String,
    sequence: u64,
    kind: String,
    request: String,
    text: String,
    deadline: Instant,
}

impl App {
    pub(super) fn input_protected(&self, index: usize) -> bool {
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

    pub(super) fn input_in_flight(&self, index: usize) -> bool {
        let id = &self.agents[index].id;
        self.input_protected(index)
            || self.held_inputs.iter().any(|i| &i.run_id == id)
            || self.pending_enters.iter().any(|p| &p.run_id == id)
            || self.pending_interrupt_escs.iter().any(|p| &p.run_id == id)
            || self
                .pending_deliveries
                .iter()
                .any(|p| &p.message.run_id == id)
    }

    /// A dismissal refers to a particular live picker. No terminal contents
    /// leave the pane. Every redraw, resize, replacement or key retires the id.
    pub(super) fn dismissible_picker_at(&mut self, id: &str) -> Option<String> {
        let index = self.agents.iter().position(|run| run.id == id)?;
        if self.input_in_flight(index) {
            return None;
        }
        let run = &mut self.agents[index];
        if run.is_orchestrator() || run.plain_process {
            return None;
        }
        let pane = run.terminal.as_mut()?;
        if pane.has_pending_output()
            || pane.is_output_only()
            || !matches!(pane.execution_profile(), None | Some("native"))
            || !matches!(pane.try_wait(), Ok(None))
        {
            return None;
        }
        let lines = pane.live_lines_snapshot();
        if terminal_composer_blocked(run.backend, &lines) != Some(InputBlock::MenuOpen)
            || (run.backend == Backend::Codex && codex_paused_goal_dialog(&lines))
            || !dismissible_picker(&lines)
            || composer_has_draft(run.backend, &pane.live_styled_snapshot())
            || pane.has_pending_output()
        {
            return None;
        }
        let mut revision = Sha256::new();
        revision.update(id.as_bytes());
        revision.update([0]);
        revision.update(pane.instance_id().as_bytes());
        revision.update(pane.input_sequence().to_le_bytes());
        revision.update(pane.render_generation().to_le_bytes());
        Some(format!("{:x}", revision.finalize()))
    }

    /// Only an explicit request from the review UI can dismiss a picker.
    /// Success records one key write. The caller must check whether it closed.
    pub(super) fn deliver_dismiss_picker_request(
        &mut self,
        task_id: &str,
        revision: &str,
    ) -> SteerDelivery {
        let changed = || {
            SteerDelivery::Failed(
                FailCode::Refused,
                "The menu changed. Check the terminal before trying again.".to_owned(),
            )
        };
        if self.dismissible_picker_at(task_id).as_deref() != Some(revision) {
            return changed();
        }
        let Some(run) = self.agents.iter_mut().find(|run| run.id == task_id) else {
            return changed();
        };
        let Some(pane) = run.terminal.as_mut() else {
            return changed();
        };
        if pane.has_pending_output() {
            return changed();
        }
        if pane.write_input(b"\x1b").is_err() {
            return SteerDelivery::Failed(
                FailCode::Refused,
                "Couldn't confirm the key press. Check the terminal.".to_owned(),
            );
        }
        run.last_worker_input_at = Some(Instant::now());
        self.dirty = true;
        SteerDelivery::Delivered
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
        {
            return false;
        }
        let blocked = self.composer_blocked_at(index);
        let run = &mut self.agents[index];
        let Some(pane) = run.terminal.as_mut() else {
            return false;
        };
        // Terminal reads drain a bounded batch. A frame with unread output
        // could still contain an old draft or have a picker about to appear.
        if !matches!(
            blocked,
            Some(InputBlock::MenuOpen | InputBlock::ComposerNotEmpty)
        ) && !pane.has_pending_output()
        {
            return false;
        }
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
            let result = match self.recheck_input(&input, now) {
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
        input: &HeldInput,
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
        let lines = pane.live_screen_lines();
        let blocker = Self::composer_block_snapshot(run.backend, pane, &lines);
        if pane.has_pending_output() {
            return if now < input.deadline {
                Ok(false)
            } else {
                Err(changed)
            };
        }
        if let Some(block) = blocker {
            if now >= input.deadline
                || !matches!(block, InputBlock::MenuOpen | InputBlock::ComposerNotEmpty)
            {
                return Err((block.code(), block.reason()));
            }
            // A picker may be closing. Let it settle on its own. A footer
            // describing Esc is not permission to dismiss the user's menu.
            return Ok(false);
        }
        if terminal_input_ready(run.backend, &lines) {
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
        if !pane.has_pending_output()
            && terminal_at_idle_prompt(run.backend, &lines)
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
    let Some(footer) = lines.iter().rev().find(|line| !line.trim().is_empty()) else {
        return false;
    };
    matches!(
        footer.trim().to_ascii_lowercase().as_str(),
        "enter to select · esc to close"
            | "enter to select · esc to go back"
            | "type to filter · enter to select · esc to close"
            | "enter select · esc back"
            | "enter/space to change · / to search · esc to close"
    )
}
