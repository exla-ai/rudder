// High-intent comparison and feature pages for rudder.exla.ai.
// Plain, concrete engineering prose. Zero em dashes.

export const COMPARE_PAGES = [
  {
    slug: "t3-code-alternative",
    navLabel: "Rudder vs T3 Code",
    kicker: "comparison",
    title: "T3 Code Alternative for Parallel Coding Agents (2026) · Rudder",
    ogTitle: "Rudder vs T3 Code · Parallel Coding Agents with Isolated Workspaces and Cloud Persistence",
    description:
      "Compare T3 Code and Rudder for running Claude Code, OpenAI Codex, OpenCode, and Gemini CLI in parallel: warm jj/OverlayFS workspaces, 16-CPU burst builds, 5-hour quota auto-return, and native Mac and iPhone apps.",
    h1: "T3 Code Alternative for Parallel Coding Agents",
    lede:
      "T3 Code gives developers a clean desktop and web interface over coding models. Rudder is built for the next wall teams hit: running four or more real coding agent CLIs in parallel on one repository without file collisions, cold rebuilds, 5-hour cap stalls, or laptop sleep killing background runs.",
    toc: [
      ["matrix", "Rudder vs T3 Code side by side"],
      ["where-rudder-differs", "Five architectural differences"],
      ["when-t3-fits", "When T3 Code is the better fit"],
      ["switch", "Try Rudder in 60 seconds"],
      ["faq", "Frequently asked questions"],
    ],
    body: `
<h2 id="matrix">Rudder vs T3 Code side by side</h2>
<p>
  Both tools aim to make coding agents faster to steer than juggling raw terminal tabs. They make different architectural choices underneath: Rudder wraps the real vendor CLIs inside a local Rust PTY and virtual workspace engine, paired with an always-on Cloud machine and native Mac and iPhone apps.
</p>
<div class="table-wrap">
  <table class="docs-table">
    <thead>
      <tr>
        <th>Capability</th>
        <th>T3 Code</th>
        <th>Rudder</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Supported coding harnesses</td>
        <td>Desktop/web model and agent wrapper</td>
        <td>Real Claude Code, OpenAI Codex, OpenCode (incl. OpenRouter), and Google Antigravity (Gemini) PTYs</td>
      </tr>
      <tr>
        <td>Parallel workspace isolation</td>
        <td>Single checkout or standard git worktrees</td>
        <td>Colocated Jujutsu (<code>jj</code>) workspaces + warm Linux OverlayFS / macOS APFS clones</td>
      </tr>
      <tr>
        <td>Dependency &amp; build cache sharing</td>
        <td>Re-installs or rebuilds per worktree</td>
        <td>Zero-copy warm forks inherit <code>node_modules</code> and <code>target/</code>; 16-CPU remote burst builds</td>
      </tr>
      <tr>
        <td>Laptop-closed Cloud execution</td>
        <td>Stops when local machine sleeps</td>
        <td>Move live sessions to Rudder Cloud (<code>H</code>) or start there; runs 24/7 with Tailscale previews</td>
      </tr>
      <tr>
        <td>Mobile steering &amp; notifications</td>
        <td>Web viewport</td>
        <td>Native iPhone App Store app (<code>id6839510068</code>), coalesced push alerts, voice, tap-to-approve cards</td>
      </tr>
      <tr>
        <td>5-hour quota &amp; multi-account routing</td>
        <td>Manual switch when rate-limited</td>
        <td>Multi-account Claude &amp; Codex rotation, automatic cross-harness fallback, 5-hour auto-return</td>
      </tr>
      <tr>
        <td>Cross-harness mid-task handoff</td>
        <td>Copy-paste context between threads</td>
        <td>One-click zero-LLM handoff between Claude Code, Codex, OpenCode, and Gemini on the same workspace</td>
      </tr>
    </tbody>
  </table>
</div>

<h2 id="where-rudder-differs">Five architectural differences that matter at 3+ parallel agents</h2>
<ol>
  <li>
    <strong>Real vendor CLIs with full hook and MCP fidelity.</strong> Rudder does not reimplement Claude Code or Codex tool loops behind a generic chat UI. It runs the real CLIs over live PTYs inside a Rust terminal engine (<code>pty_terminal.rs</code>), so your existing <code>CLAUDE.md</code>, MCP servers, slash commands, permissions, and subscriptions work unchanged.
  </li>
  <li>
    <strong>Warm copy-on-write isolation instead of cold worktrees.</strong> Creating a fresh <code>git worktree</code> on a Rust or TypeScript monorepo forces every agent to reinstall dependencies or recompile from scratch. Rudder forks warm snapshots using stacked Linux OverlayFS layers or macOS APFS <code>clonefile(2)</code> on top of colocated Jujutsu (<code>jj</code>) workspaces, so four agents start editing in milliseconds without touching each other's files or hitting <code>.git/index.lock</code>. See the <a href="/blog/zero-copy-jj-overlay-workspaces">OverlayFS and APFS warm-fork deep dive</a>.
  </li>
  <li>
    <strong>24/7 Cloud machines and a native iPhone app.</strong> Start a long refactor on your Mac, press <code>H</code> to move it to your persistent Rudder Cloud machine, close your laptop, and review diffs or answer agent questions from the native iOS app. When an agent starts a dev server on Cloud, Rudder exposes a private Tailscale HTTPS preview straight to your phone.
  </li>
  <li>
    <strong>Multi-account rotation and 5-hour quota priority.</strong> Heavy parallel sessions burn through Claude Max or Codex 5-hour rolling windows fast. Rudder lets you sign in with multiple Claude and Codex accounts, routes overflow automatically when a window caps out, tracks API-equivalent value in <code>Settings &gt; Usage &amp; Spend</code>, and returns to your preferred account when its 5-hour timer clears. Estimate your plan sizing in the <a href="/claude-pro-vs-max-calculator">Claude Pro vs Max Calculator</a>.
  </li>
  <li>
    <strong>Structured review and deterministic completion gates.</strong> Every agent finishes in its own workspace; press <code>m</code> once to inspect the clean diff and <code>m</code> again to land it on <code>main</code> (or undo with <code>u</code>). You can also configure per-repo autonomy rules in <code>.rudder/policy.json</code> so agents verify builds before declaring done.
  </li>
</ol>

<h2 id="when-t3-fits">When T3 Code is the better fit</h2>
<p>
  If you prefer a single lightweight chat-first workspace on your laptop, only run one coding thread at a time, and do not need Jujutsu workspace isolation, multi-account 5-hour quota routing, remote burst builds, or a native iPhone app while your laptop is closed, T3 Code is simpler to adopt. If you want to compare all five major coding-agent workbenches in one matrix, read <a href="/blog/rudder-vs-conductor-t3-code-claude-squad-superset">Rudder vs Conductor, T3 Code, Claude Squad, and Superset</a>.
</p>

<h2 id="switch">Try Rudder in 60 seconds</h2>
<p>
  Rudder works on top of any existing Git repository using the Claude, ChatGPT/Codex, OpenRouter, and Gemini subscriptions you already pay for. No repo rewrite is required.
</p>
<pre><code><span class="prompt">$ </span>npm install -g @exla/rudder@latest
<span class="prompt">$ </span>cd ~/code/your-repo
<span class="prompt">$ </span>rudder</code></pre>
<p>
  Prefer a desktop or mobile start? Download the signed <a href="/download/mac?from=t3-code-alternative">Mac app</a> or install the <a href="https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068">iPhone app</a> and follow the <a href="/docs/setup">5-minute phone-first setup</a>.
</p>
`,
    ctaTitle: "Run Claude Code, Codex, OpenCode, and Gemini side by side.",
    ctaBody: "Keep your existing subscriptions, isolate every agent in a warm jj workspace, and steer from your Mac, terminal, browser, or iPhone.",
    faqs: [
      {
        q: "Does Rudder require paying for another AI subscription or API markup?",
        a: "No. Rudder runs locally and on Cloud using the Claude Pro/Max, ChatGPT/Codex, Google Gemini, or OpenRouter accounts you already pay for, with zero token markup.",
      },
      {
        q: "Can I migrate an active repo from T3 Code to Rudder without changing Git history?",
        a: "Yes. Rudder colocates Jujutsu (jj) cleanly with your existing Git repository. Your branches, remotes, commits, and CI workflows stay standard Git.",
      },
      {
        q: "How does Rudder handle switching models mid-task compared to starting a new chat?",
        a: "Rudder assembles a compact workspace-grounded handoff packet (recent transcript turns, touched files, git/jj diff status, and pending task state) and launches the target harness in the exact same isolated workspace.",
      },
      {
        q: "Does Rudder work on Linux as well as macOS?",
        a: "Yes. The CLI and Rust terminal dashboard run natively on macOS and Linux, the Cloud machine runs Linux with OverlayFS warm layers and 16-CPU burst builders, and the browser app works anywhere.",
      },
      {
        q: "What happens to running agents when I close my laptop?",
        a: "Agents started on or moved to Rudder Cloud continue running 24/7 with your laptop closed. You get coalesced iPhone or Mac notifications when an agent finishes or asks a question.",
      },
    ],
  },

  {
    slug: "conductor-alternative",
    navLabel: "Rudder vs Conductor",
    kicker: "comparison",
    title: "Conductor Alternative for Claude Code & Codex (2026) · Rudder",
    ogTitle: "Rudder vs Conductor · Warm jj Workspaces, Cloud Persistence, and iPhone App",
    description:
      "Compare Conductor (conductor.build) and Rudder for parallel coding agents: warm copy-on-write jj workspaces vs cold git worktrees, 4 coding harnesses, laptop-closed Cloud machines, 5-hour quota auto-return, and native iPhone app.",
    h1: "Conductor Alternative for Parallel Coding Agents",
    lede:
      "Conductor popularized running parallel Claude Code and Codex sessions in a Mac app backed by git worktrees. Rudder solves the bottlenecks that show up once you run parallel agents every day: cold worktree rebuilds, laptop-sleep pauses, single-platform macOS lock-in, and 5-hour rate-limit stalls.",
    toc: [
      ["matrix", "Rudder vs Conductor comparison"],
      ["worktrees-vs-jj", "Warm jj forks vs cold git worktrees"],
      ["cloud-mobile", "Cloud persistence and native iPhone steering"],
      ["when-conductor-fits", "When Conductor is the better fit"],
      ["start", "Switch in one command"],
      ["faq", "Frequently asked questions"],
    ],
    body: `
<h2 id="matrix">Rudder vs Conductor comparison</h2>
<div class="table-wrap">
  <table class="docs-table">
    <thead>
      <tr>
        <th>Dimension</th>
        <th>Conductor (conductor.build)</th>
        <th>Rudder</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Platforms</td>
        <td>macOS desktop app</td>
        <td>Native Mac app, native iPhone app, browser app, and macOS/Linux TUI</td>
      </tr>
      <tr>
        <td>Harnesses</td>
        <td>Claude Code and Codex</td>
        <td>Claude Code, OpenAI Codex, OpenCode (incl. OpenRouter), and Google Antigravity (Gemini)</td>
      </tr>
      <tr>
        <td>Workspace isolation</td>
        <td>Local <code>git worktree</code> directories</td>
        <td>Colocated Jujutsu (<code>jj</code>) + warm Linux OverlayFS / macOS APFS clones</td>
      </tr>
      <tr>
        <td>Build &amp; dependency startup</td>
        <td>Setup scripts run per fresh worktree</td>
        <td>Warm forks inherit compiled caches; optional 16-CPU remote burst builds (<code>rudder-burst</code>)</td>
      </tr>
      <tr>
        <td>Runs with laptop closed</td>
        <td>No (local Mac processes pause on sleep)</td>
        <td>Yes (move live session to Cloud or launch directly on Rudder Cloud)</td>
      </tr>
      <tr>
        <td>Quota &amp; multi-account routing</td>
        <td>Manual account/model changes</td>
        <td>Multi-account rotation, cross-harness fallback, 5-hour auto-return, Usage &amp; Spend view</td>
      </tr>
      <tr>
        <td>Side questions &amp; edits</td>
        <td>Standard thread input</td>
        <td><code>/btw</code> workspace-grounded side drawer, edit queued messages, native trajectory rewind/fork</td>
      </tr>
    </tbody>
  </table>
</div>

<h2 id="worktrees-vs-jj">Warm jj forks vs cold git worktrees</h2>
<p>
  Every <code>git worktree</code> starts with an empty build directory and shares one mutable <code>.git/</code> metadata directory. On medium-to-large TypeScript, Rust, Swift, or Python repositories, running <code>npm ci</code> or compiling <code>target/</code> inside four separate worktrees burns minutes of wall-clock time and tens of gigabytes of SSD space, and concurrent Git commands collide on <code>.git/index.lock</code>.
</p>
<p>
  Rudder isolates every agent inside a colocated Jujutsu (<code>jj</code>) workspace backed by copy-on-write APFS clones on macOS and stacked OverlayFS layers on Linux. Agents inherit warm <code>node_modules</code> and build caches instantly, never fight over Git index locks, and land clean commits back onto <code>main</code> with two presses of <code>m</code> (inspect diff, then merge). Read the implementation details in <a href="/blog/colocating-jj-and-git-vcs-bridge">Colocating jj and Git</a> and <a href="/blog/zero-copy-jj-overlay-workspaces">Zero-Copy Agent Isolation</a>.
</p>

<h2 id="cloud-mobile">Cloud persistence, Tailscale previews, and iPhone control</h2>
<p>
  Local Mac wrappers stop the moment you shut your MacBook lid or leave your desk. Rudder pairs the native Mac app with an always-on Cloud machine and a native iOS app (<a href="https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068">App Store</a>):
</p>
<ul>
  <li><strong>Keep agents running while away:</strong> Kick off four parallel tasks before walking out, receive one coalesced push notification per project when an agent needs an answer, tap the structured choice card on your phone, and let it finish.</li>
  <li><strong>Test live branches on your phone:</strong> Any web server an agent starts on your Cloud machine gets a private Tailscale HTTPS URL so you can tap through UI changes in Safari on iPhone before merging.</li>
  <li><strong>Heavy builds off your laptop battery:</strong> Rust, Go, and monorepo builds can burst to dedicated 16-CPU builders via <code>rudder-burst</code> without spinning up laptop fans. See <a href="/blog/remote-burst-builds-sccache-mux">Sub-Minute Burst Builds</a>.</li>
</ul>

<h2 id="when-conductor-fits">When Conductor is the better fit</h2>
<p>
  If you work strictly on a plugged-in MacBook, prefer standard <code>git worktree</code> checkouts with custom per-repo shell setup scripts, and do not need Linux support, OpenCode/Gemini harnesses, Cloud persistence, or an iPhone app, Conductor is a focused local Mac option. For a side-by-side matrix including T3 Code, Claude Squad, and Superset, see <a href="/blog/rudder-vs-conductor-t3-code-claude-squad-superset">our full systems comparison</a>.
</p>

<h2 id="start">Switch in one command</h2>
<pre><code><span class="prompt">$ </span>npm install -g @exla/rudder@latest
<span class="prompt">$ </span>cd ~/code/your-repo
<span class="prompt">$ </span>rudder</code></pre>
<p>
  Or install the <a href="/download/mac?from=conductor-alternative">Mac app (.dmg)</a> and connect your existing Claude and Codex logins without changing a single file in your repo.
</p>
`,
    ctaTitle: "Parallel coding agents without cold worktree waits or laptop sleep.",
    ctaBody: "Run Claude Code, Codex, OpenCode, and Gemini from the Mac app, terminal, browser, or iPhone on your existing plans.",
    faqs: [
      {
        q: "Do I need to learn Jujutsu (jj) commands to use Rudder?",
        a: "No. Rudder manages colocated jj workspaces behind the scenes and keeps your Git branches, commits, and pushes standard. You review diffs and merge with m, or undo with u.",
      },
      {
        q: "Can Rudder run purely locally on my Mac like Conductor without using Cloud?",
        a: "Yes. Local execution is free and works offline with your local repo and CLIs. Rudder Cloud is optional for 24/7 laptop-closed runs, burst builds, and iPhone previews.",
      },
      {
        q: "How does Rudder avoid hitting Claude Code 5-hour rate limits across parallel agents?",
        a: "Rudder supports multiple Claude and Codex accounts, routes overflow to backup accounts or Codex/OpenCode/Gemini automatically, and returns to your primary plan when the 5-hour window resets. Model your setup with the Claude Pro vs Max Calculator.",
      },
      {
        q: "Does Rudder support /btw side questions without interrupting an active agent?",
        a: "Yes. Type /btw to ask a workspace-grounded question in a side panel using an ephemeral run that never pauses the main turn or bloats its context window.",
      },
      {
        q: "Can I use Rudder alongside Conductor on the same repository?",
        a: "Yes. Because Rudder stores isolated workspaces under .rudder-workspaces/ and keeps Git colocated cleanly, you can try Rudder on an existing repo without breaking your current Git workflow.",
      },
    ],
  },

  {
    slug: "claude-squad-alternative",
    navLabel: "Rudder vs Claude Squad & Superset",
    kicker: "comparison",
    title: "Claude Squad & Superset Alternative (2026) · Rudder",
    ogTitle: "Rudder vs Claude Squad and Superset · Parallel Coding Agents Without tmux or Git Locks",
    description:
      "Compare Claude Squad, Superset (superset.sh), and Rudder for running parallel Claude Code, Codex, OpenCode, and Gemini agents: real PTY state parsing, colocated jj workspaces, Cloud persistence, and native Mac and iPhone apps.",
    h1: "Claude Squad and Superset Alternative for Parallel Agents",
    lede:
      "Claude Squad proved how much faster engineering gets when you run multiple coding agents side by side in tmux and git worktrees. Superset added a richer terminal runner on top. Rudder replaces brittle tmux scraping and cold git worktrees with a native Rust PTY engine, warm jj workspaces, structured approval cards, and Mac, web, and iPhone apps.",
    toc: [
      ["matrix", "Claude Squad vs Superset vs Rudder"],
      ["tmux-walls", "Where tmux + git worktree runners break down"],
      ["rudder-engine", "What Rudder changes under the hood"],
      ["when-others-fit", "When Claude Squad or Superset is enough"],
      ["try", "Try Rudder in your terminal"],
      ["faq", "Frequently asked questions"],
    ],
    body: `
<h2 id="matrix">Claude Squad vs Superset vs Rudder</h2>
<div class="table-wrap">
  <table class="docs-table">
    <thead>
      <tr>
        <th>Capability</th>
        <th>Claude Squad</th>
        <th>Superset (superset.sh)</th>
        <th>Rudder</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Session substrate</td>
        <td><code>tmux</code> panes + screen capture</td>
        <td>Terminal worktree runner</td>
        <td>Native Rust PTY engine + OSC 7501/777/9/8 &amp; hook signals</td>
      </tr>
      <tr>
        <td>Workspace isolation</td>
        <td><code>git worktree</code></td>
        <td><code>git worktree</code></td>
        <td>Colocated Jujutsu (<code>jj</code>) + OverlayFS/APFS warm forks</td>
      </tr>
      <tr>
        <td>Harnesses</td>
        <td>Claude Code, Aider, Codex in tmux</td>
        <td>CLI coding agents</td>
        <td>First-class Claude Code, Codex, OpenCode, and Gemini Antigravity</td>
      </tr>
      <tr>
        <td>Approval &amp; question UX</td>
        <td>Attach to tmux pane &amp; type</td>
        <td>Terminal interaction</td>
        <td>Structured tap-to-answer prompt cards on Mac, web, iPhone, and TUI</td>
      </tr>
      <tr>
        <td>Notifications</td>
        <td>Local terminal bell</td>
        <td>Desktop notifications</td>
        <td>Coalesced Mac &amp; iPhone push notifications that auto-clear when viewed</td>
      </tr>
      <tr>
        <td>Laptop-closed Cloud</td>
        <td>Self-hosted SSH + tmux</td>
        <td>Local workstation</td>
        <td>Managed Rudder Cloud machine + private Tailscale dev previews</td>
      </tr>
      <tr>
        <td>Quota &amp; handoffs</td>
        <td>Manual restart</td>
        <td>Manual switch</td>
        <td>5-hour auto-return, multi-account rotation, one-click cross-harness handoff</td>
      </tr>
    </tbody>
  </table>
</div>

<h2 id="tmux-walls">Four walls teams hit with tmux + git worktree wrappers</h2>
<ul>
  <li>
    <strong>Noisy status detection:</strong> Scraping terminal output in <code>tmux</code> often misclassifies whether an agent is actively compiling, blocked on a permission prompt, or finished. You end up clicking through every pane to check.
  </li>
  <li>
    <strong>Cold worktrees and Git lock errors:</strong> Spinning up five <code>git worktree</code> folders duplicates gigabytes of dependencies and periodically hits <code>.git/index.lock</code> races when multiple agents run Git operations simultaneously.
  </li>
  <li>
    <strong>Desktop-tethered approvals:</strong> Stepping away from your keyboard stalls every agent that hits a single confirmation prompt. Pinching into SSH + tmux on a phone screen is miserable for reviewing a 120-line diff.
  </li>
  <li>
    <strong>Stranded context on 5-hour limits:</strong> When a Claude Max window caps out mid-feature, a tmux pane sits dead until you manually re-explain the task to Codex or wait hours for the reset.
  </li>
</ul>

<h2 id="rudder-engine">What Rudder changes under the hood</h2>
<p>
  Rudder keeps the speed of a keyboard-first terminal dashboard (<code>j/k</code> to move rows, <code>Option-1..4</code> to focus panes, <code>m</code> to diff and merge, <code>u</code> to undo) while fixing every layer underneath:
</p>
<ul>
  <li><strong>Typed harness signals:</strong> Rudder combines <code>vt100</code> terminal state, byte-stream OSC scanning, Claude <code>PermissionRequest</code> hooks, Codex rollout tailing, and OpenCode plugin events so every row accurately shows <code>running</code>, <code>needs input</code>, <code>done</code>, or <code>merged</code>. Read <a href="/blog/unifying-claude-codex-gemini-pty-signals">Unifying PTY Signals</a>.</li>
  <li><strong>Warm copy-on-write workspaces:</strong> Colocated <code>jj</code> workspaces fork warm build layers on Linux OverlayFS and macOS APFS with zero Git index lock contention. Read <a href="/parallel-coding-agents">Parallel Coding Agents without Branch Collisions</a>.</li>
  <li><strong>Cross-surface continuity:</strong> The exact same running agents appear in the TUI, native Mac app, browser app, and iPhone App Store app with coalesced push notifications and voice replies.</li>
  <li><strong>Plan DAGs and handoffs:</strong> Use <code>/plan</code> to split a multi-part feature into parallel worker agents, or switch a stuck agent from Claude to Codex or OpenCode in one click without losing context.</li>
</ul>

<h2 id="when-others-fit">When Claude Squad or Superset is enough</h2>
<p>
  If you want a minimal open-source <code>tmux</code> wrapper with zero extra runtime, live exclusively inside SSH on your own Linux box, and prefer managing worktrees and notifications manually, Claude Squad is lightweight and transparent. If you want a Mac/Linux TUI that also scales to warm forks, structured phone approvals, multi-account quota routing, and Cloud execution, use Rudder.
</p>

<h2 id="try">Try Rudder in your terminal</h2>
<pre><code><span class="prompt">$ </span>npm install -g @exla/rudder@latest
<span class="prompt">$ </span>cd ~/code/your-repo
<span class="prompt">$ </span>rudder</code></pre>
<p>
  Keep your terminal workflow, or open the same live sessions in the <a href="/download/mac?from=claude-squad-alternative">Mac app</a> or <a href="/claude-code-remote-control">from your iPhone</a>.
</p>
`,
    ctaTitle: "Keep terminal speed. Drop tmux scraping and git worktree rebuilds.",
    ctaBody: "Run Rudder's Rust TUI locally for free, or pair it with the Mac app, iPhone app, and Rudder Cloud.",
    faqs: [
      {
        q: "Does Rudder have a keyboard-driven terminal UI like Claude Squad?",
        a: "Yes. Running rudder in any repo opens a fast native Rust TUI with single-key navigation (j/k, Option-1..4, m to diff and merge, u to undo, x to stop) alongside the live agent terminal.",
      },
      {
        q: "Does Rudder use tmux under the hood?",
        a: "No. Rudder owns real PTYs directly inside its Rust engine and parses terminal state, hooks, and transcripts cleanly, avoiding tmux key-chord conflicts and scrollback mangling.",
      },
      {
        q: "Can Rudder run OpenCode with OpenRouter models like GLM-5.3 alongside Claude Code and Codex?",
        a: "Yes. Rudder runs Claude Code, OpenAI Codex, OpenCode (including OpenRouter providers such as GLM-5.3), and Google Antigravity side by side in the same project.",
      },
      {
        q: "How does Rudder prevent parallel agents from overwriting each other's files?",
        a: "Every workspace agent gets an isolated colocated Jujutsu (jj) workspace backed by copy-on-write warm forks, so two agents can edit overlapping modules concurrently and merge cleanly after diff review.",
      },
      {
        q: "Is Rudder free to use locally?",
        a: "Yes. The CLI, terminal dashboard, Mac app, and iPhone app are free to use with your own Claude, ChatGPT/Codex, OpenRouter, and Gemini accounts.",
      },
    ],
  },

  {
    slug: "claude-code-gui",
    navLabel: "Claude Code GUI & Codex Mac App",
    kicker: "desktop & web",
    title: "Claude Code GUI & Codex Mac App (2026) · Native Workbench · Rudder",
    ogTitle: "Claude Code GUI & Codex Mac App · One Native Workbench for Every Coding Agent",
    description:
      "A fast native Mac app and browser GUI for Claude Code, OpenAI Codex, OpenCode, and Gemini CLI. Real terminal fidelity, structured diffs, /btw side questions, multi-account usage tracking, and iPhone handoff.",
    h1: "Claude Code GUI and Codex Mac App: One Native Workbench",
    lede:
      "Developers looking for a Claude Code GUI or Codex Mac app usually hit a frustrating trade-off: thin Electron chat wrappers strip away real CLI hooks and slash commands, while plain terminal tabs hide diffs, usage limits, and background approvals. Rudder gives you a native Mac app, browser app, TUI, and iPhone app backed by the real CLIs.",
    toc: [
      ["surfaces", "Four surfaces over one live engine"],
      ["features", "What a real coding-agent GUI needs"],
      ["vs-terminal", "GUI + terminal without losing CLI power"],
      ["install", "Install the Mac app or CLI"],
      ["faq", "Frequently asked questions"],
    ],
    body: `
<h2 id="surfaces">Four surfaces over one live engine</h2>
<p>
  Every client in Rudder connects to the exact same running agent sessions, diffs, and workspaces. You never lose state moving from keyboard to desktop to phone:
</p>
<div class="table-wrap">
  <table class="docs-table">
    <thead>
      <tr>
        <th>Surface</th>
        <th>Best for</th>
        <th>Install / Access</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Native Mac app</td>
        <td>Daily desktop orchestration, visual diffs, file tree, notifications, Sparkle auto-updates</td>
        <td><a href="/download/mac?from=claude-code-gui">Download Rudder.dmg</a></td>
      </tr>
      <tr>
        <td>Browser app</td>
        <td>Any workstation (macOS, Linux, Windows, Chromebook) with zero install</td>
        <td><a href="/app">app.rudder.exla.ai</a></td>
      </tr>
      <tr>
        <td>Native iPhone app</td>
        <td>Tap-to-approve prompts, push alerts, voice instructions, Tailscale live previews</td>
        <td><a href="https://apps.apple.com/app/rudder-steer-coding-agents/id6839510068">App Store (id6839510068)</a></td>
      </tr>
      <tr>
        <td>Rust Terminal TUI</td>
        <td>Keyboard-first speed directly inside your repo directory</td>
        <td><code>npm install -g @exla/rudder@latest</code></td>
      </tr>
    </tbody>
  </table>
</div>

<h2 id="features">What a real Claude Code GUI and Codex Mac app actually needs</h2>
<ul>
  <li>
    <strong>Unified multi-harness sidebar:</strong> Run Claude Code (Opus 5.5 / Sonnet), OpenAI Codex (Astra 6.3 / GPT), OpenCode (OpenRouter GLM-5.3), and Google Antigravity (Gemini) in one project list with clear live status chips (<code>running</code>, <code>needs input</code>, <code>done</code>, <code>merged</code>).
  </li>
  <li>
    <strong>Zero-friction diff review and file viewer:</strong> Inspect exact workspace diffs per agent, browse files in any isolated workspace, drag screenshots or logs anywhere onto the window to attach them, and press <code>Cmd+F</code> for context-aware search across chats, markdown previews, code buffers, and artifacts.
  </li>
  <li>
    <strong><code>/btw</code> side question drawer:</strong> Need to check how a module works while an agent is mid-edit? Open <code>/btw</code> to ask a workspace-grounded question in a right-hand drawer without interrupting the active turn or adding tokens to the main thread.
  </li>
  <li>
    <strong>Edit queued messages and fork trajectories:</strong> Withdraw a queued message back into your composer before it fires, or branch from an earlier turn natively across Claude JSONL, Codex rollouts, OpenCode SQLite, and Antigravity trajectories.
  </li>
  <li>
    <strong>Usage, spend, and account health in one view:</strong> Open <code>Settings &gt; Usage &amp; Spend</code> and <code>Settings &gt; Agents</code> to inspect live 5-hour windows, compare flat subscription value against API-equivalent spend, switch accounts, and recheck credentials with one click.
  </li>
  <li>
    <strong>Coalesced macOS notifications:</strong> One notification group per project tells you the exact question or limit hit, jumps straight to that chat on click, and clears automatically once you view the thread.
  </li>
</ul>

<h2 id="vs-terminal">GUI clarity without breaking real CLI power</h2>
<p>
  Many GUI wrappers reimplement tool calling over raw API keys, which breaks Anthropic Max / ChatGPT Plus subscriptions, custom MCP servers, local hooks, and CLI slash commands. Rudder launches the real <code>claude</code>, <code>codex</code>, <code>opencode</code>, and <code>agy</code> binaries inside isolated colocated <code>jj</code> workspaces. You get full CLI compatibility plus structured UI cards, diffs, notifications, and mobile handoff.
</p>
<p>
  Want to see how the four CLIs compare on sandboxing, hooks, and pricing? Read <a href="/claude-code-vs-codex-vs-opencode">Claude Code vs Codex vs OpenCode vs Antigravity CLI</a> or explore the <a href="/blog/unifying-claude-codex-gemini-pty-signals">PTY engine architecture post</a>.
</p>

<h2 id="install">Install the Mac app or CLI</h2>
<pre><code><span class="prompt">$ </span>npm install -g @exla/rudder@latest
<span class="prompt">$ </span>cd ~/code/your-repo
<span class="prompt">$ </span>rudder</code></pre>
<p>
  Or download the signed native <a href="/download/mac?from=claude-code-gui">Mac app (.dmg)</a> and pair it with the <a href="/claude-code-remote-control">iPhone remote control workflow</a> in five minutes.
</p>
`,
    ctaTitle: "A native Mac GUI for Claude Code, Codex, OpenCode, and Gemini.",
    ctaBody: "Download the signed Mac app, open the browser app, or run the Rust TUI on your existing subscriptions.",
    faqs: [
      {
        q: "Does the Rudder Mac app work with Claude Pro and Claude Max subscriptions?",
        a: "Yes. Rudder authenticates with the official Claude Code, Codex, OpenCode, and Gemini CLIs so you use the subscriptions you already pay for instead of paying raw API rates.",
      },
      {
        q: "Can I run both Claude Code and OpenAI Codex in the same Mac window?",
        a: "Yes. Every project in Rudder can run Claude Code, Codex, OpenCode, and Gemini agents side by side, each in its own isolated jj workspace, and you can hand a chat off between harnesses mid-task.",
      },
      {
        q: "Does the Mac app support automatic updates?",
        a: "Yes. The signed macOS app ships with Sparkle auto-updates (Rudder > Check for Updates) synchronized with every CLI and Cloud release.",
      },
      {
        q: "Can I still see the raw terminal output when I want to?",
        a: "Yes. Every agent runs in a real PTY, so you can switch between the clean structured chat/diff view and the live terminal view at any time.",
      },
      {
        q: "Is there a Windows or Linux GUI option?",
        a: "Yes. The browser app at app.rudder.exla.ai works on Windows, Linux, and macOS with the same workspace diffs, file viewer, and live agent controls, and the Rust TUI runs natively on Linux and macOS.",
      },
    ],
  },

  {
    slug: "claude-code-usage-limit",
    navLabel: "Claude Code Usage Limits & Alerts",
    kicker: "quota & notifications",
    title: "Claude Code Usage Limit, 5-Hour Reset & Notifications Guide (2026) · Rudder",
    ogTitle: "Surviving Claude Code Usage Limits · Multi-Account Auto-Return & Notifications",
    description:
      "How to handle Claude Code 5-hour session limits and weekly caps without stalling parallel agents: multi-account rotation, Codex/OpenRouter fallback, 5-hour priority auto-return, and coalesced Mac/iPhone notifications.",
    h1: "Claude Code Usage Limits, 5-Hour Resets, and Notifications",
    lede:
      "Running parallel coding agents turns Claude Code's 5-hour rolling session window from a rare annoyance into a daily bottleneck. Here is why limits hit faster when you parallelize, how to size Pro vs Max 5x vs Max 20x, and how Rudder keeps work moving with multi-account rotation, cross-harness fallback, and reset notifications.",
    toc: [
      ["why-limits-hit", "Why 5-hour limits hit fast in parallel"],
      ["five-fixes", "Five ways to stop stalling on usage limits"],
      ["auto-return", "5-hour quota priority and auto-return"],
      ["notifications", "Coalesced Mac and iPhone notifications"],
      ["calculator", "Model your plan and API equivalent"],
      ["faq", "Frequently asked questions"],
    ],
    body: `
<h2 id="why-limits-hit">Why 5-hour limits hit fast when you run parallel agents</h2>
<p>
  Anthropic's Claude Pro ($20/mo), Max 5x ($100/mo), and Max 20x ($200/mo) plans meter Claude Code through both a rolling <strong>5-hour session window</strong> and weekly usage caps. Every parallel terminal multiplies two drivers at once:
</p>
<ul>
  <li><strong>Context re-reads per turn:</strong> Three parallel agents on a 40k-token codebase triple the input and cache-read volume inside the exact same 5-hour bucket.</li>
  <li><strong>Model weight:</strong> Running Opus-class models for routine test fixes consumes roughly 3x to 4x more quota per turn than Sonnet-class models.</li>
  <li><strong>Unbounded retry loops:</strong> One agent looping over a failing build for 25 turns silently drains the window for every other agent sharing that account.</li>
</ul>
<p>
  Use our interactive <a href="/claude-pro-vs-max-calculator">Claude Pro vs Max Calculator</a> to test your exact parallel agent count, repo size, and Opus/Sonnet mix before upgrading a plan.
</p>

<h2 id="five-fixes">Five practical ways to stop stalling on Claude Code usage limits</h2>
<ol>
  <li>
    <strong>Keep context files lean.</strong> Huge generated repo docs and stale plan files get injected into every turn. Rudder caps generated context blocks automatically and keeps isolated agent workspaces clean so turns spend tokens on code, not boilerplate.
  </li>
  <li>
    <strong>Route routine tasks to Sonnet, Codex, or OpenCode.</strong> Reserve heavy Opus turns for architecture and hard debugging; run parallel tests, migrations, and UI polish on Sonnet, OpenAI Codex, or OpenCode (such as GLM-5.3 on OpenRouter).
  </li>
  <li>
    <strong>Connect more than one account.</strong> If you already have a personal and a work Claude or ChatGPT/Codex account, Rudder lets you manage multiple accounts under <code>Settings &gt; Agents</code> and route new turns around a capped account automatically.
  </li>
  <li>
    <strong>Enable cross-harness fallback chains.</strong> When a Claude 5-hour window hits 100%, Rudder hands the active workspace and a compact zero-LLM context summary directly to Codex, OpenCode, or Gemini so the branch finishes instead of blocking until the clock resets. Read <a href="/blog/cross-harness-handoffs-and-trajectory-forking">Cross-Harness Handoffs</a>.
  </li>
  <li>
    <strong>Audit real value in Usage &amp; Spend.</strong> Rudder's <code>Settings &gt; Usage &amp; Spend</code> tracks actual session token burn across all harnesses and compares your flat subscription cost against raw API-equivalent spend so you know whether Max 5x, Max 20x, or a second harness pays off.
  </li>
</ol>

<h2 id="auto-return">5-hour quota priority and automatic return</h2>
<p>
  Most wrappers that support fallback share an annoying flaw: once a chat spills over to a backup model, it stays stranded there forever unless you remember to switch it back manually.
</p>
<p>
  Rudder tracks the exact 5-hour reset timestamp reported by your primary harness. When your primary account's 5-hour window clears, Rudder automatically returns eligible threads back to your preferred primary model on the next turn so your highest-priority subscription never sits idle.
</p>

<h2 id="notifications">Coalesced Claude Code notifications on Mac and iPhone</h2>
<p>
  If you have ever walked away from four agents only to discover twenty minutes later that three of them paused on a permission prompt or a rate-limit notice, you need real push alerts, not a terminal bell.
</p>
<ul>
  <li><strong>One alert per project, zero spam:</strong> Rudder uses deterministic per-agent notification IDs so repeated state updates replace each other instead of flooding Notification Center.</li>
  <li><strong>Actionable copy:</strong> Notifications show the exact question, completion summary, or 5-hour limit status and deep-link straight to that thread on tap.</li>
  <li><strong>Auto-clear on view:</strong> Opening the chat on your Mac, browser, or iPhone clears the notification automatically across your devices.</li>
</ul>

<h2 id="calculator">Model your plan and API-equivalent spend</h2>
<p>
  Not sure whether to move from Pro ($20) to Max 5x ($100), Max 20x ($200), or pair Max 5x with your existing ChatGPT/Codex subscription? Run your exact workload in the <a href="/claude-pro-vs-max-calculator">Claude Pro vs Max Calculator</a>, or compare all four harnesses in <a href="/claude-code-vs-codex-vs-opencode">Claude Code vs Codex vs OpenCode vs Antigravity</a>.
</p>
`,
    ctaTitle: "Stop losing hours to 5-hour rate limits and missed approval prompts.",
    ctaBody: "Pair multi-account rotation, 5-hour priority auto-return, and coalesced Mac and iPhone alerts in Rudder.",
    faqs: [
      {
        q: "How does Claude Code's 5-hour usage limit work?",
        a: "Claude Pro and Max plans enforce a rolling 5-hour usage window alongside weekly caps. Usage depends on prompt length, repository context size, parallel sessions sharing the account, and model choice (Opus uses more quota than Sonnet).",
      },
      {
        q: "Can Rudder automatically switch from Claude Code to Codex or OpenCode when I hit a limit?",
        a: "Yes. You can configure a fallback chain across Claude, Codex, OpenCode (including OpenRouter), and Gemini. When a window caps out, Rudder builds a compact workspace handoff and continues on the next available harness.",
      },
      {
        q: "Does Rudder switch back to Claude automatically once the 5-hour window resets?",
        a: "Yes. Rudder tracks 5-hour priority reset windows and automatically returns to your preferred primary model/account once quota is available again.",
      },
      {
        q: "How do Claude Code notifications work on iPhone and Mac in Rudder?",
        a: "Rudder sends coalesced native macOS and iOS push notifications whenever an agent finishes, hits a usage limit, or asks a question. Tapping the alert opens that exact thread, and viewing the chat clears the alert automatically.",
      },
      {
        q: "Should I buy Claude Max 20x or pair Max 5x with Codex?",
        a: "If you run 2 to 3 parallel agents and already pay for ChatGPT Plus or Pro, pairing Claude Max 5x ($100/mo) with Codex fallback in Rudder often covers peak 5-hour windows without paying an extra $100/mo for Max 20x. Test your numbers in the Claude Pro vs Max Calculator.",
      },
    ],
  },
];
