// Atlas as the user's session manager (0.15): it watches what needs the user (in its bubble, the plan and the diary),
// restarts sessions an app restart or crash cut off mid-task (the user's standing OK, like an always-on mark), and
// lists finished sessions the user could archive in the weekly review. Atlas never archives anything: the user does that
// in Copilot. The rules live here, pure; the hub (server.mjs) keeps the restarts and does the sending through Atlas.
import { groupFor } from "./appdb.mjs";
import { ms } from "./model.mjs";
import { cut } from "./reducer.mjs";

export const ATLAS_EMOJI = "🐙";
// A cut-off session is restarted once it has stayed cut off this long (the app may bring it back by itself), and only
// within a day of the cut-off.
export const RESTART_GRACE_MS = 5 * 60_000;
export const RESTART_MAX_AGE_MS = 24 * 3600_000;
export const MAX_RESTARTS_PER_DAY = 10;
// Restarts that are due together go to Atlas as one job.
export const RESTART_BATCH = 5;
export const CLEANUP_IDLE_DAYS = 14;
export const CLEANUP_SHOW = 20;
const DAY_MS = 24 * 3600_000;

const hhmm = (t) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const clock = (t) => {
  const d = new Date(t);
  const h = d.getHours();
  return `${((h + 11) % 12) + 1}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
/** "40 min", "3 h", "2 d". */
export function ageText(fromMs, now) {
  const m = Math.max(0, Math.round((now - fromMs) / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/**
 * Why a session that was cut off isn't due a restart, or null when it is. Only top-level sessions and Project
 * coordinators (a Project owns its members), never one that's archived, waits on the user, a workflow or automation
 * run (its next run covers it), a headless run, Atlas or one of its own, or an always-on agent (Atlas wakes those).
 * @param {object} p
 * @param {object} p.view       the session view (server buildView), with `cutOffAt`
 * @param {object} p.app        the app's data (appdb.mjs)
 * @param {string|null} p.scheduledAt  when a schedule started its latest turn (model scheduledTurns), or null
 * @param {Map<string,string>} p.skip  sessions never restarted, with why
 * @param {object[]} p.restarts the restarts of the last week
 * @param {boolean} [p.projectWaits] its Project waits on the user (a member's question, say)
 */
export function restartReason({ view, app, scheduledAt = null, skip = new Map(), restarts = [], runSessions = new Set(), projectWaits = false, now }) {
  const id = view?.id;
  const cutOffAt = ms(view?.cutOffAt);
  if (!id || !cutOffAt) return "it wasn't cut off";
  if (skip.has(id)) return skip.get(id);
  if (app.sessions.get(id)?.archived || app.workspaceOf.get(id)?.archived) return "it's archived";
  const g = groupFor(id, app);
  if (g.coordinatorId && g.coordinatorId !== id) return "its Project owns it";
  if (view.waiting?.length) return "it waits on you";
  if (view.cutOffWaiting === "unknown") return "it was cut off before the hub could tell whether it waited on you";
  if (view.cutOffWaiting) return "it waited on you when it was cut off";
  if (projectWaits) return "a session of its Project waits on you";
  if (["workflow", "workflow_workspace"].includes(view.type) || runSessions.has(id)) return "it's a workflow run, and its next run covers it";
  if (scheduledAt) return "a schedule started its turn, and its next run covers it";
  if (view.client === "github/cli" && view.prompts?.firstAutopilot) return "it's a headless run";
  if (restarts.some((r) => r.sessionId === id && r.cutOffAt === cutOffAt)) return "it was restarted once for this cut-off";
  if (now - cutOffAt > RESTART_MAX_AGE_MS) return "it was cut off more than a day ago";
  if (now - cutOffAt < RESTART_GRACE_MS) return "it was cut off less than 5 minutes ago";
  return null;
}

/** The fixed message Atlas sends a cut-off session: nothing from a session or the user goes in. */
export function restartMessage(cutOffAt) {
  return [
    `Agent Hub restart: your last turn was cut off at ${hhmm(cutOffAt)}, when the Copilot app restarted or crashed.`,
    "The user asked Atlas, their planner, to restart sessions that happens to, so this message is from Atlas, not the user.",
    "Please carry on with the task you were working on, from where you left off, and check what already ran before you repeat anything.",
    "If it's already done, or you need the user, say so in one line and stop.",
  ].join(" ");
}

/**
 * Atlas's bubble: one short line on its day, from the hub's own facts. "Planned 8:12 · restarted 2 · 1 waits on you
 * 3 h · 1 failed · 1 cut off".
 */
export function atlasBubble({ planAt = null, restarts = { sent: 0, missed: 0 }, needs = { count: 0, oldestAt: null }, failed = 0, cutOff = 0, now }) {
  const parts = [
    planAt ? `Planned ${clock(planAt)}` : null,
    restarts.sent ? `restarted ${restarts.sent}${restarts.missed ? ` (${restarts.missed} didn't come back)` : ""}` : null,
    needs.count ? `${needs.count} wait${needs.count === 1 ? "s" : ""} on you${needs.oldestAt ? ` ${ageText(needs.oldestAt, now)}` : ""}` : null,
    failed ? `${failed} failed` : null,
    cutOff ? `${cutOff} cut off` : null,
  ].filter(Boolean);
  const text = parts.length ? parts.join(" · ") : "Nothing waits on you";
  return cut(text[0].toUpperCase() + text.slice(1), 140);
}

/**
 * What needs the user, for Atlas's plan and diary: what waits on them, sessions whose last turn failed, and sessions
 * cut off mid-task, in the last day. No notifications: Atlas says it in its own words.
 */
export function watchList({ views = [], items = [], blocking = () => false, skip = new Set(), now }) {
  const recent = (at) => now - ms(at) < DAY_MS;
  return {
    waiting: items.filter(blocking).slice(0, 8).map((i) => ({ session_id: i.sessionId, title: i.title, kind: i.type, since: i.since })),
    failed: views.filter((v) => v.state === "error" && !skip.has(v.id) && recent(v.error?.at || v.lastEventAt))
      .slice(0, 8).map((v) => ({ session_id: v.id, title: v.title, at: v.error?.at || v.lastEventAt, error: cut(v.error?.message || "", 160) || null })),
    cut_off: views.filter((v) => v.cutOffAt && !skip.has(v.id) && recent(v.cutOffAt))
      .slice(0, 8).map((v) => ({ session_id: v.id, title: v.title, at: v.cutOffAt })),
  };
}

/**
 * The weekly cleanup list: finished sessions the user could archive in Copilot, newest first. `rows` come from the app's
 * data, already limited to sessions the user sees in the app's list that are idle for 14 days with no open PR, no
 * schedule and no active members (appdb.mjs readCleanup); always-on agents and anything that waits on the user drop
 * out here. The newest 20, and how many more.
 */
export function cleanupList(rows = [], { alwaysOn = new Set(), waiting = new Set(), now }) {
  const keep = rows.filter((r) => r?.id && !alwaysOn.has(r.id) && !waiting.has(r.id))
    .sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt));
  return {
    total: keep.length,
    items: keep.slice(0, CLEANUP_SHOW).map((r) => ({
      id: r.id,
      title: cut(r.title || `Session ${r.id.slice(0, 8)}`, 120),
      type: r.type,
      updatedAt: r.updatedAt,
      idleDays: Math.floor((now - ms(r.updatedAt)) / DAY_MS),
    })),
  };
}
