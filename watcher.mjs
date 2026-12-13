// watcher.mjs — Windows queue watcher for codex-workbuddy-gateway.
//
// The gateway's built-in persistent service can get stuck in `wake_uncertain`
// on Windows because it reuses a long-lived trigger/CDP connection. This
// watcher is a lightweight replacement: every 10 seconds it checks the task
// queue, and when a task is queued for the bound WorkBuddy session and no
// listener is live, it wakes the session with a fresh trigger connection.
//
// Configuration (environment variables):
//   WORKBUDDY_SESSION_ID   WorkBuddy session to wake. If unset, read from
//                          data/persistent-service.json (sessionId field).
//   WORKBUDDY_CONFIG_DIR   WorkBuddy config directory (default: ~/.workbuddy).
//   WORKBUDDY_CLI_ELECTRON Path to WorkBuddy-app.exe. If unset, the gateway
//                          config default is used.
//   WORKBUDDY_CDP_PORT     Remote debugging port (default: 18491).
//
// Usage: node watcher.mjs   (run from the project directory, after build)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./dist/config.js";
import { createNativeDesktopTrigger } from "./dist/native-desktop-trigger.js";
import { DesktopQueue } from "./dist/desktop-queue.js";
import { TaskStore } from "./dist/task-store.js";

const projectDir = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(projectDir, "data", "service-logs", "watcher.log");

function resolveSessionId() {
  if (process.env.WORKBUDDY_SESSION_ID) return process.env.WORKBUDDY_SESSION_ID;
  try {
    const reg = JSON.parse(
      fs.readFileSync(path.join(projectDir, "data", "persistent-service.json"), "utf8"),
    );
    if (reg.sessionId) return reg.sessionId;
  } catch {}
  return null;
}

const SESSION_ID = resolveSessionId();
if (!SESSION_ID) {
  console.error(
    "watcher: no session id. Set WORKBUDDY_SESSION_ID or create data/persistent-service.json.",
  );
  process.exit(1);
}

function log(msg) {
  const line = new Date().toISOString() + " " + msg + "\n";
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, line, "utf8");
  } catch {}
  console.log(line.trim());
}

const config = loadConfig();
// loadConfig resolves relative paths against process.cwd(); pin them to the
// project directory so the watcher works from any launch directory.
config.dbFile = path.join(projectDir, "data", "tasks.sqlite");
config.runsDir = path.join(projectDir, "data", "runs");
config.workbuddyConfigDir =
  process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), ".workbuddy");
if (process.env.WORKBUDDY_CLI_ELECTRON) {
  config.cliElectronPath = process.env.WORKBUDDY_CLI_ELECTRON;
}
const cdpPort = Number(process.env.WORKBUDDY_CDP_PORT || 18491);

const store = new TaskStore(config.dbFile);
const seenWake = new Set();

async function tick() {
  try {
    const tasks = store.listTasks({ states: ["queued"], limit: 20 });
    const mine = tasks.filter((t) => t.sessionId === SESSION_ID && t.attemptId);
    if (mine.length === 0) return;
    // Only wake for the oldest queued task; skip if we already woke for it.
    const task = mine[0];
    if (seenWake.has(task.attemptId)) return;
    // Skip if a listener is already live for this session.
    const dq = new DesktopQueue(config);
    if (dq.listeners().some((l) => l.sessionId === SESSION_ID)) {
      seenWake.add(task.attemptId);
      return;
    }
    const wakeId = "wake-" + task.attemptId;
    log("waking " + SESSION_ID + " for attempt " + task.attemptId);
    const trigger = createNativeDesktopTrigger(config, { cdpPort });
    try {
      const state = await trigger.inspect(SESSION_ID);
      log("inspect: " + JSON.stringify(state));
      if (state.state !== "idle") {
        log("not idle, skip wake");
        return;
      }
      const prompt =
        "[CODEX_QUEUE_WAKE " +
        wakeId +
        "]\n" +
        new DesktopQueue(config).prepare(SESSION_ID, false, true).prompt;
      const res = await trigger.wakeIdle(SESSION_ID, wakeId, prompt);
      log("wake result: " + JSON.stringify(res));
      if (res && res.accepted) seenWake.add(task.attemptId);
    } catch (e) {
      log("wake ERR: " + (e && e.message ? e.message : String(e)));
    } finally {
      try {
        trigger.close();
      } catch {}
    }
  } catch (e) {
    log("tick ERR: " + (e && e.message ? e.message : String(e)));
  }
}

log("watcher started pid " + process.pid + " session " + SESSION_ID);
await tick();
setInterval(tick, 10000);
