// Always-on agents (0.13): agents the user marks to keep running. Each is pinned at the top of Team, Today and the home
// page with a cute emoji and a bubble saying what it's doing today, and Atlas wakes it when it stops. The user's mark,
// made in their signed-in browser, is their standing request for that; every wake shows on the hub and in Atlas's chat.
// The rules live here; the hub (server.mjs) keeps the marks, bubbles and wakes and does the sending.
import { cut } from "./reducer.mjs";
import { plain, ms } from "./model.mjs";
import { localDate, timeOn, isWeekend, inQuietHours } from "./planner.mjs";

/** The emoji an always-on agent can have: cute animals and people. A new one gets the first that's free. */
export const ALWAYS_ON_EMOJI = Object.freeze([
  ["🦉", "Owl"], ["🦊", "Fox"], ["🦦", "Otter"], ["🐨", "Koala"], ["🐶", "Puppy"], ["🐱", "Kitten"], ["🐰", "Bunny"],
  ["🐻", "Bear"], ["🐯", "Tiger"], ["🦁", "Lion"], ["🐸", "Frog"], ["🐵", "Monkey"], ["🐧", "Penguin"], ["🐹", "Hamster"],
  ["🦄", "Unicorn"], ["🐙", "Octopus"], ["🐳", "Whale"], ["🐢", "Turtle"], ["🦔", "Hedgehog"], ["🐝", "Bee"],
  ["🧙", "Wizard"], ["🧚", "Fairy"], ["🥷", "Ninja"], ["🦸", "Superhero"], ["🧑‍🚀", "Astronaut"], ["🧑‍🍳", "Chef"],
  ["🧑‍🔬", "Scientist"], ["🧑‍🎨", "Artist"],
].map(([emoji, name]) => Object.freeze({ emoji, name })));
const EMOJI_NAMES = new Map(ALWAYS_ON_EMOJI.map((e) => [e.emoji, e.name]));
export const emojiName = (emoji) => EMOJI_NAMES.get(emoji) || "Agent";
export const isAlwaysOnEmoji = (emoji) => EMOJI_NAMES.has(emoji);

/** The first emoji no other always-on agent has; with all of them taken, they come round again. */
export function pickEmoji(taken = []) {
  const used = new Set(taken);
  return (ALWAYS_ON_EMOJI.find((e) => !used.has(e.emoji)) || ALWAYS_ON_EMOJI[used.size % ALWAYS_ON_EMOJI.length]).emoji;
}

// The quiet rule's choices, in minutes: also wake an always-on agent that's open in Copilot but has had no turn for
// that long. Off by default: an agent whose loop runs elsewhere (a scheduled task, say) is often quiet in its chat.
export const QUIET_CHOICES = Object.freeze([30, 60, 120, 240]);
// Stopped for this long before Atlas wakes it, so an app restart or a short gap doesn't count.
export const STOP_GRACE_MS = 5 * 60_000;
// After a wake that didn't work, the next try waits this long, and there are at most this many tries a day.
export const RETRY_MS = 30 * 60_000;
export const MAX_WAKES_PER_DAY = 3;
// A wake worked if the agent came up within this long of Atlas sending its message (or of Atlas getting the job).
export const WAKE_WINDOW_MS = 10 * 60_000;
// Atlas reports back within this long of getting the job, or the wake didn't happen.
export const REPORT_WINDOW_MS = 15 * 60_000;
// A wake job Atlas didn't get to in this long didn't happen.
export const WAKE_JOB_MS = 60 * 60_000;
// A bubble is one short line; Atlas writes a new one when the agent did something since.
export const BUBBLE_MAX = 140;
// The wake message the user can write instead of the default.
export const MESSAGE_MAX = 1000;
export const MAX_ALWAYS_ON = 12;

const minutesText = (m) => (m % 60 ? `${m} minutes` : m === 60 ? "an hour" : `${m / 60} hours`);
const hhmm = (t) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Whether the hub watches always-on agents now: in working hours on weekdays, never at night. */
export function inWatchHours(now, s) {
  const day = localDate(now);
  if (isWeekend(day) || inQuietHours(now)) return false;
  return now >= timeOn(day, s.work_from) && now < timeOn(day, s.work_until);
}

/**
 * Where an always-on agent stands. Its session has to be open in the Copilot app: one that isn't runs nothing until
 * something messages it. With a quiet rule, an open session that has had no turn for that long counts as stopped too,
 * and so does one whose last turn failed. A session that waits on the user, or that can't be woken, never does.
 * @returns {{ state: string, wakeable: boolean, reason?: string, why?: string, rule?: string }}
 *   state: working, idle, needs, stopped, no-session, archived or gone
 */
export function agentState({ sessionId, view = null, appSession = null, known = true, quietMinutes = null, now = Date.now() }) {
  if (!sessionId) return { state: "no-session", wakeable: false, why: "It has no session of its own to wake." };
  if (appSession?.archived) return { state: "archived", wakeable: false, why: "Its session is archived in the Copilot app." };
  if (!known && !view) return { state: "gone", wakeable: false, why: "The hub can't find its session." };
  if (view?.state === "needs_input") return { state: "needs", wakeable: false, why: "It waits on you." };
  if (!view?.live) return { state: "stopped", wakeable: true, rule: "open", reason: "it wasn't open in the Copilot app" };
  if (view.state === "working") return { state: "working", wakeable: true };
  if (view.state === "error") return { state: "stopped", wakeable: true, rule: "error", reason: "its last turn failed" };
  if (quietMinutes && now - ms(view.lastEventAt) >= quietMinutes * 60_000) {
    return { state: "stopped", wakeable: true, rule: "quiet", reason: `it had no turn for ${minutesText(quietMinutes)}` };
  }
  return { state: "idle", wakeable: true };
}

/**
 * Whether Atlas should wake an always-on agent now: it has been stopped past the grace period, in watch hours, with no
 * wake under way, fewer than MAX_WAKES_PER_DAY today, and RETRY_MS since the last one.
 * @param {object[]} wakes  this agent's wakes, newest first
 * @returns {string|null}  null when it's due, else why not
 */
export function wakeBlock({ stoppedSince, wakes = [], now, watching }) {
  if (!stoppedSince) return "it's running";
  if (!watching) return "outside working hours";
  if (now - stoppedSince < STOP_GRACE_MS) return "stopped for less than 5 minutes";
  if (wakes.some((w) => !w.outcome)) return "a wake is under way";
  const today = localDate(now);
  const todays = wakes.filter((w) => localDate(w.createdAt) === today);
  if (todays.length >= MAX_WAKES_PER_DAY) return `${MAX_WAKES_PER_DAY} tries today`;
  if (wakes[0] && now - wakes[0].createdAt < RETRY_MS) return "it was woken less than 30 minutes ago";
  return null;
}

/** What Atlas sends a stopped always-on agent unless the user wrote their own message. */
export function defaultWakeMessage({ description = null, reason }) {
  const job = description ? cut(plain(description), 300) : null;
  return [
    `You're one of the user's always-on agents on Agent Hub, and you had stopped (${reason}).`,
    job ? `Your job, as the dashboard describes it: "${job}".` : null,
    "Please carry on with it. If a loop or schedule of yours stopped, start it again.",
    "Then reply with one line on what you're doing today.",
  ].filter(Boolean).join(" ");
}

/**
 * How a wake went, once it's settled: "woke" when the agent came up again (its session open, or Atlas's message
 * arrived in it; with the quiet or error rule, anything it did after the wake), else "missed" with why. null while
 * it's still under way. An agent that came back before Atlas started on the job came back by itself ("itself"):
 * Atlas then sends nothing.
 * @param {object} w          the wake record
 * @param {object} p
 * @param {boolean} p.live    the agent's session is open now
 * @param {string|null} p.lastEventAt  its latest event
 * @param {{from, at}[]} p.received    messages its session got from other sessions (reducer fromAgents)
 * @param {object|null} p.job the wake job's outbox message to Atlas (delivered once Atlas's turn on it started)
 */
export function wakeOutcome(w, { live = false, lastEventAt = null, received = [], job = null, now = Date.now(), atlas = "Atlas" }) {
  if (w.outcome) return null;
  const got = received.some((f) => f.from === w.atlasId && ms(f.at) >= w.createdAt - 60_000);
  if (got) return { outcome: "woke", how: "message" };
  const up = w.rule === "open" ? live : live && ms(lastEventAt) > w.createdAt;
  if (up) return { outcome: "woke", how: w.reportedAt || w.deliveredAt || job?.status === "delivered" ? "atlas" : "itself" };
  if (w.sent === false) return { outcome: "missed", reason: `${atlas} couldn't send it${w.report ? `: ${w.report}` : ""}` };
  if (job && ["expired", "failed", "cancelled"].includes(job.status)) {
    return { outcome: "missed", reason: job.status === "expired" ? `${atlas} didn't pick up the job in time` : `${atlas} couldn't take the job` };
  }
  if (w.reportedAt) {
    return now - w.reportedAt >= WAKE_WINDOW_MS ? { outcome: "missed", reason: `${atlas} sent its message at ${hhmm(w.reportedAt)}, but it didn't come up` } : null;
  }
  // When the hub first saw Atlas's turn on the job start (the hub's own clock).
  if (w.deliveredAt) {
    return now - w.deliveredAt >= REPORT_WINDOW_MS ? { outcome: "missed", reason: `${atlas} got the job at ${hhmm(w.deliveredAt)} but didn't report sending the message` } : null;
  }
  return now - w.createdAt >= WAKE_JOB_MS ? { outcome: "missed", reason: `${atlas} didn't get to the job within an hour` } : null;
}

/**
 * The bubble: Atlas's line when it wrote one today, else the agent's own latest line today (a result, or what it set
 * out to do; what it's working on while it works), else none.
 * @param {{text, at}|null} latest  the agent's latest result or intent today (the hub finds it in its sessions)
 * @returns {{ text: string, at: string, by: "atlas"|"hub" }|null}
 */
export function bubbleFor({ bubble = null, agent = null, latest = null, now = Date.now() }) {
  const today = localDate(now);
  if (bubble?.text && localDate(bubble.at) === today) return { text: bubble.text, at: new Date(bubble.at).toISOString(), by: "atlas" };
  if (!agent?.lastEventAt || localDate(ms(agent.lastEventAt)) !== today) return null;
  const working = agent.status === "working" ? agent.workLine || agent.nowLine : null;
  const waiting = agent.status === "needs" ? agent.nowLine : null;
  const text = waiting || working || latest?.text || null;
  if (!text) return null;
  return { text: cut(plain(text), BUBBLE_MAX), at: !working && !waiting && latest?.at ? latest.at : agent.lastEventAt, by: "hub" };
}

/** Whether Atlas should write a new bubble: the agent did something today since its last one. */
export function bubbleDue({ bubble = null, lastEventAt = null, now = Date.now() }) {
  const today = localDate(now);
  if (!lastEventAt || localDate(ms(lastEventAt)) !== today) return false;
  return !bubble || localDate(bubble.at) !== today || ms(lastEventAt) > bubble.at;
}
