// Builds the user's "Working on" list. Pure (no I/O), so it is easy to test.
//
// Layers, in increasing precedence:
//   1. Baseline: one item per Project coordinator (breakdown = its child sessions) and one item
//      per standalone session (breakdown = its todos). Derived from session views, so it is
//      never empty and updates instantly.
//   2. Curator overlay: items written by an always-on agent through PUT /api/items. A curated
//      item claims its session_ids; claimed sessions no longer produce baseline items.
//   3. User overrides (pin, hide, rename, mark done), keyed by item key. They always win.
// Live signals still beat the curator's snapshot: a pending question or error in any member
// session always surfaces the item under "Needs you".
import { cut } from "./reducer.mjs";

export const CURATOR_STATUSES = ["needs_you", "working", "idle", "blocked", "done", "hidden"];
const STATUS_RANK = { needs_you: 0, error: 1, working: 2, blocked: 3, idle: 4, done: 5, hidden: 6 };
const STATE_RANK = { needs_input: 0, error: 1, working: 2, idle: 3, done: 4, offline: 5 };
const GROUP_KINDS = new Set(["project", "coordinator"]);

export function plain(text) {
  return String(text ?? "")
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const ms = (iso) => Date.parse(iso || "") || 0;
const latest = (a, b) => (ms(b) > ms(a) ? b : a);
const isCompleted = (v) => v.state === "done" || (v.state === "offline" && !!v.task?.success);
const isFinished = (v) => isCompleted(v) || v.state === "offline";
const lineStatus = (state) => (state === "needs_input" ? "needs_you" : state);

/** One line describing what a session is doing (or did). */
export function describeSession(v) {
  if (!v) return "";
  if (v.state === "done" && v.task?.summary) return plain(v.task.summary);
  const said = v.lastAssistant;
  if (v.intent && (!said || ms(v.intentAt) >= ms(said.at))) return plain(v.intent);
  if (said?.text) return plain(said.text);
  if (v.lastUser?.text) return `Asked: ${plain(v.lastUser.text)}`;
  return "";
}

function todoProgress(v) {
  return v?.todos?.total ? { done: v.todos.done, total: v.todos.total, unit: "todos" } : null;
}

function aggregate(members) {
  const needs = [];
  let error = null;
  let working = 0;
  let lastEventAt = null;
  let live = false;
  for (const v of members) {
    if (v.state === "needs_input") {
      for (const w of v.waiting || []) {
        needs.push({ sessionId: v.id, sessionTitle: v.title, kind: w.kind, text: w.text, choices: w.choices ?? null, since: w.since });
      }
    }
    if (v.state === "error" && !error) error = { sessionId: v.id, sessionTitle: v.title, message: plain(v.error?.message) || "Error" };
    if (v.state === "working") working += 1;
    if (v.live) live = true;
    lastEventAt = latest(lastEventAt, v.lastEventAt);
  }
  needs.sort((a, b) => ms(a.since) - ms(b.since));
  const status = needs.length ? "needs_you"
    : error ? "error"
    : working ? "working"
    : members.length && members.every(isFinished) ? "done"
    : "idle";
  return { needs, error, working, lastEventAt, live, status };
}

function liveSummary(members, primary) {
  const ranked = [...members].sort((a, b) => (b.state === "working") - (a.state === "working") || ms(b.lastEventAt) - ms(a.lastEventAt));
  for (const v of ranked) {
    const text = describeSession(v);
    if (text) return cut(members.length > 1 && v !== primary ? `${v.title}: ${text}` : text, 300);
  }
  return null;
}

function sessionLine(v) {
  return {
    text: v.title,
    status: lineStatus(v.state),
    sessionId: v.id,
    detail: cut(describeSession(v), 200) || null,
    progress: todoProgress(v),
    lastEventAt: v.lastEventAt ?? null,
  };
}

function todoLines(v) {
  return (v?.todos?.items || []).map((t) => ({ text: t.title, status: t.status, sessionId: v.id, detail: null, progress: null, lastEventAt: null }));
}

function projectItem(id, coordinator, children, label) {
  const members = coordinator ? [coordinator, ...children] : children;
  const agg = aggregate(members);
  const ordered = [...children].sort(
    (a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9) || String(a.title).localeCompare(String(b.title)),
  );
  return {
    key: `project:${id}`,
    source: "baseline",
    kind: "project",
    title: coordinator?.title || label || "Project",
    summary: liveSummary(members, coordinator),
    nextStep: null,
    status: agg.status,
    priority: null,
    sessionIds: members.map((v) => v.id),
    missingSessionIds: [],
    primarySessionId: coordinator?.id ?? ordered[0]?.id ?? null,
    needs: agg.needs,
    error: agg.error,
    progress: children.length ? { done: children.filter(isCompleted).length, total: children.length, unit: "agents" } : todoProgress(coordinator),
    breakdown: ordered.length ? ordered.map(sessionLine) : todoLines(coordinator),
    lastEventAt: agg.lastEventAt,
    live: agg.live,
    working: agg.working,
  };
}

function sessionItem(v) {
  const agg = aggregate([v]);
  return {
    key: `session:${v.id}`,
    source: "baseline",
    kind: "session",
    title: v.title,
    summary: liveSummary([v], v),
    nextStep: null,
    status: agg.status,
    priority: null,
    sessionIds: [v.id],
    missingSessionIds: [],
    primarySessionId: v.id,
    needs: agg.needs,
    error: agg.error,
    progress: todoProgress(v),
    breakdown: todoLines(v),
    lastEventAt: v.lastEventAt ?? null,
    live: !!v.live,
    working: agg.working,
  };
}

function curatedItem(c, byId, generatedAt) {
  const members = c.session_ids.map((id) => byId.get(id)).filter(Boolean);
  const agg = aggregate(members);
  const breakdown = c.breakdown.map((b) => {
    const v = b.session_id ? byId.get(b.session_id) : null;
    const liveStatus = v && ["needs_input", "working", "error"].includes(v.state) ? lineStatus(v.state) : null;
    return {
      text: b.text,
      status: liveStatus || b.status || (v ? lineStatus(v.state) : "pending"),
      sessionId: b.session_id || null,
      detail: v ? cut(describeSession(v), 200) || null : null,
      progress: v ? todoProgress(v) : null,
      lastEventAt: v?.lastEventAt ?? null,
    };
  });
  let status;
  if (agg.status === "needs_you" || agg.status === "error") status = agg.status;
  else if (c.status === "hidden") status = "hidden";
  else if (agg.status === "working") status = "working";
  else status = c.status || (members.length ? agg.status : "idle");
  const stepsDone = breakdown.filter((b) => b.status === "done").length;
  return {
    key: c.key,
    source: "curator",
    kind: "curated",
    title: c.title,
    summary: c.summary || liveSummary(members, members[0]),
    nextStep: c.next_step || null,
    status,
    priority: c.priority ?? null,
    sessionIds: members.map((v) => v.id),
    missingSessionIds: c.session_ids.filter((id) => !byId.has(id)),
    primarySessionId: members[0]?.id ?? null,
    needs: agg.needs,
    error: agg.error,
    progress: breakdown.length ? { done: stepsDone, total: breakdown.length, unit: "steps" }
      : members.length > 1 ? { done: members.filter(isCompleted).length, total: members.length, unit: "agents" }
      : todoProgress(members[0]),
    breakdown,
    // Notes without sessions have no activity of their own; use the curator's run time.
    lastEventAt: agg.lastEventAt ?? generatedAt ?? null,
    live: agg.live,
    working: agg.working,
  };
}

function sectionOf(item, ov) {
  if (ov.hidden) return "hidden";
  if (ov.done) return "done";
  if (item.status === "needs_you" || item.status === "error") return "needs";
  if (item.status === "hidden") return "hidden";
  if (item.status === "done") return "done";
  return "active";
}

/**
 * @param {object} p
 * @param {object[]} p.views        session views (as served by /api/state)
 * @param {object|null} p.overlay   last curator overlay { generated_at, items: [...] } (validated)
 * @param {object} p.overrides      user overrides by item key { pinned, hidden, done, doneAt, title }
 * @param {number} p.cutoffMs       baseline items quiet for longer than this are left out
 * @param {string|null} p.curatorSessionId  the curator's own session never becomes an item
 */
export function buildItems({ views, overlay = null, overrides = {}, cutoffMs, now = Date.now(), curatorSessionId = null }) {
  const byId = new Map(views.map((v) => [v.id, v]));
  const recent = (iso) => now - ms(iso) < cutoffMs;
  const keep = (v) => recent(v.lastEventAt) || v.live || v.state === "working" || v.state === "needs_input";
  const claimed = new Set(curatorSessionId ? [curatorSessionId] : []);
  const keys = new Set();
  const items = [];
  const add = (item) => {
    if (keys.has(item.key)) return;
    keys.add(item.key);
    items.push(item);
  };

  for (const c of overlay?.items || []) {
    add(curatedItem(c, byId, overlay.generated_at));
    for (const id of c.session_ids) claimed.add(id);
  }

  const coordinators = new Set();
  for (const v of views) {
    if (v.isCoordinator) coordinators.add(v.id);
    if (GROUP_KINDS.has(v.group?.kind) && v.group.id !== v.id) coordinators.add(v.group.id);
  }
  const projects = new Map();
  const project = (id, label) => {
    let p = projects.get(id);
    if (!p) projects.set(id, (p = { coordinator: null, children: [], label }));
    return p;
  };
  const standalone = [];
  for (const v of views) {
    if (claimed.has(v.id)) continue;
    if (coordinators.has(v.id)) project(v.id, v.title).coordinator = v;
    else if (GROUP_KINDS.has(v.group?.kind) && coordinators.has(v.group.id)) project(v.group.id, v.group.label).children.push(v);
    else standalone.push(v);
  }
  for (const [id, p] of projects) {
    const children = p.children.filter(keep);
    if (!children.length && !(p.coordinator && keep(p.coordinator))) continue;
    add(projectItem(id, p.coordinator, children, p.label));
  }
  for (const v of standalone) if (keep(v)) add(sessionItem(v));

  const out = [];
  for (const item of items) {
    const ov = overrides[item.key] || {};
    item.autoTitle = item.title;
    if (ov.title) item.title = ov.title;
    item.overrides = { pinned: !!ov.pinned, hidden: !!ov.hidden, done: !!ov.done, title: ov.title ?? null };
    item.section = sectionOf(item, ov);
    if (item.section === "done" && !ov.pinned && !recent(latest(item.lastEventAt, ov.doneAt))) continue;
    out.push(item);
  }
  const waitStart = (i) => ms(i.needs[0]?.since || i.lastEventAt);
  out.sort(
    (a, b) =>
      b.overrides.pinned - a.overrides.pinned ||
      (a.priority ?? Infinity) - (b.priority ?? Infinity) ||
      (a.section === "needs" && b.section === "needs" ? waitStart(a) - waitStart(b) : 0) ||
      (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) ||
      (a.section === "done" ? ms(b.lastEventAt) - ms(a.lastEventAt) : String(a.title).localeCompare(String(b.title))),
  );
  return out;
}
