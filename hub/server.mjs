#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VERSION, DEFAULT_PORT, hubHome, copilotHome, loadOrCreateToken } from "./config.mjs";
import { Store } from "./store.mjs";
import { emptyAppInfo, readAppDb, groupFor } from "./appdb.mjs";
import { Tailer } from "./tail.mjs";
import { STATE_PRIORITY, cut } from "./reducer.mjs";
import { buildItems, CURATOR_STATUSES, plain } from "./items.mjs";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const COOKIE = "agent_hub";
const DAY_MS = 24 * 3600_000;
const DEFAULT_ITEM_CUTOFF_DAYS = 3;
const QUIET_IDLE_MS = 45_000;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ITEM_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_MESSAGE_CHARS = 8000;
const LOST_GRACE_MS = 10_000;
const WAITING_TOOLS = { ask_user: "question", exit_plan_mode: "plan" };
export const CURATOR_REFRESH_TEXT = "Refresh the Agent Hub item list (requested from the dashboard).";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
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

/** Validates and normalizes a curator overlay (PUT /api/items). Throws HttpError(400) with a precise message. */
export function validateOverlay(body) {
  const fail = (msg) => {
    throw new HttpError(400, msg);
  };
  const optString = (value, max, where) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") fail(`${where} must be a string`);
    const s = value.trim();
    if (s.length > max) fail(`${where} is longer than ${max} characters`);
    return s || null;
  };
  if (!body || typeof body !== "object" || !Array.isArray(body.items)) fail("body must be an object with an items array");
  if (body.items.length > 200) fail("at most 200 items are allowed");
  let generatedAt = optString(body.generated_at, 40, "generated_at");
  if (generatedAt && Number.isNaN(Date.parse(generatedAt))) fail("generated_at must be an ISO 8601 timestamp");
  const keys = new Set();
  const items = body.items.map((raw, i) => {
    const at = `items[${i}]`;
    if (!raw || typeof raw !== "object") fail(`${at} must be an object`);
    if (typeof raw.key !== "string" || !ITEM_KEY_RE.test(raw.key)) fail(`${at}.key must match ${ITEM_KEY_RE}`);
    if (keys.has(raw.key)) fail(`${at}.key "${raw.key}" is used twice`);
    keys.add(raw.key);
    const title = optString(raw.title, 200, `${at}.title`);
    if (!title) fail(`${at}.title is required`);
    const status = raw.status ?? null;
    if (status !== null && !CURATOR_STATUSES.includes(status)) fail(`${at}.status must be one of ${CURATOR_STATUSES.join(", ")}`);
    if (raw.priority !== undefined && raw.priority !== null && !Number.isFinite(raw.priority)) fail(`${at}.priority must be a number`);
    const sessionIds = raw.session_ids ?? [];
    if (!Array.isArray(sessionIds) || sessionIds.length > 50) fail(`${at}.session_ids must be an array of at most 50 session ids`);
    sessionIds.forEach((id, j) => {
      if (typeof id !== "string" || !SESSION_ID_RE.test(id)) fail(`${at}.session_ids[${j}] is not a valid session id`);
    });
    const breakdown = raw.breakdown ?? [];
    if (!Array.isArray(breakdown) || breakdown.length > 50) fail(`${at}.breakdown must be an array of at most 50 lines`);
    return {
      key: raw.key,
      title,
      summary: optString(raw.summary, 1000, `${at}.summary`),
      next_step: optString(raw.next_step, 500, `${at}.next_step`),
      status,
      priority: raw.priority ?? null,
      session_ids: [...new Set(sessionIds)],
      breakdown: breakdown.map((b, j) => {
        const where = `${at}.breakdown[${j}]`;
        if (!b || typeof b !== "object") fail(`${where} must be an object`);
        const text = optString(b.text, 300, `${where}.text`);
        if (!text) fail(`${where}.text is required`);
        const sessionId = b.session_id ?? null;
        if (sessionId !== null && (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId))) fail(`${where}.session_id is not a valid session id`);
        return { text, status: optString(b.status, 30, `${where}.status`), session_id: sessionId };
      }),
    };
  });
  return { generated_at: generatedAt ?? new Date().toISOString(), items };
}

export async function startHub(options = {}) {
  const home = options.home ?? hubHome();
  const cpHome = options.copilotHome ?? copilotHome();
  const appDbPath = options.appDbPath === undefined ? path.join(cpHome, "data.db") : options.appDbPath;
  const requestedPort = options.port ?? Number(process.env.AGENT_HUB_PORT || DEFAULT_PORT);
  const token = loadOrCreateToken(home);
  const store = new Store(path.join(home, "hub.db"));
  const startedAt = new Date().toISOString();
  const log = options.log ?? ((...args) => console.error(...args));
  let app = emptyAppInfo();
  const tailer = options.tail === false ? null : new Tailer(cpHome, (id, events) => store.ingest(id, events, "tail"));

  const allowedHosts = new Set();
  const allowedOrigins = new Set();
  const sseClients = new Set();
  const viewCache = new Map();
  const pendingBroadcast = new Set();
  let itemsCache = { json: "[]", items: [] };
  let itemsDirty = true;
  store.onChange((id) => pendingBroadcast.add(id));
  const markItemsDirty = () => {
    itemsDirty = true;
  };

  // ---------- settings ----------

  const envCutoff = Number(process.env.AGENT_HUB_ITEM_DAYS);
  function cutoffDays() {
    const saved = store.getSetting("item_cutoff_days");
    if (Number.isFinite(saved)) return saved;
    return Number.isFinite(envCutoff) && envCutoff > 0 ? envCutoff : DEFAULT_ITEM_CUTOFF_DAYS;
  }
  const horizonMs = () => Math.max(DAY_MS, cutoffDays() * DAY_MS);
  const curatorSessionId = () => store.getSetting("curator_session_id");
  const settingsView = () => ({ curator_session_id: curatorSessionId(), item_cutoff_days: cutoffDays() });
  function curatorView() {
    const overlay = store.getSetting("curator_overlay");
    const id = curatorSessionId();
    return {
      sessionId: id,
      title: id ? titleOf(id) : null,
      live: id ? store.isLive(store.sessions.get(id)) : false,
      overlayGeneratedAt: overlay?.generated_at ?? null,
      overlayReceivedAt: overlay?.received_at ?? null,
      curatedItems: overlay?.items?.length ?? 0,
    };
  }

  // ---------- views ----------

  // The app runs short-lived helper sessions inside ~/.copilot (e.g. canvas-catalog-probe); hide them.
  const internalPrefix = path.resolve(cpHome).toLowerCase() + path.sep;
  function isInternal(id, rec) {
    const cwd = rec.state.meta?.cwd;
    return !app.sessions.has(id) && typeof cwd === "string" && path.resolve(cwd).toLowerCase().startsWith(internalPrefix);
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
    const live = store.isLive(rec, now);
    const waiting = Object.entries(s.pending || {})
      .map(([requestId, p]) => ({ requestId, ...p }))
      .sort((x, y) => String(x.since).localeCompare(String(y.since)));

    let state = s.status;
    let note = null;
    if (state !== "offline" && waiting.length) state = "needs_input";
    if (!live) {
      const quietFor = now - (Date.parse(s.lastEventAt || "") || 0);
      const blockingTool = s.lastTool?.running ? WAITING_TOOLS[s.lastTool.name] : null;
      if (a?.isRunning === false && (state === "working" || state === "needs_input")) {
        state = "idle";
        note = "not running";
      } else if (state === "working" && blockingTool) {
        // user_input.requested is never written to events.jsonl; an unfinished ask_user call means the same thing.
        state = "needs_input";
        note = "inferred from log";
        waiting.push({ requestId: s.lastTool.callId, kind: blockingTool, text: s.lastTool.detail || "Waiting for your answer", since: s.lastTool.at });
      } else if (state === "working" && s.lastType === "assistant.turn_end" && quietFor > QUIET_IDLE_MS) {
        // session.idle is never written to events.jsonl, so infer it from silence.
        state = "idle";
        note = "inferred from log";
      }
    }
    const feed = live ? "live" : rec.source === "tail" || rec.sidecar || s.lastEventAt ? "log" : "none";
    const flags = rec.flags || {};
    const snoozed = !!flags.snoozeUntil && Date.parse(flags.snoozeUntil) > now;
    const acked = !!flags.ackAt && !!s.statusAt && flags.ackAt >= s.statusAt;
    const attention = !snoozed && (state === "needs_input" || ((state === "error" || state === "done") && !acked));
    const g = groupFor(id, app);
    const group = { id: g.id, kind: g.kind, label: g.coordinatorId ? titleOf(g.coordinatorId) : g.label };

    return {
      id,
      title: titleOf(id),
      state,
      note,
      statusAt: s.statusAt,
      attention,
      priority: STATE_PRIORITY[state] ?? 9,
      waiting,
      intent: s.intent,
      intentAt: s.intentAt,
      lastTool: s.lastTool,
      lastAssistant: s.lastAssistant,
      lastUser: s.lastUser,
      todos: s.todos,
      subagents: Object.values(s.subagents || {}),
      task: s.task,
      error: s.error,
      turns: s.turns,
      lastEventAt: s.lastEventAt,
      startedAt: s.startedAt,
      model: a?.model || s.model,
      mode: a?.mode || s.mode,
      tokens: { input: a?.tokens?.input ?? s.tokens.input, output: a?.tokens?.output ?? s.tokens.output },
      context: a?.context ?? null,
      feed,
      live,
      sidecar: rec.sidecar ? { pid: rec.sidecar.pid ?? null, version: rec.sidecar.version ?? null, lastSeen: rec.sidecar.lastSeen ?? null } : null,
      isCoordinator: app.coordinators.has(id),
      type: a?.type ?? null,
      isRunning: a?.isRunning ?? null,
      cwd: s.meta?.cwd ?? null,
      branch: ws?.branch || s.meta?.branch || null,
      workspace: ws?.name ?? null,
      repo: ws?.projectName ?? null,
      group,
      flags: { pinned: !!flags.pinned, snoozeUntil: snoozed ? flags.snoozeUntil : null, ackAt: flags.ackAt ?? null },
      messages: store.recentMessages(id, 5),
    };
  }

  /**
   * Rebuilds views for changed sessions (or all of them), keeps the cache that items and the
   * curator context read from, and streams what changed to dashboards.
   */
  function refreshViews(full) {
    const now = Date.now();
    if (!full && !pendingBroadcast.size && !itemsDirty) return;
    const vis = visibleIds(now);
    const ids = full ? new Set([...vis, ...viewCache.keys()]) : new Set(pendingBroadcast);
    pendingBroadcast.clear();
    let changed = itemsDirty || full;
    for (const id of ids) {
      if (!vis.has(id)) {
        if (viewCache.delete(id)) {
          emit("remove", JSON.stringify({ id }));
          changed = true;
        }
        continue;
      }
      const view = buildView(id, now);
      const json = JSON.stringify(view);
      if (viewCache.get(id)?.json === json) continue;
      viewCache.set(id, { json, view });
      emit("session", json);
      changed = true;
    }
    if (changed) recomputeItems(now);
  }

  function recomputeItems(now = Date.now()) {
    itemsDirty = false;
    const items = buildItems({
      views: [...viewCache.values()].map((c) => c.view),
      overlay: store.getSetting("curator_overlay"),
      overrides: store.overrides,
      cutoffMs: cutoffDays() * DAY_MS,
      now,
      curatorSessionId: curatorSessionId(),
    });
    const payload = { items, curator: curatorView(), settings: settingsView() };
    const json = JSON.stringify(payload);
    if (json === itemsCache.json) return;
    itemsCache = { json, items };
    emit("items", json);
  }

  function snapshot() {
    refreshViews(true);
    return {
      hub: { version: VERSION, startedAt, appDb: { ok: app.ok, error: app.error, at: app.at } },
      serverTime: Date.now(),
      settings: settingsView(),
      curator: curatorView(),
      sessions: [...viewCache.values()].map((c) => c.view),
      items: itemsCache.items,
    };
  }

  function emit(event, json) {
    for (const res of sseClients) res.write(`event: ${event}\ndata: ${json}\n\n`);
  }

  /** Compact, LLM-friendly snapshot for the curator agent (GET /api/curator/context). */
  function curatorContext() {
    refreshViews(true);
    const views = [...viewCache.values()].map((c) => c.view).sort((a, b) => String(b.lastEventAt).localeCompare(String(a.lastEventAt)));
    const projectOf = (v) => (["project", "coordinator"].includes(v.group?.kind) && v.group.id !== v.id ? v.group.id : v.isCoordinator ? v.id : null);
    const projects = new Map();
    for (const v of views) {
      const pid = projectOf(v);
      if (!pid) continue;
      let p = projects.get(pid);
      if (!p) projects.set(pid, (p = { id: pid, title: titleOf(pid), session_ids: [], last_event_at: null }));
      p.session_ids.push(v.id);
      if (String(v.lastEventAt || "") > String(p.last_event_at || "")) p.last_event_at = v.lastEventAt;
    }
    const overlay = store.getSetting("curator_overlay");
    return {
      generated_at: new Date().toISOString(),
      hub: { version: VERSION, item_cutoff_days: cutoffDays() },
      curator: {
        curator_session_id: curatorSessionId(),
        overlay_generated_at: overlay?.generated_at ?? null,
        overlay_received_at: overlay?.received_at ?? null,
      },
      projects: [...projects.values()],
      sessions: views.slice(0, 150).map((v) => {
        const pid = projectOf(v);
        return {
          id: v.id,
          title: v.title,
          project_id: pid,
          project_title: pid ? titleOf(pid) : null,
          is_coordinator: !!v.isCoordinator,
          state: v.state,
          waiting_for: v.waiting[0]?.kind ?? null,
          question: v.waiting[0]?.text ?? null,
          intent: v.intent ? plain(v.intent) : null,
          latest_summary: cut(plain(v.task?.summary || v.lastAssistant?.text || ""), 400) || null,
          todos: v.todos?.total
            ? { done: v.todos.done, total: v.todos.total, in_progress: v.todos.inProgress, blocked: v.todos.blocked }
            : null,
          last_event_at: v.lastEventAt,
          repo: v.repo,
          branch: v.branch,
          cwd: v.cwd,
          live: v.live,
        };
      }),
      items: itemsCache.items.map((i) => ({
        key: i.key,
        source: i.source,
        title: i.title,
        auto_title: i.autoTitle,
        summary: i.summary,
        next_step: i.nextStep,
        status: i.status,
        section: i.section,
        priority: i.priority,
        session_ids: i.sessionIds,
        breakdown: i.breakdown.map((b) => ({ text: b.text, status: b.status, session_id: b.sessionId })),
        overrides: i.overrides,
      })),
    };
  }

  // ---------- background work ----------

  function refreshApp() {
    if (!appDbPath) return;
    const next = readAppDb(appDbPath, [...store.sessions.keys()], horizonMs());
    if (next.ok || !app.ok) app = next;
    else app.error = next.error;
    markItemsDirty();
  }

  function tailTick() {
    if (!tailer) return;
    const now = Date.now();
    const ids = [];
    for (const id of visibleIds(now)) {
      if (!store.isLive(store.sessions.get(id), now)) ids.push(id);
    }
    tailer.poll(ids);
  }

  const guard = (name, fn) => () => {
    try {
      fn();
    } catch (err) {
      log(`[agent-hub] ${name} failed:`, err?.message || err);
    }
  };

  // ---------- http ----------

  function authenticate(req) {
    const header = req.headers.authorization;
    if (typeof header === "string" && header.startsWith("Bearer ") && safeEqual(header.slice(7).trim(), token)) return "bearer";
    const cookie = parseCookies(req.headers.cookie)[COOKIE];
    if (cookie && safeEqual(cookie, token)) return "cookie";
    return null;
  }

  function checkWrite(req, auth) {
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(String(origin).toLowerCase())) throw new HttpError(403, "cross-origin request rejected");
    if (auth === "cookie" && origin === undefined) throw new HttpError(403, "Origin header required");
    if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      throw new HttpError(415, "expected application/json");
    }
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

  function login(res, url) {
    if (!safeEqual(url.searchParams.get("token") || "", token)) {
      res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS });
      res.end("Invalid token. Run `npm run url` in the agent-hub folder to print a fresh login link.");
      return;
    }
    res.writeHead(302, {
      "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      Location: "/",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
    });
    res.end();
  }

  function knownSession(id) {
    if (!store.sessions.has(id) && !app.sessions.has(id)) throw new HttpError(404, "unknown session");
  }

  async function ingest(req, res) {
    const body = await readJson(req, 2_000_000);
    const id = idParam(String(body.sessionId ?? ""));
    const events = Array.isArray(body.events) ? body.events.slice(0, 1000) : [];
    store.touchSidecar(id, body.sidecar);
    store.ingest(id, events, "sidecar");
    sendJson(res, 200, { ok: true });
  }

  function poll(req, res, url, id) {
    const pid = Number(url.searchParams.get("pid"));
    const claimant = `pid:${Number.isInteger(pid) ? pid : "?"}`;
    const wait = Math.max(0, Math.min(Number(url.searchParams.get("wait")) || 0, 30_000));
    store.touchSidecar(id, { pid: Number.isInteger(pid) ? pid : undefined });
    const first = store.claim(id, claimant);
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
      const messages = store.claim(id, claimant);
      if (messages.length) finish(messages);
    });
    res.on("close", () => finish(null));
  }

  async function ack(req, res, messageId) {
    const body = await readJson(req, 10_000);
    if (!["accepted", "delivered", "failed"].includes(body.phase)) throw new HttpError(400, "invalid phase");
    const message = store.ack(messageId, body);
    if (!message) throw new HttpError(404, "unknown message");
    sendJson(res, 200, { ok: true, message });
  }

  function stream(req, res) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      ...SECURITY_HEADERS,
    });
    res.write("retry: 3000\n\n");
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
    sseClients.add(res);
    res.on("close", () => sseClients.delete(res));
  }

  async function handle(req, res) {
    const url = new URL(req.url || "/", "http://localhost");
    const p = url.pathname;
    if (!allowedHosts.has(String(req.headers.host || "").toLowerCase())) throw new HttpError(421, "unexpected Host header");
    if (req.method === "GET" && p === "/healthz") return sendJson(res, 200, { ok: true, version: VERSION });
    if (req.method === "GET" && STATIC[p]) return sendStatic(res, ...STATIC[p]);
    if (req.method === "GET" && p === "/login") return login(res, url);
    if (!p.startsWith("/api/")) throw new HttpError(404, "not found");

    const auth = authenticate(req);
    if (!auth) throw new HttpError(401, "missing or invalid token");
    if (req.method !== "GET") checkWrite(req, auth);
    let m;

    // Sidecar endpoints
    if (req.method === "POST" && p === "/api/ingest") return ingest(req, res);
    if (req.method === "GET" && (m = p.match(/^\/api\/outbox\/([^/]+)$/))) return poll(req, res, url, idParam(m[1]));
    if (req.method === "POST" && (m = p.match(/^\/api\/outbox\/([^/]+)\/ack$/))) return ack(req, res, idParam(m[1], MESSAGE_ID_RE));

    // Dashboard endpoints
    if (req.method === "GET" && p === "/api/state") return sendJson(res, 200, snapshot());
    if (req.method === "GET" && p === "/api/stream") return stream(req, res);
    if (req.method === "GET" && (m = p.match(/^\/api\/sessions\/([^/]+)\/activity$/))) {
      const id = idParam(m[1]);
      return sendJson(res, 200, { activity: store.activity(id, Number(url.searchParams.get("limit")) || 50) });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/messages$/))) {
      const id = idParam(m[1]);
      knownSession(id);
      const body = await readJson(req, 64_000);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) throw new HttpError(400, "message text is required");
      if (text.length > MAX_MESSAGE_CHARS) throw new HttpError(400, `message is longer than ${MAX_MESSAGE_CHARS} characters`);
      const mode = body.mode === "immediate" ? "immediate" : "enqueue";
      return sendJson(res, 201, { ok: true, message: store.createMessage(id, "prompt", text, mode) });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/abort$/))) {
      const id = idParam(m[1]);
      knownSession(id);
      await readJson(req, 1000);
      if (!store.isLive(store.sessions.get(id))) throw new HttpError(409, "session sidecar is not connected; nothing to stop");
      return sendJson(res, 201, { ok: true, message: store.createMessage(id, "abort", null, null) });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/sessions\/([^/]+)\/flags$/))) {
      const id = idParam(m[1]);
      knownSession(id);
      return sendJson(res, 200, { ok: true, flags: store.setFlags(id, await readJson(req, 1000)) });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/messages\/([^/]+)\/cancel$/))) {
      const result = store.cancel(idParam(m[1], MESSAGE_ID_RE));
      await readJson(req, 1000);
      if (!result) throw new HttpError(404, "unknown message");
      if (result.conflict) return sendJson(res, 409, { error: `message is already ${result.message.status}`, message: result.message });
      return sendJson(res, 200, { ok: true, message: result.message });
    }

    // Items, settings and the curator
    if (req.method === "GET" && p === "/api/items") {
      refreshViews(true);
      return sendJson(res, 200, { items: itemsCache.items, curator: curatorView(), settings: settingsView() });
    }
    if (req.method === "PUT" && p === "/api/items") {
      const overlay = validateOverlay(await readJson(req, 512_000));
      overlay.received_at = new Date().toISOString();
      store.setSetting("curator_overlay", overlay);
      markItemsDirty();
      refreshViews(true);
      const referenced = overlay.items.flatMap((i) => [...i.session_ids, ...i.breakdown.map((b) => b.session_id).filter(Boolean)]);
      const unknown = [...new Set(referenced)].filter((id) => !viewCache.has(id));
      return sendJson(res, 200, {
        ok: true,
        generated_at: overlay.generated_at,
        received_at: overlay.received_at,
        items: overlay.items.length,
        unknown_session_ids: unknown,
      });
    }
    if (req.method === "POST" && (m = p.match(/^\/api\/items\/([^/]+)\/override$/))) {
      const key = idParam(m[1], ITEM_KEY_RE);
      const body = await readJson(req, 2000);
      if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.length > 200)) {
        throw new HttpError(400, "title must be a string of at most 200 characters, or null to clear it");
      }
      const overrides = store.setOverride(key, body);
      markItemsDirty();
      return sendJson(res, 200, { ok: true, key, overrides });
    }
    if (req.method === "GET" && p === "/api/curator/context") return sendJson(res, 200, curatorContext());
    if (req.method === "POST" && p === "/api/curator/refresh") {
      await readJson(req, 1000);
      const id = curatorSessionId();
      if (!id) throw new HttpError(409, "No curator session is configured. Set curator_session_id with PUT /api/settings.");
      // Only ever sent because the user pressed Refresh; the hub never messages sessions on its own.
      const existing = store.openPrompt(id, CURATOR_REFRESH_TEXT, 15 * 60_000);
      if (existing) return sendJson(res, 200, { ok: true, deduplicated: true, message: existing });
      return sendJson(res, 201, { ok: true, deduplicated: false, message: store.createMessage(id, "prompt", CURATOR_REFRESH_TEXT, "enqueue") });
    }
    if (req.method === "GET" && p === "/api/settings") return sendJson(res, 200, settingsView());
    if (req.method === "PUT" && p === "/api/settings") {
      const body = await readJson(req, 2000);
      if ("curator_session_id" in body) {
        const v = body.curator_session_id;
        if (v !== null && (typeof v !== "string" || !SESSION_ID_RE.test(v))) throw new HttpError(400, "curator_session_id must be a session id, or null to clear it");
        store.setSetting("curator_session_id", v);
      }
      if ("item_cutoff_days" in body) {
        const v = body.item_cutoff_days;
        if (v !== null && !(Number.isFinite(v) && v >= 0.25 && v <= 90)) {
          throw new HttpError(400, "item_cutoff_days must be a number from 0.25 to 90, or null for the default");
        }
        store.setSetting("item_cutoff_days", v);
      }
      refreshApp();
      return sendJson(res, 200, settingsView());
    }
    throw new HttpError(404, "not found");
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log("[agent-hub] request failed:", err);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "internal error" : err.message });
      else res.end();
    });
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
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
  const timers = [
    setInterval(guard("broadcast", () => refreshViews(false)), 250),
    setInterval(guard("refresh", () => refreshViews(true)), 5000),
    setInterval(guard("app-db", refreshApp), 10_000),
    setInterval(guard("tail", tailTick), 3000),
    setInterval(guard("sweep", () => store.sweep()), 10_000),
    setInterval(guard("persist", () => store.persist()), 2000),
    setInterval(guard("prune", () => store.pruneActivity()), 60_000),
    setInterval(() => {
      for (const res of sseClients) res.write(": ping\n\n");
    }, 15_000),
  ];
  setImmediate(guard("tail", tailTick));

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const t of timers) clearInterval(t);
    for (const res of sseClients) res.end();
    sseClients.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    try {
      if (options.writeHubInfo !== false && JSON.parse(fs.readFileSync(hubJson, "utf8")).pid === process.pid) fs.rmSync(hubJson, { force: true });
    } catch {}
    store.close();
  }

  return { port, token, url: `http://127.0.0.1:${port}`, store, server, close, snapshot };
}

function extensionInstallDir() {
  return path.join(copilotHome(), "extensions", "agent-hub");
}

async function main() {
  const home = hubHome();
  if (process.argv.includes("--print-url")) {
    const token = loadOrCreateToken(home);
    let port = Number(process.env.AGENT_HUB_PORT || DEFAULT_PORT);
    try {
      port = JSON.parse(fs.readFileSync(path.join(home, "hub.json"), "utf8")).port || port;
    } catch {}
    console.log(`http://127.0.0.1:${port}/login?token=${token}`);
    return;
  }
  let hub;
  try {
    hub = await startHub();
  } catch (err) {
    if (err?.code === "EADDRINUSE") {
      console.error(`Port ${process.env.AGENT_HUB_PORT || DEFAULT_PORT} is in use. Is the hub already running? Set AGENT_HUB_PORT to use another port.`);
      process.exit(1);
    }
    throw err;
  }
  const installed = fs.existsSync(path.join(extensionInstallDir(), "extension.mjs"));
  const disabled = fs.existsSync(path.join(home, "disabled"));
  console.log(`Agent Hub ${VERSION} listening on ${hub.url}`);
  console.log(`Open this link once to sign this browser in:\n  ${hub.url}/login?token=${hub.token}`);
  console.log(
    installed
      ? `Sidecar extension: installed (${extensionInstallDir()})`
      : "Sidecar extension: not installed. Run `npm run install-extension`, then start or reload Copilot sessions.",
  );
  if (disabled) console.log(`Kill switch is ON (${path.join(home, "disabled")}): sidecars stay inert. Run \`npm run enable\` to turn it off.`);
  console.log("Press Ctrl+C to stop.");
  const shutdown = () => {
    hub.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
