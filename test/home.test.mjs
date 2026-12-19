import test from "node:test";
import assert from "node:assert/strict";
import { buildModel } from "../hub/model.mjs";
import { emptyAppInfo } from "../hub/appdb.mjs";
import { homeView } from "../hub/home.mjs";
import { buildQueue } from "../hub/requests.mjs";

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
const home = (views, { app = emptyAppInfo(), overrides = {}, planner = null, requests = null } = {}) =>
  homeView({ model: buildModel({ views, app, overrides, now: NOW }), planner, requests, now: NOW });

test("needs you and to review: one row per card, so a Project is one; requests from any day, oldest first; results for 48 hours", () => {
  const { needs, toReview, olderResults, totals } = home([
    view("coord", { isCoordinator: true, title: "Release" }),
    view("ui", { title: "Sub ui", ...inProject("coord"), ...asks("p1", "plan", "Here's the plan", -20) }),
    view("db", { title: "Sub db", ...inProject("coord"), ...asks("q1", "question", "Postgres or SQLite?", -8) }),
    view("asker", { title: "Nightly", ...asks("q2", "question", 'Rerun <copilot-ref kind="session" target-id="00000000-0000-4000-8000-000000000001" label="the nightly build" />?', -3) }),
    view("waiting", { title: "Old question", ...asks("q3", "question", "Still there?", -3 * DAY) }),
    view("fix", { title: "Flaky test", lastUser: { text: "fix it", at: at(-40) }, ...finished("Fixed the flaky test", -30) }),
    view("stale", { title: "Stale report", lastUser: { text: "write it", at: at(-60 * 60) }, ...finished("Wrote the report", -50 * 60) }),
  ], { app: projectApp("coord", "ui", "db") });
  assert.deepEqual(needs.map((r) => [r.id, r.name, r.type, r.sessionId, r.more, r.via]), [
    ["waiting", "Old question", "question", "waiting", 0, null],
    ["project:coord", "Release", "plan", "ui", 1, "Sub ui"],
    ["asker", "Nightly", "question", "asker", 0, null],
  ]);
  assert.equal(needs[2].text, "Rerun the nightly build?", "the app's references read as their labels");
  assert.deepEqual(toReview.map((r) => [r.id, r.type, r.sessionId]), [["fix", "result", "fix"]], "results are To review, never Needs you");
  assert.equal(olderResults, 1, "the 50-hour-old result is counted, and listed in the review queue");
  assert.deepEqual(totals, { needs: 4, review: 2, asks: 0 }, "the totals every page shows: 4 requests, 2 results");
});

test("working: the agents you prompted today, a Project as one row that opens its own conversation, quiet after 15 minutes", () => {
  const { working, workingEarlier, needs } = home([
    view("coord", { isCoordinator: true, title: "Release", ...prompted(-30) }),
    view("api", { title: "Build the API", state: "working", lastEventAt: at(-2), ...inProject("coord") }),
    view("s1", { title: "Refactor", state: "working", intent: "Renaming files", lastEventAt: at(-20), ...prompted(-25) }),
    view("s2", { title: "Overnight run", state: "working", lastEventAt: at(-1), ...prompted(-DAY - 60) }),
  ], { app: projectApp("coord", "api") });
  assert.deepEqual(working.map((r) => [r.id, r.name, r.line, r.sessionId, r.quiet]), [
    ["agent:project:coord", "Release", "Build the API", "coord", false],
    ["s1", "Refactor", "Renaming files", "s1", true],
  ]);
  assert.deepEqual(workingEarlier.map((r) => r.id), ["s2"], "still working, but you prompted it yesterday: listed apart, not hidden");
  assert.deepEqual(needs, []);
});

test("a card that waits on you is under Needs you, never also under Working", () => {
  const { working, needs } = home([
    view("coord", { isCoordinator: true, title: "Release", ...prompted(-30) }),
    view("api", { title: "Build the API", state: "working", lastEventAt: at(-2), ...inProject("coord") }),
    view("db", { title: "Sub db", ...inProject("coord"), ...asks("q1", "question", "Postgres or SQLite?", -8) }),
  ], { app: projectApp("coord", "api", "db") });
  assert.deepEqual([needs.map((r) => r.id), working.map((r) => r.id)], [["project:coord"], []]);
});

test("done today: what you prompted today and finished today, newest first, with the PRs a Project's sessions opened", () => {
  const { done, needs } = home([
    view("coord", { isCoordinator: true, title: "Release", lastEventAt: at(-12), ...prompted(-90) }),
    view("api", { title: "Build the API", ...inProject("coord"), ...finished("Opened https://github.com/octo/app/pull/7", -15), prs: [{ url: "https://github.com/octo/app/pull/7", at: at(-16) }] }),
    view("fix", { title: "Flaky test", lastUser: { text: "fix it", at: at(-60) }, ...finished("Fixed it", -30), ...prompted(-60) }),
    view("old", { title: "Old report", lastUser: { text: "write it", at: at(-DAY - 60) }, ...finished("Wrote it", -DAY), ...prompted(-DAY - 60) }),
  ], { app: projectApp("coord", "api"), overrides: { "task:fix": { reviewedAt: at(-5) }, "task:old": { reviewedAt: at(-DAY + 10) } } });
  assert.deepEqual(done.map((r) => [r.id, r.at, r.prs.map((p) => p.url)]), [
    ["fix", at(-5), []],
    ["project:coord", at(-12), ["https://github.com/octo/app/pull/7"]],
  ]);
  assert.deepEqual(needs, [], "results you've read don't wait on you");
});

test("the morning note: the top 3 of the open list in its order and the top of the requests queue; the rest after, earlier days' leftovers newest day first; the diary only in the evening", () => {
  const planner = {
    date: "2026-06-10",
    weekend: false,
    evening: false,
    settings: { atlas_plan_at: "08:00", plan_at: "09:00" },
    plan: {
      revision: 1,
      source: "atlas",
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
  let h = home([], { planner, requests: buildQueue({ planAsks: planner.plan.day.asks }) });
  assert.deepEqual(h.note.top.map((p) => p.id), ["p1", "p3", "p2"]);
  assert.deepEqual(h.list.map((p) => [p.id, p.carried, p.from]), [
    ["p4", false, null], ["c2", true, "Yesterday"], ["c3", true, "Yesterday"], ["c4", true, "Yesterday"], ["c1", true, "Monday"],
  ]);
  assert.deepEqual([h.note.byAtlas, h.note.source, h.note.meetingsKnown, h.note.meetings.map((m) => m.title), h.note.diary], [true, "atlas", true, ["Standup"], null]);
  // 0.17: what people ask comes from Today's requests queue, here only the asks the plan carries (no Secretary feed).
  assert.deepEqual(h.note.asks.map((a) => [a.source, a.from, a.text, a.link]), planner.plan.day.asks.map((a) => [a.source, a.from, a.summary, a.link]), "one line each, with its link");
  assert.equal(h.note.asksMore, 0);
  const many = buildQueue({ planAsks: ["one", "two", "three", "four", "five"].map((w) => ({ source: "teams", from: `Person ${w}`, summary: `Ask ${w}`, link: null })) });
  assert.deepEqual([home([], { planner, requests: many }).note.asks.length, home([], { planner, requests: many }).note.asksMore], [3, 2], "the top three, and how many more wait on Today");
  // The hub's fallback plan says so: Atlas hasn't drafted.
  h = home([], { planner: { ...planner, plan: { ...planner.plan, source: "hub" } } });
  assert.deepEqual([h.note.byAtlas, h.note.source, h.note.fallbackAt], [false, "hub", "09:00"]);
  // Before Atlas plans the day, yesterday's leftovers lead, in yesterday's order.
  h = home([], { planner: { ...planner, priorities: [], evening: true, plan: { revision: 0, source: null, at: null, day: null } } });
  assert.deepEqual([h.note.top.map((p) => p.id), h.list.map((p) => p.id)], [["c2", "c3", "c4"], ["c1"]]);
  assert.deepEqual([h.note.byAtlas, h.note.meetingsKnown, h.note.asks, h.note.diary?.markdown], [false, false, [], "### Today\n- Shipped it"]);
});

test("invariants: each request once, never Working and Needs you, the same totals everywhere, scoped counts within them", () => {
  const app = projectApp("p1", "p1-chat", "p1-busy", "p1-hidden");
  app.coordinators.add("p2");
  app.coordinatorOf.set("p2-busy", "p2");
  const views = [
    view("p1", { isCoordinator: true, title: "Alpha", ...prompted(-30) }),
    view("p1-chat", { type: "general_chat", title: "Alpha chat", ...asks("a1", "plan", "Approve the plan?", -40) }),
    view("p1-busy", { title: "Alpha work", state: "working", lastEventAt: at(-1) }),
    view("p1-hidden", { title: "Alpha hidden", ...asks("a2", "question", "Which one?", -10) }),
    view("p2", { isCoordinator: true, title: "Beta", ...prompted(-20), lastAssistant: { text: "Two reviewers are running.", at: at(-15) } }),
    view("p2-busy", { title: "Beta work", state: "working", lastEventAt: at(-2) }),
    view("solo", { title: "Solo", state: "working", ...prompted(-5) }),
    view("asker", { title: "Asker", ...asks("a3", "permission", "Allow the command?", -3), ...prompted(-DAY - 10) }),
    view("hid", { title: "Hidden asker", ...asks("a4", "question", "Still there?", -50) }),
    view("res1", { title: "Report", ...finished("Wrote the report", -30), ...prompted(-60) }),
    view("res2", { title: "Old report", ...finished("Wrote the old report", -50 * 60) }),
    view("res-hidden", { title: "Hidden result", ...finished("Done", -20) }),
    view("lone", { type: "general_chat", title: "Lone chat", ...asks("a5", "question", "Are you there?", -1) }),
  ];
  const overrides = { "task:p1-hidden": { hidden: true }, "task:hid": { hidden: true }, "task:res-hidden": { hidden: true } };
  const model = buildModel({ views, app, overrides, now: NOW });
  const h = homeView({ model, now: NOW });
  const requests = model.review.items.filter((i) => i.requestId);
  const results = model.review.items.filter((i) => !i.requestId);

  // Each request once: every request a session waits on, no more and no less, hidden ones included.
  const waiting = views.filter((v) => v.state === "needs_input").flatMap((v) => v.waiting.map((w) => `${v.id}#${w.requestId}`));
  assert.deepEqual(requests.map((i) => i.id).sort(), waiting.sort());

  // Never Working and Needs you: no card is in both, on the board or on home.
  const needCards = new Set(requests.map((i) => i.cardId));
  for (const t of model.tasks.filter((x) => x.cardId === x.id && x.column === "working")) assert.ok(!needCards.has(t.id), t.id);
  const agentOf = new Map(model.agents.map((a) => [a.key, a]));
  for (const r of [...h.working, ...h.workingEarlier]) {
    const card = r.id.startsWith("agent:") ? agentOf.get(r.id.slice("agent:".length)).workTaskId : r.id;
    assert.ok(!needCards.has(card), r.id);
  }

  // The same totals everywhere: the model's counts, its lists and home's sections.
  assert.deepEqual([model.counts.needs, model.counts.review], [5, 2]);
  assert.deepEqual([requests.length, results.length], [model.counts.needs, model.counts.review]);
  assert.deepEqual(h.totals, { needs: model.counts.needs, review: model.counts.review, asks: model.counts.asks });
  assert.equal(h.needs.reduce((n, r) => n + 1 + r.more, 0), model.counts.needs);
  assert.equal(h.toReview.length + h.olderResults, model.counts.review);
  assert.ok(!results.some((i) => ["res-hidden", "p2"].includes(i.taskId)), "a hidden result, and a working Project's note, aren't To review");

  // Scoped counts sit within the totals, and say what they leave out.
  for (const [name, s] of Object.entries(model.scopes)) {
    assert.equal(s.needs + s.moreNeeds, model.counts.needs, name);
    assert.ok(s.review <= model.counts.review, name);
  }
  assert.deepEqual([model.scopes.today.needs, model.scopes.today.moreNeeds], [2, 3]);
});
