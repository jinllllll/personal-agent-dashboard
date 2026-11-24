import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, answerable, answerBlock } from "../hub/model.mjs";
import { emptyAppInfo } from "../hub/appdb.mjs";

const NOW = Date.parse("2026-06-10T15:00:00Z");
const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();

function view(id, extra = {}) {
  return {
    id, title: id, state: "idle", live: false, waiting: [], intent: null, intents: [], lastAssistant: null, lastUser: null,
    todos: null, todoTimes: {}, task: null, error: null, lastEventAt: at(-5), startedAt: at(-60), mode: null, type: null,
    isCoordinator: false, group: { id, kind: "session", label: null }, mcp: {}, repo: null, repository: null,
    runsByDay: {}, usageByDay: {}, files: [], prs: [], ...extra,
  };
}
const done = (summary, minutes) => ({ task: { summary, success: true, at: at(minutes) }, lastEventAt: at(minutes) });
const task = (m, id) => m.tasks.find((t) => t.id === id);

test("a Project owns its child sessions, and a member's automation schedules the Project", () => {
  const app = emptyAppInfo();
  app.coordinators.add("coord");
  app.coordinatorOf.set("child", "coord");
  app.automations.push({ id: "a1", sessionId: "child", name: "Nightly check", interval: "daily", hour: 9, minute: 0, nextRunAt: at(60), lastRunAt: null, paused: false });
  const m = buildModel({
    views: [view("coord", { isCoordinator: true, title: "My Project" }), view("child", { state: "working", intent: "Checking things", group: { id: "coord", kind: "project" } })],
    app,
    now: NOW,
  });
  const project = m.agents.find((a) => a.key === "project:coord");
  assert.deepEqual(project.sessionIds.sort(), ["child", "coord"]);
  assert.deepEqual(project.schedules.map((s) => s.text), ["Daily at 9:00 AM"]);
  assert.ok(!m.agents.some((a) => a.key === "automation:a1"));
  assert.equal(project.status, "working");
  assert.equal(task(m, "child").column, "working");
  assert.equal(task(m, "coord"), undefined, "an idle coordinator is not a task of its own Project");
  const queued = m.tasks.filter((t) => t.column === "queued");
  assert.deepEqual(queued.map((t) => [t.agentKey, t.startsAt]), [["project:coord", at(60)]]);
});

test("stalled schedules are flagged but not queued, and paused automations are not agents", () => {
  const app = emptyAppInfo();
  app.automations.push(
    { id: "late", sessionId: "s-late", name: "Hourly", interval: "minutes", everyMinutes: 60, nextRunAt: at(-120), paused: false },
    { id: "off", sessionId: "s-off", name: "Paused", interval: "daily", hour: 8, minute: 0, nextRunAt: at(30), paused: true },
  );
  const m = buildModel({ views: [], app, now: NOW });
  assert.deepEqual(m.agents.map((a) => a.key), ["automation:late"]);
  assert.deepEqual(m.schedule.map((s) => [s.id, s.stalled, s.paused]), [["automation:late", true, false], ["automation:off", false, true]]);
  assert.equal(m.tasks.length, 0);
});

test("workflow runs are tasks of the workflow; a newer run supersedes an older run's result", () => {
  const app = emptyAppInfo();
  app.workflows.push({ id: "wf", name: "Daily digest", enabled: true, interval: "daily", hour: 8, minute: 0, nextRunAt: at(600), lastRunAt: at(-60) });
  app.workflowRuns.push(
    { id: "r2", workflowId: "wf", sessionId: "run2", status: "completed", startedAt: at(-60) },
    { id: "r1", workflowId: "wf", sessionId: "run1", status: "completed", startedAt: at(-1500) },
  );
  const m = buildModel({ views: [view("run1", done("Digest 1", -1490)), view("run2", done("Digest 2", -50))], app, now: NOW });
  assert.equal(task(m, "run2").agentKey, "workflow:wf");
  assert.equal(task(m, "run2").column, "review");
  assert.equal(task(m, "run1").column, "done");
  assert.equal(task(m, "run1").reviewed.resolution, "Superseded by a newer run");
  assert.deepEqual(m.review.items.map((i) => i.taskId), ["run2"]);
});

test("columns: needs beats everything; reviewed or replied-to results are done", () => {
  const m = buildModel({
    views: [
      view("q", { state: "needs_input", live: true, waiting: [{ requestId: "r1", kind: "question", text: "Which one?", since: at(-3) }] }),
      view("r", done("Built it", -10)),
      view("rev", done("Built it", -10)),
      view("rep", { ...done("Built it", -10), lastUser: { text: "thanks", at: at(-5) } }),
    ],
    app: emptyAppInfo(),
    overrides: { "task:rev": { reviewedAt: at(-1), resolution: "Marked reviewed" } },
    now: NOW,
  });
  assert.equal(task(m, "q").column, "needs");
  assert.equal(task(m, "q").needs[0].answerable, true);
  assert.equal(task(m, "r").column, "review");
  assert.equal(task(m, "rev").column, "done");
  assert.equal(task(m, "rev").reviewed.resolution, "Marked reviewed");
  assert.equal(task(m, "rep").reviewed.resolution, "Replied in Copilot");
  assert.deepEqual(m.review.items.map((i) => [i.type, i.taskId]), [["question", "q"], ["result", "r"]]);
  assert.deepEqual([m.counts.needs, m.counts.review], [1, 1]);
});

test("the curator can group sessions and rename tasks, but the user's overrides win", () => {
  const overlay = {
    generated_at: at(-1),
    agents: [{ key: "backend", name: "Backend", description: "API work", icon: "code", color: "teal", note: { text: "Try X", actions: [] },
      session_ids: ["s1", "s2"], target_session_id: "s1", hidden: false, priority: 1 }],
    tasks: [{ id: "s1", title: "API", one_liner: "Ship the API", hidden: false }, { id: "s3", title: null, one_liner: null, hidden: true }],
  };
  const m = buildModel({
    views: [view("s1", { state: "working" }), view("s2"), view("s3", done("Noise", -20))],
    app: emptyAppInfo(),
    overlay,
    overrides: { "agent:backend": { name: "My backend" } },
    now: NOW,
  });
  const a = m.agents.find((x) => x.key === "backend");
  assert.deepEqual([a.name, a.autoName, a.icon, a.color, a.source, a.targetSessionId], ["My backend", "Backend", "code", "teal", "curator", "s1"]);
  assert.deepEqual(a.sessionIds, ["s1", "s2"]);
  assert.equal(a.note.text, "Try X");
  assert.deepEqual([task(m, "s1").title, task(m, "s1").oneLiner], ["API", "Ship the API"]);
  assert.equal(task(m, "s3").hidden, true);
  assert.equal(m.agents[0].key, "backend", "curator priority sorts first");
});

test("a working agent's card line is its active task's title, curated when available, with the raw text kept for hover", () => {
  const app = emptyAppInfo();
  app.coordinators.add("coord");
  app.coordinatorOf.set("child", "coord");
  const coord = view("coord", {
    isCoordinator: true, title: "My Project", state: "working",
    lastUser: { text: "yes", at: at(-3) }, lastAssistant: { text: "You said yes to the commit. Before sending the report", at: at(-1) },
  });
  const child = { title: "Release notes POC", group: { id: "coord", kind: "project" } };
  const overlay = { generated_at: at(-10), agents: [], tasks: [{ id: "child", title: "Ship the release", one_liner: null, hidden: false }] };
  const card = (views) => buildModel({ views, app, overlay, now: NOW }).agents.find((a) => a.key === "project:coord");

  let a = card([coord, view("child", { ...child, state: "working", intent: "Running the tests" })]);
  assert.deepEqual([a.nowLine, a.nowDetail], ["Ship the release", "Running the tests"], "a member's task wins over the coordinator's");

  a = card([coord, view("child", { ...child, ...done("Shipped", -30) })]);
  assert.deepEqual([a.nowLine, a.nowDetail], ["Coordinating", "You said yes to the commit. Before sending the report"],
    "the coordinator's own task is titled after the Project, so the line says what it does");

  a = card([{ ...coord, todos: { done: 1, total: 2, inProgress: ["Relaying the handoff"], blocked: [], items: [] } }]);
  assert.equal(a.nowLine, "Relaying the handoff");
});

test("dashboard requests are queued under their session's agent, titled by the request itself", () => {
  const m = buildModel({
    views: [view("s1")],
    app: emptyAppInfo(),
    outbox: [{ id: "m1", sessionId: "s1", text: "New task from the Agent Hub dashboard (repository: hub):\n\nWrite the docs", createdAt: NOW - 1000 }],
    now: NOW,
  });
  const t = task(m, "msg:m1");
  assert.deepEqual([t.column, t.agentKey, t.title], ["queued", "other", "Write the docs"]);
});

test("only questions, plans and plain forms are answerable from the dashboard, and only through a live 0.3+ sidecar", () => {
  const live = { live: true, sidecar: { version: "0.3.0" } };
  assert.equal(answerable({ kind: "permission", requestId: "p" }, live), false);
  assert.equal(answerable({ kind: "question", requestId: "q" }, live), true);
  assert.equal(answerable({ kind: "question", requestId: "q" }, { live: false }), false);
  assert.equal(answerBlock({ kind: "question", requestId: "q" }, { live: true, sidecar: { version: "0.1.0" } }), "old-sidecar");
  assert.equal(answerBlock({ kind: "question", requestId: "q" }, { live: true, sidecar: { version: "0.10.0" } }), null);
  assert.equal(answerBlock({ kind: "question", requestId: "q" }, { live: false, running: false }), "not-running");
  assert.equal(answerable({ kind: "plan", requestId: "p" }, live), true);
  assert.equal(answerable({ kind: "elicitation", requestId: "e", mode: "url", schema: {} }, live), false);
  assert.equal(answerable({ kind: "elicitation", requestId: "e", mode: "form", source: "some-mcp", schema: {} }, live), false);
  assert.equal(answerable({ kind: "elicitation", requestId: "e", mode: "form", source: null, schema: { properties: {} } }, live), true);
});
