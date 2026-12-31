// Daily priorities, the work diary and the weekly review (Agent Hub 0.5). Everything is kept in hub.db on this machine.
//
// A priority belongs to one day. It's open, done, pushed (to a later day), dropped, or blocked ("can't do", with a
// reason). Whatever a day leaves open or pushes is offered on the next planned day as a carry-over: keeping one copies
// it to that day and counts a slip. A priority links to agents or pipeline cards, which give it a live status.
// Suggested links come from the hub (an agent's name appears in the priority), the curator or Atlas, and only become
// links when the user accepts them.
//
// The day runs itself (0.8). It starts at plan_at once it has a plan ("Keep this plan" only confirms it), and a day
// nobody finished closes itself at night, labelled so the retro can tell. With no draft from Atlas by plan_at, the hub
// writes a fallback plan: up to five leftovers, ranked by what waits on the user, slips and age. Items the user or
// their agents add are never capped; Atlas's own proposals the user never touched don't carry over. Leftovers nobody
// touched for three workdays fold into a Backlog, which the weekly review clears (nothing is deleted).
//
// Atlas (the planner session) drafts each day's plan as numbered revisions. A revision applies at once before the day
// starts, when it is Atlas's first and replaces the hub's untouched fallback, or when it is Atlas's first revision
// within 30 minutes of the user's own message to it; any other waits for their Apply. Its done and dropped marks stay
// soft: labelled, undoable, never a delete. What the user changed by hand (wording, "mine", links, order, removals)
// always wins over a revision, and the latest applied revision can be undone.
//
// The hub messages sessions on its own only for Atlas's schedule (see dueTriggers): fixed texts, to the planner
// session alone, marked as automation turns. Everything else the curator and Atlas read from GET /api/curator/context
// and write back through their own endpoints.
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
  // Atlas's schedule: today's plan draft, and curation passes every `curate_every` minutes within working hours.
  atlas_triggers: true,
  atlas_plan_at: "08:00",
  work_from: "08:00",
  work_until: "18:00",
  curate_every: 30,
  // Meetings whose title contains any of these, in any case, never show in your day (none by default).
  leave_out_meetings: Object.freeze([]),
  // The hub updates itself from the team's main (its checkout's upstream) once the tests pass on it (updater.mjs).
  auto_update: true,
  // 0.15: Atlas restarts sessions an app restart or crash cut off mid-task (off until the user turns it on), and its
  // jury votes on what waits on the user in its curation passes, with these reviewer models.
  atlas_restarts: false,
  jury: true,
  jury_models: Object.freeze(["claude-haiku-5.5", "gpt-5.6-luna", "gemini-4-neon"]),
});
// Nudges never fire at night, not even one that was missed while the hub was down.
export const QUIET_FROM = "21:00";
export const QUIET_UNTIL = "07:00";
export const CANT_REASONS = Object.freeze({ blocked: "Blocked", someone_else: "Needs someone else", no_time: "No time" });
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
// Atlas's scheduled jobs, how far ahead of the user's own times they run (minutes), and the user's checks of Atlas
// (one shell call to the hub; one read-only WorkIQ call, reported back the same way). A wake asks Atlas to wake one of
// the user's always-on agents (0.13); a restart, to restart sessions an app restart cut off (0.15).
export const TRIGGER_KINDS = ["plan", "midday", "diary", "weekly", "curate", "check", "check_workiq", "wake", "restart"];
export const TRIGGER_LEAD_MIN = 30;
const BLOCKING = new Set(["question", "plan", "permission", "elicitation", "automation"]);
const RANK = { needs: 0, working: 1, review: 2, queued: 3, done: 4, idle: 5 };
const DAY_MS = 24 * 3600_000;
const MAX_PER_DAY = 30;
const MAX_TEXT = 200;
const MAX_MARKDOWN = 20_000;
const MAX_GOALS = 5;
export const MAX_PLAN_ITEMS = 7;
const MAX_DEFERRALS = 10;
const MAX_DIRECTION = 2000;
// The hub's fallback plan, and Atlas's drafts, pick at most this many items the day didn't have yet (new ones and
// leftovers). What the user and their agents add doesn't count.
export const MAX_PICKS = 5;
// Leftovers nobody touched for this many whole workdays fold into the Backlog.
export const BACKLOG_WORKDAYS = 3;
// Atlas's first revision within this long of the user's own message to it applies at once.
export const CHAT_APPLY_MS = 30 * 60_000;
// Done and dropped marks one revision may carry.
export const MAX_MARKS = 5;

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
/** How many whole workdays lie strictly between two days (Monday to Thursday: 2). */
export function workdaysBetween(from, to) {
  let n = 0;
  for (let d = addDays(from, 1); d < to; d = addDays(d, 1)) if (!isWeekend(d)) n += 1;
  return n;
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
/** "HH:MM" moved by some minutes, within the day. */
export function shiftTime(hhmm, minutes) {
  const [h, m] = hhmm.split(":").map(Number);
  const t = Math.max(0, Math.min(24 * 60 - 1, h * 60 + m + minutes));
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
}
/**
 * When each of Atlas's daily jobs may go out on a day, as [from, to): the plan from its draft time until half an hour
 * before the check-in, the midday re-plan from then until an hour after the check-in, and the diary and the weekly
 * review from half an hour before the wrap-up and the review time until quiet hours. `due` follows the same windows.
 */
export function jobWindows(day, s) {
  const lead = (hhmm) => timeOn(day, shiftTime(hhmm, -TRIGGER_LEAD_MIN));
  const night = timeOn(day, QUIET_FROM);
  return {
    plan: [timeOn(day, s.atlas_plan_at), lead(s.checkin_at)],
    midday: [lead(s.checkin_at), timeOn(day, s.checkin_at) + 3600_000],
    diary: [lead(s.wrapup_at), night],
    weekly: [lead(s.weekly_at), night],
  };
}
export const clockOf = (t) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** A title as Atlas and the user would both recognize it, for "the user removed this" checks. */
const titleKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// ---------- settings ----------

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export function plannerSettings(saved) {
  const s = { ...DEFAULT_SETTINGS };
  if (saved && typeof saved === "object") for (const k of Object.keys(DEFAULT_SETTINGS)) if (k in saved) s[k] = saved[k];
  return s;
}
const TIMES = ["plan_at", "checkin_at", "wrapup_at", "weekly_at", "atlas_plan_at", "work_from", "work_until"];
export function validateSettings(patch, current) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) bad("expected an object");
  const next = { ...current };
  for (const k of TIMES) {
    if (!(k in patch)) continue;
    if (typeof patch[k] !== "string" || !TIME_RE.test(patch[k])) bad(`${k} must be a time like 09:00`);
    next[k] = patch[k];
  }
  if ("weekly_day" in patch) {
    if (!Number.isInteger(patch.weekly_day) || patch.weekly_day < 0 || patch.weekly_day > 6) bad("weekly_day must be 0 (Sunday) to 6 (Saturday)");
    next.weekly_day = patch.weekly_day;
  }
  for (const k of ["notifications", "atlas_triggers", "auto_update", "atlas_restarts", "jury"]) {
    if (!(k in patch)) continue;
    if (typeof patch[k] !== "boolean") bad(`${k} must be true or false`);
    next[k] = patch[k];
  }
  if ("jury_models" in patch) {
    const list = patch.jury_models;
    if (!Array.isArray(list) || list.length !== 3 || list.some((m) => typeof m !== "string" || !/^[a-z0-9][a-z0-9._-]{1,59}$/i.test(m))) {
      bad("jury_models must be a list of 3 model names, like claude-haiku-5.5");
    }
    next.jury_models = list.map((m) => m.toLowerCase());
  }
  if ("curate_every" in patch) {
    if (!Number.isInteger(patch.curate_every) || patch.curate_every < 15 || patch.curate_every > 240) bad("curate_every must be 15 to 240 minutes");
    next.curate_every = patch.curate_every;
  }
  if ("leave_out_meetings" in patch) {
    const list = patch.leave_out_meetings;
    if (!Array.isArray(list) || list.length > 10) bad("leave_out_meetings must be a list of at most 10 words or phrases");
    const seen = new Set();
    next.leave_out_meetings = list.map((w, i) => {
      if (typeof w !== "string") bad(`leave_out_meetings[${i}] must be a string`);
      const s = w.replace(/\s+/g, " ").trim();
      if (s.length > 60) bad(`leave_out_meetings[${i}] is longer than 60 characters`);
      return s;
    }).filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()));
  }
  if (!(next.plan_at < next.checkin_at && next.checkin_at < next.wrapup_at)) bad("the plan prompt, check-in and wrap-up must come in that order");
  if (!(next.atlas_plan_at <= next.plan_at)) bad("Atlas drafts the plan before the plan prompt, so atlas_plan_at can't be after plan_at");
  if (!(next.work_from < next.work_until)) bad("work_from must come before work_until");
  for (const k of TIMES) {
    if (k === "work_until" ? next[k] > QUIET_FROM : next[k] >= QUIET_FROM || next[k] < QUIET_UNTIL) {
      bad(`${k} falls in quiet hours (${QUIET_FROM} to ${QUIET_UNTIL}), when the hub stays quiet`);
    }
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

const optText = (value, max, where) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") bad(`${where} must be a string`);
  const s = value.replace(/\s+/g, " ").trim();
  if (s.length > max) bad(`${where} is longer than ${max} characters`);
  return s || null;
};

/**
 * The optional "your day" block Atlas can add to a plan: a line about the day, meetings, asks waiting on the user (from
 * email or Teams, through WorkIQ), and notes. It's kept in hub.db only and never logged.
 */
/**
 * A day block without the meetings the user leaves out (Settings: "Leave out meetings whose title contains…", none by
 * default): any meeting whose title contains one of `patterns`, in any case. They're never shown or counted.
 */
export function withoutLeftOut(block, patterns = []) {
  const words = (patterns || []).map((p) => String(p).toLowerCase()).filter(Boolean);
  if (!block?.meetings?.length || !words.length) return block;
  const meetings = block.meetings.filter((m) => !words.some((w) => String(m?.title || "").toLowerCase().includes(w)));
  if (meetings.length === block.meetings.length) return block;
  const rest = { ...block, meetings };
  return rest.summary || rest.meetings.length || rest.asks?.length || rest.notes ? rest : null;
}

export function cleanDayBlock(value, where = "day") {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) bad(`${where} must be an object`);
  const meetings = value.meetings ?? [];
  const asks = value.asks ?? [];
  if (!Array.isArray(meetings) || meetings.length > 20) bad(`${where}.meetings must be an array of at most 20`);
  if (!Array.isArray(asks) || asks.length > 20) bad(`${where}.asks must be an array of at most 20`);
  const block = {
    summary: optText(value.summary, 200, `${where}.summary`),
    meetings: meetings.map((m, i) => {
      const at = `${where}.meetings[${i}]`;
      if (!m || typeof m !== "object") bad(`${at} must be an object`);
      if (typeof m.start !== "string" || !TIME_RE.test(m.start)) bad(`${at}.start must be a time like 09:30`);
      if (m.end !== undefined && m.end !== null && (typeof m.end !== "string" || !TIME_RE.test(m.end))) bad(`${at}.end must be a time like 10:00`);
      return { start: m.start, end: m.end || null, title: cleanText(m.title, `${at}.title`) };
    }).sort((a, b) => a.start.localeCompare(b.start)),
    asks: asks.map((a, i) => {
      const at = `${where}.asks[${i}]`;
      if (!a || typeof a !== "object") bad(`${at} must be an object`);
      if (!["email", "teams"].includes(a.source)) bad(`${at}.source must be email or teams`);
      const link = a.link === undefined || a.link === null || a.link === "" ? null
        : typeof a.link === "string" && a.link.length <= 2000 && /^https:\/\/[^\s<>"']+$/.test(a.link) ? a.link
        : bad(`${at}.link must be an https URL`);
      return { source: a.source, from: cleanText(a.from, `${at}.from`), summary: cleanText(a.summary, `${at}.summary`), link };
    }),
    notes: optText(value.notes, 1000, `${where}.notes`),
  };
  return block.summary || block.meetings.length || block.asks.length || block.notes ? block : null;
}

const parse = (json, fallback) => {
  try {
    return json ? JSON.parse(json) : fallback;
  } catch {
    return fallback;
  }
};
// What a carried copy takes over from what the user set by hand on its original (0.18.1). In user_json, after what
// was set on the row itself, prefixed CARRIED.
const HELD = ["text", "mine"];
const CARRIED = "carried:";
function fromRow(r) {
  if (!r) return r;
  const user = parse(r.user_json, []);
  const marks = Array.isArray(user) ? user.filter((k) => typeof k === "string") : [];
  return {
    id: r.id,
    day: r.day,
    pos: r.pos,
    text: r.text,
    why: r.why ?? null,
    origin: r.origin || "you",
    // What the user set by hand ("text", "mine", "links"): Atlas's revisions leave those alone.
    userSet: new Set(marks.filter((k) => !k.startsWith(CARRIED))),
    // What they set by hand on an earlier copy in its chain ("text", "mine"), carried with it: revisions leave those
    // alone here too, but they don't make this copy one the user touched (see untouched and refDay).
    inherited: new Set(marks.filter((k) => k.startsWith(CARRIED)).map((k) => k.slice(CARRIED.length))),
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
    // When its chain was first planned (a copy's original), if the query asked; otherwise createdAt stands in.
    plannedAt: r.planned_at ?? null,
    slips: r.slips || 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    statusAt: r.status_at ?? null,
    matchedAt: r.matched_at ?? null,
    // The day nobody has touched it since: for a copy the hub or Atlas carried in, its chain's day (see refDay).
    sinceDay: r.since_day ?? null,
    // Atlas marked it done or dropped: { status, prev, rev, from: "chat" | "atlas", at }. Undo puts `prev` back.
    mark: parse(r.mark_json, null),
    // The week whose review cleared it from the Backlog (carry "cleared").
    clearedWeek: r.cleared_week ?? null,
  };
}
// Untouched: the user hasn't changed it (wording, "mine", links, status), so a later revision may withdraw it. Links a
// carried copy inherited from its original don't count: the user set those on the original, which stays. Nor do the
// wording and "mine" a copy inherited.
const untouched = (p) => p.status === "open" && !p.userSet.size;
/** user_json: what the user set on the row, then what it inherited (prefixed CARRIED); null for neither. */
function userJson(p) {
  const all = [...(p.userSet || []), ...[...(p.inherited || [])].map((k) => `${CARRIED}${k}`)];
  return all.length ? JSON.stringify(all) : null;
}
// Whether the user set this by hand, on this row or on an earlier copy in its chain: a revision leaves it alone.
const userHas = (p, key) => p.userSet.has(key) || !!p.inherited?.has(key);
// Atlas's own proposal the user never touched: it doesn't count as planned and doesn't carry over (Atlas can propose
// it again). An item Atlas or the hub carried in from an earlier day is still the user's.
const atlasProposal = (p) => p.origin === "atlas" && !p.carriedFrom && untouched(p);
// Where a revision's done and dropped marks come from, for their label: the user's own chat with Atlas, or Atlas.
const markSource = (kind, basis) => (basis === "prompt" || kind === "chat" || kind === "reply" ? "chat" : "atlas");
/**
 * The day a leftover was last touched, for the Backlog: a pushed item's new day; for a copy the hub or Atlas carried in
 * and the user hasn't changed, the day its chain was last touched; otherwise its own day, or the day the user last
 * changed it.
 */
export function refDay(p) {
  if (p.status === "pushed" && p.pushedTo) return p.pushedTo > p.day ? p.pushedTo : p.day;
  if (p.status === "open" && !p.userSet.size && p.sinceDay && p.sinceDay < p.day) return p.sinceDay;
  const changed = localDate(p.updatedAt);
  return changed > p.day ? changed : p.day;
}

function planFromRow(r) {
  return {
    day: r.day,
    rev: r.rev,
    at: r.at,
    kind: r.kind,
    state: r.state,
    summary: r.summary ?? null,
    items: parse(r.items_json, []),
    deferrals: parse(r.deferrals_json, []),
    marks: parse(r.marks_json, []),
    inReplyTo: r.in_reply_to ?? null,
    changes: r.changes ?? null,
    ops: parse(r.ops_json, null),
    // Why it applied at once: "early" (before the day started), "replaces" (the hub's untouched fallback), "prompt"
    // (after the user's own message), "fallback" (the hub's own); null when it waited for the user's Apply.
    basis: r.basis ?? null,
  };
}
function triggerFromRow(r) {
  return {
    key: r.key, kind: r.kind, day: r.day, at: iso(r.at), status: r.status, reason: r.reason ?? null, messageId: r.message_id ?? null,
    answeredAt: iso(r.answered_at), answer: r.answer ?? null,
  };
}
/** Atlas's proposed owner and links for an item, as suggestions: only the user's click links an agent or starts one. */
function atlasSuggestions(row, item) {
  const skip = new Set([...row.links.map(linkKey), ...row.dismissed]);
  const out = [];
  const offer = (s) => {
    if (!skip.has(s.key) && !out.some((o) => o.key === s.key)) out.push({ ...s, reason: null, source: "atlas" });
  };
  if (item.owner === "new_agent") offer({ key: "start_agent", type: "start_agent", agent_name: item.newAgentName ?? null });
  else if (item.owner && item.owner !== "you") offer({ key: `agent:${item.owner}`, type: "agent", agent_key: item.owner });
  for (const k of item.agentKeys || []) offer({ key: `agent:${k}`, type: "agent", agent_key: k });
  for (const t of item.taskIds || []) offer({ key: `task:${t}`, type: "task", task_id: t });
  return out.slice(0, 4);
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
// A priority's owner and what its agent is doing, for a nudge: " (Billing bot: working)", " (you)".
const LIVE_WORDS = { needs: "needs you", working: "working", review: "has a result", queued: "queued", done: "done", idle: "idle" };
function statusNote(p) {
  if (p.owner.kind === "you") return " (you)";
  if (p.owner.kind !== "agent") return "";
  const s = p.live?.status;
  return s ? ` (${p.owner.name}: ${LIVE_WORDS[s] || s})` : ` (${p.owner.name})`;
}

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
      todo: status === "working" ? a.todo ?? null : null,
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
    todo: t.column === "working" ? t.todo ?? null : null,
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

/**
 * D8: what a priority's linked sessions show since it was planned (a carried copy: since its chain was first
 * planned, so what happened overnight counts). "Looks done": a PR they opened was merged, or a finished result the
 * user opened (marked reviewed, opened from the hub, or replied to), confirmed with one tap. "Drop it?": every PR they
 * opened since was closed unmerged. Only the priority's own links count, never a name match, and a read the hub
 * inferred (answered live, a routine run, or cleared by its PR's merge or a newer run) isn't the user's. A chip the
 * user waved off stays off.
 */
export function evidenceFor(p, idx) {
  if (p.status !== "open" || !p.links?.length) return { looksDone: null, dropHint: null };
  const created = (x) => (typeof x === "number" ? x : ms(x));
  const since = Math.min(created(p.createdAt), p.plannedAt != null ? created(p.plannedAt) : Infinity);
  const off = new Set(p.dismissed || []);
  const sessions = [...idx.tasks.values()].filter((t) => t.kind === "session");
  const linked = new Map();
  for (const l of p.links) {
    if (l.task_id) {
      const t = idx.tasks.get(l.task_id);
      // A Project's card stands for its sessions: the coordinator's and its sub-sessions'.
      for (const x of t?.kind === "project" ? sessions.filter((s) => s.cardId === t.id) : t ? [t] : []) linked.set(x.id, x);
    } else if (l.agent_key) {
      const a = idx.agents.get(l.agent_key);
      // "Other sessions" is a bucket, not one agent: nothing in it is about this priority.
      if (a && a.kind !== "other") for (const x of sessions.filter((s) => s.agentKey === a.key)) linked.set(x.id, x);
    }
  }
  let looksDone = null;
  let dropHint = null;
  const better = (cur, next) => (!cur || ms(next.at) > ms(cur.at) ? next : cur);
  for (const t of linked.values()) {
    const r = t.result;
    if (!r) continue;
    for (const pr of r.prs || []) {
      const at = pr.mergedAt || r.at;
      const key = `looks:pr:${pr.url}`;
      if (pr.state === "merged" && ms(at) >= since && !off.has(key)) {
        looksDone = better(looksDone, { kind: "pr", key, at, taskId: t.id, sessionId: t.sessionId || t.id, pr, text: "its PR was merged" });
      }
    }
    const read = t.reviewed;
    const key = `looks:result:${t.id}:${r.at}`;
    // The user's own read has a time; the ones the hub inferred have none or say so.
    if (t.column === "done" && !r.failed && ms(r.at) >= since && read?.at && !read.inferred && !read.unread && !off.has(key)) {
      looksDone = better(looksDone, { kind: "result", key, at: read.at || r.at, taskId: t.id, sessionId: t.sessionId || t.id, text: "you opened its result" });
    }
    const prs = r.prs || [];
    const dropKey = `drop:pr:${prs.map((x) => x.url).join(",")}`;
    if (prs.length && prs.every((x) => x.state === "closed") && ms(r.at) >= since && !off.has(dropKey)) {
      dropHint = better(dropHint, { key: dropKey, at: r.at, taskId: t.id, sessionId: t.sessionId || t.id, pr: prs[0], text: prs.length === 1 ? "its PR was closed without merging" : "its PRs were closed without merging" });
    }
  }
  return { looksDone, dropHint: looksDone ? null : dropHint };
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
    why: p.why,
    origin: p.origin,
    status: p.status,
    position: p.pos,
    mine: p.mine,
    slips: p.slips,
    carried: !!p.carriedFrom,
    // Atlas marked it done or dropped (from the user's chat, or applied by them); one click undoes it.
    mark: p.mark && p.status === p.mark.status ? { status: p.mark.status, from: p.mark.from, rev: p.mark.rev ?? null, at: iso(p.mark.at) } : null,
    createdAt: iso(p.createdAt),
    updatedAt: iso(p.updatedAt),
    cant: p.cant ? { reason: p.cant.reason, label: CANT_REASONS[p.cant.reason] || p.cant.reason, note: p.cant.note || null } : null,
    pushedTo: p.pushedTo,
    pushedLabel: p.pushedTo ? dayLabel(p.day, p.pushedTo) : null,
    links: links.map(({ activeAt, ...l }) => l),
    owner,
    live: top ? { status: top.status, progressPct: top.progressPct ?? null, todo: top.todo ?? null, line: top.line ?? null, needs: links.flatMap((l) => l.needs) } : null,
    suggestions: suggestionsFor(p, idx),
    // D8: what its linked sessions show: it looks done (one tap confirms), or its PR was closed (drop it?).
    ...evidenceFor(p, idx),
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
  // Atlas's proposals nobody took up aren't the day's priorities.
  const proposals = rows.filter(atlasProposal).length;
  rows = rows.filter((p) => !atlasProposal(p));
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
  if (proposals) list.push(`- ${proposals === 1 ? "1 suggestion" : `${proposals} suggestions`} nobody took up`);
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

  // What Atlas sent other sessions on the user's request today, found by its "agent-<id>" source in their logs.
  const sends = (idx.model.atlasSends || []).filter((x) => localDate(ms(x.at)) === day);
  if (sends.length) {
    out.push("", "### Messages Atlas sent for you");
    for (const x of sends.slice(0, 10)) out.push(`- **${x.title || "A session"}** at ${clockOf(ms(x.at))}: ${cut(plain(x.text), 140)}`);
    if (sends.length > 10) out.push(`- …and ${sends.length - 10} more`);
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

/** What Atlas weighs when it plans: what needs the user, work in flight, results waiting, today's runs and flags. */
function inputsFor(idx, today) {
  const items = idx.model.review?.items || [];
  const cards = [...idx.tasks.values()].filter((t) => t.cardId === t.id && !t.hidden);
  const item = (i) => ({ item_id: i.id, agent_key: i.agentKey, task_id: i.taskId, type: i.type, text: cut(plain(i.text || ""), 300), since: i.since ?? null });
  return {
    needs_you: items.filter((i) => BLOCKING.has(i.type)).slice(0, 15).map(item),
    unreviewed: items.filter((i) => !BLOCKING.has(i.type)).slice(0, 15).map(item),
    in_flight: cards.filter((t) => t.column === "working").slice(0, 20)
      .map((t) => ({ task_id: t.id, agent_key: t.agentKey, title: t.title, one_liner: t.oneLiner ?? null, progress_pct: t.progressPct ?? null })),
    queued_runs: cards.filter((t) => t.column === "queued" && t.startsAt && localDate(ms(t.startsAt)) === today).slice(0, 20)
      .map((t) => ({ task_id: t.id, agent_key: t.agentKey, title: t.title, starts_at: t.startsAt })),
    flagged: [
      ...[...idx.agents.values()].filter((a) => a.flagged).map((a) => ({ kind: "agent", agent_key: a.key, name: a.name })),
      ...cards.filter((t) => t.flagged).map((t) => ({ kind: "task", task_id: t.id, agent_key: t.agentKey, title: t.title })),
    ].slice(0, 30),
  };
}

function effortFor(dates, idx) {
  const inWeek = (when) => !!when && dates.has(localDate(ms(when)));
  const usage = idx.model.usage || { days: [], agents: [] };
  const rows = [];
  for (const a of idx.agents.values()) {
    const tasks = [...idx.tasks.values()].filter((t) => t.agentKey === a.key && t.kind === "session" && inWeek(t.lastEventAt));
    // REV-5: the PRs its sessions opened, not every PR link in their text.
    const prs = new Set(tasks.flatMap((t) => (t.result && inWeek(t.result.at) ? (t.result.prs || []).map((p) => p.url) : [])));
    const u = usage.agents?.find((x) => x.key === a.key);
    const used = u ? usage.days.reduce((n, d, i) => n + (dates.has(d) ? u.byDay[i] || 0 : 0), 0) : 0;
    if (tasks.length || prs.size || used) rows.push({ agentKey: a.key, name: a.name, icon: a.icon, color: a.color, tasks: tasks.length, prs: prs.size, tokens: used });
  }
  // By what shipped: PRs first, then tasks. Tokens measure context more than work, so they only break ties.
  return rows.sort((x, y) => y.prs - x.prs || y.tasks - x.tasks || y.tokens - x.tokens).slice(0, 10);
}

/**
 * What shipped in a week (REV-5, PLAN-5): the PRs the agents' sessions opened that were merged in it, and those opened
 * in it that are still open or in draft. A PR an agent only reviewed or mentioned isn't one of them.
 */
export function shippedIn(dates, idx) {
  const inWeek = (when) => !!when && dates.has(localDate(ms(when)));
  const merged = new Map();
  const opened = new Map();
  for (const t of idx.tasks.values()) {
    if (t.kind !== "session" || !t.result) continue;
    const a = idx.agents.get(t.agentKey);
    for (const pr of t.result.prs || []) {
      const ref = { url: pr.url, repo: pr.repo ?? null, number: pr.number ?? null, state: pr.state ?? null, agentKey: t.agentKey, name: a?.name || "An agent", sessionId: t.sessionId };
      const mergedAt = pr.mergedAt || t.result.at;
      if (pr.state === "merged" && inWeek(mergedAt)) merged.set(pr.url, { ...ref, at: mergedAt });
      else if (pr.state !== "closed" && pr.state !== "merged" && inWeek(pr.openedAt || t.result.at)) opened.set(pr.url, { ...ref, at: pr.openedAt || t.result.at });
    }
  }
  const newest = (x, y) => ms(y.at) - ms(x.at);
  return { merged: [...merged.values()].sort(newest), opened: [...opened.values()].sort(newest) };
}
const prText = (p) => (p.number && p.repo ? `${String(p.repo).split("/").pop()}#${p.number}` : prLabel(p.url));

/**
 * A week's numbers, what shipped, what waits on you, what slipped and where agent effort went, plus a first draft of
 * the review (PLAN-5: it leads with what shipped). Atlas's proposals nobody took up don't count as planned. Done counts
 * only what you confirmed; what looks done from its links (D8) is counted beside it. `closed(day)`, when given, says
 * how each day ended (Planner#dayInfo).
 */
export function weekSummary({ week, rows, idx, today, closed = null, now = Date.now() }) {
  const dates = [...Array(7)].map((_, i) => addDays(week, i));
  rows = rows.filter((r) => !atlasProposal(r));
  const chains = new Map();
  for (const r of rows) {
    const k = r.originId || r.id;
    if (!chains.has(k)) chains.set(k, []);
    chains.get(k).push(r);
  }
  const lastOf = (c) => c.reduce((a, b) => (b.day > a.day || (b.day === a.day && b.createdAt > a.createdAt) ? b : a));
  const all = [...chains.values()].map((c) => ({ last: lastOf(c), slips: Math.max(...c.map((r) => r.slips)), done: c.some((r) => r.status === "done") }));
  const done = all.filter((c) => c.done);
  const likely = all.filter((c) => !c.done && evidenceFor(c.last, idx).looksDone);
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
      const info = closed ? closed(d) : null;
      // How the day ended: "you" (Finish day) or "night" (it closed itself).
      const closedBy = info?.finishedAt ? info.finishedBy : null;
      return { date: d, label: WEEKDAYS[weekdayOf(d)].slice(0, 3), planned: dr.length, done: dr.filter((r) => r.status === "done").length, today: d === today, closedBy };
    })
    .filter((x) => !isWeekend(x.date) || x.planned || x.today);
  const effort = effortFor(new Set(dates), idx);
  const shipped = shippedIn(new Set(dates), idx);
  // What has waited on you for over 2 days (requests, and results that ask you something): this week's only, since an
  // earlier week's list would be today's, not that week's.
  const waiting = week === weekStart(today)
    ? (idx.model.review?.items || [])
      .filter((i) => (BLOCKING.has(i.type) || i.ask) && i.since && now - ms(i.since) > 2 * DAY_MS)
      .map((i) => ({ text: cut(plain(i.ask?.text || i.text || ""), 140), name: idx.agents.get(i.agentKey)?.name || i.title || "An agent", agentKey: i.agentKey, sessionId: i.sessionId ?? null, since: i.since, ask: !!i.ask }))
    : [];
  const goals = all
    .filter((c) => !c.done && c.last.status !== "dropped")
    .sort((a, b) => b.slips - a.slips || a.last.day.localeCompare(b.last.day))
    .slice(0, 3)
    .map((c) => cut(c.last.text, 160));
  const pct = all.length ? Math.round((done.length / all.length) * 100) : 0;
  const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const parts = [];
  parts.push(shipped.merged.length || shipped.opened.length
    ? `Shipped: ${shipped.merged.length ? `${count(shipped.merged.length, "PR")} merged (${shipped.merged.slice(0, 4).map(prText).join(", ")}${shipped.merged.length > 4 ? ", …" : ""})` : "no PR merged"}${shipped.opened.length ? `, and ${count(shipped.opened.length, "PR")} opened that ${shipped.opened.length === 1 ? "is" : "are"} still open` : ""}.`
    : "No PRs were merged or opened this week.");
  if (waiting.length) parts.push(`Waiting on you for over 2 days: ${waiting.slice(0, 3).map((w) => `${w.name} (“${cut(w.text, 60)}”)`).join(", ")}${waiting.length > 3 ? `, and ${waiting.length - 3} more` : ""}.`);
  parts.push(all.length ? `${done.length} of ${all.length} priorities done (${pct}%)${likely.length ? `, and ${likely.length} more look done` : ""}.` : "No priorities were planned this week.");
  if (slipped.length) parts.push(`${slipped.length === 1 ? "One item" : `${slipped.length} items`} slipped twice or more: ${slipped.slice(0, 3).map((s) => `“${s.text}”`).join(", ")}.`);
  if (blocked.length) parts.push(`${blocked.length === 1 ? "One item" : `${blocked.length} items`} couldn't be done: ${blocked.slice(0, 3).map((b) => `“${b.text}” (${b.reason.toLowerCase()})`).join(", ")}.`);
  if (effort.length) {
    const top = effort.slice(0, 3).map((e) => `${e.name} (${e.prs ? `${count(e.prs, "PR")}, ` : ""}${count(e.tasks, "task")})`);
    parts.push(`Most agent work: ${top.join(", ")}.`);
  }
  const selfClosed = days.filter((d) => d.closedBy === "night").length;
  if (selfClosed) parts.push(`${selfClosed === 1 ? "One day closed by itself" : `${selfClosed} days closed by themselves`} at night rather than with Finish day.`);
  return {
    start: week,
    end: dates[6],
    days,
    stats: {
      planned: all.length, done: done.length, pct, likely: likely.length,
      shipped: shipped.merged.length + shipped.opened.length, merged: shipped.merged.length, opened: shipped.opened.length,
      waiting: waiting.length, slipped: slipped.length, blocked: blocked.length,
    },
    shipped,
    waiting,
    likely: likely.map((c) => ({ id: c.last.id, text: c.last.text })),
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
   * @param {{ now?: () => number, name?: () => string }} [options]  `name` is what the user calls the planner (Atlas)
   */
  constructor(store, { now = () => Date.now(), name = () => "Atlas" } = {}) {
    this.store = store;
    this.now = now;
    this.name = name;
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
      CREATE TABLE IF NOT EXISTS planner_plans (
        day TEXT NOT NULL,
        rev INTEGER NOT NULL,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        summary TEXT,
        items_json TEXT NOT NULL,
        deferrals_json TEXT NOT NULL,
        in_reply_to TEXT,
        changes TEXT,
        ops_json TEXT,
        PRIMARY KEY (day, rev)
      );
      CREATE TABLE IF NOT EXISTS planner_directions (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        text TEXT NOT NULL,
        at INTEGER NOT NULL,
        rev INTEGER NOT NULL,
        message_id TEXT,
        applied_rev INTEGER
      );
      CREATE INDEX IF NOT EXISTS planner_directions_by_day ON planner_directions(day, at);
      CREATE TABLE IF NOT EXISTS planner_triggers (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        day TEXT NOT NULL,
        at INTEGER NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        message_id TEXT,
        answered_at INTEGER
      );
    `);
    // Columns added with Atlas, and with the day running itself (0.8); ALTER fails harmlessly when they're there already.
    for (const sql of [
      "ALTER TABLE planner_priorities ADD COLUMN why TEXT",
      "ALTER TABLE planner_priorities ADD COLUMN origin TEXT",
      "ALTER TABLE planner_priorities ADD COLUMN user_json TEXT",
      "ALTER TABLE planner_days ADD COLUMN day_json TEXT",
      "ALTER TABLE planner_days ADD COLUMN removed_json TEXT",
      "ALTER TABLE planner_days ADD COLUMN kept_json TEXT",
      "ALTER TABLE planner_days ADD COLUMN reordered_at INTEGER",
      "ALTER TABLE planner_triggers ADD COLUMN answer TEXT",
      "ALTER TABLE planner_priorities ADD COLUMN since_day TEXT",
      "ALTER TABLE planner_priorities ADD COLUMN mark_json TEXT",
      "ALTER TABLE planner_priorities ADD COLUMN cleared_week TEXT",
      "ALTER TABLE planner_days ADD COLUMN started_by TEXT",
      "ALTER TABLE planner_days ADD COLUMN confirmed_at INTEGER",
      "ALTER TABLE planner_days ADD COLUMN finished_by TEXT",
      "ALTER TABLE planner_days ADD COLUMN record_md TEXT",
      "ALTER TABLE planner_plans ADD COLUMN marks_json TEXT",
      "ALTER TABLE planner_plans ADD COLUMN basis TEXT",
    ]) {
      try {
        db.exec(sql);
      } catch {}
    }
    store.finishMigration?.();
    // A copy carries its chain's first planning time (planned_at; see evidenceFor).
    const PLANNED = "(SELECT o.created_at FROM planner_priorities o WHERE o.id = p.origin_id) AS planned_at";
    this.q = {
      byDay: db.prepare(`SELECT p.*, ${PLANNED} FROM planner_priorities p WHERE p.day = ? ORDER BY p.pos, p.created_at`),
      range: db.prepare(`SELECT p.*, ${PLANNED} FROM planner_priorities p WHERE p.day >= ? AND p.day <= ? ORDER BY p.day, p.pos, p.created_at`),
      get: db.prepare(`SELECT p.*, ${PLANNED} FROM planner_priorities p WHERE p.id = ?`),
      // Everything earlier days left open or pushed (to this day or before) that nobody kept, dropped or cleared, less
      // Atlas's untouched proposals (see atlasProposal), which never carry over.
      carry: db.prepare(`SELECT * FROM planner_priorities WHERE day < ? AND carry IS NULL
        AND (status IN ('open', 'blocked') OR (status = 'pushed' AND pushed_to <= ?))
        AND NOT (origin = 'atlas' AND carried_from IS NULL AND status = 'open' AND user_json IS NULL) ORDER BY day, pos`),
      cleared: db.prepare("SELECT * FROM planner_priorities WHERE carry = 'cleared' AND cleared_week = ? ORDER BY day, pos"),
      unclear: db.prepare("UPDATE planner_priorities SET carry = NULL, cleared_week = NULL WHERE carry = 'cleared' AND cleared_week = ?"),
      dayStats: db.prepare("SELECT COUNT(*) AS n, MIN(created_at) AS first FROM planner_priorities WHERE day = ?"),
      openDays: db.prepare(`SELECT day FROM planner_priorities WHERE day >= ? AND day <= ? GROUP BY day
        EXCEPT SELECT day FROM planner_days WHERE finished_at IS NOT NULL`),
      put: db.prepare(`INSERT INTO planner_priorities (id, day, pos, text, status, mine, links_json, suggestions_json, dismissed_json,
          cant_json, pushed_to, carry, carried_from, origin_id, slips, created_at, updated_at, status_at, matched_at, why, origin, user_json,
          since_day, mark_json, cleared_week)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET day = excluded.day, pos = excluded.pos, text = excluded.text, status = excluded.status,
          mine = excluded.mine, links_json = excluded.links_json, suggestions_json = excluded.suggestions_json,
          dismissed_json = excluded.dismissed_json, cant_json = excluded.cant_json, pushed_to = excluded.pushed_to,
          carry = excluded.carry, carried_from = excluded.carried_from, origin_id = excluded.origin_id, slips = excluded.slips,
          updated_at = excluded.updated_at, status_at = excluded.status_at, matched_at = excluded.matched_at, why = excluded.why,
          origin = excluded.origin, user_json = excluded.user_json, since_day = excluded.since_day, mark_json = excluded.mark_json,
          cleared_week = excluded.cleared_week`),
      del: db.prepare("DELETE FROM planner_priorities WHERE id = ?"),
      getDay: db.prepare("SELECT * FROM planner_days WHERE day = ?"),
      putDay: db.prepare(`INSERT INTO planner_days (day, started_at, finished_at, muted, diary_md, diary_at, draft_md, draft_at,
          day_json, removed_json, kept_json, reordered_at, started_by, confirmed_at, finished_by, record_md)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET started_at = excluded.started_at, finished_at = excluded.finished_at, muted = excluded.muted,
          diary_md = excluded.diary_md, diary_at = excluded.diary_at, draft_md = excluded.draft_md, draft_at = excluded.draft_at,
          day_json = excluded.day_json, removed_json = excluded.removed_json, kept_json = excluded.kept_json,
          reordered_at = excluded.reordered_at, started_by = excluded.started_by, confirmed_at = excluded.confirmed_at,
          finished_by = excluded.finished_by, record_md = excluded.record_md`),
      getWeek: db.prepare("SELECT * FROM planner_weeks WHERE week = ?"),
      putWeek: db.prepare(`INSERT INTO planner_weeks (week, review_md, review_at, goals_json, draft_md, draft_goals_json, draft_at, accepted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(week) DO UPDATE SET review_md = excluded.review_md, review_at = excluded.review_at, goals_json = excluded.goals_json,
          draft_md = excluded.draft_md, draft_goals_json = excluded.draft_goals_json, draft_at = excluded.draft_at, accepted_at = excluded.accepted_at`),
      fired: db.prepare("SELECT key FROM planner_nudges WHERE at >= ?"),
      addNudge: db.prepare("INSERT OR IGNORE INTO planner_nudges (key, kind, day, title, body, link, at, shown) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
      lastNudge: db.prepare("SELECT key, at FROM planner_nudges WHERE kind = ? ORDER BY at DESC LIMIT 1"),
      nudge: db.prepare("SELECT * FROM planner_nudges WHERE key = ?"),
      nudgeError: db.prepare("UPDATE planner_nudges SET error = ? WHERE key = ?"),
      recentNudges: db.prepare("SELECT * FROM planner_nudges WHERE day = ? AND shown = 1 ORDER BY at DESC LIMIT 20"),
      readNudges: db.prepare("UPDATE planner_nudges SET read_at = ? WHERE day = ? AND shown = 1 AND read_at IS NULL"),
      pruneNudges: db.prepare("DELETE FROM planner_nudges WHERE at < ?"),
      plans: db.prepare("SELECT * FROM planner_plans WHERE day = ? ORDER BY rev"),
      plan: db.prepare("SELECT * FROM planner_plans WHERE day = ? AND rev = ?"),
      addPlan: db.prepare(`INSERT INTO planner_plans (day, rev, at, kind, state, summary, items_json, deferrals_json, in_reply_to, changes, ops_json, marks_json, basis)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      setPlan: db.prepare("UPDATE planner_plans SET state = ?, ops_json = COALESCE(?, ops_json) WHERE day = ? AND rev = ?"),
      supersede: db.prepare("UPDATE planner_plans SET state = 'superseded' WHERE day = ? AND state = 'pending'"),
      directions: db.prepare("SELECT * FROM planner_directions WHERE day = ? ORDER BY at"),
      direction: db.prepare("SELECT * FROM planner_directions WHERE id = ?"),
      addDirection: db.prepare("INSERT INTO planner_directions (id, day, text, at, rev, message_id) VALUES (?, ?, ?, ?, ?, ?)"),
      answerDirection: db.prepare("UPDATE planner_directions SET applied_rev = ? WHERE id = ? AND applied_rev IS NULL"),
      triggerKeys: db.prepare("SELECT key, status, reason FROM planner_triggers WHERE at >= ?"),
      // A missed job (Atlas couldn't take it) or a waiting one (its condition didn't hold yet, with the reason) can still
      // be sent or skipped later; sent and skipped ones are final.
      addTrigger: db.prepare(`INSERT INTO planner_triggers (key, kind, day, at, status, reason, message_id) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET at = excluded.at, status = excluded.status, reason = excluded.reason, message_id = excluded.message_id
        WHERE planner_triggers.status IN ('missed', 'waiting')`),
      recentTriggers: db.prepare("SELECT * FROM planner_triggers ORDER BY at DESC LIMIT ?"),
      trigger: db.prepare("SELECT * FROM planner_triggers WHERE key = ?"),
      sentJobs: db.prepare("SELECT * FROM planner_triggers WHERE day = ? AND status = 'sent' AND kind IN ('plan', 'midday', 'diary', 'weekly')"),
      curateStats: db.prepare("SELECT COUNT(*) AS n, MAX(at) AS last FROM planner_triggers WHERE day = ? AND kind = 'curate' AND status = 'sent'"),
      reopenTrigger: db.prepare("UPDATE planner_triggers SET status = 'missed', reason = ?, at = ? WHERE key = ? AND status = 'sent'"),
      answerTrigger: db.prepare("UPDATE planner_triggers SET answered_at = ?, answer = ? WHERE key = ? AND answered_at IS NULL"),
      pruneTriggers: db.prepare("DELETE FROM planner_triggers WHERE at < ?"),
    };
    this.q.pruneNudges.run(this.now() - 60 * DAY_MS);
    this.q.pruneTriggers.run(this.now() - 30 * DAY_MS);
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
      p.why ?? null, p.origin || "you", userJson(p),
      p.sinceDay ?? null, p.mark ? JSON.stringify(p.mark) : null, p.clearedWeek ?? null,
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
    // The user decided it themselves now: Atlas's mark no longer describes it.
    p.mark = null;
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
      why: extra.why ?? null,
      origin: extra.origin || "you",
      userSet: new Set(),
      inherited: new Set(extra.inherited || []),
      status: "open",
      mine: !!extra.mine,
      links: extra.links || [],
      suggestions: extra.suggestions || [],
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
      matchedAt: extra.matchedAt ?? null,
      sinceDay: extra.sinceDay ?? null,
      mark: null,
      clearedWeek: null,
    };
    this._write(p);
    this._changed();
    return p;
  }
  update(id, patch) {
    const p = this.need(id);
    if ("text" in patch) {
      p.text = cleanText(patch.text);
      p.userSet.add("text");
    }
    if ("mine" in patch) {
      if (typeof patch.mine !== "boolean") bad("mine must be true or false");
      p.mine = patch.mine;
      p.userSet.add("mine");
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
    p.userSet.add("links");
    return this._save(p);
  }
  unlink(id, link) {
    const p = this.need(id);
    const key = linkKey(link);
    p.links = p.links.filter((l) => linkKey(l) !== key);
    p.userSet.add("links");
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
    // Tomorrow, next week, or a day (Atlas's deferrals may name one).
    const target = isDate(to) ? to : pushTarget(this._base(p), to);
    if (target <= this.today()) bad("push it to a later day");
    this._status(p, "pushed", { pushedTo: target });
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
    const p = this.need(id);
    this.q.del.run(id);
    // Atlas must not propose it again today.
    const info = this.dayInfo(p.day);
    this._setDay(p.day, { removed: [...info.removed, { id: p.id, key: titleKey(p.text) }].slice(-60) });
    this._changed();
  }
  /** A carried-over copy is gone: its original waits as a carry-over again. */
  _uncarry(fromId) {
    const o = this.get(fromId);
    if (!o || o.carry !== "kept") return;
    o.carry = null;
    if (o.status !== "pushed") o.pushedTo = null;
    this._write(o);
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
    // From now on Atlas keeps the user's order.
    this._setDay(day, { reorderedAt: this.now() });
  }

  // ----- carry-overs and the Backlog -----

  /**
   * What earlier days left open, or pushed to this day or before, that nobody kept, dropped or cleared yet, split by
   * age: `waiting` is offered on the day; `backlog` holds what nobody touched for BACKLOG_WORKDAYS whole workdays. Atlas's
   * own proposals the user never touched are in neither.
   */
  leftovers(day) {
    const waiting = [];
    const backlog = [];
    for (const p of this.q.carry.all(day, day).map(fromRow)) {
      if (atlasProposal(p)) continue;
      (workdaysBetween(refDay(p), day) >= BACKLOG_WORKDAYS ? backlog : waiting).push(p);
    }
    return { waiting, backlog };
  }
  carryovers(day) {
    return this.leftovers(day).waiting;
  }
  backlog(day) {
    return this.leftovers(day).backlog;
  }
  /** Whether a row can still be carried into `day`: a leftover (waiting or in the Backlog), or one a review cleared. */
  _carriable(p, day) {
    if (p.day >= day || !(p.carry === null || p.carry === "cleared") || atlasProposal(p)) return false;
    return p.status === "open" || p.status === "blocked" || (p.status === "pushed" && p.pushedTo <= day);
  }
  /**
   * Carries an earlier item into `day` as a new copy, counting a slip. The user's keep (origin "you") is a fresh
   * commitment; a copy the hub or Atlas carries in keeps its chain's last-touched day, so untouched items still reach
   * the Backlog however often they're carried. What the user set by hand on it goes with it: their wording, which
   * Atlas's `text` doesn't replace, and "mine".
   */
  keep(id, day, { origin = "you", text, why } = {}) {
    const p = this.need(id);
    if (!this._carriable(p, day)) throw new PlannerError(409, "That item isn't waiting to be carried over.");
    const held = HELD.filter((k) => userHas(p, k));
    const copy = this.add(day, held.includes("text") ? p.text : text || p.text, {
      mine: p.mine, links: p.links, dismissed: p.dismissed, carriedFrom: p.id, originId: p.originId || p.id, slips: p.slips + 1, origin, why,
      sinceDay: origin === "you" ? null : refDay(p), inherited: held,
    });
    if (p.status === "open") {
      // The user's keep moves the original on, and so does carrying a day's item into a later one while that day is
      // still on. A copy the hub or Atlas carries in from a day that's over leaves the original open, so withdrawing the
      // copy later puts it back exactly as it was.
      if (origin === "you" || p.day >= this.today()) {
        p.status = "pushed";
        p.statusAt = this.now();
      }
      p.pushedTo = day;
    }
    p.carry = "kept";
    p.clearedWeek = null;
    this._save(p, false);
    return copy;
  }
  discard(id, day) {
    const p = this.need(id);
    if (!this._carriable(p, day)) throw new PlannerError(409, "That item isn't waiting to be carried over.");
    if (p.status === "open") {
      p.status = "dropped";
      p.statusAt = this.now();
    }
    p.carry = "dropped";
    p.clearedWeek = null;
    return this._save(p, false);
  }
  /** The weekly review clears the Backlog: its items leave every list, marked with the week. Nothing is deleted. */
  clearBacklog(week, day = this.today()) {
    const items = this.backlog(day);
    for (const p of items) {
      p.carry = "cleared";
      p.clearedWeek = week;
      this._write(p);
    }
    if (items.length) this._changed();
    return items.length;
  }
  /** What a week's review cleared from the Backlog; each can still be brought back. */
  clearedIn(week) {
    return this.q.cleared.all(week).map(fromRow);
  }

  // ----- days -----

  dayInfo(day) {
    const r = this.q.getDay.get(day);
    // Before 0.8 only the user started or finished a day; those rows carry no "by".
    let startedAt = r?.started_at ?? null;
    let startedBy = r?.started_by ?? (startedAt ? "you" : null);
    if (!startedAt) {
      startedAt = this._clockStart(day);
      if (startedAt) startedBy = "clock";
    }
    return {
      day,
      // When the day started: the user's "Keep this plan", or plan_at once the day had a plan (D4).
      startedAt,
      startedBy,
      // When the user kept the plan themselves, if they did.
      confirmedAt: r?.confirmed_at ?? (r?.started_at && !r?.started_by ? r.started_at : null),
      finishedAt: r?.finished_at ?? null,
      // "you" (Finish day) or "night" (it closed itself).
      finishedBy: r?.finished_by ?? (r?.finished_at ? "you" : null),
      muted: !!r?.muted,
      diaryMd: r?.diary_md ?? null,
      diaryAt: r?.diary_at ?? null,
      draftMd: r?.draft_md ?? null,
      draftAt: r?.draft_at ?? null,
      // The hub's diary draft, kept as the record when the day closed itself without one from the user or Atlas.
      recordMd: r?.record_md ?? null,
      // Atlas's "your day" block (as sent, and without the meetings the user leaves out), what the user removed from
      // its plans, the deferrals they chose to keep, and when they last reordered (after which Atlas keeps their order).
      dayBlockSent: parse(r?.day_json, null),
      dayBlock: withoutLeftOut(parse(r?.day_json, null), this.settings().leave_out_meetings),
      removed: parse(r?.removed_json, []),
      kept: parse(r?.kept_json, []),
      reorderedAt: r?.reordered_at ?? null,
    };
  }
  /** plan_at, or when the day's first item came if later, once the day has items and that time has come; else null. */
  _clockStart(day) {
    const at = timeOn(day, this.settings().plan_at);
    if (this.now() < at) return null;
    const { n, first } = this.q.dayStats.get(day);
    return n ? Math.max(at, first || at) : null;
  }
  _setDay(day, patch) {
    const d = { ...this.dayInfo(day), ...patch };
    // The block is kept as Atlas sent it, so changing which meetings are left out applies to earlier days too.
    const block = "dayBlock" in patch ? patch.dayBlock : d.dayBlockSent;
    this.q.putDay.run(day, d.startedAt, d.finishedAt, d.muted ? 1 : 0, d.diaryMd, d.diaryAt, d.draftMd, d.draftAt,
      block ? JSON.stringify(block) : null, d.removed.length ? JSON.stringify(d.removed) : null,
      d.kept.length ? JSON.stringify(d.kept) : null, d.reorderedAt ?? null, d.startedAt ? d.startedBy ?? "you" : null,
      d.confirmedAt ?? null, d.finishedAt ? d.finishedBy ?? "you" : d.finishedBy === "reopened" ? "reopened" : null, d.recordMd ?? null);
    this._changed();
    return d;
  }
  setDayBlock(day, block) {
    return this._setDay(day, { dayBlock: cleanDayBlock(block) });
  }
  /** "Keep this plan": the user confirms the day's plan. It starts the day if the clock hasn't yet; it never gates. */
  start(day) {
    const d = this.dayInfo(day);
    if (d.confirmedAt) return d;
    const now = this.now();
    return this._setDay(day, { startedAt: d.startedAt ?? now, startedBy: d.startedBy ?? "you", confirmedAt: now });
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
    // What was already carried on to another day is settled there.
    for (const p of this.list(day).filter((x) => (x.status === "open" || x.status === "blocked") && x.carry !== "kept")) {
      const to = choice.get(p.id) || "tomorrow";
      if (to === "drop") this._status(p, "dropped");
      else this._status(p, "pushed", { pushedTo: pushTarget(day, to), cant: p.status === "blocked" ? p.cant : null });
      p.updatedAt = Math.max(this.now(), p.createdAt + 1);
      this._write(p);
      moved[to] += 1;
    }
    this._setDay(day, { finishedAt: this.now(), finishedBy: "you" });
    return moved;
  }
  reopenDay(day) {
    // Reopened by the user: it doesn't close itself again.
    return this._setDay(day, { finishedAt: null, finishedBy: "reopened" });
  }
  /**
   * Days nobody finished close themselves at night (from QUIET_FROM; earlier days on the hub's next tick), labelled
   * "night" so the retro can tell them from the user's own. Nothing on the list moves: what's open waits as a leftover.
   * Without a diary from the user or Atlas, the hub's draft becomes the day's record, while the hub still holds that
   * day's activity (the last three days). Looks back two weeks. Returns the days it closed.
   */
  closeDays(model) {
    const now = this.now();
    const today = localDate(now);
    const last = now >= timeOn(today, QUIET_FROM) ? today : addDays(today, -1);
    const closed = [];
    let idx = null;
    for (const { day } of this.q.openDays.all(addDays(today, -14), last)) {
      const info = this.dayInfo(day);
      if (info.finishedAt || !info.startedAt || info.finishedBy === "reopened") continue;
      let record = null;
      if (!info.diaryMd && !info.draftMd && day >= addDays(today, -3)) {
        idx ??= indexModel(model);
        record = diaryMarkdown({ day, rows: this.list(day), idx, today });
      }
      this._setDay(day, { finishedAt: Math.min(now, timeOn(day, QUIET_FROM)), finishedBy: "night", recordMd: record });
      closed.push(day);
    }
    return closed;
  }

  // ----- the day's plan: Atlas's revisions and the hub's fallback -----

  plans(day) {
    return this.q.plans.all(day).map(planFromRow);
  }
  /** The latest applied revision of a day's plan (Atlas's or the hub's fallback), or 0 when there's none. */
  currentRevision(day) {
    let cur = 0;
    for (const p of this.plans(day)) if (p.state === "applied") cur = p.rev;
    return cur;
  }
  /** Atlas's revisions of a day (any state): everything but the hub's fallback. */
  atlasRevisions(day) {
    return this.plans(day).filter((p) => p.kind !== "fallback");
  }
  /**
   * The hub's fallback is still as the hub wrote it, so Atlas's first draft may replace it: Atlas hasn't written yet,
   * the user didn't keep the plan, reorder after it, remove one of its items, or change any of them.
   */
  fallbackUntouched(day) {
    const plans = this.plans(day);
    const fb = plans.find((p) => p.kind === "fallback");
    if (!fb || fb.state !== "applied" || plans.some((p) => p.kind !== "fallback")) return false;
    const info = this.dayInfo(day);
    if (info.confirmedAt || (info.reorderedAt && info.reorderedAt >= fb.at)) return false;
    const created = new Set(fb.ops?.created || []);
    if (info.removed.some((r) => created.has(r.id))) return false;
    return this.list(day).filter((r) => r.origin === "hub").every(untouched);
  }
  /**
   * Stores a revision of the day's plan from Atlas (validated by the server). `base` is the revision it was written
   * against; anything else is a conflict. It applies at once (D7) before the day starts, when it's Atlas's first and
   * replaces the hub's untouched fallback, or when it's Atlas's first revision within 30 minutes of the user's own
   * message to it (`promptAt`, or the direction it answers); otherwise it waits for the user's Apply. Older pending
   * revisions are superseded. `draft.marks` ({ priorityId, status: "done" | "dropped" }) change those items' status
   * softly when it applies: labelled, undoable, never a delete.
   */
  saveDraft(day, draft, { base, kind = null, inReplyTo = null, promptAt = 0 } = {}) {
    if (!isDate(day)) bad("date must be a day like 2026-11-24");
    const current = this.currentRevision(day);
    if (base !== current) {
      throw new PlannerError(409, `The plan for ${day} is at revision ${current}, not ${base}. Read the context again and write against revision ${current}.`);
    }
    let prompted = Number(promptAt) || 0;
    if (inReplyTo) {
      const d = this.q.direction.get(inReplyTo);
      if (!d || d.day !== day) throw new PlannerError(404, "in_reply_to isn't one of that day's directions");
      prompted = d.at;
    }
    const now = this.now();
    const plans = this.plans(day);
    const atlasRevs = plans.filter((p) => p.kind !== "fallback");
    const afterPrompt = prompted > 0 && prompted <= now && now - prompted <= CHAT_APPLY_MS && !atlasRevs.some((p) => p.at >= prompted);
    const basis = this._applyBasis(day, prompted, atlasRevs);
    const k = inReplyTo ? "reply" : kind === "midday" ? "midday" : !atlasRevs.length ? "draft" : afterPrompt ? "chat" : "update";
    const rev = Math.max(0, ...plans.map((p) => p.rev)) + 1;
    const marks = (draft.marks || []).map((m) => ({ priorityId: m.priorityId, status: m.status }));
    this.q.supersede.run(day);
    const ops = basis ? this._applyItems(day, draft.items, (draft.deferrals || []).map((d) => d.priorityId), { rev, marks, from: markSource(k, basis) }) : null;
    this.q.addPlan.run(day, rev, now, k, basis ? "applied" : "pending", draft.summary ?? null, JSON.stringify(draft.items),
      JSON.stringify(draft.deferrals || []), inReplyTo, draft.changes ?? null, ops ? JSON.stringify(ops) : null, JSON.stringify(marks), basis);
    if (draft.dayBlock !== undefined) this._setDay(day, { dayBlock: draft.dayBlock });
    if (inReplyTo) this.q.answerDirection.run(rev, inReplyTo);
    this._changed();
    return { rev, state: basis ? "applied" : "pending", kind: k, basis };
  }
  /** The user applies a revision that waited for them. */
  applyPending(day, rev) {
    const row = this.q.plan.get(day, rev);
    if (!row || row.state !== "pending") throw new PlannerError(409, "That revision isn't waiting to be applied.");
    const p = planFromRow(row);
    const ops = this._applyItems(day, p.items, p.deferrals.map((d) => d.priorityId), { rev, marks: p.marks, from: markSource(p.kind, null) });
    this.q.setPlan.run("applied", JSON.stringify(ops), day, rev);
    this._changed();
  }
  dismissPending(day, rev) {
    const p = this.q.plan.get(day, rev);
    if (!p || p.state !== "pending") throw new PlannerError(409, "That revision isn't waiting to be applied.");
    this.q.setPlan.run("dismissed", null, day, rev);
    this._changed();
  }
  /** Undoes the latest applied revision: the plan goes back to the one before. What the user did since stays. */
  undo(day, rev) {
    const latest = this.plans(day).filter((p) => p.state === "applied").pop();
    if (!latest || latest.rev !== rev) throw new PlannerError(409, "Only the latest change to the plan can be undone.");
    if (latest.ops) this._revert(day, latest.ops);
    this.q.setPlan.run("undone", null, day, rev);
    this._changed();
  }
  /** Undoes one of Atlas's done or dropped marks: the item is back as it was. */
  unmark(id) {
    const p = this.need(id);
    if (!p.mark) throw new PlannerError(409, "Atlas didn't mark that item.");
    if (p.carry === "kept") throw new PlannerError(409, `It was carried over to ${p.pushedTo}; change it there.`);
    p.status = p.mark.prev || "open";
    p.statusAt = this.now();
    p.cant = p.mark.cant ?? null;
    p.mark = null;
    return this._save(p);
  }
  /**
   * The hub's fallback plan (D5, D6): on a weekday from plan_at until the wrap-up, when the day has no plan revision
   * at all and the user hasn't kept a plan of their own, it carries in up to MAX_PICKS waiting leftovers, ranked by an
   * agent of theirs waiting on the user, slips, then age. Unless the user reordered the day, what waits on them leads,
   * then their own items, the picks, and what agents added. Stored as revision 1 (kind "fallback"), so Atlas's first
   * draft writes against it and replaces it while nobody has touched it. Returns { rev, picks } or null.
   */
  ensureFallback(model) {
    const now = this.now();
    const day = localDate(now);
    const s = this.settings();
    if (isWeekend(day) || now < timeOn(day, s.plan_at) || now >= timeOn(day, s.wrapup_at)) return null;
    const info = this.dayInfo(day);
    if (this.plans(day).length || info.confirmedAt || info.finishedAt) return null;
    const idx = indexModel(model);
    const waits = (p) => p.links.some((l) => (l.agent_key ? idx.needsByAgent.get(l.agent_key) : idx.needsByTask.get(l.task_id))?.length) ? 1 : 0;
    const picks = this.carryovers(day)
      .map((p) => ({ p, waits: waits(p), ref: refDay(p) }))
      .sort((a, b) => b.waits - a.waits || b.p.slips - a.p.slips || a.ref.localeCompare(b.ref) || a.p.day.localeCompare(b.p.day) || a.p.pos - b.p.pos)
      .slice(0, MAX_PICKS)
      .map((x) => x.p);
    const rows = this.list(day);
    const ops = { created: [], deleted: [], updated: [], marked: [], order: rows.map((r) => [r.id, r.pos]) };
    const copies = picks.map((p) => {
      const copy = this.keep(p.id, day, { origin: "hub" });
      ops.created.push(copy.id);
      return copy;
    });
    if (!info.reorderedAt) {
      const lead = (r) => (waits(r) ? 0 : r.origin === "you" ? 1 : 2);
      const before = rows.filter((r) => lead(r) < 2).sort((a, b) => lead(a) - lead(b) || a.pos - b.pos);
      const after = rows.filter((r) => lead(r) === 2);
      [...before, ...copies, ...after].forEach((r, i) => {
        if (r.pos !== i + 1) {
          r.pos = i + 1;
          this._write(r);
        }
      });
    }
    const n = copies.length;
    const summary = n ? `The hub's plan: ${n === 1 ? "1 item" : `${n} items`} from earlier days, picked by what waits on you, slips and age.`
      : "The hub's plan: nothing from earlier days to pick.";
    this.q.addPlan.run(day, 1, now, "fallback", "applied", summary, JSON.stringify(this.list(day).map((r) => ({ id: r.id, title: r.text }))),
      "[]", null, null, JSON.stringify(ops), "[]", "fallback");
    this._changed();
    return { rev: 1, picks: n };
  }
  /** What the hub does on its own each tick: the fallback plan when it's due, and closing days nobody finished. */
  tick(model) {
    return { fallback: this.ensureFallback(model), closed: this.closeDays(model) };
  }
  /** "Keep" on one of Atlas's deferrals: it isn't suggested again today. */
  keepDeferred(day, priorityId) {
    const info = this.dayInfo(day);
    return this._setDay(day, { kept: [...new Set([...info.kept, priorityId])].slice(-60) });
  }

  /**
   * Applies Atlas's items to the day's list. Items naming an existing priority update it, ones naming a carry-over carry
   * it in, the rest are added. What the user changed by hand stays (their wording, "mine", links, order), what they
   * removed isn't added back, and untouched proposals of Atlas's or picks of the hub's that it no longer lists are
   * withdrawn, unless it suggests deferring them (`keep`): those stay until the user moves them. Then its marks: open
   * or flagged items it says are done or dropped change status, labelled with where the mark came from (`from`: the
   * user's chat or Atlas) and undoable one by one. Returns what it did, for undo.
   */
  _applyItems(day, items, keep = [], { rev = null, marks = [], from = "atlas" } = {}) {
    const now = this.now();
    const info = this.dayInfo(day);
    const removedIds = new Set(info.removed.map((x) => x.id));
    const removedKeys = new Set(info.removed.map((x) => x.key));
    const rows = this.list(day);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const lo = this.leftovers(day);
    const carry = new Set([...lo.waiting, ...lo.backlog].map((c) => c.id));
    const ops = { created: [], deleted: [], updated: [], marked: [], order: rows.map((r) => [r.id, r.pos]) };
    const order = [];
    for (const item of items) {
      if ((item.id && removedIds.has(item.id)) || removedKeys.has(titleKey(item.title))) continue;
      let row = item.id ? byId.get(item.id) : null;
      if (row) {
        ops.updated.push({ id: row.id, text: row.text, why: row.why, mine: row.mine, suggestions: row.suggestions });
        if (!userHas(row, "text")) row.text = item.title;
        row.why = item.why ?? null;
      } else if (item.id && carry.has(item.id)) {
        row = this.keep(item.id, day, { origin: "atlas", text: item.title, why: item.why ?? null });
        carry.delete(item.id);
        ops.created.push(row.id);
      } else {
        if (rows.length + ops.created.length >= MAX_PER_DAY) break;
        row = this.add(day, item.title, { origin: "atlas", why: item.why ?? null });
        ops.created.push(row.id);
      }
      if (!userHas(row, "mine") && !row.links.length) row.mine = item.owner === "you";
      row.suggestions = atlasSuggestions(row, item);
      row.matchedAt = now;
      this._write(row);
      byId.set(row.id, row);
      order.push(row.id);
    }
    const listed = new Set(order);
    const deferred = new Set(keep);
    // An item the revision marks done or dropped stays to be marked, even if the revision doesn't list it.
    const toMark = new Set(marks.map((m) => m.priorityId));
    for (const r of rows) {
      if (listed.has(r.id) || deferred.has(r.id) || toMark.has(r.id) || !["atlas", "hub"].includes(r.origin) || !untouched(r)) continue;
      ops.deleted.push({ ...r, userSet: [...r.userSet], inherited: [...r.inherited] });
      this.q.del.run(r.id);
      if (r.carriedFrom) this._uncarry(r.carriedFrom);
    }
    for (const m of marks) {
      const r = this.get(m.priorityId);
      if (!r || r.day !== day || !["open", "blocked"].includes(r.status) || r.carry === "kept") continue;
      ops.marked.push({ id: r.id, status: r.status, statusAt: r.statusAt, cant: r.cant, mark: r.mark });
      r.mark = { status: m.status, prev: r.status, cant: r.cant, rev, from, at: now };
      r.status = m.status;
      r.statusAt = now;
      r.cant = null;
      this._write(r);
    }
    if (!info.reorderedAt) {
      const rest = this.list(day).map((r) => r.id).filter((id) => !listed.has(id));
      [...order, ...rest].forEach((id, i) => {
        const r = this.get(id);
        if (r && r.pos !== i + 1) {
          r.pos = i + 1;
          this._write(r);
        }
      });
    }
    return ops;
  }
  _revert(day, ops) {
    for (const m of ops.marked || []) {
      const r = this.get(m.id);
      // Only while the mark still stands: what the user decided since stays.
      if (!r || !r.mark) continue;
      r.status = m.status;
      r.statusAt = m.statusAt ?? null;
      r.cant = m.cant ?? null;
      r.mark = m.mark ?? null;
      this._write(r);
    }
    for (const u of ops.updated || []) {
      const r = this.get(u.id);
      if (!r) continue;
      if (!userHas(r, "text")) r.text = u.text;
      r.why = u.why;
      if (!userHas(r, "mine") && !r.links.length) r.mine = u.mine;
      r.suggestions = u.suggestions;
      this._write(r);
    }
    for (const id of ops.created || []) {
      const r = this.get(id);
      if (!r || !untouched(r)) continue;
      this.q.del.run(id);
      if (r.carriedFrom) this._uncarry(r.carriedFrom);
    }
    for (const s of ops.deleted || []) {
      if (this.get(s.id)) continue;
      this._write({ ...s, userSet: new Set(s.userSet || []), inherited: new Set(s.inherited || []) });
      const o = s.carriedFrom ? this.get(s.carriedFrom) : null;
      if (o && !o.carry) {
        o.carry = "kept";
        o.pushedTo = o.pushedTo || s.day;
        this._write(o);
      }
    }
    if (!this.dayInfo(day).reorderedAt) {
      for (const [id, pos] of ops.order || []) {
        const r = this.get(id);
        if (r && r.pos !== pos) {
          r.pos = pos;
          this._write(r);
        }
      }
    }
  }

  // ----- the user's directions to Atlas -----

  addDirection(day, { id, text, messageId }) {
    this.q.addDirection.run(id, day, text, this.now(), this.currentRevision(day), messageId ?? null);
    this._changed();
    return this.directionsView(day).find((d) => d.id === id);
  }
  direction(id) {
    return this.q.direction.get(id) ?? null;
  }
  /** Each direction and how far it got: queued, sent (Atlas's sidecar took it), delivered, answered (a revision answered it: applied, or waiting for the user's Apply), failed. */
  directionsView(day) {
    return this.q.directions.all(day).map((d) => {
      const m = d.message_id ? this.store.getMessage(d.message_id) : null;
      const answer = d.applied_rev ? this.q.plan.get(d.day, d.applied_rev) : null;
      const status = answer ? (answer.state === "pending" ? "waiting" : "applied")
        : !m ? "failed"
        : m.status === "pending" ? "queued"
        : ["claimed", "accepted", "unconfirmed"].includes(m.status) ? "sent"
        : m.status === "delivered" ? "delivered"
        : "failed";
      return {
        id: d.id,
        text: d.text,
        at: iso(d.at),
        revision: d.rev,
        appliedRevision: d.applied_rev ?? null,
        status,
        error: status === "failed" ? m?.error || (m ? `message ${m.status}` : "not sent") : null,
      };
    });
  }

  // ----- Atlas's schedule -----

  recordTrigger(t, status, reason = null, messageId = null) {
    this.q.addTrigger.run(t.key, t.kind, t.day, this.now(), status, reason, messageId);
    this._changed();
  }
  trigger(key) {
    const r = this.q.trigger.get(key);
    return r ? triggerFromRow(r) : null;
  }
  /** A day's daily jobs that went out (the plan, midday, diary and weekly ones), to see whether Atlas got them. */
  sentJobs(day) {
    return this.q.sentJobs.all(day).map(triggerFromRow);
  }
  /** A job whose message never reached Atlas (it expired unclaimed) counts as missed again, so it can still go out. */
  reopenTrigger(key, reason) {
    if (this.q.reopenTrigger.run(reason, this.now(), key).changes) this._changed();
  }
  /** Atlas reported back on a check (its shell call reached the hub), with what it found, such as a meeting count. */
  answerTrigger(key, answer = null) {
    this.q.answerTrigger.run(this.now(), answer, key);
    this._changed();
  }
  triggers(limit = 12) {
    return this.q.recentTriggers.all(limit).map(triggerFromRow);
  }
  /**
   * Atlas's scheduled jobs that are due now and haven't run: today's plan draft from atlas_plan_at, the midday re-plan
   * and the diary draft half an hour before the check-in and the wrap-up, the weekly review half an hour before its
   * time, and a curation pass every curate_every minutes in working hours when anything changed since the last
   * overlay. Weekdays only (the weekly review keeps its day), never at night.
   *
   * Each job goes out at most once. One that Atlas couldn't take (recorded as missed: it wasn't running, say) stays
   * due while its window is open, so it goes out when Atlas comes back; once the window closes it stays missed. While
   * a job's condition doesn't hold it comes back with `wait` and the reason (record it as waiting); when its window
   * passes unsent it comes back as a skip with the real reason: the last one it waited for, or that it never got a
   * turn (the hub was down, or Atlas busy). Nothing is sent late. `retry` marks a job that was missed before.
   */
  dueTriggers({ overlayAt = 0, activityAt = 0, prompted = false } = {}) {
    const now = this.now();
    const s = this.settings();
    if (!s.atlas_triggers || inQuietHours(now)) return [];
    const today = localDate(now);
    const seen = new Map(this.q.triggerKeys.all(now - 2 * DAY_MS).map((r) => [r.key, r]));
    const open = (key) => !seen.has(key) || ["missed", "waiting"].includes(seen.get(key).status);
    const out = [];
    const add = (t) => out.push({ day: today, ...t, ...(seen.get(t.key)?.status === "missed" ? { retry: true } : {}) });
    const w = jobWindows(today, s);
    // A job runs once inside its window, when its condition holds (a reason string means not yet; re-checked later).
    const job = (kind, [from, to], why, key = `${kind}:${today}`) => {
      if (now < from || !open(key)) return;
      const prev = seen.get(key);
      const reason = why();
      if (now >= to) {
        if (prev?.status === "missed") return;
        return add({ key, kind, skip: true, reason: reason || (prev?.status === "waiting" ? prev.reason : null) || "it never got a turn in its window (the hub was off, or Atlas busy)" });
      }
      add(reason ? { key, kind, wait: true, reason } : { key, kind });
    };
    const info = this.dayInfo(today);
    const rows = this.list(today);
    if (!isWeekend(today)) {
      // The plan job waits only for Atlas's own draft: the hub's fallback or a started day don't stop it.
      job("plan", w.plan, () => (this.atlasRevisions(today).length ? "already drafted" : null));
      job("midday", w.midday, () => (!rows.length ? "nothing planned today" : !info.startedAt ? "the day hasn't started"
        : !rows.some((p) => p.status === "open") ? "nothing open" : this.plans(today).some((p) => p.kind === "midday") ? "already suggested" : null));
      job("diary", w.diary, () => (info.diaryMd || info.draftAt ? "already written" : !rows.length && !prompted ? "nothing to write about" : null));
      const from = timeOn(today, s.work_from);
      const until = timeOn(today, s.work_until);
      if (now >= from && now < until && activityAt > overlayAt) {
        const step = s.curate_every * 60_000;
        const key = `curate:${today}:${clockOf(from + Math.floor((now - from) / step) * step)}`;
        if (open(key)) add({ key, kind: "curate" });
      }
    }
    const week = weekStart(today);
    if (today === reviewDayOf(week, s.weekly_day)) {
      const wk = this.weekInfo(week);
      job("weekly", w.weekly, () => (wk.acceptedAt ? "already accepted" : wk.draftAt ? "already drafted" : null), `weekly:${week}`);
    }
    return out;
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
  /** Accepting the review also clears the Backlog (P1): its items leave the lists, marked with this week. */
  acceptReview(week, { markdown, goals } = {}) {
    this.saveReview(week, { markdown, goals });
    this.clearBacklog(week);
    return this._setWeek(week, { acceptedAt: this.now() });
  }
  /** Reopening puts back what accepting cleared from the Backlog. */
  reopenReview(week) {
    if (this.q.unclear.run(week).changes) this._changed();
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
      markdown: d.diaryMd || d.draftMd || d.recordMd || diaryMarkdown({ day, rows, idx, today: this.today() }),
      source: d.diaryMd ? "you" : d.draftMd ? "curator" : "hub",
      draftedAt: iso(d.draftAt),
      editedAt: iso(d.diaryAt),
      finishedAt: iso(d.finishedAt),
      finishedBy: d.finishedAt ? d.finishedBy : null,
      curatorNewer: !!(d.diaryMd && d.draftAt && d.draftAt > d.diaryAt),
    };
  }

  // ----- nudges -----

  recordNudge(n, shown) {
    this.q.addNudge.run(n.key, n.kind, n.day, n.title ?? null, n.body ?? null, n.link ?? null, this.now(), shown ? 1 : 0);
    if (shown) this._changed();
  }
  hasNudge(key) {
    return this.q.fired.all(0).some((r) => r.key === key);
  }
  /** The latest nudge of a kind on any day, as { key, at }, or null. */
  lastNudgeOf(kind) {
    return this.q.lastNudge.get(kind) ?? null;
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
      // The morning nudge, until the check-in takes over: a top three at 3 PM is stale.
      daily("plan", at("plan_at"), at("checkin_at"), () => {
        // The day's top three, with what their agents are doing, whoever planned it (Atlas, the hub or the user).
        const top = views.filter((p) => p.status === "open").sort((a, b) => a.position - b.position).slice(0, 3);
        if (top.length) {
          const who = this.atlasRevisions(today).some((p) => p.state === "applied") ? this.name()
            : this.plans(today).some((p) => p.kind === "fallback" && p.state === "applied") ? "the hub" : null;
          const line = (p, i) => `${i + 1}. ${cut(p.text, 48)}${statusNote(p)}`;
          return { title: `Your top ${top.length === 1 ? "item" : top.length} for today${who ? `, planned by ${who}` : ""}`, body: top.map(line).join("\n"), link: "#/" };
        }
        const carry = this.carryovers(today).length;
        return { title: "Plan your day", body: `What matters today? Add 3 to 5 priorities and your agents get matched to them.${carry ? ` ${carry} ${carry === 1 ? "item waits" : "items wait"} from earlier.` : ""}`, link: "#/" };
      });
      daily("checkin", at("checkin_at"), at("wrapup_at"), () => {
        const idle = open.filter((p) => !p.touched && ms(p.createdAt) < at("checkin_at"));
        if (!idle.length) return null;
        return { title: "Afternoon check-in", body: `${idle.length === 1 ? "1 priority hasn't" : `${idle.length} priorities haven't`} moved yet: ${cut(idle.map((p) => p.text).join(", "), 150)}`, link: "#/" };
      });
      daily("wrapup", at("wrapup_at"), night, () => {
        if (info.finishedAt) return null;
        // PLAN-6: what the agents shipped today, what waits on you and what looks done, then the day itself. On a day
        // with no list, it still comes when there's something to say.
        const shipped = shippedIn(new Set([today]), idx);
        const prs = shipped.merged.length + shipped.opened.length;
        const waits = (model?.review?.items || []).filter((i) => BLOCKING.has(i.type)).length;
        const looks = views.filter((p) => p.looksDone).length;
        const facts = [
          prs ? `Agents shipped ${prs} PR${prs === 1 ? "" : "s"}` : null,
          waits ? `${waits} ${waits === 1 ? "waits" : "wait"} on you` : null,
          looks ? `${looks} ${looks === 1 ? "looks" : "look"} done` : null,
        ].filter(Boolean);
        if (!rows.length && !facts.length) return null;
        const done = views.filter((p) => p.status === "done").length;
        const day = rows.length ? `${done} of ${rows.length} done. Finish the day to move on what's left${open.length ? ` (${open.length} open)` : ""}, or it closes itself tonight.` : "";
        return { title: "Wrap up your day", body: [facts.length ? `${facts.join(" · ")}.` : null, day || null].filter(Boolean).join(" "), link: "#/" };
      });
    }

    const week = weekStart(today);
    const reviewDay = reviewDayOf(week, s.weekly_day);
    if (today === reviewDay && now >= timeOn(reviewDay, s.weekly_at)) {
      const key = `weekly:${week}`;
      if (this.weekInfo(week).acceptedAt) add({ key, kind: "weekly", skip: true });
      else {
        const sum = weekSummary({ week, rows: this.range(week, addDays(week, 6)), idx, today, now });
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
      list.push({ kind: "plan", label: "Top 3", time: s.plan_at });
      list.push({ kind: "checkin", label: "Check-in", time: s.checkin_at });
      if (!info.finishedAt) list.push({ kind: "wrapup", label: "Wrap-up", time: s.wrapup_at });
    }
    if (today === reviewDayOf(weekStart(today), s.weekly_day)) list.push({ kind: "weekly", label: "Weekly review", time: s.weekly_at });
    return list.filter((n) => timeOn(today, n.time) > now).sort((a, b) => a.time.localeCompare(b.time))[0] || null;
  }

  // ----- views -----

  /**
   * The day's plan: the applied revision (Atlas's or the hub's fallback: its summary and the "your day" block), the
   * deferrals Atlas suggests that are still open, a revision waiting for the user's Apply, the change that answered
   * their last direction or message, the revision history and the directions.
   */
  planView(day, info = this.dayInfo(day), rows = this.list(day)) {
    const plans = this.plans(day);
    const applied = plans.filter((p) => p.state === "applied");
    const latest = applied[applied.length - 1] || null;
    const pending = plans.filter((p) => p.state === "pending").pop() || null;
    const atlasDrafted = plans.some((p) => p.kind !== "fallback");
    const fallback = plans.find((p) => p.kind === "fallback") || null;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const carry = new Map(this.carryovers(day).map((c) => [c.id, c]));
    const kept = new Set(info.kept);
    const seen = new Set();
    const deferrals = [];
    for (const d of latest?.deferrals || []) {
      const p = byId.get(d.priorityId) || carry.get(d.priorityId);
      if (!p || kept.has(p.id) || seen.has(p.id) || (byId.has(p.id) && !["open", "blocked"].includes(p.status))) continue;
      seen.add(p.id);
      const to = isDate(d.to) ? d.to : pushTarget(day, d.to);
      deferrals.push({ priorityId: p.id, text: p.text, to: d.to, toDate: to, toLabel: dayLabel(day, to), reason: d.reason ?? null, carryover: !byId.has(p.id) });
    }
    const s = this.settings();
    return {
      revision: latest?.rev ?? 0,
      // Who wrote the plan that's applied: Atlas, or the hub's fallback while Atlas hasn't drafted.
      source: !latest ? null : latest.kind === "fallback" ? "hub" : "atlas",
      // Atlas's draft, before the day started.
      proposed: !info.startedAt && !!latest && latest.kind !== "fallback",
      atlasDrafted,
      // The hub's fallback: when, how many leftovers it picked, and whether Atlas's first draft may still replace it.
      fallback: fallback ? { at: iso(fallback.at), picks: fallback.ops?.created?.length ?? 0, state: fallback.state, replaceable: !atlasDrafted && this.fallbackUntouched(day) } : null,
      // Past Atlas's draft time on a weekday with no draft from it (on the hub's clock).
      planDue: !atlasDrafted && !isWeekend(day) && this.now() >= timeOn(day, s.atlas_plan_at),
      // When the hub writes its fallback if Atlas hasn't drafted by then.
      fallbackAt: s.plan_at,
      // Until when Atlas's plan job can still go out (a missed one goes out when Atlas is back before then).
      planBy: iso(jobWindows(day, s).plan[1]),
      at: iso(latest?.at),
      summary: [...applied].reverse().find((p) => p.summary)?.summary ?? null,
      day: info.dayBlock,
      deferrals,
      last: latest && !["draft", "fallback"].includes(latest.kind) ? { rev: latest.rev, at: iso(latest.at), kind: latest.kind, changes: latest.changes, inReplyTo: latest.inReplyTo, basis: latest.basis } : null,
      pending: pending ? { rev: pending.rev, at: iso(pending.at), kind: pending.kind, summary: pending.summary, changes: pending.changes, titles: pending.items.map((i) => i.title), marks: pending.marks.length } : null,
      history: plans.map((p) => ({ rev: p.rev, at: iso(p.at), kind: p.kind, state: p.state, summary: p.summary, changes: p.changes, inReplyTo: p.inReplyTo, basis: p.basis })),
      directions: this.directionsView(day),
    };
  }

  /** One week's numbers and review. Effort only covers what the hub still holds: about the last 7 days. */
  weekView(week, model, idx = indexModel(model)) {
    const now = this.now();
    const today = localDate(now);
    const s = this.settings();
    const summary = weekSummary({ week, rows: this.range(week, addDays(week, 6)), idx, today, closed: (d) => this.dayInfo(d), now });
    const reviewDay = reviewDayOf(week, s.weekly_day);
    const reviewAt = timeOn(reviewDay, s.weekly_at);
    const current = week === weekStart(today);
    return {
      ...summary,
      current,
      reviewDay,
      reviewAt: iso(reviewAt),
      ready: now >= reviewAt,
      previous: addDays(week, -7),
      next: addDays(week, 7) <= today ? addDays(week, 7) : null,
      review: this.review(week, summary),
      // This week's review clears the Backlog when it's accepted; what it cleared can still be brought back.
      backlog: current ? this.backlog(today).reverse().map((c) => this._leftoverView(c, today)) : [],
      cleared: this.clearedIn(week).map((c) => this._leftoverView(c, today)),
    };
  }

  /**
   * P7: a week's review in three lines (what shipped, what got done, what slipped), with the goals it suggests: yours,
   * Atlas's or the hub's. Keeping them is the user's tap (D9).
   */
  mondayNote(week, model, idx = indexModel(model)) {
    const w = this.weekView(week, model, idx);
    const s = w.stats;
    const quote = (list) => `${list.slice(0, 2).map((x) => `“${cut(x.text, 48)}”`).join(", ")}${list.length > 2 ? `, and ${list.length - 2} more` : ""}`;
    const lines = [
      s.shipped ? `Shipped: ${s.merged ? `${s.merged} PR${s.merged === 1 ? "" : "s"} merged` : "no PR merged"}${s.opened ? `, ${s.opened} still open` : ""}.` : "No PRs were merged or opened.",
      s.planned ? `${s.done} of ${s.planned} priorities done${s.likely ? `, and ${s.likely} more look done` : ""}.` : "Nothing was planned.",
      w.slipped.length ? `Slipped twice or more: ${quote(w.slipped)}.` : w.blocked.length ? `Couldn't do: ${quote(w.blocked)}.` : "Nothing slipped twice.",
    ];
    return { week, lines, goals: w.review.goals || [], goalsSource: w.review.goalsSource, source: w.review.source };
  }

  /** A leftover as the pages show it: where it's from, why it's waiting, and how long nobody touched it. */
  _leftoverView(c, today) {
    return {
      id: c.id,
      text: c.text,
      fromDate: c.day,
      fromLabel: dayLabel(today, c.day),
      reason: c.status === "open" ? "unfinished" : c.status,
      cant: c.cant ? CANT_REASONS[c.cant.reason] || c.cant.reason : null,
      slips: c.slips,
      // Whole workdays nobody touched it; at BACKLOG_WORKDAYS it folds into the Backlog.
      idle: workdaysBetween(refDay(c), today),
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
    const { waiting, backlog } = this.leftovers(today);
    const newestFirst = (a, b) => b.day.localeCompare(a.day) || a.pos - b.pos;
    return {
      date: today,
      weekday: WEEKDAYS[weekdayOf(today)],
      weekend: isWeekend(today),
      // For the greeting, on the hub's clock; it changes only twice a day.
      daypart: new Date(now).getHours() < 12 ? "morning" : new Date(now).getHours() < 18 ? "afternoon" : "evening",
      // From half an hour before the wrap-up, when the diary gets drafted: the page shows it even on an unplanned day.
      evening: !isWeekend(today) && now >= jobWindows(today, s).diary[0],
      phase,
      attention,
      // The day's stages for the header (Plan · Work · Wrap up · Diary): which one it's in, how it started and ended.
      stage: {
        current: { plan: "plan", day: "work", wrapup: "wrapup", finished: "diary" }[phase],
        planAt: s.plan_at,
        wrapupAt: s.wrapup_at,
        closeAt: QUIET_FROM,
        startedBy: info.startedBy,
        confirmed: !!info.confirmedAt,
        finishedBy: info.finishedAt ? info.finishedBy : null,
      },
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
      // Leftovers from earlier days, newest day first; the older ones wait in the Backlog for the weekly review.
      carryovers: waiting.sort(newestFirst).map((c) => this._leftoverView(c, today)),
      backlog: { count: backlog.length, oldest: backlog[0]?.day ?? null },
      focusGoals: this.focusFor(today),
      nextFocusGoals: thisWeek.acceptedAt ? thisWeek.goals || [] : [],
      // On a Friday both go to Monday; the page then offers one.
      push: {
        tomorrow: { date: pushTarget(today, "tomorrow"), label: dayLabel(today, pushTarget(today, "tomorrow")) },
        next_week: { date: pushTarget(today, "next_week"), label: "Next week" },
      },
      diary: this.diary(today, rows, idx),
      plan: this.planView(today, info, rows),
      week: this.weekView(week, model, idx),
      // P7: on Monday, while last week's review isn't kept, the morning note carries its three lines and the goals it
      // suggests; one tap keeps them (D9: only the user's tap sets goals). It replaces the old "still open" notice.
      monday: weekdayOf(today) === 1 && !lastWeek.acceptedAt && (lastPlanned || lastWeek.draftAt) ? this.mondayNote(addDays(week, -7), model, idx) : null,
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
    // Atlas's jobs run half an hour ahead of the user's own times, so drafts are ready when the nudge comes.
    const lead = (day, hhmm) => timeOn(day, shiftTime(hhmm, -TRIGGER_LEAD_MIN));
    // Due from just before wrap-up until you write your own; a change after the draft (finishing the day too) asks
    // for a new one.
    const diary = now >= lead(today, s.wrapup_at) && !info.diaryMd
      && (rows.length || (prompted && !isWeekend(today)))
      && (!info.draftAt || info.draftAt < lastChange) ? today : null;
    // This week's review once its time has come. Before that, last week's for a few days if it had priorities but was
    // never drafted (the hub was down on review day, say).
    let weekly = null;
    for (const week of [weekStart(today), addDays(weekStart(today), -7)]) {
      const at = lead(reviewDayOf(week, s.weekly_day), s.weekly_at);
      if (now < at) continue;
      const w = this.weekInfo(week);
      const current = week === weekStart(today);
      if (!w.acceptedAt && !w.draftAt && (current || (now - at <= 4 * DAY_MS && this.range(week, addDays(week, 6)).length))) weekly = week;
      break;
    }
    const plans = this.plans(today);
    // The plan and the midday re-plan are due inside their job's window (weekdays), and for an hour after their job
    // went out, so a job sent just before its window closed still finds them. Outside that a later turn, such as the
    // diary at 17:00, doesn't draft a morning plan.
    const w = jobWindows(today, s);
    const open = (kind) => {
      if (isWeekend(today)) return false;
      if (now >= w[kind][0] && now < w[kind][1]) return true;
      const t = this.trigger(`${kind}:${today}`);
      return t?.status === "sent" && now - ms(t.at) < 3600_000;
    };
    const plan = !this.atlasRevisions(today).length && open("plan") ? today : null;
    const midday = info.startedAt && !info.finishedAt && open("midday")
      && rows.some((p) => p.status === "open") && !plans.some((p) => p.kind === "midday") ? today : null;
    const directions = this.directionsView(today).filter((d) => ["queued", "sent", "delivered"].includes(d.status)).map((d) => d.id);
    return { matches, plan, midday, directions, diary, weekly_review: weekly };
  }

  /** The planner part of GET /api/curator/context: `today`, `due`, and `week` while the weekly review is due. */
  context(model, { promptAt = 0 } = {}) {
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
    const plan = this.planView(today, info, rows);
    const { waiting, backlog } = this.leftovers(today);
    const basis = this._applyBasis(today, Number(promptAt) || 0);
    const out = {
      today: {
        date: today,
        weekday: WEEKDAYS[weekdayOf(today)],
        started: !!info.startedAt,
        // "clock" (plan_at came and the day had a plan) or "you" (the user kept the plan before that).
        started_by: info.startedBy,
        kept_by_user: !!info.confirmedAt,
        finished: !!info.finishedAt,
        finished_by: info.finishedAt ? info.finishedBy : null,
        muted: info.muted,
        priorities: rows.map((p, i) => ({
          ...compact(p, views[i]),
          why: p.why,
          origin: p.origin,
          // What the user set by hand, here or on an earlier copy it was carried from; a revision must leave these alone
          // (the hub enforces it).
          user_set: [...new Set([...p.userSet, ...p.inherited])],
          position: i + 1,
          suggestions: p.suggestions.map(({ key, ...rest }) => rest),
          dismissed: p.dismissed,
          mark: views[i].mark,
          created_at: iso(p.createdAt),
          updated_at: iso(p.updatedAt),
          matched_at: iso(p.matchedAt),
        })),
        carryovers: waiting.map((c) => ({
          id: c.id, text: c.text, from_date: c.day, status: c.status, pushed_to: c.pushedTo, cant: c.cant, slips: c.slips,
          idle_workdays: workdaysBetween(refDay(c), today),
        })),
        // Leftovers nobody touched for BACKLOG_WORKDAYS workdays: the weekly review clears them. Pick one only when the
        // user asks for it.
        backlog_count: backlog.length,
        backlog: backlog.slice(-20).reverse().map((c) => ({ id: c.id, text: c.text, from_date: c.day, slips: c.slips })),
        removed: info.removed.map((r) => r.id),
        plan: {
          revision: plan.revision,
          // Who wrote the applied plan: "atlas", "hub" (its fallback, while you haven't drafted) or null.
          source: plan.source,
          accepted: !!info.startedAt,
          summary: plan.summary,
          deferrals: plan.deferrals.map((d) => ({ priority_id: d.priorityId, to: d.to, reason: d.reason })),
          pending_revision: plan.pending?.rev ?? null,
          history: plan.history.map((h) => ({ revision: h.rev, at: h.at, kind: h.kind, state: h.state, changes: h.changes, in_reply_to: h.inReplyTo })),
          // Whether a revision you write now applies at once, and why; otherwise it waits for the user's Apply.
          next_revision: basis ? { applies: "at once", because: BASIS_TEXT[basis] } : { applies: "after the user's Apply", because: "the day has started and this isn't your first revision within 30 minutes of the user's own message" },
          limits: { items: MAX_PLAN_ITEMS, picks: MAX_PICKS, marks: MAX_MARKS },
        },
        // The user's last message of their own to you (typed in Copilot, or from the dashboard).
        user_prompted_at: promptAt ? iso(promptAt) : null,
        directions: plan.directions.map((d) => ({ id: d.id, text: d.text, at: d.at, status: d.status, revision: d.revision, applied_revision: d.appliedRevision })),
        day: info.dayBlock,
        // Leave meetings whose title contains any of these out of everything you write, in any case (the user's
        // setting; the hub leaves them out of the day block too).
        leave_out_meetings: this.settings().leave_out_meetings,
        inputs: inputsFor(idx, today),
        diary: { source: diary.source, markdown: diary.markdown, drafted_at: diary.draftedAt, edited_at: diary.editedAt, finished_at: diary.finishedAt },
        focus_goals: this.focusFor(today),
      },
      due,
    };
    if (due.weekly_review) {
      const week = due.weekly_review;
      const weekRows = this.range(week, addDays(week, 6));
      const summary = weekSummary({ week, rows: weekRows, idx, today, closed: (d) => this.dayInfo(d), now: this.now() });
      const review = this.review(week, summary);
      out.week = {
        start: week,
        days: [...Array(7)].map((_, i) => addDays(week, i)).map((d) => {
          const di = this.dayInfo(d);
          return {
            date: d,
            priorities: weekRows.filter((r) => r.day === d && !atlasProposal(r)).map((p) => compact(p)),
            diary: di.diaryMd || di.draftMd || di.recordMd || null,
            closed_by: di.finishedAt ? di.finishedBy : null,
          };
        }).filter((d) => d.priorities.length || d.diary || !isWeekend(d.date)),
        summary: { planned: summary.stats.planned, done: summary.stats.done, slipped: summary.slipped, blocked: summary.blocked, effort: summary.effort.map(({ icon, color, ...e }) => e) },
        backlog_count: backlog.length,
        review: { markdown: review.markdown, source: review.source, focus_goals: review.goals, accepted_at: review.acceptedAt },
      };
    }
    return out;
  }

  /** Whether a revision Atlas writes now applies at once (D7), and why: "early", "replaces", "prompt"; null when it waits. */
  _applyBasis(day, prompted, atlasRevs = this.atlasRevisions(day)) {
    const now = this.now();
    if (!this.dayInfo(day).startedAt) return "early";
    if (!atlasRevs.length && this.fallbackUntouched(day)) return "replaces";
    if (prompted > 0 && prompted <= now && now - prompted <= CHAT_APPLY_MS && !atlasRevs.some((p) => p.at >= prompted)) return "prompt";
    return null;
  }

  /**
   * The last `n` workdays up to today, for `npm run stats` and Atlas's card: when the day first had a plan and from
   * whom (Atlas, the hub's fallback, or the list itself), whether that was by plan_at, how Atlas's daily jobs went
   * (with their reasons, and `done` once the job's draft landed), whether the wrap-up nudge went out, and how the day
   * ended.
   */
  history(n = 10) {
    const s = this.settings();
    const today = this.today();
    const days = [];
    for (let d = today; days.length < n; d = addDays(d, -1)) if (!isWeekend(d)) days.push(d);
    const job = (key, done) => {
      const t = this.trigger(key);
      if (!t && !done) return null;
      return { status: t?.status ?? null, reason: t?.reason ?? null, at: t?.at ?? null, done: !!done };
    };
    return days.map((day) => {
      const plans = this.plans(day);
      const first = plans[0] || null;
      // Items the list got within a minute before the first revision came with it (older hubs stamped the revision
      // just after writing its items): the day was planned by that revision, not by the list.
      const listed = this.q.dayStats.get(day).first ?? null;
      const listAt = listed != null && first && listed >= first.at - 60_000 ? null : listed;
      const planAt = Math.min(first?.at ?? Infinity, listAt ?? Infinity);
      const by = !Number.isFinite(planAt) ? null : first && first.at <= (listAt ?? Infinity) ? (first.kind === "fallback" ? "hub" : "atlas") : "list";
      const info = this.dayInfo(day);
      const wrap = this.q.nudge.get(`wrapup:${day}`);
      const week = weekStart(day);
      const reviewDay = day === reviewDayOf(week, s.weekly_day);
      return {
        date: day,
        weekday: WEEKDAYS[weekdayOf(day)],
        plan: by ? { at: iso(planAt), by, onTime: planAt <= timeOn(day, s.plan_at) + 2 * 60_000 } : null,
        jobs: {
          plan: job(`plan:${day}`, plans.some((p) => p.kind !== "fallback")),
          midday: job(`midday:${day}`, plans.some((p) => p.kind === "midday")),
          diary: job(`diary:${day}`, !!info.draftAt),
          weekly: reviewDay ? job(`weekly:${week}`, !!this.weekInfo(week).draftAt) : null,
        },
        wrapup: wrap ? { sent: !!wrap.shown, at: iso(wrap.at) } : null,
        diary: info.diaryMd ? "you" : info.draftMd ? "atlas" : info.recordMd ? "hub" : null,
        closed: info.finishedAt ? { by: info.finishedBy, at: iso(info.finishedAt) } : null,
      };
    });
  }

  /** Today's curation passes sent to Atlas, and when the last went out. */
  curation(day = this.today()) {
    const r = this.q.curateStats.get(day);
    return { today: r?.n || 0, lastAt: r?.last ? iso(r.last) : null };
  }
}

// What the plan's next revision would apply at once for, in Atlas's context.
const BASIS_TEXT = {
  early: "the day hasn't started yet",
  replaces: "it's your first draft and the hub's fallback plan is untouched, so yours replaces it",
  prompt: "it's your first revision within 30 minutes of the user's own message",
};
