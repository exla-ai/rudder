# Rudder v4 handoff (2026-11-04)

Release 6.12.0, eleven speed and reliability fixes (2026-12-26)

- In it: #137 #145 (the workspace cleanup saves unsaved edits before it removes anything, and no longer freezes the dashboard), #136 #139 #140 #141 #142 #143, and #134 #135 #146 for the engine that is off by default.
- Held: #132 (accepted later, small conflict with #142), #144 (draft), #121 and #130 (need a try on a real phone), #131, #110, #20.
- Cloud's stop handler ran on the 6.11.0 deploy (exit 130 is its own exit). It logs nothing on success, so there is no `state saved` line to look for.

Shared memory reaches agents (6.11.0, 2026-12-26)

- `memory_search`, `memory_profile` and `memory_list` cover Claude Code's own notes for the project (`~/.claude/projects/<dir>/memory/*.md`), so Codex, Antigravity and OpenCode find them too. Rudder only reads those files; `memory_forget` names the file instead of deleting it. Secrets are redacted on the way in.
- A new agent's first prompt ends with up to five notes that match its task (native `launch_notes.rs`, from `~/.rudder/memory/launch/<dir>.json`, which the home rewrites within a minute). No match adds nothing. An agent opened with an empty chat gets none.
- Staleness is judged against the default branch when the checkout sits behind it (`currentCommit` in `memory.mjs`). Rudder's checkout was 530 commits back, so every note read as verified.
- Self-RSI raises a finding when the daily memory evaluation stops running. Its monitor vanished on 2026-12-18 for a reason not found.

Releases 6.10.0 and 6.10.1, what is left (2026-12-25)

- #110 (Codex compacts in the background) waits for one real long Codex chat. It turns on a Codex feature OpenAI still marks "under development" and has only run against a fake service.
- Sleeping Fly homes now get a new image before anyone wakes them (#100). The first release with it is the first real run: look for `asleep on ... gave it ...` in Cloud's log and check those machines stay stopped.
- Held out of 6.10.1: #121 (iPhone and Mac apps open at once) and #130 (files upload when attached) need a try on a real iPhone or Mac. #132 (chats hear of new words over a socket) needs its dead network runs repeated on its last commit. #134 and #135 only matter with `RUDDER_ENGINE=fabric`, which is off by default.
- #128 makes Cloud save its state when it is stopped. The deploy of 6.10.1 still stops the old server the old way: look for `state saved, stopping` in the log of the deploy after it.
- #93 (chat polls held until the reply changes) was taken out of this release: after repeated 60 s spells away, WebKit on Linux got stuck in 4 of 16 tries, main in 0 of 16. Every connection to the server was dead and nothing opened a new one. To ship it, revert the "Hold held chat polls" commit, which also brings back a 30 s limit for a lost poll, and fix that first.
- `livePoll` on main: a poll answered right after sleep can raise the silence limit from 12 s to 80 s, and one whose body dies partway is not ended while the state poll still answers.
- Local MCP servers start on first use (`cloud/worker/mcp-lazy.mjs`). Checked with real Claude and Codex sessions, not with Antigravity or OpenCode.
- Agents on a home share one SSH connection per host for 10 minutes. Git hosts are left out, because a shared connection keeps the first key used.
- GitHub issue #56 (500 on login/start, 12-23) has no known cause: Cloud's log from that day is gone.

Shared helper research notes (2026-12-24)

- For parallel research, pass the same fresh `round` name on related `agents_start` calls. Each helper gets instructions to read `agents_notes` before starting, at milestones and before changing direction, and to share scoped findings and dead ends with evidence paths.
- The parent and those helpers can call `agents_notes` with `round` and an optional one-line `note` (600 characters). Pass `next_after` back as `after` to read new entries, 16 at a time. Notes stay under `.rudder/helper-notes` as peer data. They never wake an agent or replace a final reply.

Helper concurrency (2026-12-24)

- A parent can start more than four live helpers through `agents_start`. Helpers still cannot start nested helpers. Provider quotas, machine capacity and the separate plan scheduler still apply.
- Helper launches and reads share one worker per MCP session. Pending dashboard receipts no longer occupy blocking tool slots, and a full peer broker cannot block helper operations. Pending helper requests have an 8 MiB memory budget.

Shared decisions (2026-12-24)

- Task and thread routing share bounded choice validation and a short in-memory cache. New tasks can apply an available model and workflow for one launch. Local discussion and plan approval constraints still apply.
- Decision Assist is opt-in with a Gemini key. Cloud confirms team visibility before project context selection and completion advice. These hints never change verification, permissions or notification delivery. See README for configuration and the synthetic routing evaluation.

Agent routines, judgment and verification (2026-12-24)

- Manual requests reach the active model in the user's own words. Planner goals and explicit success criteria remain structured. Exact thread destinations, pending questions and file collisions stay local. Configured homes use Gemini for ambiguous destinations with a redacted message and titles.
- Schedule routine in the command palette opens Monitors. The home records a slot before dispatch, and the dashboard launches an isolated agent. A missing receipt pauses future launches. Delivered means a chat started. Review that chat for the outcome.
- Review with Claude gives a tool-free Haiku assessment for a pending Claude shell command. The hook still waits for a human answer. The read-only discover_tools MCP tool lists configured and available integrations.
- Cloud separates missing verification from approvals. Current-turn foreground results count toward configured checks. Skipped or detached checks are unconfirmed. No model can grant approval or mark a release live.

Phone navigation (2026-12-23)

- Closing a thread returns to the channel without leaving a duplicate entry in history. Back from a project or channel goes home. Phone links and remembered threads include the parent page for swipe navigation.

Inline tool images (2026-12-23)

- Chat and Threads show embedded screenshots from Claude, Codex and OpenCode tools. The poll sends references, and the signed-in viewer requests visible images from the run's own transcript. No project file paths or remote URLs are opened.

App Review (2026-12-23)

- Run prepare and submit from main with the confirmed version. It reads the app identity and build from that release tag and checks the attached build before submission. Prepare requires a screenshot for the embedded Watch app. App Store errors include nested review blockers.

Thread haptics (2026-12-23)

- Thread, tab and pane changes and drag snap points automatically trigger haptics on supported devices. Sound settings are independent.

Rudder 6.0.0 launches (2026-12-23)

- A starting thread or branch takes a name and a draft on desktop and iPhone. A matching receipt and the project roster identify the real chat. Drafts stay unsent.
- Branch requests carry the sender's ID through the dashboard inbox. The home publishes one launch row before replying, watches queued receipts and coalesces the full project refresh.
- Workspace prep reads Git status outside the jj lock. The App writes context to the target before spawning and mirrors the roster once per batch. The isolated Codex helper wakes its caller on stderr EOF.
- App Store preparation can schedule publication after approval for a confirmed version. Submission still requires its own confirmation.

Deployment scope (2026-12-23)

- Model handoffs and first-message edits use the project's deployment policy. Agents carry approved releases through live verification.
- The worker checks local edits without requesting a push or a live release when the user holds deployment.

Thread and branch startup (2026-12-22)

- Desktop branch sheets close on submit and keep the draft and model selection for a refused launch. A side thread opens when ready if the user stayed in the same conversation.
- The dashboard answers new task requests with the run ID after launch. The app opens the run directly and refreshes past any state poll that began before the receipt. Explicit new threads only scan existing agents for path collisions.
- Workspace creation uses the nearest ready snapshot or checks out immediately while the builder runs. A cold checkout sets its description during creation.

Desktop editor and splits (2026-12-22)

- Open Editor from Chat or Threads on desktop. CodeMirror follows the latest file and lines reported by agent tools. Clicking code, choosing a file or typing pins it. Drag file tabs to rearrange them. Tabs stay with the agent and workspace for the app session. Mobile keeps Files.
- The footer shows the Git branch or jj workspace or change ID. Toggle inline changes with the addition and deletion counts. File saves use the existing revision check.
- Drag a divider to see the split and snap to half. Double-click or press Enter to balance, use arrow keys to resize, hold Shift for smaller steps, or press Escape to cancel a drag.

Thread names (2026-12-21)

- Tap an open thread's title or choose Rename thread in the row or panel menu. Side threads have their own menu. Renaming uses the same saved name as Chat.

Host disk and plan usage (2026-12-19)

- `rudder-home-apply-update` removes the repository's other images before each pull, keeping the running one (the rollback target) and the requested one. Nothing removed them before: 51 images (75 GB) filled home-53c2's 77 GB root disk, and the 5.25.0 pull had no room to unpack. A full disk now fails with "the host's disk is full (N free)". Existing hosts get the script from `rudder cloud host`; home-53c2's was installed by hand.
- home-53c2's workspace volume grew from 500 to 800 GB (it was 99% full while the home sat on 5.21.0, before the 5.23.0 cleanup).
- Plan usage: an account's resets are one line (count, next expiry, Use). A refused or missing sign-in sets `AccountQuota.signIn` ("missing" or "expired"), and the popover shows "Sign-in expired" with Sign in again. A refused Codex sign-in still names its account and plan from the stored id_token. Codex plan `promax` reads "Pro Max".

Chat and Threads keep their place (2026-12-19)

- On a computer, Threads has its own place, apart from the Chat tabs (`rudder.threadsPlace`, tabs.js). Switching modes parks one side's screens and brings the other back as it was left: its chat, scroll, draft and pair. A thread on screen opens as its chat, in the tab that has it, or in a new tab, keeping its pair. Tab keys do nothing in Threads.
- Each channel reopens the thread last open in it (`rudder.channelThreads`) until you close it with the close button or go Back out of it. It also keeps its filter (`rudder.channelFilters`). Both work on the phone too.
- "Open side by side" (split icon) is in a chat's top bar, the thread header and a thread's menu. With 1100 px or more it shows two chats or threads in the main area, using the existing split. A picker lists the chats. It is hidden on phones.

Codex message receipts (2026-12-18)

- When Codex continues a thread in a new rollout file, Rudder checks that file for the sent message and shows the continuation in chat. Chat history respects the byte cutoff recorded for each earlier file. A send still needs a matching user turn to confirm delivery.

Feedback privacy (2026-12-17)

- Manual and automatic feedback snapshots draw layout shapes only. Reload an open client before reporting with a snapshot. Cloud rejects older wireframes that could show private chat titles.

Threads (2026-12-17)

- Recent, Unread and Inactive show formatted replies. Open side threads from the channel. The conversation header no longer repeats them as tabs.

Inactive chats (2026-12-17)

- In Chat, expand Inactive in a project or its sidebar to find finished, merged, paused and stopped conversations. Threads has an Inactive filter that includes side threads. Pins, unread replies, ongoing work and requests for attention stay visible. Grouping leaves retention and cleanup unchanged.

Burst builds (2026-12-17)

- A home queues heavy work and prefers builders with recent project caches. Two quick, upload-bound runs can move a portable check home. Queue timeouts exit 75 unless explicitly allowed to run locally.
- Burst Cargo uses sccache with incremental compilation off. Each command reports timing locally. Routing decisions expire in memory.

Threads (2026-12-17)

- On desktop, the tab strip slides away in Threads and returns in Chat. Open tabs stay in place.
- Channels open on recent replies. Unread positions stay on the device. Open a reply in its own thread or expand it inline.
- Auto-route continues a clear active match or a short follow-up to the only active thread. The dashboard rechecks the live terminal and waits for acknowledgment. General and New thread override one send.
- Other messages go to General unless the home has GEMINI_API_KEY for semantic routing. Gemini Decision 2 receives the message, candidate titles, activity and local match hints. Attachments and transcripts stay out of routing. Provider failures keep the draft.

Home startup (2026-12-17)

- Workspace requests wait for preceding project lists to apply in order. A slow vault refresh can no longer make a send miss a reopening project or let an older list close a newly added project.

Voice and Self-RSI (2026-12-16)

- Voice gives one priority item with separate counts for requests, reviews and finished work. Ask for a project or more detail. A queued task and a requested interruption have distinct acknowledgments.
- Self-RSI replays twelve synthetic scenarios on the installed worker. Run `npm --prefix cloud run build` and `node scripts/self-rsi-voice.mjs` to reproduce the checks. Settings shows the results under Self-RSI benchmarks. The separate manual, paid realtime smoke test grades spoken responses on a fake home. Neither benchmark uses customer calls.

Branch conversations (2026-12-15)

- Branch agent and New side thread offer Compact conversation. It starts off. The branch summarizes its own copy before the optional first message. Switching providers already starts a side thread from a summary.
- Claude runs the command at launch. Codex, Antigravity and OpenCode wait for the copied session and an idle prompt. A stopped or replaced terminal cancels delivery of the held message.

Conversation status (2026-12-15)

- Finished marks a completed turn. Ready means the composer is idle. Neither requires a reply. Needs you names the specific request or blocker.
- The native dashboard checks workspace changes in the background. Manual changes prompt Review changes, then Ready to merge after review. The worker and control plane carry the phase and action reason to clients. Checking and automatic merging stay in progress until they settle.

Self-RSI v3 and managed skill evaluation (2026-12-15)

- Settings shows seven Self-RSI views for an admin's own connected home. The worker retains up to 500 runs for 30 days and 128 typed events per run. Only aggregates reach the dashboard. Outcomes and comparisons with similar runs are observational. Missing evidence stays unknown.
- The installed monitor at `/opt/rudder/scripts/self-rsi.mjs` ranks independent runs. Automatic investigation needs a fresh scan, three complete traces, a free fixer slot and remaining budget (two per UTC day). Outages and new issues have priority. Release approval is separate.
- Run `node /opt/rudder/scripts/self-rsi-experiment.mjs` from the candidate checkout. See the script header for plan and case formats. For managed skills, freeze reviewed synthetic cases before drafting changes. The Linux replay uses 28 fixed checks and skill evaluation adds three paired model trials. Apply only qualified bytes, review the diff and record the verified release commit with `deployed`. The installer preserves locally changed files.
- The monitor verifies the running worker revision and packaged skill. A regression suspends promotion and requests recovery once. Restore the qualified contents in a replacement release, then run `recover ID FULL_COMMIT --worker-dir /opt/rudder-worker --skills-dir /opt/rudder/assets/skills` on that revision. No live home is restarted by this process.

OpenCode chats carry on when their model comes back (2026-12-14):
- A chat on a model served from this machine or through a tunnel (OpenCode provider with `options.baseURL`, such as the Qwen4 model on a Colab G4 behind 127.0.0.1:8090) failed its turn with "Cannot connect to API" whenever the server was down, and the user had to send the message again. `cloud/worker/model-reconnect.mjs` (checked every 15 s from `home.mjs`) finds OpenCode runs whose turn failed that way within the last 30 minutes, probes `<baseURL>/models` from the global and project `opencode.json`, and once anything answers sends the chat one carry-on message through the delivery queue. Providers without a baseURL are left alone.
- The Colab model itself is kept up outside the repo: `/workspace/tools/bin/qwen4-colab watch` runs as the home stream monitor "Qwen4 model on Colab". It runs a kernel cell every 10 minutes (Colab ends sessions whose kernel is idle, and the SSH-served model never touches it), reopens a dropped tunnel, and starts a new session when Colab ends one, with an alert on the user's devices. `qwen4-colab stop` leaves it off until `start`.

Apple Watch app (2026-12-14):
- `ios/Watch` is a watchOS 10 app (`RudderWatch`, `ai.exla.rudder.watchkitapp`) embedded in the iPhone app (`ios/project.yml`, Embed Watch Content). It lists what needs you and what is working (`/api/app/state`), and an agent screen allows or denies a permission, approves a plan, picks a question's option, sends a dictated or scribbled reply (`/api/app/send`, `/api/app/answer`) or opens Talk to Rudder about that agent. `ios/Shared/RudderClient.swift` is the API client both apps compile.
- Sign-in: the iPhone app sends its bearer token (and server) to the watch as the WatchConnectivity application context (`ios/App/WatchLink.swift`); the watch keeps it in its own Keychain. Signing out on the phone sends a context without a token. A 401 on the watch forgets it.
- Voice: watchOS gives an app no WebSocket outside audio streaming, calls and workouts, so the realtime session lives on Cloud (`cloud/src/voice-turns.ts`, `POST /api/app/voice/turn` and `/turn/end`). The watch records a 24 kHz mono WAV, stops on 1.3 s of quiet or a tap, and plays the WAV reply; Cloud holds one push-to-talk realtime session per watch conversation (`voiceSessionConfig({ pushToTalk: true })`, `turn_detection: null`), runs tools with `runVoiceTool` and closes it after 3 idle minutes. Same model, voice, tools and hourly session limit as the phone (`takeVoiceMint`).
- Notifications: agent pushes carry `category: rudder.agent.needs` (`cloud/src/apple-push.ts`). The iPhone adds a background Reply text action (`DigestReminder.sendReply`); the watch registers the same category with Reply and Talk to Rudder (`ios/Watch/WatchNotifications.swift`), so iPhone notifications mirrored to the wrist get both. Nothing reaches either device until Cloud has an APNs key: `RUDDER_APNS_KEY_ID`, `RUDDER_APNS_TEAM_ID` (P76SY8RFGL), `RUDDER_APNS_KEY_P8` are still unset on rudder-cloud-control.
- Shipping: `ios/scripts/appstore.sh archive` signs the watch app ad hoc before the iPhone app and checks its bundle id and build number; `appstore.mjs identity` and `prepare` register `ai.exla.rudder.watchkitapp` too. QA: `scripts/ios-qa.sh <dir> <ref> watch` screenshots the watch app on a watch simulator as the demo account. The next App Store submission needs Apple Watch screenshots in `ios/appstore`.

Your Wrapped (2026-12-14):
- Settings > Your 2026 Wrapped opens a full-screen story of the year with a soundtrack made in the browser from it (`cloud/app/wrapped.js`, `wrapped-story.js`, `wrapped-music.js`, `wrapped.css`). Each harness the viewer used is an instrument, the tempo comes from how hard their days ran and the melody from their hours; slides move on the bar line.
- The home reads its own agent logs (Claude, Codex, Antigravity, OpenCode) in the background (`cloud/worker/wrapped.mjs`, home RPC `wrapped`, `GET /api/app/wrapped?year&tz`) and caches per-file summaries in `~/.rudder/wrapped/files.json`; the first read of a busy home takes about 35 s, the app shows its progress. Rudder's own helper sessions (SDK titles, `codex exec` probes, sign-in checks, teammate messages, scheduled check-ins) count toward tokens and cost only, never as the person's prompts.
- Comparisons and the Rudder twin come from published research, not other users (Rudder is too small, and matching on people's chats would identify them). Each benchmark shows its source and appears only when the viewer's number makes it true: Anthropic Claude Code cost docs, the April 2026 Stack Overflow pulse survey (single vs several agents), Claes et al. ICSE 2018 (office hours), Anthropic research June 2026 (actions per prompt), GitHub Octoverse 2026, Stack Overflow survey 2026.
- Mock: `/app/__mock/wrapped/<ready|building|asleep|old|empty>` in `cloud/app/dev-mock.mjs`.
- 5.8.0: opening Wrapped goes straight to real full screen (the Mac app's web view now has element full screen on; an iPhone's web view has none, and the overlay already fills it). Wide screens set words left and the picture right. A How you compare slide and Top N% chips place the viewer in published splits: Jellyfish March 2026 (peak agents at once, Claude Code users over 30 days: 84% one or two, 11.4% three, 4.7% four or more), Stack Overflow 2026 hours a day (10,926 daily AI users), Anthropic's $13 average and $30 90% line for daily spend, and 10 tool calls per prompt. Only spend is an estimate (a log-normal through the 90% line, `spendBelow` in `wrapped-story.js`) and says so. A rank shows only in the top half of its split.
- 5.9.0: the soundtrack is a song in sections (`SECTIONS` in `wrapped-music.js`, one per slide from `songForm` in `wrapped-story.js`): intro, verse, a build with a snare roll and riser only where a chorus follows, a chorus with a hook made from the hours, a disco groove, a breakdown that ends on A, and a last chorus a whole step up. The Mac app puts its whole window in macOS full screen for Wrapped (`windowFullScreen` bridge message, `RUDDER_NATIVE.windowFullScreen`) and drops its titlebar strip while full screen; element full screen is off again. The big number keeps room under its baseline for a thousands comma. Separately, the native app kept only 80 characters of a failed turn's reason (`parse_signal_detail`), which cut Antigravity's quota error before the reset time; it keeps 300 now, and the chat notice says the quota ran out, when it resets and to switch models.
- 5.9.1: going back (or Watch again) left the bars ahead of the slide partly filled; every bar is set on each move now. Wrapped is always full screen: it goes there on open, and any tap or key while it is out (refused, Esc, the green button) goes back in. The full screen button is gone. The Mac app 5.9.0 never published (its npm job failed), so Macs run 5.8.0, which takes the element full screen path.

Cmd+, Settings tab and Self-RSI skill telemetry/hygiene (2026-12-14):
- `Cmd+,` (and Mac menu Settings via `window.rudderOpenPath({ path: "/app/settings" })`) now focuses an already-open Settings tab or opens Settings in a new tab to the left of the current tab while keeping project tab groups contiguous (`cloud/app/tab-groups.js`, `cloud/app/tabs.js`, `cloud/app/app.js`).
- Self-RSI skill telemetry and sprawl hygiene: `cloud/worker/skill-telemetry.mjs` passively tracks skill invocations from normalized transcripts (Claude `Skill` tool + `SKILL.md` reads) in `~/.rudder/self-rsi/skills-usage.json`, inventories installed skills across Claude/Codex/Antigravity and project repos, measures per-harness prompt tax (frontmatter description bytes), and flags broken symlinks, drifted cross-harness copies, oversized skills, and unused global skills (gated by a 7-day observation window). Wired into `self-rsi-observer.mjs`, `fleet-metrics.mjs`, Settings > Fleet autonomy (`cloud/app/fleet-health.js`), `scripts/self-rsi.mjs` (`~/.rudder/self-rsi/skills.json`), and `scripts/self-rsi-evaluation.mjs` (batches `skill_hygiene` findings and encodes the 3-tier Self-RSI ladder: Rudder bugs first, skill hygiene second, gated earned skill creation third).

OpenCode credit checks and on-demand credential recheck (2026-12-14):
- `checkOpencode` in `cloud/worker/home.mjs` now sets `signedIn: !expired` so credit/billing failures (like OpenRouter 402) stay signed-in errors instead of marking OpenCode signed out and pushing users into ChatGPT OAuth. A top-up shows at the next 30-minute check, or at once with **Check again**.
- Added `recheckCredentials` home RPC + `POST /api/app/agents/recheck` + a **Check again** action on failed account rows and in every account's `...` menu in Settings > Agents (`cloud/app/app.js`), and labeled OpenCode's OAuth button explicitly as **Connect ChatGPT**.

Completion gate fixes and OpenCode error attribution (2026-12-14):
- Fixed five live dogfooding bugs found immediately after 5.3.0: `completion-gate.mjs` now compares `deployTarget.versionField` against `package.json` `version` (not a git commit SHA), skips stale pre-existing workspace diffs when `treeHash === baselineTreeHash` and the turn did not ask to ship, and matches chained shell command receipts. `home.mjs` now passes the latest user turn's prompt, captures turn-start `baselineTreeHash`, and extracts passing shell tool receipts from the turn's transcript instead of empty `[]`. `checkOpencode` prefixes probe failures with the configured default `opencode.json` model so Settings names which provider failed.

Autonomy architecture, context diet, durable delivery, and Self-RSI v2 (2026-12-13):
- Context diet and GC: `src/rudder-md.ts` and `native/src/gitio.rs` cap generated `RUDDER.md` under 3.5 KB (at most 8 recent ready rows, 4 completed rows), strip zombie `RUDDER_PLAN_TASKS` blocks > 4 KB when no plan is active, compute `Ship status` against local `main` when root checkout `HEAD` is detached, and export `lintContextFiles`. `cloud/worker/cleanup.mjs` adds deterministic `sweepStaleWorkspaces` and `reapZombieRuns` to the hourly cleanup pass.
- Precision prompting and mid-task handoff: `src/goal.ts`, `src/brain.ts`, `native/src/tasks.rs`, and `native/src/launch.rs` classify prompts as `Answer`, `Build`, or `Ship` (no `Objective:`/`Done when:` boilerplate on read-only/casual prompts), load per-repo `.rudder/policy.json` summaries for Tier-1 auto-ship ownership and Tier-3 hard gates, and `cloud/worker/handoff.mjs` immediately resumes mid-task/usage-fallback handoffs instead of pausing for a summary turn while carrying Work Ledger and autonomy policy briefs.
- Autonomy policy, deterministic completion gate, Work Ledger, and stateless monitors: `cloud/worker/autonomy-policy.mjs` defines Blast-Radius Tiers 0-3 (`.rudder/policy.json`); `cloud/worker/completion-gate.mjs` runs deterministic post-turn checks (clean worktree, check receipts after latest tree hash, live health probe) with a 2-retry circuit breaker; `cloud/worker/work-ledger.mjs` persists compact `<1.5 KB` per-thread ledgers and reset recommendations; `cloud/worker/monitors.mjs` defaults `command`/`http` monitors to `stateless: true` with external rolling state and bounded thread ticks.
- Self-healing delivery queue and collision-aware router: `cloud/worker/delivery-queue.mjs` wraps sends and model switches in `home.mjs` with idempotent `requestId` persistence and automatic recovery for `menu_open`, `usage_limit`, and transient settle races. `cloud/worker/thread-decisions.mjs` adds Work Ledger / touched-files scoring, open-ask / recent-followup routing, and a file-ownership collision guard against active writers.
- Outcome-driven Self-RSI v2 and Fleet autonomy panel: `cloud/worker/fleet-metrics.mjs` collects zero-LLM fleet KPIs (steer/switch delivery rates, oversized docs, stale workspaces, zombies, auto-ship repos, Self-RSI fixers/candidates). `scripts/self-rsi.mjs` and `scripts/self-rsi-evaluation.mjs` triage single eval-regex hits into `batched-candidates.json` instead of triggering Opus fixer releases, enforce a single-active-fixer concurrency guard, and attach `fleetMetrics` to `latest.json`. Admins see live metrics in Settings > Fleet autonomy (`GET /api/admin/fleet-health`, `cloud/app/fleet-health.js`).

Production releases and minor versions (2026-12-13):
- Settings > Production releases, shown to admins only (`state.admin`, the `RUDDER_ADMIN_EMAILS` list), reads every surface live through `GET /api/admin/releases` (cloud/src/releases.ts, cloud/app/releases.js). Rows: CLI (npm `latest`), Mac app (latest GitHub release `mac-v*`), iPhone app (App Store public lookup), Cloud (the build's `RUDDER_VERSION` and `RUDDER_COMMIT`) and Cloud machines (the worker image pin plus the Rudder each connected home reports). Each row is Live, Behind or Not tagged yet against the newest `vX.Y.Z` tag. GitHub, npm and the App Store are asked at most once a minute (GitHub allows 60 unauthenticated calls an hour).
- `cloud/Dockerfile` refuses to build without `--build-arg RUDDER_VERSION` and `RUDDER_COMMIT`; `/health` reports both.
- Not shown yet: the iPhone app's next version and its App Review state. That needs the App Store Connect key on Cloud (only the repo secrets have it).
- Versions: any new feature or visible change bumps the minor, fixes alone the patch (AGENTS.md, Shipping). 5.2.0 is the first under that rule.

Open pages reload onto a new deploy (2026-12-13):
- The iPhone and Mac apps keep one web page for days. Coming back to the foreground calls `rudderRefresh`, which refreshed data only, so a Cloud deploy reached them only when the system ended the app. GitHub #47 (12-12) came from a phone still running code from before f184ebef (12-09), which stopped filing urgent monitor toasts as UI errors. Self-RSI then took its own alert, filed as an issue, as a new finding.
- The build writes its id into the shell (`<meta name="rudder-build">`, the same id as `sw.js` BUILD). On `visibilitychange`, window focus and `rudderRefresh`, at most once a minute, the page fetches `/app` and reloads when the served shell names another build (`cloud/app/build-check.js`). Drafts and sends waiting for a receipt survive the reload; a file with unsaved edits holds it, since the apps show no "leave page?" prompt. Tests: `tests/app-build-check.test.mjs`, `tests/cloud-app-build.test.mjs`.

Harness moves in projects with no remote (2026-12-12):
- With no remote `main`, jj's `trunk()` is the root commit. `notInMain` (cloud/worker/handoff.mjs) passed its all-zero id to `git log`, which failed with "bad object", so an isolated chat with changed files could not move to another harness, from the picker or by usage fallback. It now leaves out `root()`. Seen in rudder-all-agents and jev-backbone. Test: `tests/harness-handoff.test.mjs`.

Agent Flow controls (2026-12-12):
- Run flow is off on an empty canvas (GitHub #46: the home refused the run and the error toast was filed as a bug), and Run, + Agent and Templates stay off until the saved flow loads. Run saves the canvas first, so a Run or + Agent tap during a slow load used to save an empty or one-agent canvas over the user's flow. The button state is `runButton` in `cloud/app/flow-run.js`; the dev mock refuses an empty run as the home does.

Tool cache pruning (2026-12-12):
- `pruneToolCache` (src/tool-cache.ts) is the only pruner. The home's hourly cleanup and `pruneCaches` load it from dist. It deletes whole cache entries in LRU order: an npm index bucket with its content, an `_npx` install, a uv bucket entry such as an unpacked wheel, or an extracted cargo crate or git repo. Directories are renamed before they are removed. Index buckets whose content is gone are removed at any size.
- The old pruner deleted single files, leaving entries the tools still trusted. `npm view` failed with "Invalid response body ... ENOENT", `npx prettier` failed with "Permission denied", and uv installed `imageio-ffmpeg` without its modules. The live home was repaired by hand on 12-12. Builders' caches from before then can still hold half-deleted uv, cargo or `_npx` entries.

Overlay fork check-out (2026-12-12):
- An agent's own `jj new`, `jj rebase` or `jj edit` in a Linux overlay fork used to swap the lower directory and delete the upper and work directories under its live mount. The agent kept seeing the old files and every new write failed with "No such file or directory". Since 12-09 every Self-RSI fixer forked from the user's checkout at 5.1.19, so each rebase onto main hit this.
- Inside the fork's namespace (`/proc/self/mountinfo` lists an overlay at the workspace path), `check_out` now writes the difference through the mount and keeps the lower. Outside it, check-out still swaps the lower and resets the upper. A host-side check-out of a fork whose agent is still running would break that agent's mount in the same way.
- A path conflicted in the new tree is removed from the view and stays conflicted in snapshots until the agent writes it. Snapshot gives kept conflicts the working copy tree's labels. Tests: `cargo test -p rudder-vcs-bridge --features cli --test rudder_jj_cli`.

Usage resets (2026-12-11):
- The sidebar meter's popover lists the resets each provider has granted an account (`AccountQuota.resets`, src/usage.ts) and uses one on "Use" after one confirmation: `POST /api/app/usage-reset` -> home RPC `usageReset` -> `redeemUsageReset`. The meter shows "N <provider> resets available" when any can be used now.
- Codex: `GET /wham/usage` counts them (`rate_limit_reset_credits`), `GET /wham/rate-limit-reset-credits` lists them, `POST /wham/rate-limit-reset-credits/consume` `{redeem_request_id, credit_id}` uses one (codes reset, nothing_to_reset, no_credit, already_redeemed).
- Claude: the usage call asks with `cedar_ember=1` and Claude Code's own User-Agent (`claude-cli/<installed version> (external, cli)`; any other client is refused as "surface"), so one call returns the meters and the grants. Using one: `POST /api/organizations/<oauthAccount.organizationUuid>/reset_rate_limits` `{program: "cedar_ember", grant_id, request_id}`, then the grants are read again, since Claude Code trusts only that re-read.
- Antigravity: banked resets arrive in `retrieveUserQuotaSummary` (`bankedResets`, agy 1.5.29; 1.5.15 has none) and are claimed with `claimBankedQuotaReset` `{project, resetId, requestId}`. One that is not claimable says why (usage above 20%, or family plan manager only).

- GPT-6.3 Astra (`gpt-6.3-astra`) reaches Codex's model list only on Codex 0.177 and later, so the image pins Codex 0.177.1. The pickers list it from Codex's own cache with no Rudder-side model table.
- A Codex model takes exactly the effort levels its cache lists, now including `max`, `ultra` (delegates to subagents) and `persistent` (GPT-6.3 Astra: keeps working on a long task and can use many more tokens). Rudder passes the chosen level to `model_reasoning_effort` unchanged; the old max-to-xhigh mapping is gone. `minimal` is not offered.

Threads (2026-12-10):
- Project Threads puts the latest reply at the bottom of each pin group. A side-thread reply also moves its parent conversation. The open thread's model label opens its model picker.
- The project composer defaults to Auto-route. The home checks recent threads in that project for a clear context match and continues only a ready saved conversation. New thread skips matching for that send. Explicit thread replies use the selected chat.
- `POST /api/app/thread-decisions` returns the route and delivery status. The home pins the destination per request ID before writing to the steer inbox. The native dashboard rechecks that the selected thread can take the send. A refusal keeps the draft in the composer.

Chat delivery (2026-12-10):
- A pasted message settles when Antigravity records it without zero-width spaces. Rudder clears the outgoing copy and keeps the transcript entry in order.

Self-RSI benchmark (2026-12-10):
- A lost home connection during a transcript read leaves the chat open. The next poll checks the cached page and any pending message receipts. Interrupted sends still report an unknown outcome.
- A new task or channel message survives a control connection that drops before the answer (issue #57). Cloud waits for the home to reconnect and repeats the request once with the same request ID, which the home takes once. A message to an existing chat is not repeated: it can answer an open question or change harness, and neither is keyed by the ID.
- Fixer requests include source eval row IDs. A Self-RSI fixer's own failing calls stay graded, and the monitor counts them as investigation without opening another request: it reads the row's run record (`.rudder/runs` or `.rudder/closed` in the fixer project) and matches the request line it wrote into the task. Fixers replay and reproduce the failures they were sent; 4 of 13 requests (12-10 to 12-12) came from the previous fixer's own calls, and 2 more on 12-13 because the worker-side stamp 5.1.53 used for this never reached the home (still on worker 5.1.50). Ordinary agents' failures open findings as before.
- The silent failure eval skips `Permission denied` lines for another process's `/proc/<pid>/` entries and a filesystem's `lost+found`. An agent's own `ls /proc/*/cwd` (12-12) and `find /workspace` (12-13) each opened a paid fixer run. Other lines in the same output still count. Replaying every graded call from 12-12 to 12-13 (43,436) through both graders changed only those calls.
- The silent failure eval skips a Claude Bash command that only reads (`cat`, `tail`, `grep`, `ls`, `sed -n` and similar, with no substitution, here-document or clipped summary), as it skips Read: the output is file contents. On 12-13 an agent's `cat` of its own replay log, which held its script's `/dev/shm` exec failure (noexec on external-host homes), opened a paid fixer run. Codex calls are still graded, because a code-mode summary shows only a script's first command. Replaying 48,625 graded calls from 12-11 to 12-13 through both graders changed only that call.
- The web search eval counts a CAPTCHA, 403, 429, rate limit or "No results found" notice only when it starts a line (5.2.2). Real results quoting pages about CAPTCHAs or rate limiting failed the check, and two such Antigravity searches on 12-13 opened a paid fixer run. Replaying 612 graded searches from 12-06 to 12-13 through both graders changed only 4 such false positives; no real block appeared in that time. Antigravity's own `search_web` error "no summary returned from GenerateContent" (19 in that week) is a provider failure and still fails the check.
- A send to a chat whose provider allowance is spent on every signed-in account fails with the `usage_limit` receipt code instead of `refused`. Self-RSI records it as `send:usage_limit` and does not open a request for it. All 29 retained `send:refused` rows (12-11 to 12-13) were this refusal, and three of them (ps3y6, ibwx4, t4mgk) started paid fixer runs. The rows the installed 5.1.50 dashboard writes still say `refused` until the home updates.
- Feedback reports send route templates to the report editor and GitHub. Project, agent and thread identifiers are removed from the route field and from app links in report text.
- The scheduled checks read Cloud health, desktop and mobile browser observations, GitHub issues, passive tool grades, action receipts and typed trace findings. Receipt counts describe events. A receipt alone cannot verify a stop or a model switch.
- The benchmark keeps local history in `~/.rudder/self-rsi/benchmarks.json`. Run `node scripts/self-rsi-benchmark.mjs ~/.rudder/self-rsi/benchmarks.json` to see coverage and the latest results. Pass `--before SOURCE --after SOURCE` to compare builds on the same cases, model and coverage.
- Synthetic checks cover sends, stops, model changes, file opens and tool failures. The daily memory and coordinator checks use synthetic evidence and persist only their grades. For a prompt change, use `scripts/self-rsi-prompt-eval.mjs --baseline FILE --model MODEL` to grade the prior prompt and the candidate with identical cases.
- The signed-in browser mock holds back home state while submitting from a deep link on desktop and mobile. The composer waits for the connection and keeps newer draft edits. The phone home header wraps its controls when space runs out. Run `node scripts/self-rsi-browser-eval.mjs --report ~/.rudder/self-rsi/browser-eval.json` after app changes. Production browser observations currently cover the sign-in screen.
- The signed-in panel monitor runs `node scripts/self-rsi-panels.mjs --watch --shots ~/.rudder/self-rsi/panel-shots --report ~/.rudder/self-rsi/panels.json` from a source checkout with Cloud built and headless Chromium available. It captures ten surfaces at desktop and phone widths every 30 minutes using a loopback fixture. Keep the probe checkout on the build under evaluation. It keeps 24 batches and reports which panels loaded, fit and stayed free of page errors.
- The composer keeps oversize drafts and shows how to shorten or attach them. The app API forwards full prompts through 64 KB of UTF-8 and rejects larger prompts before calling the home.
- HTML file links in chats open the sandboxed viewer. The file viewer only offers a download when the file fits its 16 MB download limit.
- The native iPhone pass runs daily through the encrypted Offstage simulator workflow with the dedicated demo account. Run `node scripts/self-rsi-iphone.mjs --ref main --watch --shots ~/.rudder/self-rsi/iphone-shots --report ~/.rudder/self-rsi/iphone.json` from the benchmark checkout. It retains seven screenshot batches and records the workflow revision, live Cloud image and simulator. A run with a different screenshot recipe reports partial coverage.
- The home notification report counts queued and relayed entries in the retained queue, pending entries, and the oldest pending age. The relay cursor measures socket handoff. Cloud emits `rudder.control.notifications` when its OpenTelemetry exporter is configured, covering inbox ingestion, push skips, per-device attempts and APNs outcomes. Device presentation remains unmeasured. Both tracks omit message text, routes and device identifiers.
- Fixers compare the active cases with unchanged graders and can propose new synthetic cases for review. Live confirmation of stops and model switches still needs matching trace evidence.

Self-RSI memory evaluation (2026-12-10):
- Run `node scripts/self-rsi-memory-eval.mjs --model haiku` from a source checkout. It gives two fresh Claude sessions random, synthetic facts through Rudder's real read-only memory search tool, then grades exact answers. The fixture checks shared preferences, project scope, a missing fact, and a superseded Git-linked note.
- On a Cloud home, supervise `node /opt/rudder/scripts/self-rsi-memory-eval.mjs --watch --model haiku --worker-dir /opt/rudder-worker --report ~/.rudder/self-rsi/memory-eval.json` as a stream monitor. It runs daily and retries incomplete runs and unconfirmed answer failures after 30 minutes. The main Self-RSI check reads the report and queues confirmed regressions. Reports retain 30 prior runs with the memory code fingerprint.
- Search outside a recognized project covers global notes only. Project-only profiles keep their matching results project-only.

Rudder 5.1.41 (2026-12-09):
- A Self-RSI monitor with auto-fix enabled can release confirmed fixes on the owner's behalf. The owner grant lives in `~/.rudder/self-rsi/release-approval.json` with `projectDir` and `repository` matching the monitored checkout and GitHub repository. Release still uses the staged Rudder workflow and verifies Cloud, npm, and the Mac app.
- Self-RSI attaches eval recording times to findings so separate batches survive the cooldown. The silent failure eval recognizes short diagnostics such as `403 Forbidden`.
- Tool evals wait for each call to return. Completed searches with empty output still fail the check.
- Urgent inbox notifications keep their alert styling and action without filing an automatic UI error report.

Rudder 5.1.40 (2026-12-09):
- Pinning a project, chat, or thread moves it into the pinned group and animates the rows that change position. Reduced motion updates the order immediately. Unpinned threads stay in start order.

Rudder 5.1.39 (2026-12-09):
- Homes running Self-RSI record sends, interrupts, manual and automatic model switches, and file opens separately from agent turns. The observer samples recent traces from all agents in the home snapshots, including linked helpers. Reports keep typed outcomes instead of message text or file paths.
- Native send receipts mark transcript-observed sends. Self-RSI flags an automatic restore that immediately reverses a manual model choice. Run `node scripts/self-rsi-prompt-eval.mjs --model claude-fable-5-2` to check the coordinator on synthetic action cases.
- The silent tool failure eval detects diagnostic lines so source code and documentation that mention error strings do not trigger alerts.
- Self-RSI checks all eval rows since the previous run, reports missing coverage, and alerts once per failed tool call. Recent trace findings survive scans and restarts. Desktop and phone observations run independently, and unanswered fixer requests are withdrawn before retry.
- Eval scan watermarks are retained per run, so a busy agent cannot make another agent's tool calls appear new.
- Model sheets keep the selected row in view, show exact IDs, and support arrow keys and type-to-search. The home publishes the queued model separately from the active model, so reloads and effort changes keep the same selection.
- Point the scheduled monitor at `/opt/rudder/scripts/self-rsi.mjs` once the worker image includes the observer. Check `~/.rudder/self-rsi/latest.json` for action, trace, and viewport coverage. A fixer request waits for the owning dashboard receipt and retains explicitly rejected findings for retry.

Rudder 5.1.38 (2026-12-09):
- Opening a chat from a link or notification brings its existing tab or split pane forward, preserving the chat and draft.

Rudder 5.1.37 (2026-12-09):
- Pending chat sends survive a refresh in the same tab. Rudder checks the original request for delivery and keeps Retry available when the response is missing.

Rudder 5.1.36 (2026-12-09):
- Settled agent replies and prompts are recorded in the cross-device notification inbox from Cloud home snapshots. Reply timestamps catch turns that finish between snapshots.
- The iPhone shell registers for APNs. The control plane stores the device token against its signed-in session and honors its notification settings. Production delivery requires the APNs provider key described in the iOS shipping skill. Verify a reply with the phone locked and with Rudder closed before submitting the build.
- Threads show unread replies and keep the selected conversation in the URL. Side threads use the dashboard receipt to open the exact new run and launch directly on models of the same harness. Native model switches keep the active model through the running turn and report when a session cannot be reopened.
- Self-RSI limits the web search check to web search tools and includes the tool name in passive failure summaries.

Rudder 5.1.35 (2026-12-09):
- Updated delivery problem actions, thread navigation and the Agent Flow canvas. Side threads can start on a different model.
- Replaced Supermemory with Rudder's Markdown and SQLite memory and published the evaluation. The self-RSI monitor runs `scripts/self-rsi.mjs` every 30 minutes.

First-run interactive shortcut playground, streamlined single-agent quickstart, anonymized GitHub feedback/error reporter, cross-device Notification & Monitor System Plane, and Fly volume-claim recovery (`5.1.23`, `2026-12-05`):
- Cross-device Notification & Monitor System Plane (`native/src/monitors.rs`, `native/src/agent_mcp.rs`, `src/notify-cli.ts`, `cloud/worker/monitors.mjs`, `cloud/worker/home.mjs`, `cloud/src/notify-plane.ts`, `cloud/src/server.ts`, `cloud/app/notifications.js`, `cloud/app/monitor-center.js`, `cloud/app/monitor-center.css`, `tests/notify-monitor-plane.test.mjs`): added `notify_send`, `monitor_create` (`http`, `command`, supervised stdout-line `stream` with 5s debounce + exponential backoff, and timed `reminder`), `monitor_list`, and `monitor_delete` to `rudder_agents` MCP plus `rudder notify` in the CLI; added the home worker monitor scheduler and `events.jsonl` outbox relay; added `NotifyPlane` with durable cross-device inbox sync on `/api/app/state` and zero-setup `POST /api/public/notify/<token>` personal webhooks; tightened macOS/iPhone/browser notification delivery & chimes; and added the 3-tab Notifications & Monitors center (`Inbox`, `Monitors` with Active + History, and `Send & Webhook`) via the topbar bell, `Cmd+K`, and `/monitors`.
- Anonymized GitHub feedback & automatic UI error reporter (`cloud/src/feedback.ts`, `cloud/app/feedback.js`, `cloud/app/feedback.css`, `cloud/app/core.js`, `tests/cloud-feedback.test.mjs`): added top-right `Feedback` buttons, inline `Report` / `Report this` buttons on error toasts and failed machine banners, deduplicated background auto-reporting on UI/machine/5xx/JS errors, a client-side `<canvas>` anonymized UI snapshot renderer, and server-side deterministic + Claude Haiku privacy scrubbing before filing issues on `exla-ai/rudder`.
- Fly home volume-claim recovery (`cloud/src/server.ts`): `machineHoldingVolume` now matches `"volume already claimed by machine <id>"` alongside `"bound to machine"`, `createFlyWorkspaceMachineInner` automatically destroys any unrecorded orphan machine holding a workspace/home volume and retries creation across detachment, and `startHome` only treats HTTP 404 / `not found` as a destroyed machine so transient Fly API errors never rotate a live home's `workerToken` or wedge its volume.
- Interactive shortcut playground with WebAudio chime & haptics (`cloud/app/tutorial.js`, `cloud/app/tutorial.css`, `mac/App/AppWebView.swift`): replaced the shortcut-manual copy in the onboarding tour with warm conversational slides and an interactive `Try the shortcuts live` playground (`Option/Alt + ]`, `Cmd/Ctrl + K`, `Option/Alt + N`) where pressing real keys or clicking keycaps triggers live stage transitions, Mac `NSHapticFeedbackManager` / iPhone / browser haptics, and a synthesized WebAudio harmonic chime with a 3-of-3 completion arpeggio.
- Streamlined first-run `Get started` card (`cloud/app/app.js`, `cloud/app/styles.css`): `SetupCard` now requires only one signed-in coding agent plus one project (tucking extra harnesses and Tailscale under an optional disclosure), hides duplicate `Not checked yet` account cards while setup is open or the machine is booting, and replaces raw Fly RPC error strings with friendly recovery copy.

Mission Control, Rapid Needs You Triage, Diff Guide walkthroughs, Live Preview panel, dot-grid sidebar status, unified Branch/`/fork` across all four harnesses, proportional verification, and `/swarm` removal (`5.1.22`, `2026-12-04`):
- Unified Branch and `/fork` across all four harnesses (`native/src/branch.rs`, `native/src/launch.rs`, `cloud/app/slash-menu.js`, `cloud/app/agent-menu.js`, `cloud/app/app.js`): wired `Backend::Antigravity` (`fork_antigravity_session` + `antigravity_fork_command`) and `Backend::Opencode` (`opencode_fork_command`) into `branch_agent` (`native/src/branch.rs`), removed the stale `"Antigravity can't copy a chat into a new agent; type /fork in the agent's pane"` refusal, accepted `"fork"` / `"fork compact"` in `branch_request`, unified `/branch` and `/fork` in `slash-menu.js` so both open Rudder's `Branch agent` sheet (with optional prefilled prompt), and added `Branch` to the chat topbar menu and `Cmd+K` (`branch` / `fork` keywords).
- Antigravity `/compact` startup gate, pending-bubble settlement, and focus/tab wake (`native/src/detect.rs`, `native/src/main.rs`, `cloud/app/pending.js`, `cloud/app/app.js`, `tests/app-pending.test.mjs`, `native/src/app_tests.rs`): `antigravity_composer_ready` no longer false-positives on Antigravity 1.5.24's pre-session `Gemini 4 Neon · high` status line before `auto ·` / mode placeholder connects (preventing `Unknown command: /compact` and `/compact<msg>` gluing on reopened conversations), `composer_has_draft` and `clear_returned_prompt` detect and `Ctrl+U`-clear `> Unknown command:` buffers in Antigravity, `settlePending` settles glued turns and no-op slash commands superseded by later user turns without needing a page reload, and `AgentScreen` + global state polling wake immediately on window `focus` and desktop tab `revive`.
- Main agents, workers and planners favor a single integration or end-to-end check of the changed workflow. They reuse existing coverage and only plan or write unit tests when the user explicitly asks. This also applies to tasks added to a running plan.
- Proportional verification across worker prompts, local verifier, and `rudder-ship` (`src/brain.ts`, `native/src/tasks.rs`, `src/planner.ts`, `tests/verifier-efficiency.test.mjs`, `AGENTS.md`, `.claude/skills/rudder-ship/SKILL.md`): updated `WAIT_AND_READ_RULE` and planner `success` rules so agents skip tests on copy, CSS, config, or small obvious edits and run narrow checks only for non-trivial logic; changed `verifyRun` (`src/brain.ts`) to require check-command evidence only when `spec.success` explicitly names a command rather than auto-steering small edits over repo-wide `suggestedTests`; and updated `rudder-ship` + `AGENTS.md` so releases run proportional subsystem checks instead of the full workspace/TUI suite on every ship.
- Removed Rudder `/swarm` competing-experiment mode (`native/src/main.rs`, `native/src/tasks.rs`, `native/src/launch.rs`, `native/src/chat_edit.rs`, `native/src/models.rs`, `native/src/config.rs`, `native/src/gitio.rs`, `native/src/render.rs`, `native/src/app_tests.rs`, `native/src/fabric_runtime_tests.rs`, `cloud/worker/agent-status.mjs`, `tests/cloud-agent-status.test.mjs`, `src/operations/registry.json`, `README.md`, `docs/engineering-reference.md`, `site/claude-pro-vs-max-calculator.html`): deleted `SwarmPlan`, `/swarm [n] <task>` routing and conductor prompts, `swarmExperiment` run persistence and status exemptions, and reworded documentation and site copy around parallel isolated task runs coordinated through `All agents` and `/plan`.
- Guided Diff Walkthrough (`cloud/app/diff-guide.js`, `cloud/app/diff-panel.js`, `cloud/app/diff-panel.css`, `tests/app-diff-guide.test.mjs`): added `Guide` alongside `Unified` and `Split` in the Changes viewer with a 3-way sliding mode pill, an interactive Architecture Flow Map across 6 ordered stack layers (`Schema & Configuration` through `Documentation`), chapter-by-chapter progress and `Mark chapter viewed` toggles, extracted changed-symbol pills, deterministic hunk callouts (`detectFileNotes`), 1-click `/btw`-backed `AI walkthrough` Markdown summaries, and `/guide` + `Cmd+K` entry points.
- Live Preview side panel (`cloud/app/preview-panel.js`, `cloud/app/preview-panel.css`, `cloud/app/app.js`, `cloud/app/dev-mock.mjs`, `cloud/app/index.html`): added a right-hand `side-panel.js` Live Preview surface over `project.ports` and `GET /api/app/previews` with live green `:port` topbar indicators, port switcher pills, editable URL path bar, `Desktop` / `Tablet` (768x1024) / `Phone` (393x852) scaled device frames, draggable floating Picture-in-Picture (`PiP`) window mode, quote-URL-into-chat action, `/preview` slash command, and `Option/Alt+P` shortcut.
- Global `Needs You` Rapid Triage Deck & `All agents` Mission Control (`cloud/app/needs-deck.js`, `cloud/app/needs-deck.css`, `cloud/app/all-agents.js`, `cloud/app/all-agents.css`, `cloud/app/slash-menu.js`, `cloud/app/styles.css`, `cloud/app/desktop.css`): added `Option/Alt+N` (`Cmd/Ctrl+Shift+U` and `/triage`) flashcard triage across all blocked agents with inline `1..9` permission/question/plan answers and auto-advance, upgraded `All agents` with a collapsible `MissionControlDeck` showing live `Needs You`, `Ready for Review`, and `Working` swimlanes, and added 3x3 animated `.dot-grid` status matrices plus two-line detailed sidebar status rows.

Smooth motion across Changes diff viewer and Cloud/Mac/iOS app (`2026-12-04`):
- Changes diff viewer & app-wide motion (`cloud/app/diff-panel.css`, `cloud/app/diff-panel.js`, `cloud/app/side-panel.css`, `cloud/app/side-panel.js`, `cloud/app/styles.css`, `cloud/app/desktop.css`, `cloud/app/tabs.css`, `cloud/app/slash-menu.css`, `cloud/app/command-palette.css`, `cloud/app/chat-find.css`, `cloud/app/btw-panel.css`, `cloud/app/running-strip.css`, `cloud/app/subagent-tray.css`, `cloud/app/files-panel.css`, `cloud/app/artifacts.css`): added in-place CSS grid fold/unfold and `Viewed` checkmark transitions on diff file cards without full-list re-renders, a sliding Unified/Split segmented pill and mode/scope crossfade, animated file-list drawer and scrim, target ring highlights when stepping files, animated inline review drafts/cards and sticky review footer bar, desktop right-column side-panel entrance/swap transitions, mobile bottom-sheet slide-up, and disclosure/menu/tray animations across chat, slash menu, `Cmd+K`, Find, `/btw`, running strip, subagent tray, and sidebar lists with full `prefers-reduced-motion` support.

Changes / Diff Viewer side panel, inline review, cheapest-tier `/btw` routing, and Gemini Carbon / Antigravity chat fixes (`5.1.20`, 2026-12-02):
- Gemini Carbon / Antigravity chat turn wake, startup readiness, compaction, and pending-send feedback (`native/src/main.rs`, `native/src/detect.rs`, `cloud/app/pending.js`, `cloud/app/app.js`, `tests/app-pending.test.mjs`, `native/src/app_tests.rs`): `Paused` and `Done` rows with a live terminal wake to `Running` immediately on `PreInvocation` (`SignalState::Working`) even on ticks with zero new PTY bytes while Gemini Carbon thinks, `terminal_composer_shown` waits for Antigravity's daemon session (`auto · …` / mode placeholder) before typing into a reopened pane, `composer_has_draft` detects unsent Antigravity drafts so messages never glue onto `/compact`, `antigravity_compacting_from_lines` drives `compactingSince` without falsely reopening an unending turn, `seenIdsOf` settles same-second Antigravity `USER_INPUT` entries, and `AgentScreen` surfaces `Working` and typing indicators immediately upon send.
- Cheapest-tier `/btw` model routing (`cloud/worker/btw.mjs`, `cloud/worker/home.mjs`, `tests/cloud-btw.test.mjs`): `cheapestBtwModel` routes `/btw` side questions to the cheapest, fastest tier of the running model family instead of burning flagship quota (`haiku` / `claude-haiku-*` for Claude, `gemini-4-hydrogen-low` for Gemini on Antigravity and `claude-sonnet-*-low` for Claude on Antigravity, `gpt-6-luna` / `gpt-5.6-luna` with `model_reasoning_effort="low"` for Codex, and Flash/Lite/Free within the active OpenCode provider).
- Structured multi-scope diff engine and Cloud poll API (`cloud/worker/diff.mjs`, `cloud/worker/home.mjs`, `cloud/worker/Dockerfile`, `cloud/src/server.ts`, `tests/cloud-diff.test.mjs`): `GET /api/app/diff` (`homeRpc("diff")`) snapshots isolated `jj` workspaces (including Linux `rudder-overlay` forks via `rudder-jj`), preserves merged diffs via `mergeChangeId`/`localCommit`/`jjChangeId` even after workspace cleanup, supports main `jj` and plain `git` checkouts (including untracked files), exposes multi-scope revision filtering (`all`, `working`, `uncommitted`, `unpushed`, and individual `commit:<id>` revisions), caps per-file diff lines without dropping later files, and answers `304 Not Modified` on matching ETags.
- Interactive Changes / Diff Viewer panel (`cloud/app/diff-panel.js`, `cloud/app/diff-model.js`, `cloud/app/diff-panel.css`, `cloud/app/app.js`, `cloud/app/slash-menu.js`, `cloud/app/render.js`, `cloud/app/index.html`, `cloud/app/styles.css`, `cloud/app/dev-mock.mjs`): Unified and Split layouts with token-level intraline highlights overlaid on `highlight.js` syntax highlighting, workspace/agent switcher, revision/commit picker, collapsible file navigation list with filter and `[`/`]` file stepping, per-file `Viewed` tracking (auto-resetting if the file changes again), 1-click full-file open in `FileView` and `Merge` action, `Cmd+F` search, `/diff` slash command, `Cmd+K` palette entry, `Cmd/Ctrl+Shift+D` and `Option/Alt+D` shortcuts, and inline single-line or Shift-click multi-line review comments that queue into a review bar or send structured diff feedback straight to the agent.

Cloud home worker `rudder-jj` resolution for `rudder-overlay` forks (2026-12-01):
- Cloud worker `jj` callers (`cloud/worker/jj-bin.mjs`, `cloud/worker/handoff.mjs`, `cloud/worker/vibeprint-track.mjs`, `cloud/worker/burst.mjs`, `cloud/worker/cleanup.mjs`, `cloud/worker/cache-stats.mjs`, `cloud/worker/Dockerfile`, `tests/harness-handoff.test.mjs`): added `jjProgram()` / `rudderJjPath()` in `jj-bin.mjs` (matching `src/util.ts` and `src/native-binary.ts`, honoring `RUDDER_JJ_BIN` and `RUDDER_DIST`) and switched every worker `jj` subprocess call from stock `PATH` `jj` to `rudder-jj` so cross-harness handoffs, usage-fallback switches, Vibeprint diff tracking, cleanup, cache stats, and `rudder-burst` work on `rudder-overlay` fork workspaces instead of failing with `This version of the jj binary doesn't support this type of repo`.

iPhone usage-fallback layout, Antigravity background/cron tracking, and iOS App Store 5.1.17 release (5.1.17, 2026-12-01):
- iPhone "When usage runs out" composer chip and sheet layout (`cloud/app/usage-fallback.css`, `cloud/app/usage-fallback.js`, `cloud/app/context-meter.css`, `cloud/app/desktop.css`, `cloud/app/styles.css`, `scripts/phone-qa.mjs`): `.uf-chip` keeps `flex: none` and is excluded from primary `.model-chip` shrink rules so harness logos never clip on 393px phone viewports, `.c-tools` wraps cleanly when `Use suggestion` (`ps-chip`) is visible, `.uf-chip:not(.on)` matches coarse-pointer `38x38` geometry, single-row lists hide `up`/`down` buttons, and `.uf-sheet` views scroll within safe-area `max-height`.
- Antigravity (`agy`) background task, cron, and subagent tracking (`native/src/background.rs`, `native/src/main.rs`, `cloud/worker/transcripts.mjs`): `background_scan_request` and `TranscriptTasks::ingest_antigravity` now track Antigravity `schedule` crons (`TaskKind::Cron`), background `run_command` tasks (ignoring `"Background command is still running after"` notices), and `invoke_subagent` subagents so agents waiting on cron ticks or subagents stay on `WaitSignal::Background` instead of transitioning to `Paused`/`Done` or triggering Cloud idle updates.
- App Store localized release notes (`ios/appstore/whats-new.txt`, `ios/appstore/locales/*/whats-new.txt`): updated `en-US` and all 36 App Store locales for `5.1.17` (`5001017`).

Find, `/btw` side panel, message editing, Antigravity branching, notifications, multi-account 5h priority fallback, spend dashboard, trace fixes, and engineering blog (5.1.16, 2026-12-01):
- Floating `Cmd+F` everywhere (`cloud/app/chat-find.js`, `cloud/app/chat-find.css`, `cloud/app/file-view.js`, `cloud/app/files-panel.js`, `cloud/app/files-hub.js`, `cloud/app/artifacts.js`, `cloud/app/code-editor.js`, `cloud/editor/codemirror.js`): `.cf` floats (`position: absolute`) instead of hiding a full-width top strip across `.chat-wrap`, routes `Cmd+F` to the focused Markdown preview, folder list, CodeMirror editor, Artifact viewer, `/btw` side panel, or chat, adds `Aa` case toggle, prefills selected text, and matches file chips and subagent cards.
- Slash pills, compaction across all four harnesses, and `/btw` Side Question panel (`cloud/app/slash-menu.js`, `cloud/app/btw-panel.js`, `cloud/worker/btw.mjs`, `cloud/src/server.ts`, `cloud/worker/slash-commands.mjs`, `cloud/worker/transcripts.mjs`, `cloud/worker/context-usage.mjs`): `/command` tokens render as accent pills in the composer and chat bubbles, Antigravity `CHECKPOINT` compaction and `1,048,576` context meter (`Compact now`) work alongside Claude/Codex/OpenCode, and `/btw` answers read-only side questions in a right-hand panel (`POST /api/app/btw` with `--no-session-persistence`) without adding turns to the main agent.
- Window-wide file drag-and-drop, interrupt stillness, and editing sent or unsent messages (`cloud/app/app.js`, `cloud/app/all-agents.js`, `cloud/app/pending.js`, `cloud/app/chat-edit.js`, `native/src/chat_edit.rs`, `native/src/opencode_plugin.mjs`, `native/src/delivery.rs`, `native/src/main.rs`): files drop anywhere on the window (`.file-drop-overlay`), interrupting freezes spinners/timers in place without vertical scroll jumps across Claude (`native` and `claude-sdk` `\x03`), Codex, OpenCode (double-`Esc`), and Antigravity, unsent/queued/sending messages expose `Edit` to withdraw/recall text and attachments back into the composer, and sent user messages can be edited across all four harnesses.
- Mac, iPhone, and browser notifications (`mac/Core/RudderCore.swift`, `mac/App/AppModel.swift`, `mac/App/AppWebView.swift`, `ios/App/DigestReminder.swift`, `ios/App/Session.swift`, `ios/App/AppWebView.swift`, `ios/App/RudderApp.swift`, `cloud/app/notifications.js`, `cloud/app/org.js`): deterministic per-agent notification IDs (`rudder.agent.<ws>.<run>`) coalesce updates, group by project thread, auto-clear on read/resolution, prevent duplicate Mac banners when the window is open while alerting on both Needs You and Finished when closed, add iOS `notify` bridge + background grace polling + deep-link tap routing, and expose Settings > Notifications with a test-notification button.
- Multi-account "When usage runs out", 5-hour priority auto-return, and Settings > Usage & Spend (`cloud/app/usage-fallback.js`, `cloud/app/model-picker.js`, `cloud/worker/usage-fallback.mjs`, `cloud/worker/spend-usage.mjs`, `cloud/app/spend-panel.js`, `cloud/app/spend-panel.css`, `cloud/src/server.ts`, `cloud/worker/home.mjs`): "When usage runs out" lets users choose among multiple Claude and Codex accounts (`<backend>/<model>@<account>`), remembers `preferred` when a 5-hour quota forces a fallback and automatically restores the prioritized model once its 5-hour window resets, and adds a shadcn-style Settings > Usage & Spend bento comparing monthly subscriptions ($20/$100/$200) against API-equivalent token spend across models, accounts, and days (`GET /api/app/spend`).
- Antigravity SQLite branching and menu-block fix (`native/src/antigravity.rs`, `native/src/launch.rs`, `native/src/detect.rs`, `cloud/worker/session-lineage.mjs`): `fork_antigravity_session` clones `conversations/<cid>.db` (`VACUUM INTO`, 36-byte UUID rewrite in `trajectory_meta` and `trajectory_metadata_blob`, optional step truncation, and `brain/<new_cid>` transcript slice) so branching and editing Antigravity chats work natively, while `"esc to cancel"` / `"esc to clear"` turn status rows on Antigravity no longer trigger false `InputBlock::MenuOpen` blocks (numbered `ask_question` prompts map to `PermissionPrompt`).
- Multi-model 7-day trace improvements (`native/src/delivery.rs`, `native/src/agent_mcp.rs`, `native/src/models.rs`, `native/src/gitio.rs`, `native/src/tasks.rs`, `src/brain.ts`, `src/surfaces.ts`, `src/run-manager.ts`, `cloud/worker/home.mjs`, `cloud/worker/account-usage.mjs`, `cloud/worker/cleanup.mjs`): Claude `<pasted_content>` normalization in transcript delivery checks, custom-account transcript scan resolution, helper reply deferral on transient `MenuOpen`, `prompt` alias on `agents_start`, `-<tier>` shorthand and `gpt-6.2-*`/`gpt-6.1-terra` catalog rows, `jj git root --ignore-working-copy` `.git/info/exclude` resolution in secondary/overlay workspaces, `WAIT_AND_READ_RULE` parity naming `rudder-burst`, and ephemeral `--no-session-persistence` sign-in/cleanup runs.
- Engineering blog, OpenSEO competitor targeting, analytics, and iPhone showcase (`site/blog/`, `site/index.html`, `site/analytics.js`, `site/sitemap.xml`, `site/llms.txt`, `site/img/iphone-*.webp`): added `/blog` (`rss.xml` + 7 technical articles covering OverlayFS/APFS warm forks, Rust VFS + CAS, colocated `jj` `vcs-bridge`, PTY/OSC multiplexing + notifications, 16-CPU `rudder-burst` builders, cross-harness handoffs + 5h priority auto-return, and a systems comparison against Conductor, T3 Code, Claude Squad, Superset, and `claude remote-control`), first-party blog/UTM funnel analytics + optional GA4, and framed iPhone WebP showcase screens while preserving `<title>Rudder</title>` on `/`.

App, Antigravity, file viewer, and site updates (2026-12-01):
- Desktop tab cycling (`cloud/app/tabs.js`, `cloud/app/desktop.css`, `mac/App/AppWebView.swift`): `Ctrl+Tab` and `Ctrl+Shift+Tab` cycle symmetrically across expanded and collapsed project groups, consume `.keyUp` in the Mac monitor, blur parked panes before `inert`, and skip desktop column/screen animations on tab switches.
- Sidebar and project ordering (`cloud/app/app.js`, `cloud/app/artifacts.css`): `Artifacts` renders above the project's agent rows (`.ds-agents`), with earlier chats below.
- Next-turn model and effort queueing (`cloud/app/model-picker.js`, `native/src/main.rs`, `native/src/agent_model.rs`): effort and model changes made while an agent is mid-turn queue on `pending_model_relaunch` ("Takes effect on the next turn.") and reopen the session at its prompt once the turn settles.
- Antigravity (`agy`) status, asks, file links, and subagents (`native/src/pty_terminal.rs`, `native/src/signals.rs`, `native/src/detect.rs`, `cloud/worker/transcripts.mjs`, `cloud/worker/asks.mjs`, `cloud/worker/tool-files.mjs`, `cloud/worker/subagents.mjs`, `cloud/app/subagents.js`): OSC 7501 preserves unread `failed` across trailing `idle`, `Stop` handles escaped quotes and `HALTED_STEP`, `WaitSignal::Error` is not cleared by leftover `esc to cancel` chrome, transcripts surface `attentionDetail` error notices and `ask_question` prompts/cards, file tools link into the side viewer, and collapsed running subagent cards show their live step.
- File viewer Markdown copy and ZIP/folder downloads (`cloud/app/render.js`, `cloud/app/file-view.js`, `cloud/app/file-link.js`, `src/project-files/file-refs.ts`, `native/src/artifacts.rs`, `cloud/worker/artifacts.mjs`, `cloud/src/artifact-routes.ts`, `cloud/app/artifacts.js`): Markdown code-block `.copy-btn` is wired in `render.js` `enhance` (plus a header copy button in `FileView`), unmounted/merged `.rudder-workspaces` paths fall back to overlay `upper`, checkout, and harness output folders, folders download on the fly as `.zip` archives (with Open folder / Download folder `.zip` recovery when a linked file is missing), and `.zip` (`archive`) is supported in Artifacts.
- Organic search and download attribution (`site/`): added `robots.txt`, `llms.txt`, `sitemap.xml`, cookie-free `?from=` and `?ref=` (`initial_referrer_domain`) attribution in `analytics.js` and `api/download-mac.js`, `/guides`, `/claude-pro-vs-max-calculator`, `/claude-code-remote-control`, `/parallel-coding-agents`, and `/claude-code-vs-codex-vs-opencode`.

Harness moves (2026-11-30): the handoff a chat's new harness starts on
(`cloud/worker/handoff.mjs`) is built by code, no model. Goal is the user's
latest request, with every earlier request, the last reply whole (8k), the
compaction summary (16k), where the old agent stopped from run.json (a failed
turn quotes its reason, such as a used-up quota), files from jj (the
workspace's work main lacks) or the checkout's uncommitted changes, what
earlier moves carried, and the chat's conversations oldest first. One
argument: at most 60,000 characters and 128 KiB. A stale jj workspace fails
the move with jj's error. Usage fallback (`cloud/worker/usage-fallback.mjs`)
uses the same move for another harness, and a model switch with a first
prompt for the same one.

MCP servers (2026-11-30): `/mcp` in any harness and Settings, Agents, MCP
servers open one list for the whole machine (`cloud/app/mcp-panel.js`,
`cloud/src/mcp-routes.ts`, `cloud/worker/mcp-hub.mjs`). The home keeps the
registry in `~/.rudder/mcp/servers.json` and writes each server into Claude
Code (`claude mcp add-json --scope user`, every account), Codex (`codex mcp
add`, every account), Antigravity (`mcp_config.json`) and OpenCode
(`opencode.json`), again after every vault write. Remote servers go through
the hub on `127.0.0.1:47391/mcp/<name>`, which adds headers and Rudder's OAuth
token (refreshed when it expires), so one sign-in serves every harness. Sign-in
is OAuth with dynamic client registration and PKCE, redirected to Cloud's
`/api/mcp/callback`, which hands the code to the home. Streamable HTTP only.
Open: servers that only sign in apps they registered themselves (GitHub,
Asana) need a token header; a running chat sees a new server after it restarts.

Rudder browser (2026-12-19, `cloud/worker/browser.mjs`): one headless Chrome
per home (profile in `~/.rudder/browser/profile` on the volume, Chrome from
the image's `/opt/rudder-browsers`) that every harness drives as the built-in
`rudder_browser` server: one Playwright MCP on `127.0.0.1:47394`, reached
through the hub, which puts Rudder's instructions first in its `initialize`
answer. Each agent session gets its own isolated window seeded with the
profile's cookies (`storage-state.json`, synced every 30 s), so agents can
test the same machine's localhost servers side by side. Chrome starts on
first use through the loopback DevTools proxy on 47392 and stops after 10
minutes with no session or viewer. The live view (47393, `tailscale serve`
on the tailnet, Tailscale-User-Login of this tailnet only) shows every tab
and takes clicks and keys; it is every project's "Agent browser" preview.

One AGENTS.md (2026-12-19, `src/agent-instructions.ts`): every agent on a
machine reads `~/.agents/AGENTS.md`. Rudder keeps `~/.claude/CLAUDE.md`,
`~/.codex/AGENTS.md`, `~/.gemini/AGENTS.md` and `~/.config/opencode/AGENTS.md`
(for agents whose folder exists) as links to its real path, at every CLI
start and on a home at boot and after vault files; text found at one of those
paths that AGENTS.md lacks is added to it first. A vault file replaces a link
at its path instead of writing through it. The laptop syncs that one file;
homes persist `~/.agents`. The Files page shows it and each agent's path. In
projects Claude Code reads AGENTS.md where there is no CLAUDE.md, so the
coordinator writes AGENTS.md only.

Disk cleanup that works (2026-12-19, `cloud/worker/cleanup.mjs`): the hourly
sweeps had stopped collecting. Rudder rewrites `RUDDER.md` in every workspace
and jj state at every boot, so no workspace was ever "untouched"; seven task
dirs whose work had landed were kept as "holds changes"; `.warm` pools of quiet
projects were deleted whole (34 times) and `.fork` files alone (100 times,
breaking those chats); and warm snapshots were pruned only by a warm build,
which stopped on 12-01 in this repo. Now only real edits count, `.warm` and
`.fork` are handled explicitly, listed, completed and closed chats are left to
the dashboard, warm snapshots are pruned hourly, and tailnet links with nothing
behind them for a day are turned off. Telemetry: `actions.jsonl` lines carry a
`kind`, the machine panel has a Cleanup section (last run, 7 days by kind), and
`rudder.home.cleanup.{removed,freed,errors}` go to OpenTelemetry once the
observability stack is deployed (it is not yet). Open: the warm builder here has
built nothing since 12-01 with an empty `builder.log`.

Follow-ups (2026-12-19): that builder was fine; it followed the checkout's
`@-`, which no release moves, so new forks and the builder sat on 5.1.19. An
idle checkout now follows its branch. Also: tailscaled starts with its SOCKS and
HTTP proxies, agents' MCP servers are no longer published as previews, a
monitor naming files a restart or the cleanup removes is refused, and chats
with unmerged work close after a week untouched (changes stay in `jj log`).

Artifacts: every harness (Claude, Codex, Antigravity and now OpenCode, whose
run config gets the `rudder_agents` server) has `artifact_publish` and
`artifact_list` (native `artifacts.rs`). An agent publishes an HTML page,
Markdown, an image or a PDF by path or content; it is kept at
`<project>/.rudder/artifacts/<id>/` (meta.json plus one content file), and
publishing with the id again replaces it in place. The home answers the
`artifacts` RPC (`cloud/worker/artifacts.mjs`), Cloud serves
`/api/app/artifacts` (`cloud/src/artifact-routes.ts`), and the app shows an
Artifacts folder under each open project in the sidebar, a section on the
project screen and a viewer at `/app/p/<project>/artifacts/<id>` with Open
chat and Copy link (`cloud/app/artifacts.js`). Pages and SVGs are served from
a 15 minute capability link with a CSP sandbox and no same-origin, so an
agent's script never runs as Rudder's origin. Not released. Open: a PDF in
the iPhone app's web view, deleting an artifact from the app.

Sign in with Apple (App Store 4.8): the iPhone sign-in screen has the system
"Continue with Apple" button next to Google. The app posts Apple's identity
token to `POST /api/app/apple-signin`, which verifies it (Apple's keys from
`APPLE_JWKS_URL`, audience `APPLE_APP_BUNDLE_ID`, the nonce, a verified
email), signs in through Better Auth's apple provider and answers with a
Rudder token. No Services ID or client secret. Not released, and not yet
built on a Mac: the Swift, the ad hoc signed archive and the entitlement check
in `ios/scripts/appstore.sh` have never run. Run `node ios/scripts/appstore.mjs
identity` before the first upload so the bundle id has the capability. Open:
deleting an account does not revoke the Apple sign-in at Apple (that call
needs a Sign in with Apple key and the authorization code, which the
identity-token flow never holds).

Delete account (App Store 5.1.1(v)): Settings ends with a "Delete account"
button on every platform; `POST /api/app/account/delete` removes the account
in one transaction and leaves its machines to the reaper (reference 9.6.1).
Deleting an external home now frees the Fly machine and volume its row still
held. Not released. Before it ships, check that the snapshot bucket's key may
list and delete `snapshots/<accountId>/` (the Fabric role's rights for
`cache/v1/accounts/*` are in `infra/fabric-store.mjs`); a denied list keeps
the account's row in `rudder_account_deletions` with the error and retries
every sweep. Fabric objects of a deleted account stay: the bucket policy
denies the control plane deletes there.

Cloud homes and burst builders configure Buck2's native action and content caches
through their account's S3 namespace. On a configured Linux x64 worker,
`npm run build-board` builds the shipped stylesheet with `//:board_css`.
Projects supply their own targets and cache-enabled execution platform.

The Fabric stack grants the control role and its IAM permissions boundary
read, write and delete access to `cache/v1/accounts/*`. The 5.0.43 home
uploaded a Rust build to production and restored it with an empty local
cache. A Turborepo artifact also round-tripped through the home proxy.

Running strip: the app's chat shows what the agent started on purpose and
still has running, above the composer (`cloud/app/running-strip.js`): how
many, the newest one's purpose and time, and a row each with the command in
mono. The worker marks it (`transcripts.mjs` `markRunning`) for all three
harnesses. Claude Code: a call with no result in the turn under way, and a
background Bash or Monitor until its `<task-notification>` or TaskStop; the
purpose is the call's `description`. Antigravity: a `run_command` or
`schedule` whose result step is RUNNING ("running as a background task")
until a message from that task or a server restart notice; the purpose is
`toolSummary` (a timer's prompt). Codex records no purpose line (its
`justification` is a sandbox approval question), so the row shows the
command; a command that outlived its call (a `session_id`, or a yielded
code-mode cell) shows until the write_stdin or wait output with its exit, and
only in the turn under way. Polls (TaskOutput, manage_task, wait,
write_stdin) are not rows. Needs a worker image with this `transcripts.mjs`.
Limits: a Claude or Antigravity background task of a process killed before
its end was written shows until it leaves the newest page (run.json does not
record when the process started), and a Codex process nothing reads again
shows until its turn ends.

Claude Code and Codex limits on Cloud homes keep the account signed in and
show the reset in Settings. New work and the next prompt in a saved,
idle conversation use the first available configured account when the
current account is confirmed exhausted. Each account keeps its own sign-in.

Helper agents: Claude and Codex agents have `agents_start` and
`agents_result` (native `helpers.rs`, `agent_mcp.rs`). A helper is a real
isolated worker on exactly the harness, model and effort it names, checked
against the model catalog; the defaults for new agents do not move. Its row
carries run.json `parentRunId` and shows as the parent's helper in the list
and the app. Its workspace starts from a copy of the parent's files,
uncommitted edits included (overlay forks are private to each agent's mount
namespace, so it cannot read the parent's path). At each helper turn end the
dashboard reads its final message from the backend's session record into
`.rudder/helpers/<id>.json`; a failed turn (a usage limit) lands there as an
error reply. Each reply wakes the parent: it is queued as a steer and arrives
in the parent's chat as a message from Rudder (first 16,000 bytes), so the
parent never waits in a tool call and its row reads "waiting on 1 helper"
meanwhile. `agents_result` only reads replies again, in full. The rule in the prompts: send a helper file paths,
never pasted contents (`agy -p` keeps about 200 KB of one message). Legacy
owners now attach a helpers-only `rudder_agents` server. Antigravity and
OpenCode parents get no per-run MCP, so they cannot start helpers yet.

Agent rows on the home and project pages render compact Markdown previews
with readable link labels, emphasis and inline code.

Agents start and branch faster (2026-11-23). Opening a project's dashboard
starts its warm builder when the base has no snapshot, a first or far base
builds at once, and launches watch `.warm` instead of polling it.
`__launch-node` and `__warm-start` load only the jj and warm snapshot code.
Warm commands do dev work only (installs and `cargo build`; a project's
`build` script is no longer one), and an install is skipped when its lockfile
and manifest did not change. Each warm build step and each fork gets its own
sccache server: the machine's shared one cannot see their private mounts, so
every Rust compile in them failed. Branching hard-links the Claude transcript
where Claude only reads it (`--fork-session`) and streams the copy that `b`
appends to. The task title runs after the agent's first output, and graph
mirroring and the models.dev parse are off the App loop. Express with haiku
low: cold first token 5.1-5.9 s to 2.2-2.4 s; branching a 1.15 GB chat 1.33 s
to 0.53 s with no dashboard memory growth; a Rudder trunk refresh about 6 s
(was 96 s).

Releases build and test nothing on GitHub (from 5.0.34). The
`release-check/X.Y.Z` push builds the darwin pair and the signed Mac app on
Offstage into a draft release, the home runs the checks once and stages the
npm tarball (`node scripts/release.mjs stage`), the worker image builds from
that tarball and Cloud deploys before the tag, and the tag only verifies
hashes and publishes npm and the Mac app, at every version. The GHCR worker
image copy is gone; external hosts pull `rudder-worker-images`.

Shipped 2026-11-24, 5.0.34 to 5.0.40 (npm, Cloud and the Mac app at each):

- 5.0.34: the overnight fixes (message states, delivery, session hijack,
  reader gaps, status, hygiene, perf) and the Antigravity plan usage meter,
  which keeps an account at its limit in the popover and names the spent pool.
- 5.0.35: a subagent's card and tray line show the model its log names.
- 5.0.36: a Codex review the Codex plugin ran from a Claude agent's shell is a
  subagent: the shell output names the thread (`transcripts.mjs`
  `outsideAgents`), a card on that call and a tray line read its rollout.
- 5.0.37: the home watches the process tree under every agent every 3 s
  (`cloud/worker/outside-agents.mjs`) and lists each `codex exec`, `agy -p`
  and `claude -p` in the tray, whichever harness launched it, matched to the
  session its harness wrote; found runs are kept in
  `~/.rudder/outside-agents.json`. Helpers (`parentRunId`) are listed under
  the agent that asked.
- 5.0.38: the hourly sweep deletes a `/workspace/rudder-scratch/<task>` entry
  idle for 3 days that no process uses; a jj workspace in it that holds
  changes keeps it. `/workspace` went from 273 GB to 205 GB used that day.
- 5.0.39: Antigravity's model pools are on its account (`modelPools`); the
  picker refuses only the models of a spent pool and the account keeps
  working on the others.
- 5.0.40: S3-backed remote build cache (`cloud/src/remote-build-cache.ts`,
  sccache WebDAV + Turborepo v8) with per-boot loopback proxy
  (`cloud/worker/cache-proxy.mjs`), unified tool-cache root and hourly LRU
  pruning (`cache-env.sh`, `cleanup.mjs`), `.warm/lower-links/` pruning
  (`src/warm-snapshot.ts`), live home collector (`cloud/worker/cache-stats.mjs`),
  and `/app/machine` web UI (`cloud/app/machine-panel.js`) with project
  `WarmChip` and per-agent workspace mode in stats.

Open after 5.0.40:

- A command that leaves the agent's process tree (`nohup`, `setsid`) or ends
  between two looks is not listed; Codex and Antigravity agents get the tray
  line only, no card in the chat; a subagent that waits on a background shell
  still reads "done".
- A new agent started on a model of a spent Antigravity pool is not refused
  (a model switch or a move is, from 5.0.41); it fails with the quota error.
- The Offstage Mac job often lands on a Mac without Xcode and passes on a
  rerun of the failed job. `scripts/worker-image.mjs` sometimes fails after a
  good push when flyctl starts a second build; the registry wait and the tag
  copy then have to be run again.
- The warm snapshot pools hold about 34 GB with snapshots no fork seems to
  use; not looked into. The end to end test videos from the 11-23 overnight
  plan were never recorded.

How to work: see "Development speed" in `AGENTS.md` (main only, targeted
checks, CI only at release, no new status docs, no hardening waves).

This is the single entry point for whoever picks up v4 next. It reconciles
the status of every agent from the parallel plan `plan-20181-0`, says which
doc owns what, and lists what is open. Nothing is running right now: all
workers are merged or cancelled, the planner run is deleted, and the
hardening follow-up queue was emptied (backup:
`/workspace/rudder-build/hardening-queue-backup.json`).

4.2.12 is published on npm and deployed to Cloud. Worker images are available
for Fly and external homes; active homes adopt them when idle. The recovered
cloud-typing work is integrated, and the three obsolete Git worktrees are removed.

4.3.0 is published on npm and deployed to Cloud, with worker images for Fly
and external homes. Context usage appears only at the bottom of the agent
sidebar; individual cards have no context text. Active homes adopt the image
when idle. The root-owned CLI in a home updates with its image, rather than
through an in-place global npm install.

4.3.2 is published as npm latest and deployed to Cloud (release 200). Both
Fly worker registries serve the same image; app and health checks passed.
Release CI passed all qualification checks. The context panel is compact,
subagent trees show only a fold glyph without counts, and drawer headers
omit expand/collapse instructions. Active homes adopt the image when idle.

Local UI cleanup: removed sidebar context/time charts and delivery proof/status
clutter from agent cards. Agent list uses the full sidebar height.

Local model tracking: an agent's title and card follow the model its session
log last answered with, so `/model` inside Claude Code or Codex shows up after
the next reply and is kept on resume. Prices cover Fable 5.2, Opus 5.5, Sonnet
5.5 and Haiku 5.5; titles use the `haiku` alias and planning uses
`claude-sonnet-5-5`.

4.3.3 is published as npm latest and deployed to Cloud (release 201,
2026-11-10 03:42Z) with this and the sidebar cleanup above. Both Fly worker
registries and ghcr serve the 4.3.3 image; health checks passed. Active homes
adopt the image when idle.

Agent pins: `p` or clicking the title pin control toggles a persistent pin.
Pinned agents stay above the regular list in both views, including finished runs.
Pinning also works from the worker pane with `Ctrl+W`, then `p`, or `p` in
`Ctrl+G` navigation mode. These command routes previously ignored the pin key.

4.3.5 is published as npm latest and deployed to Cloud (release 202,
2026-11-10 05:22Z). It includes persistent agent pins and removes the old
expansion hint. Release CI passed; both Fly worker registries serve the same
image, and app and health checks passed. Libra's existing dashboard was still
running 4.3.0, which had neither change. Active homes adopt the new image when
idle; live agents were not restarted.

4.3.6 pin follow-up: pinned conversations have a named section above main and
the status sections in both views. Pins prevent idle parking, finished-row
cleanup, automatic node review and automatic merging. A live pin between replies
says it is ready for the next message and no longer announces ready for review.
Cloud cleanup inventory exposes pins and protects their child processes too.
Checked with the native `agent_pin` filter and `tests/cloud-cleanup.test.mjs`.
4.3.6 is published as npm latest and deployed to Cloud (release 203,
2026-11-10 10:12Z). Full local release checks and release CI passed. Both Fly
worker registries serve the same 4.3.6 image, the ghcr workflow passed, and
app and health checks returned 200. Libra's live home still runs 4.3.0 but now
offers the 4.3.6 image; it will adopt when idle. Live agents were not restarted.

4.4.0 pin and resume fixes: unpinned rows no longer show a literal `p` before
the title (only pinned rows show the pin icon, which unpins on click). Enter in an
empty task box now opens the selected agent like Enter in the list: a live pane
takes the keys and a stopped one resumes. Clicks keep focus in the task box, so
that Enter used to do nothing and agents looked unreachable after a home update.
4.4.0 Cloud (2026-11-10 23:00Z): the worker image was built on the home host
as 4.3.6 plus the locally built 4.4.0 `rudder-native` and package version (only
those changed), pushed to rudder-worker-images:4.4.0 and copied to
rudder-workers-exla:4.4.0 (digest 843d727b). The control plane was redeployed
on its 4.3.6 image with the new RUDDER_WORKER_IMAGE. The home offers the update.

4.4.1 fork relaunch fix: a lower materialized by `ensure_lower` (engine
jj_working_copy) had no `.jj`, so once a snapshot repointed a fork at one, the
fork's enter script failed `mount --bind ... $M/.jj` (exit 32) and the agent
closed the moment it reopened (cedar in libra after the 4.4.0 restart). Lowers
now get an empty `.jj` (existing ones on reuse) and the enter script creates the
mount point if missing. The home's 19 existing lowers were fixed by hand.
4.4.1 Cloud (23:39Z): same overlay build on the host (4.4.0 plus the new
rudder-native, rudder-jj and dist/warm-snapshot.js), rudder-worker-images and
rudder-workers-exla:4.4.1 (digest 902a3630), control plane redeployed with the
new RUDDER_WORKER_IMAGE. The home offers 4.4.1; npm comes from the v4.4.1 tag run.

4.4.2: god's view switches tiles with Alt+Tab / Alt+Shift+Tab and Alt+1-9
(tiles are numbered); `morph/kimi` and `morph/deepseek` run Claude Code on
Morph like kimi/glm on OpenRouter; the home pings its Cloud links and redials
any silent for 45 s. Before that, 19 of home-53c2's 23 links had died inside
the proxy without a close (silent up to 47 hours), so laptops sat on
"Reconnecting cloud input"; those sockets were killed by hand on 2026-11-13
and redialed. 4.4.2 Cloud (23:39Z): overlay of 4.4.1 plus the new
rudder-native and home.mjs, rudder-worker-images and rudder-workers-exla:4.4.2
(digest 3da31bc7), control plane redeployed. The home offers 4.4.2; npm comes
from the v4.4.2 tag run.

5.0 dashboard matches the app (shipped in 5.0.4): the agent list uses the app's
sections and words (`needs you` first, then `working`, `done`, and the `merged`
and `earlier` drawers; "ready for review", "turn failed", "merge conflict"),
the header counts working and need you, `P` switches the selected agent's
model and effort through the app's model steer, the worker border shows tok/s
and context left like a chat header, and the palette is the app's. Checked
with native filters `agent_stats`, `needs_you_groups`, `model_key_switches`,
the updated sidebar/label tests, and `tests/tui/done-drawer.test.mjs`.

Vibeprint canvas in the app (shipped in 5.0.4): a Canvas button beside Files
opens the project's vibeprint canvas in the right column (a sheet on phones),
following the selected agent. The home worker runs one `vibeprint serve` per
project (`cloud/worker/vibeprint-host.mjs`, RPC `vibeprint`, Cloud route
`/api/app/vibeprint`) with state in `~/.rudder/vibeprint/<workspace>`, never
in the checkout, and no vibeprint rule or MCP for agents. The frame is the
relay page signed in by a `#t=` token; "Send to agent" previews the canvas
brief and sends it as a normal message. Build tracking: the panel's eye (and
Send to agent) tracks an agent; after its turns the home sends its `jj diff`
to vibeprint's `POST /api/track` (`cloud/worker/vibeprint-track.mjs`): no pass
for an unchanged diff, at most one per agent per 10 minutes. vibeprint's own
"Update from code" checks the checkout on the same runner, and without an API
key the local Claude Code or Codex reads submitted sketches. Needs vibeprint
0.10.0 on npm (commit 2fdd8fb2 in that repo, not pushed) before the worker
image builds. Checked with `tests/vibeprint-host.test.mjs` and headless runs
against dev-mock with a fake Claude Code.

Agent rename, row menu and day-old cleanup (shipped in 5.0.4): the app renames
an agent in place (double click a sidebar title, the row menu, or click the
agent screen's title) through `/api/app/agent-rename`, RPC `agentRename`, steer
kind `rename`, native `rename_agent_at` (the dashboard's `r` uses it too, 200
characters at most). Desktop rows have a right-click menu (also the
context-menu key and Shift+F10): Rename, Pin/Unpin (`/api/app/action` pin and
unpin, steer kind `pin`), Open beside, Close (the existing delete). The native
dashboard deletes agents nobody touched for 24 hours (`agent_life.rs`; replaces
the 7-day finished-agent sweep): newest of run.json mtime, current transcript
mtime and the jj working-copy commit time, checked every 15 minutes off the
App loop. The clock starts at the first scan in a project
(`.rudder/cleanup-since`), so nothing is deleted on update; existing agents
get a full day from then. Never collected: pinned, running or waiting, pending asks, cloud
owned, mid-integration, unmerged plan nodes, orchestrators of a live plan,
finished work waiting for a merge, merged work that is no longer in main, and
any agent whose workspace has edits main does not have, whatever its status.
Every delete (`dd`, `cc`, the app, the cleanup) now deletes the conversations
Rudder made for the agent and no other (`session.rudderSessionIds`: launches
with `--session-id`, edit and branch copies, Codex forks, the Codex session a
workspace agent's launch started): Claude sessions with their folder, and Codex
rollouts no remaining run's `history_base` chain needs. A conversation the agent
was switched to (`/resume`, a restored session) stays. Workspace removal
snapshots first, so the agent's jj change stays in `jj log`; a workspace with
no jj name is kept. Checked with native filter `untouched_agents` and
a headless run against dev-mock.

Show closed (2026-11-23, not released): every delete (`dd`, `cc`, the app's
Close, the day-old cleanup) now closes the chat. Its record moves to
`.rudder/closed/<id>/` (with `closed.json`), out of everything that lists
agents, and its conversation and workspace stay. In the dashboard, the task
pane's top border shows "Show closed · N" while any are kept; clicking it
lists closed chats over the pane (title, backend, checkout or own workspace,
when closed) and the label turns to "Hide closed". No key opens it (the user
asked for a click, not Ctrl+O). A click or Enter on a row reopens it: the
record goes back and its session resumes through the adopt path's
`resume_recorded_agent` with no new turn. `d d` on a row deletes it for good,
Esc hides the list. In the app, the project screen has a "Show closed (N)"
button below its groups: the home publishes each project's `closed` list
(`cloud/worker/closed-chats.mjs`), and Reopen sends action `reopen`, which
the home queues as steer `reopen` for `deliver_reopen_request`. The cleanup
deletes closed chats for good a day after they closed, which is when the
conversation and workspace removal above runs. A cancelled launch, a failed
branch and a row deleted on the home machine are still deleted at once.
Checked with native filter `a_deleted_chat_waits_in_closed`,
`tests/cloud-closed-chats.test.mjs`, `tests/app-closing.test.mjs` and a
headless Chromium run against `cloud/app/dev-mock.mjs`. Cloud's server and
worker image need a deploy before the app's Show closed appears.

Moving agents in the app's sidebar (not released yet): drag an agent row up
or down within its project (touch: press and hold first, so a swipe still
scrolls; hold and let go opens the row menu), Alt+Up / Alt+Down on a focused
row, or Move up / Move down in the row menu. The row lifts, the others slide
around a gap, the sidebar scrolls near its edges, and Esc or letting go outside
its project puts it back. The order is saved per project on the Cloud row
(`rudder_workspaces.agent_order`, `POST /api/app/agent-order`, `agentOrder` in
`/api/app/state`), so every device shows it; the phone's project screen keeps
it within each status group. Agents not in the saved order (all of them until
the first move, new ones after) sit on top, newest first, as before. Pins and
"Needs you" do not change it. Agent rows no longer use HTML drag and drop:
dropping a row on the main area to open it there (beside the agent on screen)
is part of the same pointer drag. Checked headless against dev-mock (mouse,
touch, keyboard, menu, cross-project refusal, reload, second context).

Every run is jj (shipped in 5.0.4). The git-worktree path is gone: the
`vcs ?? "git"` routing and the git merge, sync and rebase helpers in `git.ts`,
the `worktree` record key, `workspace.branch`, the `mergeStrategy` setting, the
cloud handoff's `worktree*` spellings, native's git rebase conflict prompt, and
the record's `vcs` field (an old record that still has it loads like any other).

Branch an agent (shipped in 5.0.4): the app's row menu (Branch, with an
optional first message) and the dashboard's `b` start a new agent named
"<name> (branch)" right after the source, with a copy of its conversation and
files, while the source keeps running (`native/src/branch.rs`; route
`/api/app/agent-branch`, RPC `agentBranch`, steer kind `branch` with
instruction `branch` or `branch\n<prompt>`, answered when the branch starts).
Files: `jj duplicate @` in the source's workspace snapshots it and makes a
sibling copy of its working-copy commit, so the source's later edits never
reach the branch; the branch's workspace starts on the copy. Claude: the whole
session file goes into the branch's project folder under a new id, which is
the branch's session and is resumed directly (`--resume <copy>`, as an edited
chat is), so its chat shows the history before its first message. It used to
resume with `--fork-session --session-id`, whose session Claude writes only on
the first message: a branch started without one showed an empty chat in the
app. Codex: `thread/fork` of the whole thread on a one-shot app-server, cwd
the branch's workspace, goal continuation deferred. Without a prompt the
branch is Done, idle at its prompt. The cleanup keeps the source's
conversation while a branch of it is being set up. Checked with native filter
`branch` and for real (11-19): a scratch dashboard with a Claude haiku and a
Codex luna agent, branched through the steer inbox with and without a prompt.
A 4.4.2 home answers "unknown method agentBranch"; Cloud now says to update it.

Edit any sent message (not released yet): Edit under a message in the app
turns it into a text box in place (Enter sends on a desktop, Shift+Enter is a
new line, Esc cancels; the turns after it fade). Every turn-starting prompt is
editable, the first one too (`editablePrompts` in `session-lineage.mjs`).
Steer kind `edit`, `<entry> <latest>\n<text>`, handled in
`native/src/chat_edit.rs`. An earlier prompt rewinds (Claude: a prefix copy of
the session resumed; Codex: `thread/fork` before that turn). The first prompt
starts over in the same agent and workspace: Claude `--session-id <new>`, Codex
a new thread (`thread/start` plus `thread/name/set`, which is what makes Codex
save it), with the edited text as the task in the framing it launched with
(goal, discussion scope). Mid-turn, the edit first writes Esc (the app's Stop)
and waits up to 20 seconds for the turn to end; a row whose last turn ended on
an API error (StopFailure: rate limit, refusal) is not mid-turn. An edit the
home answers "queued" says "Sending the edited message" on the message until
its receipt comes with the transcript; a failed one is a toast with the
reason. Prompts on pages loaded with "Load earlier messages" are editable too,
and a prompt written twice around an auto-compaction is one edit. The chat shows a discussion's
or main agent's first message as the user's text. Checked with native filter
`chat_edit` and for real (11-19): a scratch dashboard with a Claude haiku and
a Codex luna agent, first-message and mid-turn edits; both forgot the dropped
turns.

All agents (shipped in 5.0.4): a button at the top of the app's sidebar
(phone: the home top bar) opens one chat that talks to every agent in every
project on the home: list, read, message, interrupt, start, answer prompts and
watch for finished/failed/needs-you without polling. It is a Main agent in a
hidden local project `rudder-all-agents` with an `all_agents` MCP server
registered for that project only; every action goes through the owning
project's steer inbox (engineering reference 9.8.2, "All agents"). The +
button in the chat starts a new one; older chats are reachable only until the
24-hour cleanup deletes them. Checked with `tests/coordinator.test.mjs`, a real
`claude -p --model haiku` run against the broker with fake projects (all five
read/write/wait tools), `codex mcp list` for the project config, and headless
screenshots against dev-mock.
On main since: the chat starts with its own short framing (what it is, its
tools, that it edits nothing) instead of the checkout owner's rules: home.mjs
starts its dashboard with `RUDDER_ALL_AGENTS=1` and native
`all_agents_task_prompt` builds the first prompt. A new Codex chat shows its
first reply within a second instead of after up to a minute: the Codex
session was recorded only on the dashboard's 60s reconcile tick, and now the
1s rollout scan pins the thread the worker's own SessionStart hook names. The
worker also finds a rollout written after a remembered miss in today's day
folders. Checked for real (11-19) with a scratch dashboard and Codex luna:
first reply to the worker's transcript 42s and 22s before, 0.8s and 0.5s
after.

"/" menu (shipped in 5.0.4): Claude's list comes from Claude itself. The
worker opens an interactive claude off-screen in a private tmux with the
agent's env, cwd and model, types "/" and parses the popup (nothing is sent,
no transcript; ~4s, cached on the Claude version, model and every file that
changes the menu). Matched the real popup row for row on Claude 2.1.327 (198
rows) and Codex 0.169/0.170 (56). Each build starts the user's MCP servers,
as an agent start does. Not run on macOS yet. opencode agents still get
"Commands unavailable" (the app starts only Claude and Codex agents).
On main since: the menu never waits on a build. Each device keeps the last
10 agents' lists (an agent not opened there yet shows the newest list of its
CLI) and swaps in the home's answer; the home saves its lists to
`<volume>/home/.rudder/slash-commands.json`, builds a new agent's list within
5s, and answers a first build with the popup's first reading (~1s, MCP
prompts may still be joining, `settling: true`) before the full list (~4s).
Claude's headless `initialize` list (what t3code uses) is not enough on its
own: it lacks 53 TUI built-ins, every MCP prompt and 7 bundled skills.

5.0.4 is published as npm latest (2026-11-18 13:56Z) and deployed to Cloud
(Fly release 209, 14:01Z, worker image `rudder-workers-exla:5.0.4`, also in
`rudder-worker-images`). Full local release checks and release CI passed. 5.0.2
and 5.0.3 never published: each stopped in Release CI's macOS native tests on a
test that was timing-sensitive under load (the fleet test's provider check, then
the gam fake reviewer printing nothing between its prompt hook and turn end).
Release CI accepts only the first attempt of a tag, so each fix took a new
version. The site (rudder.exla.ai, Linear removed) is deployed. The live home
offers the image and adopts it when idle. The Mac app is not released: the
download still serves 1.0.2; a signed build needs the Developer ID identity
(the MacBook Pro, or a Developer ID Application .p12 as the
MAC_DEVELOPER_ID_P12 and MAC_DEVELOPER_ID_PASSWORD secrets for mac.yml).

5.0.13 is published to npm (Release CI passed 2026-11-19 10:49Z) and deployed
to Cloud (Fly release 226 at 10:33Z, worker image `rudder-workers-exla:5.0.13`
pinned, built with `worker-image.mjs --compile`, copied to
`rudder-worker-images`). 5.0.12 never reached npm: Release CI's macOS
qualification failed two steer_watch tests, a kqueue race (a directory deleted
between open and registration was watched as a dead vnode; 17 of 30 runs
failed on an Offstage Mac, 0 of 130 after the fix). Cloud ran the 5.0.12 image
meanwhile (releases 224 and 225). The Mac app 5.0.13 (5000013) is published as
`mac-v5.0.13-5000013` (21:26Z): the unsigned app was built on an Offstage Mac,
and the user signed, notarized and published it on the MacBook Pro by running
one script (`mac/scripts/package.sh`, then `publish.sh`) because the laptop's
Tailscale stopped answering. Release secrets still lack the Developer ID .p12,
so Mac releases still need that laptop. In 5.0.12 and 5.0.13: OpenCode as a full
harness (opencode-ai 1.19.5 in the image); one right-side panel for Files,
Canvas, Notes, the agent's terminal (xterm.js, read only) and file links;
notes per agent (`.rudder/runs/<id>/notes.md`, replacing RUDDER_NOTES.md);
file paths in messages and tool cards open in the viewer (the home reads them
for the owner only, keys and tokens included); Goal active in the chat header;
teammate and subagent messages as From cards; compaction as a folded card
with sizes, duration and summary, live while Claude compacts (run.json
`compactingSince` from the pane), and Compact now in the meter popover; the
send check, busy, idle, interrupt, ready and question detectors read the
live rows above the composer (Claude 2.1.328 draws an agent list under its
footer); the Mac find bar floats (ships with the next Mac build). Open:
Antigravity is on a branch waiting for its sign-in code; the GitHub App must
be made public by its owner for other accounts to sign in; an interactive
shell for the terminal panel is not built; the Mac and CLI GitHub sign-in
pass no error callback URL.

5.0.11 is published as npm latest and deployed to Cloud (web app Fly release
215 at 2026-11-19 06:15Z, worker image `rudder-workers-exla:5.0.11` pinned in
release 216 at 06:27Z, built with `worker-image.mjs --compile`). Rudder for Mac
5.0.11 (5000011) is the latest Mac release (`mac-v5.0.11-5000011`). In it:
moving a chat to another harness (same row, a handoff built from the
transcript with no model call, optional summary instructions), the subagent
tray, Cmd+K command palette (the terminal button is gone), quote reply, model
chips with harness logos and "Sol 6.1" style names in per-harness sections,
right-click a project for a new chat, the All agents update screen, the image
message bug, dashboard app actions within milliseconds (steer inbox watched
with inotify/kqueue instead of read once a second), and tests that never start
the real claude. Open: Antigravity CLI support is built in a worktree but not
run against a signed-in agy; moving to a harness that is not signed in is not
refused yet; slash commands in reply mode get the quote; inline teammate cards
skip the membership rule; tests leak about 29 temp dirs per run.

5.0.10 is published as npm latest and deployed to Cloud (Fly release 214,
2026-11-19 04:12Z, worker image `rudder-workers-exla:5.0.10`, built from the
tag's source with `worker-image.mjs --compile`). Rudder for Mac 5.0.10
(5000010) is the latest Mac release (`mac-v5.0.10-5000010`): the Mac version
now follows Rudder's (`npm version` runs `scripts/mac-version.mjs`), and
`mac-publish.yml` signs its appcast with the repo secret. 5.0.6 to 5.0.9 never
reached npm (Release CI on macOS: a PTY test racing `stty raw`, and
`kill(-group, 0)` answering EPERM for a group of exiting processes); Cloud ran
5.0.8 and 5.0.9 images meanwhile. In it: Notes (RUDDER_NOTES.md), Files for
agents' own workspaces, edit any message in place (also mid-turn and the
first one), Close removes the row at once, drag to reorder agents, a faster
"/" menu, All agents speed and framing, a new Codex chat shows its first reply
within a second, the Codex permission false positive, vibeprint 1.0.0, and on
the Mac Cmd+F, a new About window and a DMG whose Applications item shows its
icon. Open: older chat messages past the last 300 are out of reach (find and
scroll), and the dashboard reads its steer inbox once a second.

5.0.5 was published as npm latest and deployed to Cloud (Fly release 210,
2026-11-18 15:28Z, worker image `rudder-workers-exla:5.0.5`, also in
`rudder-worker-images`). It qualified first on a `release-check/5.0.5` branch
and the tag reused that run. Fixes from a real-Mac run of 5.0.4: a merge lands
on the main bookmark (no empty commit, Git left on main) and moves the agent's
workspace off the landed change; the second `m` in the diff panel merges; a
dismissed Codex plan stops reading "needs input" (Plan mode left, or the menu
gone from the screen); refusals show as errors; paused and merged rows keep
their +N -M. The "/" menu probe now waits for Claude's process group to exit.
Open: the phone card for a Codex plan dismissed with Esc only, a Codex-only Mac
defaults to Claude. Fixed on main since: the scheduler's node merge
(`mergeNodeIntoIntegration`) lands on main through the dashboard's merge, and
plan nodes start from main instead of the checkout's `@`.

Rudder for Mac 1.1.0 (4) is the latest Mac release (`mac-v1.1.0-4`, 2026-11-18),
Developer ID signed, notarized and stapled; `/download/mac` serves it. Xcode
hung on the MacBook (macOS pipe buffers shrunk to 512 bytes after 12 days up,
so the build service deadlocks on clang's probe), so an offstage Mac built the
unsigned Release archive and the MacBook signed, notarized and packaged it.

The Mac app updates itself from the next Mac release, 1.2.0 (not released
yet): Sparkle 2.10.1, a daily check that downloads in the background and
installs on quit, and Rudder > Check for Updates…. The feed is `appcast.xml`
on the latest GitHub release. `mac/scripts/publish.sh` stages a draft
release and runs `.github/workflows/mac-publish.yml`, which EdDSA-signs the
feed with the `SPARKLE_ED_PRIVATE_KEY` repo secret, verifies it against the
app's `SUPublicEDKey` and publishes; `mac/scripts/package.sh` signs Sparkle's
helpers. Open: a backup of the key (the secret is the only copy since a
machine update deleted `~/.rudder-sparkle-ed25519` on 2026-11-19), and a
server-side web app version so the Mac app can reload after a Cloud deploy.

Tailscale is a step in the app (Settings and the Get set up card), on main and
not released yet. Connect starts `tailscaled` on the home when it is not
running and runs `tailscale up` with no auth key; the app opens the
login.tailscale.com link it prints and the step turns connected once status
says Running (`cloud/worker/tailscale-login.mjs`, `cloud/app/tailscale-step.js`).
A tailnet that approves new devices shows Needs approval until an admin does.
Disconnect is `tailscale logout`. The node key stays on the volume, so a
restart rejoins with no new login. TS_AUTHKEY is no longer read. Homes get it
with the next worker image.

OpenCode (`opencode`, pinned at 1.19.5 in the worker image) is a full agent
harness: the dashboard, the CLI, Cloud homes and the phone app start, resume,
fork and read it, and chats move to and from it. Rudder's plugin
(`native/src/opencode_plugin.mjs`, loaded through `OPENCODE_CONFIG`) reports
turns, the session id, permissions and questions, answers the phone's asks
over OpenCode's HTTP API, and sends a first message into a session the TUI
opens (1.19 ignores `--prompt` with `--session`). An effort is the model's
variant, which the plugin sets on each of the run's messages (the TUI
otherwise reuses the variant last used with the model). Transcripts, usage and context
are read from OpenCode's SQLite database. The phone signs OpenCode's OpenAI
provider in with ChatGPT's device code; with no sign-in it runs OpenCode Zen's
free models. Open: OpenCode subagents in the app's tray, the app's "/" list
for it, and token use in the dashboard's timeline.

Antigravity (`agy`, pinned at 1.5.14 in the worker image) is a fourth agent
backend. The dashboard, the CLI, Cloud homes and the phone app can start,
resume and read it. Its turn state comes from hooks in
`~/.gemini/config/hooks.json` (a `rudder` entry that does nothing unless
`RUDDER_AGY_HOOK` is set). Permission prompts and questions come from its OSC
7501 terminal status (`AGY_CLI_OSC7501=on`). Transcripts are read from
`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`
(`transcript.jsonl` beside it cuts each step at about 4 KB with
"<truncated N bytes>"; a conversation with only that file is an error, not a
cut chat). A turn starts at `PreInvocation` with `invocationNum` 0: agy
1.5.14 counts each turn's model calls from 0. And each agent's own workspace folder is trusted through `trustedWorkspaces`
in its `settings.json` (agy asks again in any subfolder of a trusted one, and
that dialog swallowed the first follow-up).
Every launch passes `--settings '{"queuedMessages":"send-immediately"}'`
(session only, never saved): agy's default `Queue` held a message typed
mid-turn until the whole turn ended (51 s in a measured Neon run), while
send-immediately joins it after the step in flight (5.6 s), as Claude does.
For every harness, the home answers a send to an idle agent only once its
run.json says running (up to 2 s, `waitRunWorking`), so the state the app
reads on the answer already shows Working. Answering on the receipt alone left
Working 3.3 s late on Neon follow-ups and missing on short turns.
agy's OSC 7501 `idle` lifts a wait like `working`: a signed-in agy sometimes
reports `blocked:auth` ("Sign in required") at startup while it loads its
token, then `idle` about 50 ms later (5 of 58 measured launches). That latch held
a new row at "needs you" for about 0.6 s, and now holds it for 45 ms. A
signed-out agy reports `blocked:auth` alone and still shows as waiting.
Remote Control on a new conversation is typed, not a flag: agy with
`-i` and `--remote-control` makes a second, empty conversation at startup and
the pane can show that one, so the prompt lands in a chat nobody sees. Rudder
types `/remote-control` into the pane once the SessionStart hook names the
conversation. A resumed one (`--conversation`) keeps the flag.
Subagents (`invoke_subagent`, which Gemini 4 Neon uses on most real tasks) run
inside the agent's process and fire the same hooks. The run's hook script
skips every conversation that a parent lists at
`brain/<parent>/.system_generated/subagents/<id>.json`, so a subagent never
becomes the run's conversation and its `Stop` never ends the run's turn. A
`Stop` with `fullyIdle: false` (subagents or background tasks still running)
is not a turn end either; agy's OSC 7501 `done` ends that turn once the work
finishes (workers only, not orchestrators). Before this a Neon run went to
review mid-task and its chat and resume pointed at a subagent. The app's
subagent tray lists those listings (`role`, `typeName`) with each one's own
transcript. agy leaves `state` at SUBAGENT_STATE_ALIVE after a subagent
finishes, so a subagent is done when its last step is a reply with no tool
calls, and its result is the last `send_message` to its parent.
Rudder refuses with a plain reason where agy has no way in: fork, branch and
handoff (agy has no command-line fork), prompt edits, the gam reviewer (it has
no read-only sandbox) and peer MCP (agy reads MCP servers from one global
file only). The app's Settings agents list signs it in to Google with a
pasted code, and a chat can switch to and from it in the model picker. Its
models come from `agy --output-format json models`, which agy prints only
when signed in: a result envelope with the list under `command.data.models`
as `{id, label}` (tests/fixtures/agy-1.5.0-models.json). An id is a slug per
effort (`gemini-4-neon-low`); the picker groups a model's slugs into one row
with an effort chip (`cloud/app/model-effort.js`) and shows the id without the
effort, and dashboard labels read `antigravity gemini-4-neon(low)`. The list
depends on the account (a free account lists no Neon), so the dashboard's
cache (`~/.rudder/antigravity-models.json`) is read again once agy's sign-in
file is newer than it, not only when it is a day old. agy also takes
`--model gemini-4-neon --effort low` (no effort runs its default, High for
Neon), which a later change could use to drop the slug-per-effort ids. agy wraps a typed prompt in `<USER_REQUEST>` and adds notes for the
model after it (the time, a model switch); the chat shows only the request.
Its "/" list is the commands tab of its /help, read off-screen
(`readAntigravityMenu` in cloud/worker/slash-commands.mjs). A slash command
reaches agy typed, never as `-i`: at launch agy 1.5.18 drops the command name
and sends the rest as a plain prompt, so `/swarm <task>` for a stopped chat
reopens the conversation first (`reopen_for_typed_command`). agy has no flag
for an MCP server, so `~/.gemini/config/mcp_config.json` carries one
`rudder_agents` entry that runs the script `RUDDER_AGY_MCP` names for a
Rudder agent and serves no tools to any other agy session (signals.rs). The
`rudder-*` skills install to `~/.gemini/config/skills`. Open: phone answers to its permission
prompts, the files an edit wrote in a handoff
from it (its CODE_ACTION step), and the files hub showing `~/.gemini`
instructions and skills.

Claude Code and Codex can hold several signed-in accounts (`src/accounts.ts`).
An account is a config dir: "main" is the CLI's own (`~/.claude`, `~/.codex`),
and each added one is `~/.rudder/accounts/<backend>/<id>`, which agents run on
with `CLAUDE_CONFIG_DIR` or `CODEX_HOME` set to it. An added dir keeps its own
sign-in and links only what `SHARED` names to the main dir (settings, skills,
hooks, memory files and the conversation logs), so transcripts, usage and
resume read one place and a chat can move between accounts. Claude 2.1.328 and
Codex 0.170.0 write through those links (checked with `auto-mode reset`,
`plugin install/disable`, `mcp add/remove` and `features enable`). The default
account of a backend is `backends.<backend>.account` in config.json. A run
keeps its account in run.json, and the model and harness steers name it.
Cloud homes sign in each account (`login/start` with `account`: main, an id or
"new"), and `/api/app/agent-account` makes one the default, signs it out or
removes it. Settings and Home group accounts under each agent: a row names
the account, its state, plan and usage, with Sign in or Sign out as a button
on it, and Make default and Remove under its "...". Each Claude Code or Codex
group has its own Add another account button, and the default is tagged. The
Antigravity row shows the Google account from the `applyAuthResult` line of
its own `agy --log-file <tmp> models` run (agy never logs its plan tier), and
"Use another Google account" signs out and reopens sign-in, since agy offers
its login only when signed out. Gemini 4 Neon needs a paid Google AI Pro or
Ultra account; a free account lists only Gemini 3.8 Flash and the partner
models. The Claude Code sign-in sheet has a full-width
field for pasting the sign-in code. The model pickers choose the account when
a harness has more than one. Plan usage is per account. On macOS, Claude's
keychain entry for an added dir is `Claude Code-credentials-<sha256(dir)[:8]>`.
Antigravity has one account because agy has no config dir setting. Its plan
usage ("Gemini" in the sidebar meter) is agy's own `/usage` data:
`retrieveUserQuotaSummary` on daily-cloudcode-pa with agy's sign-in and an
`antigravity/cli/<installed version>` User-Agent (an older version gets no
Gemini group), one meter per model pool and window. The macOS keychain read
of agy's sign-in is untested. Open work
includes verifying a real sign-in into an added account on a Cloud home and on
macOS, resuming a Codex chat on another account, and adding accounts from the
Mac dashboard.

Mac release CI imports the existing Developer ID Application identity from
`MAC_DEVELOPER_ID_P12` and `MAC_DEVELOPER_ID_PASSWORD`. It archives with Xcode
signing disabled, signs Rudder and Sparkle with the same `sign-app.sh` used by
local packaging, and notarizes with the Exla team's App Store Connect key
(`IOS_ASC_KEY_*`; the personal team's agreement lapsed, 403). The
current certificate expires on 2027-02-01. Renew it through the Apple Account
Holder and replace both signing secrets. The team API key cannot issue it.
CI published Mac 5.0.18 (5000018) on 2026-11-20 at 01:28 UTC. The public DMG
and the copied app passed Gatekeeper and stapler validation on macOS, and
the public Sparkle feed verified against the shipped key.
Mac release CI holds the signed installer until Cloud reports the worker image
pinned for that version and the hosted app responds.

Chat and subagent Markdown preserve `vnc://` link destinations and show the
address on hover. The macOS shell opens these links in Screen Sharing.
This change landed after the Mac 5.0.18 build.

On Mac, the tab strip appears when a second tab opens and hides again with
one tab. Cmd+T opens a tab while the strip is hidden. Desktop browsers keep
the strip visible to provide the + button for opening the first extra tab.
Drag a tab to reorder it within its group, or drag a project's chip (or use
Move left/right in its menu) to move the whole group.
The order is saved on the device and used by the tab cycling shortcuts.

Mac and iPhone Settings show a working Claude sign-in's upcoming expiry
separately from failed model checks. Antigravity's signed-out response is a
sign-in state. The worker checks terminal approval controls before blocking
chat delivery, so permission-related prose does not stop a reply.

The iPhone shell's foreground and pull-to-refresh bridge reloads state using
the token injected when the web view was created. The tutorial links directly
to the iPhone TestFlight invite.

The shared chat keeps queued sends visible until their transcript entries
land. A late dashboard failure gives the message a Retry button. Consecutive
sends to the same agent each get their own terminal submission. An automatic
compaction leaves a manually queued `/compact` pending.

OpenCode chats show subagent activity and discover project slash commands.
Resumed OpenCode conversations send compaction and project commands through
OpenCode after the session opens. Antigravity permission requests link to
Antigravity Remote Control when the CLI provides its address.

Keyboard navigation reveals a collapsed project or Needs You section when it
contains the destination agent. The Mac tab strip appears when Cmd+T opens a
second tab. Control+Tab and Control+Shift+Tab cycle through the open tabs.
Desktop tabs group by project: each project's tabs sit behind a chip with its
name, pages of no project come first, and a tab that goes to another
project's page moves to that group. A chip click collapses the group to a
count and the most urgent status, keeping the tab on screen beside it; the
chip menu opens a tab in the project, collapses the others, sets the
project's color or closes the group. Cmd+Option+[ and ] step between projects
in the Mac app. Each project has a color from eight muted hues kept apart
from the state colors (tab-groups.js COLORS, --group-* tokens): its own from
the workspace id, moved to a free hue when another open group shows it, or
one the account chose (POST /api/app/project-color, the `color` column on the
project row). It tints the chip, colors the rule under the group's tabs and
marks the project in the sidebar.

Chat links open supported images and PDFs in the file viewer. Bare
image filenames in inline code also link to the viewer. A text file opened
from a chat has Edit next to Preview (5.1.14): `POST /api/app/file-ref` saves
it through the home's `fileRefSave` (src/project-files/file-refs.ts
saveFileRef) at the path its read resolved to, with the project file
service's revision-checked write, so an agent's change since is a conflict.
Any file in the viewer downloads (5.1.10), binary files included, up to 16 MB:
the app POSTs /api/app/file-download, Cloud reads the file through the home
and serves it for a minute at an unguessable /api/app/file-download/<token>
link (cloud/src/project-files/downloads.ts). The iPhone and Mac apps open that
link in the system browser, since their web views save nothing.
A failed turn carries its reason (5.1.11): native writes the hook's message
as `attentionDetail` in run.json, and the app labels a quota refusal "Quota
used up" (the message on hover) instead of "Turn failed". Antigravity's quota
still never reaches `account-availability.json` or the picker: usage.ts marks
a pool spent only at 0% left, and agy refuses at about 1%.
The chat composer highlights `/goal` as you type it. Cloud home Codex chats
show the new objective with Replace current goal and Cancel while the terminal
confirmation is open.
Questions with no choices open directly to an answer field, and Enter submits
an answer from that field. Codex question answers stay visible as queued until
all terminal writes have delivery receipts. If the worker restarts mid-answer,
Rudder marks delivery unconfirmed and the terminal can be checked.

Mac local tool discovery runs when opening a local copy and refreshes the
login shell path on retry. iPhone recovery preserves the requested page or
digest notification link through an offline load or WebKit restart. The
shared app pauses state and chat polling in the background, compresses both
responses, and loads Markdown and syntax coloring where they are used. A
send refreshes its receipt even when an earlier chat poll is still running.

Cmd+F (Ctrl+F) in a chat opens the chat's own find (`cloud/app/chat-find.js`):
matches are highlighted with CSS highlights, stepping older loads earlier
pages, and other screens keep the browser's find. Cmd+Shift+F opens Search
everything (`cloud/app/global-search.js`): agents and projects by name from app
state, and messages from `GET /api/app/search`, which calls the worker's
`searchChats` (`cloud/worker/transcript-search.mjs`). It keeps what
users and assistants said in Claude, Codex and Antigravity session files in
memory (at most about 96 MB, never on disk). The first search after a
worker start reads the files, later ones only what they gained: 50 results, 5
per chat, 4 seconds. Out of time it answers `partial`, and with `more` the app
asks again until every chat was searched. An older worker shows the update sheet. In the Mac app, Edit > Find opens the chat's find on a chat,
and Edit > Search Everything opens the panel.

The iPhone app carries Rudder's version (`scripts/version.mjs` writes
`ios/project.yml`) and ships through the iPhone App Store workflow: an
Offstage Mac archives and uploads with the App Store Connect key's
cloud-managed signing, and `ios/scripts/appstore.mjs` sets the listing from
`ios/appstore`, attaches the build and submits only on `submit` with the
version confirmed (the rudder-ios-ship skill). The GitHub-hosted `ios.yml`
and `distribute.mjs` are gone. The app moved from the personal team
(`3C4383262W`, `dev.viraat.rudder`, where the TestFlight builds up to 12
live) to Exla Corp. (`P76SY8RFGL`, `ai.exla.rudder`, key `IOS_ASC_KEY_*`);
the Mac app stays on the personal team. That is a new app record: TestFlight
testers install the new app and sign in again. 5.1.3 has been live on the App
Store since 2026-11-29 01:09 UTC (app 6839510068); the site, README, setup
docs and the app tour link there, and the App Review and TestFlight review
contact (and the `APPSTORE_REVIEW` secret) use the work address. Next App
Store version: the missing header and search result assets, and better
screenshots. Before the first App Review submission these
are still open: in-app account deletion (5.1.1(v); the privacy page asks
for a GitHub issue), a login that hides the email such as Sign in with Apple
(4.8; only Google and GitHub today), consent before Talk to Rudder sends
audio to OpenAI (5.1.2), a privacy policy link inside the app, a
`rudder.exla.ai/support` page, a demo account App Review can sign in to,
and the screenshots from it. CarPlay needs Apple's entitlement before it
can show up in a car.

## 1. Which doc is authoritative (locked 2026-11-04)

Only two docs steer work. Everything else is reference or evidence.

| Doc | Role |
|---|---|
| `PLAN.md` section 0 | **The locked direction.** Overrides the rest of PLAN.md. |
| `docs/v4-handoff.md` (this file) | **Current status and open work.** Update it, do not start new status docs. |
| `PLAN.md` sections 1-20 | Background design. Read the relevant section only. |
| `docs/engineering-reference.md` | How things work; release workflow. |
| `docs/architecture/v4-release-readiness.md` | E0-E14 gate detail (written before the scope cut). |
| `docs/architecture/*.md` (implementation, experiments, research and about 30 more) | Background reference. Do not extend. The JSON receipts and `examples/*/evidence` were deleted 2026-11-04; they are in git history before that date. |
| `DECISIONS.md` | Auto-written run log. Skim only. |
| `/workspace/rudder-v4-restart-handoff.md` | Stale, outside the repo. |

## 2. Where main is (step 9, 2026-11-04)

Collapsed sidebar sections (review, done, closed) expand their agent rows in
the sidebar when clicked or opened with Enter. The worker pane continues to
show the selected agent. Click the header again or press Esc to collapse.

**4.0.0 shipped 2026-11-04.** npm `latest` is 4.0.0 for `@exla/rudder` and
`@viraatdas/rudder` (tag v4.0.0, commit 500e5c3b, all release checks green on
Linux, macOS arm64 and Intel). Cloud control plane deployed 16:25Z running
worker image `registry.fly.io/rudder-workers-exla:4.0.0`; homes adopt it when
idle. The image was built before the last macOS test-only fixes; Linux
behavior differs only in the migration path-spelling fix.

PLAN.md section 0 steps 0-8 are merged. Step 9 results:

- Full suites green: Node 943/943, TUI 59/59 (one load flake passes alone),
  cargo workspace, Cloud build, release build.
- Real sessions (Claude and Codex, local CLI) on a Python repo and a Node repo
  with dependencies. Forks start in about 0.1-0.3s and use about 40K of disk
  against 23M for a full checkout. Agents see current code plus warm
  `node_modules`/build output, run tests inside the fork, and merge on their own.
- Fixed during step 9: CLI workers never integrated; forks used the snapshot's
  stale commit; headless backends ran outside the fork mount; login shells
  inside forks picked stock jj; auto-integration raced the plan scheduler.

Agent context: graphs at the bottom of the sidebar (`context_panel.rs`) for
the selected agent: window fill (cached, cache write, fresh, free), the
estimated fixed base (first request since start or compaction) against the
conversation, context per request (last 60), and the time split. The agent
card shows no context lines. Since 4.2.12, the panel uses at most a third
of the sidebar. 4.3.1 replaces the solid blocks and repeated
legends with a thin context meter, a small growth trace, and text summaries:
3 rows for usage/cache, 5 with growth/time, 7 with base and time detail.
It keeps at least 10 agent-list rows, uses only 2 while
waiting, and hides in narrow layouts or when Alt+h hides the agent panel. The diff panel keeps its text lines. Subagent trees use only a fold glyph
without counts, and drawer headers omit expand/collapse instructions. Codex
reports capacity; Claude only for a `[1m]` model, and its compaction marker is
an observed auto `compact_boundary`. Parsed off the UI thread every ten seconds.

Merge conflicts: a run someone meant to merge no longer waits on a conflict.
That is a planned node nobody has sent a follow-up to, or a run the user
pressed `m` on (recorded as `mergeRequested` in run.json, cleared by a new
prompt). The dashboard merges it again against the latest main change off the
UI thread, one per project at a time (the rest queue), settles mechanical
files, and starts the resolver in its row for what is left. Such rows found in
`merge-conflict` at startup are picked up the same way. Two resolver attempts
(counted from `resolver` turns in run.json), then "needs you" with the reason;
`m` grants one more. Any other conflicted row (a dashboard worker that
conflicted under older code) shows "conflict · press m to resolve" and is never
merged on its own. Automatic
integration no longer rebases or runs checks before merging.

Merge history: a merge lands on the main bookmark, not on the checkout's
working-copy commit. It fast-forwards when the agent started from the current
main and otherwise makes one merge commit with main as its first parent; main
never gains an empty, message-less commit. Afterwards the checkout sits on the
new main with its own edits still uncommitted and Git HEAD attached, so
`git status` reads "On branch main". A conflicted merge is resolved in the
checkout only when it has no edits of its own; otherwise the merge stops and
asks for them to be committed or discarded. Pinned by
`tests/jj-merge-history.test.mjs` (real jj and git).

Selection speed: moving the selection to a busy agent now shows its current
screen on the next frame. The selected pane drains its whole output queue
before drawing (it used to replay up to 256 KB one 64 KB batch per frame), and
input is handled before the poll, so a PTY wake is no longer swallowed (that
cost a 33 ms tick). Key-to-frame on the host was already about 1 ms; on a Cloud
home the rest is the network and the home relay (`home.mjs` blocks its event
loop for about 80 ms every 5 s while it spawns the preview scan).

Linux fork creation: moving a fork from its snapshot to the base used three
jj processes per differing file (182 s for a 9,294-file branch fork of
libra). It is now one Git two-tree checkout (`git read-tree --reset -u`) with
a throwaway index, run through the mounted overlay, with checkout conversions
and repo hooks turned off (needs Git 2.42+ for `--attr-source`, else a full
checkout). Synthetic repo: 4,000 files 55.8 s to 0.6 s; 9,300 files about
1.2 s. A launch now uses the ready snapshot nearest its base (not the newest),
starts a warm build for a branch base too, and waits up to 90 s for that build
when every snapshot is over 500 files away. Conflicted bases get a full checkout.

Workspace preparation no longer freezes the dashboard. A new task, a plan
node, `b` (branch) and `/handoff` add their row at once as "preparing
workspace"; `rudder __launch-node` and the Claude transcript copy run on a
background thread (one at a time, as before), and the App loop starts the
agent when the result arrives. Keys typed into the pane meanwhile reach the
agent once it starts; `x` or `dd` cancels and the workspace is removed when it
finishes; a quit drops the row and leaves any late workspace to the orphan
sweep. `/gam` still prepares its generator's workspace on the loop. On
2026-11-06 a 182s `__launch-node` froze a libra dashboard for its whole run.

Warm snapshots follow trunk (src/warm-snapshot.ts header). One detached
builder per project (started by launches and clean integrations, exits after
30 idle minutes) polls the jj op heads and builds a snapshot whenever
`currentBaseCommit` moves; quick moves coalesce, and after a refresh a small
move waits 60 s (or as long as that refresh took) while a move over 500 files
builds at once. Linux refreshes are a thin OverlayFS layer over the nearest
snapshot's layers: the builder mounts the stack at the fixed path
`.warm/build`, applies the base change with the same Git two-tree checkout and
runs the warm commands there, so outputs are reused at the paths they were
made at. `.warm/<key>.lowerdir` lists the stack; the fork enter script mounts
it and binds the fork at `.warm/build` so paths baked into build output
resolve. At 8 layers the next refresh copies the merged view into a plain
directory. rudder-jj's overlay snapshot reads `.gitignore` through the stack.
macOS refreshes are APFS clones of the previous snapshot (not run on a Mac
yet). Branch launches no longer build: they fork the nearest base snapshot
and patch. A project's first launch can use a plain checkout while its first snapshot builds.
Pruning keeps the newest snapshot plus every layer a kept snapshot or a fork
(`.fork/lower` or its current lower) mounts. New forks link trees under
`.warm/lower-links`, so forks with the old one-layer enter script never
resolve a tree to a stacked snapshot. Synthetic pnpm project (3,000 files,
Next/React/AWS SDK deps, incremental tsc, 425 MB of node_modules and dist):
a 10-file base move is ready 2.6 s later; the refresh itself takes 1.6-1.9 s
against 1.8-2.1 s from scratch and adds 0.9 MB of disk against 427 MB; a fork
of it takes 0.09 s; compaction took 2.1 s.

After 4.0.0 (2026-11-04): files moved into a fork keep the executable bit;
`rudder merge` (and the dashboard `m`) merges first and then runs the
rudder.toml check once inside the workspace, reporting a failure without
undoing the merge (`--skip-checks` skips it); `rudder ls` no longer shows zero
phase times for headless runs; `LocalStore::gc` refuses stores that hold jj
objects. Fork commits stay in Git on purpose: a fork is a workspace of the
user's colocated repo, so it shares that repo's backend.

macOS agents now get forks too (src/warm-snapshot.ts `createCloneWorkspace`,
`rudder-jj rudder-clone-add`): warm snapshots build locally as on Linux, and
each agent workspace is one APFS `clonefile` of the snapshot that keeps its
recorded jj file states, then checks out the base (only differing files are
written). It is a plain local jj workspace, so nothing runs through `enter`.
On a 5,000-file Node repo a fork takes about 0.14s against 1.25s for a full
checkout, with `node_modules` already there. Another volume or a failed clone
falls back to a full checkout; there is no byte copy. Codex agents launched
from TS now get the tool cache through `shell_environment_policy.set`, since a
user policy like `inherit = "core"` hid it from Codex's shell; native Codex
launches (native/src/launch.rs) pass the same `-c` arguments. A Mac warm build
only starts with 10 GB free; a project opts out with `[warm] commands = []`.

Shipped in 4.2.2/4.2.3 (2026-11-05; the v4.2.1 tag never published: the
macOS clone change broke the Linux-only rudder-jj fork_add, which a Mac
build does not compile). Control plane v187 runs worker image 4.2.3; the
home adopts it on its first idle window.
- Enter on a finished agent's worker pane resumes or reopens it, like Enter on
  its row; ⌥h full screen animates (about 200ms, 30 fps, PTY resized once).
- Predictive echo no longer turns itself off at normal typing speed (keys
  typed during a hold were re-arming it) and recognizes Rudder's own task
  hint. Emulated at production delays, per-character lag at 40-160ms gaps went
  from about 193ms to 2ms (`node scripts/cloud-perf.mjs`).
- Typing in a read-only `rudder cloud` terminal takes control instead of
  dropping the keys (a slept laptop's dead socket kept control for up to 30s).
- Measured but not changed: the control plane machine runs in iad although
  fly.toml says sjc, so every keystroke crosses the US twice (about 180ms of
  the 190ms echo). Moving it west is the largest remaining win; its S3 buckets
  are in us-east-1. Attach also replays up to 256KB that the repaint it asks
  for makes redundant.

Stray `[<0;23;3m`-like text and flicker while typing in `rudder cloud`
(4.2.10, client side, src/key-sequences.ts): predictive echo treated the
bytes of escape-sequence keys (mouse clicks, arrows, Shift+Enter, focus and
paste markers) as typed characters. Since the held-keys change in 4.2.2 it
drew them at the caret on the next keypress, plus the already echoed keys
again, then rolled them back. It now skips whole sequences and pastes, and a
rollback that lands mid-frame repaints at the frame's end instead of leaving
the cells drawn. The client also sends keys in whole escape sequences: a read
that split one (`ESC` | `[<0;23;3M`) reached the dashboard's crossterm as Esc
plus typed text, and a split color reply was typed as `11;rgb:...`. Other
terminal replies (`CSI ?`/`>`/`=`, OSC, DCS, APC) are dropped from keys. The
Home's preview scan queries projects one at a time: each spawn forks the
supervisor (about 5ms at its size), so batches of four held keystrokes and
frames for about 20ms each.

The same stray text, fixed where every client's keys land (4.2.12,
cloud/worker/terminal-transport.mjs `createKeyFramer`): the 4.2.10 fix only
helps a laptop running 4.2.10 or later, and the machine wrote each socket
message to the dashboard's PTY as its own write (node-pty queues one
`fs.write` per call), so a split from an older client reached crossterm as a
lone ESC (Esc) plus the tail typed. The transport now holds a sequence that
ends a message for up to 50ms, writes a lone Esc on its own, drops a sequence
cut short, passes bracketed pastes through untouched and drops terminal
replies, which crossterm types even when whole (OSC as Alt+] plus
`11;rgb:...`, `CSI >` as `1;10;0c`) or takes every key after (`CSI ?...n`
until a "c" or "u"). Home dashboards and sails both go through it. The
browser app sends composed text and named keys over HTTP, and the private
access terminal is read-only, so `rudder cloud` is the only raw key path.
tests/cloud-dashboard-keys.test.mjs splits a burst at every byte against a
model of crossterm 0.29's parser.

`/sync` (native/src/agent_sync.rs): bare `/sync` now tells every running and
review agent in the project, main included, what the others are doing: one
compact message (about 2,000 characters at most) built from run records and
in-memory pane state, typed into each agent only once it is idle at its prompt,
so busy agents get it when their turn ends. It is context, not a follow-up: no
user turn, merge requests and planned-node auto-merge untouched, and the reply
turn ends with no review ping. The cloud machine sync moved to `/sync cloud`
(`/sync all` and `/sync move` unchanged). See engineering-reference section 7.

Subagents in the sidebar (native/src/subagents.rs, not released yet): a
Claude Code or Codex agent that spawns subagents shows `▸ N subagents` on its
card; Tab in the agent list opens a tree with each one's status and time, j/k
walk it, Tab closes it. Tab also opens and closes the done/closed drawers.
Claude reports through `SubagentStart`/`SubagentStop`/`PostToolUse`(Agent)
hooks plus task notifications; Codex through `SubagentStart`/`SubagentStop`,
named from its rollout, and it never reports a failed subagent. View state
only. See engineering-reference section 7.

Codex rows from the rollout (native/src/codex_rollout.rs, not released yet):
a background scan reads each live Codex worker's rollout once a second. A done
row reopens only for a turn the rollout shows running (`task_started` with no
`task_complete`/`turn_aborted`) that is not the one `<signal>.turn` last
reported done, or for the UserPromptSubmit hook; Esc, F2, `/` and Backspace no
longer leave it "working". Questions (`request_user_input`, accepted
`request_user_input_async`) and a finished plan on "Implement this plan?" show
"needs input"; the plan only while the pane's screen shows that menu, saved as
run.json `codexPlanMenu`, which also gates the phone's plan card (Esc on the
menu writes nothing to the rollout). The rules mirror `pendingCodexAsks` in
cloud/worker/asks.mjs; both sides are pinned to `tests/fixtures/codex-0.170-rollout*` (Rust
`codex_rollout::tests`, JS `tests/codex-rollout-fixture.test.mjs`), so change
them together. After `/new`, `/clear` or "clear context and implement" the row
moves to the new thread: the worker's SessionStart hook names it (measured on
0.170: it fires at the new thread's first turn, `source: "clear"` for
`/clear`), and the row adopts it when that rollout began after the pinned one
in the same folder.

Rudder's ignore entries (RUDDER.md, RUDDER_SHARED.md, `.rudder-workspaces/`,
the orchestrator skills) go in `.git/info/exclude`, never `.gitignore`; jj
0.40.0 honors it. jj ignores Git's user.name/email, so with no jj identity the
dashboard and `rudder doctor` say commits would read "JJ_EMPTY_STRING" and
print the `jj config set --user` commands. Commit subjects cut at a word.

Kimi and GLM agents (native/src/openrouter.rs, not released yet): `kimi` and
`glm` are two more rows in the `/model` picker (also `/model kimi`,
`--model glm`). They run Claude Code on OpenRouter (Kimi K3.1 Pro, GLM 5.3)
through that one process's env; everything else is the Claude path. The key
comes from `OPENROUTER_API_KEY` or opencode's login. Cloud homes need
`rudder cloud secrets set OPENROUTER_API_KEY` (opencode's `auth.json` is not
synced). See engineering-reference section 10.

Dashboard look for 4.2 (native render.rs/theme.rs): agents are cards (title,
then a colored status line with elapsed time and +N -N; the selected card is a
rounded outline), a header row (wordmark, project, branch, version), a
one-line prompt pill, a footer with the keys for the current pane and `?` for
all keys. Motion only while something moves (about 11 fps cap): a 600ms
startup reveal any key skips, a shimmer on working cards, a short glow when a
card changes state. Notices show as a pill and then settle into the footer and
never resize the prompt. Pill words and footer keys use the terminal's own
text color (`term_fg()`, `Color::Reset`), so they read on a light, dark or
unreported background; severity shows in the glyph and border. The faint grey
is for hairlines and separators only, never words (theme.rs has a contrast test).

## 3. Status of every agent

Plan lanes (all merged locally):

| Node | Area | Result |
|---|---|---|
| n0 | Single-owner real Fly qualification | INCOMPLETE. Held by user rule (no Fly runs or remote builds without approval). SDK/runtime/ordinary stages never reached on Fly. |
| n1 | Local SDK end to end | Done. 7/7 real scenarios via `scripts/test-sdk-helper-local.sh --real`. |
| n2 | Compiler isolation without Landlock | Done, 11 kernel adversarial tests. |
| n3 | Engine restart recovery, normal drain | Done, 14 recovery + 31 durability tests. |
| n4 | Enforced managed compiler cache | Not qualified. Reuse later disabled fail-closed (harden-4, harden-9). |
| n5 | App owner startup/shutdown | Done, 9 lifecycle tests. |
| n6 | Existing-user migration and rollback | Done. |
| n7 | Real model profiles | Done. |
| n8 | Public command surface (45 ops registry) | Done; E11 caller migration incomplete. |
| n9 | File/document viewer | Done, 27 tests. Real-browser check pending. |
| n10 | Agent efficiency, scoped memory | Code done; E14 has zero real samples. |
| n11 | Automatic planning, durable tasks | Done, 95 tests. |
| n12 | Private previews, responsive terminals | Done, 43 + 15 tests. |
| n13 | Integration wiring | Done; two installed-provider tests skipped. |
| n14 | Launch gates / readiness doc | Done. Its "stable blocked" verdict used the full E0-E14 bar, since replaced by the Cloud-first scope. |

Hardening waves (all merged locally):

| Run | Result |
|---|---|
| harden | Partial. Final owner release blocked on machine-drain proof. |
| harden-2 | Attach socket fence, done. |
| harden-3 | Migration wiring, done. |
| harden-4 | Managed compiler execution disabled fail-closed. |
| harden-5 | Preparation binary tests, done. |
| harden-6 | Production cancellation, done (merge conflict resolved). |
| harden-7 | Ordinary SDK reuse fail-closed. |
| harden-8 | Partial, both findings open. |
| harden-9 | Compiler input hardening; reuse still disabled. |
| harden-10 | Runtime producer census. `other_runtime_producers` still Pending. Final additions were merged UNCOMPILED; verify they build. |
| harden-11 | Root/SDK storage retirement + `owner_reconciliation.rs`. 3 retained-host regression tests failed fixture validation before merge; confirm whether fixed or ignored. Production external-work adapters incomplete. A follow-up "Hardening pass (2 findings)" also merged. |
| harden-12 | `managed_machine_drain.rs` RetainedMachineDrain. Final release only yields Pending/Uncertain; needs harden-10/11 types plugged into its seam. |
| harden-13/14/15 | Cancelled before doing work. |

Dropped queued follow-ups (from harden-11): tests for build admission
closure in `compiler_sdk_client`, `SdkProcess::retire_startup_retaining()`
startup retirement tracking, and reconciliation in
`engine_host_ingress_acquisition.rs`.

Other runs: TestFlight session, morning digest and sign-out merged;
cloud-sync paused; `main-branch-jrqtg` (Sol) completed; `ps` cancelled
(accidental launch); planner `finish-rudder-v4-plan-fucki` deleted.

## 4. Why this went off course

- Hardening waves close partial subsets ("fail-closed", "remains Pending")
  and each spawns more follow-ups. Depth limit 3 per node still allowed 15
  hardening runs. More local hardening cannot reach stable.
- The stable gates that remain need things local work cannot provide:
  E2 (two real Fly workers), E5/E10 (replacement worker restore), Mac
  hardware gates, real-model samples, E14 efficiency samples.
- Every Rust check goes through one shared cargo queue (one big rustc on
  8 cores). About 6 minutes wall time for a test that runs in 0.25s.
- Fly qualification ran ~10 remote builds for 5 revisions over a day
  before the user stopped it.

## 5. Two hard limits shipped on purpose

1. Managed compiler cache reuse and managed Buck2 execution are disabled
   until writer isolation is enforced.
2. Managed runtime producer census is Pending, so final managed owner
   retirement cannot certify release.

## 6. Decisions the user needs to make

- DECIDED 2026-11-04: the plan is PLAN.md section 0. 4.0.0 ships after
  step 9. The user approves the release and Cloud deploy.
- Whether to approve the one optional Fly campaign (single retained owner,
  SDK + runtime + ordinary on one image) described in the readiness doc.
- Cloud deploy (worker image + Fly control plane) needs explicit approval.
- `origin/rudder/mac-pty-diagnostic`: 7 unmerged PTY/broker commits from
  10-30, about 210 behind main. Needs a Mac to verify; merge or drop.

## 7. What gets built

The plan is `PLAN.md` section 0 (steps 0-9). One test gate only, at step 9.
No evidence files, no automatic follow-ups, no prereleases or Cloud deploys
before step 9.

4.1 Cloud capacity is merged onto main (2026-11-04) from
`cloud-capacity-build-pool`; that branch can be deleted. Node 1025/1025 and
the rudder-native cargo suite pass. Not yet released or deployed; see
PLAN.md section 0 "After 4.0.0" for what remains.

Linear (removed 2026-11-18): Rudder no longer has its own Linear
integration (connect, issue mapping, Generate tasks, the webhook, tracking and
the "From Linear" chip are gone). People file issues with the Linear tool in
their agent. Old `rudder_linear_*` tables stay in existing databases, unused.
Still to do outside the repo: delete the Linear OAuth app's webhook, revoke
its workspace authorization in Linear, and unset the `RUDDER_LINEAR_*` and
`RUDDER_TASKGEN_MODEL` Fly secrets.

4.2 external home host (2026-11-05): `rudder cloud host <ssh-target>` runs
the home on any Linux box with Docker (engineering reference §9.6). The
user's home moved off Fly to an AWS m8azn.6xlarge (us-west-2, 5GHz, 24 vCPU,
92GB, 500GB gp3) as a stopgap until a bare-metal box is ready. The disk was
copied under the 4.1.2 image with the Fly machine stopped (`init.exec` set to
sleep); on 2026-11-05 after the 4.2.0 deploy, `rudder cloud host` switched it
to external mode on `rudder-workers-exla:4.2.0`. The old Fly machine
(8edd225a7d0378) and its 150GB volume were destroyed on 2026-11-05 at the
user's request; Cloud never calls Fly for an external home. Agent scratch now lives
in `/workspace/scratch/<run>` and is cleaned hourly. Release worker images:
`node scripts/worker-image.mjs <version>` after npm publish (about 2 minutes,
no Rust compile; see cloud/README.md).

Fly cleanup and builds (2026-11-05): the failed home-223b (still running on
Fly), 26 stale v2/v3 workspaces, 14 old sails and 24 orphan volumes were
deleted through the control plane's delete reaper and `flyctl`; the empty
`rudder-v4-qualification` app is gone; the karna-montage v3 workspace is
stopped. Left on Fly: the control plane, three stopped
homes of other accounts (two people and the App Store review account) and the
stopped dad-job-apply workspace. The burst pool stays off (an external host
cannot reach Fly's private network); `rudder-burst` now runs the command on
the home instead of failing. 4.2.4 ships sccache in the worker image with
per-workspace keys; 4.2.5 keeps the tool cache (and CARGO_HOME) where it was,
since a moved CARGO_HOME rebuilds every dependency. Cloud runs the 4.2.5 image
(2026-11-06); these reach the home when it next updates while idle. Warm snapshots were rebuilt by hand for the
jj projects with something to build (exla-ai-rudder, libra, offstage,
vibeprint; viraat-gazette needs an uncommitted data file to build); an earlier Rudder one failed inside an old sccache
binary. Repos without root lockfiles (smol, snap, raindrop, ...) get a plain
checkout, and non-jj repos get a snapshot after their first worktree agent.

Update now (2026-11-06, 4.2.6): when Cloud runs a newer worker image than
the home, its dashboards show "update" in the footer, and Alt+r twice updates
the home at once, busy or not (engineering reference "Update now"). Agents
that were mid-turn reopen with one "continue where you left off" turn. The
worker image also carries headless Chromium's libraries now.

Stuck home updates (2026-11-06, for 4.2.9, not released): home-53c2 stayed
on 4.2.0 because its host's `docker login` expired, the pull failed, and the
pending replacement token then refused every Alt+r and idle update forever.
Now a pending token stops blocking after 20 min (control plane only, so the
4.2.0 home unblocks once Cloud deploys), the host writes why it failed next
to `desired.failed.json`, and 4.2.9 homes report it so Cloud clears the token
at once and the footer shows the reason (engineering reference 9.6). Still
on the user: log home-53c2's host in to registry.fly.io again, then press
Alt+r; rerun `rudder-host-setup` there to get the new apply script. Open
decision: the hand-made, expiring registry login. Recommended: also push each
worker image to a public registry (ghcr.io; the image holds no secrets and the
repo is public) and point external hosts at it, so hosts need no login at all.

Public worker image (2026-11-06, for 4.2.9, not released): CI now pushes every
release's worker image to the public `ghcr.io/exla-ai/rudder-worker:<version>`
(`.github/workflows/worker-image.yml`, on `v*` tags after npm serves the
version, or by hand with `-f version=X`). New external hosts run it with no
login. Cloud sends an external home the new tag in the repository it already
runs, so GHCR hosts update with Alt+r and old registry.fly.io hosts behave as
before. To move home-53c2 off the expiring Fly login (on its host, once 4.2.8
is public there): `sudo docker pull ghcr.io/exla-ai/rudder-worker:4.2.8`, then
`echo ghcr.io/exla-ai/rudder-worker:4.2.8 | sudo tee /etc/rudder/image` and
`sudo rudder-home-start`.

Private worker images for external hosts (2026-11-06, after 4.2.9): the GHCR
package could not be made public, so external hosts pull from
`registry.fly.io/rudder-worker-images`, a Fly app with no machines and no
secrets. `scripts/worker-image.mjs` copies each release there, and Cloud sends
hosts on it updates there. A deploy token for that app alone (5 years) is the
host's one login. 4.2.9 is copied (same digest). For home-53c2 the token was
left at `/workspace/.rudder-host-pull-token` (host path
`/srv/workspace/.rudder-host-pull-token`) for the user's one-time host step,
which deletes it.

Fewer checks (2026-11-06, not released): the user wants agents to test and
use CI sparingly. Worker prompts now say "run one quick check for what you
changed; add a test only for a real bug or tricky logic", the default
`Done when:` is "the task is implemented and works as asked", and planners
name at most one targeted check in `success`. AGENTS.md keeps the full suite
for releases only.

Cloud link clicks (2026-11-05, not released): a click on a link in a
`rudder cloud` pane ran `xdg-open` on the home, which has none. The dashboard
now asks the attached laptop to open it (engineering reference "Clickable
links"). Takes effect once the home runs the new dashboard (worker image) and
the laptop runs a `rudder` release with `src/link-open.ts`.

Alt+h (4.2.12): hides or shows only the left agent panel and
bottom task panel. The worker pane stays visible and expands into their space;
the header, footer and open diff stay visible. Toggling back restores focus
and the task draft. Focusing a hidden panel shows it again.

## 8. Disk

Cloud build speed (2026-11-06): inspected the running external home: 24 CPUs,
92 GiB RAM, no visible CPU quota, and ample idle capacity. The scheduler's
parallel limit is already 1000; it was not throttling agents to the old home.
The local `/workspace/rudder-build/rcargo` still forced six build jobs and both
build wrappers checked an absent sccache path and used an 800 MB cache budget.
Both wrappers now use `cloud/host/build-resources.mjs` to size builds from CPU,
memory and cgroup limits (22 jobs here), preserving explicit job overrides.
They discover sccache on PATH and use the agent tool cache with a 20 GiB default.
The image-pinned sccache 0.18.0 was missing from the running container; installed
its checksum-verified binary in `/home/rudder/.cargo/bin` without restarting
agents. A real Rust compile probe produced a miss followed by a hit. The shared
Cargo target lock remains intentional. These wrapper edits are local host setup,
not tracked product files; keep the helper available at the current checkout path.
Native and headless prompt guidance now asks agents to inspect current host
limits and wait on commands directly while reporting progress. Existing sessions
retain their prompts; updated prompt guidance needs a later build/install.
The observed 50-second sleep loop was registry-release polling, not a scheduler
delay. No model preferences changed. These changes are included in the combined
4.2.8 release candidate; publication and Cloud adoption must be verified separately.

Cleaned 2026-11-04: Fly qualification captures, old scratch dirs and stale jj
workspaces are gone (`/workspace` 85%, 22G free). Old qualification `*.py`
scripts moved to `/workspace/rudder-scratch/old-py/`. The shared cargo target
`/workspace/rudder-build/target` (16G) is kept as the build cache.

Antigravity models: the worker pins the current CLI release and builds its model
picker from `agy models`, grouping Google thinking-level variants while keeping
the IDs the CLI accepts. Google only lists models available to the signed-in
account; Rudder does not invent plan-only models.
