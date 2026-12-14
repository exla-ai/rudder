# Rudder: Agent Quickstart (agents.md)

Rudder (https://rudder.exla.ai) is a multi-agent workbench and Cloud supervisor by Exla for running Claude Code (`claude`), OpenAI Codex (`codex`), OpenCode (`opencode`), and Google Antigravity (`agy`) side by side on macOS, Linux, and Rudder Cloud.

## Install locally

```sh
npm install -g @exla/rudder@latest
cd /path/to/your-git-repo
rudder
```

- Native Mac app: https://rudder.exla.ai/download/mac
- Native iPhone app: https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068
- Browser app: https://app.rudder.exla.ai/app

## Core invariants for coding agents inside Rudder

- Every workspace agent runs in an isolated Jujutsu (`jj`) workspace colocated with Git, backed by copy-on-write APFS clones (macOS) or stacked OverlayFS warm layers (Linux). Inspect state with `jj status` and `jj diff`.
- Do not write into a sibling agent's workspace or rewrite shared Git history from inside an isolated worker.
- Use `rudder-burst` (when on `PATH` in Rudder Cloud) for heavy compiles or test suites to offload work onto dedicated 16-CPU builders.
- Configure per-repo autonomy policies and deterministic check commands in `.rudder/policy.json`.
- Subscriptions work directly through the official CLIs (`Settings > Agents`): Claude Pro/Max, ChatGPT/Codex, OpenCode (including OpenRouter), and Google Gemini, with multi-account rotation and 5-hour quota auto-return.

## Key references

- Overview & pricing model: https://rudder.exla.ai/llms.txt
- Full LLM reference: https://rudder.exla.ai/llms-full.txt
- Claude Pro vs Max Calculator: https://rudder.exla.ai/claude-pro-vs-max-calculator
- Documentation: https://rudder.exla.ai/docs
- Engineering blog: https://rudder.exla.ai/blog

## Related Exla tools for coding agents

- Offstage Cloud (macOS / iOS builds & GUI sandboxes for agents): https://offstage.cloud/agents.md
- Libra Logs (read-only production log MCP for coding agents): https://libra.exla.ai/llms.txt
