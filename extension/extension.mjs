// Agent Hub sidecar for GitHub Copilot sessions (user-scope extension).
//
// Loads into every session. It reports what the session is doing to the local
// Agent Hub (http://127.0.0.1, see ~/.agent-hub/hub.json) and delivers messages
// that the user explicitly typed into the dashboard for this exact session.
//
// Safety rules:
// - No tools, hooks, permission handlers or user-input handlers are registered,
//   so it can never answer approvals or ask_user prompts on the user's behalf.
// - session.send() is only called for an outbox message addressed to this
//   sessionId, at most once per message id. Nothing is sent in reaction to events.
// - Every network call has a short timeout; failures are swallowed and retried
//   with backoff. Nothing is ever written to stdout (it carries JSON-RPC).
// - Kill switch: if ~/.agent-hub/disabled exists the sidecar stays inert.
//   Uninstall: delete ~/.copilot/extensions/agent-hub.
import { joinSession } from "@github/copilot-sdk/extension";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = "0.1.0";
const HOME = process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub");
const FILES = {
  token: path.join(HOME, "token"),
  hub: path.join(HOME, "hub.json"),
  disabled: path.join(HOME, "disabled"),
  log: path.join(HOME, "extension.log"),
};
const FORWARD = new Set([
  "session.start", "session.resume", "session.title_changed", "session.mode_changed", "session.model_change",
  "user.message", "assistant.turn_start", "assistant.intent", "assistant.message", "assistant.turn_end", "assistant.usage",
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
]);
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

let hubCache = { at: 0, value: null };
function hubInfo() {
  const now = Date.now();
  if (now - hubCache.at < 3000) return hubCache.value;
  let value = null;
  try {
    const token = fs.readFileSync(FILES.token, "utf8").trim();
    const port = Number(JSON.parse(fs.readFileSync(FILES.hub, "utf8")).port);
    if (token && Number.isInteger(port) && port > 0 && port < 65536) value = { base: `http://127.0.0.1:${port}`, token };
  } catch {}
  hubCache = { at: now, value };
  return value;
}

function headers(hub) {
  return { Authorization: `Bearer ${hub.token}`, "Content-Type": "application/json" };
}

const session = await joinSession();
sessionId = session.sessionId;
const sidecar = { pid: process.pid, version: VERSION, startedAt };

// ---------- event forwarding ----------

const PERMISSION_FIELDS = ["kind", "fullCommandText", "intention", "fileName", "path", "url", "serverName", "toolName", "toolTitle", "extensionName", "workflowName", "subject", "fact"];
const ARG_FIELDS = ["description", "intent", "question", "summary", "command", "path", "pattern", "query", "url", "prompt", "name", "operation", "title", "message"];

function pick(obj, fields, max) {
  if (!obj || typeof obj !== "object") return undefined;
  const out = {};
  for (const f of fields) if (obj[f] != null && typeof obj[f] !== "object") out[f] = cut(obj[f], max);
  return out;
}

function slim(ev) {
  const d = ev.data && typeof ev.data === "object" ? ev.data : {};
  let data;
  switch (ev.type) {
    case "user.message":
      data = { content: cut(d.content, 400), messageId: d.messageId, source: cut(d.source, 60), isAutopilotContinuation: d.isAutopilotContinuation };
      break;
    case "assistant.message":
      data = { content: cut(d.content, 600), messageId: d.messageId };
      break;
    case "assistant.intent":
      data = { intent: cut(d.intent, 300) };
      break;
    case "assistant.turn_start":
      data = { turnId: d.turnId, model: d.model };
      break;
    case "assistant.usage":
      data = { model: d.model, inputTokens: d.inputTokens, outputTokens: d.outputTokens };
      break;
    case "tool.execution_start":
      data = {
        toolCallId: d.toolCallId,
        toolName: d.toolName,
        toolTitle: d.toolTitle,
        arguments: typeof d.arguments === "string" ? cut(d.arguments, 200) : pick(d.arguments, ARG_FIELDS, 200),
      };
      break;
    case "tool.execution_complete":
      data = { toolCallId: d.toolCallId, success: d.success, error: d.error ? { message: cut(d.error.message ?? d.error, 300) } : undefined };
      break;
    case "permission.requested":
      data = { requestId: d.requestId, resolvedByHook: d.resolvedByHook, permissionRequest: pick(d.permissionRequest, PERMISSION_FIELDS, 300) };
      break;
    case "user_input.requested":
      data = { requestId: d.requestId, question: cut(d.question, 800), choices: Array.isArray(d.choices) ? d.choices.slice(0, 8).map((c) => cut(c, 160)) : undefined };
      break;
    case "elicitation.requested":
      data = { requestId: d.requestId, message: cut(d.message, 800), mode: d.mode, elicitationSource: cut(d.elicitationSource, 80) };
      break;
    case "exit_plan_mode.requested":
      data = { requestId: d.requestId, summary: cut(d.summary, 800) };
      break;
    case "permission.completed":
    case "user_input.completed":
    case "elicitation.completed":
    case "exit_plan_mode.completed":
      data = { requestId: d.requestId };
      break;
    case "subagent.started":
    case "subagent.completed":
    case "subagent.failed":
      data = { toolCallId: d.toolCallId, agentName: cut(d.agentName, 80), agentDisplayName: cut(d.agentDisplayName, 80), error: cut(d.error, 300) };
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
      data = { summary: cut(d.summary, 800), success: d.success, outcome: cut(d.outcome, 40) };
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

function hubState(up, detail) {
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
    hubState(false, err?.message || String(err));
  } finally {
    flushing = false;
    if (queue.length) scheduleFlush(Math.max(50, nextIngestAt - Date.now()));
  }
}

const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);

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
  pushMeta().catch(() => {});
  pushTodos().catch(() => {});
}

session.on((ev) => {
  try {
    if (!ev || typeof ev.type !== "string") return;
    if (ev.type === "session.todos_changed") return scheduleTodos();
    if (!FORWARD.has(ev.type) || isDisabled()) return;
    enqueue(slim(ev), URGENT.has(ev.type) ? 0 : 400);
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
    } else if (m.kind === "abort") {
      await session.abort();
      log(`aborted turn for ${m.id}`);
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
        await sleep(jitter(backoff));
        continue;
      }
      const url = `${hub.base}/api/outbox/${encodeURIComponent(sessionId)}?wait=${POLL_WAIT_MS}&pid=${process.pid}`;
      const started = Date.now();
      const res = await fetch(url, { headers: { Authorization: `Bearer ${hub.token}` }, signal: AbortSignal.timeout(POLL_WAIT_MS + 10_000) });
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
      hubState(false, err?.message || String(err));
      await sleep(jitter(backoff));
    }
  }
}

log(`sidecar ${VERSION} joined (workspace ${session.workspacePath ?? "n/a"})`);
refreshSnapshot();
setInterval(refreshSnapshot, 5 * 60_000).unref?.();
pollLoop();
