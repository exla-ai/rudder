// .offstage/mac-qa.mjs: the Mac app people download, on an Offstage desktop
// sandbox. It sends mac/scripts/qa.sh (and qa-webview.swift) at HEAD, then runs its stages: install
// the latest release and check it as Gatekeeper does, sign it in with a pair
// code minted here and screenshot each screen, then install the release
// before it and let Sparkle update it on its own. Last, Safari on the sign-in
// page: a control for a desktop where Apple WebKit draws nothing. The output
// goes to ./offstage-out/mac-qa/.
//
//   OFFSTAGE_API_KEY  the team key
//   RUDDER_QA_TOKEN   an rdr_ token; only the ten-minute pair code made from
//                     it reaches the Mac
//   RUDDER_QA_SERVER  the control plane (default https://app.rudder.exla.ai)
//   GH_TOKEN          reads the release list, to find the release to update from
//
// Exits with the first failing stage's exit code. The sandbox is killed
// whatever happens.
import { execFileSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { Sandbox } from "offstage-cloud"

const token = process.env.RUDDER_QA_TOKEN?.trim()
if (!token) throw new Error("RUDDER_QA_TOKEN is required")
const server = process.env.RUDDER_QA_SERVER ?? "https://app.rudder.exla.ai"

// The latest Mac release and the one before it: the update goes from there.
const macTags = JSON.parse(execFileSync("gh", ["release", "list", "--limit", "60", "--json", "tagName,isDraft,isPrerelease,publishedAt"], { encoding: "utf8" }))
  .filter((release) => /^mac-v\d+\.\d+\.\d+-\d+$/.test(release.tagName) && !release.isDraft && !release.isPrerelease)
  .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
  .map((release) => release.tagName)
if (macTags.length < 2) throw new Error(`need two published Mac releases, found ${macTags.length}`)
const [latestTag, fromTag] = macTags

const source = execFileSync("git", ["archive", "--format=tar.gz", "HEAD", "mac/scripts/qa.sh", "mac/scripts/qa-webview.swift"])

async function createSandbox() {
  for (let waited = 0; ; waited += 15) {
    try {
      return await Sandbox.create({ session: "gui", name: `rudder-mac-qa-${process.env.GITHUB_RUN_ID ?? Date.now()}`, timeoutMs: 60 * 60_000, idleTimeoutMs: 5 * 60_000 })
    } catch (error) {
      if (!["concurrency-limit", "no-capacity", "sandbox-not-ready"].includes(error.code) || waited >= 20 * 60) throw error
      console.log(`offstage: ${error.code}, trying again in 15 s`)
      await new Promise((resolve) => setTimeout(resolve, 15_000))
    }
  }
}

async function waitReady(sandbox) {
  const started = Date.now()
  for (;;) {
    const info = await sandbox.getInfo()
    if (info.state === "ready") return info
    if (info.state === "closed") throw new Error(`offstage: sandbox ${sandbox.id} closed before a desktop slot took it (${info.closeReason})`)
    console.log(`offstage: waiting for a desktop slot (${Math.round((Date.now() - started) / 1000)} s)`)
    await new Promise((resolve) => setTimeout(resolve, 15_000))
  }
}

async function pairCode() {
  const response = await fetch(`${server}/api/app/pair/start`, { method: "POST", headers: { authorization: `Bearer ${token}` } })
  if (!response.ok) throw new Error(`pair/start answered ${response.status}`)
  const { code } = await response.json()
  if (!code) throw new Error("pair/start gave no code")
  return code
}

const sandbox = await createSandbox()
for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => sandbox.kill().finally(() => process.exit(exitCode)))
}

let code = 1
try {
  const info = await waitReady(sandbox)
  console.log(`offstage: sandbox ${sandbox.id}${info.replayUrl ? `, replay ${info.replayUrl}` : ""}; latest ${latestTag}, update from ${fromTag}`)
  await sandbox.files.write("src.tgz", source)
  const unpack = await sandbox.commands.run("mkdir -p src && tar -xzf src.tgz -C src && rm src.tgz")
  if (unpack.exitCode !== 0) throw new Error(`offstage: unpacking mac/scripts failed: ${unpack.stdout}${unpack.stderr}`)

  code = 0
  for (const stage of ["install", "run", "update", "control"]) {
    const envs = stage === "install" ? { QA_TAG: latestTag }
      : stage === "run" ? { QA_PAIR_CODE: await pairCode(), QA_SERVER: server }
      : stage === "update" ? { QA_FROM_TAG: fromTag }
      : { QA_SERVER: server }
    const run = await sandbox.commands.run(`bash mac/scripts/qa.sh ${stage}`, { cwd: "src", envs, timeoutMs: 20 * 60_000 })
    process.stdout.write(run.stdout)
    process.stderr.write(run.stderr)
    const exit = run.timedOut ? 124 : (run.exitCode ?? 1)
    console.log(`offstage: ${stage} exit ${exit} in ${(run.durationMs / 1000).toFixed(0)} s`)
    if (code === 0) code = exit
    // Nothing to run without the app; the update stage installs its own.
    if (exit !== 0 && stage === "install") break
  }

  const pack = await sandbox.commands.run("bash mac/scripts/qa.sh collect", { cwd: "src" })
  if (pack.exitCode !== 0) throw new Error(`offstage: collect exit ${pack.exitCode}: ${pack.stdout.trim()}${pack.stderr.trim()}`)
  const parts = []
  for (const name of pack.stdout.trim().split("\n")) parts.push(await sandbox.files.read(name, { format: "bytes" }))
  writeFileSync("offstage-out.tgz", Buffer.concat(parts))
  rmSync("offstage-out/mac-qa", { recursive: true, force: true })
  mkdirSync("offstage-out/mac-qa", { recursive: true })
  execFileSync("tar", ["-xzf", "offstage-out.tgz", "-C", "offstage-out/mac-qa", "--strip-components=1"])
  rmSync("offstage-out.tgz")
  console.log("offstage: output in ./offstage-out/mac-qa")
} finally {
  await sandbox.kill()
  console.log(`offstage: killed ${sandbox.id}`)
}
process.exit(code)
