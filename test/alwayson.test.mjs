import test from "node:test";
import assert from "node:assert/strict";
import { agentState, wakeBlock, wakeOutcome, bubbleFor, pickEmoji, ALWAYS_ON_EMOJI, STOP_GRACE_MS } from "../hub/alwayson.mjs";

const at = (d, hh, mm = 0) => new Date(2026, 10, d, hh, mm).getTime();
const NOW = at(24, 10, 0);

test("an always-on agent counts as stopped only when its session isn't open, or by the rules you chose; never while it waits on you", () => {
  const state = (view, extra = {}) => agentState({ sessionId: "s1", view, now: NOW, ...extra }).state;
  assert.equal(state(null), "stopped", "not open in Copilot");
  assert.equal(state({ live: false, state: "needs_input" }), "needs", "a question it left open still waits on you");
  assert.equal(state({ live: true, state: "idle", lastEventAt: new Date(at(24, 6)).toISOString() }), "idle", "quiet for hours is fine by default");
  assert.equal(state({ live: true, state: "idle", lastEventAt: new Date(at(24, 9)).toISOString() }, { quietMinutes: 60 }), "stopped", "with the quiet rule");
  assert.equal(state({ live: true, state: "error" }), "stopped");
  assert.deepEqual([agentState({ sessionId: null }).wakeable, agentState({ sessionId: "s1", appSession: { archived: true } }).wakeable], [false, false]);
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
  const w = { createdAt: NOW, rule: "open", atlasId: "atlas", sent: null, reportedAt: null, deliveredAt: null, outcome: null };
  assert.deepEqual(wakeOutcome(w, { live: true, job: { status: "pending" }, now: NOW + 60_000 }), { outcome: "woke", how: "itself" });
  assert.deepEqual(wakeOutcome({ ...w, deliveredAt: NOW + 30_000 }, { live: true, now: NOW + 60_000 }), { outcome: "woke", how: "atlas" });
  assert.deepEqual(wakeOutcome(w, { received: [{ from: "atlas", at: new Date(NOW + 90_000).toISOString() }], now: NOW + 2 * 60_000 }), { outcome: "woke", how: "message" });
  assert.equal(wakeOutcome(w, { received: [{ from: "atlas", at: new Date(NOW - 30 * 60_000).toISOString() }], job: { status: "claimed" }, now: NOW + 60_000 }), null,
    "a message from an earlier wake doesn't count");
  assert.match(wakeOutcome({ ...w, sent: false, report: "the session is archived" }, { now: NOW + 60_000 }).reason, /couldn't send it: the session is archived/);
});

test("the bubble is Atlas's line from today, else the agent's own: its question, what it's working on, or its latest result", () => {
  const today = new Date(NOW - 3600_000).toISOString();
  const agent = { status: "idle", lastEventAt: today, nowLine: "1 result to review" };
  const latest = { text: "Reviewed two pull requests.", at: today };
  assert.equal(bubbleFor({ bubble: { text: "I'm on it.", at: NOW - 60_000 }, agent, now: NOW }).by, "atlas");
  assert.equal(bubbleFor({ bubble: { text: "Yesterday's", at: NOW - 24 * 3600_000 }, agent, latest, now: NOW }).text, "Reviewed two pull requests.");
  assert.equal(bubbleFor({ agent: { ...agent, status: "working", workLine: "Adding tests" }, latest, now: NOW }).text, "Adding tests");
  assert.equal(bubbleFor({ agent: { ...agent, lastEventAt: new Date(NOW - 24 * 3600_000).toISOString() }, latest, now: NOW }), null, "nothing yet today");
});

test("each new always-on agent gets an emoji no other has, until they run out", () => {
  assert.equal(pickEmoji([]), "🦉");
  assert.equal(pickEmoji(["🦉"]), "🦊");
  assert.ok(ALWAYS_ON_EMOJI.some((e) => e.emoji === pickEmoji(ALWAYS_ON_EMOJI.map((x) => x.emoji))));
});
