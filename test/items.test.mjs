import test from "node:test";
import assert from "node:assert/strict";
import { buildItems } from "../hub/items.mjs";

const NOW = Date.parse("2026-11-21T06:00:00Z");
const DAY = 24 * 3600_000;
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const other = { id: "other", kind: "other", label: "Other sessions" };

function view(id, extra = {}) {
  return {
    id,
    title: id,
    state: "idle",
    waiting: [],
    intent: null,
    intentAt: null,
    lastAssistant: null,
    lastUser: null,
    task: null,
    error: null,
    todos: null,
    lastEventAt: ago(5),
    live: false,
    isCoordinator: false,
    group: other,
    ...extra,
  };
}

const project = { id: "coord", kind: "project", label: "Launch v2" };
const sessions = () => [
  view("coord", { title: "Launch v2", isCoordinator: true, group: { ...project } }),
  view("api", { title: "API work", group: project, state: "working", intent: "Writing handlers", intentAt: ago(1), lastEventAt: ago(1) }),
  view("docs", { title: "Docs", group: project, state: "done", task: { summary: "Docs written", success: true } }),
  view("ask", {
    title: "Pick a DB",
    state: "needs_input",
    waiting: [{ requestId: "q1", kind: "question", text: "SQLite or Postgres?", since: ago(12) }],
  }),
  view("solo", { title: "Fix flaky test", state: "working", todos: { total: 3, done: 1, items: [
    { id: "a", title: "Reproduce", status: "done" },
    { id: "b", title: "Fix", status: "in_progress" },
    { id: "c", title: "Verify", status: "pending" },
  ] } }),
  view("old", { title: "Old spike", lastEventAt: ago(5 * 24 * 60) }),
  view("finished", { title: "Release notes", state: "done", task: { summary: "Published", success: true } }),
];

const byKey = (items) => Object.fromEntries(items.map((i) => [i.key, i]));

test("baseline: one item per Project with child sessions, one per standalone session with its todos", () => {
  const items = byKey(buildItems({ views: sessions(), cutoffMs: 3 * DAY, now: NOW }));
  const p = items["project:coord"];
  assert.equal(p.title, "Launch v2");
  assert.equal(p.status, "working");
  assert.deepEqual(p.breakdown.map((b) => [b.text, b.status]), [["API work", "working"], ["Docs", "done"]]);
  assert.deepEqual(p.progress, { done: 1, total: 2, unit: "agents" });
  assert.equal(p.summary, "API work: Writing handlers");
  assert.equal(p.primarySessionId, "coord");

  const solo = items["session:solo"];
  assert.deepEqual(solo.progress, { done: 1, total: 3, unit: "todos" });
  assert.deepEqual(solo.breakdown.map((b) => b.text), ["Reproduce", "Fix", "Verify"]);

  assert.equal(items["session:ask"].section, "needs");
  assert.equal(items["session:ask"].needs[0].text, "SQLite or Postgres?");
  assert.equal(items["session:finished"].section, "done");
  assert.equal(items["session:old"], undefined, "quiet longer than the cutoff");
});

test("curator items claim their sessions, but live questions still win", () => {
  const overlay = {
    generated_at: ago(30),
    items: [
      { key: "db-choice", title: "Choose the database", summary: "Waiting on a decision", next_step: "Answer the DB question", status: "idle", priority: 1, session_ids: ["ask", "solo"], breakdown: [{ text: "Decide DB", status: "todo", session_id: "ask" }] },
      { key: "noise", title: "Release chores", summary: null, next_step: null, status: "hidden", priority: null, session_ids: ["finished"], breakdown: [] },
      { key: "project:coord", title: "Ship v2 (curated)", summary: "On track", next_step: null, status: null, priority: null, session_ids: [], breakdown: [] },
      { key: "blog", title: "Publish the blog post", summary: null, next_step: null, status: "done", priority: null, session_ids: [], breakdown: [] },
    ],
  };
  const list = buildItems({ views: sessions(), overlay, cutoffMs: 3 * DAY, now: NOW });
  const items = byKey(list);
  assert.equal(items.blog.section, "done", "a finished note without sessions stays under Done recently");
  assert.equal(items["session:ask"], undefined);
  assert.equal(items["session:solo"], undefined);
  const curated = items["db-choice"];
  assert.equal(curated.source, "curator");
  assert.equal(curated.status, "needs_you", "a live question beats the curator's idle");
  assert.equal(curated.breakdown[0].status, "needs_you");
  assert.equal(curated.nextStep, "Answer the DB question");
  assert.equal(items.noise.section, "hidden");
  assert.equal(items["project:coord"].title, "Ship v2 (curated)", "a curated key replaces the baseline item");
  assert.equal(list.filter((i) => i.key === "project:coord").length, 1);
});

test("user overrides win over baseline and curator, and the curator session is never an item", () => {
  const overrides = {
    "project:coord": { title: "My launch", pinned: true },
    "session:solo": { hidden: true },
    "session:ask": { done: true, doneAt: ago(1) },
  };
  const items = byKey(buildItems({ views: sessions(), overrides, cutoffMs: 3 * DAY, now: NOW, curatorSessionId: "finished" }));
  assert.equal(items["project:coord"].title, "My launch");
  assert.equal(items["project:coord"].autoTitle, "Launch v2");
  assert.equal(items["project:coord"].overrides.pinned, true);
  assert.equal(items["session:solo"].section, "hidden");
  assert.equal(items["session:ask"].section, "done");
  assert.equal(items["session:finished"], undefined);
});
