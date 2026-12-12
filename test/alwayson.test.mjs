import test from "node:test";
import assert from "node:assert/strict";
import { agentState, wakeBlock, wakeOutcome, bubbleFor, pickEmoji, loopPasses, loopHealth, watchMinutes, ALWAYS_ON_EMOJI, STOP_GRACE_MS } from "../hub/alwayson.mjs";

const at = (d, hh, mm = 0) => new Date(2026, 10, d, hh, mm).getTime();
const NOW = at(24, 10, 0);
const iso = (t) => new Date(t).toISOString();

test("an always-on agent counts as stopped when its last turn failed or was cut off, or by the rules you chose; a session the app closed after its turn is idle", () => {
  const state = (view, extra = {}) => agentState({ sessionId: "s1", view, now: NOW, ...extra }).state;
  assert.equal(state({ live: false, state: "offline" }), "idle", "the app closes idle sessions by itself");
  assert.equal(state(null), "idle", "not open, nothing wrong");
  assert.equal(state({ live: false, state: "idle", error: { at: iso(NOW) } }), "stopped", "its last turn failed");
  assert.equal(state({ live: false, state: "idle", cutOffAt: iso(NOW) }), "stopped", "cut off mid-turn");
  assert.equal(state({ live: false, state: "needs_input", cutOffAt: iso(NOW) }), "needs", "a question it left open still waits on you");
  assert.equal(state({ live: true, state: "idle", lastEventAt: iso(at(24, 6)) }), "idle", "quiet for hours is fine by default");
  assert.equal(state({ live: true, state: "idle", lastEventAt: iso(at(24, 9)) }, { quietMinutes: 60 }), "stopped", "with the quiet rule");
  assert.equal(state({ state: "idle" }, { loop: { stale: true, minutes: 60 } }), "stopped", "its loop stopped");
  assert.equal(state({ state: "working" }, { loop: { stale: true, minutes: 60 } }), "working", "working now");
  assert.deepEqual([agentState({ sessionId: null }).wakeable, agentState({ sessionId: "s1", appSession: { archived: true } }).wakeable], [false, false]);
});

test("the loop check reads a loop's passes from its file's last lines, and only their times, a short outcome and an exit code", () => {
  const passes = loopPasses([
    '{"runId":"a","startedUtc":"2026-11-24T17:05:00Z","completedUtc":"2026-11-24T17:32:00Z","outcome":"completed","exitCode":0,"error":null,"log":"C:\\\\x\\\\a.jsonl"}',
    "not json",
    '{"startedUtc":"2026-11-24T17:25:00Z","outcome":"skipped-locked"}',
    '{"startedUtc":"2026-11-24T17:45:00Z","outcome":"failed","exitCode":1,"error":"secret things"}',
    '{"note":"no outcome"}',
    '{"startedUtc":"2026-11-24T18:05:00Z","outcome":"Exit 1 because <of> stuff","exitCode":2}',
  ].join("\n"));
  assert.deepEqual(passes.map((p) => [p.outcome, p.exitCode]), [["completed", 0], ["skipped-locked", null], ["failed", 1], [null, 2]]);
  assert.ok(passes.every((p) => !("error" in p) && !("log" in p)));
  const h = (list, extra = {}) => loopHealth({ passes: loopPasses(list.join("\n")), signAt: at(24, 9, 50), minutes: 60, now: NOW, ...extra });
  const line = (outcome, exitCode = 0) => JSON.stringify({ startedUtc: iso(at(24, 9)), outcome, exitCode });
  assert.deepEqual([h([line("completed")]).stale, h([line("completed")], { now: at(24, 10, 50) }).stale], [false, true], "no sign of life for 60 minutes");
  assert.equal(h([line("failed", 1), line("timeout"), line("failed", 1)]).failing, true, "its last 3 passes failed");
  // A skipped pass (another held the lock) isn't a pass: it neither fails nor ends a run of failures.
  assert.equal(h([line("completed"), line("failed", 1), line("skipped-locked"), line("failed", 1)]).failing, false);
  const skips = h([line("timeout"), line("skipped-locked"), line("timeout"), line("skipped-locked"), line("timeout"), line("skipped-locked")]);
  assert.deepEqual([skips.failing, skips.failedRun, skips.last.outcome, skips.passesToday], [true, 3, "timeout", 3]);
  // Skipped or failed is judged on the whole outcome, before it's cut down for the dashboard.
  const long = h([line("failed: the pass hit an error (exit 2)"), line("timed out after 2 hours"), line("Failure"), line("skipped: couldn't take the lock")]);
  assert.deepEqual([long.failing, long.failedRun, long.last.outcome], [true, 3, "Failure"]);
  assert.equal(h([line("failsafe-ok")]).failedRun, 0, "only a failing word");
  assert.equal(h([line("completed"), line("failed", 1)]).passesToday, 2);
  // On the hub's working hours, nights and weekends don't count: a PC that slept didn't stop the loop.
  const hours = { work_from: "08:00", work_until: "18:00" };
  const on = (signAt, now) => loopHealth({ passes: [], signAt, minutes: 60, hours, now });
  assert.deepEqual([on(at(27, 17, 45), at(30, 8, 30)).stale, on(at(27, 17, 45), at(30, 8, 30)).overdue], [false, true], "Friday 17:45 to Monday 8:30 is 45 minutes of working hours");
  assert.equal(on(at(27, 17, 45), at(30, 8, 46)).stale, true);
  assert.deepEqual([on(at(24, 18, 30), at(25, 8, 59)).stale, on(at(24, 18, 30), at(25, 9, 0)).stale], [false, true], "a weekday night");
  assert.equal(watchMinutes(at(27, 17), at(30, 9), hours), 120);
});

test("Atlas wakes a stopped agent after 5 minutes, in working hours, one wake at a time, 30 minutes apart and 3 times a day", () => {
  const block = (p) => wakeBlock({ stoppedSince: NOW - STOP_GRACE_MS, wakes: [], now: NOW, watching: true, ...p });
  assert.equal(block({}), null);
  assert.equal(block({ stoppedSince: NOW - 60_000 }), "stopped for less than 5 minutes");
  assert.equal(block({ watching: false }), "outside working hours");
  assert.equal(block({ wakes: [{ createdAt: NOW - 60_000, outcome: null }] }), "a wake is under way");
  assert.equal(block({ wakes: [{ createdAt: NOW - 20 * 60_000, outcome: "missed" }] }), "it was woken less than 30 minutes ago");
  const three = [at(24, 9, 30), at(24, 9), at(24, 8, 30)].map((createdAt) => ({ createdAt, outcome: "missed" }));
  assert.equal(block({ wakes: three }), "3 tries today");
  assert.equal(block({ wakes: three.map((w) => ({ ...w, createdAt: w.createdAt - 24 * 3600_000 })) }), null, "a new day");
});

test("a wake counts as Atlas's only once Atlas was on it; an agent back before that came back by itself", () => {
  const w = { createdAt: NOW, rule: "cutoff", atlasId: "atlas", sent: null, reportedAt: null, deliveredAt: null, outcome: null };
  const turn = iso(NOW + 30_000);
  assert.deepEqual(wakeOutcome(w, { live: true, lastEventAt: turn, job: { status: "pending" }, now: NOW + 60_000 }), { outcome: "woke", how: "itself" });
  assert.deepEqual(wakeOutcome({ ...w, deliveredAt: NOW + 30_000 }, { live: true, lastEventAt: turn, now: NOW + 60_000 }), { outcome: "woke", how: "atlas" });
  assert.equal(wakeOutcome(w, { live: true, lastEventAt: iso(NOW - 60_000), job: { status: "pending" }, now: NOW + 60_000 }), null, "open, but no turn since");
  assert.deepEqual(wakeOutcome(w, { received: [{ from: "atlas", at: iso(NOW + 90_000) }], now: NOW + 2 * 60_000 }), { outcome: "woke", how: "message" });
  assert.equal(wakeOutcome(w, { received: [{ from: "atlas", at: iso(NOW - 30 * 60_000) }], job: { status: "claimed" }, now: NOW + 60_000 }), null,
    "a message from an earlier wake doesn't count");
  const pending = { job: { status: "pending" }, now: NOW + 2 * 60_000 };
  assert.deepEqual(wakeOutcome({ ...w, rule: "loop", loopWhy: "stale" }, { loop: { signAt: NOW + 60_000, failedRun: 0 }, ...pending }), { outcome: "woke", how: "itself" },
    "its loop showed life again");
  // A failing loop's folder stays busy: only a good pass that ended after the wake counts.
  const failing = { ...w, rule: "loop", loopWhy: "failing" };
  const lastPass = (outcome, end) => ({ startedAt: iso(NOW - 10 * 60_000), completedAt: iso(end), outcome });
  assert.equal(wakeOutcome(failing, { loop: { signAt: NOW + 60_000, failedRun: 3, last: lastPass("failed", NOW - 60_000) }, ...pending }), null, "busy, but still failing");
  assert.equal(wakeOutcome(failing, { loop: { signAt: NOW + 60_000, failedRun: 4, last: lastPass("failed", NOW + 60_000) }, ...pending }), null, "another failed pass");
  assert.deepEqual(wakeOutcome(failing, { loop: { signAt: NOW + 60_000, failedRun: 0, last: lastPass("completed", NOW + 60_000) }, ...pending }), { outcome: "woke", how: "itself" });
  assert.match(wakeOutcome({ ...w, sent: false, report: "the session is archived" }, { now: NOW + 60_000 }).reason, /couldn't send it: the session is archived/);
});

test("the bubble is Atlas's line from today, else the agent's own: its question, what it's working on, its latest result, or its loop's last pass", () => {
  const today = new Date(NOW - 3600_000).toISOString();
  const agent = { status: "idle", lastEventAt: today, nowLine: "1 result to review" };
  const latest = { text: "Reviewed two pull requests.", at: today };
  const loop = { last: { startedAt: iso(at(24, 9, 45)), outcome: "completed" } };
  assert.equal(bubbleFor({ bubble: { text: "I'm on it.", at: NOW - 60_000 }, agent, now: NOW }).by, "atlas");
  assert.equal(bubbleFor({ bubble: { text: "Yesterday's", at: NOW - 24 * 3600_000 }, agent, latest, now: NOW }).text, "Reviewed two pull requests.");
  assert.equal(bubbleFor({ agent: { ...agent, status: "working", workLine: "Adding tests" }, latest, now: NOW }).text, "Adding tests");
  const quiet = { ...agent, lastEventAt: new Date(NOW - 24 * 3600_000).toISOString() };
  assert.equal(bubbleFor({ agent: quiet, latest, now: NOW }), null, "nothing yet today");
  assert.deepEqual(bubbleFor({ agent: quiet, loop, now: NOW }), { text: "Its last loop pass: completed.", at: loop.last.startedAt, by: "loop" }, "a quiet chat, a busy loop");
});

test("each new always-on agent gets an emoji no other has, until they run out", () => {
  assert.equal(pickEmoji([]), "🦉");
  assert.equal(pickEmoji(["🦉"]), "🦊");
  assert.ok(ALWAYS_ON_EMOJI.some((e) => e.emoji === pickEmoji(ALWAYS_ON_EMOJI.map((x) => x.emoji))));
});
