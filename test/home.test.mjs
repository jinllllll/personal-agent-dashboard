import test from "node:test";
import assert from "node:assert/strict";
import { buildModel } from "../hub/model.mjs";
import { emptyAppInfo } from "../hub/appdb.mjs";
import { homeView } from "../hub/home.mjs";

const NOW = Date.parse("2026-06-10T15:00:00Z");
const DAY = 24 * 60;
const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();

function view(id, extra = {}) {
  return {
    id, title: id, state: "idle", live: false, waiting: [], intent: null, intents: [], lastAssistant: null, lastUser: null,
    todos: null, todoTimes: {}, task: null, error: null, lastEventAt: at(-5), startedAt: at(-60), mode: null, type: null,
    isCoordinator: false, group: { id, kind: "session", label: null }, mcp: {}, repo: null, repository: null,
    runsByDay: {}, usageByDay: {}, files: [], prs: [], ...extra,
  };
}
const prompted = (minutes) => ({ prompts: { first: null, firstAutopilot: false, last: at(minutes), scanned: true } });
const finished = (summary, minutes) => ({ task: { summary, success: true, at: at(minutes) }, lastEventAt: at(minutes) });
const asks = (requestId, kind, text, minutes) => ({ state: "needs_input", live: true, waiting: [{ requestId, kind, text, since: at(minutes) }] });
const inProject = (coord) => ({ group: { id: coord, kind: "project" } });
function projectApp(coord, ...subs) {
  const app = emptyAppInfo();
  app.coordinators.add(coord);
  for (const id of subs) app.coordinatorOf.set(id, coord);
  return app;
}
const home = (views, { app = emptyAppInfo(), overrides = {}, planner = null } = {}) =>
  homeView({ model: buildModel({ views, app, overrides, now: NOW }), planner, now: NOW });

test("needs you: one row per card, so a Project is one; questions, plans and permissions from any day, oldest first; results for 48 hours", () => {
  const { needs, olderResults } = home([
    view("coord", { isCoordinator: true, title: "Release" }),
    view("ui", { title: "Sub ui", ...inProject("coord"), ...asks("p1", "plan", "Here's the plan", -20) }),
    view("db", { title: "Sub db", ...inProject("coord"), ...asks("q1", "question", "Postgres or SQLite?", -8) }),
    view("asker", { title: "Nightly", ...asks("q2", "question", 'Rerun <copilot-ref kind="session" target-id="00000000-0000-4000-8000-000000000001" label="the nightly build" />?', -3) }),
    view("waiting", { title: "Old question", ...asks("q3", "question", "Still there?", -3 * DAY) }),
    view("fix", { title: "Flaky test", lastUser: { text: "fix it", at: at(-40) }, ...finished("Fixed the flaky test", -30) }),
    view("stale", { title: "Stale report", lastUser: { text: "write it", at: at(-60 * 60) }, ...finished("Wrote the report", -50 * 60) }),
  ], { app: projectApp("coord", "ui", "db") });
  assert.deepEqual(needs.map((r) => [r.id, r.name, r.type, r.sessionId, r.more, r.via, r.resultTaskId]), [
    ["waiting", "Old question", "question", "waiting", 0, null, null],
    ["project:coord", "Release", "plan", "ui", 1, "Sub ui", null],
    ["asker", "Nightly", "question", "asker", 0, null, null],
    ["fix", "Flaky test", "result", "fix", 0, null, "fix"],
  ]);
  assert.equal(needs[2].text, "Rerun the nightly build?", "the app's references read as their labels");
  assert.equal(olderResults, 1, "the 50-hour-old result stays in the review queue only");
});

test("working: the agents you prompted today, a Project as one row that opens its own conversation, quiet after 15 minutes", () => {
  const { working, workingEarlier, needs } = home([
    view("coord", { isCoordinator: true, title: "Release", ...prompted(-30) }),
    view("api", { title: "Build the API", state: "working", lastEventAt: at(-2), ...inProject("coord") }),
    view("db", { title: "Sub db", ...inProject("coord"), ...asks("q1", "question", "Postgres or SQLite?", -8) }),
    view("s1", { title: "Refactor", state: "working", intent: "Renaming files", lastEventAt: at(-20), ...prompted(-25) }),
    view("s2", { title: "Overnight run", state: "working", lastEventAt: at(-1), ...prompted(-DAY - 60) }),
  ], { app: projectApp("coord", "api", "db") });
  assert.deepEqual(working.map((r) => [r.id, r.name, r.line, r.sessionId, r.quiet]), [
    ["agent:project:coord", "Release", "Build the API", "coord", false],
    ["s1", "Refactor", "Renaming files", "s1", true],
  ]);
  assert.deepEqual(workingEarlier.map((r) => r.id), ["s2"], "still working, but you prompted it yesterday: listed apart, not hidden");
  assert.deepEqual(needs.map((r) => r.id), ["project:coord"], "the Project also waits on you, for its other session");
});

test("done today: what you prompted today and finished today, newest first, with the PRs a Project's sessions opened", () => {
  const { done, needs } = home([
    view("coord", { isCoordinator: true, title: "Release", lastEventAt: at(-12), ...prompted(-90) }),
    view("api", { title: "Build the API", ...inProject("coord"), ...finished("Opened https://github.com/octo/app/pull/7", -15) }),
    view("fix", { title: "Flaky test", lastUser: { text: "fix it", at: at(-60) }, ...finished("Fixed it", -30), ...prompted(-60) }),
    view("old", { title: "Old report", lastUser: { text: "write it", at: at(-DAY - 60) }, ...finished("Wrote it", -DAY), ...prompted(-DAY - 60) }),
  ], { app: projectApp("coord", "api"), overrides: { "task:fix": { reviewedAt: at(-5) }, "task:old": { reviewedAt: at(-DAY + 10) } } });
  assert.deepEqual(done.map((r) => [r.id, r.at, r.prs.map((p) => p.url)]), [
    ["fix", at(-5), []],
    ["project:coord", at(-12), ["https://github.com/octo/app/pull/7"]],
  ]);
  assert.deepEqual(needs, [], "results you've read don't wait on you");
});

test("the morning note: the top 3 of the open list in its order and the asks for you; the rest after, earlier days' leftovers newest day first; the diary only in the evening", () => {
  const planner = {
    date: "2026-06-10",
    weekend: false,
    evening: false,
    settings: { atlas_plan_at: "08:00" },
    plan: {
      revision: 1,
      at: at(-420),
      day: {
        summary: null,
        meetings: [{ start: "09:30", end: "10:00", title: "Standup" }],
        asks: [
          { source: "email", from: "Your manager", summary: "Review the deck", link: "https://example.com/mail/1" },
          { source: "teams", from: "A teammate", summary: "Can you join the call?", link: null },
        ],
        notes: null,
      },
    },
    priorities: [
      { id: "p3", text: "Third", why: null, position: 3, status: "open" },
      { id: "p1", text: "First", why: "Due today", position: 1, status: "open" },
      { id: "px", text: "Finished", why: null, position: 2, status: "done" },
      { id: "p4", text: "Fourth", why: null, position: 5, status: "open" },
      { id: "p2", text: "Second", why: null, position: 4, status: "blocked" },
    ],
    // As the planner lists them: oldest day first, each day in its own order.
    carryovers: [
      { id: "c1", text: "Left on Monday", fromDate: "2026-06-08", fromLabel: "Monday" },
      { id: "c2", text: "Yesterday's first", fromDate: "2026-06-09", fromLabel: "Yesterday" },
      { id: "c3", text: "Yesterday's second", fromDate: "2026-06-09", fromLabel: "Yesterday" },
      { id: "c4", text: "Yesterday's third", fromDate: "2026-06-09", fromLabel: "Yesterday" },
    ],
    diary: { markdown: "### Today\n- Shipped it", source: "hub", draftedAt: null, editedAt: null },
  };
  let h = home([], { planner });
  assert.deepEqual(h.note.top.map((p) => p.id), ["p1", "p3", "p2"]);
  assert.deepEqual(h.list.map((p) => [p.id, p.carried, p.from]), [
    ["p4", false, null], ["c2", true, "Yesterday"], ["c3", true, "Yesterday"], ["c4", true, "Yesterday"], ["c1", true, "Monday"],
  ]);
  assert.deepEqual([h.note.byAtlas, h.note.meetingsKnown, h.note.meetings.map((m) => m.title), h.note.diary], [true, true, ["Standup"], null]);
  assert.deepEqual(h.note.asks, planner.plan.day.asks, "one line each, with its link");
  // Before Atlas plans the day, yesterday's leftovers lead, in yesterday's order.
  h = home([], { planner: { ...planner, priorities: [], evening: true, plan: { revision: 0, at: null, day: null } } });
  assert.deepEqual([h.note.top.map((p) => p.id), h.list.map((p) => p.id)], [["c2", "c3", "c4"], ["c1"]]);
  assert.deepEqual([h.note.byAtlas, h.note.meetingsKnown, h.note.asks, h.note.diary?.markdown], [false, false, [], "### Today\n- Shipped it"]);
});
