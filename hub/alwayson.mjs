// Always-on agents (0.13): agents the user marks to keep running. Each is pinned at the top of Team, Today and the home
// page with a cute emoji and a bubble saying what it's doing today, and Atlas wakes it when it stops. The user's mark,
// made in their signed-in browser, is their standing request for that; every wake shows on the hub and in Atlas's chat.
// The rules live here; the hub (server.mjs) keeps the marks, bubbles and wakes and does the sending.
import { cut } from "./reducer.mjs";
import { plain, ms, OVERDUE_MS } from "./model.mjs";
import { localDate, timeOn, isWeekend, inQuietHours, addDays, QUIET_FROM, QUIET_UNTIL } from "./planner.mjs";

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

// The quiet rule's choices, in minutes: also wake an always-on agent that has had no turn for that long. Off by
// default: an agent whose loop runs elsewhere (a scheduled task, say) is often quiet in its chat.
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
 * The minutes of watch hours (inWatchHours) from one time to another, counted back from `to` and stopping once they
 * reach `cap`. The loop check's clock: a PC that slept through the night or the weekend didn't stop the loop.
 */
export function watchMinutes(from, to, s, cap = Infinity) {
  if (!(to > from)) return 0;
  const first = localDate(from);
  let day = localDate(to);
  let total = 0;
  for (let i = 0; i < 400 && total < cap; i++) {
    if (!isWeekend(day)) {
      const start = Math.max(from, timeOn(day, s.work_from), timeOn(day, QUIET_UNTIL));
      const end = Math.min(to, timeOn(day, s.work_until), timeOn(day, QUIET_FROM));
      if (end > start) total += (end - start) / 60_000;
    }
    if (day <= first) break;
    day = addDays(day, -1);
  }
  return total;
}

/**
 * Where an always-on agent stands. Stopped means its last turn failed, or its turn was cut off mid-way (the app
 * restarting or crashing), or its own schedule says so (overdue, or its latest run failed; on unless you turn it off),
 * or one of your rules for it holds: its loop stopped (the loop check), or it had no turn for that long (the quiet
 * rule). A session the app closed after its turn ended is idle, not stopped: the app closes idle sessions by itself.
 * A paused schedule never counts. A session that waits on you, or can't be woken, never counts.
 * @param {object[]} schedules  its own schedules, as the model lists them (paused ones are skipped)
 * @param {number} scheduleSince  when a wake last woke it (scheduleStop)
 * @param {object|null} loop  the loop check's state (loopHealth), when you set one
 * @returns {{ state: string, wakeable: boolean, reason?: string, why?: string, rule?: string }}
 *   state: working, idle, needs, stopped, no-session, archived or gone
 */
export function agentState({ sessionId, view = null, appSession = null, known = true, quietMinutes = null, schedules = [], scheduleCheck = true, scheduleSince = 0, loop = null, now = Date.now() }) {
  if (!sessionId) return { state: "no-session", wakeable: false, why: "It has no session of its own to wake." };
  if (appSession?.archived) return { state: "archived", wakeable: false, why: "Its session is archived in the Copilot app." };
  if (!known && !view) return { state: "gone", wakeable: false, why: "The hub can't find its session." };
  if (view?.state === "needs_input") return { state: "needs", wakeable: false, why: "It waits on you." };
  if (view?.state === "working") return { state: "working", wakeable: true };
  if (view?.error || view?.state === "error") return { state: "stopped", wakeable: true, rule: "error", reason: "its last turn failed" };
  if (view?.cutOffAt) return { state: "stopped", wakeable: true, rule: "cutoff", reason: "its turn was cut off (the app restarted or crashed)" };
  const sched = scheduleCheck ? scheduleStop(schedules, scheduleSince) : null;
  if (sched) return { state: "stopped", wakeable: true, rule: "schedule", scheduleWhy: sched.why, scheduleId: sched.id, reason: sched.reason };
  if (loop?.stale) return { state: "stopped", wakeable: true, rule: "loop", loopWhy: "stale", reason: `its loop hasn't run for ${minutesText(loop.minutes)} of working hours` };
  if (loop?.failing) return { state: "stopped", wakeable: true, rule: "loop", loopWhy: "failing", reason: `its last ${loop.failedRun} loop passes failed` };
  if (quietMinutes && now - ms(view?.lastEventAt) >= quietMinutes * 60_000) {
    return { state: "stopped", wakeable: true, rule: "quiet", reason: `it had no turn for ${minutesText(quietMinutes)}` };
  }
  return { state: "idle", wakeable: true };
}

// ---------- the schedule rule ----------
// An agent with schedules of its own (session automations in its chat, or a Project member's) has stopped when one of
// them is overdue (the model's word: more than 5 minutes past its next run, never when paused) or its latest run
// failed. A paused schedule never counts, and one blocked on the user (trust, a permission) waits on them instead.

/** A schedule's name as the dashboard shows it: one short line, nothing that reads as more than a name. */
export const scheduleLabel = (s) => cut(plain(s?.name || s?.text || "").replace(/["\u201c\u201d]/g, "'"), 60) || "its schedule";

// What a wake says about a schedule: its timing as the hub writes it from the app's fields ("every 20 min"), never its
// name or its session's title, which an agent can set; Atlas sends the wake as the user's request.
const timingOf = (s) => {
  const t = String(s?.text || "").trim();
  return /^[\w :,.*/-]{1,40}$/.test(t) ? `${t[0].toLowerCase()}${t.slice(1)}` : null;
};

/**
 * The first of an agent's own schedules that says it stopped, with why and a reason the hub wrote, else null.
 * @param {number} since  when a wake last reached the agent (wakeCovers). A miss or a failure that began before then
 *   (it became overdue, 5 minutes after its due time; or its run ended failed) was the agent's to see to: the failed run
 *   stays the latest until the next and a stuck schedule stays overdue, so they'd otherwise have it woken all day for
 *   the same thing. One that began after counts again.
 */
export function scheduleStop(schedules = [], since = 0) {
  const counts = (on, at) => on && !(since && at && at <= since);
  for (const s of schedules || []) {
    if (!s?.id || s.paused || s.blocked) continue;
    const which = timingOf(s) ? `its schedule (${timingOf(s)})` : "one of its schedules";
    if (counts(s.overdue, s.nextRunAt ? ms(s.nextRunAt) + OVERDUE_MS : 0)) return { id: s.id, why: "overdue", reason: `${which} is overdue` };
    if (counts(s.failing, ms(s.latestRun?.completedAt || s.latestRun?.at))) return { id: s.id, why: "failed", reason: `the last run of ${which} failed` };
  }
  return null;
}

/** Whether a settled wake reached the agent: Atlas's message arrived, or Atlas reported sending it. */
export const wakeCovers = (w) => w?.outcome === "woke" && (w.how === "message" || w.sent === true);

// ---------- the loop check ----------
// An agent whose real work runs outside its chat (a scheduled task that starts headless passes, say) can name a file
// that loop writes on every pass. Any change in that file's folder is a sign of life (a pass's own log, while it
// runs), so a long pass isn't taken for a stop. JSON lines with an outcome tell how each pass went.

export const LOOP_MINUTES = 60;
export const LOOP_FAILS = 3;
// Outcomes that mean a pass failed, such as "failed", "error: …" or "timed out". One that was skipped (another pass
// held the lock) didn't fail, and isn't a pass at all.
const FAILED_PASS = /^(?:fail(?:ed|ure|s)?|error(?:ed|s)?|timeout|timed[ _-]?out|crash(?:ed)?|abort(?:ed)?)\b/i;
const SKIPPED_PASS = /^skip/i;
const isoOf = (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);

/**
 * The passes a loop's file records, from its last lines: JSON lines with an outcome or an exit code, oldest first.
 * Whether a pass was skipped or failed is judged on its whole outcome; only a short outcome word is kept.
 */
export function loopPasses(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let r;
    try {
      r = JSON.parse(t);
    } catch {
      continue;
    }
    if (!r || typeof r !== "object") continue;
    const raw = typeof r.outcome === "string" ? r.outcome : typeof r.status === "string" ? r.status : null;
    const word = raw?.trim() || null;
    const exitCode = Number.isInteger(r.exitCode) ? r.exitCode : null;
    if (!word && exitCode === null) continue;
    const skipped = !!word && SKIPPED_PASS.test(word);
    out.push({
      startedAt: isoOf(r.startedUtc ?? r.startedAt ?? r.started_at),
      completedAt: isoOf(r.completedUtc ?? r.completedAt ?? r.completed_at),
      // Only a short word, never free text, reaches the dashboard.
      outcome: word && /^[\w .:-]{1,40}$/.test(word) ? word : null,
      exitCode,
      skipped,
      failed: !skipped && ((!!word && FAILED_PASS.test(word)) || (exitCode !== null && exitCode !== 0)),
    });
  }
  return out;
}

// A pass that was skipped (another one held the lock) isn't a pass: it neither failed nor ends a run of failures.
const skippedPass = (p) => !!p.skipped;
const failedPass = (p) => !!p.failed;

/**
 * How a loop is doing: when it last showed life, its last pass, how many passes in a row failed, and whether it's
 * stale (no sign of life for `minutes` of watch hours: given the hub's settings as `hours`, else of any hours), overdue
 * (none for `minutes` on the clock, which outside watch hours isn't a stop) or failing (the last LOOP_FAILS passes
 * failed).
 */
export function loopHealth({ passes = [], signAt = 0, minutes = LOOP_MINUTES, hours = null, now = Date.now() }) {
  const real = passes.filter((p) => !skippedPass(p));
  let failedRun = 0;
  for (let i = real.length - 1; i >= 0 && failedPass(real[i]); i--) failedRun += 1;
  const today = localDate(now);
  const todays = real.filter((p) => p.startedAt && localDate(ms(p.startedAt)) === today);
  return {
    minutes,
    signAt,
    last: real.at(-1) || null,
    failedRun,
    failing: failedRun >= LOOP_FAILS,
    stale: hours ? watchMinutes(signAt, now, hours, minutes) >= minutes : now - signAt >= minutes * 60_000,
    overdue: now - signAt >= minutes * 60_000,
    passesToday: todays.length,
    failedToday: todays.filter(failedPass).length,
  };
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
    "Please carry on with it. If a loop of yours stopped by itself, start it again,",
    "but never resume or recreate a schedule or loop the user paused or removed.",
    "Then reply with one line on what you're doing today.",
  ].filter(Boolean).join(" ");
}

/**
 * How a wake went, once it's settled: "woke" when the agent came up again (Atlas's message arrived in it, it took a
 * turn after the wake, or, for the loop check, its loop came back: a stale loop showed life again, or a failing one
 * finished a pass after the wake without failing; for its schedule, the schedule ran again, or, when its last run
 * had failed, a run after the wake didn't), else "missed" with why, or "cancelled" when the user paused the schedule
 * it named before Atlas sent it. null while it's still under way. An agent that came back before Atlas started on the
 * job came back by itself ("itself"): Atlas then sends nothing.
 * @param {object} w          the wake record
 * @param {object} p
 * @param {boolean} p.live    the agent's session is open now
 * @param {string|null} p.lastEventAt  its latest event
 * @param {{from, at}[]} p.received    messages its session got from other sessions (reducer fromAgents)
 * @param {object|null} p.job the wake job's outbox message to Atlas (delivered once Atlas's turn on it started)
 * @param {object|null} p.loop the loop check's state now (loopHealth), when it has one
 * @param {object|null} p.schedule the schedule a schedule wake named, as the model lists it now (paused ones too), or
 *   null when this read doesn't have it: that alone settles nothing
 */
export function wakeOutcome(w, { live = false, lastEventAt = null, received = [], job = null, loop = null, schedule = null, now = Date.now(), atlas = "Atlas" }) {
  if (w.outcome) return null;
  const got = received.some((f) => f.from === w.atlasId && ms(f.at) >= w.createdAt - 60_000);
  if (got) return { outcome: "woke", how: "message" };
  // A paused schedule never counts: once the user pauses the one the wake named, it's called off, unless Atlas already
  // sent it. Only a read that has it paused says so: one that misses it (the app's data half-read) settles nothing.
  if (w.rule === "schedule" && schedule?.paused && !w.reportedAt) return { outcome: "cancelled", reason: "the user paused its schedule" };
  // A failing loop's folder stays busy, so only a good pass that ended after the wake says it's back.
  const loopBack = w.rule === "loop" && !!loop && !loop.missing && (w.loopWhy === "failing"
    ? loop.failedRun === 0 && ms(loop.last?.completedAt || loop.last?.startedAt) > w.createdAt
    : loop.signAt > w.createdAt);
  // Its schedule runs in its chat, so a turn alone (a run that failed again, say) doesn't say it's back.
  const scheduleBack = w.rule === "schedule" && !!schedule && !schedule.paused && (w.scheduleWhy === "failed"
    ? !schedule.failing && ms(schedule.latestRun?.completedAt || schedule.latestRun?.at) > w.createdAt
    : !schedule.overdue && ms(schedule.lastRunAt || schedule.latestRun?.at) > w.createdAt);
  // Wakes from 0.13.0 counted a session that opened again; since 0.13.1 it takes a turn (or its loop comes back).
  const up = w.rule === "open" ? live : w.rule === "schedule" ? scheduleBack : (live && ms(lastEventAt) > w.createdAt) || loopBack;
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
 * The bubble: Atlas's line when it wrote one today, else the agent's own latest line today (what it waits on you
 * for, what it's working on, or its latest result or intent), else how its loop's last pass today went, else none.
 * @param {{text, at}|null} latest  the agent's latest result or intent today (the hub finds it in its sessions)
 * @param {object|null} loop        the loop check's state (loopHealth), when you set one
 * @returns {{ text: string, at: string, by: "atlas"|"hub"|"loop" }|null}
 */
export function bubbleFor({ bubble = null, agent = null, latest = null, loop = null, now = Date.now() }) {
  const today = localDate(now);
  if (bubble?.text && localDate(bubble.at) === today) return { text: bubble.text, at: new Date(bubble.at).toISOString(), by: "atlas" };
  const pass = loop?.last?.startedAt && localDate(ms(loop.last.startedAt)) === today ? loop.last : null;
  const fromLoop = pass ? { text: `Its last loop pass${pass.outcome ? `: ${pass.outcome}` : ""}.`, at: pass.startedAt, by: "loop" } : null;
  if (!agent?.lastEventAt || localDate(ms(agent.lastEventAt)) !== today) return fromLoop;
  const working = agent.status === "working" ? agent.workLine || agent.nowLine : null;
  const waiting = agent.status === "needs" ? agent.nowLine : null;
  const text = waiting || working || latest?.text || null;
  if (!text) return fromLoop;
  return { text: cut(plain(text), BUBBLE_MAX), at: !working && !waiting && latest?.at ? latest.at : agent.lastEventAt, by: "hub" };
}

/** Whether Atlas should write a new bubble: the agent did something today since its last one. */
export function bubbleDue({ bubble = null, lastEventAt = null, now = Date.now() }) {
  const today = localDate(now);
  if (!lastEventAt || localDate(ms(lastEventAt)) !== today) return false;
  return !bubble || localDate(bubble.at) !== today || ms(lastEventAt) > bubble.at;
}
