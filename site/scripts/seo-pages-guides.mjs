// Enriched technical guides and the /guides hub for rudder.exla.ai.
// Plain, concrete engineering prose. Zero em dashes.

export const GUIDE_PAGES = [
  {
    slug: "claude-code-remote-control",
    navLabel: "Claude Code & Codex on your phone",
    kicker: "mobile & cloud",
    title: "Claude Code Remote Control & Codex Mobile: Steer Agents from Your Phone (2026) · Rudder",
    ogTitle: "Claude Code Remote Control & Codex Mobile · Steer Coding Agents from Your Phone",
    description:
      "Compare built-in claude remote-control, SSH + tmux + Tailscale, and Rudder Cloud + iPhone App Store app for steering Claude Code, OpenAI Codex, OpenCode, and Gemini with your laptop closed.",
    h1: "Claude Code Remote Control and Codex Mobile: Steer Agents from Your Phone",
    lede:
      "Checking a long-running coding session from your phone should not require pinching into an 80-column SSH window or leaving your MacBook lid propped open on a desk. Here is how built-in claude remote-control, SSH + tmux + Tailscale, and Rudder compare in practice.",
    toc: [
      ["three-ways", "Three ways to steer from mobile"],
      ["limits", "Where built-in remote control stops"],
      ["codex-mobile", "Codex, OpenCode, and Gemini on iPhone"],
      ["notifications-previews", "Push alerts, voice, and Tailscale previews"],
      ["setup", "5-minute phone-first setup"],
      ["faq", "Frequently asked questions"],
    ],
    body: `
<h2 id="three-ways">Three ways to steer coding agents from your phone</h2>
<div class="table-wrap">
  <table class="docs-table">
    <thead>
      <tr>
        <th>Setup</th>
        <th>Harnesses supported</th>
        <th>Parallel sessions</th>
        <th>Works with laptop closed</th>
        <th>Phone UX</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><code>claude remote-control</code></td>
        <td>Claude Code only</td>
        <td>1 local session per machine</td>
        <td>No (process pauses on sleep)</td>
        <td>claude.ai web / Claude iOS session view</td>
      </tr>
      <tr>
        <td>SSH + tmux + Tailscale</td>
        <td>Any CLI (Claude, Codex, OpenCode, agy)</td>
        <td>Manual tmux windows + worktrees</td>
        <td>Only if you maintain an always-on server</td>
        <td>Tiny terminal grid, no push alerts, manual diffing</td>
      </tr>
      <tr>
        <td>Rudder (Mac + iPhone + Cloud)</td>
        <td>Claude Code, Codex, OpenCode, Gemini</td>
        <td>Unlimited isolated <code>jj</code> workspaces</td>
        <td>Yes (start on Cloud or move with <code>H</code>)</td>
        <td>Native iOS app, push notifications, voice, tap cards, diff &amp; preview viewer</td>
      </tr>
    </tbody>
  </table>
</div>

<h2 id="limits">Where built-in <code>claude remote-control</code> works well and where it stops</h2>
<p>
  Anthropic's built-in <code>claude remote-control</code> (and <code>/remote-control</code> inside a live session) bridges a local terminal session to a <code>claude.ai/code/session_...</code> URL. If you run one Claude Code session at your desk and walk out for ten minutes while your Mac stays awake, it works with zero extra software.
</p>
<p>
  Teams hit four walls as soon as they rely on mobile steering daily:
</p>
<ol>
  <li><strong>One local session per machine:</strong> If you have four parallel features running in separate workspaces, built-in remote control does not give you a unified project inbox or per-branch diff review.</li>
  <li><strong>Laptop sleep kills the loop:</strong> Closing your MacBook lid suspends local processes, drops active test runs, and stalls background subagents until you reopen the machine.</li>
  <li><strong>Claude-only:</strong> If you also run OpenAI Codex, OpenCode (with OpenRouter models like GLM-5.3), or Google Antigravity (<code>agy</code>), you still have no mobile app for those sessions.</li>
  <li><strong>No live web-server previews:</strong> Reading "the UI looks fixed" in chat is not the same as tapping through a running Next.js or Vite branch on your phone before approving the merge.</li>
</ol>

<h2 id="codex-mobile">Running OpenAI Codex, OpenCode, and Gemini on iPhone</h2>
<p>
  Developers searching for a Codex iOS app or mobile Claude Code client usually want three concrete things on a 6-inch screen: readable tool calls, one-tap approval cards, and clean diff inspection.
</p>
<ul>
  <li><strong>Native prompt cards instead of raw keystrokes:</strong> When Claude Code calls <code>AskUserQuestion</code>, Codex opens <code>request_user_input</code> or a Plan confirmation, or Gemini calls <code>ask_question</code>, Rudder renders a native touch card above the message bar so you tap an option or dictate a reply in one gesture.</li>
  <li><strong>Move live work between laptop and Cloud (<code>H</code>):</strong> Start a refactor on your MacBook, press <code>H</code> to hand the workspace and live session off to your Cloud machine, shut your laptop, and steer the rest of the run from the <a href="https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068">Rudder iPhone app</a>.</li>
  <li><strong>Unified inbox across every harness:</strong> See every Claude Code, Codex, OpenCode, and Gemini thread sorted by live reply activity, with pinned threads and instant switching. Read <a href="/blog/routing-messages-to-agent-threads">How Rudder Routes Work to Agent Threads</a>.</li>
</ul>

<h2 id="notifications-previews">Push notifications, voice replies, and private Tailscale previews</h2>
<ul>
  <li><strong>Coalesced iPhone notifications:</strong> Each active agent updates a deterministic per-agent alert grouped by project. You see the exact question, diff readiness, or 5-hour usage limit without notification spam, and alerts auto-clear when you open the thread. See the <a href="/claude-code-usage-limit">Usage Limits &amp; Notifications guide</a>.</li>
  <li><strong>Voice steering:</strong> Dictate follow-up instructions hands-free on iPhone (including on the go) to keep parallel workspaces unblocked without typing long technical replies on a phone keyboard.</li>
  <li><strong>Private Tailscale dev previews:</strong> When an agent starts a dev server on your Rudder Cloud machine, Rudder serves it over your private Tailscale HTTPS tailnet so you can inspect the exact branch in Mobile Safari without exposing public ports.</li>
</ul>

<h2 id="setup">5-minute phone-first setup</h2>
<ol>
  <li>Install <a href="https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068">Rudder on the iOS App Store</a> (or open <a href="/app">app.rudder.exla.ai</a> / download the <a href="/download/mac?from=claude-code-remote-control">Mac app</a>).</li>
  <li>Connect GitHub and pick a repository on your Rudder Cloud machine, or run <code>npm install -g @exla/rudder@latest &amp;&amp; rudder</code> inside any local repo.</li>
  <li>Sign in to your existing Claude, ChatGPT/Codex, OpenRouter, or Gemini accounts once under <code>Settings &gt; Agents</code>.</li>
  <li>Start two or four tasks in parallel, lock your laptop, and approve prompts or diffs from your phone. Full walkthrough: <a href="/docs/setup">Phone-first setup docs</a>.</li>
</ol>
`,
    ctaTitle: "Steer Claude Code, Codex, OpenCode, and Gemini from your iPhone.",
    ctaBody: "Keep agents running on Cloud with your laptop closed, tap to approve prompts, and preview branches over private Tailscale links.",
    faqs: [
      {
        q: "Can I use Claude Code from my iPhone with my laptop closed?",
        a: "Yes. Run your agents on a persistent Rudder Cloud machine (or move a local session to Cloud with H), close your laptop, and steer every thread from the native Rudder iOS app.",
      },
      {
        q: "Is there a mobile app for OpenAI Codex CLI?",
        a: "Rudder's native iPhone app (App Store id6839510068) runs the real OpenAI Codex CLI alongside Claude Code, OpenCode, and Gemini with structured prompt cards, diff viewing, and push notifications.",
      },
      {
        q: "How is Rudder different from SSH + tmux on Tailscale?",
        a: "Instead of squinting at raw terminal panes over mobile SSH, Rudder gives you structured chat threads, tap-to-answer permission cards, isolated jj workspaces, readable diffs, coalesced push alerts, and private Tailscale web previews.",
      },
      {
        q: "Do I need to expose my dev server to the public internet to preview it on my phone?",
        a: "No. Rudder Cloud previews stay private inside your personal Tailscale tailnet over HTTPS.",
      },
      {
        q: "Does Rudder use my existing Claude and ChatGPT subscriptions?",
        a: "Yes. You sign in with the official Claude, Codex, OpenCode, and Gemini CLIs using the plans you already pay for.",
      },
    ],
  },

  {
    slug: "parallel-coding-agents",
    navLabel: "Parallel agents without collisions",
    kicker: "isolation & vcs",
    title: "Parallel Coding Agents without Branch Collisions: Subagents vs Worktrees vs jj (2026) · Rudder",
    ogTitle: "Parallel Coding Agents without Branch Collisions · Subagents vs Git Worktrees vs jj",
    description:
      "How to run multiple Claude Code, Codex, OpenCode, and Gemini agents on one repository without overwriting files: comparing subagents, agent teams, git worktrees, and colocated Jujutsu (jj) warm workspaces.",
    h1: "Running Parallel Coding Agents without Branch Collisions",
    lede:
      "Opening two coding-agent terminals in the same Git checkout fails fast: one agent rewrites a file while the other runs git checkout or breaks the test build. Here is an engineering comparison of the four isolation models teams use today, and why colocated Jujutsu (jj) with copy-on-write warm forks scales cleanly.",
    toc: [
      ["why-agents-collide", "Why two terminals collide"],
      ["isolation-models", "Subagents vs worktrees vs jj"],
      ["warm-forks", "Warm copy-on-write build caches"],
      ["runner-comparison", "Comparing parallel agent runners"],
      ["plan-dag", "Decomposing features with /plan"],
      ["faq", "Frequently asked questions"],
    ],
    body: `
<h2 id="why-agents-collide">Why two coding agents in one directory collide</h2>
<p>
  Git assumes one working tree and one mutable <code>HEAD</code> per checkout. When Agent A edits <code>src/auth.ts</code> and runs tests while Agent B modifies <code>package.json</code> or switches branches in the same folder, three failures happen immediately:
</p>
<ul>
  <li><strong>Dirty-tree cross-contamination:</strong> Agent A's test runner fails because of Agent B's half-written edit, sending Agent A off to debug code it did not touch.</li>
  <li><strong><code>.git/index.lock</code> races:</strong> Concurrent <code>git status</code>, <code>git add</code>, and <code>git commit</code> calls fail on Git's single index lock file.</li>
  <li><strong>Tangled diffs:</strong> Reviewing or reverting one agent's work becomes impossible once edits interleave in one working tree.</li>
</ul>

<h2 id="isolation-models">Subagents vs agent teams vs git worktrees vs colocated jj</h2>
<div class="table-wrap">
  <table class="docs-table">
    <thead>
      <tr>
        <th>Model</th>
        <th>Filesystem isolation</th>
        <th>Build cache startup</th>
        <th>Cross-harness</th>
        <th>Best use case</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>In-process subagents</td>
        <td>None (shared directory)</td>
        <td>Instant (same dir)</td>
        <td>Single CLI only</td>
        <td>Read-only research or disjoint single-file edits</td>
      </tr>
      <tr>
        <td>Agent teams (shared repo)</td>
        <td>Prompt coordination only</td>
        <td>Instant</td>
        <td>Single CLI only</td>
        <td>Tightly coupled exploratory sessions</td>
      </tr>
      <tr>
        <td>Raw <code>git worktree</code></td>
        <td>Separate directory per branch</td>
        <td>Cold (reinstalls <code>node_modules</code> / <code>target/</code>)</td>
        <td>Manual</td>
        <td>2 long-lived branches on small repos</td>
      </tr>
      <tr>
        <td>Colocated <code>jj</code> + OverlayFS / APFS (Rudder)</td>
        <td>Lock-free isolated workspace per agent</td>
        <td>Warm zero-copy fork in milliseconds</td>
        <td>Claude, Codex, OpenCode, Gemini</td>
        <td>Running 3 to 10+ parallel feature/fix agents daily</td>
      </tr>
    </tbody>
  </table>
</div>

<h2 id="warm-forks">Why warm copy-on-write forks change daily velocity</h2>
<p>
  The hidden tax of <code>git worktree</code> is not creating the folder; it is waiting 3 minutes for <code>npm ci</code>, <code>cargo check</code>, or SwiftPM resolution in every new worktree.
</p>
<p>
  Rudder solves this at the filesystem layer: on Linux Cloud machines it stacks warm <code>.warm/&lt;key&gt;</code> OverlayFS layers inside private user namespaces; on macOS it uses APFS <code>clonefile(2)</code> copy-on-write clones. Every new agent workspace starts with dependencies and compiled artifacts already warm, while writes land only in that agent's private upper layer. When the agent finishes, Rudder snapshots only the upper delta via colocated Jujutsu (<code>jj</code>) and lets you inspect the diff (<code>m</code>) and merge cleanly back to <code>main</code> (<code>m</code> again).
</p>
<p>
  Read the full kernel and storage write-ups: <a href="/blog/zero-copy-jj-overlay-workspaces">Zero-Copy OverlayFS &amp; APFS Forks</a>, <a href="/blog/rust-vfs-content-addressed-warm-forks">Rust VFS &amp; Content-Addressed Store</a>, and <a href="/blog/colocating-jj-and-git-vcs-bridge">Colocating jj and Git</a>.
</p>

<h2 id="runner-comparison">Comparing parallel coding-agent runners</h2>
<p>
  If you are evaluating specific multi-agent tools built on top of worktrees or isolated workspaces, see our dedicated side-by-side pages:
</p>
<ul>
  <li><a href="/t3-code-alternative">Rudder vs T3 Code</a> (real CLIs, warm jj isolation, Cloud + iPhone)</li>
  <li><a href="/conductor-alternative">Rudder vs Conductor</a> (warm forks vs cold worktrees, Linux + Cloud + iPhone)</li>
  <li><a href="/claude-squad-alternative">Rudder vs Claude Squad &amp; Superset</a> (native PTY state parsing vs tmux)</li>
  <li><a href="/blog/rudder-vs-conductor-t3-code-claude-squad-superset">Full 5-tool systems comparison matrix</a></li>
</ul>

<h2 id="plan-dag">Decomposing multi-part features with <code>/plan</code></h2>
<p>
  When a task spans backend, API, UI, and tests, typing <code>/plan</code> inside Rudder builds a dependency graph (DAG) of isolated worker agents. Independent slices run in parallel in separate <code>jj</code> workspaces, dependent slices start automatically once their upstream slice merges, and each worker can run whichever model fits best (Claude Code, Codex, OpenCode, or Gemini). See the <a href="/docs/plans">Plans and DAG documentation</a> and <a href="/docs/workspaces">Workspaces guide</a>.
</p>
`,
    ctaTitle: "Spin up four isolated coding agents in seconds, with zero cold rebuilds.",
    ctaBody: "Rudder colocates jj with your existing Git repo and runs Claude Code, Codex, OpenCode, and Gemini side by side.",
    faqs: [
      {
        q: "Will colocating Jujutsu (jj) break GitHub, CI, or teammates who only use Git?",
        a: "No. Colocated jj stores its metadata alongside .git and keeps standard Git commits and branches synchronized. Teammates and CI pipelines never see or need jj.",
      },
      {
        q: "How many parallel coding agents can run on one repository in Rudder?",
        a: "Because warm copy-on-write forks do not duplicate full dependency trees on disk, developers routinely run 4 to 10 isolated agents concurrently across local machines and Rudder Cloud.",
      },
      {
        q: "What happens if two parallel agents edit the same file?",
        a: "Neither agent overwrites the other while working. When you merge the first workspace onto main and then review the second with m, Rudder surfaces the clean conflict diff so you resolve or ask an agent to rebase cleanly.",
      },
      {
        q: "Can different parallel agents in one project use different models?",
        a: "Yes. One workspace can run Claude Opus 5.5, another OpenAI Codex Astra 6.3, another OpenCode with GLM-5.3 on OpenRouter, and another Gemini Antigravity simultaneously.",
      },
      {
        q: "How do I avoid blowing through my Claude 5-hour quota when running parallel agents?",
        a: "Pair parallel workspaces with Rudder's multi-account rotation and Codex/OpenCode fallback, and model your plan in the Claude Pro vs Max Calculator.",
      },
    ],
  },

  {
    slug: "claude-code-vs-codex-vs-opencode",
    navLabel: "Claude Code vs Codex vs OpenCode",
    kicker: "multi-harness",
    title: "Claude Code vs Codex vs OpenCode vs Antigravity CLI (2026 Comparison) · Rudder",
    ogTitle: "Claude Code vs OpenAI Codex vs OpenCode vs Antigravity CLI (2026)",
    description:
      "Side-by-side engineering comparison of Claude Code, OpenAI Codex CLI, OpenCode (including OpenRouter GLM-5.3), and Google Antigravity (agy CLI): models, billing, sandboxing, hooks, and cross-harness handoffs.",
    h1: "Claude Code vs Codex vs OpenCode vs Antigravity CLI",
    lede:
      "In 2026, strong engineering teams rarely standardize on one coding CLI. Each harness has distinct strengths in reasoning style, subscription economics, sandboxing, and provider flexibility. Here is how Claude Code, OpenAI Codex, OpenCode, and Google Antigravity compare when you run all four side by side.",
    toc: [
      ["matrix", "Four-harness engineering comparison"],
      ["strengths", "Where each harness wins"],
      ["billing", "Subscription vs API and OpenRouter economics"],
      ["handoffs", "Switching harnesses mid-task without losing context"],
      ["try", "Run all four in one workbench"],
      ["faq", "Frequently asked questions"],
    ],
    body: `
<h2 id="matrix">Four-harness engineering comparison</h2>
<div class="table-wrap">
  <table class="docs-table">
    <thead>
      <tr>
        <th>Dimension</th>
        <th>Claude Code (<code>claude</code>)</th>
        <th>OpenAI Codex (<code>codex</code>)</th>
        <th>OpenCode (<code>opencode</code>)</th>
        <th>Antigravity (<code>agy</code>)</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Primary models</td>
        <td>Claude Opus &amp; Sonnet</td>
        <td>Codex / Astra 6.x reasoning models</td>
        <td>Provider-agnostic (OpenRouter, GLM-5.3, Anthropic, OpenAI, local)</td>
        <td>Gemini models</td>
      </tr>
      <tr>
        <td>Billing model</td>
        <td>Claude Pro ($20), Max 5x ($100), Max 20x ($200), or API</td>
        <td>ChatGPT Plus/Pro subscription or OpenAI API</td>
        <td>BYOK / OpenRouter / provider subscriptions</td>
        <td>Google subscription or Gemini API</td>
      </tr>
      <tr>
        <td>Extensibility</td>
        <td><code>CLAUDE.md</code>, MCP, lifecycle hooks, subagents</td>
        <td><code>AGENTS.md</code>, MCP, rollout logs, execpolicy</td>
        <td><code>opencode.json</code>, plugins, MCP, custom providers</td>
        <td><code>AGENTS.md</code>, MCP, native subagents &amp; skills</td>
      </tr>
      <tr>
        <td>Approval &amp; prompt flow</td>
        <td><code>PermissionRequest</code> &amp; <code>AskUserQuestion</code></td>
        <td>Plan mode &amp; <code>request_user_input</code></td>
        <td>Interactive TUI &amp; server events</td>
        <td><code>ask_question</code> &amp; tool approvals</td>
      </tr>
      <tr>
        <td>Best fit</td>
        <td>Iterative product engineering, refactoring, multi-file edits</td>
        <td>Deep algorithmic reasoning, tight diffs, long test verification</td>
        <td>Cost control, open-weight / OpenRouter models (e.g. GLM-5.3), custom gateways</td>
        <td>Large-context repo exploration, parallel subagent workflows</td>
      </tr>
    </tbody>
  </table>
</div>

<h2 id="strengths">Where each harness wins in real repositories</h2>
<ul>
  <li>
    <strong>Claude Code:</strong> Strongest interactive feel for UI iteration, fast multi-file edits, hook ecosystems, and clean repo conventions. Its main constraint under parallel load is the rolling 5-hour session cap on Pro and Max plans.
  </li>
  <li>
    <strong>OpenAI Codex CLI:</strong> Excels at long-horizon debugging, verification-heavy backend changes, and high-effort reasoning passes (<code>xhigh</code> / <code>ultra</code>). Pairing Codex with Claude Code gives you an independent second opinion on tricky bugs.
  </li>
  <li>
    <strong>OpenCode:</strong> The open-source, provider-agnostic workhorse. Point <code>opencode.json</code> at OpenRouter (for example <code>openrouter/z-ai/glm-5.3</code>), self-hosted endpoints, or alternate APIs when you want uncapped parallel worker throughput without hitting consumer subscription windows.
  </li>
  <li>
    <strong>Google Antigravity (<code>agy</code> CLI):</strong> Built for large context windows, rich built-in skills, and structured multi-agent delegation across big monorepos.
  </li>
</ul>

<h2 id="billing">Subscription vs API and OpenRouter economics</h2>
<p>
  Most solo engineers and small teams get far better unit economics by combining flat-rate subscriptions (Claude Max 5x + ChatGPT Plus/Pro) plus an OpenRouter credit balance for OpenCode overflow than by sending every token through raw Anthropic or OpenAI API billing.
</p>
<p>
  Use the <a href="/claude-pro-vs-max-calculator">Claude Pro vs Max Calculator</a> to model your 5-hour windows, and read the <a href="/claude-code-usage-limit">Claude Code Usage Limits guide</a> to set up automatic multi-account rotation and fallback.
</p>

<h2 id="handoffs">Switching harnesses mid-task without losing context</h2>
<p>
  The biggest waste in multi-model workflows is manually summarizing a 30-turn debugging session when you want Codex to audit Claude's patch or want OpenCode to finish a branch after hitting a 5-hour cap.
</p>
<p>
  In Rudder, every harness runs in the same colocated <code>jj</code> workspace layout. Moving a live chat from Claude Code to Codex, OpenCode, or Gemini builds a deterministic, zero-LLM handoff packet (recent conversation, touched files, current workspace diff, and open question) and resumes work in place without losing a single file change. Read the full engineering notes in <a href="/blog/cross-harness-handoffs-and-trajectory-forking">Switching Models Mid-Flight Without Losing Context</a>.
</p>

<h2 id="try">Run all four harnesses in one workbench</h2>
<pre><code><span class="prompt">$ </span>npm install -g @exla/rudder@latest
<span class="prompt">$ </span>cd ~/code/your-repo
<span class="prompt">$ </span>rudder</code></pre>
<p>
  Manage every account and verify credentials in one place under <code>Settings &gt; Agents</code> in the <a href="/claude-code-gui">Mac app</a>, browser app, or <a href="/claude-code-remote-control">iPhone app</a>.
</p>
`,
    ctaTitle: "Stop choosing one coding agent CLI. Run all four side by side.",
    ctaBody: "Launch Claude Code, Codex, OpenCode, and Gemini in isolated jj workspaces with one-click mid-task handoffs.",
    faqs: [
      {
        q: "Can I run Claude Code and OpenAI Codex on the same repository at the same time?",
        a: "Yes. Rudder assigns each agent its own isolated colocated jj workspace so Claude Code and Codex can work on different tasks (or review each other's changes) concurrently without colliding.",
      },
      {
        q: "Does Rudder support OpenCode with OpenRouter models like GLM-5.3?",
        a: "Yes. Configure your preferred default model in ~/.config/opencode/opencode.json (for example openrouter/z-ai/glm-5.3) and Rudder launches OpenCode directly alongside Claude, Codex, and Gemini.",
      },
      {
        q: "What is agy CLI (Antigravity)?",
        a: "Antigravity (agy) is Google's coding agent CLI built on Gemini models with native subagents, skills, and MCP support. Rudder runs agy natively with full transcript, prompt card, and handoff support.",
      },
      {
        q: "Does switching from Claude Code to Codex mid-chat wipe my uncommitted changes?",
        a: "No. The new harness opens directly inside the exact same isolated jj workspace with all uncommitted edits intact plus a structured summary of what the previous agent already tried.",
      },
      {
        q: "Which harness is cheapest for running 4+ parallel agents?",
        a: "Flat-rate subscriptions (Claude Max 5x paired with ChatGPT/Codex) plus OpenCode on OpenRouter for high-volume parallel workers typically cost far less than pure pay-per-token API usage. Compare exact tiers in the Claude Pro vs Max Calculator.",
      },
    ],
  },
];

export const GUIDES_HUB = {
  title: "Guides, Comparisons, and Calculators · Rudder",
  ogTitle: "Coding Agent Guides, Comparisons & Calculators · Rudder",
  description:
    "Interactive calculators, side-by-side competitor comparisons, and technical setup guides for running Claude Code, OpenAI Codex, OpenCode, and Gemini in parallel.",
  h1: "Guides, Comparisons, and Calculators",
  lede:
    "Concrete calculators, honest tool comparisons, and architecture guides for engineers running parallel Claude Code, OpenAI Codex, OpenCode, and Gemini agents across Mac, Linux, Cloud, and iPhone.",
};
