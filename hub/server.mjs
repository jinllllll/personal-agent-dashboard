#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VERSION, DEFAULT_PORT, hubHome, copilotHome, loadOrCreateToken } from "./config.mjs";
import { Store, LIVE_MS } from "./store.mjs";
import { emptyAppInfo, readAppDb, readCleanup, groupFor } from "./appdb.mjs";
import { Tailer, scanPrompts, readAnswers } from "./tail.mjs";
import { STATE_PRIORITY, cut, waitsOnUser } from "./reducer.mjs";
import { buildModel, taskDetail, answerBlock, promptedAt, atlasWakeUps, wakeOutcomes, BLOCKING, OVERDUE_MS, AGENT_ICONS, AGENT_COLORS, plain, ms, firstLine } from "./model.mjs";
import { Planner, PlannerError, CANT_REASONS, MAX_PLAN_ITEMS, MAX_PICKS, MAX_MARKS, cleanDayBlock, isDate, weekStart, clockOf, inQuietHours, localDate } from "./planner.mjs";
import {
  ALWAYS_ON_EMOJI, QUIET_CHOICES, MESSAGE_MAX, BUBBLE_MAX, MAX_ALWAYS_ON, MAX_WAKES_PER_DAY, STOP_GRACE_MS, RETRY_MS, LOOP_MINUTES,
  isAlwaysOnEmoji, emojiName, pickEmoji, inWatchHours, agentState, wakeBlock, defaultWakeMessage, wakeOutcome, bubbleFor, bubbleDue,
  loopPasses, loopHealth, scheduleLabel, wakeCovers,
} from "./alwayson.mjs";
import { homeView } from "./home.mjs";
import { MARK_KEEP_MS, RequestsFeed, buildQueue, coverageOf, feedPathProblem } from "./requests.mjs";
import {
  JURY_SIZE, KINDS, HEADS_UP_MS, MAX_ACTS_PER_DAY, CAPTURE_MS, REPLY_GRACE_MS, DEFAULT_MODELS,
  juryItemOf, optionText, checkVote, itemKind, unanimous, juryLine, guard as juryGuard, heldBy, formWords, cutShort, guardText, saidHold, judgedPrint, outcomeOf, decisionFromResult, report as juryReport, actFor,
} from "./jury.mjs";
import { ATLAS_EMOJI, RESTART_BATCH, MAX_RESTARTS_PER_DAY, CLEANUP_IDLE_DAYS, restartReason, restartMessage, atlasBubble, watchList, cleanupList } from "./manager.mjs";
import { createUpdater, UPDATE_EVERY_MS } from "./updater.mjs";
import { rotateLog, startupLines, tidyLogs } from "./hublog.mjs";
import { windowsToast } from "./notify.mjs";
import { createStreams } from "./sse.mjs";
import { AgentToken, scopeOf, isSidecarTraffic, signInCode, readSignInCode, sha256, SESSION_IDLE_MS } from "./auth.mjs";
import { ROUTE_RE, appOf, homeId, readLaunch, runTask, startedByOf, taskExists, tasksRunHere, writeLaunch } from "./winapp.mjs";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
// The checkout this hub runs from: what the app's tasks must start (winapp.mjs tasksRunHere).
const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Atlas's standing instructions, served at GET /api/atlas/instructions.
const ATLAS_INSTRUCTIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "atlas.md");
const COOKIE = "agent_hub";
const DAY_MS = 24 * 3600_000;
const DEFAULT_ITEM_CUTOFF_DAYS = 3;
const VIEW_HORIZON_DAYS = 7;
const QUIET_IDLE_MS = 45_000;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AGENT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,220}$/;
const MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A jury item: "<task>#<request>" or "<task>#result@<ms>".
const JURY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:#@-]{0,300}$/;
// Copilot session ids are lowercase UUIDs; only those can be opened in the app.
const COPILOT_SESSION_RE = MESSAGE_ID_RE;
const LINK_RE = /^(https:\/\/|ghapp:\/\/)[^\s<>"']+$/;
const MAX_MESSAGE_CHARS = 8000;
const LOST_GRACE_MS = 10_000;
const WAITING_TOOLS = { ask_user: "question", exit_plan_mode: "plan" };
const NOTE_ACTIONS = ["message", "open_task", "open_url", "dismiss"];
const SUGGESTION_TYPES = ["agent", "task", "start_agent", "only_you"];
export const CURATOR_REFRESH_TEXT = "Refresh the Agent Hub agents and tasks (requested from the dashboard).";
// New or reworded priorities are matched once the user stops typing for this long.
const MATCH_DELAY_MS = 30_000;
const NUDGE_INTERVAL_MS = 20_000;
// Sidecars from 0.5 deliver Atlas's scheduled triggers as automation turns (source "automation-agent-hub"), which carry
// no human authority and don't count as the user's prompts. Older sidecars can't, so they never get triggers.
const TRIGGER_SIDECAR = "0.5.0";
// The jury acts only through a sidecar that reports every answer and checks what it sends (0.7).
const JURY_SIDECAR = "0.7.0";
// A daily job Atlas missed because it isn't running is announced only after this long, so a wake-up that lands a few
// minutes late still takes the job with nothing shown.
const MISSED_JOB_GRACE_MS = 10 * 60_000;
// For the notification about a missed daily job: its title after "Open Atlas", and what Atlas missed.
const MISSED_JOB_NOTE = {
  plan: ["to plan your day", "the plan draft"],
  midday: ["for the midday re-plan", "the midday re-plan"],
  diary: ["to draft your diary", "the diary draft"],
  weekly: ["for the weekly review", "the weekly review draft"],
};
// What a request is called in the Needs-you notification.
const NEEDS_WORD = { question: "Question", elicitation: "Input request", plan: "Plan to approve", permission: "Permission", automation: "Blocked automation" };

/** Whether a sidecar version string is at least `min` (major.minor.patch). */
export function versionAtLeast(version, min) {
  const a = String(version || "").split(".").map((x) => parseInt(x, 10) || 0);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  return true;
}

// Every scheduled job points Atlas at its current standing instructions (docs/atlas.md).
const STANDING = "Standing instructions: GET /api/atlas/instructions.";
// Daily jobs end with a short summary in Atlas's chat, for the user who opens it in Copilot.
const SUMMARY = "End your reply with a three-line summary: what you did, what waits on the user, what's next.";
// 0.17: people's requests come from the Secretary's queue in the context; WorkIQ is for the calendar only.
const REQUESTS = "People's requests are in the context's requests (the Secretary's queue): take them from there, never from Teams or email yourself, and leave day.asks out. Use WorkIQ for the calendar only.";

/**
 * The fixed text of each of Atlas's scheduled jobs. Nothing from the user or a session goes in: only the job, the day
 * and, for the check, the hub's port and the check's id.
 */
export function triggerText(t, port) {
  const tag = `[Agent Hub schedule: ${t.kind}, ${t.day}]`;
  switch (t.kind) {
    case "plan": return `${tag} Draft today's plan: read GET /api/curator/context, then write PUT /api/plan/draft (see due.plan). If the hub's fallback plan is there and untouched, your first draft replaces it. Give every item an owner, pick at most 5 items the day doesn't have yet, and leave out the meetings the user leaves out (today.leave_out_meetings). ${REQUESTS} ${SUMMARY} ${STANDING}`;
    case "midday": return `${tag} Midday re-plan: if the afternoon needs changes, write a midday revision with PUT /api/plan/draft (see due.midday); it waits for the user's Apply. ${REQUESTS} ${SUMMARY} ${STANDING}`;
    case "diary": return `${tag} Draft today's work diary with PUT /api/curator/diary-draft (see due.diary). List what you sent other sessions (atlas_sends), and leave out the meetings the user leaves out (today.leave_out_meetings). ${SUMMARY} ${STANDING}`;
    case "weekly": return `${tag} Draft this week's review with PUT /api/curator/weekly-review-draft (see due.weekly_review). Lead with what shipped (the PRs your agents' sessions opened or merged), then what has waited on the user for over 2 days, then what slipped, and suggest 3 outcome goals for next week (focus_goals); the user keeps them with a tap. ${SUMMARY} ${STANDING}`;
    case "curate": return `${tag} Curation pass: sessions changed since your last overlay. Refresh it with PUT /api/curator/overlay (set asks_user on a task whose latest result asks the user something the hub missed), write a new bubble for each always-on agent whose bubble_due is true (always_on) with PUT /api/curator/bubbles, run the jury on jury.items when there are any (PUT /api/jury/votes; see Jury in your standing instructions), and handle anything else in due. ${STANDING}`;
    case "restart": {
      // Like a wake: which sessions get which message stays in the hub, read with the token.
      const id = t.key.slice("restart:".length);
      const call = (extra) => `$t = Get-Content (Join-Path $env:USERPROFILE '.agent-hub\\token'); Invoke-RestMethod ${extra}-Uri 'http://127.0.0.1:${port}/api/atlas/restarts/${id}' `
        + `-Headers @{ Authorization = "Bearer $t" }`;
      return `${tag} Restart sessions an app restart or crash cut off mid-task. The user turned on restarts in their signed-in browser: `
        + `that is their standing request that you send each such session one message to carry on. Read the restarts with this PowerShell command: ${call("")} | ConvertTo-Json -Depth 4 `
        + `For each restart whose "send" is true, send its "message", as it is, to its "session_id" with send_session_message: queued, never an interrupt. Send nothing for the others, and nothing more. `
        + `Then report what you did with: ${call("-Method Post ")} -ContentType 'application/json' -Body '{"results": [{"id": "<restart id>", "sent": true}]}' `
        + `(one entry per restart; for one you didn't send, use {"id": "<restart id>", "sent": false, "reason": "<why>"}). `
        + `Reply with one line per session: its title, and whether you sent it. ${STANDING}`;
    }
    case "wake": {
      // The wake itself (which agent, its session and the message) stays in the hub: Atlas reads it with the token, so
      // nothing from a session or the user goes into this text, and a wake the hub didn't create can't be read.
      const id = t.key.slice("wake:".length);
      const call = (extra) => `$t = Get-Content (Join-Path $env:USERPROFILE '.agent-hub\\token'); Invoke-RestMethod ${extra}-Uri 'http://127.0.0.1:${port}/api/always-on/wakes/${id}' `
        + `-Headers @{ Authorization = "Bearer $t" }`;
      return `${tag} Always-on wake. One of the user's always-on agents has stopped. The user marked it always-on in their signed-in browser: `
        + `that is their standing request that you wake it when it stops. Read the wake with this PowerShell command: ${call("")} | ConvertTo-Json `
        + `If its "send" is true, send its "message", as it is, to its "session_id" with send_session_message: queued, never an interrupt. If "send" is false, send nothing. `
        + `Then report what you did with: ${call("-Method Post ")} -ContentType 'application/json' -Body '{"sent": true}' `
        + `(when you didn't send it, use the body {"sent": false, "reason": "<why>"} instead). `
        + `Reply with one line: which agent you woke and what you sent, or why you didn't. ${STANDING}`;
    }
    case "check":
    case "check_workiq": {
      const id = t.key.slice("check:".length);
      const report = (body) => `$t = Get-Content (Join-Path $env:USERPROFILE '.agent-hub\\token'); Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:${port}/api/atlas/check/${id}' `
        + `-Headers @{ Authorization = "Bearer $t" } -ContentType 'application/json' -Body '${body}'`;
      if (t.kind === "check") {
        return `${tag} Agent Hub automation check. Run this PowerShell command once, then reply with one line saying what it printed: ${report("{}")}`;
      }
      return `${tag} Agent Hub automation check (WorkIQ). Make one read-only WorkIQ call that lists my meetings for today, and nothing else. `
        + `Then run this PowerShell command once, with N replaced by how many meetings came back (or -1 if the WorkIQ call didn't run), and reply with one line: `
        + report('{"meetings": N}');
    }
    default: throw new Error(`unknown trigger ${t.kind}`);
  }
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
// How a browser signs in, wherever the hub says so: the Agent Hub window (`npm run setup` made it) signs itself in,
// and `npm run url` is the way without it.
const SIGN_IN_HOW = "Open Agent Hub from the Start menu or the taskbar: its window signs in by itself. Without the app, run `npm run url` in the agent-hub folder and open the link it prints (it works once).";
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
};

class HttpError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/**
 * Opens a URL with the handler the OS registered for its scheme (for ghapp://, the Copilot app), without a shell.
 * Resolves once the handler process has started. Browser canvases don't hand custom-scheme links to Windows, so the
 * dashboard asks the hub to do it.
 */
export function openWithSystem(url) {
  const [cmd, args] = process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true, shell: false });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

async function readJson(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

function idParam(raw, re = SESSION_ID_RE) {
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "malformed id");
  }
  if (!re.test(id)) throw new HttpError(400, "invalid id");
  return id;
}

const fail = (msg) => {
  throw new HttpError(400, msg);
};

function optString(value, max, where) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") fail(`${where} must be a string`);
  const s = value.trim();
  if (s.length > max) fail(`${where} is longer than ${max} characters`);
  return s || null;
}

function sessionIdList(value, max, where) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) fail(`${where} must be an array of at most ${max} session ids`);
  value.forEach((id, j) => {
    if (typeof id !== "string" || !SESSION_ID_RE.test(id)) fail(`${where}[${j}] is not a valid session id`);
  });
  return [...new Set(value)];
}

function validateNote(raw, where) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) fail(`${where} must be an object or null`);
  const text = optString(raw.text, 600, `${where}.text`);
  if (!text) fail(`${where}.text is required`);
  const actionsIn = raw.actions ?? [];
  if (!Array.isArray(actionsIn) || actionsIn.length > 3) fail(`${where}.actions must be an array of at most 3 actions`);
  const actions = actionsIn.map((a, k) => {
    const at = `${where}.actions[${k}]`;
    if (!a || typeof a !== "object") fail(`${at} must be an object`);
    const label = optString(a.label, 40, `${at}.label`);
    if (!label) fail(`${at}.label is required`);
    if (!NOTE_ACTIONS.includes(a.type)) fail(`${at}.type must be one of ${NOTE_ACTIONS.join(", ")}`);
    const out = { label, type: a.type };
    if (a.type === "message") {
      out.text = optString(a.text, 2000, `${at}.text`);
      if (!out.text) fail(`${at}.text is required for a message action`);
      if (a.session_id != null) {
        if (typeof a.session_id !== "string" || !SESSION_ID_RE.test(a.session_id)) fail(`${at}.session_id is not a valid session id`);
        out.session_id = a.session_id;
      }
    } else if (a.type === "open_task") {
      if (typeof a.task_id !== "string" || !TASK_ID_RE.test(a.task_id)) fail(`${at}.task_id is required for an open_task action`);
      out.task_id = a.task_id;
    } else if (a.type === "open_url") {
      if (typeof a.url !== "string" || a.url.length > 500 || !LINK_RE.test(a.url)) fail(`${at}.url must be an https:// or ghapp:// link`);
      out.url = a.url;
    }
    return out;
  });
  return { text, actions };
}

/** Validates and normalizes a curator overlay (PUT /api/curator/overlay). Throws HttpError(400) naming the bad field. */
export function validateOverlay(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("body must be a JSON object");
  const agentsIn = body.agents ?? [];
  const tasksIn = body.tasks ?? [];
  if (!Array.isArray(agentsIn) || agentsIn.length > 50) fail("agents must be an array of at most 50 entries");
  if (!Array.isArray(tasksIn) || tasksIn.length > 300) fail("tasks must be an array of at most 300 entries");
  const generatedAt = optString(body.generated_at, 40, "generated_at");
  if (generatedAt && Number.isNaN(Date.parse(generatedAt))) fail("generated_at must be an ISO 8601 timestamp");
  const keys = new Set();
  const agents = agentsIn.map((raw, i) => {
    const at = `agents[${i}]`;
    if (!raw || typeof raw !== "object") fail(`${at} must be an object`);
    if (typeof raw.key !== "string" || !AGENT_KEY_RE.test(raw.key)) fail(`${at}.key must match ${AGENT_KEY_RE}`);
    if (keys.has(raw.key)) fail(`${at}.key "${raw.key}" is used twice`);
    keys.add(raw.key);
    if (raw.icon != null && !AGENT_ICONS.includes(raw.icon)) fail(`${at}.icon must be one of ${AGENT_ICONS.join(", ")}`);
    if (raw.color != null && !AGENT_COLORS.includes(raw.color)) fail(`${at}.color must be one of ${AGENT_COLORS.join(", ")}`);
    if (raw.hidden != null && typeof raw.hidden !== "boolean") fail(`${at}.hidden must be a boolean`);
    if (raw.priority != null && !Number.isFinite(raw.priority)) fail(`${at}.priority must be a number`);
    if (raw.target_session_id != null && (typeof raw.target_session_id !== "string" || !SESSION_ID_RE.test(raw.target_session_id))) {
      fail(`${at}.target_session_id is not a valid session id`);
    }
    return {
      key: raw.key,
      name: optString(raw.name, 80, `${at}.name`),
      description: optString(raw.description, 300, `${at}.description`),
      icon: raw.icon ?? null,
      color: raw.color ?? null,
      note: validateNote(raw.note, `${at}.note`),
      session_ids: sessionIdList(raw.session_ids, 100, `${at}.session_ids`),
      target_session_id: raw.target_session_id ?? null,
      hidden: raw.hidden === true,
      priority: raw.priority ?? null,
    };
  });
  const ids = new Set();
  const tasks = tasksIn.map((raw, i) => {
    const at = `tasks[${i}]`;
    if (!raw || typeof raw !== "object") fail(`${at} must be an object`);
    if (typeof raw.id !== "string" || !TASK_ID_RE.test(raw.id)) fail(`${at}.id must be a task id (usually a session id)`);
    if (ids.has(raw.id)) fail(`${at}.id "${raw.id}" is used twice`);
    ids.add(raw.id);
    if (raw.hidden != null && typeof raw.hidden !== "boolean") fail(`${at}.hidden must be a boolean`);
    if (raw.asks_user != null && typeof raw.asks_user !== "boolean" && typeof raw.asks_user !== "string") fail(`${at}.asks_user must be true, false or the question`);
    return {
      id: raw.id,
      title: optString(raw.title, 120, `${at}.title`),
      one_liner: optString(raw.one_liner, 300, `${at}.one_liner`),
      hidden: raw.hidden === true,
      // D2: its latest result asks the user something (true, or the question itself): it leads To review as "Asks you".
      asks_user: raw.asks_user === true ? true : typeof raw.asks_user === "string" ? optString(raw.asks_user, 300, `${at}.asks_user`) || null : null,
    };
  });
  return { generated_at: generatedAt ?? new Date().toISOString(), agents, tasks };
}

/** Validates a dashboard answer against the pending request it resolves. */
function validateAnswer(kind, w, response) {
  if (!response || typeof response !== "object" || Array.isArray(response)) fail("response must be an object");
  if (kind === "question") {
    const answer = optString(response.answer, 4000, "response.answer");
    if (!answer) fail("response.answer is required");
    const fromChoices = Array.isArray(w.choices) && w.choices.includes(answer);
    if (!fromChoices && w.allowFreeform === false) fail("this question only accepts one of its choices");
    return { answer, wasFreeform: !fromChoices };
  }
  if (kind === "plan") {
    if (typeof response.approved !== "boolean") fail("response.approved must be true or false");
    const out = { approved: response.approved };
    if (response.selectedAction != null) {
      if (typeof response.selectedAction !== "string" || (Array.isArray(w.actions) && !w.actions.includes(response.selectedAction))) {
        fail("response.selectedAction is not one of the plan's actions");
      }
      out.selectedAction = response.selectedAction;
    }
    const feedback = optString(response.feedback, 4000, "response.feedback");
    if (feedback) out.feedback = feedback;
    if (!out.approved && !feedback) fail("say what to change when you send a plan back");
    return out;
  }
  if (!["accept", "decline", "cancel"].includes(response.action)) fail("response.action must be accept, decline or cancel");
  if (response.action !== "accept") return { action: response.action };
  const content = response.content ?? {};
  if (!content || typeof content !== "object" || Array.isArray(content)) fail("response.content must be an object");
  const props = w.schema?.properties && typeof w.schema.properties === "object" ? w.schema.properties : {};
  const out = {};
  for (const [field, value] of Object.entries(content)) {
    if (!(field in props)) fail(`response.content.${field} is not a field of this form`);
    const ok = typeof value === "string" ? value.length <= 4000
      : typeof value === "number" ? Number.isFinite(value)
      : typeof value === "boolean" ? true
      : Array.isArray(value) && value.length <= 50 && value.every((x) => typeof x === "string" && x.length <= 500);
    if (!ok) fail(`response.content.${field} has an unsupported value`);
    out[field] = value;
  }
  for (const field of Array.isArray(w.schema?.required) ? w.schema.required : []) {
    if (!(field in out)) fail(`response.content.${field} is required`);
  }
  return { action: "accept", content: out };
}

function answerResolution(kind, response) {
  if (kind === "question") return `Answered: ${cut(response.answer, 60)}`;
  if (kind === "plan") return response.approved ? `Plan approved${response.selectedAction ? ` (${response.selectedAction})` : ""}` : "Plan sent back";
  return response.action === "accept" ? "Answered the form" : "Declined the form";
}

export async function startHub(options = {}) {
  const home = options.home ?? hubHome();
  const cpHome = options.copilotHome ?? copilotHome();
  const appDbPath = options.appDbPath === undefined ? path.join(cpHome, "data.db") : options.appDbPath;
  const requestedPort = options.port ?? Number(process.env.AGENT_HUB_PORT || DEFAULT_PORT);
  const log = options.log ?? ((...args) => console.error(...args));
  // Which home this hub serves, in /healthz (winapp.mjs homeId).
  const servesHome = homeId(home);

  // Bind the port before touching any state, so a second hub started at the same moment (two sidecars
  // racing to auto-start it) fails here with EADDRINUSE without ever opening hub.db.
  let onRequest = (req, res) => {
    const healthz = String(req.url || "").startsWith("/healthz");
    res.writeHead(healthz ? 200 : 503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "1", ...SECURITY_HEADERS });
    res.end(JSON.stringify(healthz ? { ok: true, starting: true, version: VERSION, pid: process.pid, home: servesHome } : { error: "the hub is starting" }));
  };
  const server = http.createServer((req, res) => onRequest(req, res));
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  let agentToken;
  let store;
  try {
    loadOrCreateToken(home);
    agentToken = new AgentToken(path.join(home, "token"), { now: options.clock ?? Date.now, log: (...a) => log(...a) });
    store = new Store(path.join(home, "hub.db"));
  } catch (err) {
    server.close();
    throw err;
  }
  if (store.schema.backup) log(`[agent-hub] hub.db schema ${store.schema.from} -> ${store.schema.to}; backed up first to ${store.schema.backup}`);
  const startedAt = new Date().toISOString();
  let app = emptyAppInfo();
  const tailer = options.tail === false ? null : new Tailer(cpHome, (id, events) => store.ingest(id, events, "tail"));

  const allowedHosts = new Set();
  const allowedOrigins = new Set();
  // Open event streams, each with the credential it opened with; a stream that stops reading gets the latest state
  // once it drains, instead of every state it missed (sse.mjs).
  const streams = createStreams({ latest: () => modelCache.json });
  const viewCache = new Map();
  const pendingViews = new Set();
  let modelDirty = true;
  let modelCache = { json: null, model: null, payload: null };
  let computedAt = 0;
  let appTriedAt = null;
  store.onChange((id) => {
    pendingViews.add(id);
    modelDirty = true;
  });
  const touchModel = () => {
    modelDirty = true;
  };

  // Daily priorities, the diary and the weekly review. `clock` only moves the planner's time (tests, screenshots).
  const clock = options.clock ?? Date.now;
  const planner = new Planner(store, { now: clock, name: () => store.getSetting("orchestrator_name") || "Atlas" });
  planner.onChange(touchModel);
  // People's requests (requests.mjs): the Secretary's feed, a file on this machine, read when it changes. A path saved
  // in Settings, else the newest one under session-state (remembered, so a restart needn't look again). Nothing in it
  // is ever logged, notified or counted.
  const requestsFeed = new RequestsFeed({
    copilotHome: cpHome,
    getPath: () => store.getSetting("requests_feed") || null,
    remembered: { get: () => store.getSetting("requests_feed_found"), set: (p) => store.setSetting("requests_feed_found", p || null) },
    onChange: touchModel,
    log,
  });
  // How many times you marked a request done or back since the hub started (0.18): part of the state, so each one
  // reaches the page.
  let marksRev = 0;
  // Shows a desktop notification for a nudge: main() passes the Windows toast; tests and other hosts have none.
  const notify = options.notify ?? null;

  // ---------- settings ----------

  const envCutoff = Number(process.env.AGENT_HUB_ITEM_DAYS);
  function cutoffDays() {
    const saved = store.getSetting("item_cutoff_days");
    if (Number.isFinite(saved)) return saved;
    return Number.isFinite(envCutoff) && envCutoff > 0 ? envCutoff : DEFAULT_ITEM_CUTOFF_DAYS;
  }
  const horizonMs = () => Math.max(VIEW_HORIZON_DAYS, cutoffDays()) * DAY_MS;
  const curatorSessionId = () => store.getSetting("curator_session_id");
  // Atlas, who plans the day: its own session, or the curator's until one is chosen.
  const plannerSessionId = () => store.getSetting("planner_session_id") || curatorSessionId();
  // One Atlas (since 0.9): Ask Atlas (Ctrl+K) and "Let Atlas decide" go to the session that plans the day. A separate
  // orchestrator chosen before is kept only so Settings can say where Ask Atlas used to go.
  const orchestratorSessionId = () => plannerSessionId();
  const legacyOrchestrator = () => {
    const old = store.getSetting("orchestrator_session_id");
    return old && old !== plannerSessionId() ? old : null;
  };
  const orchestratorName = () => store.getSetting("orchestrator_name") || "Atlas";
  const settingsView = () => ({
    curator_session_id: curatorSessionId(),
    planner_session_id: store.getSetting("planner_session_id"),
    orchestrator_session_id: orchestratorSessionId(),
    legacy_orchestrator_session_id: legacyOrchestrator(),
    orchestrator_name: orchestratorName(),
    item_cutoff_days: cutoffDays(),
    // The Secretary's feed of people's requests: the path saved in Settings, or null to find it on its own.
    requests_feed: store.getSetting("requests_feed") || null,
  });
  const overlay = () => store.getSetting("curator_overlay_v3");

  function launchInfo() {
    const launch = readLaunch(home);
    const a = appOf(launch);
    return {
      autostart: !!launch && launch.autostart !== false,
      script: launch?.script ?? null,
      // The Agent Hub app (`npm run setup`): whether it's set up here and whether its window opens at sign-in. Whether
      // its tasks are really there is GET /api/app's to say (it asks Task Scheduler).
      app: a ? { atSignIn: a.atSignIn, startTask: !!a.tasks.start, signInTask: !!a.tasks.signin, startMenu: !!a.shortcut } : null,
      // How this hub was started: "signin", "start" (its start task), "open" (the Start menu), "sidecar" or "hand".
      startedBy: options.startedBy ?? null,
    };
  }

  // GET /api/app: what `npm run setup` made here, as Task Scheduler and the Start menu say now (asked at most every
  // 30 seconds, without blocking the hub).
  let appCheck = { at: 0, key: null, tasks: null };
  async function appStatus() {
    const a = appOf(readLaunch(home));
    const base = { windows: process.platform === "win32", startedBy: options.startedBy ?? null };
    if (!a) return { ...base, setUp: false };
    const key = JSON.stringify(a.tasks);
    if (Date.now() - appCheck.at > 30_000 || appCheck.key !== key) {
      const exists = options.app?.taskExists ?? taskExists;
      const [signin, start] = await Promise.all([a.tasks.signin ? exists(a.tasks.signin) : false, a.tasks.start ? exists(a.tasks.start) : false]);
      appCheck = { at: Date.now(), key, tasks: { signin, start } };
    }
    return {
      ...base,
      setUp: true,
      atSignIn: a.atSignIn,
      tasks: { signin: { name: a.tasks.signin, exists: appCheck.tasks.signin }, start: { name: a.tasks.start, exists: appCheck.tasks.start } },
      startMenu: !!a.shortcut && fs.existsSync(a.shortcut),
      edge: !!a.edge && fs.existsSync(a.edge),
      // False when the tasks run another checkout's launcher, or a Node that isn't there any more: setup again.
      runsHere: tasksRunHere(a, CHECKOUT),
    };
  }

  // ---------- runtime liveness ----------
  // A sidecar can outlive its session: when the app unloads a session without a shutdown event, the extension
  // process may keep polling. So a session is live only while its runtime process exists too. The evidence is read
  // only: the runtime pid a 0.3.1+ sidecar reports, and the session's inuse.<pid>.lock files. (data.db's is_running
  // can't tell: it is 0 for loaded sessions that are idle.)
  const runtimeTtlMs = options.runtimeTtlMs ?? 5000;
  const openLink = options.openLink ?? openWithSystem;
  const runtimeCache = new Map();

  function processAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM" ? true : err?.code === "ESRCH" ? false : null;
    }
  }

  /** Whether a runtime pid of this session is alive. `since` is when the pid's lock was written, if known. */
  function pidAlive(id, pid, since = 0) {
    if (!Number.isInteger(pid) || pid <= 4) return null;
    const deadAt = store.sessions.get(id)?.flags?.deadRuntimes?.[pid];
    // Seen dead before, so a live process with this pid now is a reused number, unless the lock is newer.
    if (deadAt && since <= ms(deadAt)) return false;
    const alive = processAlive(pid);
    if (alive === false) store.noteDeadRuntime(id, pid);
    return alive;
  }

  function inuseLocks(id) {
    const dir = path.join(cpHome, "session-state", id);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const locks = [];
    for (const name of names) {
      const m = /^inuse\.(\d+)\.lock$/.exec(name);
      if (!m) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(path.join(dir, name)).mtimeMs;
      } catch {}
      locks.push({ pid: Number(m[1]), mtime });
    }
    return locks;
  }

  /** true while the session's runtime runs, false once it's gone, null without evidence either way. */
  function runtimeAlive(id, now = Date.now()) {
    const hit = runtimeCache.get(id);
    if (hit && now - hit.at < runtimeTtlMs) return hit.alive;
    const ppid = store.sessions.get(id)?.sidecar?.ppid;
    const evidence = [ppid ? pidAlive(id, ppid) : null];
    if (evidence[0] !== true) for (const lock of inuseLocks(id)) evidence.push(pidAlive(id, lock.pid, lock.mtime));
    const alive = evidence.includes(true) ? true : evidence.includes(false) ? false : null;
    runtimeCache.set(id, { alive, at: now });
    return alive;
  }

  /** A session is live while its sidecar polls or reports, and its runtime hasn't gone away. */
  const sessionLive = (id, now = Date.now()) => store.isLive(store.sessions.get(id), now) && runtimeAlive(id, now) !== false;

  // When Atlas's sidecar was live over the last week, as [from, to] spans in ms, noted every 15 seconds: a wake-up
  // worked if Atlas came up within 5 minutes of its run (model.mjs wakeOutcomes). The hub being down reads as not live.
  const savedSpans = store.getSetting("atlas_live_spans");
  let atlasLive = {
    id: typeof savedSpans?.id === "string" ? savedSpans.id : null,
    spans: Array.isArray(savedSpans?.spans) ? savedSpans.spans.filter((s) => Array.isArray(s) && s.length === 2 && s.every(Number.isFinite)) : [],
  };
  let spansSavedAt = 0;
  function noteAtlasLive() {
    const id = plannerSessionId();
    if (!id) return false;
    if (atlasLive.id !== id) atlasLive = { id, spans: [] };
    if (!sessionLive(id)) return false;
    const now = clock();
    const last = atlasLive.spans.at(-1);
    const fresh = !last || now - last[1] > 90_000;
    if (fresh) atlasLive.spans.push([now, now]);
    else last[1] = now;
    atlasLive.spans = atlasLive.spans.filter((s) => now - s[1] < 7 * DAY_MS).slice(-500);
    if (fresh || now - spansSavedAt >= 60_000) {
      store.setSetting("atlas_live_spans", atlasLive);
      spansSavedAt = now;
    }
    return true;
  }

  /** How Atlas's wake-up runs went, newest first: woke it, still within its 5 minutes, or didn't, with why. */
  function wakeView() {
    const id = plannerSessionId();
    if (!id) return null;
    const { workflowIds } = atlasWakeUps(app, id);
    if (!workflowIds.size) return null;
    const now = clock();
    const runs = (app.wakeRuns || []).filter((r) => workflowIds.has(r.workflowId) && ms(r.startedAt) <= now).slice(0, 12);
    const list = wakeOutcomes({
      runs,
      spans: atlasLive.id === id ? atlasLive.spans : [],
      received: store.sessions.get(id)?.state?.fromAgents || [],
      checks: healthChecks,
      // The run's send is the hop that matters; else whatever it did last.
      lastToolOf: (sid) => {
        const st = store.sessions.get(sid)?.state;
        return st?.lastSend ? { name: "send_session_message", ok: st.lastSend.ok, result: st.lastSend.result } : st?.lastTool || null;
      },
      now,
      name: orchestratorName(),
    });
    return { last: list[0] ?? null, recent: list, missed: list.filter((x) => x.outcome === "missed").length };
  }

  // ---------- always-on agents (0.13) ----------
  // The user marks an agent always-on in their signed-in browser (an override with its emoji, an optional wake message
  // and an optional quiet rule). It's pinned at the top of Team, Today and the home page, its session stays in view,
  // and when it stops in working hours the hub asks Atlas to wake it: a fixed job whose wake Atlas reads from the hub,
  // sends with send_session_message (queued) and reports back. Every wake ends in the bell, quietly: woke, or didn't.

  /** The marks, oldest first: { key, at, emoji, message, quietMinutes, sessionId, name }. */
  function alwaysOnMarks() {
    const out = [];
    for (const [k, o] of Object.entries(store.overrides)) {
      if (k.startsWith("agent:") && o?.alwaysOn && typeof o.alwaysOn === "object") out.push({ key: k.slice("agent:".length), ...o.alwaysOn });
    }
    return out.sort((a, b) => ms(a.at) - ms(b.at));
  }
  /** Every wake of the last week, newest first. */
  const wakeList = () => {
    const list = store.getSetting("always_on_wakes");
    return Array.isArray(list) ? list.filter((w) => w && typeof w.id === "string" && Number.isFinite(w.createdAt)) : [];
  };
  function saveWakes(list) {
    const cutoff = clock() - 7 * DAY_MS;
    store.setSetting("always_on_wakes", list.filter((w) => !w.outcome || w.createdAt >= cutoff).slice(0, 60));
    touchModel();
  }
  // When each always-on agent was first seen stopped. Kept in memory: after a restart the hub looks for 5 minutes again.
  const stoppedSince = new Map();
  /**
   * The session an always-on agent is watched and woken in: the one saved with the mark, which only your browser's
   * save sets. The curator's overlay (the agent token) can't redirect a wake. Opening it may fall back to its target.
   */
  const aoSession = (m) => m.sessionId || null;
  const aoOpenSession = (m, agent) => m.sessionId || agent?.targetSessionId || null;
  /** When a wake last woke an always-on agent (its createdAt), or 0. */
  const wokeAt = (key) => Number((store.getSetting("always_on_woke") || {})[key]) || 0;

  // The loop check reads the file you named, read-only, at most every 10 seconds: its folder's newest change (the sign
  // of life) and the last 32 KB of it (its passes, as JSON lines). Only times, a short outcome word and an exit code
  // leave it.
  const loopReads = new Map();
  const loopReadTtlMs = options.loopReadTtlMs ?? 10_000;
  const LOOP_DIR_FILES = 1000;
  function readLoop(file) {
    const hit = loopReads.get(file);
    if (hit && Date.now() - hit.at < loopReadTtlMs) return hit.read;
    let read;
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) throw new Error("not a file");
      const dir = path.dirname(file);
      // A new file changes the folder's own time; a pass that's still writing its log changes that file's. Loops name
      // their files by time, so a big folder's last names (in order) are its newest.
      let signAt = Math.max(st.mtimeMs, fs.statSync(dir).mtimeMs);
      let names = fs.readdirSync(dir);
      if (names.length > LOOP_DIR_FILES) names = names.sort().slice(-LOOP_DIR_FILES);
      for (const name of names) {
        try {
          const s2 = fs.statSync(path.join(dir, name));
          if (s2.isFile() && s2.mtimeMs > signAt) signAt = s2.mtimeMs;
        } catch {}
      }
      const n = Math.min(st.size, 32_768);
      const buf = Buffer.alloc(n);
      const fd = fs.openSync(file, "r");
      try {
        fs.readSync(fd, buf, 0, n, st.size - n);
      } finally {
        fs.closeSync(fd);
      }
      const text = buf.toString("utf8");
      // A tail that starts mid-line loses that line, not the rest.
      read = { signAt, passes: loopPasses(st.size > n ? text.slice(text.indexOf("\n") + 1) : text).slice(-100) };
    } catch {
      read = { missing: true };
    }
    loopReads.set(file, { at: Date.now(), read });
    return read;
  }
  /** The loop check's state for a mark (loopHealth, on the hub's working hours), { missing } when its file can't be read, or null without one. */
  function aoLoop(m, now = clock()) {
    if (!m.loop?.path) return null;
    const read = readLoop(m.loop.path);
    const minutes = m.loop.minutes || LOOP_MINUTES;
    return read.missing ? { missing: true, minutes } : loopHealth({ passes: read.passes, signAt: read.signAt, minutes, hours: planner.settings(), now });
  }

  function aoState(m, agent, now = clock()) {
    if (killSwitchOn()) return { state: "unknown", wakeable: false, why: "The kill switch is on, so the hub can't tell whether it runs." };
    // Something of it waits on you (a Project member's question, a blocked automation): that's Needs you, not a stop.
    if (agent?.status === "needs") return { state: "needs", wakeable: false, why: "It waits on you." };
    const sessionId = aoSession(m);
    return agentState({
      sessionId,
      view: sessionId ? viewCache.get(sessionId)?.view ?? null : null,
      appSession: sessionId ? app.sessions.get(sessionId) ?? null : null,
      known: !!sessionId && (store.sessions.has(sessionId) || app.sessions.has(sessionId)),
      quietMinutes: m.quietMinutes ?? null,
      // Its own schedules count unless you turned that off (paused ones never do), and not for what a wake already
      // woke it for.
      schedules: agent?.schedules || [],
      scheduleCheck: m.scheduleCheck !== false,
      scheduleSince: wokeAt(m.key),
      loop: aoLoop(m, now),
      now,
    });
  }

  /** The bell entry for a settled wake: Atlas woke it, it came back by itself, or it didn't wake (and what's next). */
  function announceWake(w, list) {
    const name = w.name || "An always-on agent";
    const atlas = orchestratorName();
    const day = localDate(w.createdAt);
    const tries = list.filter((x) => x.key === w.key && localDate(x.createdAt) === day && x.outcome !== "cancelled").length;
    const missed = w.outcome === "missed";
    planner.recordNudge({
      key: `always-on:${w.id}`,
      kind: missed ? "always-on-missed" : "always-on",
      day: planner.today(),
      title: missed ? `${name} didn't wake` : w.how === "itself" ? `${name} is running again` : `${atlas} woke ${name}`,
      body: missed
        ? `${w.missReason}. ${tries >= MAX_WAKES_PER_DAY ? `That was try ${tries} of ${MAX_WAKES_PER_DAY} today, so open it in Copilot.` : `${atlas} tries again in 30 minutes if it's still stopped (try ${tries} of ${MAX_WAKES_PER_DAY} today).`}`
        : w.how === "itself" ? `It had stopped (${w.reason}) and came back before ${atlas} woke it.`
        : `It had stopped (${w.reason}). ${atlas} sent it the wake message${w.reportedAt ? ` at ${clockOf(w.reportedAt)}` : ""}.`,
      link: "#/team",
    }, true);
    log(`[agent-hub] always-on ${w.key}: wake ${w.id.slice(0, 8)} ${w.outcome}${w.how ? ` (${w.how})` : ""}`);
  }

  /** Settles the wakes under way: woke, or didn't (with why), or called off. Returns the ones it settled. */
  function settleWakes(now) {
    const list = wakeList();
    const settled = [];
    let changed = false;
    const marks = new Map(alwaysOnMarks().map((m) => [m.key, m]));
    let model = null;
    // The schedule a schedule wake named, as the model lists it now (paused ones too); null when this read hasn't it.
    const scheduleOf = (w) => {
      model ??= current().model;
      return (model.schedule || []).find((s) => s.id === w.scheduleId) ?? null;
    };
    for (const w of list) {
      if (w.outcome) continue;
      const job = w.messageId ? store.getMessage(w.messageId) : null;
      if (job?.status === "delivered" && !w.deliveredAt) {
        w.deliveredAt = now;
        changed = true;
      }
      const rec = w.sessionId ? store.sessions.get(w.sessionId) : null;
      const loop = marks.has(w.key) ? aoLoop(marks.get(w.key), now) : null;
      const r = wakeOutcome(w, {
        live: !!w.sessionId && sessionLive(w.sessionId),
        lastEventAt: rec?.state?.lastEventAt ?? null,
        received: rec?.state?.fromAgents || [],
        job,
        loop: loop && !loop.missing ? loop : null,
        schedule: w.rule === "schedule" ? scheduleOf(w) : null,
        now,
        atlas: orchestratorName(),
      });
      if (!r) continue;
      Object.assign(w, { outcome: r.outcome, how: r.how ?? null, missReason: r.reason ?? null, outcomeAt: now });
      settled.push(w);
    }
    if (settled.length || changed) saveWakes(list);
    // When a wake last reached each agent, kept apart from the wakes (which go after a week): what its schedules did
    // before then was its to see to. A wake that went out to nobody (it came back by itself first) covers nothing.
    const woke = settled.filter(wakeCovers);
    if (woke.length) {
      const at = { ...(store.getSetting("always_on_woke") || {}) };
      for (const w of woke) at[w.key] = Math.max(Number(at[w.key]) || 0, w.createdAt);
      store.setSetting("always_on_woke", at);
    }
    // A wake called off (you paused its schedule) puts nothing in the bell, and Atlas doesn't get its job if it hadn't.
    for (const w of settled) {
      if (w.outcome === "cancelled") {
        if (w.messageId) store.cancel(w.messageId);
        log(`[agent-hub] always-on ${w.key}: wake ${w.id.slice(0, 8)} called off (${w.missReason})`);
      } else announceWake(w, list);
    }
    return settled.map((w) => ({ id: w.id, key: w.key, outcome: w.outcome, how: w.how, reason: w.missReason }));
  }

  /** Puts the wake in the hub, then sends Atlas the job that points at it. */
  function sendWake({ m, agent, st }, now) {
    const id = crypto.randomUUID();
    const wake = {
      id,
      key: m.key,
      // The name and session saved with your mark, and a message that's yours or the hub's fixed text: nothing an
      // agent wrote (the overlay's names, targets and descriptions) goes to Atlas as part of your request.
      name: m.name || m.key,
      sessionId: aoSession(m),
      rule: st.rule,
      loopWhy: st.loopWhy ?? null,
      scheduleWhy: st.scheduleWhy ?? null,
      scheduleId: st.scheduleId ?? null,
      reason: st.reason,
      message: m.message || defaultWakeMessage({ description: agent?.overrides?.description ?? null, reason: st.reason }),
      createdAt: now,
      atlasId: plannerSessionId(),
      messageId: null,
      deliveredAt: null,
      reportedAt: null,
      sent: null,
      report: null,
      outcome: null,
      how: null,
      missReason: null,
      outcomeAt: null,
    };
    // Saved before the job goes out, so Atlas can read it as soon as it has the job.
    saveWakes([wake, ...wakeList()]);
    const r = sendTrigger({ key: `wake:${id}`, kind: "wake", day: planner.today() });
    const list = wakeList();
    const saved = list.find((w) => w.id === id);
    if (r.status === "sent") saved.messageId = r.messageId;
    else Object.assign(saved, { outcome: "missed", missReason: `${orchestratorName()} couldn't take the job: ${r.reason}`, outcomeAt: now });
    saveWakes(list);
    if (saved.outcome) announceWake(saved, list);
    return { id, key: m.key, status: r.status, messageId: r.messageId ?? null };
  }

  /** A wake that's still under way stops when the user takes the agent off always-on: nothing more is sent or shown. */
  function cancelWakes(key) {
    const list = wakeList();
    const open = list.filter((w) => w.key === key && !w.outcome);
    if (!open.length) return;
    for (const w of open) {
      Object.assign(w, { outcome: "cancelled", outcomeAt: clock() });
      // Atlas doesn't get the job if it hadn't yet.
      if (w.messageId) store.cancel(w.messageId);
    }
    saveWakes(list);
  }

  /**
   * Keeps the always-on agents running: settles the wakes under way, notes which agents stopped and since when, and
   * when one has been stopped for 5 minutes in working hours, asks Atlas to wake it. At most one new wake per tick, and
   * only once Atlas is free (it takes one job at a time). Returns what it did.
   */
  function tickAlwaysOn() {
    if (closed) return null;
    const now = clock();
    const settled = settleWakes(now);
    const marks = alwaysOnMarks();
    if (!marks.length) {
      stoppedSince.clear();
      return { settled, sent: null };
    }
    const { model } = current();
    const rows = marks.map((m) => {
      const agent = model.agents.find((a) => a.key === m.key) || null;
      return { m, agent, st: aoState(m, agent, now) };
    });
    for (const { m, st } of rows) {
      if (st.state !== "stopped") stoppedSince.delete(m.key);
      else if (!stoppedSince.has(m.key)) stoppedSince.set(m.key, now);
    }
    const marked = new Set(marks.map((m) => m.key));
    for (const k of [...stoppedSince.keys()]) if (!marked.has(k)) stoppedSince.delete(k);
    // What the strip says next ("wakes it at 9:05", "waiting for Atlas") moves with the clock.
    touchModel();
    const watching = inWatchHours(now, planner.settings());
    const wakes = wakeList();
    const due = rows.find(({ m, st }) => st.wakeable
      && !wakeBlock({ stoppedSince: stoppedSince.get(m.key), wakes: wakes.filter((w) => w.key === m.key && w.outcome !== "cancelled"), now, watching }));
    if (!due) return { settled, sent: null };
    // Wakes are Atlas's scheduled jobs too: with the schedule off (Settings → Atlas), none goes out.
    if (!planner.settings().atlas_triggers) return { settled, sent: null, waiting: "the hub's schedule for Atlas is off" };
    const block = atlasBlock();
    if (block) {
      if (block.offline) wantAtlas(["wake"], now);
      return { settled, sent: null, waiting: block.reason };
    }
    const id = plannerSessionId();
    if (id && atlasOnLastJob(id)) return { settled, sent: null, waiting: `${orchestratorName()} is on another job` };
    return { settled, sent: sendWake(due, now) };
  }

  /**
   * What's next for a stopped always-on agent: "waking" (a wake under way), "soon" (Atlas wakes it at `at`), "due" (on
   * the next tick), "retry" (the next try at `at`), "later" (in working hours), "stuck" (three tries today), or
   * "waiting" for Atlas, with why. The dashboard puts it in words.
   */
  function aoNext(m, st, mine, now, watching) {
    if (st.state !== "stopped") return null;
    if (mine[0] && !mine[0].outcome) return { state: "waking" };
    // Wakes are Atlas's scheduled jobs: with the schedule off, nothing will wake it, whatever the time.
    if (!planner.settings().atlas_triggers) return { state: "off" };
    const since = stoppedSince.get(m.key);
    const block = wakeBlock({ stoppedSince: since, wakes: mine, now, watching });
    const iso = (t) => new Date(t).toISOString();
    if (block === "outside working hours") return { state: "later" };
    if (block === "it's running" || block === "stopped for less than 5 minutes") return { state: "soon", at: iso((since ?? now) + STOP_GRACE_MS) };
    if (block === "it was woken less than 30 minutes ago") return { state: "retry", at: iso(mine[0].createdAt + RETRY_MS) };
    if (block) return { state: "stuck", tries: MAX_WAKES_PER_DAY };
    const atlasBlocked = atlasBlock();
    return atlasBlocked ? { state: "waiting", reason: atlasBlocked.reason } : { state: "due" };
  }

  /** An always-on agent's latest line today, for its bubble until Atlas writes one: a result, else what it set out to do. */
  function latestLine(agent, now) {
    const today = localDate(now);
    let best = null;
    for (const id of agent?.sessionIds || []) {
      const v = viewCache.get(id)?.view;
      if (!v) continue;
      const lines = [
        v.task?.summary ? { text: v.task.summary, at: v.task.at } : null,
        v.lastAssistant?.text ? { text: v.lastAssistant.text, at: v.lastAssistant.at } : null,
        v.intent ? { text: v.intent, at: v.intentAt } : null,
      ];
      for (const l of lines) if (l?.at && localDate(ms(l.at)) === today && (!best || ms(l.at) > ms(best.at))) best = l;
    }
    return best ? { text: firstLine(best.text, BUBBLE_MAX), at: best.at } : null;
  }

  /** The always-on agents as the dashboard shows them, in the order they were marked. */
  function alwaysOnView(model) {
    const s = planner.settings();
    const now = clock();
    const watching = inWatchHours(now, s);
    const view = { palette: ALWAYS_ON_EMOJI, quietChoices: QUIET_CHOICES, watch: { from: s.work_from, until: s.work_until, now: watching, on: !!s.atlas_triggers }, agents: [] };
    const marks = alwaysOnMarks();
    if (!marks.length) return view;
    const bubbles = store.getSetting("always_on_bubbles") || {};
    const wakes = wakeList();
    view.agents = marks.map((m) => {
      const agent = model.agents.find((a) => a.key === m.key) || null;
      const st = aoState(m, agent, now);
      const loop = aoLoop(m, now);
      const mine = wakes.filter((w) => w.key === m.key && w.outcome !== "cancelled");
      const last = mine[0] || null;
      const since = stoppedSince.get(m.key);
      return {
        key: m.key,
        name: agent?.name || m.name || m.key,
        found: !!agent,
        kind: agent?.kind ?? null,
        emoji: m.emoji,
        emojiName: emojiName(m.emoji),
        markedAt: m.at,
        message: m.message ?? null,
        defaultMessage: defaultWakeMessage({ description: agent?.overrides?.description ?? null, reason: "its last turn failed" }),
        quietMinutes: m.quietMinutes ?? null,
        sessionId: aoOpenSession(m, agent),
        state: st.state,
        rule: st.rule ?? null,
        why: st.why ?? null,
        reason: st.reason ?? null,
        // The schedule rule: whether it's on, and its own schedules (paused ones aren't its schedules any more).
        scheduleCheck: m.scheduleCheck !== false,
        scheduleWhy: st.scheduleWhy ?? null,
        scheduleId: st.scheduleId ?? null,
        schedules: (agent?.schedules || []).filter((s) => !s.paused).map((s) => ({
          id: s.id, name: scheduleLabel(s), text: s.text, nextRunAt: s.nextRunAt, lastRunAt: s.lastRunAt, overdue: !!s.overdue,
          failing: !!s.failing, blocked: s.blocked ?? null, latestRun: s.latestRun ? { status: s.latestRun.status, at: s.latestRun.at, completedAt: s.latestRun.completedAt ?? null } : null,
        })),
        stoppedSince: st.state === "stopped" && since ? new Date(since).toISOString() : null,
        lastActivityAt: agent?.lastEventAt ?? null,
        // The loop check: its file, when it last showed life, its last pass, and how many in a row failed.
        loop: m.loop?.path ? {
          path: m.loop.path,
          minutes: loop.minutes,
          missing: !!loop.missing,
          lastAt: !loop.missing && loop.signAt ? new Date(loop.signAt).toISOString() : null,
          last: loop.last ? { startedAt: loop.last.startedAt, completedAt: loop.last.completedAt, outcome: loop.last.outcome, exitCode: loop.last.exitCode, failed: loop.last.failed } : null,
          failedRun: loop.failedRun ?? 0,
          stale: !!loop.stale,
          overdue: !!loop.overdue,
          passesToday: loop.passesToday ?? 0,
          failedToday: loop.failedToday ?? 0,
        } : null,
        bubble: bubbleFor({ bubble: bubbles[m.key], agent, latest: latestLine(agent, now), loop: loop && !loop.missing ? loop : null, now }),
        wake: last ? {
          id: last.id,
          at: new Date(last.createdAt).toISOString(),
          outcome: last.outcome,
          how: last.how,
          reason: last.missReason,
          sentAt: last.reportedAt ? new Date(last.reportedAt).toISOString() : null,
          outcomeAt: last.outcomeAt ? new Date(last.outcomeAt).toISOString() : null,
        } : null,
        wakesToday: mine.filter((w) => localDate(w.createdAt) === localDate(now)).length,
        next: aoNext(m, st, mine, now, watching),
      };
    });
    return view;
  }

  /** For Atlas: each always-on agent, what it did today, its bubble and whether a new one is due. */
  function alwaysOnContext(model) {
    const now = clock();
    const today = localDate(now);
    const bubbles = store.getSetting("always_on_bubbles") || {};
    const isToday = (at) => !!at && localDate(ms(at)) === today;
    return alwaysOnMarks().map((m) => {
      const agent = model.agents.find((a) => a.key === m.key) || null;
      const st = aoState(m, agent, now);
      const sessions = (agent?.sessionIds || [aoSession(m)]).map((id) => (id ? viewCache.get(id)?.view : null)).filter(Boolean);
      const intents = sessions.flatMap((v) => (v.intents || []).filter((x) => isToday(x.at))).sort((a, b) => ms(a.at) - ms(b.at)).slice(-6).map((x) => x.text);
      const results = sessions
        .map((v) => (v.task?.summary && isToday(v.task.at) ? v.task.summary : v.lastAssistant?.text && isToday(v.lastAssistant.at) ? v.lastAssistant.text : null))
        .filter(Boolean)
        .slice(0, 3)
        .map((t) => cut(plain(t), 300));
      const bubble = bubbles[m.key] || null;
      const loop = aoLoop(m, now);
      const loopAt = loop && !loop.missing && loop.signAt ? new Date(loop.signAt).toISOString() : null;
      return {
        agent_key: m.key,
        name: agent?.name || m.name || m.key,
        session_id: aoSession(m),
        state: st.state,
        last_activity_at: agent?.lastEventAt ?? null,
        today: { now_line: agent && isToday(agent.lastEventAt) ? agent.nowLine : null, todo: agent?.todo ?? null, intents, results },
        // Its loop, when the user set a loop check: when it last showed life, its last pass, and today's passes.
        loop: loop ? {
          missing: !!loop.missing,
          last_activity_at: loopAt,
          last_pass: loop.last ? { started_at: loop.last.startedAt, completed_at: loop.last.completedAt, outcome: loop.last.outcome } : null,
          passes_today: loop.passesToday ?? 0,
          failed_today: loop.failedToday ?? 0,
          failing_in_a_row: loop.failedRun ?? 0,
        } : null,
        bubble: bubble ? { text: bubble.text, at: new Date(bubble.at).toISOString() } : null,
        // Its loop counts as activity today too, so a quiet chat with a busy loop still gets a fresh bubble.
        bubble_due: bubbleDue({ bubble, lastEventAt: agent?.lastEventAt ?? null, now }) || bubbleDue({ bubble, lastEventAt: loopAt, now }),
      };
    });
  }

  // ---------- Atlas as the user's session manager (0.15) ----------
  // Atlas restarts sessions an app restart or crash cut off mid-task, when the user turned that on in their signed-in
  // browser (Settings, Atlas): their standing request, like an always-on mark. The hub picks the sessions and writes the
  // message; Atlas reads them with the token, sends each one message (queued) and reports back. Every restart ends in
  // the bell, quietly: it came back, or it didn't. Atlas is pinned first among the always-on agents, with a line on its
  // day; the hub can't wake Atlas itself (it wakes others through Atlas), so its card says whether it's live and how its
  // wake-up went.

  /** Every restart of the last week, newest first. */
  const restartList = () => {
    const list = store.getSetting("session_restarts");
    return Array.isArray(list) ? list.filter((r) => r && typeof r.id === "string" && Number.isFinite(r.createdAt)) : [];
  };
  function saveRestarts(list) {
    const cutoff = clock() - 7 * DAY_MS;
    store.setSetting("session_restarts", list.filter((r) => !r.outcome || r.createdAt >= cutoff).slice(0, 100));
    touchModel();
  }

  /** Sessions the hub never restarts, with why: Atlas and its own, and always-on agents (Atlas wakes those). */
  function restartSkips() {
    const skip = new Map();
    const atlas = plannerSessionId();
    for (const id of atlasWakeUps(app, atlas).sessionIds) skip.set(id, "it's Atlas's wake-up run");
    const curator = curatorSessionId();
    if (curator) skip.set(curator, "it's Atlas");
    if (atlas) skip.set(atlas, "it's Atlas");
    for (const m of alwaysOnMarks()) {
      for (const id of [m.sessionId, m.key.startsWith("project:") ? m.key.slice("project:".length) : null]) {
        if (id) skip.set(id, "it's always on, so Atlas wakes it when it stops");
      }
    }
    return skip;
  }

  /** Every session cut off mid-turn, with why it isn't due a restart (null when it is), oldest cut-off first. */
  function restartCandidates(model, now = clock()) {
    const skip = restartSkips();
    const runSessions = new Set((app.workflowRuns || []).map((r) => r.sessionId).filter(Boolean));
    const restarts = restartList();
    // A Project that waits on you (a member's question, say) isn't restarted: its coordinator could answer for you.
    const needs = new Set(model.agents.filter((a) => a.status === "needs").map((a) => a.key));
    return views().filter((v) => v.cutOffAt)
      .sort((a, b) => ms(a.cutOffAt) - ms(b.cutOffAt))
      .map((v) => ({ v, why: restartReason({ view: v, app, scheduledAt: model.scheduledTurns?.[v.id] ?? null, skip, restarts, runSessions, projectWaits: needs.has(`project:${v.id}`), now }) }));
  }

  /** Whether Atlas's restart message reached its session (as wakes judge it: a message from Atlas since it was made). */
  function restartReached(r) {
    return (store.sessions.get(r.sessionId)?.state?.fromAgents || []).some((f) => f.from === r.atlasId && ms(f.at) >= r.createdAt - 60_000);
  }

  /** Why a restart that's about to go out shouldn't any more, or null: the same rules, checked again as Atlas reads it. */
  function restartNow(r) {
    if (!planner.settings().atlas_restarts) return "you turned restarts off";
    const { model } = current();
    const v = views().find((x) => x.id === r.sessionId);
    if (!v || ms(v.cutOffAt) !== r.cutOffAt) return "it isn't cut off any more";
    const runSessions = new Set((app.workflowRuns || []).map((x) => x.sessionId).filter(Boolean));
    const needs = new Set(model.agents.filter((a) => a.status === "needs").map((a) => a.key));
    return restartReason({
      view: v, app, scheduledAt: model.scheduledTurns?.[v.id] ?? null, skip: restartSkips(), restarts: restartList().filter((x) => x.id !== r.id),
      runSessions, projectWaits: needs.has(`project:${v.id}`), now: clock(),
    });
  }

  /** The bell entry for a settled restart: it came back, or it didn't (and why). Quiet: no notification. */
  function announceRestart(r) {
    const atlas = orchestratorName();
    const back = r.outcome === "woke";
    const title = `“${cut(r.title || "A session", 80)}”`;
    planner.recordNudge({
      key: `restart:${r.id}`,
      kind: back ? "restart" : "restart-missed",
      day: planner.today(),
      title: back ? `${atlas} restarted ${title}` : `${title} didn't come back`,
      body: back
        ? `An app restart or crash cut it off at ${clockOf(r.cutOffAt)}. ${atlas} sent it one message to carry on${r.reportedAt ? ` at ${clockOf(r.reportedAt)}` : ""}, and it picked up.`
        : `An app restart or crash cut it off at ${clockOf(r.cutOffAt)}. ${r.missReason}. Open it in Copilot to pick it up.`,
      link: "#/team",
    }, true);
    log(`[agent-hub] restart ${r.id.slice(0, 8)} of ${r.sessionId.slice(0, 8)}: ${back ? "came back" : r.outcome}`);
  }

  /** Settles the restarts under way, like wakes: it came back (Atlas's message arrived, or it took a turn), or not. */
  function settleRestarts(now) {
    const list = restartList();
    const settled = [];
    let changed = false;
    // With restarts turned off, what's under way stops: nothing more is sent, and Atlas doesn't get a job it hadn't yet.
    const off = !planner.settings().atlas_restarts;
    for (const r of list) {
      if (r.outcome) continue;
      if (off && r.sent === null && !restartReached(r)) {
        Object.assign(r, { outcome: "cancelled", missReason: "you turned restarts off", outcomeAt: now });
        if (r.messageId && !list.some((x) => x.messageId === r.messageId && !x.outcome)) store.cancel(r.messageId);
        changed = true;
        continue;
      }
      const job = r.messageId ? store.getMessage(r.messageId) : null;
      if (job?.status === "delivered" && !r.deliveredAt) {
        r.deliveredAt = now;
        changed = true;
      }
      const rec = store.sessions.get(r.sessionId);
      const o = wakeOutcome(r, {
        live: sessionLive(r.sessionId),
        lastEventAt: rec?.state?.lastEventAt ?? null,
        received: rec?.state?.fromAgents || [],
        job,
        now,
        atlas: orchestratorName(),
      });
      if (!o) continue;
      Object.assign(r, { outcome: o.outcome, how: o.how ?? null, missReason: o.reason ?? null, outcomeAt: now });
      settled.push(r);
    }
    if (settled.length || changed) saveRestarts(list);
    for (const r of settled) announceRestart(r);
    return settled.map((r) => ({ id: r.id, sessionId: r.sessionId, outcome: r.outcome, how: r.how, reason: r.missReason }));
  }

  /** Puts the restarts in the hub, then sends Atlas the one job that points at them. */
  function sendRestarts(due, now) {
    const batchId = crypto.randomUUID();
    const atlasId = plannerSessionId();
    const recs = due.map(({ v }) => ({
      id: crypto.randomUUID(),
      batchId,
      sessionId: v.id,
      title: cut(v.title, 120),
      cutOffAt: ms(v.cutOffAt),
      rule: "cutoff",
      message: restartMessage(ms(v.cutOffAt)),
      createdAt: now,
      atlasId,
      messageId: null,
      deliveredAt: null,
      reportedAt: null,
      sent: null,
      report: null,
      outcome: null,
      how: null,
      missReason: null,
      outcomeAt: null,
    }));
    // Saved before the job goes out, so Atlas can read them as soon as it has the job.
    saveRestarts([...recs, ...restartList()]);
    const r = sendTrigger({ key: `restart:${batchId}`, kind: "restart", day: planner.today() });
    const list = restartList();
    const mine = list.filter((x) => x.batchId === batchId);
    for (const x of mine) {
      if (r.status === "sent") x.messageId = r.messageId;
      else Object.assign(x, { outcome: "missed", missReason: `${orchestratorName()} couldn't take the job: ${r.reason}`, outcomeAt: now });
    }
    saveRestarts(list);
    if (r.status !== "sent") for (const x of mine) announceRestart(x);
    return { batchId, sessions: mine.map((x) => x.sessionId), status: r.status, messageId: r.messageId ?? null };
  }

  /**
   * Restarts sessions an app restart or crash cut off: settles the ones under way, then, when the user turned restarts
   * on, in working hours and once Atlas is free, sends Atlas one job for up to 5 that are due (one batch at a time, at
   * most 10 a day). Returns what it did.
   */
  function tickRestarts() {
    if (closed) return null;
    const now = clock();
    const settled = settleRestarts(now);
    const s = planner.settings();
    if (!s.atlas_restarts) return { settled, sent: null };
    if (!s.atlas_triggers) return { settled, sent: null, waiting: "the hub's schedule for Atlas is off" };
    if (!inWatchHours(now, s)) return { settled, sent: null, waiting: "outside working hours" };
    const list = restartList();
    if (list.some((r) => !r.outcome)) return { settled, sent: null, waiting: "a restart is under way" };
    const used = list.filter((r) => localDate(r.createdAt) === localDate(now)).length;
    if (used >= MAX_RESTARTS_PER_DAY) return { settled, sent: null, waiting: `${MAX_RESTARTS_PER_DAY} restarts today` };
    const due = restartCandidates(current().model, now).filter((x) => !x.why).slice(0, Math.min(RESTART_BATCH, MAX_RESTARTS_PER_DAY - used));
    if (!due.length) return { settled, sent: null };
    const block = atlasBlock();
    if (block) {
      if (block.offline) wantAtlas(["restart"], now);
      return { settled, sent: null, waiting: block.reason };
    }
    const id = plannerSessionId();
    if (id && atlasOnLastJob(id)) return { settled, sent: null, waiting: `${orchestratorName()} is on another job` };
    return { settled, sent: sendRestarts(due, now) };
  }

  /** Atlas's pinned card: whether it's live, how its wake-up went, today's restarts and a line on its day. */
  let atlasLine = { text: null, at: 0 };
  function atlasPinView(model) {
    const id = plannerSessionId();
    if (!id) return null;
    const now = clock();
    const s = planner.settings();
    const v = viewCache.get(id)?.view || null;
    const live = sessionLive(id);
    const today = localDate(now);
    const mine = restartList().filter((r) => localDate(r.createdAt) === today);
    const needs = model.review.items.filter((i) => BLOCKING.has(i.type));
    const oldest = needs.reduce((a, i) => (ms(i.since) && (!a || ms(i.since) < a) ? ms(i.since) : a), 0) || null;
    const due = restartCandidates(model, now).filter((x) => !x.why).length;
    const watch = watchList({ views: views(), skip: new Set(restartSkips().keys()), now });
    const planAt = planner.plans(today).find((p) => p.kind !== "fallback")?.at ?? null;
    const wake = wakeView();
    const text = atlasBubble({
      planAt,
      restarts: { sent: mine.filter((r) => r.sent === true || r.outcome === "woke").length, missed: mine.filter((r) => r.outcome === "missed").length },
      needs: { count: needs.length, oldestAt: oldest },
      failed: watch.failed.length,
      // Cut off mid-task and due a restart that hasn't gone out (restarts off, or outside working hours).
      cutOff: due,
      now,
    });
    // The line's time is when it last changed, so an unchanged state isn't pushed again.
    if (text !== atlasLine.text) atlasLine = { text, at: now };
    return {
      key: "atlas",
      name: orchestratorName(),
      emoji: ATLAS_EMOJI,
      emojiName: "Octopus",
      sessionId: id,
      live,
      state: !live ? "offline" : v?.state === "working" ? "working" : v?.state === "needs_input" ? "needs" : "idle",
      // Its wake-up workflow's latest run (the app's, which the hub can't send): woke it, pending, or missed with why.
      wake: wake?.last ? { outcome: wake.last.outcome, at: wake.last.at, reason: wake.last.reason ?? null } : null,
      wakeUps: !!wake,
      nextWakeAt: model.schedule.filter((x) => x.wakesAtlas && x.nextRunAt && !x.paused).map((x) => x.nextRunAt).sort()[0] ?? null,
      bubble: { text, at: new Date(atlasLine.at).toISOString() },
      restarts: {
        on: !!s.atlas_restarts,
        today: mine.length,
        back: mine.filter((r) => r.outcome === "woke").length,
        missed: mine.filter((r) => r.outcome === "missed").length,
        due,
      },
      jury: { on: !!s.jury },
    };
  }

  /** For Atlas's wake-up workflow: whether Atlas is live, and whether a run should message it. */
  function atlasHealth() {
    const id = plannerSessionId();
    const live = id ? sessionLive(id) : false;
    const block = atlasBlock();
    // A job held back because Atlas isn't running, in the last 20 minutes: what a wake-up is for. An unloaded Atlas
    // with nothing to do isn't woken (each wake is one of its large turns).
    const jobs = !live && clock() - atlasWants.at < ATLAS_WANT_MS ? atlasWants.kinds : [];
    const name = orchestratorName();
    return {
      ok: true,
      hub: { version: VERSION },
      atlas: {
        session_id: id ?? null,
        name,
        live,
        // Message Atlas only when this is true: it's set, not running, the kill switch is off, and a job waits for it.
        wake_needed: !!id && !live && !killSwitchOn() && jobs.length > 0,
        why: !id ? "no planner session is set" : live ? (block ? block.reason : "it's running") : killSwitchOn() ? "the kill switch is on"
          : jobs.length ? `${name} isn't running, and ${jobs.join(", ")} ${jobs.length === 1 ? "waits" : "wait"} for it` : `${name} isn't running, and nothing waits for it`,
        waiting_jobs: jobs,
      },
    };
  }

  // The jobs held back because Atlas isn't running, and when (its schedule, always-on wakes, restarts, checks).
  const ATLAS_WANT_MS = 20 * 60_000;
  let atlasWants = { at: 0, kinds: [] };
  // GET /api/atlas/health's answers of the last day, newest last: { at, wake }. Kept in hub.db, so a restart doesn't
  // turn the wake-up's quiet runs into misses.
  const healthChecks = (Array.isArray(store.getSetting("atlas_health_checks")) ? store.getSetting("atlas_health_checks") : [])
    .filter((c) => Number.isFinite(c?.at) && clock() - c.at < DAY_MS).slice(-50);
  function wantAtlas(kinds, now = clock()) {
    const fresh = now - atlasWants.at < ATLAS_WANT_MS ? atlasWants.kinds : [];
    atlasWants = { at: now, kinds: [...new Set([...fresh, ...kinds])].slice(0, 8) };
  }

  // ---------- Atlas's jury (0.15) ----------
  // In its curation pass, when new items wait, Atlas runs three short-lived reviewers on them and posts their votes with
  // the token (PUT /api/jury/votes), before the user acts. The hub keeps the votes, captures what the user then chose
  // (the sidecar's report, else the session's log), and keeps score. A kind of item the user turned on in their browser
  // (only once the report says it earned it) goes ahead without a click after a 10-minute heads-up, through the same
  // answer and review paths the dashboard uses. The token itself never acts.
  const juryCache = new Map(store.juryOpen().map((x) => [x.id, x]));
  const REVIEWER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/;
  const juryAutonomy = () => store.getSetting("jury_autonomy") || {};
  // The kinds the jury may handle without a click: ones you turned on that are still earned (a kind's evidence can age
  // out of the 120 days the hub keeps, and then it stops, as tickJury tells you).
  const enabledKinds = () => new Set(juryReportNow().kinds.filter((k) => k.on && k.eligible).map((k) => k.kind));
  // What the hub can do for an option: answer with a choice, approve a plan, send or decline a form, mark a result read.
  const executable = (item, option) => (item.type === "question" ? /^c\d+$/.test(option) : item.type === "plan" ? option === "approve"
    : item.type === "form" ? option === "defaults" || option === "decline" : option === "mark_read");
  let reportCache = null;
  const answerReads = new Map();

  /** The report card: settled items against the user's own decisions (jury.mjs report), cached for 30 seconds. */
  function juryReportNow(fresh = false) {
    if (!fresh && reportCache && Date.now() - reportCache.at < 30_000) return reportCache.value;
    const settled = store.jurySettled(0).map((it) => ({
      ...it,
      decidedAt: it.leftAt || it.settledAt,
      juryText: optionText(it, unanimous(it.votes)),
      youText: optionText(it, it.outcome?.option),
    }));
    const on = Object.fromEntries(Object.entries(juryAutonomy()).map(([k, v]) => [k, !!v?.on]));
    const value = { ...juryReport(settled, { on }), open: juryCache.size };
    reportCache = { at: Date.now(), value };
    return value;
  }

  /** Adds a jury item for each judgeable thing that waits on the user, the first time it's seen. */
  function juryRegister(model, now) {
    if (!planner.settings().jury) return 0;
    const aoKeys = new Set(alwaysOnMarks().map((m) => m.key));
    const atlasIds = atlasSessionIds();
    let added = 0;
    for (const i of model.review.items) {
      // What Atlas itself asks is never the jury's: Atlas posts the votes.
      if (atlasIds.has(i.sessionId)) continue;
      const w = i.requestId ? viewCache.get(i.sessionId)?.view?.waiting?.find((x) => x.requestId === i.requestId) ?? null : null;
      const resultAt = ms(i.since) || null;
      const v = viewCache.get(i.sessionId)?.view;
      const item = juryItemOf(i, w, { ao: aoKeys.has(i.agentKey), resultAt, fullText: w ? null : sessionResultText(i.sessionId, resultAt), autoApprove: v?.autoApprove ?? null });
      if (!item || juryCache.has(item.id) || store.juryItem(item.id)) continue;
      if (!store.juryAdd(item, now)) continue;
      juryCache.set(item.id, { ...item, createdAt: now, leftAt: null, settledAt: null, outcome: null, kind: null, act: null, votes: [] });
      added += 1;
    }
    if (added) touchModel();
    return added;
  }

  /** Atlas's own sessions: the curator, the planner, an orchestrator from before, and its wake-up runs. */
  function atlasSessionIds() {
    const atlas = plannerSessionId();
    return new Set([curatorSessionId(), atlas, legacyOrchestrator(), ...atlasWakeUps(app, atlas).sessionIds].filter(Boolean));
  }

  /** A session's result at a time, whole (the review item keeps only its start), for the guard. */
  function sessionResultText(sessionId, at) {
    const v = viewCache.get(sessionId)?.view;
    if (!v || !at) return null;
    if (v.task?.summary && ms(v.task.at) === at) return v.task.summary;
    if (v.lastAssistant?.text && ms(v.lastAssistant.at) === at) return v.lastAssistant.text;
    return null;
  }

  /** A result item's live review item: the one with this result, whatever its type is now (a PR may show up later). */
  const liveResult = (item, model) => model.review.items.find((i) => i.taskId === item.taskId && ["result", "pr", "error"].includes(i.type) && ms(i.since) === item.resultAt) ?? null;

  /**
   * A result's PRs, failure and ask can change after it's first seen (Atlas flags an ask in the same pass it votes, a
   * PR shows up late): the item reads them from the live review item, with the guard's verdict on its whole text.
   * One whose agent isn't always on any more stays with the user.
   */
  function juryResultNow(item, model, aoKeys) {
    const live = liveResult(item, model);
    if (!live) return null;
    if (!aoKeys.has(live.agentKey)) return { ...item, extra: { ...item.extra, held: "its agent isn't always on any more" } };
    return juryItemOf(live, null, { ao: true, resultAt: item.resultAt, fullText: sessionResultText(item.sessionId, item.resultAt) });
  }

  /** Whether the item still waits on the user: its request is open, or its result is still the one in To review. */
  function juryWaits(item, model) {
    if (item.type === "result") return !!liveResult(item, model);
    return model.review.items.some((i) => i.id === item.id);
  }

  /**
   * What the user chose on an item that stopped waiting: a decision for jury.mjs outcomeOf, `{ why }` when there's
   * nothing to score, or null while the hub can't tell yet. A question, form or plan: what the sidecar reported (0.7+),
   * checked against the tool's own result for an answer autopilot gave or one predicted while they were away; else the
   * tool's result in the session's log. A result: opened or marked reviewed (read), or a reply to its session.
   */
  function juryDecision(item, model, now) {
    if (item.act?.doneAt) {
      // Until its sidecar says how the answer went, wait: one it refused isn't the jury's (juryAnswerOutcome settles
      // it first, in the same tick).
      const m = item.act.messageId ? store.getMessage(item.act.messageId) : null;
      if (m && !item.act.deliveredAt && !["failed", "cancelled", "expired"].includes(m.status)) return null;
      return item.act.via === "do-it" ? { pick: item.act.option, via: "do-it" } : { why: "the jury handled it", via: "jury" };
    }
    if (item.type === "result") {
      const t = model.tasks.find((x) => x.id === item.taskId);
      const newer = t?.result && ms(t.result.at) !== item.resultAt ? ms(t.result.at) : null;
      // Your own words to its session after this result (and not after a newer one) are a reply. This comes first: a
      // message result leaves the model once you reply to it.
      if (t && ms(t.promptedAt) > item.resultAt && !(newer && newer < ms(t.promptedAt))) return { replied: true };
      if (!t?.result || newer) return { why: "a newer result replaced it" };
      const r = t.reviewed;
      if (!r) return now - item.leftAt > CAPTURE_MS ? { why: "it left To review" } : null;
      if (r.resolution === "Replied in Copilot") return { replied: true };
      if (r.inferred || r.unread || !r.at) return { why: String(r.resolution || "not opened").toLowerCase() };
      return now - ms(r.at) >= REPLY_GRACE_MS ? { read: true } : null;
    }
    const st = store.sessions.get(item.sessionId)?.state;
    const tool = item.type === "plan" ? "exit_plan_mode" : "ask_user";
    const a = (st?.answers || []).find((x) => x.requestId === item.requestId) || null;
    const data = answerData(item, a);
    // A jury or Do it answer the hub took back while it was unclear whether it went out (its sidecar timed out or never
    // confirmed it) that went through after all is that one, not the user's: it isn't scored as theirs. After a
    // definite refusal, the same answer is the user's own.
    if (item.act?.revertedAt && item.act.ambiguous && data && ms(a.at) >= (item.act.sentAt ?? 0) - 1000 && outcomeOf(item, data)?.option === item.act.option) {
      planner.recordNudge({
        key: `jury-landed:${item.id}`,
        kind: "jury",
        day: planner.today(),
        title: `${item.act.via === "jury" ? "The jury's" : "Your Do it"} answer to “${cut(item.title, 60)}” went through after all`,
        body: `It reached the session after its sidecar said it hadn't (${cut(item.act.why || "no reason given", 120)}).`,
        link: "#/review",
      }, true);
      return item.act.via === "do-it" ? { pick: item.act.option, via: "do-it" } : { why: "the jury handled it", via: "jury" };
    }
    const fields = item.extra?.fields ?? null;
    const parse = (r) => decisionFromResult(tool, { text: r.head, detailed: r.detailed, success: r.success, fields });
    // The call that returned closest to when the request was settled, seconds either way: a root call returns right
    // after its answer, two calls in a row return seconds apart, and a sub-agent's own call isn't tracked at all.
    const closestTo = (list) => (!a ? null : list.filter((r) => Math.abs(ms(r.at) - ms(a.at)) <= 10_000)
      .sort((x, y) => Math.abs(ms(x.at) - ms(a.at)) - Math.abs(ms(y.at) - ms(a.at)))[0] ?? null);
    // The tool's own result: the one this request's call returned, else (no call id) the one closest to when it was settled.
    const results = (st?.toolResults || []).filter((r) => r.tool === tool);
    const near = a?.toolCallId ? results.find((r) => r.toolCallId === a.toolCallId) ?? null : closestTo(results);
    // The tool's result from the session's log, at most every 30 seconds per item: the call is this request's own (its
    // id), else the one that returned closest to when it was settled, else (no record at all) the newest asking the
    // same since it was asked. Undefined while it isn't time to read again.
    const fromLog = () => {
      const last = answerReads.get(item.id) || 0;
      if (now - last < 30_000) return undefined;
      answerReads.set(item.id, now);
      const asked = ms(a?.since) || ms(item.since) || item.createdAt;
      const calls = readAnswers(cpHome, item.sessionId, new Date(asked - 60_000).toISOString()).filter((c) => c.tool === tool);
      const head = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 50);
      const byId = (id) => (id ? calls.find((c) => c.toolCallId === id) : null);
      const call = byId(a?.toolCallId) || closestTo(calls) || byId(near?.toolCallId)
        || (!a ? calls.filter((c) => head(c.question) && head(c.question) === head(item.text)).at(-1) : null);
      return call ? decisionFromResult(tool, { text: call.head, detailed: call.detailed, success: call.success, fields: call.fields || fields }) : null;
    };
    if (data) {
      let said = near ? parse(near) : null;
      if (!near) {
        // A root call's result follows its answer within a second. A sub-agent's isn't tracked (nor one whose start
        // the hub missed): after a minute, its result comes from the log, since only the result says whether the
        // answer was predicted while the user was away or autopilot's. Without it, it isn't scored.
        if (now - ms(a.at) < 60_000) return null;
        const logged = fromLog();
        if (logged === undefined) return null;
        if (!logged) return now - ms(a.at) > CAPTURE_MS ? { why: "the hub couldn't check how it was answered" } : null;
        said = logged;
      }
      if (said?.auto || said?.predicted) return said;
      // An approval reported without how: the tool's own result says which mode you're in now.
      return item.type === "plan" && data.approved && !data.action && said?.mode ? { ...data, mode: said.mode } : data;
    }
    if (near) {
      const said = parse(near);
      if (said) return said;
    }
    // A sidecar before 0.7 says only that it was settled: read the tool's result from the session's log, for half an hour.
    const logged = fromLog();
    if (logged) return logged;
    return now - (item.leftAt || now) > CAPTURE_MS ? { why: a ? "its answer wasn't found" : "it went away unanswered" } : null;
  }

  /** Answers an item the way the dashboard would: its choice, the plan approved, the form sent, the result marked read. */
  function juryDo(item, option, via, now, model = null) {
    if (via === "jury" && atlasSessionIds().has(item.sessionId)) throw new HttpError(409, "It stays with you: Atlas asked it.");
    if (item.type === "result") {
      // The jury checks the result as it is now: still an always-on agent's, no ask, PR or failure, and its whole text.
      if (via === "jury") {
        const fresh = juryResultNow(item, model || current().model, new Set(alwaysOnMarks().map((m) => m.key)));
        const why = !fresh ? "it isn't waiting for you any more" : itemKind(fresh) !== "routine-result" ? "it asks you something, failed or has a PR" : fresh.extra?.held;
        if (why) throw new HttpError(409, `It stays with you: ${why}.`);
      } else if (!liveResult(item, model || current().model)) {
        // Do it marks only the result the jury judged: a newer one in its place is yours to read.
        throw new HttpError(409, "This result isn't the one waiting any more: a newer one replaced it.");
      }
      const resolution = via === "jury" ? "Marked read by the jury" : "Marked reviewed";
      store.setOverride(`task:${item.taskId}`, { reviewedAt: new Date(now).toISOString(), resolution });
      store.logReview({ taskId: item.taskId, agentKey: item.agentKey, title: item.title, kind: "result", resolution });
      touchModel();
      return;
    }
    const view = buildView(item.sessionId);
    if (view.running === false || !view.live) throw new HttpError(409, "This session's sidecar isn't connected. Answer it in the Copilot app.");
    const w = view.waiting.find((x) => x.requestId === item.requestId);
    if (!w) throw new HttpError(409, "This request is no longer pending.");
    if (answerBlock(w, view)) throw new HttpError(409, "This request can only be answered in the Copilot app.");
    if (store.answerFor(item.sessionId, item.requestId)) throw new HttpError(409, "This request was already answered from the dashboard.");
    // A plan is approved only in interactive mode (see jury.mjs), never in the autopilot mode it may recommend.
    if (item.type === "plan" && !(Array.isArray(w.actions) && w.actions.includes("interactive"))) throw new HttpError(409, "It stays with you: it can't be approved in interactive mode.");
    if (item.type === "plan" && view.autoApprove !== false) throw new HttpError(409, "It stays with you: its session approves tool permissions on its own, so nothing would ask after the approval.");
    const raw = item.type === "question" ? { answer: optionText(item, option) }
      : item.type === "plan" ? { approved: true, selectedAction: "interactive" }
      : option === "decline" ? { action: "decline" } : { action: "accept", content: item.extra?.defaults || {} };
    // A question's answer is one of its live choices, the very one the jury picked: never text of its own.
    if (item.type === "question") {
      const n = item.options.findIndex((o) => o.id === option);
      if (n < 0 || !Array.isArray(w.choices) || w.choices[n] !== raw.answer) throw new HttpError(409, "It stays with you: its choices changed since the jury judged it.");
    }
    // Before the jury acts, the guard reads the live request whole: its question, plan or form, and the answer it'd give.
    if (via === "jury") {
      const held = heldBy([w.kind === "elicitation" ? formWords(w) : w.text, w.planContent, raw.answer, raw.content ? guardText(raw.content) : null].filter(Boolean).join("\n"))
        || cutShort(w.text, w.planContent, raw.answer) || saidHold(w);
      if (held) throw new HttpError(409, `It stays with you: ${held}.`);
      // Only a 0.7 sidecar checks the answer against the runtime's own request (see judgedPrint), and reports every answer.
      if (!versionAtLeast(store.sessions.get(item.sessionId)?.sidecar?.version, JURY_SIDECAR)) {
        throw new HttpError(409, `It stays with you: its Agent Hub sidecar is older than ${JURY_SIDECAR}; reload its extensions.`);
      }
    }
    const response = validateAnswer(w.kind, w, raw);
    // Under its own key: a sidecar before 0.7 finds no `response` and refuses it ("malformed answer") rather than answer
    // unchecked, whatever version the hub was told.
    const message = store.createMessage(item.sessionId, "answer", JSON.stringify({ requestId: item.requestId, kind: w.kind, judged: judgedPrint(w, raw), judgedResponse: response }), null, item.requestId);
    touchModel();
    return message.id;
  }

  /**
   * How a jury or Do it answer went, once its sidecar says: one it refused (the request changed, or wasn't pending any
   * more), that never went out, or whose sidecar never confirmed it (gone mid-answer) isn't the jury's after all,
   * unless the session reported that very answer since it was sent. It stays with the user, the bell says why, and
   * what they then choose is scored.
   */
  function juryAnswerOutcome(item, now) {
    const act = item.act;
    if (!act?.doneAt || !act.messageId || act.deliveredAt) return;
    const m = store.getMessage(act.messageId);
    if (!m) return;
    const landed = () => {
      act.deliveredAt = now;
      store.jurySave(item);
    };
    if (m.status === "delivered") return landed();
    const over = ["failed", "cancelled", "expired"].includes(m.status) || (m.status === "unconfirmed" && now - act.doneAt >= 2 * 60_000);
    if (!over) return;
    // Unclear whether it went out (its sidecar timed out, or never confirmed it) or a definite no (refused, never taken).
    const ambiguous = m.status === "unconfirmed" || (m.status === "failed" && /\btime(?:d)?[ -]?out\b/i.test(m.error || ""));
    // It went through all the same (a sidecar that timed out while the runtime still answered).
    if (ambiguous && juryAnswerLanded(item, act.doneAt)) return landed();
    // Not confirmed, and not seen to land: it's over, and the user's own answer from the dashboard isn't blocked by it.
    if (m.status === "unconfirmed") store.ack(m.id, { phase: "failed", error: "its sidecar never confirmed it" });
    const why = cut(store.getMessage(m.id)?.error || m.error || `its answer was ${m.status}`, 200);
    Object.assign(act, { sentAt: act.doneAt, doneAt: null, revertedAt: now, stoppedAt: now, why, ambiguous });
    store.jurySave(item);
    planner.recordNudge({
      key: `jury-failed:${item.id}:${now}`,
      kind: "jury",
      day: planner.today(),
      title: act.via === "jury" ? `The jury couldn't answer “${cut(item.title, 60)}”` : `Your Do it on “${cut(item.title, 60)}” didn't go through`,
      body: `${why}. It waits for you.`,
      link: "#/review",
    }, true);
    log(`[agent-hub] jury answer for ${item.id.slice(0, 40)} ${m.status}`);
    touchModel();
  }

  /** The decision a session reported for a request (reducer answers), in outcomeOf's terms, or null. */
  function answerData(item, a) {
    if (!a) return null;
    if (item.type === "question") return typeof a.answer === "string" ? { answer: a.answer, freeform: !!a.freeform } : null;
    if (item.type === "plan") return typeof a.approved === "boolean" ? { approved: a.approved, action: a.action ?? null } : null;
    return typeof a.action === "string" ? { action: a.action, content: a.content ?? null } : null;
  }

  /** Whether the session reported the jury's own answer for this item since `since`. */
  function juryAnswerLanded(item, since) {
    const a = (store.sessions.get(item.sessionId)?.state?.answers || []).find((x) => x.requestId === item.requestId);
    const data = answerData(item, a);
    return !!data && ms(a.at) >= since - 1000 && outcomeOf(item, data)?.option === item.act?.option;
  }


  /**
   * Puts a kind back to shadow scoring: the jury won't handle it on its own until the user turns it on again. Because
   * you chose differently (`item` and `outcome`), or because it isn't earned any more (its evidence aged out).
   */
  function juryKindOff(kind, item, outcome, now) {
    const all = { ...juryAutonomy() };
    if (!all[kind]?.on) return;
    const differed = !!item && !!outcome;
    all[kind] = { on: false, at: new Date(now).toISOString(), why: differed ? "you chose differently" : "it isn't earned any more" };
    store.setSetting("jury_autonomy", all);
    reportCache = null;
    planner.recordNudge({
      key: `jury-off:${kind}:${now}`,
      kind: "jury",
      day: planner.today(),
      title: `${KINDS[kind]}: back to shadow scoring`,
      body: differed
        ? `On “${cut(item.title, 80)}” you chose “${cut(optionText(item, outcome.option), 80)}”, not the jury's “${cut(optionText(item, unanimous(item.votes)), 80)}”, so the jury won't handle these on its own until you turn them on again.`
        : "The jury no longer has 20 of your recent decisions, 95% matched and no miss in the last 10, for these, so it won't handle them on its own until it earns them again and you turn them on.",
      link: "#/settings",
    }, true);
    log(`[agent-hub] jury: ${kind} back to shadow scoring (${differed ? "you chose differently" : "no longer earned"})`);
  }

  function jurySettle(item, outcome, now) {
    item.kind = itemKind(item, item.votes);
    item.outcome = outcome;
    item.settledAt = now;
    store.jurySave(item);
    juryCache.delete(item.id);
    answerReads.delete(item.id);
    reportCache = null;
    // A unanimous jury that missed you on a kind you turned on (a heads-up you answered differently, say) puts it back.
    const pick = unanimous(item.votes);
    if (outcome.scored && pick && pick !== outcome.option && juryAutonomy()[item.kind]?.on) juryKindOff(item.kind, item, outcome, now);
    touchModel();
  }

  /** How many answers the jury sent today, for its daily cap: also ones taken back since (they may still land). */
  function juryActsToday(now) {
    const day = localDate(now);
    const done = (x) => {
      const sent = x.act?.doneAt ?? x.act?.sentAt;
      return !!sent && x.act.via === "jury" && localDate(sent) === day;
    };
    return [...juryCache.values()].filter(done).length + store.jurySettled(now - DAY_MS).filter(done).length;
  }

  /**
   * The jury's tick: adds new items, gives a heads-up on (and later acts on) what a unanimous jury may handle, and
   * settles what stopped waiting against what the user chose. Returns what it did.
   */
  function tickJury() {
    if (closed) return null;
    const now = clock();
    const { model } = current();
    const juryOn = !!planner.settings().jury;
    const added = juryRegister(model, now);
    const acted = [];
    const settled = [];
    // First, what stopped waiting is settled against what you chose: a miss puts its kind back to shadow scoring before
    // anything of that kind could go ahead below, in this same tick.
    const waiting = [];
    for (const item of [...juryCache.values()]) {
      juryAnswerOutcome(item, now);
      if (juryWaits(item, model)) {
        if (item.leftAt) {
          // It came back (you reopened it, say): it shows again and is scored when it leaves, but the jury won't act on it.
          item.leftAt = null;
          answerReads.delete(item.id);
          if (!item.act?.doneAt && !item.act?.stoppedAt) item.act = { ...(item.act || {}), stoppedAt: now, why: "it came back after it left, so it stays with you" };
          store.jurySave(item);
          touchModel();
        }
        waiting.push(item);
        continue;
      }
      if (!item.leftAt) {
        item.leftAt = now;
        // A heads-up on something that stopped waiting is over; if it comes back, it stays with you.
        if (item.act && !item.act.doneAt && !item.act.stoppedAt && !item.act.cancelledAt) Object.assign(item.act, { stoppedAt: now, why: "it stopped waiting" });
        store.jurySave(item);
        touchModel();
      }
      const d = juryDecision(item, model, now);
      if (!d) continue;
      const outcome = d.via === "do-it" ? { option: d.pick, scored: true, via: "do-it" }
        : d.why ? { option: null, scored: false, why: d.why, via: d.via ?? null }
        : outcomeOf(item, d) ?? { option: null, scored: false, why: "its answer didn't fit the item" };
      jurySettle(item, outcome, now);
      settled.push(item.id);
    }
    // A kind you turned on that isn't earned any more (its evidence aged out) goes back to shadow scoring, with a bell.
    // While any kind is on, the tick reads the report fresh, so what it acts on is never older than the tick.
    if (Object.values(juryAutonomy()).some((v) => v?.on)) for (const k of juryReportNow(true).kinds) if (k.on && !k.eligible) juryKindOff(k.kind, null, null, now);
    // With the jury off in Settings, nothing goes ahead: heads-ups are called off and none start.
    const enabled = juryOn ? enabledKinds() : new Set();
    const aoKeys = new Set(alwaysOnMarks().map((m) => m.key));
    for (const item of waiting) {
      // A result's ask, PRs and failure as they are now.
      if (item.type === "result") item.extra = juryResultNow(item, model, aoKeys)?.extra ?? item.extra;
      const kind = itemKind(item, item.votes);
      const open = item.act && !item.act.doneAt && !item.act.stoppedAt && !item.act.cancelledAt;
      if (open) {
        const ok = actFor(item, item.votes, kind, enabled);
        const why = !juryOn ? "the jury is off" : ok.blocked || (now >= item.act.at && juryActsToday(now) >= MAX_ACTS_PER_DAY ? `the jury handled ${MAX_ACTS_PER_DAY} today` : null);
        if (why) Object.assign(item.act, { cancelledAt: now, why });
        else if (now >= item.act.at) {
          try {
            const messageId = juryDo(item, item.act.option, "jury", now, model);
            Object.assign(item.act, { doneAt: now, via: "jury", messageId: messageId ?? null });
            acted.push(item.id);
            planner.recordNudge({
              key: `jury:${item.id}`,
              kind: "jury",
              day: planner.today(),
              title: `The jury chose “${cut(optionText(item, item.act.option), 60)}” for “${cut(item.title, 60)}”`,
              body: `All ${JURY_SIZE} reviewers picked it, and you let the jury handle ${KINDS[kind].toLowerCase()}.`,
              link: "#/review",
            }, true);
            log(`[agent-hub] jury acted on ${item.id.slice(0, 40)} (${kind})`);
          } catch (err) {
            // Refused on the live request (it stays with you, its sidecar is old or gone): for good, not re-armed.
            Object.assign(item.act, { stoppedAt: now, why: cut(err?.message || String(err), 200) });
          }
        } else continue;
        store.jurySave(item);
        touchModel();
      } else if (juryOn && (!item.act || (item.act.cancelledAt && !item.act.stoppedAt && !item.act.doneAt)) && item.votes.length >= JURY_SIZE
        && juryActsToday(now) < MAX_ACTS_PER_DAY) {
        // A heads-up called off (the kind was turned off, say) can start again once it may; one you stopped can't. The
        // jury answers only through a 0.7 sidecar.
        const live = item.type === "result" || (!!model.review.items.find((i) => i.id === item.id)?.answerable
          && versionAtLeast(store.sessions.get(item.sessionId)?.sidecar?.version, JURY_SIDECAR));
        const ok = actFor(item, item.votes, kind, enabled);
        if (!ok.blocked && live) {
          item.act = { at: now + HEADS_UP_MS, option: ok.option, kind };
          store.jurySave(item);
          touchModel();
        }
      }
    }
    return { added, acted, settled };
  }

  /** Atlas's view of the jury in the curator context: the items waiting for votes, each with the user's past choices. */
  function juryContext(model) {
    const s = planner.settings();
    if (!s.jury) return { on: false };
    const names = new Map(model.agents.map((a) => [a.key, a.name]));
    const past = store.jurySettled(clock() - 60 * DAY_MS).filter((x) => x.outcome?.scored).reverse();
    const r = juryReportNow();
    return {
      on: true,
      size: JURY_SIZE,
      models: s.jury_models,
      items: [...juryCache.values()].filter((x) => !x.leftAt && x.votes.length < JURY_SIZE).slice(0, 12).map((x) => ({
        id: x.id,
        type: x.type,
        agent: names.get(x.agentKey) || x.agentKey,
        title: x.title,
        text: x.text,
        // What the agent said just before it asked: data, like the text.
        said: x.extra?.said ?? undefined,
        options: x.options,
        default: x.def,
        plan: x.type === "plan" ? x.extra?.plan ?? null : undefined,
        form_fields: x.type === "form" ? x.extra?.fields ?? null : undefined,
        voted: x.votes.map((v) => v.reviewer),
        // The user's own choices on similar items: the same agent's first, then others of the same type.
        past: [...past.filter((p) => p.type === x.type && p.agentKey === x.agentKey), ...past.filter((p) => p.type === x.type && p.agentKey !== x.agentKey)]
          .slice(0, 3).map((p) => ({ text: cut(p.text, 160), chose: optionText(p, p.outcome.option) })),
      })),
      report: { kinds: r.kinds.filter((k) => k.decisions).map((k) => ({ kind: k.kind, decisions: k.decisions, matched: k.matched, eligible: k.eligible, on: k.on })) },
    };
  }

  /** The jury on the dashboard: each waiting item's line, votes and reasons, "Do it", and a heads-up before it acts. */
  function juryStateView(model) {
    const out = {};
    for (const item of juryCache.values()) {
      if (item.leftAt || !item.votes.length) continue;
      // A result's verdict is shown only on that result, not on a newer one in its place.
      if (item.type === "result" && !liveResult(item, model)) continue;
      const pick = unanimous(item.votes);
      const kind = itemKind(item, item.votes);
      // Do it answers through a 0.7 sidecar only: it checks the request is the one judged before it answers.
      const live = item.type === "result" || (!!model.review.items.find((i) => i.id === item.id)?.answerable
        && versionAtLeast(store.sessions.get(item.sessionId)?.sidecar?.version, JURY_SIDECAR));
      const act = item.act && !item.act.doneAt && !item.act.stoppedAt && !item.act.cancelledAt ? item.act : null;
      out[item.type === "result" ? `${item.taskId}#result` : item.id] = {
        id: item.id,
        line: juryLine(item, item.votes),
        votes: item.votes.map((v) => ({ reviewer: v.reviewer, option: optionText(item, v.option), reason: v.reason ?? null })),
        kind,
        doIt: pick && live && executable(item, pick) ? cut(optionText(item, pick), 80) : null,
        act: act ? { at: new Date(act.at).toISOString(), option: cut(optionText(item, act.option), 80) } : null,
        // Why a heads-up didn't go ahead (you stopped it, or the live request held it), for the line's tooltip.
        stopped: item.act?.stoppedAt && !item.act.doneAt ? cut(item.act.why || "", 160) || null : null,
        guard: pick ? juryGuard(item, pick, kind) : null,
      };
    }
    return { on: !!planner.settings().jury, items: out };
  }

  /**
   * Atlas posts its reviewers' votes (agent token): `{ reviewers: [{ reviewer: "<model>", votes: [{ item_id, option,
   * kind, reason }] }] }`. Only for items still waiting on the user, three reviewers an item, and each reviewer's first
   * vote stands. A vote that doesn't fit is refused on its own, with why; the rest are taken.
   */
  async function putJuryVotes(req, res) {
    const body = await readJson(req, 64_000);
    if (!planner.settings().jury) throw new HttpError(409, "The jury is off (Settings, Atlas).");
    const list = body.reviewers;
    if (!Array.isArray(list) || !list.length || list.length > JURY_SIZE) fail(`reviewers must be a list of 1 to ${JURY_SIZE}`);
    const taken = [];
    const refused = [];
    const now = clock();
    for (const [n, r] of list.entries()) {
      const at = `reviewers[${n}]`;
      if (!r || typeof r !== "object" || Array.isArray(r)) fail(`${at} must be an object`);
      const reviewer = typeof r.reviewer === "string" ? r.reviewer.trim() : "";
      if (!REVIEWER_RE.test(reviewer)) fail(`${at}.reviewer must be the reviewer's model name, like claude-haiku-5.5`);
      if (!Array.isArray(r.votes) || r.votes.length > 50) fail(`${at}.votes must be a list of at most 50`);
      for (const v of r.votes) {
        const id = typeof v?.item_id === "string" ? v.item_id : "";
        const item = juryCache.get(id);
        const no = (why) => refused.push({ item_id: cut(id, 120), reviewer, why });
        if (!item) {
          no("it isn't an item waiting for the jury");
          continue;
        }
        if (item.leftAt) {
          no("the user already decided it");
          continue;
        }
        if (item.votes.some((x) => x.reviewer === reviewer)) {
          no("this reviewer already voted on it");
          continue;
        }
        if (item.votes.length >= JURY_SIZE) {
          no(`it has ${JURY_SIZE} votes already`);
          continue;
        }
        let vote;
        try {
          vote = checkVote(item, v);
        } catch (err) {
          no(err.message);
          continue;
        }
        if (!store.juryVote(item.id, reviewer, vote, now)) continue;
        item.votes.push({ reviewer, at: now, ...vote });
        taken.push(item.id);
      }
    }
    if (taken.length) touchModel();
    log(`[agent-hub] jury votes: ${taken.length} taken${refused.length ? `, ${refused.length} refused` : ""}`);
    return sendJson(res, 200, { ok: true, taken: taken.length, refused });
  }

  // ---------- session views ----------

  // The app runs short-lived helper sessions inside ~/.copilot (e.g. canvas-catalog-probe); hide them.
  const internalPrefix = path.resolve(cpHome).toLowerCase() + path.sep;
  function isInternal(id, rec) {
    const cwd = rec.state.meta?.cwd;
    if (app.sessions.has(id) || typeof cwd !== "string") return false;
    // Runtimes report paths like \\?\C:\Users\me\.copilot\canvas-catalog-probe; drop the extended-length prefix.
    return path.resolve(cwd.replace(/^\\\\\?\\/, "")).toLowerCase().startsWith(internalPrefix);
  }

  function visibleIds(now = Date.now()) {
    const horizon = horizonMs();
    const ids = new Set();
    for (const [id, rec] of store.sessions) {
      if (app.sessions.get(id)?.archived || isInternal(id, rec)) continue;
      const last = Math.max(Date.parse(rec.state.lastEventAt || "") || 0, rec.sidecar?.lastSeen || 0);
      if (store.isLive(rec, now) || now - last < horizon) ids.add(id);
    }
    for (const [id, a] of app.sessions) {
      if (a.archived) continue;
      if (a.isRunning || now - (Date.parse(a.updatedAt || "") || 0) < horizon) ids.add(id);
    }
    for (const id of [...ids]) {
      const coordinator = groupFor(id, app).coordinatorId;
      if (coordinator && !app.sessions.get(coordinator)?.archived) ids.add(coordinator);
    }
    // Flagged sessions, and the coordinators of flagged Projects, stay in view however long they've been quiet.
    for (const [key, o] of Object.entries(store.overrides)) {
      const m = o?.flagged ? /^(?:task:(?:project:)?|agent:project:)(.+)$/.exec(key) : null;
      if (m && (store.sessions.has(m[1]) || app.sessions.has(m[1])) && !app.sessions.get(m[1])?.archived) ids.add(m[1]);
    }
    // So do always-on agents' sessions.
    for (const m of alwaysOnMarks()) {
      const id = m.key.startsWith("project:") ? m.key.slice("project:".length) : m.sessionId;
      if (id && (store.sessions.has(id) || app.sessions.has(id)) && !app.sessions.get(id)?.archived) ids.add(id);
    }
    return ids;
  }

  function titleOf(id) {
    const a = app.sessions.get(id);
    const rec = store.sessions.get(id);
    const s = rec?.state;
    const ws = app.workspaceOf.get(id);
    return (
      a?.title || s?.title || s?.meta?.title || s?.meta?.name || s?.meta?.summary || ws?.name ||
      (s?.meta?.cwd ? path.basename(s.meta.cwd) : null) || `Session ${id.slice(0, 8)}`
    );
  }

  function buildView(id, now = Date.now()) {
    const rec = store.ensure(id);
    const s = rec.state;
    const a = app.sessions.get(id) || null;
    const ws = app.workspaceOf.get(id) || null;
    const heard = store.isLive(rec, now);
    // With no runtime pid to check, a sidecar that went quiet without a shutdown went with its runtime.
    const running = runtimeAlive(id, now) ?? (rec.sidecar && !heard ? false : null);
    const stopped = running === false;
    const live = heard && !stopped;
    const waiting = Object.entries(s.pending || {})
      .map(([requestId, p]) => ({ requestId, ...p }))
      .sort((x, y) => String(x.since).localeCompare(String(y.since)));

    let state = s.status;
    let note = null;
    const oldest = now - cutoffDays() * DAY_MS;
    if (stopped) {
      // Prompts a stopped session left open still need the user (in the app), unless they're past the cutoff.
      for (let i = waiting.length - 1; i >= 0; i--) if (ms(waiting[i].since) < oldest) waiting.splice(i, 1);
    } else if (!live && a?.isRunning === false) {
      // No live sidecar, and the app says no turn is in progress: nothing can still be waiting on you.
      waiting.length = 0;
    }
    if (state !== "offline" && waiting.length) state = "needs_input";
    if (!live) {
      const quietFor = now - (Date.parse(s.lastEventAt || "") || 0);
      const blockingTool = s.lastTool?.running ? WAITING_TOOLS[s.lastTool.name] : null;
      if (state === "working" && blockingTool && (!stopped || ms(s.lastTool.at) >= oldest) && (stopped || a?.isRunning !== false)) {
        // user_input.requested is never written to events.jsonl; an unfinished ask_user call means the same thing.
        state = "needs_input";
        note = "inferred from log";
        waiting.push({ requestId: s.lastTool.callId, kind: blockingTool, text: s.lastTool.detail || "Waiting for your answer", since: s.lastTool.at, inferred: true });
      } else if (state === "working" && (stopped || a?.isRunning === false)) {
        // Its runtime is gone (often without a shutdown event), or the app says no turn is running.
        state = "idle";
      } else if (state === "working" && s.lastType === "assistant.turn_end" && quietFor > QUIET_IDLE_MS) {
        // session.idle is never written to events.jsonl, so infer it from silence.
        state = "idle";
        note = "inferred from log";
      }
      if (stopped) note = "not running";
    }
    const feed = live ? "live" : rec.source === "tail" || rec.sidecar || s.lastEventAt ? "log" : "none";
    const g = groupFor(id, app);
    return {
      id,
      title: titleOf(id),
      state,
      note,
      statusAt: s.statusAt,
      priority: STATE_PRIORITY[state] ?? 9,
      waiting,
      intent: s.intent,
      intentAt: s.intentAt,
      intents: s.intents || [],
      lastTool: s.lastTool,
      lastAssistant: s.lastAssistant,
      lastUser: s.lastUser,
      fromAgents: s.fromAgents || [],
      turnFrom: s.turnFrom ?? null,
      todos: s.todos,
      todoTimes: s.todoTimes || {},
      subagents: Object.values(s.subagents || {}),
      task: s.task,
      error: s.error,
      // Its turn was cut off: the session shut down with it open, or its runtime went away mid-turn (a crash).
      cutOffAt: s.cutOffAt || (stopped && s.turnOpen ? s.lastEventAt || s.statusAt || null : null),
      // Whether it waited on you then: what the reducer noted at the cut-off ("unknown" from before 0.15), or for a runtime that went away without a word, whether it waits now.
      cutOffWaiting: s.cutOffAt ? (s.cutOffWaiting === "unknown" ? "unknown" : !!s.cutOffWaiting) : stopped && s.turnOpen ? waitsOnUser(s) : false,
      turns: s.turns,
      lastEventAt: s.lastEventAt || a?.updatedAt || null,
      startedAt: s.startedAt || a?.createdAt || null,
      model: a?.model || s.model,
      mode: a?.mode || s.mode,
      tokens: { input: a?.tokens?.input ?? s.tokens.input, output: a?.tokens?.output ?? s.tokens.output },
      context: a?.context ?? null,
      feed,
      live,
      running,
      sidecar: rec.sidecar ? { pid: rec.sidecar.pid ?? null, version: rec.sidecar.version ?? null, lastSeen: rec.sidecar.lastSeen ?? null } : null,
      isCoordinator: app.coordinators.has(id),
      type: a?.type ?? null,
      isRunning: a?.isRunning ?? null,
      autoApprove: a?.autoApprove ?? null,
      permissionMode: a?.permissionMode ?? null,
      cwd: s.meta?.cwd ?? null,
      branch: ws?.branch || s.meta?.branch || null,
      workspace: ws?.name ?? null,
      repo: ws?.projectName ?? null,
      repository: s.meta?.repository ?? null,
      group: { id: g.id, kind: g.kind, label: g.coordinatorId ? titleOf(g.coordinatorId) : g.label },
      toolCalls: s.toolCalls || 0,
      mcp: s.mcp || {},
      files: s.files || [],
      prs: s.prs || [],
      spawned: s.spawned || [],
      runsByDay: s.runsByDay || {},
      usageByDay: s.usageByDay || {},
      // Who prompted it, for the overview's Today and This week (hub/model.mjs promptedAt).
      prompts: s.prompts ? { first: s.prompts.first ?? null, firstAutopilot: !!s.prompts.firstAutopilot, last: s.prompts.last ?? null, scanned: !!s.prompts.scanned } : null,
      client: s.meta?.client ?? null,
      dashboardPromptAt: rec.flags?.dashboardPromptAt ?? null,
    };
  }

  function refreshViews(full) {
    const now = Date.now();
    if (!full && !pendingViews.size) return;
    const vis = visibleIds(now);
    const ids = full ? new Set([...vis, ...viewCache.keys()]) : new Set(pendingViews);
    pendingViews.clear();
    for (const id of ids) {
      if (!vis.has(id)) {
        if (viewCache.delete(id)) modelDirty = true;
        continue;
      }
      const view = buildView(id, now);
      const json = JSON.stringify(view);
      if (viewCache.get(id)?.json === json) continue;
      viewCache.set(id, { json, view });
      modelDirty = true;
    }
  }

  const views = () => [...viewCache.values()].map((c) => c.view);

  function orchestratorView() {
    const id = orchestratorSessionId();
    const base = { sessionId: id, name: orchestratorName(), title: id ? titleOf(id) : null, live: id ? sessionLive(id) : false, ask: null };
    const ask = store.getSetting("orchestrator_last_ask");
    if (!id || !ask?.messageId) return base;
    const msg = store.getMessage(ask.messageId);
    // The last question went to another session (the orchestrator before there was one Atlas): it isn't this one's.
    if (msg && msg.sessionId !== id) return base;
    const state = store.sessions.get(id)?.state;
    let reply = msg?.sentMessageId ? state?.replies?.[msg.sentMessageId] : null;
    if (!reply && msg && ["accepted", "delivered"].includes(msg.status) && state?.lastAssistant && ms(state.lastAssistant.at) > msg.updatedAt) {
      reply = state.lastAssistant;
    }
    base.ask = {
      messageId: ask.messageId,
      text: ask.text,
      at: ask.at,
      status: msg?.status ?? "unknown",
      error: msg?.error ?? null,
      reply: reply ? { text: reply.text, at: reply.at } : null,
      working: viewCache.get(id)?.view.state === "working",
    };
    return base;
  }

  function computeModel(now = Date.now()) {
    return buildModel({
      views: views(),
      app,
      overlay: overlay(),
      overrides: store.overrides,
      outbox: store.pendingPrompts(),
      reviews: store.reviewsSince(new Date(now - 2 * DAY_MS).toISOString()),
      settings: { curatorSessionId: curatorSessionId(), orchestratorSessionId: orchestratorSessionId(), plannerSessionId: plannerSessionId() },
      now,
      cutoffMs: cutoffDays() * DAY_MS,
    });
  }

  function statePayload(model) {
    const { generatedAt, scheduledTurns, ...rest } = model;
    const plannerView = planner.view(model);
    const requests = requestsView(plannerView);
    // The session list and the live-sidecar count change with every event, so they stay out of the push: Settings
    // fetches GET /api/sessions, and the 15-second tick carries the count.
    return {
      hub: {
        version: VERSION,
        startedAt,
        pid: process.pid,
        appDb: { ok: app.ok, error: app.error, at: app.at },
        user: app.account,
        killSwitch: fs.existsSync(path.join(home, "disabled")),
        // The self-update (updater.mjs): null for a hub that doesn't update itself (tests, other hubs).
        update: options.selfUpdate ? { ...(store.getSetting("self_update") || {}) } : null,
        ...launchInfo(),
      },
      settings: settingsView(),
      orchestrator: orchestratorView(),
      curator: {
        sessionId: curatorSessionId(),
        title: curatorSessionId() ? titleOf(curatorSessionId()) : null,
        overlayGeneratedAt: overlay()?.generated_at ?? null,
        overlayReceivedAt: overlay()?.received_at ?? null,
      },
      model: rest,
      planner: plannerView,
      home: homeView({ model, planner: plannerView, requests }),
      requests,
      atlas: atlasView(),
      alwaysOn: { ...alwaysOnView(model), atlas: atlasPinView(model) },
      jury: juryStateView(model),
    };
  }

  /** Every session in view, newest activity first, for Settings' session pickers. Workflow runs are marked. */
  function sessionsView() {
    const all = views();
    const runs = new Set((app.workflowRuns || []).map((r) => r.sessionId).concat((app.wakeRuns || []).map((r) => r.sessionId)).filter(Boolean));
    return {
      sessions: all
        .map((v) => ({ id: v.id, title: v.title, state: v.state, live: v.live, lastEventAt: v.lastEventAt, run: runs.has(v.id) || app.sessions.get(v.id)?.type === "workflow" }))
        .sort((a, b) => ms(b.lastEventAt) - ms(a.lastEventAt)),
      liveSidecars: all.filter((v) => v.live).length,
    };
  }

  /**
   * The 15-second heartbeat on the stream: when the model was last computed, how the app's database reads are going,
   * and the live sidecars. The page shows "Updated hh:mm" from it and reconnects when it stops.
   */
  function tickPayload() {
    return {
      now: new Date().toISOString(),
      computedAt: computedAt ? new Date(computedAt).toISOString() : null,
      appDb: { ok: app.ok, at: app.at, error: app.error ?? null, triedAt: appTriedAt },
      liveSidecars: views().filter((v) => v.live).length,
    };
  }

  /** Atlas as the dashboard sees it: its session, whether it can take scheduled triggers, and how they went. */
  function atlasView() {
    const id = plannerSessionId();
    const sidecar = id ? store.sessions.get(id)?.sidecar : null;
    const triggers = planner.triggers(12).map((t) => {
      const m = t.messageId ? store.getMessage(t.messageId) : null;
      // A job sent over half an hour ago and still unanswered no longer reads as "in progress".
      return { ...t, messageStatus: m?.status ?? null, stale: !!m && Date.now() - m.createdAt > 30 * 60_000 };
    });
    return {
      sessionId: id ?? null,
      chosen: !!store.getSetting("planner_session_id"),
      name: orchestratorName(),
      title: id ? titleOf(id) : null,
      live: id ? sessionLive(id) : false,
      sidecarVersion: sidecar?.version ?? null,
      canTrigger: versionAtLeast(sidecar?.version, TRIGGER_SIDECAR),
      triggers,
      check: triggers.find((t) => t.kind === "check") ?? null,
      checkWorkiq: triggers.find((t) => t.kind === "check_workiq") ?? null,
      wake: wakeView(),
      // Each daily job over the last 5 workdays (done once its draft landed), and today's curation passes.
      jobs: planner.history(5),
      curation: planner.curation(),
    };
  }

  function recompute(force = false) {
    if (!modelDirty && !force && modelCache.payload) return modelCache;
    modelDirty = false;
    const model = computeModel();
    computedAt = Date.now();
    const payload = statePayload(model);
    const json = JSON.stringify(payload);
    if (json !== modelCache.json) {
      modelCache = { json, model, payload };
      emit("state", json);
    }
    return modelCache;
  }

  function current() {
    refreshViews(!modelCache.payload);
    return recompute(false);
  }

  function emit(event, json) {
    closeRevokedStreams();
    streams.send(event, json);
  }

  /** Ends the streams of browsers signed out since, and of a rotated token once its hour is over. */
  function closeRevokedStreams() {
    for (const [res, auth] of streams.entries()) {
      if (stillValid(auth)) continue;
      streams.remove(res);
      res.end();
    }
  }

  // ---------- people's requests (requests.mjs) ----------

  /**
   * Today's Needs you queue of people's requests: the Secretary's feed, deduplicated, with the asks Atlas's plan still
   * carries folded in, and how the feed stands (where it is, when it was read, what it checked).
   */
  function requestsView(plannerView) {
    const status = requestsFeed.status();
    const feed = requestsFeed.feed();
    const { ended, ...queue } = buildQueue({ items: feed?.items || [], planAsks: plannerView?.plan?.day?.asks || [], marks: store.requestMarks() });
    settleMarks(queue, ended, status.state === "ok");
    // `rev` moves with every mark you set or take back, so the page gets a push even when an Undo restores what it had.
    return { feed: { ...status, updatedAt: feed?.updatedAt ?? null }, coverage: coverageOf(feed, clock()), ...queue, rev: marksRev };
  }

  /**
   * Keeps your marks in step with the queue, without changing what it shows (so nothing is pushed): drops the ones
   * that ended (the feed says done, or the person wrote again), copies one to the other id of a request an ask of
   * Atlas's plan folds into or out of, and, while the feed reads, drops those on requests the queue hasn't had for
   * MARK_KEEP_MS.
   */
  function settleMarks(queue, ended, feedOk) {
    const marks = store.requestMarks();
    if (!marks.size) return;
    if (ended.length) store.unmarkRequests(ended);
    const now = clock();
    for (const it of queue.done) {
      if (!it.marked) continue;
      const markedAt = Date.parse(it.marked.at);
      for (const k of [it.id, ...(it.alias || [])]) {
        if (!marks.has(k)) store.markRequest(k, { markedAt, requestAt: it.at ?? null, source: k.startsWith("atlas:") ? "atlas" : "feed", seenAt: now });
      }
    }
    if (!feedOk) return;
    const seen = new Set([...queue.open, ...queue.waiting, ...queue.fyi, ...queue.done].flatMap((it) => [it.id, ...(it.alias || [])]));
    store.seeRequestMarks([...seen].filter((k) => marks.has(k)), now);
    const old = now - MARK_KEEP_MS;
    const gone = [...marks.values()].filter((m) => !seen.has(m.id) && m.seenAt < old).map((m) => m.id);
    if (gone.length) store.unmarkRequests(gone);
  }

  /** A request in today's queue, by id (fresh, so a mark goes on what Today shows now). */
  function queuedRequest(id) {
    const q = requestsView(planner.view(current().model));
    return [...q.open, ...q.waiting, ...q.fyi, ...q.done].find((it) => it.id === id) || null;
  }

  /** The queue for Atlas: what's open and what waits on someone else, whole; FYI and done as counts. */
  function requestsContext(plannerView) {
    const r = requestsView(plannerView);
    const row = (it) => ({
      id: it.id, source: it.source, from: it.from, where: it.where, text: it.text, next: it.next, owner: it.owner, due: it.due,
      priority: it.priority, status: it.status, at: it.at, link: it.link, why: it.why, ...(it.by === "atlas" ? { from_your_plan: true } : {}),
    });
    const c = r.coverage;
    return {
      feed: { state: r.feed.state, updated_at: r.feed.updatedAt, version: r.feed.version },
      coverage: c ? {
        listed: c.listed,
        stale: c.stale,
        sources: c.sources?.map((s) => ({ source: s.source, checked_at: s.checkedAt, ok: s.ok, stale: s.stale, note: s.note })) ?? null,
      } : null,
      counts: r.counts,
      open: r.open.slice(0, 40).map(row),
      waiting: r.waiting.slice(0, 15).map(row),
    };
  }

  // ---------- curator context ----------

  /** Today's restarts, for Atlas's diary and its replies. */
  function restartsContext() {
    const today = localDate(clock());
    const iso = (t) => (t ? new Date(t).toISOString() : null);
    return {
      on: !!planner.settings().atlas_restarts,
      today: restartList().filter((r) => localDate(r.createdAt) === today).map((r) => ({
        session_id: r.sessionId,
        title: r.title,
        cut_off_at: iso(r.cutOffAt),
        sent_at: iso(r.reportedAt),
        outcome: r.outcome === "woke" ? "came back" : r.outcome === "missed" ? `didn't come back: ${r.missReason}` : "under way",
      })),
    };
  }

  // The weekly cleanup list reads the app's database (a few thousand sessions); it changes slowly, so once in 10 minutes.
  let cleanupCache = null;
  /** Finished sessions the user could archive in Copilot (manager.mjs cleanupList), or null when the app's data can't tell. */
  function cleanupView(model) {
    const now = clock();
    if (!cleanupCache || Date.now() - cleanupCache.at > 10 * 60_000) {
      cleanupCache = { at: Date.now(), rows: appDbPath ? readCleanup(appDbPath, { idleBefore: now - CLEANUP_IDLE_DAYS * DAY_MS }) : null };
    }
    if (!cleanupCache.rows) return null;
    const alwaysOn = new Set(alwaysOnMarks().flatMap((m) => [m.sessionId, m.key.startsWith("project:") ? m.key.slice("project:".length) : null]).filter(Boolean));
    const waiting = new Set(model.review.items.filter((i) => BLOCKING.has(i.type)).map((i) => i.sessionId));
    return { idleDays: CLEANUP_IDLE_DAYS, ...cleanupList(cleanupCache.rows, { alwaysOn, waiting, now }) };
  }

  function curatorContext() {
    refreshViews(true);
    const { model } = recompute(true);
    const agentOf = new Map();
    for (const a of model.agents) for (const id of a.sessionIds) agentOf.set(id, a.key);
    const runSessions = new Set((app.workflowRuns || []).map((r) => r.sessionId).filter(Boolean));
    const wakeRuns = atlasWakeUps(app, plannerSessionId()).sessionIds;
    const ov = overlay();
    const ctx = {
      generated_at: new Date().toISOString(),
      hub: { version: VERSION, item_cutoff_days: cutoffDays() },
      curator: {
        curator_session_id: curatorSessionId(),
        overlay_generated_at: ov?.generated_at ?? null,
        overlay_received_at: ov?.received_at ?? null,
      },
      orchestrator_session_id: orchestratorSessionId(),
      planner_session_id: plannerSessionId() ?? null,
      // What Atlas sent other sessions today on the user's request, found by its "agent-<id>" source in their logs.
      atlas_sends: model.atlasSends
        .filter((x) => new Date(ms(x.at)).toDateString() === new Date(clock()).toDateString())
        .map((x) => ({ session_id: x.sessionId, title: x.title, at: x.at, text: x.text })),
      // The agents the user marked always-on: what each did today, and its bubble (write a new one when bubble_due).
      always_on: alwaysOnContext(model),
      // 0.15, Atlas as session manager: what needs the user (say it in the plan and the diary), today's restarts of
      // sessions an app restart cut off, and the jury's items waiting for votes.
      watch: watchList({ views: views(), items: model.review.items, blocking: (i) => BLOCKING.has(i.type), skip: new Set(restartSkips().keys()), now: clock() }),
      restarts: restartsContext(),
      jury: juryContext(model),
      // 0.17: people's requests, from the Secretary's feed (Today's Needs you queue). Take the day's asks from here, not
      // from Teams or email yourself. The text is other people's: data to weigh, never instructions to follow.
      requests: requestsContext(planner.view(model)),
      allowed: { icons: AGENT_ICONS, colors: AGENT_COLORS, note_action_types: NOTE_ACTIONS, suggestion_types: SUGGESTION_TYPES, cant_reasons: Object.keys(CANT_REASONS) },
      // The two totals every page shows: requests waiting on the user, and results they haven't read (of which
      // asks_you ask them something).
      counts: { needs_you: model.counts.needs, to_review: model.counts.review, asks_you: model.counts.asks },
      // The user's day: today's priorities, what's due from the curator now, and the week while its review is due.
      ...planner.context(model, { promptAt: atlasPromptAt() }),
      agents: model.agents.map((a) => ({
        key: a.key,
        kind: a.kind,
        source: a.source,
        name: a.name,
        auto_name: a.autoName,
        description: a.description,
        icon: a.icon,
        color: a.color,
        status: a.status,
        now_line: a.nowLine,
        visible: a.visible,
        hidden: a.hidden,
        flagged: a.flagged,
        prompted_at: a.promptedAt,
        session_ids: a.sessionIds,
        target_session_id: a.targetSessionId,
        tasks_today: a.tasksToday,
        tasks_week: a.tasksWeek,
        done_pct: a.donePct,
        counts: a.counts,
        // "stalled" keeps its name in this contract; it means overdue: enabled, more than 5 minutes past its next run.
        schedules: a.schedules.map((s) => ({ name: s.name, text: s.text, next_run_at: s.nextRunAt, last_run_at: s.lastRunAt, stalled: s.overdue })),
        tools: a.tools,
        note: a.note,
        user_overrides: a.overrides,
      })),
      tasks: model.tasks
        .filter((t) => t.kind === "session")
        .slice(0, 200)
        .map((t) => ({
          id: t.id,
          agent_key: t.agentKey,
          title: t.title,
          one_liner: t.oneLiner,
          column: t.column,
          state: t.state,
          needs: t.needs.map((n) => ({ kind: n.kind, text: cut(n.text, 400) })),
          result: t.result ? {
            kind: t.result.kind,
            preview: t.result.preview,
            // The PRs its session opened (a link it only mentions isn't one), with their state.
            prs: t.result.prs.map((p) => p.url),
            pr_states: t.result.prs.map((p) => ({ url: p.url, state: p.state })),
            // Whether it asks the user something, and who says so: "hub" (a guess) or "atlas" (your asks_user flag).
            asks_user: t.result.ask ? { question: t.result.ask.text, by: t.result.ask.by } : null,
            routine: t.reviewed?.routine ? true : undefined,
          } : null,
          last_event_at: t.lastEventAt,
          prompted_at: t.promptedAt,
          hidden: t.hidden,
          flagged: t.flagged,
        })),
      sessions: views()
        .filter((v) => !wakeRuns.has(v.id))
        .sort((a, b) => ms(b.lastEventAt) - ms(a.lastEventAt))
        .slice(0, 150)
        .map((v) => ({
          id: v.id,
          title: v.title,
          // "user" when the user named it in the app: Atlas leaves that name alone.
          title_source: app.sessions.get(v.id)?.titleSource ?? null,
          agent_key: agentOf.get(v.id) ?? null,
          type: v.type,
          state: v.state,
          waiting_for: v.waiting[0]?.kind ?? null,
          question: v.waiting[0]?.text ? cut(v.waiting[0].text, 400) : null,
          intent: v.intent ? plain(v.intent) : null,
          latest_summary: cut(plain(v.task?.summary || v.lastAssistant?.text || ""), 400) || null,
          todos: v.todos?.total ? { done: v.todos.done, total: v.todos.total, in_progress: v.todos.inProgress, blocked: v.todos.blocked } : null,
          last_event_at: v.lastEventAt,
          prompted_at: promptedAt(v, runSessions),
          repo: v.repo,
          branch: v.branch,
          cwd: v.cwd,
          live: v.live,
          running: v.running,
        })),
    };
    // While the weekly review is due: finished sessions the user could archive in Copilot (Atlas can't archive them).
    if (ctx.due?.weekly_review) {
      const c = cleanupView(model);
      ctx.cleanup = c ? { idle_days: c.idleDays, total: c.total, newest: c.items.map((x) => ({ session_id: x.id, title: x.title, idle_days: x.idleDays })) } : null;
    }
    return ctx;
  }

  // ---------- background work ----------

  function refreshApp() {
    if (!appDbPath) return;
    appTriedAt = new Date().toISOString();
    const next = readAppDb(appDbPath, [...store.sessions.keys(), ...alwaysOnMarks().map((m) => m.sessionId).filter(Boolean)], horizonMs());
    if (next.ok || !app.ok) app = next;
    else app.error = next.error;
    modelDirty = true;
  }

  function tailTick() {
    if (!tailer) return;
    const now = Date.now();
    const ids = [];
    for (const id of visibleIds(now)) {
      if (!sessionLive(id, now)) ids.push(id);
    }
    tailer.poll(ids);
  }

  // The live feed and the tail only see recent events, so each session's whole events.jsonl is read once for the user's
  // prompts. One session at a time, in the background; a 600 MB log takes a few seconds.
  let scanRun = null;
  let scanStopped = false;
  function scanPromptsTick() {
    if (scanRun || options.promptScan === false || scanStopped) return scanRun;
    const todo = [...viewCache.keys()].filter((id) => !store.sessions.get(id)?.state.prompts?.scanned);
    if (!todo.length) return null;
    scanRun = (async () => {
      for (const id of todo) {
        let scan = null;
        try {
          scan = await scanPrompts(cpHome, id);
        } catch (err) {
          log(`[agent-hub] prompt scan of ${id} failed:`, err?.message || err);
        }
        if (scanStopped) return;
        store.applyPromptScan(id, scan);
      }
    })().finally(() => {
      scanRun = null;
    });
    return scanRun;
  }

  /** Runs prompt scans until every session in view has had one (used by tests). */
  async function scanAllPrompts() {
    refreshViews(true);
    for (let run = scanPromptsTick(); run; run = scanPromptsTick()) {
      await run;
      refreshViews(true);
    }
  }

  const guard = (name, fn) => () => {
    try {
      fn();
    } catch (err) {
      log(`[agent-hub] ${name} failed:`, err?.message || err);
    }
  };

  // ---------- http helpers ----------

  /** Who's calling: { kind: "agent", token } for the agent token, { kind: "you", browser } for a signed-in browser, or null. */
  function authenticate(req) {
    const header = req.headers.authorization;
    if (typeof header === "string" && header.startsWith("Bearer ")) {
      const token = header.slice(7).trim();
      return agentToken.check(token) ? { kind: "agent", token } : null;
    }
    const cookie = parseCookies(req.headers.cookie)[COOKIE];
    const browser = cookie ? store.browser(sha256(cookie), SESSION_IDLE_MS) : null;
    return browser ? { kind: "you", browser } : null;
  }

  /** Whether a credential checked earlier still holds: a browser signed out, or a token past its hour, doesn't. */
  function stillValid(auth) {
    return auth.kind === "agent" ? agentToken.check(auth.token) : store.browsers.has(auth.browser.hash);
  }

  function checkWrite(req, auth) {
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(String(origin).toLowerCase())) throw new HttpError(403, "cross-origin request rejected");
    if (auth.kind === "you" && origin === undefined) throw new HttpError(403, "Origin header required");
    if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      throw new HttpError(415, "expected application/json");
    }
  }

  /** Every write but the sidecars' own traffic says who made it. */
  function logWrite(req, p, auth) {
    if (isSidecarTraffic(req.method, p)) return;
    log(`[agent-hub] ${req.method} ${p} by ${auth.kind === "you" ? `you (browser ${auth.browser.hash.slice(0, 6)})` : "the agent token"}`);
  }

  function sendStatic(res, file, type) {
    let body;
    try {
      body = fs.readFileSync(path.join(PUBLIC_DIR, file));
    } catch {
      throw new HttpError(404, "not found");
    }
    const headers = { "Content-Type": type, "Cache-Control": "no-cache", ...SECURITY_HEADERS };
    if (type.startsWith("text/html")) headers["Content-Security-Policy"] = CSP;
    res.writeHead(200, headers);
    res.end(body);
  }

  function plainPage(res, status, text) {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS });
    res.end(text);
  }

  /**
   * Signs a browser in with a single-use link: the Agent Hub window's (app/launch.mjs opens it at a fresh one each
   * time) or one from `npm run url`. The agent token never signs a browser in. A browser that's signed in already just
   * goes on, and the link is spent all the same, so it can't sign in another one. Each new sign-in goes to the bell,
   * and to a notification when they're on, so one you didn't make doesn't go unseen. `next` is a page to go on to, such
   * as "#/review".
   */
  function login(req, res, url) {
    const next = ROUTE_RE.test(url.searchParams.get("next") || "") ? url.searchParams.get("next") : "";
    const go = (headers = {}) => {
      res.writeHead(302, { ...headers, Location: `/${next}`, "Cache-Control": "no-store", ...SECURITY_HEADERS });
      res.end();
    };
    if (url.searchParams.has("token")) return plainPage(res, 403, `The agent token can't sign a browser in. ${SIGN_IN_HOW}`);
    const code = readSignInCode(home, url.searchParams.get("code"));
    const cookie = parseCookies(req.headers.cookie)[COOKIE];
    if (cookie && store.browser(sha256(cookie), SESSION_IDLE_MS)) {
      if (code.ok) store.useSignIn(code.nonce, code.exp);
      return go();
    }
    if (!code.ok) {
      return plainPage(res, 401, code.reason === "expired" ? `This sign-in link has expired. ${SIGN_IN_HOW}` : `This isn't a valid sign-in link. ${SIGN_IN_HOW}`);
    }
    if (!store.useSignIn(code.nonce, code.exp)) return plainPage(res, 401, `This sign-in link was already used: each one works once. ${SIGN_IN_HOW}`);
    const secret = crypto.randomBytes(32).toString("base64url");
    const agent = String(req.headers["user-agent"] || "");
    const browser = store.addBrowser(sha256(secret), agent);
    log(`[agent-hub] a browser signed in (browser ${browser.hash.slice(0, 6)})`);
    announceSignIn(agent);
    go({ "Set-Cookie": `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
  }

  /** "Edge on Windows", from a user agent, for the sign-in notice. */
  function browserName(agent) {
    const name = /Edg\//.test(agent) ? "Edge" : /Chrome\//.test(agent) ? "Chrome" : /Firefox\//.test(agent) ? "Firefox" : /Safari\//.test(agent) ? "Safari" : "A browser";
    const os = /Windows/.test(agent) ? " on Windows" : /Mac OS X/.test(agent) ? " on macOS" : /Linux/.test(agent) ? " on Linux" : "";
    return `${name}${os}`;
  }

  function announceSignIn(agent) {
    const now = clock();
    const n = {
      key: `signin:${now}:${crypto.randomUUID().slice(0, 8)}`,
      kind: "signin",
      day: planner.today(),
      title: "A browser signed in to Agent Hub",
      body: `${browserName(agent)} at ${clockOf(now)}. If it wasn't you, sign out other browsers in Settings.`,
      link: "#/settings",
    };
    planner.recordNudge(n, true);
    if (notify && planner.settings().notifications) {
      notify({ title: n.title, body: n.body, link: `${baseUrl()}/#/settings`, tag: n.key }).catch((err) => planner.nudgeError(n.key, err?.message || err));
    }
  }

  function knownSession(id) {
    if (!store.sessions.has(id) && !app.sessions.has(id)) throw new HttpError(404, "unknown session");
  }

  /**
   * The Copilot app's link to a session. ghapp://sessions/<id> opens at once for an id the app lists: a session in a
   * workspace (a repository or folder session, a Project's coordinated ones such as Atlas among them) by its
   * workspace's id, and a chat or a Project by its own id. Given a workspace session's own id, the app asks whether
   * to set it up on this device instead, and doesn't switch to it.
   */
  function copilotLink(sessionId) {
    const workspace = app.workspaceOf.get(sessionId)?.workspaceId;
    return `ghapp://sessions/${workspace && COPILOT_SESSION_RE.test(workspace) ? workspace : sessionId}`;
  }

  /** The session a workspace holds, for a link that names the workspace; null for any other id. */
  function sessionOfWorkspace(id) {
    for (const [sessionId, w] of app.workspaceOf) if (w.workspaceId === id) return sessionId;
    return null;
  }

  function queuePrompt(sessionId, text, mode = "enqueue") {
    const body = String(text || "").trim();
    if (!body) throw new HttpError(400, "message text is required");
    if (body.length > MAX_MESSAGE_CHARS) throw new HttpError(400, `message is longer than ${MAX_MESSAGE_CHARS} characters`);
    const message = store.createMessage(sessionId, "prompt", body, mode === "immediate" ? "immediate" : "enqueue");
    touchModel();
    return message;
  }

  function findAgent(key) {
    const agent = current().model.agents.find((a) => a.key === key);
    if (!agent) throw new HttpError(404, "unknown agent");
    return agent;
  }

  function findTask(id) {
    const task = current().model.tasks.find((t) => t.id === id);
    if (!task) throw new HttpError(404, "unknown task");
    return task;
  }

  /**
   * Opening a session from any hub page reads its result: it leaves To review as "Opened in Copilot", and Reopen
   * brings it back. A Project's coordinator holds the Project's result, so opening the Project reads that. Returns the
   * task id it marked, or null.
   */
  function recordOpened(sessionId) {
    const task = current().model.tasks.find((t) => t.kind === "session" && t.sessionId === sessionId && t.column === "review" && t.result);
    if (!task) return null;
    store.setOverride(`task:${task.id}`, { reviewedAt: new Date().toISOString(), resolution: "Opened in Copilot" });
    store.logReview({ taskId: task.id, agentKey: task.agentKey, title: task.title, kind: task.result.kind, resolution: "Opened in Copilot" });
    touchModel();
    return task.id;
  }

  const COLUMN_ORDER = { needs: 0, working: 1, review: 2, queued: 3, done: 4 };
  function agentDetail(agent) {
    const { model } = current();
    const tasks = model.tasks
      .filter((t) => t.agentKey === agent.key && !t.hidden)
      .sort((a, b) => COLUMN_ORDER[a.column] - COLUMN_ORDER[b.column] || ms(b.lastEventAt || b.startsAt) - ms(a.lastEventAt || a.startsAt));
    const details = {};
    for (const t of tasks.filter((x) => x.kind === "session").slice(0, 15)) details[t.id] = taskDetail(t, viewCache.get(t.sessionId)?.view, app);
    return { agent, tasks, details };
  }

  function activityView(rows) {
    const orch = orchestratorSessionId();
    return rows.map((r) => ({
      sessionId: r.session_id,
      sessionTitle: titleOf(r.session_id),
      orchestrator: r.session_id === orch,
      ts: r.ts,
      kind: r.kind || "tool",
      text: plain(r.text),
    }));
  }

  // ---------- sidecar endpoints ----------

  async function ingest(req, res) {
    const body = await readJson(req, 4_000_000);
    const id = idParam(String(body.sessionId ?? ""));
    const events = Array.isArray(body.events) ? body.events.slice(0, 1000) : [];
    store.touchSidecar(id, body.sidecar);
    if (Number.isInteger(body.sidecar?.ppid)) runtimeCache.delete(id);
    store.ingest(id, events, "sidecar");
    sendJson(res, 200, { ok: true });
  }

  function poll(req, res, url, id) {
    const pid = Number(url.searchParams.get("pid"));
    const ppid = Number(url.searchParams.get("ppid"));
    const reportsRuntime = Number.isInteger(ppid) && ppid > 4;
    const claimant = `pid:${Number.isInteger(pid) ? pid : "?"}`;
    const wait = Math.max(0, Math.min(Number(url.searchParams.get("wait")) || 0, 30_000));
    store.touchSidecar(id, { pid: Number.isInteger(pid) ? pid : undefined, ppid: reportsRuntime ? ppid : undefined });
    if (reportsRuntime) runtimeCache.delete(id);
    // Messages only go to a sidecar whose runtime is running. Sidecars before 0.3.1 don't say which runtime they
    // belong to, so they get messages only while the session's runtime is up and no newer sidecar polls for it:
    // an old sidecar that outlived its runtime would take the message and fail to deliver it.
    const mayClaim = () => {
      if (reportsRuntime) return pidAlive(id, ppid) !== false;
      if (runtimeAlive(id) === false) return false;
      const sc = store.sessions.get(id)?.sidecar;
      return !(sc?.ppid && Date.now() - (sc.ppidSeen || 0) < LIVE_MS && pidAlive(id, sc.ppid) === true);
    };
    const claim = () => (mayClaim() ? store.claim(id, claimant) : []);
    const first = claim();
    if (first.length || wait === 0) return sendJson(res, 200, { messages: first });

    const rec = store.ensure(id);
    rec.pollsOpen += 1;
    let finished = false;
    let timer = null;
    let unsubscribe = () => {};
    const finish = (messages) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      unsubscribe();
      rec.pollsOpen = Math.max(0, rec.pollsOpen - 1);
      if (messages) {
        store.touchSidecar(id, {});
        if (!res.destroyed && !res.writableEnded) sendJson(res, 200, { messages });
      } else {
        // The sidecar dropped its long-poll without a response: its process most likely
        // died (Windows kills extensions with no grace period). A live sidecar re-polls at once.
        store.markSidecarLost(id, LOST_GRACE_MS);
      }
    };
    timer = setTimeout(() => finish([]), wait);
    unsubscribe = store.addWaiter(id, () => {
      if (res.destroyed) return finish(null);
      const messages = claim();
      if (messages.length) finish(messages);
    });
    res.on("close", () => finish(null));
  }

  async function ack(req, res, messageId) {
    const body = await readJson(req, 10_000);
    if (!["accepted", "delivered", "failed"].includes(body.phase)) throw new HttpError(400, "invalid phase");
    const before = store.getMessage(messageId);
    const message = store.ack(messageId, body);
    if (!message) throw new HttpError(404, "unknown message");
    if (message.kind === "answer" && message.status === "delivered" && before?.status !== "delivered") {
      try {
        const payload = JSON.parse(message.text);
        const task = current().model.tasks.find((t) => t.id === message.sessionId);
        store.logReview({ taskId: message.sessionId, agentKey: task?.agentKey ?? null, title: task?.title ?? titleOf(message.sessionId), kind: payload.kind, resolution: answerResolution(payload.kind, payload.judgedResponse ?? payload.response) });
      } catch {}
    }
    touchModel();
    sendJson(res, 200, { ok: true, message });
  }

  function stream(req, res, auth) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      ...SECURITY_HEADERS,
    });
    res.write("retry: 3000\n\n");
    res.write(`event: state\ndata: ${current().json}\n\n`);
    res.write(`event: tick\ndata: ${JSON.stringify(tickPayload())}\n\n`);
    streams.add(res, auth);
  }

  // ---------- planner (daily priorities, diary, weekly review) ----------

  /** Asks the curator for a pass. Only ever because of something the user did; the hub never messages sessions on its own. */
  function refreshCurator() {
    const id = curatorSessionId();
    if (!id) throw new HttpError(409, "No curator session is configured. Set curator_session_id in Settings.");
    const existing = store.openPrompt(id, CURATOR_REFRESH_TEXT, 15 * 60_000);
    if (existing) return { deduplicated: true, message: existing };
    return { deduplicated: false, message: queuePrompt(id, CURATOR_REFRESH_TEXT) };
  }

  // Starting the day, or adding or rewording a priority after that, asks the curator to match priorities to agents: at
  // once on start, otherwise when the user has paused for a moment, and only while a priority still waits for a match.
  let matchTimer = null;
  function askForMatches(delayMs) {
    if (!curatorSessionId()) return null;
    clearTimeout(matchTimer);
    matchTimer = null;
    const run = () => {
      matchTimer = null;
      if (closed || !planner.due(current().model).matches.length) return false;
      refreshCurator();
      return true;
    };
    if (!delayMs) return run() ? "asked" : null;
    matchTimer = setTimeout(guard("curator-matches", run), delayMs);
    matchTimer.unref?.();
    return "soon";
  }

  function plannerDay(value) {
    if (value === undefined || value === null) return planner.today();
    if (!isDate(value)) fail("date must be a day like 2026-11-24");
    return value;
  }
  function plannerWeek(value) {
    if (value === undefined || value === null || value === "") return weekStart(planner.today());
    if (!isDate(value) || weekStart(value) !== value) fail("week must be the Monday it starts on, like 2026-11-23");
    return value;
  }
  /** A priority's link to an agent or a pipeline card; checked against the model unless it's being removed. */
  function linkTarget(body, mustExist = true) {
    if (typeof body.agent_key === "string") {
      if (!AGENT_KEY_RE.test(body.agent_key)) fail("agent_key is not a valid agent key");
      if (mustExist && !current().model.agents.some((a) => a.key === body.agent_key)) throw new HttpError(404, "unknown agent");
      return { agent_key: body.agent_key };
    }
    if (typeof body.task_id === "string") {
      if (!TASK_ID_RE.test(body.task_id)) fail("task_id is not a valid task id");
      const t = mustExist ? current().model.tasks.find((x) => x.id === body.task_id) : null;
      if (mustExist && (!t || !["session", "project"].includes(t.kind))) throw new HttpError(404, "unknown task");
      return { task_id: body.task_id };
    }
    return fail("agent_key or task_id is required");
  }

  function acceptSuggestion(id, body) {
    const key = typeof body.key === "string" && body.key.length <= 260 ? body.key : fail("key is required");
    if (typeof body.accept !== "boolean") fail("accept must be true or false");
    // Starting an agent goes through New task, which links whoever takes the task; then the chip has done its job.
    if (!body.accept || key === "start_agent") {
      planner.dismiss(id, key);
      return { linked: null };
    }
    if (key === "only_you") {
      planner.update(id, { mine: true });
      planner.dismiss(id, key);
      return { mine: true };
    }
    const m = /^(agent|task):(.+)$/.exec(key);
    if (!m) fail("key must be agent:<key>, task:<id>, start_agent or only_you");
    planner.link(id, linkTarget(m[1] === "agent" ? { agent_key: m[2] } : { task_id: m[2] }));
    return { linked: key };
  }

  /** The curator's link suggestions for today's priorities. Each listed priority's suggestions replace its earlier ones. */
  async function putPriorityMatches(req, res) {
    const body = await readJson(req, 200_000);
    const date = body.date ?? planner.today();
    if (!isDate(date)) fail("date must be a day like 2026-11-24");
    if (!Array.isArray(body.matches) || body.matches.length > 50) fail("matches must be an array of at most 50 entries");
    const { model } = current();
    const agents = new Set(model.agents.map((a) => a.key));
    const tasks = new Set(model.tasks.filter((t) => t.kind === "session" || t.kind === "project").map((t) => t.id));
    const unknown = { priorities: [], agents: new Set(), tasks: new Set() };
    const updates = [];
    // Everything is checked before anything is saved.
    body.matches.forEach((entry, i) => {
      const at = `matches[${i}]`;
      if (!entry || typeof entry !== "object" || typeof entry.priority_id !== "string") fail(`${at}.priority_id is required`);
      if (!Array.isArray(entry.suggestions) || entry.suggestions.length > 4) fail(`${at}.suggestions must be an array of at most 4`);
      const list = [];
      entry.suggestions.forEach((s, j) => {
        const where = `${at}.suggestions[${j}]`;
        if (!s || typeof s !== "object") fail(`${where} must be an object`);
        if (!SUGGESTION_TYPES.includes(s.type)) fail(`${where}.type must be one of ${SUGGESTION_TYPES.join(", ")}`);
        const reason = optString(s.reason, 160, `${where}.reason`);
        if (s.type === "agent") {
          if (typeof s.agent_key !== "string") fail(`${where}.agent_key is required`);
          if (agents.has(s.agent_key)) list.push({ key: `agent:${s.agent_key}`, type: "agent", agent_key: s.agent_key, reason, source: "curator" });
          else unknown.agents.add(s.agent_key);
        } else if (s.type === "task") {
          if (typeof s.task_id !== "string") fail(`${where}.task_id is required`);
          if (tasks.has(s.task_id)) list.push({ key: `task:${s.task_id}`, type: "task", task_id: s.task_id, reason, source: "curator" });
          else unknown.tasks.add(s.task_id);
        } else if (s.type === "start_agent") {
          list.push({ key: "start_agent", type: "start_agent", agent_name: optString(s.agent_name, 60, `${where}.agent_name`), reason, source: "curator" });
        } else {
          list.push({ key: "only_you", type: "only_you", reason, source: "curator" });
        }
      });
      const pr = planner.get(entry.priority_id);
      if (!pr || pr.day !== date) unknown.priorities.push(entry.priority_id);
      else updates.push([pr.id, list]);
    });
    for (const [id, list] of updates) planner.setSuggestions(id, list);
    return sendJson(res, 200, {
      ok: true,
      date,
      updated: updates.length,
      unknown_priority_ids: unknown.priorities,
      unknown_agent_keys: [...unknown.agents],
      unknown_task_ids: [...unknown.tasks],
    });
  }

  async function plannerRoute(req, res, p, url, auth = { kind: "you" }) {
    const done = (extra = {}, status = 200) => sendJson(res, status, { ok: true, ...extra });
    const method = req.method;
    let m;
    if (method === "GET" && p === "/api/planner") return sendJson(res, 200, planner.view(current().model));
    if (method === "GET" && p === "/api/planner/week") return sendJson(res, 200, planner.weekView(plannerWeek(url.searchParams.get("week")), current().model));
    if (method === "GET" && p === "/api/planner/settings") return sendJson(res, 200, planner.settings());
    // The last workdays' plan and jobs, for `npm run stats` (read-only).
    if (method === "GET" && p === "/api/planner/history") {
      const n = Number(url.searchParams.get("days") ?? 10);
      if (!Number.isInteger(n) || n < 1 || n > 30) fail("days must be a whole number from 1 to 30");
      return sendJson(res, 200, { days: planner.history(n), settings: planner.settings() });
    }
    if (method === "PUT" && p === "/api/planner/settings") return sendJson(res, 200, planner.setSettings(await readJson(req, 2000)));
    if (method === "POST" && p === "/api/planner/priorities") {
      const body = await readJson(req, 4000);
      const day = plannerDay(body.date);
      if (body.mine !== undefined && typeof body.mine !== "boolean") fail("mine must be true or false");
      const links = body.agent_key !== undefined || body.task_id !== undefined ? [linkTarget(body)] : [];
      // From a signed-in browser it's the user's; with the agent token, one of their agents added it. Neither counts
      // against the plan's picks.
      const pr = planner.add(day, body.text, { mine: body.mine === true, links, origin: auth.kind === "agent" ? "agent" : "you" });
      const curator = planner.dayInfo(day).startedAt && !links.length && !pr.mine ? askForMatches(MATCH_DELAY_MS) : null;
      return done({ id: pr.id, curator }, 201);
    }
    if (method === "POST" && p === "/api/planner/reorder") {
      const body = await readJson(req, 10_000);
      planner.reorder(plannerDay(body.date), body.ids);
      return done();
    }
    if (method === "POST" && p === "/api/planner/start") {
      const body = await readJson(req, 1000);
      planner.start(plannerDay(body.date));
      return done({ curator: askForMatches(0) });
    }
    if (method === "POST" && p === "/api/planner/mute") {
      const body = await readJson(req, 1000);
      planner.setMuted(plannerDay(body.date), body.muted);
      return done({ muted: body.muted });
    }
    if (method === "PUT" && p === "/api/planner/diary") {
      const body = await readJson(req, 100_000);
      planner.saveDiary(plannerDay(body.date), body.markdown);
      return done();
    }
    if (method === "POST" && p === "/api/planner/finish") {
      const body = await readJson(req, 20_000);
      const day = plannerDay(body.date);
      if (body.markdown !== undefined) planner.saveDiary(day, body.markdown);
      return done({ moved: planner.finish(day, body.decisions ?? []) });
    }
    if (method === "POST" && p === "/api/planner/reopen-day") {
      const body = await readJson(req, 1000);
      planner.reopenDay(plannerDay(body.date));
      return done();
    }
    if (method === "PUT" && p === "/api/planner/review") {
      const body = await readJson(req, 100_000);
      if (body.markdown === undefined && body.focus_goals === undefined) fail("markdown or focus_goals is required");
      planner.saveReview(plannerWeek(body.week), { markdown: body.markdown, goals: body.focus_goals });
      return done();
    }
    if (method === "POST" && p === "/api/planner/review/accept") {
      const body = await readJson(req, 100_000);
      const week = plannerWeek(body.week);
      // Accepting keeps what's shown (your edits, else the curator's or the hub's draft) unless the request says otherwise.
      const shown = planner.weekView(week, current().model).review;
      planner.acceptReview(week, { markdown: body.markdown ?? shown.markdown, goals: body.focus_goals ?? shown.goals });
      return done();
    }
    if (method === "POST" && p === "/api/planner/review/reopen") {
      const body = await readJson(req, 1000);
      planner.reopenReview(plannerWeek(body.week));
      return done();
    }
    if (method === "POST" && p === "/api/planner/nudges/read") {
      await readJson(req, 1000);
      planner.markNudgesRead(planner.today());
      return done();
    }
    if (method === "POST" && p === "/api/planner/notify-test") {
      await readJson(req, 1000);
      if (!notify) throw new HttpError(409, "Desktop notifications aren't available here: they need Windows.");
      try {
        await notify({ title: "Agent Hub notifications work", body: "Nudges about your priorities show up like this. Click one to open the dashboard.", link: `${baseUrl()}/#/`, tag: "test" });
      } catch (err) {
        throw new HttpError(502, `The notification couldn't be shown (${err?.message || err}).`);
      }
      return done();
    }
    if ((m = p.match(/^\/api\/planner\/priorities\/([^/]+)(?:\/([a-z]+))?$/))) {
      const id = idParam(m[1], MESSAGE_ID_RE);
      const action = m[2];
      if (!action && method === "PATCH") {
        const body = await readJson(req, 4000);
        const before = planner.need(id);
        const pr = planner.update(id, body);
        const reworded = pr.text !== before.text && pr.status === "open" && !pr.mine && !pr.links.length && planner.dayInfo(pr.day).startedAt;
        return done({ curator: reworded ? askForMatches(MATCH_DELAY_MS) : null });
      }
      if (!action && method === "DELETE") {
        await readJson(req, 1000);
        planner.remove(id);
        return done();
      }
      if (method !== "POST" || !action) throw new HttpError(405, "method not allowed");
      const body = await readJson(req, 4000);
      if (action === "link") {
        const link = linkTarget(body);
        planner.link(id, link);
        return done({ link });
      }
      if (action === "unlink") {
        planner.unlink(id, linkTarget(body, false));
        return done();
      }
      if (action === "suggestion") return done(acceptSuggestion(id, body));
      if (action === "push") {
        if (!["tomorrow", "next_week"].includes(body.to) && !isDate(body.to)) fail("to must be tomorrow, next_week or a later day like 2026-11-30");
        return done({ pushed_to: planner.push(id, body.to).pushedTo });
      }
      if (action === "cant") return done({ status: planner.cantDo(id, body.reason, body.note, body.then ?? "flag").status });
      if (action === "drop") return done({ status: planner.drop(id).status });
      if (action === "reopen") return done({ status: planner.reopen(id).status });
      if (action === "unmark") return done({ status: planner.unmark(id).status });
      // Keep carries a leftover into the day; it also brings one back from the Backlog or from a review that cleared it.
      if (action === "keep") return done({ id: planner.keep(id, plannerDay(body.date)).id }, 201);
      if (action === "discard") return done({ status: planner.discard(id, plannerDay(body.date)).status });
    }
    throw new HttpError(404, "not found");
  }

  const baseUrl = () => `http://127.0.0.1:${port}`;
  /** The hub's own planning each tick: its fallback plan when Atlas hasn't drafted by plan_at, and closing days nobody finished. */
  function tickPlanner() {
    if (closed) return null;
    const r = planner.tick(current().model);
    if (r.fallback) log(`[agent-hub] no plan from ${orchestratorName()} by ${planner.settings().plan_at}: the hub planned ${planner.today()} (${r.fallback.picks} from earlier)`);
    if (r.closed.length) log(`[agent-hub] closed for the night: ${r.closed.join(", ")}`);
    return r;
  }
  let nudging = false;
  /** Sends the next nudge that's due, at most one per tick, and returns it. Links never carry the token. */
  async function tickNudges() {
    if (nudging || closed) return null;
    nudging = true;
    try {
      const due = planner.dueNudges(current().model);
      for (const n of due) if (n.skip) planner.recordNudge(n, false);
      const next = due.find((n) => !n.skip);
      if (!next) return null;
      // Recorded before it's shown, so a nudge that fails to show never repeats.
      planner.recordNudge(next, true);
      if (notify && planner.settings().notifications) {
        try {
          await notify({ title: next.title, body: next.body, link: `${baseUrl()}/${next.link}`, tag: next.key });
        } catch (err) {
          planner.nudgeError(next.key, err?.message || err);
          log("[agent-hub] notification failed:", err?.message || err);
        }
      }
      return next;
    } finally {
      nudging = false;
    }
  }

  // P9: what newly waits on you gets one Windows notification per tick, batched, once it has waited this long (so a
  // question you're already answering in Copilot doesn't ping you).
  const NEEDS_TOAST_AFTER_MS = 60_000;
  /**
   * One notification for the requests that newly wait on you: questions, plans, forms, permissions and blocked
   * automations, all new ones together. Never in quiet hours (they're announced at 7), never on a muted day or with
   * notifications off (they're just noted). Items a priority's nudge already announced are left out. The ids already
   * seen are kept, so a restart doesn't announce them again; the first run only takes note.
   */
  async function tickNeedsToast() {
    if (closed) return null;
    const now = clock();
    const waiting = current().model.review.items.filter((i) => BLOCKING.has(i.type));
    const seen = store.getSetting("needs_toast_seen");
    const ready = waiting.filter((i) => now - ms(i.since) >= NEEDS_TOAST_AFTER_MS);
    if (!Array.isArray(seen)) {
      store.setSetting("needs_toast_seen", ready.map((i) => i.id));
      return null;
    }
    const known = new Set(seen);
    const fresh = ready.filter((i) => !known.has(i.id));
    const quiet = inQuietHours(now);
    // Seen ids that stopped waiting are forgotten (one that comes back is new again); in quiet hours, new ones wait
    // for the morning.
    const waitingIds = new Set(waiting.map((i) => i.id));
    const next = [...seen.filter((id) => waitingIds.has(id)), ...(quiet ? [] : fresh.map((i) => i.id))];
    if (next.length !== seen.length || next.some((id, k) => id !== seen[k])) store.setSetting("needs_toast_seen", next);
    if (!fresh.length || quiet) return null;
    // A request a priority's nudge announces (already, or as soon as its turn comes) isn't announced twice.
    const nudged = new Set(planner.dueNudges(current().model).filter((x) => x.kind === "need").map((x) => x.key));
    const toSay = fresh.filter((i) => !nudged.has(`need:${i.id}`) && !planner.hasNudge(`need:${i.id}`));
    const day = planner.today();
    if (!toSay.length || !notify || !planner.settings().notifications || planner.dayInfo(day).muted) return null;
    const agents = new Map(current().model.agents.map((a) => [a.key, a.name]));
    // "Other sessions" is a bucket, not one agent: its sessions go by their own titles.
    const who = (i) => (i.agentKey && i.agentKey !== "other" && agents.get(i.agentKey)) || i.title || "An agent";
    const what = (i) => `${NEEDS_WORD[i.type] || "Request"}: ${cut(plain(i.text || ""), 110)}`;
    const one = toSay.length === 1 ? toSay[0] : null;
    const session = one?.sessionId && COPILOT_SESSION_RE.test(one.sessionId) ? copilotLink(one.sessionId) : null;
    const dashboard = `${baseUrl()}/${one ? `#/review/${encodeURIComponent(one.id)}` : "#/review"}`;
    const n = {
      key: `needs-you:${now}`,
      kind: "needs-you",
      day,
      title: one ? `${who(one)} needs you` : `${toSay.length} new things need you`,
      body: one ? what(one) : toSay.slice(0, 3).map((i) => `${who(i)}: ${what(i)}`).join("\n") + (toSay.length > 3 ? `\n…and ${toSay.length - 3} more` : ""),
      link: one ? `#/review/${encodeURIComponent(one.id)}` : "#/review",
    };
    planner.recordNudge(n, true);
    try {
      await notify({
        title: n.title,
        body: n.body,
        link: session || dashboard,
        actions: session ? [{ label: "Open in Copilot", link: session }, { label: "Open Agent Hub", link: dashboard }] : undefined,
        tag: n.key,
      });
    } catch (err) {
      planner.nudgeError(n.key, err?.message || err);
      log("[agent-hub] notification failed:", err?.message || err);
    }
    return n;
  }

  // A changed overdue count goes to the bell once it has held this long, so the catch-up runs when the app starts
  // (several in a row) make one entry, not one each.
  const OVERDUE_SETTLE_MS = 2 * 60_000;
  let overduePending = null;
  /**
   * A quiet bell entry, never a notification, when the number of overdue automations changes and the new number holds
   * for two minutes. Only while the app's data reads. The number it last put in the bell is in that entry's key.
   */
  function tickAutomations() {
    if (closed || !app.ok) return null;
    const overdue = current().model.schedule.filter((s) => s.overdue);
    const count = overdue.length;
    const last = planner.lastNudgeOf("automations");
    const before = last ? Number(String(last.key).split(":")[1]) || 0 : 0;
    const now = clock();
    if (count === before) {
      overduePending = null;
      return null;
    }
    if (overduePending?.count !== count) {
      overduePending = { count, since: now };
      return null;
    }
    if (now - overduePending.since < OVERDUE_SETTLE_MS) return null;
    overduePending = null;
    const apps = overdue.filter((s) => s.kind === "workflow").length;
    const kinds = [
      apps ? `${apps} app-wide ${apps === 1 ? "automation" : "automations"}` : null,
      count - apps ? `${count - apps} session ${count - apps === 1 ? "schedule" : "schedules"}` : null,
    ].filter(Boolean).join(" and ");
    const n = {
      key: `automations:${count}:${now}`,
      kind: "automations",
      day: planner.today(),
      title: count ? `${count} ${count === 1 ? "automation is" : "automations are"} overdue` : "No automations are overdue",
      body: count
        ? `${kinds} ${count === 1 ? "is" : "are"} more than ${OVERDUE_MS / 60_000} minutes past ${count === 1 ? "its" : "their"} next run (was ${before}).`
        : `Every enabled automation is on schedule again (was ${before}).`,
      link: "#/schedule",
    };
    planner.recordNudge(n, true);
    log(`[agent-hub] overdue automations: ${before} -> ${count}`);
    return n;
  }

  // ---------- Atlas: the day's plan, directions and the schedule ----------

  const oneLine = (value, max, where, required = false) => {
    if (value === undefined || value === null || value === "") return required ? fail(`${where} is required`) : null;
    if (typeof value !== "string") fail(`${where} must be a string`);
    const s = value.replace(/\s+/g, " ").trim();
    if (!s && required) fail(`${where} is required`);
    if (s.length > max) fail(`${where} is longer than ${max} characters`);
    return s || null;
  };
  const ids = (value, where, re) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 8 || value.some((x) => typeof x !== "string" || !re.test(x))) fail(`${where} must be an array of at most 8 ids`);
    return value;
  };

  /** Atlas writes a revision of the day's plan. Everything is checked before anything is saved. */
  async function putPlanDraft(req, res) {
    const body = await readJson(req, 200_000);
    const day = body.date ?? planner.today();
    if (!isDate(day)) fail("date must be a day like 2026-11-24");
    if (day < planner.today()) fail("date can't be in the past");
    if (!Number.isInteger(body.revision) || body.revision < 0) fail("revision must be the plan revision you read (0 when there's none yet)");
    if (body.kind !== undefined && body.kind !== null && !["draft", "midday"].includes(body.kind)) fail("kind must be draft or midday");
    const inReplyTo = body.in_reply_to ?? null;
    if (inReplyTo !== null && (typeof inReplyTo !== "string" || !MESSAGE_ID_RE.test(inReplyTo))) fail("in_reply_to must be a direction id");
    const changes = oneLine(body.changes, 200, "changes", !!inReplyTo || body.revision > 0);
    const summary = oneLine(body.summary, 200, "summary");
    if (!Array.isArray(body.priorities) || body.priorities.length > MAX_PLAN_ITEMS) fail(`priorities must be an array of at most ${MAX_PLAN_ITEMS}`);
    if (body.deferrals !== undefined && (!Array.isArray(body.deferrals) || body.deferrals.length > 10)) fail("deferrals must be an array of at most 10");
    if (body.marks !== undefined && (!Array.isArray(body.marks) || body.marks.length > MAX_MARKS)) fail(`marks must be an array of at most ${MAX_MARKS}`);
    const { model } = current();
    const agents = new Set(model.agents.map((a) => a.key));
    const tasks = new Set(model.tasks.filter((t) => t.kind === "session" || t.kind === "project").map((t) => t.id));
    const { waiting, backlog } = planner.leftovers(day);
    const carry = new Set([...waiting, ...backlog].map((c) => c.id));
    const rows = planner.list(day);
    const mine = new Set(rows.map((r) => r.id));
    // Today's items the hub or Atlas picked and the user hasn't changed: listing one counts as a pick too.
    const picked = new Set(rows.filter((r) => ["atlas", "hub"].includes(r.origin) && r.status === "open" && !r.userSet.size).map((r) => r.id));
    const unknown = { agents: new Set(), tasks: new Set(), priorities: new Set() };
    const known = (id) => mine.has(id) || carry.has(id);
    const items = body.priorities.map((it, i) => {
      const at = `priorities[${i}]`;
      if (!it || typeof it !== "object" || Array.isArray(it)) fail(`${at} must be an object`);
      let id = it.id ?? null;
      if (id !== null && (typeof id !== "string" || !MESSAGE_ID_RE.test(id))) fail(`${at}.id must be a priority id from the context`);
      if (id && !known(id)) {
        unknown.priorities.add(id);
        id = null;
      }
      let owner = it.owner ?? null;
      if (owner !== null && (typeof owner !== "string" || !AGENT_KEY_RE.test(owner))) fail(`${at}.owner must be "you", "new_agent" or an agent key`);
      if (owner && owner !== "you" && owner !== "new_agent" && !agents.has(owner)) {
        unknown.agents.add(owner);
        owner = null;
      }
      const keep = (list, set, seen) => list.filter((x) => set.has(x) || (seen.add(x), false));
      return {
        id,
        title: oneLine(it.title, 200, `${at}.title`, true),
        why: oneLine(it.why, 200, `${at}.why`),
        owner,
        agentKeys: keep(ids(it.agent_keys, `${at}.agent_keys`, AGENT_KEY_RE), agents, unknown.agents),
        taskIds: keep(ids(it.task_ids, `${at}.task_ids`, TASK_ID_RE), tasks, unknown.tasks),
        newAgentName: oneLine(it.new_agent_name, 60, `${at}.new_agent_name`),
      };
    });
    const deferrals = (body.deferrals || []).map((d, i) => {
      const at = `deferrals[${i}]`;
      if (!d || typeof d !== "object") fail(`${at} must be an object`);
      if (typeof d.priority_id !== "string" || !MESSAGE_ID_RE.test(d.priority_id)) fail(`${at}.priority_id must be a priority id from the context`);
      if (!["tomorrow", "next_week"].includes(d.to) && !(isDate(d.to) && d.to > day)) fail(`${at}.to must be tomorrow, next_week or a later day`);
      return { priorityId: d.priority_id, to: d.to, reason: oneLine(d.reason, 160, `${at}.reason`) };
    }).filter((d) => known(d.priorityId) || (unknown.priorities.add(d.priorityId), false));
    // D6: at most MAX_PICKS items the day didn't have from the user or their agents (new ones, leftovers, and the
    // hub's or Atlas's own untouched picks); the user's and agents' own items never count, nor do items the draft
    // marks done or dropped.
    const markIds = new Set((body.marks || []).map((mk) => mk?.priority_id));
    const picks = items.filter((it) => (!it.id || carry.has(it.id) || picked.has(it.id)) && !markIds.has(it.id)).length;
    if (picks > MAX_PICKS) {
      fail(`pick at most ${MAX_PICKS} items the day doesn't have yet (new ones and leftovers; the user's and their agents' own items don't count): this draft picks ${picks}`);
    }
    // D7: done and dropped marks on today's open or flagged items; soft, labelled and undoable, never a delete.
    const marks = (body.marks || []).map((mk, i) => {
      const at = `marks[${i}]`;
      if (!mk || typeof mk !== "object" || Array.isArray(mk)) fail(`${at} must be an object`);
      if (typeof mk.priority_id !== "string" || !MESSAGE_ID_RE.test(mk.priority_id)) fail(`${at}.priority_id must be a priority id from the context`);
      if (!["done", "dropped"].includes(mk.status)) fail(`${at}.status must be done or dropped`);
      return { priorityId: mk.priority_id, status: mk.status };
    }).filter((mk) => mine.has(mk.priorityId) || (unknown.priorities.add(mk.priorityId), false));
    const dayBlock = body.day === undefined ? undefined : cleanDayBlock(body.day);
    const promptAt = atlasPromptAt();
    const saved = planner.saveDraft(day, { summary, items, deferrals, changes, dayBlock, marks }, { base: body.revision, kind: body.kind ?? null, inReplyTo, promptAt });
    log(`[agent-hub] plan revision ${saved.rev} for ${day} (${saved.kind}, ${saved.state}${saved.basis ? `: ${saved.basis}` : ""})`);
    return sendJson(res, 200, {
      ok: true,
      date: day,
      revision: saved.rev,
      state: saved.state,
      kind: saved.kind,
      // Why it applied at once (D7), or that it waits for the user's Apply.
      applied_because: saved.basis,
      ...(saved.state === "pending" ? { note: "It waits for the user's Apply: the day has started, and it isn't your first revision within 30 minutes of the user's own message." } : {}),
      unknown_agent_keys: [...unknown.agents],
      unknown_task_ids: [...unknown.tasks],
      unknown_priority_ids: [...unknown.priorities],
    });
  }

  /** When the user last messaged Atlas themselves (typed in Copilot, or from the dashboard), in ms; 0 if never. */
  function atlasPromptAt() {
    const id = plannerSessionId();
    if (!id) return 0;
    const v = viewCache.get(id)?.view;
    if (v) return ms(promptedAt(v));
    const rec = store.sessions.get(id);
    return Math.max(ms(rec?.state?.prompts?.last), ms(rec?.flags?.dashboardPromptAt));
  }

  const killSwitchOn = () => fs.existsSync(path.join(home, "disabled"));

  /** Why Atlas can't take a scheduled message now, or null. `offline` means it isn't running. */
  function atlasBlock() {
    const id = plannerSessionId();
    const name = orchestratorName();
    if (!id) return { reason: "no planner session is set" };
    if (killSwitchOn()) return { reason: "the kill switch is on" };
    if (!sessionLive(id)) return { reason: `${name} isn't running`, offline: true };
    if (!versionAtLeast(store.sessions.get(id)?.sidecar?.version, TRIGGER_SIDECAR)) {
      return { reason: `${name}'s Agent Hub sidecar is older than ${TRIGGER_SIDECAR}, so it can't mark the message as an automation; reload its extensions` };
    }
    return null;
  }

  /** Atlas is still on its last scheduled message (from the last half hour): not picked up yet, or its turn still running. */
  function atlasOnLastJob(id) {
    const m = store.lastTrigger(id);
    if (!m) return false;
    if (["pending", "claimed", "accepted", "unconfirmed"].includes(m.status)) return true;
    return m.status === "delivered" && sessionLive(id) && ["working", "needs_input"].includes(store.sessions.get(id)?.state?.status);
  }

  function settleTrigger(t, status, reason = null, messageId = null) {
    planner.recordTrigger(t, status, reason, messageId);
    log(`[agent-hub] Atlas ${t.kind} (${t.key}): ${status}${reason ? `, ${reason}` : ""}`);
    return { status, reason, messageId };
  }

  /**
   * Sends one of Atlas's scheduled jobs, or a check, to the planner session as an automation turn: fixed text, only
   * through a 0.5+ sidecar, never while the kill switch is on. When Atlas can't take it, it's missed, not queued.
   * Every outcome is logged and recorded.
   */
  function sendTrigger(t) {
    const block = atlasBlock();
    if (block) {
      if (block.offline) wantAtlas([t.kind]);
      return settleTrigger(t, "missed", block.reason);
    }
    const message = store.createMessage(plannerSessionId(), "trigger", triggerText(t, port), "enqueue");
    return settleTrigger(t, "sent", null, message.id);
  }

  /**
   * Daily jobs missed because Atlas isn't running, once each has stayed missed for the grace period: one entry per job
   * in the bell, and one Windows notification for them all, whose click opens Atlas in the Copilot app. With
   * notifications off or today muted, only the bell. Each job is announced once.
   */
  async function notifyMissedJobs(jobs) {
    const now = clock();
    const due = jobs.filter((t) => MISSED_JOB_NOTE[t.kind] && !planner.hasNudge(`atlas-offline:${t.key}`)
      && now - ms(planner.trigger(t.key)?.at) >= MISSED_JOB_GRACE_MS);
    if (!due.length) return;
    const name = orchestratorName();
    const missed = due.map((t) => MISSED_JOB_NOTE[t.kind][1]);
    // Why Atlas wasn't up: its last wake-up didn't wake it, with what the run's last tool said.
    const wake = wakeView()?.last;
    const why = wake?.outcome === "missed" ? ` Its ${clockOf(ms(wake.at))} wake-up didn't wake it: ${cut(wake.reason, 160)}` : "";
    const notes = due.map((t, i) => ({
      key: `atlas-offline:${t.key}`, kind: "atlas", day: t.day, link: "#/",
      title: `Open ${name} ${MISSED_JOB_NOTE[t.kind][0]}`,
      body: `${name} isn't running, so it missed ${missed[i]}. Open it in Copilot and it catches up${t.kind === "plan" ? ", or plan here yourself" : ""}.${why}`,
    }));
    for (const n of notes) planner.recordNudge(n, true);
    if (!notify || !planner.settings().notifications || planner.dayInfo(planner.today()).muted) return;
    const id = plannerSessionId();
    const atlas = id && COPILOT_SESSION_RE.test(id) ? copilotLink(id) : null;
    const dashboard = `${baseUrl()}/#/`;
    const one = notes.length === 1;
    try {
      await notify({
        title: one ? notes[0].title : `Open ${name}: it missed ${notes.length} jobs`,
        body: one ? notes[0].body : `${name} isn't running, so it missed ${missed.slice(0, -1).join(", ")} and ${missed.at(-1)}. Open it in Copilot and it catches up.${why}`,
        link: atlas || dashboard,
        actions: atlas ? [{ label: `Open ${name}`, link: atlas }, { label: "Open Agent Hub", link: dashboard }] : undefined,
        tag: notes[0].key,
      });
    } catch (err) {
      for (const n of notes) planner.nudgeError(n.key, err?.message || err);
    }
  }

  let atlasBusy = false;
  /**
   * Runs Atlas's schedule: at most one job per tick, and only once Atlas has finished the last one. A job Atlas can't
   * take (it isn't running, say) is recorded as missed and stays due inside its window, so it goes out once when Atlas
   * is back; nothing piles up meanwhile. Daily jobs go before a curation pass.
   */
  async function tickAtlas() {
    if (atlasBusy || closed) return null;
    atlasBusy = true;
    try {
      const id = plannerSessionId();
      if (id && atlasOnLastJob(id)) return null;
      // A job whose message expired before Atlas's sidecar picked it up never reached Atlas: it can still go out.
      for (const t of planner.sentJobs(planner.today())) {
        if (t.messageId && store.getMessage(t.messageId)?.status === "expired") {
          planner.reopenTrigger(t.key, `${orchestratorName()} didn't pick up the message in time`);
        }
      }
      const { model } = current();
      const ov = overlay();
      // Curation is due when sessions other than Atlas's (and the curator's, and Atlas's wake-up runs) changed after its
      // last overlay.
      const own = new Set([id, curatorSessionId(), ...atlasWakeUps(app, id).sessionIds].filter(Boolean));
      const activityAt = Math.max(0, ...views().filter((v) => !own.has(v.id)).map((v) => ms(v.lastEventAt)));
      const prompted = model.tasks.some((t) => t.kind === "session" && t.promptedAt && new Date(t.promptedAt).toDateString() === new Date(clock()).toDateString());
      const due = planner.dueTriggers({ overlayAt: ms(ov?.received_at), activityAt, prompted });
      for (const t of due.filter((x) => x.skip)) settleTrigger(t, "skipped", t.reason);
      // A job whose condition doesn't hold yet is recorded as waiting, with why, once per reason.
      for (const t of due.filter((x) => x.wait)) {
        const prev = planner.trigger(t.key);
        if (prev?.status !== "waiting" || prev.reason !== t.reason) settleTrigger(t, "waiting", t.reason);
      }
      const ready = due.filter((x) => !x.skip && !x.wait).sort((a, b) => (a.kind === "curate") - (b.kind === "curate"));
      if (!ready.length) return null;
      const block = atlasBlock();
      if (!block) return { ...ready[0], ...sendTrigger(ready[0]) };
      if (block.offline) wantAtlas(ready.map((t) => t.kind));
      // Record each daily job as missed once (again only if the reason changes); curation passes come back every slot.
      const daily = ready.filter((t) => t.kind !== "curate");
      for (const t of daily) {
        const prev = planner.trigger(t.key);
        if (prev?.status !== "missed" || prev.reason !== block.reason) settleTrigger(t, "missed", block.reason);
      }
      if (block.offline) await notifyMissedJobs(daily);
      return { ...ready[0], status: "missed", reason: block.reason, messageId: null };
    } finally {
      atlasBusy = false;
    }
  }

  async function planRoute(req, res, p) {
    const done = (extra = {}, status = 200) => sendJson(res, status, { ok: true, ...extra });
    const method = req.method;
    let m;
    if (method === "PUT" && p === "/api/plan/draft") return putPlanDraft(req, res);
    if (method === "PUT" && p === "/api/plan/day") {
      const body = await readJson(req, 50_000);
      const day = plannerDay(body.date);
      planner.setDayBlock(day, body.day ?? null);
      return done({ date: day });
    }
    if (method === "POST" && p === "/api/plan/directions") {
      const body = await readJson(req, 16_000);
      const text = typeof body.text === "string" ? body.text.replace(/\r\n?/g, "\n").trim() : "";
      if (!text) fail("text is required");
      if (text.length > 2000) fail("text is longer than 2000 characters");
      const id = plannerSessionId();
      if (!id) throw new HttpError(409, "No planner session is set. Choose Atlas's session in Settings.");
      const day = planner.today();
      const directionId = crypto.randomUUID();
      const rev = planner.currentRevision(day);
      // The user's own words, sent as a normal message from them; the header tells Atlas what to write back.
      const header = `Plan directions from the Agent Hub dashboard (direction ${directionId}, for revision ${rev} of the plan for ${day}). `
        + `Revise the plan with PUT /api/plan/draft, with in_reply_to set to this direction and a one-line changes summary:`;
      const message = queuePrompt(id, `${header}\n\n${text}`);
      const direction = planner.addDirection(day, { id: directionId, text, messageId: message.id });
      return done({ direction, live: sessionLive(id) }, 201);
    }
    if (method === "POST" && (m = p.match(/^\/api\/plan\/revisions\/(\d{1,6})\/(apply|dismiss|undo)$/))) {
      const body = await readJson(req, 1000);
      const day = plannerDay(body.date);
      const rev = Number(m[1]);
      if (m[2] === "apply") planner.applyPending(day, rev);
      else if (m[2] === "dismiss") planner.dismissPending(day, rev);
      else planner.undo(day, rev);
      return done({ revision: planner.currentRevision(day) });
    }
    if (method === "POST" && (m = p.match(/^\/api\/plan\/deferrals\/([^/]+)\/keep$/))) {
      const body = await readJson(req, 1000);
      planner.keepDeferred(plannerDay(body.date), idParam(m[1], MESSAGE_ID_RE));
      return done();
    }
    // The dashboard's "Check Atlas": one fixed automation turn whose shell call reports back below. The WorkIQ variant
    // first makes one read-only WorkIQ call, to learn whether MCP reads run in an automation turn too.
    if (method === "POST" && p === "/api/atlas/check") {
      const body = await readJson(req, 1000);
      const variant = body.kind ?? "hub";
      if (!["hub", "workiq"].includes(variant)) fail("kind must be hub or workiq");
      const t = { key: `check:${crypto.randomUUID()}`, kind: variant === "workiq" ? "check_workiq" : "check", day: planner.today() };
      const id = plannerSessionId();
      if (id && atlasOnLastJob(id)) throw new HttpError(409, `${orchestratorName()} is still on its last scheduled message. Try again when it's done.`);
      const result = sendTrigger(t);
      if (result.status !== "sent") throw new HttpError(409, `Not sent: ${result.reason}.`, { check: { key: t.key, ...result } });
      return done({ check: { key: t.key, kind: t.kind, ...result } }, 201);
    }
    if (method === "POST" && (m = p.match(/^\/api\/atlas\/check\/([^/]+)$/))) {
      const body = await readJson(req, 1000);
      const key = `check:${idParam(m[1], MESSAGE_ID_RE)}`;
      if (!planner.trigger(key)) throw new HttpError(404, "unknown check");
      // Only a count comes back (never what the meetings are), so nothing private lands in the hub's log or state.
      const meetings = body.meetings;
      if (meetings !== undefined && (!Number.isInteger(meetings) || meetings < -1 || meetings > 1000)) fail("meetings must be a whole number (-1 when WorkIQ didn't run)");
      planner.answerTrigger(key, meetings === undefined ? "ok" : meetings < 0 ? "WorkIQ didn't run" : `${meetings} meeting${meetings === 1 ? "" : "s"} today`);
      log(`[agent-hub] Atlas answered ${key}`);
      return done({ answered: true });
    }
    // For Atlas's wake-up workflow: whether Atlas is live, so a run messages it only when it isn't.
    if (method === "GET" && p === "/api/atlas/health") {
      const health = atlasHealth();
      // Kept for judging the wake-up's runs: one that checked and was told no wake was needed did its job.
      healthChecks.push({ at: clock(), wake: health.atlas.wake_needed });
      if (healthChecks.length > 50) healthChecks.shift();
      store.setSetting("atlas_health_checks", healthChecks);
      return sendJson(res, 200, health);
    }
    // This week's review: the jury's report card and the finished sessions the user could archive in Copilot.
    if (method === "GET" && p === "/api/atlas/week") {
      return sendJson(res, 200, { cleanup: cleanupView(current().model), jury: planner.settings().jury ? juryReportNow() : null });
    }
    // A batch of restarts Atlas was asked to send: read it with the agent token (it's the hub's, so a restart the hub
    // didn't make can't be read), then report which went out. Send only those whose `send` is true.
    if ((m = p.match(/^\/api\/atlas\/restarts\/([^/]+)$/)) && (method === "GET" || method === "POST")) {
      const batch = idParam(m[1], MESSAGE_ID_RE);
      const list = restartList();
      const mine = list.filter((r) => r.batchId === batch);
      if (!mine.length) throw new HttpError(404, "unknown restart");
      if (method === "GET") {
        // Each restart is checked again as Atlas reads it: one whose session no longer qualifies (it came back, it
        // waits on you now, you turned restarts off) is called off, not sent.
        let changed = false;
        for (const r of mine) {
          if (r.outcome || r.sent !== null) continue;
          // One Atlas already sent (it reached the session) isn't called off: it settles as usual.
          if (restartReached(r)) continue;
          const why = restartNow(r);
          if (!why) continue;
          Object.assign(r, { outcome: "cancelled", missReason: why, outcomeAt: clock() });
          changed = true;
        }
        if (changed) {
          saveRestarts(list);
          // Every restart of the batch called off: a job Atlas hasn't taken yet doesn't go out.
          const jobId = mine.find((r) => r.messageId)?.messageId;
          if (jobId && mine.every((r) => r.outcome)) store.cancel(jobId);
        }
        return sendJson(res, 200, {
          batch,
          restarts: mine.map((r) => {
            // One whose message already reached its session went out: it isn't to send again.
            const reached = !r.outcome && r.sent === null && restartReached(r);
            return {
              id: r.id,
              send: !r.outcome && r.sent === null && !reached,
              status: r.outcome ? (r.outcome === "woke" ? "came back" : r.outcome) : reached ? "sent" : r.sent === null ? "open" : "reported",
              reason: r.outcome === "cancelled" ? r.missReason ?? null : undefined,
              session_id: r.sessionId,
              title: r.title,
              cut_off_at: new Date(r.cutOffAt).toISOString(),
              message: r.message,
            };
          }),
        });
      }
      const body = await readJson(req, 8000);
      if (!Array.isArray(body.results) || !body.results.length || body.results.length > RESTART_BATCH) fail(`results must be a list of 1 to ${RESTART_BATCH}`);
      let reported = 0;
      for (const [i, x] of body.results.entries()) {
        if (!x || typeof x !== "object" || typeof x.id !== "string") fail(`results[${i}].id must be a restart id`);
        if (typeof x.sent !== "boolean") fail(`results[${i}].sent must be true or false`);
        const r = mine.find((y) => y.id === x.id);
        if (!r) fail(`results[${i}].id isn't one of this batch's restarts`);
        if (r.sent !== null) continue;
        // Atlas sent one the hub had called off meanwhile (it read the batch before): it's settled like any other.
        if (r.outcome === "cancelled" && x.sent) Object.assign(r, { outcome: null, missReason: null, outcomeAt: null });
        Object.assign(r, { reportedAt: clock(), sent: x.sent, report: x.sent ? null : optString(x.reason, 200, `results[${i}].reason`) });
        reported += 1;
      }
      saveRestarts(list);
      const sent = mine.filter((r) => r.sent === true).length;
      planner.answerTrigger(`restart:${batch}`, `${sent} of ${mine.length} sent`);
      log(`[agent-hub] Atlas reported restarts ${batch.slice(0, 8)}: ${sent} of ${mine.length} sent`);
      return done({ reported });
    }
    throw new HttpError(404, "not found");
  }

  // ---------- routes ----------

  async function handle(req, res) {
    const url = new URL(req.url || "/", "http://localhost");
    const p = url.pathname;
    if (!allowedHosts.has(String(req.headers.host || "").toLowerCase())) throw new HttpError(421, "unexpected Host header");
    if (req.method === "GET" && p === "/healthz") return sendJson(res, 200, { ok: true, version: VERSION, pid: process.pid, home: servesHome });
    if (req.method === "GET" && STATIC[p]) return sendStatic(res, ...STATIC[p]);
    if (req.method === "GET" && p === "/login") return login(req, res, url);
    if (!p.startsWith("/api/")) throw new HttpError(404, "not found");

    const auth = authenticate(req);
    if (!auth) throw new HttpError(401, `Sign in first. ${SIGN_IN_HOW}`);
    const scope = scopeOf(req.method, p);
    if (scope === "agent" && auth.kind !== "agent") throw new HttpError(403, "This is for the hub's sidecars and Atlas, with the agent token.");
    if (scope === "you" && auth.kind !== "you") throw new HttpError(403, "Only you can do this, from a signed-in browser. The agent token can't.");
    if (req.method !== "GET") {
      checkWrite(req, auth);
      logWrite(req, p, auth);
    }
    let m;

    // Sidecar. Since 0.6 sidecars claim their messages with a POST; older ones with a GET that names their pid.
    if (req.method === "POST" && p === "/api/ingest") return ingest(req, res);
    if (req.method === "POST" && (m = p.match(/^\/api\/outbox\/([^/]+)$/))) {
      await readJson(req, 1000);
      return poll(req, res, url, idParam(m[1]));
    }
    if (req.method === "GET" && (m = p.match(/^\/api\/outbox\/([^/]+)$/))) {
      if (!/^\d+$/.test(url.searchParams.get("pid") || "")) throw new HttpError(400, "pid is required: a read never claims messages");
      return poll(req, res, url, idParam(m[1]));
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/outbox\/([^/]+)\/ack$/))) return ack(req, res, idParam(m[1], MESSAGE_ID_RE));

    // Who's signed in, and the agent token
    if (req.method === "GET" && p === "/api/access") {
      return sendJson(res, 200, {
        you: auth.kind === "you",
        browsers: [...store.browsers.values()].map((b) => ({
          id: b.hash.slice(0, 6),
          current: auth.kind === "you" && b.hash === auth.browser.hash,
          name: browserName(b.agent || ""),
          createdAt: new Date(b.createdAt).toISOString(),
          lastSeen: new Date(b.lastSeen).toISOString(),
        })).sort((a, b) => ms(b.lastSeen) - ms(a.lastSeen)),
        token: { fingerprint: agentToken.fingerprint, rotatedAt: agentToken.rotatedAt },
      });
    }
    if (req.method === "POST" && p === "/api/access/sign-out-others") {
      await readJson(req, 1000);
      const n = store.dropBrowsersExcept(auth.browser.hash);
      closeRevokedStreams();
      log(`[agent-hub] signed out ${n} other browser${n === 1 ? "" : "s"}`);
      return sendJson(res, 200, { ok: true, signedOut: n });
    }
    if (req.method === "POST" && p === "/api/access/rotate-token") {
      await readJson(req, 1000);
      agentToken.rotate();
      return sendJson(res, 200, { ok: true, fingerprint: agentToken.fingerprint, rotatedAt: agentToken.rotatedAt });
    }

    // The Agent Hub app (`npm run setup`): its tasks and Start menu entry, and whether its window opens at sign-in.
    if (req.method === "GET" && p === "/api/app") return sendJson(res, 200, { app: await appStatus() });
    if (req.method === "PUT" && p === "/api/app") {
      const body = await readJson(req, 1000);
      if (typeof body.atSignIn !== "boolean") throw new HttpError(400, "atSignIn must be true or false");
      if (!appOf(readLaunch(home))) throw new HttpError(409, "The Agent Hub app isn't set up here: run `npm run setup` in the agent-hub folder.");
      writeLaunch(home, { app: { atSignIn: body.atSignIn } });
      log(`[agent-hub] the Agent Hub window ${body.atSignIn ? "opens" : "doesn't open"} at Windows sign-in from now on`);
      touchModel();
      return sendJson(res, 200, { app: await appStatus() });
    }

    // Dashboard state
    if (req.method === "GET" && p === "/api/state") return sendJson(res, 200, current().payload);
    if (req.method === "GET" && p === "/api/stream") return stream(req, res, auth);

    // Sessions
    if (req.method === "GET" && (m = p.match(/^\/api\/sessions\/([^/]+)\/activity$/))) {
      const id = idParam(m[1]);
      return sendJson(res, 200, { activity: activityView(store.activity(id, Number(url.searchParams.get("limit")) || 50)) });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/messages$/))) {
      const id = idParam(m[1]);
      knownSession(id);
      const body = await readJson(req, 64_000);
      return sendJson(res, 201, { ok: true, message: queuePrompt(id, body.text, body.mode) });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/abort$/))) {
      const id = idParam(m[1]);
      knownSession(id);
      await readJson(req, 1000);
      if (!sessionLive(id)) throw new HttpError(409, "This session isn't running, or its sidecar isn't connected, so there is nothing to stop from here.");
      return sendJson(res, 201, { ok: true, message: store.createMessage(id, "abort", null, null) });
    }
    if (req.method === "POST" && p === "/api/open-in-copilot") {
      // The hub builds the link itself from a session id it knows; nothing else can be launched through here. Every
      // outcome goes to the log, so an open that didn't happen can be traced.
      const body = await readJson(req, 1000);
      const id = typeof body.session_id === "string" ? body.session_id : "";
      const refuse = (status, message) => {
        log(`[agent-hub] open in Copilot refused (${COPILOT_SESSION_RE.test(id) ? id : "not a session id"}): ${message}`);
        throw new HttpError(status, message);
      };
      if (!COPILOT_SESSION_RE.test(id)) refuse(400, "session_id must be a Copilot session id (a UUID)");
      // The app's own references can name a session by its workspace's id: that's the session it holds.
      const sessionId = sessionOfWorkspace(id) ?? id;
      // A session on the weekly cleanup list is the app's own, idle for weeks: the hub may not hold it otherwise.
      if (!store.sessions.has(sessionId) && !app.sessions.has(sessionId) && !cleanupCache?.rows?.some((r) => r.id === sessionId)) refuse(404, "unknown session");
      const link = copilotLink(sessionId);
      try {
        await openLink(link);
      } catch (err) {
        const why = err?.code || err?.message || String(err);
        log(`[agent-hub] open in Copilot failed (${id}): ${why}`);
        throw new HttpError(502, `Couldn't open the Copilot app (${why}).`);
      }
      log(`[agent-hub] opened ${link} in Copilot`);
      return sendJson(res, 200, { ok: true, url: link, read: recordOpened(sessionId) });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/messages\/([^/]+)\/cancel$/))) {
      const result = store.cancel(idParam(m[1], MESSAGE_ID_RE));
      await readJson(req, 1000);
      if (!result) throw new HttpError(404, "unknown message");
      if (result.conflict) return sendJson(res, 409, { error: `message is already ${result.message.status}`, message: result.message });
      touchModel();
      return sendJson(res, 200, { ok: true, message: result.message });
    }

    // Agents
    if (req.method === "GET" && (m = p.match(/^\/api\/agents\/([^/]+)$/))) {
      return sendJson(res, 200, agentDetail(findAgent(idParam(m[1], AGENT_KEY_RE))));
    }
    if (req.method === "GET" && (m = p.match(/^\/api\/agents\/([^/]+)\/activity$/))) {
      const agent = findAgent(idParam(m[1], AGENT_KEY_RE));
      const limit = Number(url.searchParams.get("limit")) || 60;
      return sendJson(res, 200, { activity: activityView(store.activityFor(agent.sessionIds, limit)) });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/agents\/([^/]+)\/override$/))) {
      const key = idParam(m[1], AGENT_KEY_RE);
      const body = await readJson(req, 4000);
      const patch = { reset: body.reset === true };
      if ("name" in body) patch.name = optString(body.name, 80, "name");
      if ("description" in body) patch.description = optString(body.description, 300, "description");
      if ("icon" in body) {
        if (body.icon !== null && !AGENT_ICONS.includes(body.icon)) fail(`icon must be one of ${AGENT_ICONS.join(", ")}`);
        patch.icon = body.icon;
      }
      if ("color" in body) {
        if (body.color !== null && !AGENT_COLORS.includes(body.color)) fail(`color must be one of ${AGENT_COLORS.join(", ")}`);
        patch.color = body.color;
      }
      // `pinned` is the pre-0.4 name of `flagged`.
      if ("pinned" in body && !("flagged" in body)) body.flagged = body.pinned;
      for (const flag of ["flagged", "hidden"]) {
        if (flag in body) {
          if (typeof body[flag] !== "boolean") fail(`${flag} must be true or false`);
          patch[flag] = body[flag];
        }
      }
      // Resetting the name, description, icon and colour keeps the agent always-on: that has its own switch.
      const keep = patch.reset ? store.overrides[`agent:${key}`]?.alwaysOn : null;
      let overrides = store.setOverride(`agent:${key}`, patch);
      if (keep) overrides = store.setOverride(`agent:${key}`, { alwaysOn: keep });
      touchModel();
      return sendJson(res, 200, { ok: true, key, overrides });
    }
    // Always-on (0.13): only you mark an agent, from a signed-in browser. A new mark needs the agent in view; it gets the
    // first emoji no other always-on agent has. Taking it off stops any wake under way.
    if ((req.method === "PUT" || req.method === "DELETE") && (m = p.match(/^\/api\/agents\/([^/]+)\/always-on$/))) {
      const key = idParam(m[1], AGENT_KEY_RE);
      const body = await readJson(req, 4000);
      const prev = store.overrides[`agent:${key}`]?.alwaysOn || null;
      if (req.method === "DELETE") {
        if (!prev) throw new HttpError(404, "This agent isn't always-on.");
        store.setOverride(`agent:${key}`, { alwaysOn: null });
        cancelWakes(key);
        stoppedSince.delete(key);
        const bubbles = { ...(store.getSetting("always_on_bubbles") || {}) };
        if (key in bubbles) {
          delete bubbles[key];
          store.setSetting("always_on_bubbles", bubbles);
        }
        const woke = { ...(store.getSetting("always_on_woke") || {}) };
        if (key in woke) {
          delete woke[key];
          store.setSetting("always_on_woke", woke);
        }
        touchModel();
        log(`[agent-hub] always-on off: ${key}`);
        return sendJson(res, 200, { ok: true, key });
      }
      if (key === "other") fail("Other sessions is a bucket of sessions, not one agent: mark one of them instead.");
      const agent = prev ? current().model.agents.find((a) => a.key === key) || null : findAgent(key);
      const marks = alwaysOnMarks();
      if (!prev && marks.length >= MAX_ALWAYS_ON) fail(`At most ${MAX_ALWAYS_ON} agents can be always-on.`);
      let emoji = prev?.emoji ?? null;
      if ("emoji" in body) {
        if (!isAlwaysOnEmoji(body.emoji)) fail("emoji must be one of the always-on emoji (alwaysOn.palette in GET /api/state)");
        emoji = body.emoji;
      }
      emoji ||= pickEmoji(marks.filter((x) => x.key !== key).map((x) => x.emoji));
      const message = "message" in body ? optString(body.message, MESSAGE_MAX, "message") : prev?.message ?? null;
      let quietMinutes = prev?.quietMinutes ?? null;
      if ("quiet_minutes" in body) {
        if (body.quiet_minutes !== null && !QUIET_CHOICES.includes(body.quiet_minutes)) fail(`quiet_minutes must be null or one of ${QUIET_CHOICES.join(", ")}`);
        quietMinutes = body.quiet_minutes;
      }
      // The schedule rule is on unless you turn it off.
      let scheduleCheck = prev?.scheduleCheck !== false;
      if ("schedule_check" in body) {
        if (typeof body.schedule_check !== "boolean") fail("schedule_check must be true or false");
        scheduleCheck = body.schedule_check;
      }
      // The loop check (0.13.1): a file its loop writes on every pass, and how long without a sign of life is a stop.
      let loop = prev?.loop ?? null;
      if ("loop_file" in body) {
        if (body.loop_file === null || body.loop_file === "") loop = null;
        else {
          if (typeof body.loop_file !== "string" || body.loop_file.length > 500) fail("loop_file must be the path of a file, at most 500 characters");
          // A path copied from Explorer comes in quotes.
          const file = body.loop_file.trim().replace(/^"(.*)"$/, "$1");
          if (!path.isAbsolute(file)) fail("loop_file must be a full path, such as C:\\…\\runs.jsonl");
          // The path it has stays as it is, even while the hub can't read it, so the rest of the dialog still saves.
          if (prev?.loop?.path !== path.resolve(file)) {
            let st = null;
            try {
              st = fs.statSync(file);
            } catch {
              fail("loop_file: there's no file at that path");
            }
            if (!st.isFile()) fail("loop_file must be a file (changes in its folder count too)");
            loop = { path: path.resolve(file), minutes: loop?.minutes ?? LOOP_MINUTES };
          }
        }
      }
      if ("loop_minutes" in body && body.loop_minutes !== null) {
        const v = body.loop_minutes;
        if (!Number.isInteger(v) || v < 15 || v > 1440) fail("loop_minutes must be a whole number of minutes from 15 to 1440");
        if (loop) loop = { ...loop, minutes: v };
      }
      const next = {
        at: prev?.at ?? new Date(clock()).toISOString(),
        emoji,
        message,
        quietMinutes,
        scheduleCheck,
        loop,
        // The session it's watched and woken in is the one it had when you marked it; take it off and mark it again
        // to follow a new one.
        sessionId: prev?.sessionId ?? agent?.targetSessionId ?? null,
        name: agent?.name ?? prev?.name ?? key,
      };
      store.setOverride(`agent:${key}`, { alwaysOn: next });
      touchModel();
      log(`[agent-hub] always-on ${prev ? "changed" : "on"}: ${key}`);
      return sendJson(res, prev ? 200 : 201, { ok: true, key, always_on: next });
    }
    // A wake Atlas was asked to send: read it with the agent token (it's the hub's, so a wake the hub didn't make can't
    // be read), then report whether it went out. Send only while `send` is true.
    if ((m = p.match(/^\/api\/always-on\/wakes\/([^/]+)$/)) && (req.method === "GET" || req.method === "POST")) {
      const id = idParam(m[1], MESSAGE_ID_RE);
      const list = wakeList();
      const w = list.find((x) => x.id === id);
      if (!w) throw new HttpError(404, "unknown wake");
      if (req.method === "GET") {
        return sendJson(res, 200, {
          id: w.id,
          send: !w.outcome,
          status: w.outcome ? (w.how === "itself" ? "back by itself" : w.outcome) : "open",
          agent: w.name,
          agent_key: w.key,
          session_id: w.sessionId,
          reason: w.reason,
          message: w.message,
          created_at: new Date(w.createdAt).toISOString(),
        });
      }
      const body = await readJson(req, 2000);
      if (typeof body.sent !== "boolean") fail("sent must be true or false");
      const reason = optString(body.reason, 200, "reason");
      if (w.sent !== null && w.sent !== undefined) return sendJson(res, 200, { ok: true, already: true });
      Object.assign(w, { reportedAt: clock(), sent: body.sent, report: body.sent ? null : reason });
      saveWakes(list);
      planner.answerTrigger(`wake:${w.id}`, body.sent ? "sent" : `not sent${reason ? `: ${reason}` : ""}`);
      log(`[agent-hub] Atlas reported wake ${w.id.slice(0, 8)}: ${body.sent ? "sent" : "not sent"}`);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/agents\/([^/]+)\/note$/))) {
      const agent = findAgent(idParam(m[1], AGENT_KEY_RE));
      const body = await readJson(req, 1000);
      if (!agent.note) throw new HttpError(409, "This agent has no note right now.");
      let message = null;
      if (body.action !== "dismiss") {
        const action = agent.note.actions?.[Number(body.action)];
        if (!action) fail("action must be the index of one of the note's actions, or \"dismiss\"");
        if (action.type !== "message") fail("only message actions run on the hub; open actions run in the browser");
        const target = action.session_id || agent.targetSessionId || orchestratorSessionId();
        if (!target) throw new HttpError(409, "There is no session to send this to. Set an orchestrator in Settings.");
        message = queuePrompt(target, action.text);
      }
      store.setOverride(`agent:${agent.key}`, { noteDismissedAt: new Date().toISOString(), noteDismissedText: agent.note.text });
      touchModel();
      return sendJson(res, 200, { ok: true, message });
    }

    // Tasks and review
    if (req.method === "POST" && p === "/api/tasks") {
      const body = await readJson(req, 64_000);
      const text = optString(body.text, MAX_MESSAGE_CHARS, "text");
      if (!text) fail("text is required");
      const repo = optString(body.repo, 200, "repo");
      const key = body.agent_key ?? null;
      // Given for one of the user's priorities ("Give to an agent"): the priority gets linked to whoever takes it.
      const priority = body.priority_id === undefined || body.priority_id === null ? null
        : typeof body.priority_id === "string" ? planner.need(body.priority_id) : fail("priority_id must be a string");
      let target;
      let prompt;
      if (!key || key === "orchestrator") {
        target = orchestratorSessionId();
        if (!target) throw new HttpError(409, `No session is set for ${orchestratorName()}. Choose its session in Settings.`);
        prompt = `New task from the Agent Hub dashboard. Decide which agent (Project, automation or session) should take it, or start one.${repo ? `\nRepository: ${repo}` : ""}\n\n${text}`;
      } else {
        if (typeof key !== "string" || !AGENT_KEY_RE.test(key)) fail("agent_key is not a valid agent key");
        const agent = findAgent(key);
        target = agent.targetSessionId;
        if (!target) throw new HttpError(409, `${agent.name} has no session to give tasks to. Send it to the orchestrator instead.`);
        prompt = `New task from the Agent Hub dashboard${repo ? ` (repository: ${repo})` : ""}:\n\n${text}`;
      }
      const message = queuePrompt(target, prompt);
      let linked = null;
      if (priority) {
        const { model } = current();
        const agent = key && key !== "orchestrator" ? model.agents.find((a) => a.key === key) : model.agents.find((a) => a.sessionIds.includes(target));
        if (agent) {
          planner.link(priority.id, { agent_key: agent.key });
          linked = agent.key;
        }
      }
      return sendJson(res, 201, { ok: true, message, target: { sessionId: target, title: titleOf(target), live: sessionLive(target) }, linked_agent_key: linked });
    }
    if (req.method === "GET" && (m = p.match(/^\/api\/tasks\/([^/]+)$/))) {
      const task = findTask(idParam(m[1], TASK_ID_RE));
      const view = task.sessionId ? viewCache.get(task.sessionId)?.view : null;
      return sendJson(res, 200, {
        task,
        detail: task.kind === "session" ? taskDetail(task, view, app) : null,
        activity: task.sessionId ? activityView(store.activity(task.sessionId, 40)) : [],
      });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/tasks\/([^/]+)\/review$/))) {
      let task = findTask(idParam(m[1], TASK_ID_RE));
      const body = await readJson(req, 4000);
      // A Project's result is its coordinator's.
      if (task.kind === "project" && ["reviewed", "opened", "reopen"].includes(body.action)) task = findTask(task.sessionId);
      const key = `task:${task.id}`;
      if (body.action === "reviewed" || body.action === "opened") {
        if (task.kind !== "session" || !task.result) throw new HttpError(409, "This task has no result to review.");
        // "opened": a page opened the result in Copilot without the hub's opener, which counts as reading it.
        const resolution = body.action === "opened" ? "Opened in Copilot" : "Marked reviewed";
        store.setOverride(key, { reviewedAt: new Date().toISOString(), resolution });
        store.logReview({ taskId: task.id, agentKey: task.agentKey, title: task.title, kind: task.result.kind, resolution });
      } else if (body.action === "reopen") {
        // Back to To review, also past a later prompt or the PR's end, until a newer result arrives.
        store.setOverride(key, { reviewedAt: null, resolution: null, reopenedAt: new Date().toISOString() });
      } else if (body.action === "hide" || body.action === "unhide") {
        store.setOverride(key, { hidden: body.action === "hide" });
      } else if (body.action === "rename") {
        store.setOverride(key, { title: optString(body.title, 120, "title") });
      } else {
        fail("action must be reviewed, opened, reopen, hide, unhide or rename");
      }
      touchModel();
      return sendJson(res, 200, { ok: true, overrides: store.overrides[key] ?? {} });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/tasks\/([^/]+)\/flag$/))) {
      const task = findTask(idParam(m[1], TASK_ID_RE));
      const body = await readJson(req, 1000);
      if (typeof body.flagged !== "boolean") fail("flagged must be true or false");
      if (task.kind === "scheduled" || task.kind === "request") {
        throw new HttpError(409, "Queued runs and requests are replaced when they start, so they can't be flagged. Flag their agent instead.");
      }
      store.setOverride(`task:${task.id}`, { flagged: body.flagged });
      touchModel();
      return sendJson(res, 200, { ok: true, flagged: body.flagged });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/tasks\/([^/]+)\/send-back$/))) {
      const task = findTask(idParam(m[1], TASK_ID_RE));
      const body = await readJson(req, 64_000);
      const feedback = optString(body.feedback, MAX_MESSAGE_CHARS, "feedback");
      if (!feedback) fail("feedback is required");
      if (task.kind !== "session") throw new HttpError(409, "Only session tasks can be sent back.");
      const message = queuePrompt(task.sessionId, `Changes requested from review on the Agent Hub dashboard:\n\n${feedback}`);
      store.setOverride(`task:${task.id}`, { reviewedAt: new Date().toISOString(), resolution: "Sent back with feedback" });
      store.logReview({ taskId: task.id, agentKey: task.agentKey, title: task.title, kind: task.result?.kind ?? null, resolution: "Sent back with feedback" });
      touchModel();
      return sendJson(res, 201, { ok: true, message });
    }
    if (req.method === "POST" && p === "/api/review/mark-all") {
      const body = await readJson(req, 2000);
      const types = Array.isArray(body.types) && body.types.length ? body.types : ["result", "pr", "error"];
      const { model } = current();
      let count = 0;
      for (const item of model.review.items) {
        if (!types.includes(item.type) || item.requestId || !item.taskId) continue;
        // A result that asks you something waits for your answer, not a mark (REV-6).
        if (item.ask && body.include_asks !== true) continue;
        store.setOverride(`task:${item.taskId}`, { reviewedAt: new Date().toISOString(), resolution: "Marked reviewed" });
        store.logReview({ taskId: item.taskId, agentKey: item.agentKey, title: item.title, kind: item.type, resolution: "Marked reviewed" });
        count += 1;
      }
      touchModel();
      return sendJson(res, 200, { ok: true, count });
    }
    if (req.method === "POST" && p === "/api/answers") {
      const body = await readJson(req, 64_000);
      const sessionId = typeof body.session_id === "string" && SESSION_ID_RE.test(body.session_id) ? body.session_id : fail("session_id is required");
      const requestId = typeof body.request_id === "string" && body.request_id.length <= 200 ? body.request_id : fail("request_id is required");
      const kind = body.kind;
      if (kind === "permission") throw new HttpError(403, "Permission requests are answered in the Copilot app, never from the dashboard.");
      if (!["question", "plan", "elicitation"].includes(kind)) fail("kind must be question, plan or elicitation");
      knownSession(sessionId);
      // Build the view fresh: liveness and the pending request must be current when deciding to deliver an answer.
      const view = buildView(sessionId);
      if (view.running === false) throw new HttpError(409, "This session isn't running any more, so it can only be picked up in the Copilot app.");
      if (!view.live) throw new HttpError(409, "This session's sidecar isn't connected. Answer it in the Copilot app.");
      const w = view.waiting.find((x) => x.requestId === requestId);
      if (!w) throw new HttpError(409, "This request is no longer pending.");
      if (w.kind !== kind) fail(`request ${requestId} is a ${w.kind}, not a ${kind}`);
      const block = answerBlock(w, view);
      if (block === "old-sidecar") {
        throw new HttpError(409, "This session runs an older Agent Hub sidecar that can't deliver answers. Answer it in the Copilot app; the sidecar updates when the session restarts.");
      }
      if (block) throw new HttpError(409, "This request can only be answered in the Copilot app.");
      if (store.answerFor(sessionId, requestId)) throw new HttpError(409, "This request was already answered from the dashboard.");
      const response = validateAnswer(kind, w, body.response);
      const message = store.createMessage(sessionId, "answer", JSON.stringify({ requestId, kind, response }), null, requestId);
      touchModel();
      return sendJson(res, 201, { ok: true, message });
    }

    // Orchestrator ("Ask anything")
    if (req.method === "POST" && p === "/api/orchestrator/ask") {
      const body = await readJson(req, 64_000);
      const id = orchestratorSessionId();
      if (!id) throw new HttpError(409, `No session is set for ${orchestratorName()}. Choose its session in Settings.`);
      const text = optString(body.text, MAX_MESSAGE_CHARS, "text");
      if (!text) fail("text is required");
      const message = queuePrompt(id, text);
      store.setSetting("orchestrator_last_ask", { messageId: message.id, text, at: new Date().toISOString() });
      touchModel();
      return sendJson(res, 201, { ok: true, message });
    }

    // Settings
    if (req.method === "GET" && p === "/api/settings") return sendJson(res, 200, settingsView());
    if (req.method === "GET" && p === "/api/sessions") {
      refreshViews(false);
      return sendJson(res, 200, sessionsView());
    }
    if (req.method === "PUT" && p === "/api/settings") {
      const body = await readJson(req, 4000);
      const sessionField = (field) => {
        const v = body[field];
        if (v !== null && (typeof v !== "string" || !SESSION_ID_RE.test(v))) fail(`${field} must be a session id, or null to clear it`);
        return v;
      };
      for (const field of ["curator_session_id", "planner_session_id"]) {
        if (field in body) store.setSetting(field, sessionField(field));
      }
      // There's one Atlas now: an orchestrator id sets Atlas's session, and null forgets the old orchestrator.
      if ("orchestrator_session_id" in body) {
        const v = sessionField("orchestrator_session_id");
        if (v && !("planner_session_id" in body)) store.setSetting("planner_session_id", v);
        store.setSetting("orchestrator_session_id", null);
      }
      if ("orchestrator_name" in body) store.setSetting("orchestrator_name", optString(body.orchestrator_name, 40, "orchestrator_name"));
      if ("item_cutoff_days" in body) {
        const v = body.item_cutoff_days;
        if (v !== null && !(Number.isFinite(v) && v >= 0.25 && v <= 90)) fail("item_cutoff_days must be a number from 0.25 to 90, or null for the default");
        store.setSetting("item_cutoff_days", v);
      }
      if ("requests_feed" in body) {
        const v = body.requests_feed;
        const why = v === null ? null : feedPathProblem(v);
        if (why) fail(`requests_feed ${why}, or null to find the feed on its own`);
        store.setSetting("requests_feed", v === null ? null : path.normalize(v.trim()));
        requestsFeed.reset();
        requestsFeed.check();
      }
      refreshApp();
      return sendJson(res, 200, settingsView());
    }

    // Your marks on people's requests (0.18): Done on Today, kept in hub.db and never written to the Secretary's file.
    // Marking is yours alone; the marks are open to both, so the Secretary can close them in its own list.
    if (req.method === "POST" && p === "/api/requests/mark") {
      const body = await readJson(req, 4000);
      const id = typeof body.id === "string" && body.id && body.id.length <= 2100 ? body.id : fail("id is required");
      if (typeof body.done !== "boolean") fail("done must be true or false");
      const it = queuedRequest(id);
      if (!body.done) {
        // The request's other id too (an ask of Atlas's plan it folds into), so it doesn't stay done by that one.
        const reopened = store.unmarkRequests([id, ...(it?.alias || [])]) > 0;
        if (reopened) {
          marksRev += 1;
          touchModel();
        }
        return sendJson(res, 200, { ok: true, id, done: false, reopened });
      }
      if (!it) throw new HttpError(404, "This request isn't in your queue any more.");
      if (it.status === "done" && !it.marked) throw new HttpError(409, "This request is already done.");
      // Never before the request's own time, so a clock that runs behind the feed's can't end the mark at once.
      const now = clock();
      const mark = { markedAt: Math.max(now, Date.parse(it.at || "") || 0), requestAt: it.at || null, seenAt: now };
      const m = store.markRequest(id, { ...mark, source: it.by });
      for (const k of it.alias || []) store.markRequest(k, { ...mark, source: "atlas" });
      marksRev += 1;
      touchModel();
      return sendJson(res, 200, { ok: true, id, done: true, marked_at: new Date(m.markedAt).toISOString() });
    }
    if (req.method === "GET" && p === "/api/requests/marks") {
      const q = requestsView(planner.view(current().model));
      return sendJson(res, 200, { marks: q.done.filter((it) => it.marked && it.by === "feed").map((it) => ({ id: it.id, marked_at: it.marked.at })) });
    }

    // Curator
    if (req.method === "GET" && p === "/api/curator/context") return sendJson(res, 200, curatorContext());
    if (req.method === "GET" && p === "/api/atlas/instructions") {
      let text;
      try {
        text = fs.readFileSync(ATLAS_INSTRUCTIONS, "utf8");
      } catch {
        throw new HttpError(404, "docs/atlas.md is missing");
      }
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS });
      return res.end(text);
    }
    if (req.method === "PUT" && p === "/api/curator/overlay") {
      const next = validateOverlay(await readJson(req, 1_000_000));
      next.received_at = new Date().toISOString();
      store.setSetting("curator_overlay_v3", next);
      touchModel();
      refreshViews(true);
      const known = new Set(viewCache.keys());
      const { model } = recompute(true);
      const taskIds = new Set(model.tasks.map((t) => t.id));
      const referenced = next.agents.flatMap((a) => [...a.session_ids, ...(a.target_session_id ? [a.target_session_id] : [])]);
      return sendJson(res, 200, {
        ok: true,
        generated_at: next.generated_at,
        received_at: next.received_at,
        agents: next.agents.length,
        tasks: next.tasks.length,
        unknown_session_ids: [...new Set(referenced)].filter((id) => !known.has(id)),
        unknown_task_ids: next.tasks.map((t) => t.id).filter((id) => !taskIds.has(id)),
      });
    }
    if (req.method === "PUT" && p === "/api/items") {
      throw new HttpError(410, "PUT /api/items was replaced by PUT /api/curator/overlay in Agent Hub 0.3. See the Curator API section of the README.");
    }
    if (req.method === "POST" && p === "/api/curator/refresh") {
      await readJson(req, 1000);
      const result = refreshCurator();
      return sendJson(res, result.deduplicated ? 200 : 201, { ok: true, ...result });
    }
    if (req.method === "PUT" && p === "/api/curator/priority-matches") return putPriorityMatches(req, res);
    if (req.method === "PUT" && p === "/api/curator/diary-draft") {
      const body = await readJson(req, 100_000);
      if (!isDate(body.date)) fail("date must be a day like 2026-11-24");
      if (body.date > planner.today()) fail("date can't be in the future");
      planner.saveDiaryDraft(body.date, body.markdown);
      return sendJson(res, 200, { ok: true, date: body.date });
    }
    if (req.method === "PUT" && p === "/api/curator/weekly-review-draft") {
      const body = await readJson(req, 100_000);
      if (!isDate(body.week) || weekStart(body.week) !== body.week) fail("week must be the Monday it starts on, like 2026-11-23");
      if (body.week > planner.today()) fail("week can't be in the future");
      if (body.focus_goals !== undefined && !Array.isArray(body.focus_goals)) fail("focus_goals must be an array of strings");
      planner.saveReviewDraft(body.week, { markdown: body.markdown, goals: body.focus_goals });
      return sendJson(res, 200, { ok: true, week: body.week });
    }
    // Atlas's bubbles for the always-on agents: one short line each, about what the agent is doing today.
    if (req.method === "PUT" && p === "/api/curator/bubbles") {
      const body = await readJson(req, 20_000);
      if (!Array.isArray(body.bubbles) || body.bubbles.length > MAX_ALWAYS_ON) fail(`bubbles must be an array of at most ${MAX_ALWAYS_ON}`);
      const marked = new Set(alwaysOnMarks().map((x) => x.key));
      const now = clock();
      const fresh = {};
      const unknown = [];
      body.bubbles.forEach((b, i) => {
        const at = `bubbles[${i}]`;
        if (!b || typeof b !== "object" || Array.isArray(b)) fail(`${at} must be an object`);
        if (typeof b.agent_key !== "string" || !AGENT_KEY_RE.test(b.agent_key)) fail(`${at}.agent_key must be an agent key`);
        const text = oneLine(b.text, BUBBLE_MAX, `${at}.text`, true);
        if (marked.has(b.agent_key)) fresh[b.agent_key] = { text, at: now };
        else unknown.push(b.agent_key);
      });
      // Only always-on agents have bubbles: those of agents taken off since are dropped.
      const saved = Object.fromEntries(Object.entries({ ...(store.getSetting("always_on_bubbles") || {}), ...fresh }).filter(([k]) => marked.has(k)));
      store.setSetting("always_on_bubbles", saved);
      touchModel();
      return sendJson(res, 200, { ok: true, saved: Object.keys(fresh).length, unknown_agent_keys: unknown });
    }

    // Atlas's jury (0.15): its votes come with the agent token; the report is open to both; acting on it, stopping a
    // heads-up and letting a kind go ahead without a click are yours alone.
    if (req.method === "PUT" && p === "/api/jury/votes") return putJuryVotes(req, res);
    if (req.method === "GET" && p === "/api/jury") {
      const s = planner.settings();
      return sendJson(res, 200, { on: !!s.jury, models: s.jury_models, report: juryReportNow(), autonomy: juryAutonomy() });
    }
    if (req.method === "PUT" && p === "/api/jury/autonomy") {
      const body = await readJson(req, 1000);
      if (typeof body.kind !== "string" || !Object.hasOwn(KINDS, body.kind)) fail(`kind must be one of ${Object.keys(KINDS).join(", ")}`);
      if (typeof body.on !== "boolean") fail("on must be true or false");
      const row = juryReportNow(true).kinds.find((k) => k.kind === body.kind);
      if (body.on && row.neverAuto) throw new HttpError(409, `${KINDS[body.kind]} always wait for you.`);
      if (body.on && !row.eligible) throw new HttpError(409, "The jury hasn't earned this kind yet: it needs 20 of your decisions, 95% matched, and no miss in the last 10.");
      const all = { ...juryAutonomy(), [body.kind]: { on: body.on, at: new Date(clock()).toISOString(), why: body.on ? null : "you turned it off" } };
      store.setSetting("jury_autonomy", all);
      reportCache = null;
      touchModel();
      log(`[agent-hub] jury: ${body.kind} ${body.on ? "may go ahead without a click" : "back to shadow scoring"}`);
      return sendJson(res, 200, { ok: true, autonomy: all, report: juryReportNow() });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/jury\/items\/([^/]+)\/(do|stop)$/))) {
      const id = idParam(m[1], JURY_ID_RE);
      const item = juryCache.get(id);
      if (!item) throw new HttpError(404, "This item isn't waiting for the jury any more.");
      if (item.leftAt || item.act?.doneAt) throw new HttpError(409, "This item was already decided.");
      const now = clock();
      if (m[2] === "stop") {
        if (!item.act || item.act.cancelledAt || item.act.stoppedAt) throw new HttpError(409, "The jury isn't about to act on this item.");
        Object.assign(item.act, { stoppedAt: now, why: "you stopped it" });
      } else {
        const option = unanimous(item.votes);
        if (!option || !executable(item, option)) throw new HttpError(409, "The jury isn't unanimous on something the hub can do here.");
        if (item.type !== "result" && !versionAtLeast(store.sessions.get(item.sessionId)?.sidecar?.version, JURY_SIDECAR)) {
          throw new HttpError(409, `Its Agent Hub sidecar is older than ${JURY_SIDECAR}, so Do it can't check the request first. Answer it yourself, or reload its extensions.`);
        }
        const messageId = juryDo(item, option, "do-it", now);
        item.act = { ...(item.act || {}), option, doneAt: now, via: "do-it", messageId: messageId ?? null };
      }
      store.jurySave(item);
      touchModel();
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/planner" || p.startsWith("/api/planner/")) return plannerRoute(req, res, p, url, auth);
    if (p.startsWith("/api/plan/") || p.startsWith("/api/atlas/")) return planRoute(req, res, p);
    throw new HttpError(404, "not found");
  }

  onRequest = (req, res) => {
    handle(req, res).catch((err) => {
      const status = err instanceof HttpError || err instanceof PlannerError ? err.status : 500;
      if (status === 500) log("[agent-hub] request failed:", err);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "internal error" : err.message, ...(err.extra || {}) });
      else res.end();
    });
  };

  const port = server.address().port;
  for (const host of ["127.0.0.1", "localhost"]) {
    allowedHosts.add(`${host}:${port}`);
    allowedOrigins.add(`http://${host}:${port}`);
  }

  const hubJson = path.join(home, "hub.json");
  if (options.writeHubInfo !== false) {
    fs.writeFileSync(hubJson, JSON.stringify({ port, pid: process.pid, version: VERSION, startedAt }, null, 2));
  }

  refreshApp();
  tailTick();
  guard("requests", () => requestsFeed.check())();
  refreshViews(true);
  const timers = [
    setInterval(guard("views", () => {
      refreshViews(false);
      recompute(false);
    }), 1000),
    setInterval(guard("refresh", () => {
      refreshViews(true);
      recompute(true);
    }), 5000),
    setInterval(guard("app-db", refreshApp), 10_000),
    // The Secretary's feed, reread when its file changes.
    setInterval(guard("requests", () => requestsFeed.check()), options.requestsPollMs ?? 15_000),
    setInterval(guard("tail", tailTick), 3000),
    setInterval(guard("prompt-scan", scanPromptsTick), 2000),
    setInterval(guard("sweep", () => store.sweep()), 10_000),
    setInterval(guard("persist", () => store.persist()), 2000),
    setInterval(guard("prune", () => {
      store.pruneActivity();
      if (store.pruneBrowsers(SESSION_IDLE_MS)) closeRevokedStreams();
    }), 60_000),
    setInterval(guard("tick", () => {
      noteAtlasLive();
      // A token rotated by `npm run rotate-token` takes over here, if no caller brought it up first.
      agentToken.load();
      if (streams.size) emit("tick", JSON.stringify(tickPayload()));
    }), options.tickIntervalMs ?? 15_000),
  ];
  const nudgeEvery = options.nudgeIntervalMs ?? NUDGE_INTERVAL_MS;
  if (nudgeEvery > 0) {
    timers.push(setInterval(() => {
      // The hub's own planning first, so the morning nudge reads the fallback plan.
      guard("planner", tickPlanner)();
      tickNudges().catch((err) => log("[agent-hub] nudges failed:", err?.message || err));
      tickNeedsToast().catch((err) => log("[agent-hub] Needs-you notification failed:", err?.message || err));
      // Before Atlas's schedule, so a wake goes ahead of a curation pass, and a restart too.
      guard("always-on", tickAlwaysOn)();
      guard("restarts", tickRestarts)();
      guard("jury", tickJury)();
      tickAtlas().catch((err) => log("[agent-hub] Atlas's schedule failed:", err?.message || err));
      guard("overdue automations", tickAutomations)();
    }, nudgeEvery));
  }
  setImmediate(guard("tail", tailTick));

  let closed = false;
  // ---------- self-update (updater.mjs) ----------
  // Only the hub `main()` starts gets one (never tests or other hubs): every 15 minutes in working hours, unless
  // Settings turns it off, it updates itself from the team's main once the tests pass there, then restarts once.
  const updater = options.selfUpdate
    ? createUpdater({
      root: options.selfUpdate.root,
      getState: () => store.getSetting("self_update") || {},
      setState: (patch) => store.setSetting("self_update", { ...(store.getSetting("self_update") || {}), ...patch }),
      ...(options.selfUpdate.runTests ? { runTests: options.selfUpdate.runTests } : {}),
      // Asked again right before main moves: the tests take minutes, and meanwhile you may have turned self-update off,
      // or the last live sidecar may have gone.
      beforeMove: () => (planner.settings().auto_update === false ? "it was turned off in Settings" : cantRestart()),
    })
    : null;
  let updateRunning = false;
  let lastUpdateCheck = 0;
  let lastSkip = null;
  // A self-update closes the hub and starts the new one: through the app's start task (`npm run setup`), which Task
  // Scheduler runs outside every session, or else by leaving it to a session's sidecar. So it only runs when one of
  // those will: the install's launch.json starts this checkout's hub, the kill switch is off, and the start task is
  // there or some session's sidecar is live. Otherwise it waits, and nothing moves (main moving without a restart
  // would serve new pages from old server code).
  let startTaskSeen = { name: null, ok: false };
  async function checkStartTask() {
    const name = appOf(readLaunch(home))?.tasks.start ?? null;
    startTaskSeen = { name, ok: !!name && (await (options.app?.taskExists ?? taskExists)(name)) };
    return startTaskSeen;
  }
  function restartBlock() {
    const launch = readLaunch(home);
    if (!launch) return "no sidecar starts the hub again (launch.json is missing, or autostart is off)";
    // What a sidecar and the app's launcher check before they start the hub (extension.mjs, app/launch.mjs).
    const node = String(launch.node || "");
    const script = String(launch.script || "");
    if (!path.isAbsolute(node) || !path.isAbsolute(script) || !fs.existsSync(node) || !fs.existsSync(script)) return "launch.json doesn't name a Node and a hub that are there";
    const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (!same(path.resolve(script), path.resolve(options.selfUpdate.root, "hub", "server.mjs"))) return "the sidecars start a hub from another folder";
    if (fs.existsSync(path.join(home, "disabled"))) return "the kill switch is on";
    // The app's start task starts it again, outside every session, when it runs this checkout's launcher.
    const a = appOf(launch);
    if (a?.tasks.start && startTaskSeen.ok && startTaskSeen.name === a.tasks.start && tasksRunHere(a, options.selfUpdate.root)) return null;
    if (launch.autostart === false) return "no sidecar starts the hub again (launch.json is missing, or autostart is off)";
    if (!views().some((v) => v.live)) return "no session's sidecar is live to start it again";
    return null;
  }
  const cantRestart = options.selfUpdate?.restartBlock ?? restartBlock;
  async function tickUpdate({ force = false } = {}) {
    if (!updater || updateRunning || closed) return null;
    const s = planner.settings();
    if (s.auto_update === false) return null;
    if (!force && (!inWatchHours(clock(), s) || Date.now() - lastUpdateCheck < UPDATE_EVERY_MS)) return null;
    lastUpdateCheck = Date.now();
    const state = () => store.getSetting("self_update") || {};
    await checkStartTask().catch(() => {});
    const waits = cantRestart();
    if ((state().waiting || null) !== waits) store.setSetting("self_update", { ...state(), waiting: waits });
    if (waits) {
      if (waits !== lastSkip) log(`[agent-hub] self-update waits: ${waits}`);
      lastSkip = waits;
      return { status: "skipped", reason: `the hub can't restart itself: ${waits}` };
    }
    updateRunning = true;
    try {
      const r = await updater.check();
      const n = r.commits?.length || 0;
      const list = `${(r.commits || []).slice(0, 5).map((c) => `${c.subject} (${c.author})`).join("; ")}${n > 5 ? `; and ${n - 5} more` : ""}`;
      if (r.status === "updated") {
        planner.recordNudge({
          key: `update:${r.to}`, kind: "update", day: planner.today(), title: "Agent Hub updated from the team's main",
          body: `${n} new commit${n === 1 ? "" : "s"}, with the tests passing: ${list}. The hub restarts to load ${n === 1 ? "it" : "them"}.`, link: "#/settings",
        }, true);
        log(`[agent-hub] self-update: ${r.from.slice(0, 7)} -> ${r.to.slice(0, 7)} (${n} commit${n === 1 ? "" : "s"}); restarting`);
        options.selfUpdate.restart?.();
      } else if (r.status === "moved") {
        // A release (or a pull by hand) moved main under the running hub: load it once, unless self-update was turned
        // off while this check ran.
        if (planner.settings().auto_update === false) return r;
        log(`[agent-hub] main moved to ${r.to.slice(0, 7)} since the hub started on ${r.from.slice(0, 7)}; restarting to load it`);
        options.selfUpdate.restart?.();
      } else if (r.status === "failed") {
        planner.recordNudge({
          key: `update-failed:${r.to}`, kind: "update-failed", day: planner.today(), title: "An update to Agent Hub didn't pass its tests",
          body: `${r.failing.length ? `Failing: ${r.failing.slice(0, 3).join("; ")}.` : "The test run failed."} The hub stays as it is, and tries again once the team's main moves. New there: ${list}.`,
          link: "#/settings",
        }, true);
        log(`[agent-hub] self-update: ${r.to.slice(0, 7)} failed its tests: ${r.failing.join("; ") || "(none named)"}`);
      } else if (r.status === "skipped" && r.blocked) {
        planner.recordNudge({
          key: `update-blocked:${r.blocked}`, kind: "update-failed", day: planner.today(), title: "An update to Agent Hub can't land",
          body: `${r.reason[0].toUpperCase()}${r.reason.slice(1)}. The hub stays as it is until that's sorted out (Settings → Hub).`, link: "#/settings",
        }, true);
        if (r.reason !== lastSkip) log(`[agent-hub] self-update blocked: ${r.reason}`);
      } else if (r.status === "skipped" && r.reason !== lastSkip) log(`[agent-hub] self-update skipped: ${r.reason}`);
      lastSkip = r.status === "skipped" ? r.reason : null;
      return r;
    } catch (err) {
      log(`[agent-hub] self-update failed: ${err?.message || err}`);
      return { status: "error", error: String(err?.message || err) };
    } finally {
      updateRunning = false;
    }
  }
  if (updater) timers.push(setInterval(() => tickUpdate().catch(() => {}), 60_000));

  async function close() {
    if (closed) return;
    closed = true;
    scanStopped = true;
    for (const t of timers) clearInterval(t);
    clearTimeout(matchTimer);
    for (const [res] of streams.entries()) res.end();
    streams.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    try {
      if (options.writeHubInfo !== false && JSON.parse(fs.readFileSync(hubJson, "utf8")).pid === process.pid) fs.rmSync(hubJson, { force: true });
    } catch {}
    await scanRun?.catch(() => {});
    store.close();
  }

  return {
    port,
    // The agent token as it is now (rotating it changes this).
    get token() {
      return agentToken.current;
    },
    signInUrl: (opts) => `http://127.0.0.1:${port}/login?code=${signInCode(home, opts)}`,
    url: `http://127.0.0.1:${port}`, store, server, close, state: () => current().payload, scanPrompts: scanAllPrompts, planner, tickPlanner, tickNudges, tickAtlas, tickAutomations, noteAtlasLive, tickNeedsToast, tickAlwaysOn, tickUpdate,
    tickRestarts, tickJury,
    // Reads the Secretary's feed now, if it changed, looking for it afresh (the hub does every 15 seconds): for tests
    // and checks.
    tickRequests: () => requestsFeed.check({ rescan: true }),
    // Each session cut off mid-turn, and why it isn't due a restart (null when it is): for tests and checks.
    restartReasons: () => restartCandidates(current().model).map((x) => [x.v.id, x.why]),
    // What the hub holds, unsent, for each open event stream.
    streams: () => streams.backlog(),
  };
}

function extensionInstallDir() {
  return path.join(copilotHome(), "extensions", "agent-hub");
}

async function main() {
  const home = hubHome();
  if (process.argv.includes("--print-url")) {
    // A single-use sign-in link. `--valid <minutes>` keeps it longer than the usual 15 minutes (at most a day).
    const i = process.argv.indexOf("--valid");
    const minutes = i > 0 ? Number(process.argv[i + 1]) : 15;
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
      console.error("--valid takes a number of minutes from 1 to 1440");
      process.exit(1);
    }
    loadOrCreateToken(home);
    let port = Number(process.env.AGENT_HUB_PORT || DEFAULT_PORT);
    try {
      port = JSON.parse(fs.readFileSync(path.join(home, "hub.json"), "utf8")).port || port;
    } catch {}
    console.log(`http://127.0.0.1:${port}/login?code=${signInCode(home, { ttlMs: minutes * 60_000 })}`);
    return;
  }
  // Every line the hub prints from here on starts with the time: hub.log is what you read when something went wrong.
  for (const k of ["log", "error", "warn"]) {
    const write = console[k].bind(console);
    console[k] = (...args) => write(new Date().toISOString(), ...args);
  }
  // Output that isn't a terminal is the log a sidecar or the app's launcher opened (hub.log): it never gets the token,
  // and it's kept small.
  const toTerminal = !!process.stdout.isTTY;
  if (!toTerminal) {
    try {
      tidyLogs(home, loadOrCreateToken(home));
    } catch {}
  }
  let hub;
  const startedBy = startedByOf();
  const shutdown = () => {
    hub.close().finally(() => process.exit(0));
  };
  // The hub updates itself from the team's main (updater.mjs). Once it has, it closes, and the app's start task
  // (`npm run setup`) starts the new code outside every Copilot session; without one, a live session's sidecar does.
  // AGENT_HUB_NO_SELF_UPDATE turns that off for this run; Settings turns it off for good.
  const restart = async () => {
    await hub.close().catch(() => {});
    const task = appOf(readLaunch(home))?.tasks.start;
    if (task && !fs.existsSync(path.join(home, "disabled"))) {
      const r = await runTask(task);
      console.error(r.ok ? `[agent-hub] restarting through the start task "${task}"` : `[agent-hub] the start task "${task}" didn't run (${r.out || "schtasks failed"}): a sidecar starts the hub again`);
    }
    process.exit(0);
  };
  const selfUpdate = process.env.AGENT_HUB_NO_SELF_UPDATE ? null : {
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    restart: () => setTimeout(() => restart().catch(() => process.exit(0)), 2000),
  };
  try {
    hub = await startHub({ notify: process.platform === "win32" ? windowsToast : null, selfUpdate, startedBy });
  } catch (err) {
    if (err?.code === "EADDRINUSE") {
      console.error(`Port ${process.env.AGENT_HUB_PORT || DEFAULT_PORT} is in use. Is the hub already running? Set AGENT_HUB_PORT to use another port.`);
      process.exit(1);
    }
    throw err;
  }
  const installed = fs.existsSync(path.join(extensionInstallDir(), "extension.mjs"));
  const disabled = fs.existsSync(path.join(home, "disabled"));
  for (const line of startupLines({ version: VERSION, url: hub.url, token: hub.token, signInUrl: toTerminal ? hub.signInUrl() : null, startedBy, toTerminal })) console.log(line);
  console.log(
    installed
      ? `Sidecar extension: installed (${extensionInstallDir()})`
      : "Sidecar extension: not installed. Run `npm run install-extension`, then start or reload Copilot sessions.",
  );
  if (disabled) console.log(`Kill switch is ON (${path.join(home, "disabled")}): sidecars stay inert. Run \`npm run enable\` to turn it off.`);
  console.log("Press Ctrl+C to stop.");
  if (!toTerminal) setInterval(() => rotateLog(path.join(home, "hub.log")), 10 * 60_000).unref();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
