// Agent Hub sidecar for GitHub Copilot sessions (user-scope extension).
//
// Loads into every session. It reports what the session is doing to the local
// Agent Hub (http://127.0.0.1, see ~/.agent-hub/hub.json), delivers messages the
// user explicitly sent from the dashboard to this exact session, and starts the
// hub when it is down.
//
// Safety rules:
// - No tools, hooks, permission handlers or user-input handlers are registered.
// - session.send() runs only for an outbox message addressed to this sessionId,
//   at most once per message id. Nothing is sent in reaction to events.
// - The hub's scheduled triggers for Atlas (kind "trigger") are sent as automation
//   turns, source "automation-agent-hub": they carry no human authority and never
//   count as the user's prompts. No other source can be requested.
// - Dashboard answers resolve only the exact pending question, form or plan the
//   user answered, once, through the runtime's own UI methods. Permission
//   requests are never answered from here. No decisionContext is claimed.
// - Every network call has a short timeout; failures are swallowed and retried
//   with backoff. Nothing is ever written to stdout (it carries JSON-RPC).
// - Kill switch: if ~/.agent-hub/disabled exists the sidecar stays inert and
//   never starts the hub. Uninstall: delete ~/.copilot/extensions/agent-hub.
// - Since 0.8, when the Agent Hub app is set up (`npm run setup`), the sidecar
//   starts the hub through the app's start task: Task Scheduler runs it outside
//   this session, so the hub doesn't stop when this session does.
import { joinSession } from "@github/copilot-sdk/extension";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = "0.8.0";
const TRIGGER_SOURCE = "automation-agent-hub";
const HOME = process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub");
const FILES = {
  token: path.join(HOME, "token"),
  hub: path.join(HOME, "hub.json"),
  launch: path.join(HOME, "launch.json"),
  lock: path.join(HOME, "autostart.lock"),
  hubLog: path.join(HOME, "hub.log"),
  // Used when hub.log is locked, e.g. by a shell that redirected a manually started hub into it.
  hubLogFallback: path.join(HOME, "hub.autostart.log"),
  disabled: path.join(HOME, "disabled"),
  log: path.join(HOME, "extension.log"),
};
const FORWARD = new Set([
  "session.start", "session.resume", "session.title_changed", "session.mode_changed", "session.model_change",
  "user.message", "assistant.turn_start", "assistant.intent", "assistant.message", "assistant.turn_end",
  "assistant.usage", "session.usage_record",
  "tool.execution_start", "tool.execution_complete",
  "subagent.started", "subagent.completed", "subagent.failed",
  "permission.requested", "permission.completed",
  "user_input.requested", "user_input.completed",
  "elicitation.requested", "elicitation.completed",
  "exit_plan_mode.requested", "exit_plan_mode.completed",
  "session.idle", "session.task_complete", "session.autopilot_stopped", "session.error", "abort", "session.shutdown",
]);
const MAX_QUEUE = 1000;
const BATCH = 200;
const POLL_WAIT_MS = 25_000;
// State transitions worth sending right away (the extension can be killed without warning).
const URGENT = new Set([
  "session.idle", "session.shutdown", "session.task_complete", "session.error", "abort", "session.title_changed",
  "permission.requested", "user_input.requested", "elicitation.requested", "exit_plan_mode.requested",
  "permission.completed", "user_input.completed", "elicitation.completed", "exit_plan_mode.completed",
]);
// Tool calls whose results link work together: new sessions (handoffs) and pull requests; and how the user answered a
// question or plan (0.7: the hub's jury compares it with its votes, and only its start is sent).
const TRACKED_TOOLS = new Set(["create_session", "create_pull_request", "ask_user", "exit_plan_mode"]);
const startedAt = new Date().toISOString();
let sessionId = "unknown";

function log(message) {
  try {
    if (!fs.existsSync(HOME)) return;
    try {
      if (fs.statSync(FILES.log).size > 1_000_000) fs.truncateSync(FILES.log, 0);
    } catch {}
    fs.appendFileSync(FILES.log, `${new Date().toISOString()} pid=${process.pid} session=${sessionId} ${message}\n`);
  } catch {}
}

process.on("uncaughtException", (err) => log(`uncaughtException: ${err?.stack || err}`));
process.on("unhandledRejection", (err) => log(`unhandledRejection: ${err?.stack || err}`));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));
const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);

function cut(value, max) {
  if (value == null) return undefined;
  const s = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

let disabledCache = { at: 0, value: false };
function isDisabled() {
  const now = Date.now();
  if (now - disabledCache.at > 5000) {
    let value;
    try {
      value = fs.existsSync(FILES.disabled);
    } catch {
      value = true;
    }
    if (value !== disabledCache.value) log(value ? "kill switch on: inert" : "kill switch off: active");
    disabledCache = { at: now, value };
  }
  return disabledCache.value;
}

function readLaunch() {
  try {
    const launch = JSON.parse(fs.readFileSync(FILES.launch, "utf8"));
    return launch && typeof launch === "object" ? launch : null;
  } catch {
    return null;
  }
}

let hubCache = { at: 0, value: null };
function hubInfo() {
  const now = Date.now();
  if (now - hubCache.at < 3000) return hubCache.value;
  let value = null;
  try {
    const token = fs.readFileSync(FILES.token, "utf8").trim();
    let port = null;
    try {
      port = Number(JSON.parse(fs.readFileSync(FILES.hub, "utf8")).port);
    } catch {
      port = Number(readLaunch()?.port);
    }
    if (token && Number.isInteger(port) && port > 0 && port < 65536) value = { base: `http://127.0.0.1:${port}`, token };
  } catch {}
  hubCache = { at: now, value };
  return value;
}

function headers(hub) {
  return { Authorization: `Bearer ${hub.token}`, "Content-Type": "application/json" };
}

// ---------- hub autostart ----------

let lastAutostartAt = 0;
let autostarting = false;
const bootAt = Date.now();
const AUTOSTART_GAP_MS = 20_000; // per sidecar, after it started the hub
const AUTOSTART_RETRY_MS = 5_000; // after an attempt that started nothing
// The runtime runs each extension in its own Windows job and kills the whole job (hub included) when it stops
// the extension. Short-lived helper sessions would make poor hosts, so only sidecars that have been up a while
// start the hub, and others take over at once when the host's process is gone.
const AUTOSTART_MIN_UPTIME_MS = 20_000;
const LOCK_STALE_MS = 10_000;
// The app's start task (`npm run setup`, see app/launch.mjs and hub/winapp.mjs): its name as setup makes it, and how
// long after asking Task Scheduler to run it the sidecar starts the hub itself instead, if the hub is still down.
const TASK_NAME_RE = /^[\w .()-]{1,120}$/;
const SCHTASKS = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
const TASK_RETRY_MS = 2 * 60_000;
let taskRunAt = 0;

/** The app's start task named in launch.json, on Windows; null without one. */
function startTask(launch) {
  const name = launch?.app?.tasks?.start;
  return process.platform === "win32" && typeof name === "string" && TASK_NAME_RE.test(name) ? name : null;
}

/** Asks Task Scheduler to run the start task now; resolves whether it took it. */
function runStartTask(name) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(SCHTASKS, ["/Run", "/TN", name], { windowsHide: true, stdio: "ignore" });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      resolve(false);
    }, 10_000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

const isConnectionError = (err) => {
  const code = err?.cause?.code || err?.code;
  return code === "ECONNREFUSED" || code === "ECONNRESET" || /fetch failed/i.test(String(err?.message || ""));
};

function openHubLog() {
  for (const file of [FILES.hubLog, FILES.hubLogFallback]) {
    try {
      return fs.openSync(file, "a");
    } catch {}
  }
  return null;
}

/** True while another sidecar holds a fresh autostart lock and is still running. */
function lockHeld() {
  try {
    if (Date.now() - fs.statSync(FILES.lock).mtimeMs >= LOCK_STALE_MS) return false;
    const pid = Number(fs.readFileSync(FILES.lock, "utf8").trim());
    // A fresh lock without a pid is being written right now: treat it as held.
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Takes the autostart lock, or returns null if another sidecar has it. Only one sidecar wins a stale lock. */
function acquireLock() {
  try {
    return fs.openSync(FILES.lock, "wx");
  } catch (err) {
    if (err?.code !== "EEXIST") return null;
  }
  if (lockHeld()) return null;
  // Rename is atomic: of several sidecars replacing the same stale lock, only one moves it aside.
  const aside = `${FILES.lock}.${process.pid}`;
  try {
    fs.renameSync(FILES.lock, aside);
  } catch {
    return null;
  }
  fs.rmSync(aside, { force: true });
  try {
    return fs.openSync(FILES.lock, "wx");
  } catch {
    return null;
  }
}

/** Keeps the lock while the new hub starts, then removes it so the next outage starts without one. */
async function releaseLockWhenUp() {
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    const hub = hubInfo();
    if (!hub) continue;
    try {
      const res = await fetch(`${hub.base}/healthz`, { signal: AbortSignal.timeout(500) });
      await res.body?.cancel?.();
      if (res.ok) break;
    } catch {}
  }
  try {
    if (fs.readFileSync(FILES.lock, "utf8").trim() === String(process.pid)) fs.rmSync(FILES.lock, { force: true });
  } catch {}
}

/**
 * Starts the hub when it is unreachable. launch.json is written by the install script (and `npm run setup`). With the
 * app set up, Task Scheduler starts it through the app's start task; otherwise, or when that didn't bring it up, it
 * starts detached from here. A lock file keeps concurrent sessions from racing (the app's launcher takes it too), and
 * the hub itself refuses to start twice because only one process can bind its port.
 */
async function ensureHub(reason) {
  if (autostarting || isDisabled() || Date.now() - lastAutostartAt < AUTOSTART_GAP_MS) return;
  if (Date.now() - bootAt < AUTOSTART_MIN_UPTIME_MS) return;
  const launch = readLaunch();
  if (!launch || launch.autostart === false) return;
  const node = String(launch.node || "");
  const script = String(launch.script || "");
  if (!path.isAbsolute(node) || !path.isAbsolute(script) || path.basename(script) !== "server.mjs") return;
  if (!fs.existsSync(node) || !fs.existsSync(script)) return;
  autostarting = true;
  lastAutostartAt = Date.now();
  let lockFd = null;
  let started = false;
  try {
    const hub = hubInfo();
    if (hub) {
      try {
        const res = await fetch(`${hub.base}/healthz`, { signal: AbortSignal.timeout(1500) });
        await res.body?.cancel?.();
        if (res.ok) return;
      } catch {}
    }
    const task = startTask(launch);
    if (task && Date.now() - taskRunAt >= TASK_RETRY_MS) {
      // Another starter is at it already.
      if (lockHeld()) return;
      taskRunAt = Date.now();
      if (await runStartTask(task)) {
        started = true;
        log(`asked Task Scheduler to start the hub ("${task}") because ${reason}`);
        return;
      }
      log(`Task Scheduler didn't run "${task}": starting the hub from here`);
    }
    lockFd = acquireLock();
    if (lockFd === null) return;
    fs.writeSync(lockFd, String(process.pid));
    const out = openHubLog();
    try {
      const child = spawn(node, [script], {
        cwd: path.dirname(path.dirname(script)),
        detached: true,
        windowsHide: true,
        stdio: ["ignore", out ?? "ignore", out ?? "ignore"],
        env: { ...process.env, AGENT_HUB_AUTOSTARTED: "1" },
      });
      child.on("error", (err) => log(`autostart spawn failed: ${err?.message || err}`));
      child.unref();
      started = true;
      log(`started the hub (pid ${child.pid}) because ${reason}`);
    } finally {
      if (out !== null) fs.closeSync(out);
    }
  } catch (err) {
    log(`autostart failed: ${err?.message || err}`);
  } finally {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {}
      // After a start, keep the lock until the hub answers so other sidecars don't start a second copy.
      // If nothing was started, release it now so this or another session can retry soon.
      if (started) releaseLockWhenUp().catch(() => {});
      else fs.rmSync(FILES.lock, { force: true });
    }
    if (!started) lastAutostartAt = Date.now() - AUTOSTART_GAP_MS + AUTOSTART_RETRY_MS;
    autostarting = false;
  }
}

const session = await joinSession();
sessionId = session.sessionId;
// The runtime process that loaded this extension. The hub uses it to tell a live session from a sidecar that
// outlived its runtime.
const runtimePid = Number.isInteger(process.ppid) && process.ppid > 4 ? process.ppid : null;
const sidecar = { pid: process.pid, ppid: runtimePid ?? undefined, version: VERSION, startedAt };

// When the app unloads a session without stopping its extensions, this process would otherwise keep polling the
// hub for a session it can no longer reach. Exit once the runtime is gone.
if (runtimePid) {
  setInterval(() => {
    try {
      process.kill(runtimePid, 0);
    } catch (err) {
      if (err?.code !== "ESRCH") return;
      log(`runtime ${runtimePid} is gone; exiting`);
      process.exit(0);
    }
  }, 10_000).unref?.();
}

// ---------- event forwarding ----------

const PERMISSION_FIELDS = ["kind", "fullCommandText", "intention", "fileName", "path", "url", "serverName", "toolName", "toolTitle", "extensionName", "workflowName", "subject", "fact"];
const ARG_FIELDS = ["description", "intent", "question", "summary", "command", "path", "pattern", "query", "url", "prompt", "name", "operation", "title", "message"];
const trackedCalls = new Map();

function pick(obj, fields, max) {
  if (!obj || typeof obj !== "object") return undefined;
  const out = {};
  for (const f of fields) if (obj[f] != null && typeof obj[f] !== "object") out[f] = cut(obj[f], max);
  return out;
}

function smallJson(value, max) {
  if (!value || typeof value !== "object") return undefined;
  try {
    return JSON.stringify(value).length <= max ? value : undefined;
  } catch {
    return undefined;
  }
}

function resultText(d) {
  const r = d?.result;
  if (typeof r === "string") return r.slice(0, 4000);
  if (r && typeof r.content === "string") return r.content.slice(0, 4000);
  return "";
}

function slim(ev) {
  const d = ev.data && typeof ev.data === "object" ? ev.data : {};
  let data;
  switch (ev.type) {
    case "user.message":
      // source and agentMode tell the user's own prompts from kickoffs, automations and other agents (reducer isUserPrompt).
      // Up to 4000 characters (0.7): the hub's jury guard reads the prompt too.
      data = { content: cut(d.content, 4000), messageId: d.messageId, source: cut(d.source, 80), agentMode: cut(d.agentMode, 20), isAutopilotContinuation: d.isAutopilotContinuation };
      break;
    case "assistant.message":
      data = { content: cut(d.content, 4000), messageId: d.messageId, originatingMessageId: d.originatingMessageId };
      break;
    case "assistant.intent":
      data = { intent: cut(d.intent, 300) };
      break;
    case "assistant.turn_start":
      data = { turnId: d.turnId, model: d.model };
      break;
    case "assistant.usage":
      data = { model: d.model, inputTokens: d.inputTokens, outputTokens: d.outputTokens, apiCallId: d.apiCallId };
      break;
    case "session.usage_record": {
      const u = d.usage && typeof d.usage === "object" ? d.usage : {};
      data = { usage: { model: u.model, inputTokens: u.inputTokens, outputTokens: u.outputTokens, apiCallId: u.apiCallId } };
      break;
    }
    case "tool.execution_start":
      if (TRACKED_TOOLS.has(d.toolName) && d.toolCallId) {
        trackedCalls.set(d.toolCallId, d.toolName);
        if (trackedCalls.size > 50) trackedCalls.delete(trackedCalls.keys().next().value);
      }
      data = {
        toolCallId: d.toolCallId,
        toolName: d.toolName,
        toolTitle: d.toolTitle,
        mcpServerName: cut(d.mcpServerName, 60),
        mcpToolName: cut(d.mcpToolName, 80),
        arguments: typeof d.arguments === "string" ? cut(d.arguments, 200) : pick(d.arguments, ARG_FIELDS, 200),
      };
      break;
    case "tool.execution_complete": {
      data = { toolCallId: d.toolCallId, success: d.success, error: d.error ? { message: cut(d.error.message ?? d.error, 300) } : undefined };
      const tracked = trackedCalls.get(d.toolCallId);
      if (tracked) {
        trackedCalls.delete(d.toolCallId);
        const text = resultText(d);
        if (tracked === "create_session") data.createdSessionId = text.match(/\(id: ([0-9a-f-]{36})\)/i)?.[1];
        if (tracked === "create_pull_request") data.prUrl = text.match(/https?:\/\/[^\s)"'<>\]]+?\/(?:pull|pullrequest)\/\d+/)?.[0];
        if (tracked === "ask_user" || tracked === "exit_plan_mode") {
          data.decisionHead = text.slice(0, 600);
          if (typeof d.result?.detailedContent === "string") data.decisionDetail = d.result.detailedContent.slice(0, 200);
        }
      }
      break;
    }
    case "permission.requested":
      data = { requestId: d.requestId, resolvedByHook: d.resolvedByHook, permissionRequest: pick(d.permissionRequest, PERMISSION_FIELDS, 300) };
      break;
    case "user_input.requested":
      data = {
        requestId: d.requestId,
        toolCallId: d.toolCallId,
        question: cut(d.question, 2000),
        choices: Array.isArray(d.choices) ? d.choices.slice(0, 12).map((c) => cut(c, 300)) : undefined,
        allowFreeform: d.allowFreeform,
      };
      break;
    case "elicitation.requested":
      data = {
        requestId: d.requestId,
        toolCallId: d.toolCallId,
        message: cut(d.message, 2000),
        mode: d.mode,
        elicitationSource: cut(d.elicitationSource, 80),
        requestedSchema: smallJson(d.requestedSchema, 12_000),
        url: cut(d.url, 500),
      };
      break;
    case "exit_plan_mode.requested":
      data = {
        requestId: d.requestId,
        summary: cut(d.summary, 2000),
        planContent: cut(d.planContent, 20_000),
        actions: Array.isArray(d.actions) ? d.actions.slice(0, 6) : undefined,
        recommendedAction: d.recommendedAction,
      };
      break;
    case "permission.completed":
      data = { requestId: d.requestId };
      break;
    // How the user settled it (0.7), for the hub's jury; it stays on this machine, in hub.db.
    case "user_input.completed":
      data = { requestId: d.requestId, answer: cut(d.answer, 500), wasFreeform: d.wasFreeform };
      break;
    case "elicitation.completed":
      data = { requestId: d.requestId, action: cut(d.action, 20), content: smallJson(d.content, 4000) };
      break;
    case "exit_plan_mode.completed":
      data = { requestId: d.requestId, approved: d.approved, selectedAction: cut(d.selectedAction, 40), feedback: cut(d.feedback, 300) };
      break;
    case "subagent.started":
    case "subagent.completed":
    case "subagent.failed":
      data = { toolCallId: d.toolCallId, agentName: cut(d.agentName, 80), agentDisplayName: cut(d.agentDisplayName, 80), error: cut(d.error, 300), cancelled: d.cancelled === true || undefined };
      break;
    case "session.start":
    case "session.resume":
      data = { context: pick(d.context, ["cwd", "branch", "repository", "gitRoot"], 300), selectedModel: d.selectedModel };
      break;
    case "session.title_changed":
      data = { title: cut(d.title, 200) };
      break;
    case "session.mode_changed":
      data = { newMode: d.newMode };
      break;
    case "session.model_change":
      data = { newModel: d.newModel };
      break;
    case "session.idle":
      data = { aborted: d.aborted, mode: d.mode };
      break;
    case "session.task_complete":
      data = { summary: cut(d.summary, 4000), success: d.success, outcome: cut(d.outcome, 40) };
      break;
    case "session.autopilot_stopped":
      data = { reason: cut(d.reason, 80) };
      break;
    case "session.error":
      data = { errorType: cut(d.errorType, 60), message: cut(d.message, 500) };
      break;
    case "abort":
      data = { reason: cut(d.reason, 80) };
      break;
    case "session.shutdown":
      data = { shutdownType: cut(d.shutdownType, 40), errorReason: cut(d.errorReason, 300) };
      break;
    default:
      data = {};
  }
  return { id: ev.id, type: ev.type, timestamp: ev.timestamp, agentId: ev.agentId, data };
}

let queue = [];
let flushTimer = null;
let flushDue = 0;
let flushing = false;
let ingestBackoff = 0;
let nextIngestAt = 0;
let hubWasUp = null;

function enqueue(ev, delay = 400) {
  queue.push(ev);
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  scheduleFlush(delay);
}

function scheduleFlush(delay) {
  const due = Date.now() + Math.max(0, delay);
  if (flushTimer && flushDue <= due) return;
  if (flushTimer) clearTimeout(flushTimer);
  flushDue = due;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush().catch((err) => log(`flush: ${err?.message || err}`));
  }, Math.max(0, delay));
}

function hubState(up, detail, err) {
  if (!up && isConnectionError(err)) ensureHub(`it was unreachable (${detail})`).catch(() => {});
  if (hubWasUp === up) return;
  const wasDown = hubWasUp === false;
  hubWasUp = up;
  log(up ? "hub reachable" : `hub unreachable: ${detail}`);
  if (up && wasDown) refreshSnapshot();
}

async function flush() {
  if (flushing || !queue.length) return;
  if (isDisabled()) {
    queue = [];
    return;
  }
  const wait = nextIngestAt - Date.now();
  if (wait > 0) return scheduleFlush(wait);
  const hub = hubInfo();
  if (!hub) {
    ingestBackoff = Math.min(Math.max(ingestBackoff * 2, 5000), 60_000);
    nextIngestAt = Date.now() + jitter(ingestBackoff);
    ensureHub("no hub.json was found").catch(() => {});
    return scheduleFlush(ingestBackoff);
  }
  flushing = true;
  const batch = queue.splice(0, BATCH);
  try {
    const res = await fetch(`${hub.base}/api/ingest`, {
      method: "POST",
      headers: headers(hub),
      body: JSON.stringify({ sessionId, sidecar, events: batch }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      await res.body?.cancel?.();
      if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) {
        // Retrying a rejected batch cannot succeed; drop it instead of looping.
        log(`ingest rejected with HTTP ${res.status}; dropped ${batch.length} events`);
        ingestBackoff = 0;
        nextIngestAt = 0;
        return;
      }
      throw new Error(`HTTP ${res.status}`);
    }
    await res.body?.cancel?.();
    ingestBackoff = 0;
    nextIngestAt = 0;
    hubState(true);
  } catch (err) {
    queue = batch.concat(queue).slice(-MAX_QUEUE);
    ingestBackoff = Math.min(Math.max(ingestBackoff * 2, 2000), 60_000);
    nextIngestAt = Date.now() + jitter(ingestBackoff);
    hubState(false, err?.message || String(err), err);
  } finally {
    flushing = false;
    if (queue.length) scheduleFlush(Math.max(50, nextIngestAt - Date.now()));
  }
}

let todosTimer = null;
function scheduleTodos() {
  if (todosTimer) return;
  todosTimer = setTimeout(() => {
    todosTimer = null;
    pushTodos();
  }, 600);
}

async function pushTodos() {
  if (isDisabled()) return;
  try {
    const result = await withTimeout(session.rpc.plan.readSqlTodosWithDependencies(), 4000);
    const rows = Array.isArray(result?.rows)
      ? result.rows.slice(0, 200).map((t) => ({ id: cut(t.id, 80), title: cut(t.title, 160), status: cut(t.status, 20) }))
      : [];
    enqueue({ type: "agenthub.todos", timestamp: new Date().toISOString(), data: { rows } });
  } catch (err) {
    log(`todos: ${err?.message || err}`);
  }
}

let lastPendingJson = null;
let pendingTimer = null;
function schedulePending(delay = 300) {
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    pushPending();
  }, delay);
}

/** Sends the runtime's list of open questions, forms and plans (with their request ids) when it changes. */
async function pushPending() {
  if (isDisabled()) return;
  let snap;
  try {
    snap = await withTimeout(session.rpc.ui.snapshot(), 4000);
  } catch {
    return;
  }
  const data = {
    userInput: (snap?.pendingUserInputRequests || []).slice(0, 20).map((p) => ({
      requestId: p.requestId,
      question: cut(p.request?.question, 2000),
      choices: Array.isArray(p.request?.choices) ? p.request.choices.slice(0, 12).map((c) => cut(c, 300)) : undefined,
      allowFreeform: p.request?.allowFreeform,
    })),
    elicitation: (snap?.pendingElicitationRequests || []).slice(0, 20).map((p) => ({
      requestId: p.requestId,
      message: cut(p.request?.message, 2000),
      mode: p.request?.mode,
      requestedSchema: smallJson(p.request?.requestedSchema, 12_000),
      url: cut(p.request?.url, 500),
      elicitationSource: cut(p.elicitationSource, 80),
    })),
    plans: (snap?.pendingExitPlanModeRequests || []).slice(0, 5).map((p) => ({
      requestId: p.requestId,
      summary: cut(p.request?.summary, 2000),
      planContent: cut(p.request?.planContent, 20_000),
      actions: Array.isArray(p.request?.actions) ? p.request.actions.slice(0, 6) : undefined,
      recommendedAction: p.request?.recommendedAction,
    })),
  };
  const json = JSON.stringify(data);
  if (json === lastPendingJson) return;
  lastPendingJson = json;
  enqueue({ type: "agenthub.pending", timestamp: new Date().toISOString(), data }, 0);
}

function readWorkspaceYaml() {
  const out = {};
  try {
    if (!session.workspacePath) return out;
    const text = fs.readFileSync(path.join(session.workspacePath, "workspace.yaml"), "utf8");
    const keys = { cwd: "cwd", branch: "branch", name: "name", summary: "summary", client_name: "client", git_root: "gitRoot" };
    for (const [key, field] of Object.entries(keys)) {
      const m = text.match(new RegExp(`^${key}:[ \\t]*(.+)$`, "m"));
      if (m) out[field] = cut(m[1].trim().replace(/^['"]|['"]$/g, ""), 300);
    }
  } catch {}
  return out;
}

async function pushMeta() {
  if (isDisabled()) return;
  const meta = { cwd: process.cwd(), workspacePath: session.workspacePath, sidecarVersion: VERSION, ...readWorkspaceYaml() };
  try {
    const name = await withTimeout(session.rpc.name.get(), 3000);
    const title = typeof name === "string" ? name : name?.name;
    if (title) meta.title = cut(title, 200);
  } catch {}
  enqueue({ type: "agenthub.meta", timestamp: new Date().toISOString(), data: meta });
}

function refreshSnapshot() {
  lastPendingJson = null;
  pushMeta().catch(() => {});
  pushTodos().catch(() => {});
  pushPending().catch(() => {});
}

const PENDING_EVENTS = new Set([
  "user_input.requested", "user_input.completed", "elicitation.requested", "elicitation.completed",
  "exit_plan_mode.requested", "exit_plan_mode.completed", "session.idle",
]);

session.on((ev) => {
  try {
    if (!ev || typeof ev.type !== "string") return;
    if (ev.type === "session.todos_changed") return scheduleTodos();
    if (!FORWARD.has(ev.type) || isDisabled()) return;
    enqueue(slim(ev), URGENT.has(ev.type) ? 0 : 400);
    if (PENDING_EVENTS.has(ev.type)) schedulePending();
  } catch (err) {
    log(`event ${ev?.type}: ${err?.message || err}`);
  }
});

// ---------- dashboard -> session delivery ----------

const handled = new Set();

async function ack(hub, messageId, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${hub.base}/api/outbox/${encodeURIComponent(messageId)}/ack`, {
        method: "POST",
        headers: headers(hub),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(4000),
      });
      await res.body?.cancel?.();
      if (res.ok || res.status === 404 || res.status === 400) return;
    } catch {}
    await sleep(1000 * 2 ** attempt);
  }
  log(`ack ${messageId} (${body.phase}) gave up`);
}

/**
 * What the hub's jury judged must be the runtime's own request (0.7): the hub sends a fingerprint of the request's
 * text and choices (a plan's summary and content, a form's message and the values it sends), made from the same cut
 * values this sidecar reported, and the answer goes only if the runtime's request still matches. Anything that
 * reached the hub's copy without reaching the runtime (a forged snapshot) doesn't match.
 */
function printOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
function formDefaults(schema) {
  const out = {};
  for (const [k, p] of Object.entries(schema?.properties && typeof schema.properties === "object" ? schema.properties : {})) {
    if (p && typeof p === "object" && p.default !== undefined) out[k] = p.default;
  }
  return out;
}
async function checkJudged(kind, requestId, response, print) {
  const snap = await withTimeout(session.rpc.ui.snapshot(), 4000);
  const list = kind === "question" ? snap?.pendingUserInputRequests : kind === "elicitation" ? snap?.pendingElicitationRequests : kind === "plan" ? snap?.pendingExitPlanModeRequests : null;
  const r = (Array.isArray(list) ? list : []).find((p) => p?.requestId === requestId)?.request;
  if (!r) throw new Error("This request is no longer pending.");
  const parts = kind === "question" ? [cut(r.question, 2000) || "Question", Array.isArray(r.choices) ? r.choices.slice(0, 12).map((c) => cut(String(c), 300)) : null]
    : kind === "plan" ? [cut(r.summary, 2000) || "Plan ready for approval", typeof r.planContent === "string" ? cut(r.planContent, 20_000) : null]
    : [cut(r.message, 2000) || "Input requested", smallJson(r.requestedSchema, 12_000) ?? null, response.action === "accept" ? formDefaults(r.requestedSchema) : null];
  if (printOf(parts) !== print) throw new Error("The runtime's request isn't the one the hub's jury judged, so it wasn't answered.");
  // A question's answer is one of its own choices, never words of the hub's.
  if (kind === "question" && !(Array.isArray(r.choices) && r.choices.some((c) => cut(String(c), 300) === response.answer))) {
    throw new Error("The jury's answer isn't one of the request's choices, so it wasn't sent.");
  }
}

/** Resolves one pending question, form or plan with the user's dashboard answer. Never permissions. */
async function answer(payload) {
  const { requestId, kind, judged } = payload || {};
  // A jury or Do it answer (0.7) comes under its own key, with what the jury judged: it goes only if the runtime's
  // request still matches. A sidecar before 0.7 finds no `response` in it and refuses it.
  const fromJury = !!payload && Object.hasOwn(payload, "judgedResponse");
  const response = fromJury ? payload.judgedResponse : payload?.response;
  if (typeof requestId !== "string" || !requestId || !response || typeof response !== "object") throw new Error("malformed answer");
  if (fromJury && typeof judged !== "string") throw new Error("malformed answer");
  if (typeof judged === "string") await checkJudged(kind, requestId, response, judged);
  let result;
  if (kind === "question") {
    if (typeof response.answer !== "string") throw new Error("malformed answer");
    result = await session.rpc.ui.handlePendingUserInput({ requestId, response: { answer: response.answer, wasFreeform: response.wasFreeform === true } });
  } else if (kind === "elicitation") {
    if (!["accept", "decline", "cancel"].includes(response.action)) throw new Error("malformed answer");
    const r = { action: response.action };
    if (response.action === "accept") r.content = response.content && typeof response.content === "object" ? response.content : {};
    result = await session.rpc.ui.handlePendingElicitation({ requestId, result: r });
  } else if (kind === "plan") {
    if (typeof response.approved !== "boolean") throw new Error("malformed answer");
    const r = { approved: response.approved };
    if (typeof response.selectedAction === "string") r.selectedAction = response.selectedAction;
    if (typeof response.feedback === "string" && response.feedback) r.feedback = response.feedback;
    result = await session.rpc.ui.handlePendingExitPlanMode({ requestId, response: r });
  } else {
    throw new Error(`answers of kind "${kind}" are not delivered from the dashboard`);
  }
  if (!result?.success) throw new Error("This request was already answered or is no longer pending.");
  schedulePending(0);
}

async function deliver(hub, m) {
  if (!m || typeof m.id !== "string" || handled.has(m.id)) return;
  handled.add(m.id);
  if (m.sessionId !== sessionId) return ack(hub, m.id, { phase: "failed", error: "message addressed to another session" });
  if (isDisabled()) return ack(hub, m.id, { phase: "failed", error: "sidecar kill switch is on" });
  try {
    if (m.kind === "prompt") {
      if (typeof m.text !== "string" || !m.text.trim()) throw new Error("empty message");
      const sentMessageId = await session.send({ prompt: m.text, mode: m.mode === "immediate" ? "immediate" : "enqueue" });
      log(`delivered ${m.id} (${m.mode}) as ${sentMessageId}`);
      await ack(hub, m.id, { phase: "accepted", sentMessageId: typeof sentMessageId === "string" ? sentMessageId : undefined });
    } else if (m.kind === "trigger") {
      // Atlas's schedule: always queued behind the current turn, always as an automation.
      if (typeof m.text !== "string" || !m.text.trim()) throw new Error("empty trigger");
      const sentMessageId = await session.send({ prompt: m.text, mode: "enqueue", source: TRIGGER_SOURCE });
      log(`delivered trigger ${m.id} as ${sentMessageId}`);
      await ack(hub, m.id, { phase: "accepted", sentMessageId: typeof sentMessageId === "string" ? sentMessageId : undefined });
    } else if (m.kind === "abort") {
      await session.abort();
      log(`aborted turn for ${m.id}`);
      await ack(hub, m.id, { phase: "delivered" });
    } else if (m.kind === "answer") {
      let payload;
      try {
        payload = JSON.parse(m.text);
      } catch {
        throw new Error("malformed answer");
      }
      // A judged answer checks the runtime's request first, which can take a few seconds of its own.
      await withTimeout(answer(payload), typeof payload?.judged === "string" ? 20_000 : 10_000);
      log(`answered ${payload.kind} ${payload.requestId} for ${m.id}`);
      await ack(hub, m.id, { phase: "delivered" });
    } else {
      throw new Error(`unknown message kind ${m.kind}`);
    }
  } catch (err) {
    log(`deliver ${m.id} failed: ${err?.message || err}`);
    await ack(hub, m.id, { phase: "failed", error: String(err?.message || err) });
  }
}

async function pollLoop() {
  let backoff = 0;
  for (;;) {
    try {
      if (isDisabled()) {
        await sleep(15_000);
        continue;
      }
      const hub = hubInfo();
      if (!hub) {
        backoff = Math.min(Math.max(backoff * 2, 5000), 60_000);
        ensureHub("no hub.json was found").catch(() => {});
        await sleep(jitter(backoff));
        continue;
      }
      const url = `${hub.base}/api/outbox/${encodeURIComponent(sessionId)}?wait=${POLL_WAIT_MS}&pid=${process.pid}${runtimePid ? `&ppid=${runtimePid}` : ""}`;
      const started = Date.now();
      // Messages are claimed with a POST (a read never takes them); a hub before 0.10 only knows the GET.
      let res = await fetch(url, { method: "POST", headers: headers(hub), body: "{}", signal: AbortSignal.timeout(POLL_WAIT_MS + 10_000) });
      if (res.status === 404 || res.status === 405) {
        await res.body?.cancel?.();
        res = await fetch(url, { headers: { Authorization: `Bearer ${hub.token}` }, signal: AbortSignal.timeout(POLL_WAIT_MS + 10_000) });
      }
      if (!res.ok) {
        await res.body?.cancel?.();
        throw new Error(`HTTP ${res.status}`);
      }
      const body = await res.json();
      backoff = 0;
      hubState(true);
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      for (const m of messages) await deliver(hub, m);
      if (!messages.length && Date.now() - started < 1000) await sleep(1000);
    } catch (err) {
      backoff = Math.min(Math.max(backoff * 2, 2000), 30_000);
      hubState(false, err?.message || String(err), err);
      await sleep(jitter(backoff));
    }
  }
}

log(`sidecar ${VERSION} joined (workspace ${session.workspacePath ?? "n/a"})`);
refreshSnapshot();
setInterval(refreshSnapshot, 5 * 60_000).unref?.();
setInterval(() => schedulePending(0), 60_000).unref?.();
pollLoop();
