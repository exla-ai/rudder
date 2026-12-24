// The home owns schedules. The dashboard owns launches and writes a receipt.
// Keep these out of monitors.json, which agent MCP clients also rewrite.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { queueSteer, readSteerReceipt } from "./steer-inbox.mjs";

const WEEK = 604800;
const text = (value, max, label) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new Error(`${label} must be between 1 and ${max} characters`);
  }
  return value.trim();
};

function advance(routine, now) {
  const interval = routine.intervalSec * 1000;
  if (routine.nextRunAt <= now) {
    routine.nextRunAt += (1 + Math.floor((now - routine.nextRunAt) / interval)) * interval;
  }
}

export function createRoutines({ file, projectFor, write, notify, log, now = Date.now }) {
  let routines = [];
  if (fs.existsSync(file)) {
    try {
      routines = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Array.isArray(routines) || routines.some((row) => row?.kind !== "routine" ||
          ![3600, 86400, WEEK].includes(row.intervalSec) || !Number.isSafeInteger(row.nextRunAt) ||
          !row.workspaceId || !row.target || !row.name)) throw new Error("Invalid schedule");
    } catch {
      // Leave the file untouched and keep unrelated agents and checks running.
      const message = "Could not load routines.json. Scheduling stopped. Repair this file and restart the home.";
      log(message);
      const unavailable = () => { throw new Error(message); };
      return { list: unavailable, handle: unavailable, tick() {} };
    }
  }
  function save(row, remove = false) {
    const next = [...routines];
    const index = next.findIndex((r) => r.id === row.id);
    if (index < 0) next.unshift(row);
    else if (remove) next.splice(index, 1);
    else next[index] = row;
    write(file, next);
    routines = next;
    return row;
  }

  function create(params) {
    const workspaceId = text(params.workspaceId, 160, "Project");
    if (!projectFor?.(workspaceId)) throw new Error("Choose a project on this machine");
    const { intervalSec, nextRunAt } = params;
    if (![3600, 86400, WEEK].includes(intervalSec)) throw new Error("Choose hourly, daily or weekly");
    const createdAt = now();
    if (!Number.isSafeInteger(nextRunAt) || nextRunAt <= createdAt || nextRunAt > createdAt + WEEK * 1000) {
      throw new Error("Choose a start time within the next seven days");
    }
    return save({
      id: 'routine_' + randomUUID(), kind: "routine", workspaceId,
      name: text(params.name, 140, "Name").replace(/\s+/g, " "),
      target: text(params.target, 4000, "Goal"), intervalSec, nextRunAt, createdAt,
      enabled: true, status: "scheduled", lastCheckedAt: null, lastRunId: null, lastOutput: null,
      urgent: params.urgent === true,
    });
  }

  function fail(row, message) {
    const next = save({ ...row, status: "failing", lastOutput: message });
    notify(next, { title: next.name, body: message, subtitle: "Routine", level: next.urgent ? "urgent" : "warning" });
    return next;
  }

  function launch(routine, time) {
    if (routine.requestId) throw new Error("This routine is waiting for its launch receipt");
    const row = { ...routine, lastCheckedAt: time };
    advance(row, time);
    const project = projectFor(row.workspaceId);
    if (!project?.ready) return fail(row, "The project is unavailable. Open it on this machine.");
    if (row.lastRunId && project.busy(row.lastRunId)) {
      return save({ ...row, status: "skipped", lastOutput: "Previous agent still active. Skipped this run." });
    }
    // Claim the slot before touching the inbox. After a restart only observe
    // this request's receipt, even if the home stopped during dispatch.
    const requestId = randomUUID();
    const queued = save({ ...row, requestId, status: "queued", lastOutput: "Waiting for the dashboard" });
    try {
      queueSteer(project.dir, {
        kind: "routine", taskId: "conductor", requestId,
        instruction: [row.name, "", row.target, "",
          "This is one scheduled run. Stay within the goal and project policy. Ask before irreversible actions. Verify the outcome and report findings or blockers in this chat."].join("\n"),
      });
    } catch {
      return fail(row, "Could not queue this routine on the project dashboard.");
    }
    return queued;
  }

  function reconcile(routine, time) {
    const { requestId, ...row } = routine;
    const project = projectFor(row.workspaceId);
    const receipt = project && readSteerReceipt(project.dir, requestId);
    if (!receipt) {
      if (time - row.lastCheckedAt >= 120_000 && row.status === "queued") {
        // Never start another agent over an unknown result.
        fail({ ...routine, enabled: false }, "Launch unconfirmed. Paused until the dashboard responds.");
      }
      return;
    }
    if (receipt.status !== "delivered" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(receipt.run ?? "")) {
      fail(row, "The dashboard did not start an agent. Check the project and model in Rudder.");
      return;
    }
    save({ ...row, status: row.enabled ? "delivered" : "paused", lastRunId: receipt.run, lastOutput: "Agent started" });
  }

  function tick(slots) {
    const time = now();
    for (const row of routines) {
      if (row.requestId) reconcile(row, time);
    }
    for (const row of routines) {
      if (row.status === "queued") slots--;
    }
    for (const row of routines) {
      if (slots <= 0) break;
      if (row.enabled && !row.requestId && row.nextRunAt <= time && !projectFor(row.workspaceId)?.starting) {
        launch(row, time);
        slots--;
      }
    }
  }

  function handle(action, params) {
    if (action === "create") return { monitor: create(params) };
    const row = routines.find((r) => r.id === params.id);
    if (!row) throw new Error("Routine not found");
    if (action === "delete") {
      save(row, true);
      return { deleted: true };
    }
    if (action === "runNow") return { monitor: launch(row, now()) };
    if (action === "toggle" && typeof params.enabled === "boolean") {
      if (params.enabled && row.requestId) throw new Error("Waiting for a launch receipt");
      const next = { ...row, enabled: params.enabled, status: row.requestId ? row.status : params.enabled ? "scheduled" : "paused" };
      if (next.enabled) advance(next, now());
      return { monitor: save(next) };
    }
    throw new Error("Unknown routine action");
  }

  return { list: () => routines, handle, tick };
}
