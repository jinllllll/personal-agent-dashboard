// Daily priorities, the work diary and the weekly review (Agent Hub 0.5). Everything is kept in hub.db on this machine.
//
// A priority belongs to one day. It's open, done, pushed (to a later day), dropped, or blocked ("can't do", with a
// reason). Whatever a day leaves open or pushes is offered on the next planned day as a carry-over: keeping one copies
// it to that day and counts a slip. A priority links to agents or pipeline cards, which give it a live status.
// Suggested links come from the hub (an agent's name appears in the priority) or the curator, and only become links
// when the user accepts them.
//
// The hub never messages a session by itself. The curator's regular pass reads what's due (matches, the diary draft,
// the weekly review draft) from GET /api/curator/context and writes it back through its own endpoints.
import crypto from "node:crypto";
import { cut } from "./reducer.mjs";
import { plain } from "./model.mjs";

export const DEFAULT_SETTINGS = Object.freeze({
  plan_at: "09:00",
  checkin_at: "14:00",
  wrapup_at: "17:30",
  weekly_day: 5,
  weekly_at: "16:00",
  notifications: true,
});
// Nudges never fire at night, not even one that was missed while the hub was down.
export const QUIET_FROM = "21:00";
export const QUIET_UNTIL = "07:00";
export const CANT_REASONS = Object.freeze({ blocked: "Blocked", someone_else: "Needs someone else", no_time: "No time" });
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const BLOCKING = new Set(["question", "plan", "permission", "elicitation"]);
const RANK = { needs: 0, working: 1, review: 2, queued: 3, done: 4, idle: 5 };
const DAY_MS = 24 * 3600_000;
const CARRY_DAYS = 14;
const MAX_PER_DAY = 30;
const MAX_TEXT = 200;
const MAX_MARKDOWN = 20_000;
const MAX_GOALS = 5;

export class PlannerError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "PlannerError";
    this.status = status;
  }
}
const bad = (message) => {
  throw new PlannerError(400, message);
};

// ---------- dates (local time, like the rest of the hub) ----------

const pad = (n) => String(n).padStart(2, "0");
export function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function parseDate(key) {
  const [y, m, d] = String(key).split("-").map(Number);
  return new Date(y, m - 1, d);
}
export const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && localDate(parseDate(s).getTime()) === s;
export function addDays(key, n) {
  const d = parseDate(key);
  d.setDate(d.getDate() + n);
  return localDate(d.getTime());
}
export const weekdayOf = (key) => parseDate(key).getDay();
export const isWeekend = (key) => weekdayOf(key) === 0 || weekdayOf(key) === 6;
/** The Monday of the week a day belongs to. */
export const weekStart = (key) => addDays(key, -((weekdayOf(key) + 6) % 7));
export function nextWorkday(key) {
  let d = addDays(key, 1);
  while (isWeekend(d)) d = addDays(d, 1);
  return d;
}
export function timeOn(key, hhmm) {
  const d = parseDate(key);
  const [h, m] = hhmm.split(":").map(Number);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}
/** The day of a week (given by its Monday) that the weekly review is due on. */
export const reviewDayOf = (week, weeklyDay) => addDays(week, (weeklyDay + 6) % 7);
export function inQuietHours(ms) {
  const day = localDate(ms);
  return ms >= timeOn(day, QUIET_FROM) || ms < timeOn(day, QUIET_UNTIL);
}
/** Where "Tomorrow" (the next workday) and "Next week" (its Monday) send an item. */
export const pushTarget = (day, to) => (to === "next_week" ? addDays(weekStart(day), 7) : nextWorkday(day));
/** How a day reads from another: Today, Tomorrow, Yesterday, a weekday within a week, else a short date. */
export function dayLabel(from, to) {
  const diff = Math.round((parseDate(to) - parseDate(from)) / DAY_MS);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  if (Math.abs(diff) < 7) return WEEKDAYS[weekdayOf(to)];
  return parseDate(to).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
const inSentence = (label) => (/^(Today|Tomorrow|Yesterday)$/.test(label) ? label.toLowerCase() : label);
const ms = (iso) => Date.parse(iso || "") || 0;
const iso = (t) => (t ? new Date(t).toISOString() : null);
const latest = (...xs) => Math.max(0, ...xs.map((x) => (typeof x === "number" ? x : ms(x))));

// ---------- settings ----------

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export function plannerSettings(saved) {
  const s = { ...DEFAULT_SETTINGS };
  if (saved && typeof saved === "object") for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in saved) s[k] = saved[k];
  return s;
}
export function validateSettings(patch, current) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) bad("expected an object");
  const next = { ...current };
  for (const k of ["plan_at", "checkin_at", "wrapup_at", "weekly_at"]) {
    if (!(k in patch)) continue;
    if (typeof patch[k] !== "string" || !TIME_RE.test(patch[k])) bad(`${k} must be a time like 09:00`);
    next[k] = patch[k];
  }
  if ("weekly_day" in patch) {
    if (!Number.isInteger(patch.weekly_day) || patch.weekly_day < 0 || patch.weekly_day > 6) bad("weekly_day must be 0 (Sunday) to 6 (Saturday)");
    next.weekly_day = patch.weekly_day;
  }
  if ("notifications" in patch) {
    if (typeof patch.notifications !== "boolean") bad("notifications must be true or false");
    next.notifications = patch.notifications;
  }
  if (!(next.plan_at < next.checkin_at && next.checkin_at < next.wrapup_at)) bad("the plan prompt, check-in and wrap-up must come in that order");
  for (const k of ["plan_at", "checkin_at", "wrapup_at", "weekly_at"]) {
    if (next[k] >= QUIET_FROM || next[k] < QUIET_UNTIL) bad(`${k} falls in quiet hours (${QUIET_FROM} to ${QUIET_UNTIL}), when nudges never fire`);
  }
  return next;
}

// ---------- input cleaning ----------

function cleanText(value, where = "text") {
  if (typeof value !== "string") bad(`${where} must be a string`);
  const s = value.replace(/\s+/g, " ").trim();
  if (!s) bad(`${where} is required`);
  if (s.length > MAX_TEXT) bad(`${where} is longer than ${MAX_TEXT} characters`);
  return s;
}
function cleanNote(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") bad("note must be a string");
  const s = value.replace(/\s+/g, " ").trim();
  if (s.length > MAX_TEXT) bad(`note is longer than ${MAX_TEXT} characters`);
  return s || null;
}
function cleanMarkdown(value, where = "markdown") {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") bad(`${where} must be a string`);
  const s = value.replace(/\r\n?/g, "\n").trim();
  if (s.length > MAX_MARKDOWN) bad(`${where} is longer than ${MAX_MARKDOWN} characters`);
  return s || null;
}
export function cleanGoals(value, where = "focus_goals") {
  if (value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_GOALS) bad(`${where} must be an array of at most ${MAX_GOALS} strings`);
  return value
    .map((g, i) => {
      if (typeof g !== "string") bad(`${where}[${i}] must be a string`);
      const s = g.replace(/\s+/g, " ").trim();
      if (s.length > 160) bad(`${where}[${i}] is longer than 160 characters`);
      return s;
    })
    .filter(Boolean);
}
export const linkKey = (l) => (l.agent_key ? `agent:${l.agent_key}` : `task:${l.task_id}`);

const parse = (json, fallback) => {
  try {
    return json ? JSON.parse(json) : fallback;
  } catch {
    return fallback;
  }
};
function fromRow(r) {
  return r && {
    id: r.id,
    day: r.day,
    pos: r.pos,
    text: r.text,
    status: r.status,
    mine: !!r.mine,
    links: parse(r.links_json, []),
    suggestions: parse(r.suggestions_json, []),
    dismissed: parse(r.dismissed_json, []),
    cant: parse(r.cant_json, null),
    pushedTo: r.pushed_to ?? null,
    carry: r.carry ?? null,
    carriedFrom: r.carried_from ?? null,
    originId: r.origin_id ?? null,
    slips: r.slips || 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    statusAt: r.status_at ?? null,
    matchedAt: r.matched_at ?? null,
  };
}

// ---------- the model, as the planner sees it ----------

/** Lookups over the hub model (hub/model.mjs buildModel) for linking priorities to agents and cards. */
export function indexModel(model) {
  const agents = new Map((model?.agents || []).map((a) => [a.key, a]));
  const tasks = new Map((model?.tasks || []).map((t) => [t.id, t]));
  const needsByAgent = new Map();
  const needsByTask = new Map();
  const add = (map, key, item) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    if (!map.get(key).includes(item)) map.get(key).push(item);
  };
  for (const i of model?.review?.items || []) {
    if (!BLOCKING.has(i.type)) continue;
    add(needsByAgent, i.agentKey, i);
    add(needsByTask, i.cardId || i.taskId, i);
    add(needsByTask, i.taskId, i);
  }
  return { model: model || {}, agents, tasks, needsByAgent, needsByTask };
}

const needOf = (i) => ({ itemId: i.id, type: i.type, text: i.text, since: i.since ?? null });

function finishedSince(agentKey, since, idx) {
  for (const t of idx.tasks.values()) {
    if (t.agentKey === agentKey && t.cardId === t.id && t.column === "done" && ms(t.doneAt) >= since) return true;
  }
  return false;
}

function linkView(link, p, idx) {
  const key = linkKey(link);
  if (link.agent_key) {
    const a = idx.agents.get(link.agent_key);
    if (!a) return { key, kind: "agent", agentKey: link.agent_key, name: "An agent that's out of view", missing: true, status: null, needs: [], activeAt: 0 };
    let status = a.status;
    if (status === "idle" && finishedSince(a.key, p.createdAt, idx)) status = "done";
    return {
      key,
      kind: "agent",
      agentKey: a.key,
      name: a.name,
      icon: a.icon,
      color: a.color,
      status,
      progressPct: status === "working" ? a.progressPct ?? null : null,
      line: a.nowLine || null,
      needs: (idx.needsByAgent.get(a.key) || []).map(needOf),
      activeAt: latest(a.lastEventAt, a.promptedAt),
    };
  }
  const t = idx.tasks.get(link.task_id);
  if (!t) return { key, kind: "task", taskId: link.task_id, name: "A task that's out of view", missing: true, status: null, needs: [], activeAt: 0 };
  const a = idx.agents.get(t.agentKey);
  return {
    key,
    kind: "task",
    taskId: t.id,
    agentKey: t.agentKey,
    name: t.title,
    agentName: a?.name ?? null,
    icon: a?.icon ?? null,
    color: a?.color ?? null,
    status: t.column,
    progressPct: t.column === "working" ? t.progressPct ?? null : null,
    line: t.oneLiner || null,
    needs: (idx.needsByTask.get(t.id) || []).map(needOf),
    activeAt: latest(t.lastEventAt, t.promptedAt),
  };
}

// Words that say nothing about which agent a priority is for.
const STOP = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "onto", "about", "make", "sure", "check", "review", "update",
  "finish", "start", "work", "today", "tomorrow", "week", "fix", "get", "add", "new", "our", "your", "all", "some", "more",
  "need", "needs", "want", "have", "has", "are", "was", "will", "can", "not", "but", "out", "off", "its", "via", "per",
  "then", "than", "them", "they", "what", "when", "which", "who", "why", "how", "project", "projects", "task", "tasks",
  "session", "sessions", "agent", "agents", "team", "doc", "docs", "follow", "send", "ask", "look", "write", "plan",
]);
function words(text) {
  const out = new Set();
  for (const m of String(text || "").toLowerCase().matchAll(/[a-z0-9][a-z0-9+#]*(?:[.-][a-z0-9+#]+)*/g)) {
    const w = m[0];
    if (w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)) out.add(w);
  }
  return out;
}

/**
 * The hub's own link suggestions, until the curator has looked at a priority: agents whose whole name appears in it (or
 * two of its words, counting the curator's description), and single-session cards whose title shares two words with
 * it. One shared word ("dashboard") isn't enough. "Other sessions" is no agent to hand work to, so its sessions are
 * only suggested as cards.
 */
export function hubSuggestions(p, idx) {
  const want = words(p.text);
  if (!want.size) return [];
  const found = [];
  for (const a of idx.agents.values()) {
    if (!a.visible || a.kind === "other") continue;
    const name = words(a.name);
    const desc = a.source === "curator" ? words(a.description) : new Set();
    const hits = [...want].filter((w) => name.has(w));
    const more = [...want].filter((w) => !name.has(w) && desc.has(w));
    const whole = name.size > 0 && hits.length === name.size;
    const score = hits.length * 2 + more.length + (whole ? 1 : 0);
    if (score < 3) continue;
    found.push({
      score, at: ms(a.lastEventAt),
      s: { key: `agent:${a.key}`, type: "agent", agentKey: a.key, name: a.name, icon: a.icon, color: a.color, reason: `Mentions “${hits[0] || more[0]}”`, source: "hub" },
    });
  }
  for (const t of idx.tasks.values()) {
    if (t.kind !== "session" || t.hidden || t.cardId !== t.id) continue;
    const a = idx.agents.get(t.agentKey);
    if (!a?.visible) continue;
    const title = words(t.title);
    const hits = [...want].filter((w) => title.has(w));
    if (hits.length < 2) continue;
    found.push({
      // An idle session (in Done) still fits; active ones fit better.
      score: hits.length + 1 - (t.column === "done" ? 0.5 : 0), at: ms(t.lastEventAt),
      s: { key: `task:${t.id}`, type: "task", taskId: t.id, agentKey: t.agentKey, name: t.title, agentName: a.name, icon: a.icon, color: a.color, reason: `Mentions “${hits[0]}” and “${hits[1]}”`, source: "hub" },
    });
  }
  found.sort((x, y) => y.score - x.score || y.at - x.at);
  // Only the clearly best matches, and one per agent (an agent and its own same-named session say the same thing).
  const floor = (found[0]?.score || 0) - 1;
  const out = [];
  for (const x of found) {
    if (x.score < floor || out.some((o) => o.agentKey === x.s.agentKey)) continue;
    out.push(x.s);
    if (out.length === 2) break;
  }
  return out;
}

function resolveSuggestion(s, idx) {
  if (s.type === "agent") {
    const a = idx.agents.get(s.agent_key);
    return a ? { key: s.key, type: "agent", agentKey: a.key, name: a.name, icon: a.icon, color: a.color, reason: s.reason, source: s.source } : null;
  }
  if (s.type === "task") {
    const t = idx.tasks.get(s.task_id);
    const a = t ? idx.agents.get(t.agentKey) : null;
    return t ? { key: s.key, type: "task", taskId: t.id, agentKey: t.agentKey, name: t.title, agentName: a?.name ?? null, icon: a?.icon ?? null, color: a?.color ?? null, reason: s.reason, source: s.source } : null;
  }
  if (s.type === "start_agent") return { key: s.key, type: "start_agent", name: s.agent_name ? `Start “${s.agent_name}”` : "Start an agent", agentName: s.agent_name ?? null, reason: s.reason, source: s.source };
  return { key: s.key, type: "only_you", name: "Only you", reason: s.reason, source: s.source };
}

function suggestionsFor(p, idx) {
  if (p.status !== "open" || p.mine) return [];
  const skip = new Set([...p.links.map(linkKey), ...p.dismissed]);
  // Once something is linked, only more agents or cards are worth suggesting.
  const fits = (s) => !p.links.length || s.type === "agent" || s.type === "task";
  const stored = p.suggestions.filter((s) => !skip.has(s.key) && fits(s)).map((s) => resolveSuggestion(s, idx)).filter(Boolean);
  // Once the curator has looked at a priority, its suggestions (even none) replace the hub's.
  if (stored.length || p.matchedAt || p.links.length) return stored;
  return hubSuggestions(p, idx).filter((s) => !skip.has(s.key));
}

/** A priority as the Today page shows it: owner, live status from its links, and suggestions. */
export function priorityView(p, idx) {
  const links = p.links.map((l) => linkView(l, p, idx));
  const top = links.filter((l) => l.status).sort((x, y) => RANK[x.status] - RANK[y.status])[0] || null;
  const first = links.find((l) => !l.missing) || links[0] || null;
  const owner = p.mine ? { kind: "you", name: "You" }
    : first ? { kind: "agent", name: first.kind === "task" ? first.agentName || first.name : first.name, agentKey: first.agentKey ?? null, icon: first.icon ?? null, color: first.color ?? null, more: links.length - 1 }
    : { kind: "none", name: "Unassigned" };
  return {
    id: p.id,
    day: p.day,
    text: p.text,
    status: p.status,
    position: p.pos,
    mine: p.mine,
    slips: p.slips,
    carried: !!p.carriedFrom,
    createdAt: iso(p.createdAt),
    updatedAt: iso(p.updatedAt),
    cant: p.cant ? { reason: p.cant.reason, label: CANT_REASONS[p.cant.reason] || p.cant.reason, note: p.cant.note || null } : null,
    pushedTo: p.pushedTo,
    pushedLabel: p.pushedTo ? dayLabel(p.day, p.pushedTo) : null,
    links: links.map(({ activeAt, ...l }) => l),
    owner,
    live: top ? { status: top.status, progressPct: top.progressPct ?? null, line: top.line ?? null, needs: links.flatMap((l) => l.needs) } : null,
    suggestions: suggestionsFor(p, idx),
    // Nobody has moved it since it was planned: no edit, status change or link by you, and its links show no activity
    // since (an agent working on it, waiting on you, or with a result counts as moving).
    touched: p.updatedAt > p.createdAt || links.some((l) => l.activeAt > p.createdAt || ["working", "needs", "review", "done"].includes(l.status)),
  };
}

// ---------- the diary and the weekly review, drafted from hub data ----------

function prLabel(url) {
  const m = /\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  return m ? `${m[2]}#${m[3]}` : url;
}
function agentNamesOf(p, idx) {
  return [...new Set(p.links.map((l) => (l.agent_key ? idx.agents.get(l.agent_key)?.name : idx.agents.get(idx.tasks.get(l.task_id)?.agentKey)?.name)).filter(Boolean))];
}

/** A day's diary from what the hub knows: the priorities, what agents finished, what you prompted, and blockers. */
export function diaryMarkdown({ day, rows, idx, today }) {
  const out = ["### Priorities"];
  if (!rows.length) out.push("No priorities were set.");
  const list = [];
  const why = (p) => `${(CANT_REASONS[p.cant?.reason] || "blocked").toLowerCase()}${p.cant?.note ? `: ${p.cant.note}` : ""}`;
  for (const p of rows) {
    const who = agentNamesOf(p, idx);
    const with_ = who.length ? ` (with ${who.join(", ")})` : p.mine ? " (you)" : "";
    const moved = p.pushedTo ? inSentence(dayLabel(day, p.pushedTo)) : "";
    if (p.status === "done") list.push(`- [x] ${p.text}${with_}`);
    else if (p.status === "open") list.push(`- [ ] ${p.text}${with_}: still open`);
    else if (p.status === "pushed") list.push(`- ${p.text}: ${p.cant ? `couldn't do it today (${why(p)}), ` : ""}moved to ${moved}`);
    else if (p.status === "dropped") list.push(`- ${p.text}: dropped`);
    else if (p.status === "blocked") list.push(`- ${p.text}: can't do (${why(p)})`);
  }
  out.push(...list);

  const sessions = [...idx.tasks.values()].filter((t) => t.kind === "session");
  // Finished work only: a working session's latest message is an interim note, not a result.
  const results = sessions
    .filter((t) => t.result && (t.column === "review" || t.column === "done") && localDate(ms(t.result.at)) === day)
    .sort((a, b) => ms(b.result.at) - ms(a.result.at));
  if (results.length) {
    out.push("", "### What the agents did");
    for (const t of results.slice(0, 8)) {
      const agent = idx.agents.get(t.agentKey)?.name || "An agent";
      const title = t.role === "coordinator" ? "" : ` · ${t.title}`;
      const prs = (t.result.prs || []).slice(0, 3).map((pr) => `[${prLabel(pr.url)}](${pr.url})`).join(", ");
      out.push(`- **${agent}**${title}: ${cut(plain(t.result.preview || ""), 180) || "finished"}${prs ? ` (${prs})` : ""}`);
    }
    if (results.length > 8) out.push(`- …and ${results.length - 8} more`);
  }

  const prompted = sessions.filter((t) => t.promptedAt && localDate(ms(t.promptedAt)) === day);
  if (prompted.length) {
    out.push("", "### Sessions you prompted");
    const byAgent = new Map();
    for (const t of prompted) {
      const name = idx.agents.get(t.agentKey)?.name || "Other sessions";
      if (!byAgent.has(name)) byAgent.set(name, []);
      byAgent.get(name).push(t.role === "coordinator" ? "the Project conversation" : t.title);
    }
    for (const [name, titles] of byAgent) out.push(`- **${name}**: ${[...new Set(titles)].slice(0, 5).join(", ")}`);
  }

  const blockers = rows.filter((p) => p.cant).map((p) => `- ${p.text}: ${why(p)}`);
  if (day === today) {
    for (const i of (idx.model.review?.items || []).filter((x) => BLOCKING.has(x.type)).slice(0, 5)) {
      blockers.push(`- **${idx.agents.get(i.agentKey)?.name || "An agent"}** is waiting on you: ${cut(plain(i.text), 140)}`);
    }
  }
  if (blockers.length) out.push("", "### Blockers", ...blockers);
  return out.join("\n");
}

const tokens = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${Math.round(n / 1e6)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));

function effortFor(dates, idx) {
  const inWeek = (when) => !!when && dates.has(localDate(ms(when)));
  const usage = idx.model.usage || { days: [], agents: [] };
  const rows = [];
  for (const a of idx.agents.values()) {
    const tasks = [...idx.tasks.values()].filter((t) => t.agentKey === a.key && t.kind === "session" && inWeek(t.lastEventAt));
    const prs = new Set(tasks.flatMap((t) => (t.result && inWeek(t.result.at) ? (t.result.prs || []).map((p) => p.url) : [])));
    const u = usage.agents?.find((x) => x.key === a.key);
    const used = u ? usage.days.reduce((n, d, i) => n + (dates.has(d) ? u.byDay[i] || 0 : 0), 0) : 0;
    if (tasks.length || prs.size || used) rows.push({ agentKey: a.key, name: a.name, icon: a.icon, color: a.color, tasks: tasks.length, prs: prs.size, tokens: used });
  }
  return rows.sort((x, y) => y.tokens - x.tokens || y.tasks - x.tasks).slice(0, 10);
}

/** A week's numbers, what slipped and where agent effort went, plus a first draft of the review. */
export function weekSummary({ week, rows, idx, today }) {
  const dates = [...Array(7)].map((_, i) => addDays(week, i));
  const chains = new Map();
  for (const r of rows) {
    const k = r.originId || r.id;
    if (!chains.has(k)) chains.set(k, []);
    chains.get(k).push(r);
  }
  const lastOf = (c) => c.reduce((a, b) => (b.day > a.day || (b.day === a.day && b.createdAt > a.createdAt) ? b : a));
  const all = [...chains.values()].map((c) => ({ last: lastOf(c), slips: Math.max(...c.map((r) => r.slips)), done: c.some((r) => r.status === "done") }));
  const done = all.filter((c) => c.done);
  const slipped = all.filter((c) => c.slips >= 2).sort((a, b) => b.slips - a.slips)
    .map((c) => ({ text: c.last.text, slips: c.slips, status: c.done ? "done" : c.last.status }));
  // One entry per item, however many days it couldn't be done; the latest reason wins.
  const cant = new Map();
  for (const r of rows) {
    if (!r.cant) continue;
    const k = r.originId || r.id;
    const prev = cant.get(k);
    cant.set(k, { row: !prev || r.day >= prev.row.day ? r : prev.row, days: (prev?.days || 0) + 1 });
  }
  const blocked = [...cant.values()].map(({ row: r, days }) => ({ text: r.text, day: r.day, reason: CANT_REASONS[r.cant.reason] || "Blocked", note: r.cant.note || null, days }));
  const days = dates
    .map((d) => {
      const dr = rows.filter((r) => r.day === d);
      return { date: d, label: WEEKDAYS[weekdayOf(d)].slice(0, 3), planned: dr.length, done: dr.filter((r) => r.status === "done").length, today: d === today };
    })
    .filter((x) => !isWeekend(x.date) || x.planned || x.today);
  const effort = effortFor(new Set(dates), idx);
  const goals = all
    .filter((c) => !c.done && c.last.status !== "dropped")
    .sort((a, b) => b.slips - a.slips || a.last.day.localeCompare(b.last.day))
    .slice(0, 3)
    .map((c) => c.last.text);
  const pct = all.length ? Math.round((done.length / all.length) * 100) : 0;
  const parts = [all.length ? `${done.length} of ${all.length} priorities done this week (${pct}%).` : "No priorities were planned this week."];
  if (slipped.length) parts.push(`${slipped.length === 1 ? "One item" : `${slipped.length} items`} slipped twice or more: ${slipped.slice(0, 3).map((s) => `“${s.text}”`).join(", ")}.`);
  if (blocked.length) parts.push(`${blocked.length === 1 ? "One item" : `${blocked.length} items`} couldn't be done: ${blocked.slice(0, 3).map((b) => `“${b.text}” (${b.reason.toLowerCase()})`).join(", ")}.`);
  if (effort.length) {
    const top = effort.slice(0, 3).map((e) => `${e.name} (${e.tasks} ${e.tasks === 1 ? "task" : "tasks"}${e.prs ? `, ${e.prs} PR${e.prs === 1 ? "" : "s"}` : ""}${e.tokens ? `, ${tokens(e.tokens)} tokens` : ""})`);
    parts.push(`Most agent effort went to ${top.join(", ")}.`);
  }
  return {
    start: week,
    end: dates[6],
    days,
    stats: { planned: all.length, done: done.length, pct, slipped: slipped.length, blocked: blocked.length },
    slipped,
    blocked,
    effort,
    goals,
    markdown: parts.join(" "),
  };
}

// ---------- storage ----------

export class Planner {
  /**
   * @param {import("./store.mjs").Store} store  the hub store; the planner keeps its tables in the same hub.db
   * @param {{ now?: () => number }} [options]
   */
  constructor(store, { now = () => Date.now() } = {}) {
    this.store = store;
    this.now = now;
    this.listeners = new Set();
    const db = store.db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS planner_priorities (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        pos REAL NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        mine INTEGER NOT NULL DEFAULT 0,
        links_json TEXT NOT NULL DEFAULT '[]',
        suggestions_json TEXT NOT NULL DEFAULT '[]',
        dismissed_json TEXT NOT NULL DEFAULT '[]',
        cant_json TEXT,
        pushed_to TEXT,
        carry TEXT,
        carried_from TEXT,
        origin_id TEXT,
        slips INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        status_at INTEGER,
        matched_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS planner_priorities_by_day ON planner_priorities(day, pos);
      CREATE TABLE IF NOT EXISTS planner_days (
        day TEXT PRIMARY KEY,
        started_at INTEGER,
        finished_at INTEGER,
        muted INTEGER NOT NULL DEFAULT 0,
        diary_md TEXT,
        diary_at INTEGER,
        draft_md TEXT,
        draft_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS planner_weeks (
        week TEXT PRIMARY KEY,
        review_md TEXT,
        review_at INTEGER,
        goals_json TEXT,
        draft_md TEXT,
        draft_goals_json TEXT,
        draft_at INTEGER,
        accepted_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS planner_nudges (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        day TEXT NOT NULL,
        title TEXT,
        body TEXT,
        link TEXT,
        at INTEGER NOT NULL,
        shown INTEGER NOT NULL,
        read_at INTEGER,
        error TEXT
      );
    `);
    this.q = {
      byDay: db.prepare("SELECT * FROM planner_priorities WHERE day = ? ORDER BY pos, created_at"),
      range: db.prepare("SELECT * FROM planner_priorities WHERE day >= ? AND day <= ? ORDER BY day, pos, created_at"),
      get: db.prepare("SELECT * FROM planner_priorities WHERE id = ?"),
      carry: db.prepare(`SELECT * FROM planner_priorities WHERE day < ? AND day >= ? AND carry IS NULL
        AND (status IN ('open', 'blocked') OR (status = 'pushed' AND pushed_to <= ?)) ORDER BY day, pos`),
      put: db.prepare(`INSERT INTO planner_priorities (id, day, pos, text, status, mine, links_json, suggestions_json, dismissed_json,
          cant_json, pushed_to, carry, carried_from, origin_id, slips, created_at, updated_at, status_at, matched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET day = excluded.day, pos = excluded.pos, text = excluded.text, status = excluded.status,
          mine = excluded.mine, links_json = excluded.links_json, suggestions_json = excluded.suggestions_json,
          dismissed_json = excluded.dismissed_json, cant_json = excluded.cant_json, pushed_to = excluded.pushed_to,
          carry = excluded.carry, carried_from = excluded.carried_from, origin_id = excluded.origin_id, slips = excluded.slips,
          updated_at = excluded.updated_at, status_at = excluded.status_at, matched_at = excluded.matched_at`),
      del: db.prepare("DELETE FROM planner_priorities WHERE id = ?"),
      getDay: db.prepare("SELECT * FROM planner_days WHERE day = ?"),
      putDay: db.prepare(`INSERT INTO planner_days (day, started_at, finished_at, muted, diary_md, diary_at, draft_md, draft_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET started_at = excluded.started_at, finished_at = excluded.finished_at, muted = excluded.muted,
          diary_md = excluded.diary_md, diary_at = excluded.diary_at, draft_md = excluded.draft_md, draft_at = excluded.draft_at`),
      getWeek: db.prepare("SELECT * FROM planner_weeks WHERE week = ?"),
      putWeek: db.prepare(`INSERT INTO planner_weeks (week, review_md, review_at, goals_json, draft_md, draft_goals_json, draft_at, accepted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(week) DO UPDATE SET review_md = excluded.review_md, review_at = excluded.review_at, goals_json = excluded.goals_json,
          draft_md = excluded.draft_md, draft_goals_json = excluded.draft_goals_json, draft_at = excluded.draft_at, accepted_at = excluded.accepted_at`),
      fired: db.prepare("SELECT key FROM planner_nudges WHERE at >= ?"),
      addNudge: db.prepare("INSERT OR IGNORE INTO planner_nudges (key, kind, day, title, body, link, at, shown) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
      nudgeError: db.prepare("UPDATE planner_nudges SET error = ? WHERE key = ?"),
      recentNudges: db.prepare("SELECT * FROM planner_nudges WHERE day = ? AND shown = 1 ORDER BY at DESC LIMIT 20"),
      readNudges: db.prepare("UPDATE planner_nudges SET read_at = ? WHERE day = ? AND shown = 1 AND read_at IS NULL"),
      pruneNudges: db.prepare("DELETE FROM planner_nudges WHERE at < ?"),
    };
    this.q.pruneNudges.run(this.now() - 60 * DAY_MS);
  }

  onChange(fn) {
    this.listeners.add(fn);
  }
  _changed() {
    for (const fn of this.listeners) fn();
  }
  today() {
    return localDate(this.now());
  }
  settings() {
    return plannerSettings(this.store.getSetting("planner_settings"));
  }
  setSettings(patch) {
    const next = validateSettings(patch, this.settings());
    this.store.setSetting("planner_settings", next);
    this._changed();
    return next;
  }

  // ----- priorities -----

  list(day) {
    return this.q.byDay.all(day).map(fromRow);
  }
  range(from, to) {
    return this.q.range.all(from, to).map(fromRow);
  }
  get(id) {
    return fromRow(this.q.get.get(id));
  }
  need(id) {
    const p = typeof id === "string" ? this.get(id) : null;
    if (!p) throw new PlannerError(404, "unknown priority");
    return p;
  }
  _write(p) {
    this.q.put.run(
      p.id, p.day, p.pos, p.text, p.status, p.mine ? 1 : 0, JSON.stringify(p.links), JSON.stringify(p.suggestions),
      JSON.stringify(p.dismissed), p.cant ? JSON.stringify(p.cant) : null, p.pushedTo ?? null, p.carry ?? null,
      p.carriedFrom ?? null, p.originId ?? null, p.slips || 0, p.createdAt, p.updatedAt, p.statusAt ?? null, p.matchedAt ?? null,
    );
  }
  /** Saves a priority; `touch` marks it as changed by the user (which also makes it due for matching again). */
  _save(p, touch = true) {
    if (touch) p.updatedAt = Math.max(this.now(), p.createdAt + 1);
    this._write(p);
    this._changed();
    return p;
  }
  _status(p, status, extra = {}) {
    if (p.carry === "kept" && status !== p.status) throw new PlannerError(409, `It was carried over to ${p.pushedTo}; change it there.`);
    p.status = status;
    p.statusAt = this.now();
    p.pushedTo = status === "pushed" ? extra.pushedTo : null;
    // A "can't do" reason stays with an item that's pushed on because of it.
    p.cant = status === "blocked" || status === "pushed" ? extra.cant ?? null : null;
  }

  add(day, text, extra = {}) {
    if (!isDate(day)) bad("date must be a day like 2026-11-24");
    const t = cleanText(text);
    const rows = this.list(day);
    if (rows.length >= MAX_PER_DAY) throw new PlannerError(409, `A day holds at most ${MAX_PER_DAY} priorities.`);
    const now = this.now();
    const p = {
      id: crypto.randomUUID(),
      day,
      pos: Math.max(0, ...rows.map((r) => r.pos)) + 1,
      text: t,
      status: "open",
      mine: !!extra.mine,
      links: extra.links || [],
      suggestions: [],
      dismissed: extra.dismissed || [],
      cant: null,
      pushedTo: null,
      carry: null,
      carriedFrom: extra.carriedFrom ?? null,
      originId: extra.originId ?? null,
      slips: extra.slips || 0,
      createdAt: now,
      updatedAt: now,
      statusAt: null,
      matchedAt: null,
    };
    this._write(p);
    this._changed();
    return p;
  }
  update(id, patch) {
    const p = this.need(id);
    if ("text" in patch) p.text = cleanText(patch.text);
    if ("mine" in patch) {
      if (typeof patch.mine !== "boolean") bad("mine must be true or false");
      p.mine = patch.mine;
    }
    if ("done" in patch) {
      if (typeof patch.done !== "boolean") bad("done must be true or false");
      this._status(p, patch.done ? "done" : "open");
    }
    return this._save(p);
  }
  link(id, link) {
    const p = this.need(id);
    const key = linkKey(link);
    if (!p.links.some((l) => linkKey(l) === key)) p.links.push(link.agent_key ? { agent_key: link.agent_key } : { task_id: link.task_id });
    p.suggestions = p.suggestions.filter((s) => s.key !== key);
    p.dismissed = p.dismissed.filter((k) => k !== key);
    return this._save(p);
  }
  unlink(id, link) {
    const p = this.need(id);
    const key = linkKey(link);
    p.links = p.links.filter((l) => linkKey(l) !== key);
    return this._save(p);
  }
  /** A suggestion the user turned down, or one that needs nothing more (starting an agent); it isn't suggested again. */
  dismiss(id, key) {
    const p = this.need(id);
    p.dismissed = [...new Set([...p.dismissed, key])].slice(-40);
    p.suggestions = p.suggestions.filter((s) => s.key !== key);
    return this._save(p);
  }
  /** The curator's suggestions for a priority (validated by the server). They replace its earlier ones. */
  setSuggestions(id, list) {
    const p = this.need(id);
    const skip = new Set([...p.links.map(linkKey), ...p.dismissed]);
    const seen = new Set();
    p.suggestions = list.filter((s) => !skip.has(s.key) && !seen.has(s.key) && seen.add(s.key));
    p.matchedAt = this.now();
    return this._save(p, false);
  }
  push(id, to) {
    const p = this.need(id);
    this._status(p, "pushed", { pushedTo: pushTarget(this._base(p), to) });
    return this._save(p);
  }
  _base(p) {
    return p.day > this.today() ? p.day : this.today();
  }
  /** "Can't do", with a reason: flagged on its day (`then: "flag"`), or pushed to tomorrow or next week because of it. */
  cantDo(id, reason, note, then = "flag") {
    if (!(reason in CANT_REASONS)) bad(`reason must be one of ${Object.keys(CANT_REASONS).join(", ")}`);
    if (!["flag", "tomorrow", "next_week"].includes(then)) bad("then must be flag, tomorrow or next_week");
    const p = this.need(id);
    const cant = { reason, note: cleanNote(note) };
    if (then === "flag") this._status(p, "blocked", { cant });
    else this._status(p, "pushed", { cant, pushedTo: pushTarget(this._base(p), then) });
    return this._save(p);
  }
  drop(id) {
    const p = this.need(id);
    this._status(p, "dropped");
    return this._save(p);
  }
  reopen(id) {
    const p = this.need(id);
    this._status(p, "open");
    return this._save(p);
  }
  remove(id) {
    this.need(id);
    this.q.del.run(id);
    this._changed();
  }
  reorder(day, ids) {
    if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) bad("ids must be an array of priority ids");
    const rows = this.list(day);
    const byId = new Map(rows.map((r) => [r.id, r]));
    if (ids.some((x) => !byId.has(x))) bad("ids must be priorities of that day");
    const order = [...new Set(ids), ...rows.map((r) => r.id).filter((x) => !ids.includes(x))];
    order.forEach((x, i) => {
      const r = byId.get(x);
      r.pos = i + 1;
      this._write(r);
    });
    this._changed();
  }

  // ----- carry-overs -----

  /** What earlier days left open, or pushed to this day or before, and nobody has kept or dropped yet. */
  carryovers(day) {
    return this.q.carry.all(day, addDays(day, -CARRY_DAYS), day).map(fromRow);
  }
  keep(id, day) {
    const p = this.need(id);
    if (!this.carryovers(day).some((c) => c.id === id)) throw new PlannerError(409, "That item isn't waiting to be carried over.");
    const copy = this.add(day, p.text, { mine: p.mine, links: p.links, dismissed: p.dismissed, carriedFrom: p.id, originId: p.originId || p.id, slips: p.slips + 1 });
    if (p.status === "open") {
      p.status = "pushed";
      p.statusAt = this.now();
      p.pushedTo = day;
    }
    p.carry = "kept";
    this._save(p, false);
    return copy;
  }
  discard(id, day) {
    const p = this.need(id);
    if (!this.carryovers(day).some((c) => c.id === id)) throw new PlannerError(409, "That item isn't waiting to be carried over.");
    if (p.status === "open") {
      p.status = "dropped";
      p.statusAt = this.now();
    }
    p.carry = "dropped";
    return this._save(p, false);
  }

  // ----- days -----

  dayInfo(day) {
    const r = this.q.getDay.get(day);
    return {
      day,
      startedAt: r?.started_at ?? null,
      finishedAt: r?.finished_at ?? null,
      muted: !!r?.muted,
      diaryMd: r?.diary_md ?? null,
      diaryAt: r?.diary_at ?? null,
      draftMd: r?.draft_md ?? null,
      draftAt: r?.draft_at ?? null,
    };
  }
  _setDay(day, patch) {
    const d = { ...this.dayInfo(day), ...patch };
    this.q.putDay.run(day, d.startedAt, d.finishedAt, d.muted ? 1 : 0, d.diaryMd, d.diaryAt, d.draftMd, d.draftAt);
    this._changed();
    return d;
  }
  start(day) {
    const d = this.dayInfo(day);
    return d.startedAt ? d : this._setDay(day, { startedAt: this.now() });
  }
  setMuted(day, muted) {
    if (typeof muted !== "boolean") bad("muted must be true or false");
    return this._setDay(day, { muted });
  }
  /** The user's own diary text; null goes back to the draft. */
  saveDiary(day, markdown) {
    const md = cleanMarkdown(markdown);
    return this._setDay(day, { diaryMd: md, diaryAt: md ? this.now() : null });
  }
  saveDiaryDraft(day, markdown) {
    const md = cleanMarkdown(markdown);
    if (!md) bad("markdown is required");
    return this._setDay(day, { draftMd: md, draftAt: this.now() });
  }
  /** Ends a day: what's still open or flagged moves to tomorrow (the next workday) or next week, or is dropped. */
  finish(day, decisions = []) {
    if (!Array.isArray(decisions)) bad("decisions must be an array");
    const choice = new Map();
    for (const d of decisions) {
      if (!d || typeof d.id !== "string" || !["tomorrow", "next_week", "drop"].includes(d.to)) bad("each decision needs an id and to: tomorrow, next_week or drop");
      choice.set(d.id, d.to);
    }
    const moved = { tomorrow: 0, next_week: 0, drop: 0 };
    for (const p of this.list(day).filter((x) => x.status === "open" || x.status === "blocked")) {
      const to = choice.get(p.id) || "tomorrow";
      if (to === "drop") this._status(p, "dropped");
      else this._status(p, "pushed", { pushedTo: pushTarget(day, to), cant: p.status === "blocked" ? p.cant : null });
      p.updatedAt = Math.max(this.now(), p.createdAt + 1);
      this._write(p);
      moved[to] += 1;
    }
    this._setDay(day, { finishedAt: this.now() });
    return moved;
  }
  reopenDay(day) {
    return this._setDay(day, { finishedAt: null });
  }

  // ----- weeks -----

  weekInfo(week) {
    const r = this.q.getWeek.get(week);
    return {
      week,
      reviewMd: r?.review_md ?? null,
      reviewAt: r?.review_at ?? null,
      goals: parse(r?.goals_json, null),
      draftMd: r?.draft_md ?? null,
      draftGoals: parse(r?.draft_goals_json, null),
      draftAt: r?.draft_at ?? null,
      acceptedAt: r?.accepted_at ?? null,
    };
  }
  _setWeek(week, patch) {
    const w = { ...this.weekInfo(week), ...patch };
    this.q.putWeek.run(week, w.reviewMd, w.reviewAt, w.goals ? JSON.stringify(w.goals) : null, w.draftMd,
      w.draftGoals ? JSON.stringify(w.draftGoals) : null, w.draftAt, w.acceptedAt);
    this._changed();
    return w;
  }
  saveReview(week, { markdown, goals } = {}) {
    const patch = { reviewAt: this.now() };
    if (markdown !== undefined) patch.reviewMd = cleanMarkdown(markdown);
    if (goals !== undefined) patch.goals = cleanGoals(goals);
    return this._setWeek(week, patch);
  }
  saveReviewDraft(week, { markdown, goals } = {}) {
    const md = cleanMarkdown(markdown);
    if (!md) bad("markdown is required");
    return this._setWeek(week, { draftMd: md, draftGoals: goals === undefined ? null : cleanGoals(goals), draftAt: this.now() });
  }
  acceptReview(week, { markdown, goals } = {}) {
    this.saveReview(week, { markdown, goals });
    return this._setWeek(week, { acceptedAt: this.now() });
  }
  reopenReview(week) {
    return this._setWeek(week, { acceptedAt: null });
  }
  /** The focus goals accepted in last week's review, which steer this week. */
  focusFor(day) {
    const w = this.weekInfo(addDays(weekStart(day), -7));
    return w.acceptedAt ? w.goals || [] : [];
  }
  /** A week's review as shown: your edits, else the curator's draft, else the hub's. */
  review(week, summary) {
    const w = this.weekInfo(week);
    return {
      week,
      markdown: w.reviewMd || w.draftMd || summary.markdown,
      source: w.reviewMd ? "you" : w.draftMd ? "curator" : "hub",
      goals: w.goals || w.draftGoals || summary.goals,
      goalsSource: w.goals ? "you" : w.draftGoals ? "curator" : "hub",
      draftedAt: iso(w.draftAt),
      editedAt: iso(w.reviewAt),
      acceptedAt: iso(w.acceptedAt),
      curatorNewer: !!(w.reviewMd && w.draftAt && w.draftAt > w.reviewAt),
    };
  }
  diary(day, rows, idx) {
    const d = this.dayInfo(day);
    return {
      date: day,
      markdown: d.diaryMd || d.draftMd || diaryMarkdown({ day, rows, idx, today: this.today() }),
      source: d.diaryMd ? "you" : d.draftMd ? "curator" : "hub",
      draftedAt: iso(d.draftAt),
      editedAt: iso(d.diaryAt),
      finishedAt: iso(d.finishedAt),
      curatorNewer: !!(d.diaryMd && d.draftAt && d.draftAt > d.diaryAt),
    };
  }

  // ----- nudges -----

  recordNudge(n, shown) {
    this.q.addNudge.run(n.key, n.kind, n.day, n.title ?? null, n.body ?? null, n.link ?? null, this.now(), shown ? 1 : 0);
    if (shown) this._changed();
  }
  nudgeError(key, message) {
    this.q.nudgeError.run(String(message).slice(0, 300), key);
  }
  markNudgesRead(day) {
    this.q.readNudges.run(this.now(), day);
    this._changed();
  }

  /**
   * The nudges due now, in the order to send them. Entries with `skip` are scheduled nudges whose moment passed with
   * nothing to say; record them so they're never sent late. Rules:
   *   - nothing in quiet hours (21:00 to 07:00) or on a muted day
   *   - a linked agent needs you: once per request, for today's open priorities
   *   - on weekdays: "Plan your day" from plan_at until wrap-up if there are no priorities; the check-in from
   *     checkin_at until wrap-up if some priority hasn't moved; the wrap-up from wrapup_at if the day isn't finished
   *   - the weekly review on its day from weekly_at, unless it's accepted
   * A nudge missed while the hub was down still goes out once, the same day, inside its window.
   */
  dueNudges(model) {
    const now = this.now();
    if (inQuietHours(now)) return [];
    const today = localDate(now);
    const info = this.dayInfo(today);
    if (info.muted) return [];
    const s = this.settings();
    const idx = indexModel(model);
    const rows = this.list(today);
    const views = rows.map((p) => priorityView(p, idx));
    const fired = new Set(this.q.fired.all(now - 14 * DAY_MS).map((r) => r.key));
    const out = [];
    const add = (n) => {
      if (!fired.has(n.key) && !out.some((x) => x.key === n.key)) out.push({ day: today, ...n });
    };

    for (const p of views) {
      if (p.status !== "open") continue;
      for (const l of p.links) {
        for (const need of l.needs || []) {
          add({
            key: `need:${need.itemId}`,
            kind: "need",
            title: `${l.kind === "task" ? l.agentName || l.name : l.name} needs you`,
            body: `For “${cut(p.text, 60)}”: ${cut(plain(need.text), 140)}`,
            link: `#/review/${encodeURIComponent(need.itemId)}`,
          });
        }
      }
    }

    if (!isWeekend(today)) {
      const at = (k) => timeOn(today, s[k]);
      const night = timeOn(today, QUIET_FROM);
      const open = views.filter((p) => p.status === "open");
      const daily = (kind, from, to, fire) => {
        const key = `${kind}:${today}`;
        if (now < from) return;
        if (now >= to) return add({ key, kind, skip: true });
        const n = fire();
        add(n ? { key, kind, ...n } : { key, kind, skip: true });
      };
      daily("plan", at("plan_at"), at("wrapup_at"), () => {
        if (rows.length) return null;
        const carry = this.carryovers(today).length;
        return { title: "Plan your day", body: `What matters today? Add 3 to 5 priorities and your agents get matched to them.${carry ? ` ${carry} ${carry === 1 ? "item waits" : "items wait"} from earlier.` : ""}`, link: "#/" };
      });
      daily("checkin", at("checkin_at"), at("wrapup_at"), () => {
        const idle = open.filter((p) => !p.touched && ms(p.createdAt) < at("checkin_at"));
        if (!idle.length) return null;
        return { title: "Afternoon check-in", body: `${idle.length === 1 ? "1 priority hasn't" : `${idle.length} priorities haven't`} moved yet: ${cut(idle.map((p) => p.text).join(", "), 150)}`, link: "#/" };
      });
      daily("wrapup", at("wrapup_at"), night, () => {
        if (!rows.length || info.finishedAt) return null;
        const done = views.filter((p) => p.status === "done").length;
        return { title: "Wrap up your day", body: `${done} of ${rows.length} done. Your diary draft is ready; finish the day to carry over what's left${open.length ? ` (${open.length} open)` : ""}.`, link: "#/" };
      });
    }

    const week = weekStart(today);
    const reviewDay = reviewDayOf(week, s.weekly_day);
    if (today === reviewDay && now >= timeOn(reviewDay, s.weekly_at)) {
      const key = `weekly:${week}`;
      if (this.weekInfo(week).acceptedAt) add({ key, kind: "weekly", skip: true });
      else {
        const sum = weekSummary({ week, rows: this.range(week, addDays(week, 6)), idx, today });
        add({ key, kind: "weekly", title: "Your weekly review is ready", body: `${sum.stats.done} of ${sum.stats.planned} priorities done this week. Review it and set next week's focus.`, link: "#/week" });
      }
    }
    return out;
  }

  /** The next scheduled nudge today, for the Today page. */
  _nextNudge(now, today, s, rows, info) {
    if (info.muted) return null;
    const list = [];
    if (!isWeekend(today)) {
      if (!rows.length) list.push({ kind: "plan", label: "Plan your day", time: s.plan_at });
      list.push({ kind: "checkin", label: "Check-in", time: s.checkin_at });
      if (!info.finishedAt) list.push({ kind: "wrapup", label: "Wrap-up", time: s.wrapup_at });
    }
    if (today === reviewDayOf(weekStart(today), s.weekly_day)) list.push({ kind: "weekly", label: "Weekly review", time: s.weekly_at });
    return list.filter((n) => timeOn(today, n.time) > now).sort((a, b) => a.time.localeCompare(b.time))[0] || null;
  }

  // ----- views -----

  /** One week's numbers and review. Effort only covers what the hub still holds: about the last 7 days. */
  weekView(week, model, idx = indexModel(model)) {
    const now = this.now();
    const today = localDate(now);
    const s = this.settings();
    const summary = weekSummary({ week, rows: this.range(week, addDays(week, 6)), idx, today });
    const reviewDay = reviewDayOf(week, s.weekly_day);
    const reviewAt = timeOn(reviewDay, s.weekly_at);
    return {
      ...summary,
      current: week === weekStart(today),
      reviewDay,
      reviewAt: iso(reviewAt),
      ready: now >= reviewAt,
      previous: addDays(week, -7),
      next: addDays(week, 7) <= today ? addDays(week, 7) : null,
      review: this.review(week, summary),
    };
  }

  /** Everything the Today page, the weekly review page and the bell need. `model` is the hub's current model. */
  view(model) {
    const now = this.now();
    const today = localDate(now);
    const s = this.settings();
    const idx = indexModel(model);
    const rows = this.list(today);
    const priorities = rows.map((p) => priorityView(p, idx));
    const info = this.dayInfo(today);
    const week = weekStart(today);
    const lastWeek = this.weekInfo(addDays(week, -7));
    const lastPlanned = this.range(addDays(week, -7), addDays(week, -1)).length;
    const recent = this.q.recentNudges.all(today).map((n) => ({ key: n.key, kind: n.kind, title: n.title, body: n.body, link: n.link, at: iso(n.at), read: !!n.read_at, error: n.error ?? null }));
    const phase = info.finishedAt ? "finished"
      : rows.length && now >= timeOn(today, s.wrapup_at) ? "wrapup"
      : !info.startedAt ? "plan"
      : "day";
    const thisWeek = this.weekInfo(week);
    const attention = info.muted ? null
      : phase === "plan" && !isWeekend(today) && now >= timeOn(today, s.plan_at) ? "plan"
      : phase === "wrapup" && rows.length ? "wrapup"
      : null;
    return {
      date: today,
      weekday: WEEKDAYS[weekdayOf(today)],
      weekend: isWeekend(today),
      // For the greeting, on the hub's clock; it changes only twice a day.
      daypart: new Date(now).getHours() < 12 ? "morning" : new Date(now).getHours() < 18 ? "afternoon" : "evening",
      phase,
      attention,
      startedAt: iso(info.startedAt),
      finishedAt: iso(info.finishedAt),
      muted: info.muted,
      priorities,
      counts: {
        total: rows.length,
        done: rows.filter((p) => p.status === "done").length,
        open: rows.filter((p) => p.status === "open").length,
        needs: priorities.filter((p) => p.status === "open" && p.live?.status === "needs").length,
        working: priorities.filter((p) => p.status === "open" && p.live?.status === "working").length,
      },
      carryovers: this.carryovers(today).map((c) => ({
        id: c.id,
        text: c.text,
        fromDate: c.day,
        fromLabel: dayLabel(today, c.day),
        reason: c.status === "open" ? "unfinished" : c.status,
        cant: c.cant ? CANT_REASONS[c.cant.reason] || c.cant.reason : null,
        slips: c.slips,
      })),
      focusGoals: this.focusFor(today),
      nextFocusGoals: thisWeek.acceptedAt ? thisWeek.goals || [] : [],
      // On a Friday both go to Monday; the page then offers one.
      push: {
        tomorrow: { date: pushTarget(today, "tomorrow"), label: dayLabel(today, pushTarget(today, "tomorrow")) },
        next_week: { date: pushTarget(today, "next_week"), label: "Next week" },
      },
      diary: this.diary(today, rows, idx),
      week: this.weekView(week, model, idx),
      // Last week's review, while it's still open: it sets this week's focus goals.
      lastWeek: !lastWeek.acceptedAt && (lastPlanned || lastWeek.draftAt) ? { start: addDays(week, -7), drafted: !!lastWeek.draftAt, planned: lastPlanned } : null,
      nudges: { recent, unread: recent.filter((n) => !n.read).length, next: this._nextNudge(now, today, s, rows, info), quiet: { from: QUIET_FROM, until: QUIET_UNTIL } },
      settings: s,
    };
  }

  /** What the curator must write now (GET /api/curator/context `due`). */
  due(model) {
    const now = this.now();
    const today = localDate(now);
    const s = this.settings();
    const idx = indexModel(model);
    const rows = this.list(today);
    const info = this.dayInfo(today);
    const matches = rows.filter((p) => p.status === "open" && !p.mine && !p.links.length && (!p.matchedAt || p.matchedAt < p.updatedAt)).map((p) => p.id);
    const prompted = [...idx.tasks.values()].some((t) => t.kind === "session" && t.promptedAt && localDate(ms(t.promptedAt)) === today);
    const lastChange = Math.max(0, ...rows.map((p) => Math.max(p.updatedAt, p.statusAt || 0)));
    // Due from wrap-up time until you write your own; a change after the draft (finishing the day too) asks for a new one.
    const diary = now >= timeOn(today, s.wrapup_at) && !info.diaryMd
      && (rows.length || (prompted && !isWeekend(today)))
      && (!info.draftAt || info.draftAt < lastChange) ? today : null;
    // This week's review once its time has come. Before that, last week's for a few days if it had priorities but was
    // never drafted (the hub was down on review day, say).
    let weekly = null;
    for (const week of [weekStart(today), addDays(weekStart(today), -7)]) {
      const at = timeOn(reviewDayOf(week, s.weekly_day), s.weekly_at);
      if (now < at) continue;
      const w = this.weekInfo(week);
      const current = week === weekStart(today);
      if (!w.acceptedAt && !w.draftAt && (current || (now - at <= 4 * DAY_MS && this.range(week, addDays(week, 6)).length))) weekly = week;
      break;
    }
    return { matches, diary, weekly_review: weekly };
  }

  /** The planner part of GET /api/curator/context: `today`, `due`, and `week` while the weekly review is due. */
  context(model) {
    const now = this.now();
    const today = localDate(now);
    const idx = indexModel(model);
    const rows = this.list(today);
    const info = this.dayInfo(today);
    const views = rows.map((p) => priorityView(p, idx));
    const due = this.due(model);
    const compact = (p, v) => ({
      id: p.id,
      text: p.text,
      status: p.status,
      mine: p.mine,
      links: p.links,
      cant: p.cant,
      pushed_to: p.pushedTo,
      slips: p.slips,
      carried: !!p.carriedFrom,
      ...(v ? { live_status: v.live?.status ?? null } : {}),
    });
    const diary = this.diary(today, rows, idx);
    const out = {
      today: {
        date: today,
        weekday: WEEKDAYS[weekdayOf(today)],
        started: !!info.startedAt,
        finished: !!info.finishedAt,
        muted: info.muted,
        priorities: rows.map((p, i) => ({
          ...compact(p, views[i]),
          position: i + 1,
          suggestions: p.suggestions.map(({ key, ...rest }) => rest),
          dismissed: p.dismissed,
          created_at: iso(p.createdAt),
          updated_at: iso(p.updatedAt),
          matched_at: iso(p.matchedAt),
        })),
        carryovers: this.carryovers(today).map((c) => ({ id: c.id, text: c.text, from_date: c.day, slips: c.slips })),
        diary: { source: diary.source, markdown: diary.markdown, drafted_at: diary.draftedAt, edited_at: diary.editedAt, finished_at: diary.finishedAt },
        focus_goals: this.focusFor(today),
      },
      due,
    };
    if (due.weekly_review) {
      const week = due.weekly_review;
      const weekRows = this.range(week, addDays(week, 6));
      const summary = weekSummary({ week, rows: weekRows, idx, today });
      const review = this.review(week, summary);
      out.week = {
        start: week,
        days: [...Array(7)].map((_, i) => addDays(week, i)).map((d) => {
          const di = this.dayInfo(d);
          return { date: d, priorities: weekRows.filter((r) => r.day === d).map((p) => compact(p)), diary: di.diaryMd || di.draftMd || null };
        }).filter((d) => d.priorities.length || d.diary || !isWeekend(d.date)),
        summary: { planned: summary.stats.planned, done: summary.stats.done, slipped: summary.slipped, blocked: summary.blocked, effort: summary.effort.map(({ icon, color, ...e }) => e) },
        review: { markdown: review.markdown, source: review.source, focus_goals: review.goals, accepted_at: review.acceptedAt },
      };
    }
    return out;
  }
}
