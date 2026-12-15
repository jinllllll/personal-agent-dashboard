import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, answerable, answerBlock, promptedAt, cronText, scheduleText, lastDays, askOf, prRef, firstLine, plain, wakeOutcomes } from "../hub/model.mjs";
import { isUserPrompt, notePrompt, newPromptRecord } from "../hub/reducer.mjs";
import { emptyAppInfo, wakeTargets } from "../hub/appdb.mjs";
import { diaryMarkdown, weekSummary, indexModel, weekStart } from "../hub/planner.mjs";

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
  assert.deepEqual([task(m, "coord").cardId, task(m, "child").cardId], ["project:coord", "project:coord"], "the Project's sessions sit inside its card");
  const card = task(m, "project:coord");
  assert.deepEqual([card.kind, card.title, card.column, card.oneLiner], ["project", "My Project", "working", "child"]);
  const queued = m.tasks.filter((t) => t.column === "queued");
  assert.deepEqual(queued.map((t) => [t.agentKey, t.startsAt]), [["project:coord", at(60)]]);
});

test("only the user's own messages are prompts: not automations, other agents, kickoffs or the app's resume message", () => {
  const typed = { content: "Fix the build" };
  assert.equal(isUserPrompt(typed), true);
  assert.equal(isUserPrompt({ ...typed, agentMode: "autopilot" }), true, "typing into an autopilot session is still you");
  for (const source of ["system", "autopilot", "agent-3f2a9c10-5d4e-4b7a-9c21-0e8f6a1b2c3d", "agent-coordinator-results", "agent-workspace-a37e1c24"]) {
    assert.equal(isUserPrompt({ ...typed, source }), false, source);
  }
  assert.equal(isUserPrompt({ ...typed, isAutopilotContinuation: true }), false);
  assert.equal(isUserPrompt({ content: "Continue from where you left off." }), false);
  assert.equal(isUserPrompt({ content: "  " }), false);

  // A workflow run and a headless CLI run start with a prompt that nobody typed; anything after it is yours.
  const prompts = (...events) => events.reduce((p, ev) => (notePrompt(p, ev), p), newPromptRecord());
  const msg = (minutes, data = {}) => ({ type: "user.message", timestamp: at(minutes), data: { content: "go", ...data } });
  const kickoff = prompts(msg(-60, { agentMode: "autopilot" }));
  assert.equal(promptedAt(view("run", { type: "workflow_workspace", prompts: kickoff })), null);
  assert.equal(promptedAt(view("run", { prompts: kickoff }), new Set(["run"])), null, "a workflow run's session");
  assert.equal(promptedAt(view("cli", { client: "github/cli", prompts: kickoff })), null);
  assert.equal(promptedAt(view("cli", { client: "github/cli", prompts: prompts(msg(-60, { agentMode: "autopilot" }), msg(-5)) })), at(-5));
  assert.equal(promptedAt(view("app", { client: "github/autopilot", prompts: kickoff })), at(-60), "the first message you type in the app counts");
  assert.equal(promptedAt(view("kid", { prompts: prompts(msg(-60, { source: "agent-coord" }), msg(-30, { source: "agent-coordinator-results" })) })), null);
  assert.equal(promptedAt(view("s", { dashboardPromptAt: at(-2) })), at(-2), "a dashboard prompt counts before it's delivered");
});

test("scopes: Today and This week show what you prompted, Flagged what you flagged, and needs-you items left out are counted", () => {
  const app = emptyAppInfo();
  app.coordinators.add("coord");
  app.coordinatorOf.set("child", "coord");
  const DAY = 24 * 60;
  const prompted = (minutes) => ({ prompts: { first: null, firstAutopilot: false, last: at(minutes), scanned: true } });
  const views = [
    view("coord", { isCoordinator: true, title: "Dashboard", ...prompted(0) }),
    view("child", { state: "working", title: "Build it", group: { id: "coord", kind: "project" } }),
    view("old", { ...done("Wrote the report", -2 * DAY), ...prompted(-2 * DAY - 60) }),
    view("asker", { state: "needs_input", live: true, waiting: [{ requestId: "q1", kind: "question", text: "Deploy now?", since: at(-10) }] }),
  ];
  const m = buildModel({ views, app, overrides: { "task:old": { flagged: true } }, now: NOW });
  const scope = (id) => ({ agents: [...m.scopes[id].agents].sort(), tasks: [...m.scopes[id].tasks].sort(), moreNeeds: m.scopes[id].moreNeeds });
  assert.deepEqual(scope("today"), { agents: ["project:coord"], tasks: ["project:coord"], moreNeeds: 1 }, "prompting the coordinator counts for the Project");
  assert.deepEqual(scope("week"), { agents: ["other", "project:coord"], tasks: ["old", "project:coord"], moreNeeds: 1 });
  assert.deepEqual(scope("flagged"), { agents: ["other"], tasks: ["old"], moreNeeds: 1 });
  assert.deepEqual(scope("all"), { agents: ["other", "project:coord"], tasks: ["asker", "old", "project:coord"], moreNeeds: 0 });
  assert.equal(m.review.items.length, 2, "the review queue isn't scoped");

  // A flagged card keeps its agent in view after it goes quiet, past the cutoff and past the 7-day horizon.
  const quiet = buildModel({ views: [view("gone", { ...done("Old report", -10 * DAY), lastEventAt: at(-10 * DAY) })], app: emptyAppInfo(), overrides: { "task:gone": { flagged: true } }, now: NOW });
  assert.deepEqual([quiet.scopes.flagged.tasks, quiet.scopes.all.tasks, quiet.agents[0].visible], [["gone"], ["gone"], true]);
});

test("a Project is one card: sub-sessions' questions surface on it and in the queue, their results go to the coordinator", () => {
  const app = emptyAppInfo();
  app.coordinators.add("coord");
  for (const id of ["api", "db", "docs"]) app.coordinatorOf.set(id, "coord");
  app.results.push({ coordinatorSessionId: "coord", childSessionId: "docs", content: "Docs are written", createdAt: at(-40) });
  const sub = (id, extra = {}) => view(id, { title: `Sub ${id}`, group: { id: "coord", kind: "project" }, ...extra });
  const coord = view("coord", { isCoordinator: true, title: "Release", lastUser: { text: "ship it", at: at(-50) }, lastAssistant: { text: "All three are running.", at: at(-45) } });
  const api = sub("api", { state: "working", todos: { done: 2, total: 4, inProgress: ["Routes"], blocked: [], items: [] } });
  const db = sub("db", { state: "needs_input", live: true, waiting: [{ requestId: "q1", kind: "question", text: "Postgres or SQLite?", since: at(-8) }] });
  const docs = sub("docs", { lastEventAt: at(-40) });
  const build = (views, overrides = {}) => buildModel({ views, app, overrides, now: NOW });
  const card = (m) => task(m, "project:coord");

  let m = build([coord, api, db, docs]);
  assert.deepEqual([card(m).column, card(m).oneLiner, card(m).needs[0].via, card(m).needs[0].sessionId], ["needs", "Sub-session needs you: Postgres or SQLite?", "Sub db", "db"]);
  assert.deepEqual(m.scopes.all.tasks, ["project:coord"], "sub-sessions aren't cards of their own");
  assert.deepEqual(m.review.items.map((i) => [i.id, i.agentKey, i.sub, i.cardId]), [
    ["db#q1", "project:coord", true, "project:coord"],
  ], "the sub-session's question is the Project's; the handoff from docs isn't an item of its own, nor the coordinator's note while api works");
  assert.equal(m.agents.find((a) => a.key === "project:coord").nowLine, "Sub-session needs you: Postgres or SQLite?");

  const quiet = { ...db, state: "idle", waiting: [] };
  m = build([coord, api, quiet, docs]);
  assert.deepEqual([card(m).column, card(m).oneLiner, card(m).progressPct], ["working", "All three are running.", 50],
    "while the Project works, the coordinator's note is its line");
  assert.deepEqual(m.review.items, [], "and not a result to review");

  const idle = [coord, { ...api, state: "idle", todos: null }, quiet, docs];
  m = build(idle);
  assert.deepEqual([card(m).column, card(m).oneLiner], ["review", "All three are running."], "once nothing works, it's the Project's result");
  m = build(idle, { "task:coord": { reviewedAt: at(-1) } });
  assert.deepEqual([card(m).column, card(m).oneLiner, card(m).progressPct], ["done", "3 of 3 sub-sessions finished", 100]);
  assert.deepEqual(m.review.items, []);
});

test("overdue: enabled, unpaused and more than 5 minutes past the next run; never queued, and schedules on archived or deleted sessions are neither overdue nor agents", () => {
  const app = emptyAppInfo();
  app.sessionsRead = true;
  for (const id of ["s-late", "s-soon", "s-off", "s-arch"]) app.sessions.set(id, { id, title: `title of ${id}`, archived: id === "s-arch" });
  app.automations.push(
    { id: "late", sessionId: "s-late", name: null, interval: "minutes", everyMinutes: 20, nextRunAt: at(-6), lastRunAt: at(-26), paused: false },
    { id: "soon", sessionId: "s-soon", name: "soon check", interval: "daily", hour: 8, minute: 0, nextRunAt: at(-4), paused: false },
    { id: "off", sessionId: "s-off", name: "paused check", interval: "daily", hour: 8, minute: 0, nextRunAt: at(-600), paused: true },
    { id: "arch", sessionId: "s-arch", name: "archived check", interval: "daily", hour: 8, minute: 0, nextRunAt: at(-600), paused: false },
    { id: "gone", sessionId: "s-gone", name: "gone check", interval: "daily", hour: 8, minute: 0, nextRunAt: at(-600), paused: false },
  );
  app.workflows.push(
    { id: "wf-late", name: "quokka digest", enabled: true, interval: "daily", hour: 8, minute: 0, nextRunAt: at(-3 * 1440), lastRunAt: at(-4 * 1440) },
    { id: "wf-off", name: "narwhal sync", enabled: false, interval: "hourly", nextRunAt: at(-600), lastRunAt: at(-60) },
  );
  app.workflowRuns.push({ id: "r-off", workflowId: "wf-off", sessionId: "run-off", status: "completed", startedAt: at(-60) });
  app.workflowLastRuns.set("wf-late", { schedule: { at: at(-20 * 1440), status: "completed" }, catch_up: { at: at(-4 * 1440), status: "failed" } });
  const m = buildModel({ views: [], app, now: NOW });
  const s = (id) => m.schedule.find((x) => x.id === id);
  assert.deepEqual(m.schedule.filter((x) => x.overdue).map((x) => x.id), ["workflow:wf-late", "automation:late"], "longest overdue first");
  assert.equal(s("automation:late").name, "title of s-late", "no name: its session's title");
  assert.deepEqual(["automation:soon", "automation:off", "workflow:wf-off"].map((id) => s(id).overdue), [false, false, false], "4 minutes late, paused, disabled");
  assert.deepEqual(["automation:arch", "automation:gone"].map((id) => [s(id).sessionState, s(id).overdue]), [["archived", false], ["gone", false]]);
  assert.deepEqual(s("workflow:wf-late").runs, { scheduled: { at: at(-20 * 1440), status: "completed" }, catchUp: { at: at(-4 * 1440), status: "failed" }, manual: null });
  assert.equal(s("automation:late").runs, null);
  assert.deepEqual(m.agents.map((a) => a.key).sort(), ["automation:late", "automation:soon", "workflow:wf-late", "workflow:wf-off"]);
  assert.deepEqual(m.tasks.filter((t) => t.column === "queued").map((t) => t.agentKey), ["automation:soon"], "only the one not yet overdue is queued");
  assert.equal(m.agents.find((a) => a.key === "automation:late").schedules[0].overdue, true);
});

test("schedules read as words, cron included; an app workflow's cron wins over its interval of manual", () => {
  assert.equal(cronText("55 7,12,16 * * 1-5"), "Weekdays at 7:55 AM, 12:55 PM and 4:55 PM");
  assert.equal(cronText("0 8-18/2 * * 1-5"), "Weekdays, every 2 hours from 8:00 AM to 6:00 PM");
  assert.equal(cronText("30 18 * * 1-5"), "Weekdays at 6:30 PM");
  assert.equal(cronText("15 10 * * TUE,thu"), "Tuesdays and Thursdays at 10:15 AM");
  assert.equal(cronText("0 9 * * 0,6"), "Weekends at 9:00 AM");
  assert.equal(cronText("0 9 * * *"), "Daily at 9:00 AM");
  assert.equal(cronText("30 * * * *"), "Every hour at :30");
  assert.equal(cronText("*/20 * * * 1-5"), "Weekdays, every 20 min");
  assert.equal(cronText("*/15 8-17 * * 1-5"), "Weekdays, every 15 min from 8:00 AM to 5:45 PM");
  assert.equal(cronText("0,30 9 * * *"), "Every 30 min from 9:00 AM to 9:30 AM");
  assert.equal(cronText("* 8-9 * * 1-5"), "Weekdays, every minute from 8:00 AM to 9:59 AM");
  assert.deepEqual(["0 10,16 15-17 12 *", "0 9 1 * *", "*/7 * * * *", "*/15 8-11,14-17 * * 1-5", "0,10 9 * * *", "0 9 * *"].map(cronText),
    [null, null, null, null, null, null], "days of the month, months, uneven steps and gaps are too unusual to say");
  assert.equal(scheduleText({ interval: "manual", cron: "0 8 * * 1-5" }), "Weekdays at 8:00 AM");
  assert.equal(scheduleText({ interval: "manual", cron: "0 10,16 15-17 12 *" }), "Custom schedule");
  assert.equal(scheduleText({ interval: "manual" }), "Manual runs only");
  const app = emptyAppInfo();
  app.automations.push(
    { id: "q-words", sessionId: "s-q1", name: "wombat check", interval: "cron", cron: "*/15 8-17 * * 1-5", nextRunAt: at(10), paused: false },
    { id: "q-odd", sessionId: "s-q2", name: "echidna check", interval: "cron", cron: "0 10,16 15-17 12 *", nextRunAt: at(20), paused: false },
  );
  const queued = buildModel({ views: [], app, now: NOW }).tasks.filter((t) => t.kind === "scheduled").sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  assert.deepEqual(queued.map((t) => [t.title, t.oneLiner, t.startsAt]),
    [["wombat check", "Weekdays, every 15 min from 8:00 AM to 5:45 PM", at(10)], ["echidna check", null, at(20)]],
    "a queued run whose schedule is too unusual to say shows just when it starts");
});

test("Atlas's wake-up automation is plumbing: one Schedule row, and its runs are in no agent, card, queue, usage, diary or weekly review", () => {
  const ATLAS = "5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  const OTHER = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
  assert.deepEqual(wakeTargets(`Send to session ${ATLAS.toUpperCase()}: agent hub WAKE-UP, nothing else.`), [ATLAS], "the marker in any case; ids come back lowercase");
  assert.deepEqual(wakeTargets(`Send to session ${ATLAS}: good morning.`), [], "no marker, no wake-up");
  const today = lastDays(NOW, 1)[0];
  const app = emptyAppInfo();
  app.workflows.push(
    { id: "wake", name: "quokka alarm", enabled: true, interval: "manual", cron: "55 7,12,16 * * 1-5", nextRunAt: at(240), lastRunAt: at(-60), wakes: [ATLAS] },
    { id: "theirs", name: "wombat alarm", enabled: true, interval: "daily", hour: 7, minute: 55, nextRunAt: at(1200), wakes: [OTHER] },
  );
  app.workflowRuns.push({ id: "r1", workflowId: "wake", sessionId: "wake-run-1", status: "completed", trigger: "manual", startedAt: at(-60) });
  // An older run is only in the wake-up's own run history, past the last day of runs.
  app.wakeRuns.push({ workflowId: "wake", sessionId: "wake-run-1", startedAt: at(-60) }, { workflowId: "wake", sessionId: "wake-run-0", startedAt: at(-2 * 1440) });
  app.workflowLastRuns.set("wake", { manual: { at: at(-60), status: "completed" } });
  const tokens = { [today]: { input: 900, output: 100 } };
  const views = [
    view("wake-run-1", { ...done("awake", -58), title: "quokka alarm (1)", usageByDay: tokens }),
    view("wake-run-0", { ...done("awake", -2 * 1440 + 2), title: "quokka alarm (0)", usageByDay: tokens }),
    view(ATLAS, { title: "atlas" }),
  ];
  const m = buildModel({ views, app, settings: { curatorSessionId: ATLAS }, now: NOW });
  assert.deepEqual(m.agents.map((a) => a.key), ["workflow:theirs"], "a wake-up for another session is an ordinary workflow");
  const curated = buildModel({ views, app, settings: { curatorSessionId: ATLAS }, now: NOW, overlay: { agents: [{ key: "workflow:wake", name: "quokka alarm", session_ids: ["wake-run-1"], hidden: true }], tasks: [] } });
  assert.deepEqual(curated.agents.map((a) => a.key), ["workflow:theirs"], "an overlay from before it was recognized doesn't bring it back");
  assert.deepEqual(m.schedule.filter((s) => s.id === "workflow:wake").map((s) => [s.wakesAtlas, s.agentKey, s.text, s.overdue, s.runs.manual.at]),
    [[true, null, "Weekdays at 7:55 AM, 12:55 PM and 4:55 PM", false, at(-60)]], "shown once, on Schedule");
  assert.deepEqual(m.tasks.map((t) => [t.agentKey, t.column]), [["workflow:theirs", "queued"]], "no task or queued card of its own");
  assert.deepEqual([m.review.items, m.usage.agents], [[], []]);
  const idx = indexModel(m);
  assert.ok(!diaryMarkdown({ day: today, rows: [], idx, today }).includes("quokka"));
  assert.deepEqual(weekSummary({ week: weekStart(today), rows: [], idx, today }).effort, []);

  const without = buildModel({ views, app, now: NOW });
  assert.ok(without.agents.some((a) => a.key === "workflow:wake"), "with no planner session, nothing is plumbing");
});

test("Atlas's sends to other sessions are found by its agent-<id> source, and the diary lists today's", () => {
  const ATLAS = "5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  const today = lastDays(NOW, 1)[0];
  const views = [
    view("s-a", { title: "quokka report", fromAgents: [
      { from: ATLAS, at: at(-30), text: "Peter asked: please rename this session to Quokka weekly." },
      { from: "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a", at: at(-20), text: "A coordinator's kickoff" },
    ] }),
    view("s-b", { title: "wombat fixes", fromAgents: [{ from: ATLAS, at: at(-3 * 1440), text: "An older send" }] }),
  ];
  const m = buildModel({ views, app: emptyAppInfo(), settings: { plannerSessionId: ATLAS }, now: NOW });
  assert.deepEqual(m.atlasSends.map((x) => [x.sessionId, x.text]), [["s-b", "An older send"], ["s-a", "Peter asked: please rename this session to Quokka weekly."]]);
  const md = diaryMarkdown({ day: today, rows: [], idx: indexModel(m), today });
  assert.match(md, /### Messages Atlas sent for you\n- \*\*quokka report\*\* at \d\d:\d\d: Peter asked: please rename this session to Quokka weekly\./);
  assert.ok(!md.includes("An older send") && !md.includes("kickoff"), "today's sends from Atlas only");
});

test("workflow runs are tasks of the workflow; a newer run supersedes an older run's result, and a clean one folds as routine (P2)", () => {
  const app = emptyAppInfo();
  app.workflows.push({ id: "wf", name: "Daily digest", enabled: true, interval: "daily", hour: 8, minute: 0, nextRunAt: at(600), lastRunAt: at(-60) });
  app.workflowRuns.push(
    { id: "r2", workflowId: "wf", sessionId: "run2", status: "completed", startedAt: at(-60) },
    { id: "r1", workflowId: "wf", sessionId: "run1", status: "completed", startedAt: at(-1500) },
  );
  const m = buildModel({ views: [view("run1", done("Digest 1", -1490)), view("run2", done("Digest 2", -50))], app, now: NOW });
  assert.equal(task(m, "run2").agentKey, "workflow:wf");
  assert.deepEqual([task(m, "run2").column, task(m, "run2").reviewed.resolution], ["done", "Routine run"], "a clean run needs no review");
  assert.equal(task(m, "run1").column, "done");
  assert.equal(task(m, "run1").reviewed.resolution, "Superseded by a newer run");
  assert.deepEqual(m.review.items, []);
  assert.deepEqual(m.review.routine.map((r) => [r.agentKey, r.runs, r.last.taskId, r.last.line]), [["workflow:wf", 1, "run2", "Digest 2"]], "one line for the workflow, with its last run");

  // A failed run is never routine: it waits in To review, and still supersedes the older one.
  const failed = buildModel({ views: [view("run1", done("Digest 1", -1490)), view("run2", { task: { summary: "Couldn't reach the server", success: false, at: at(-50) }, lastEventAt: at(-50) })], app, now: NOW });
  assert.deepEqual([task(failed, "run2").column, failed.review.items.map((i) => [i.taskId, i.type]), failed.review.routine], ["review", [["run2", "error"]], []]);

  // The run's own first prompt, moments after it started, is the schedule's; a run you started by hand is yours to read.
  const own = buildModel({ views: [view("run2", { ...done("Digest 2", -50), turnFrom: { at: at(-59), source: null, from: null } })], app, now: NOW });
  assert.equal(task(own, "run2").reviewed?.resolution, "Routine run");
  const byHand = emptyAppInfo();
  byHand.workflows.push(app.workflows[0]);
  byHand.workflowRuns.push({ ...app.workflowRuns[0], trigger: "manual" });
  const manual = buildModel({ views: [view("run2", { ...done("Digest 2", -50), turnFrom: { at: at(-59), source: null, from: null } })], app: byHand, now: NOW });
  assert.deepEqual([task(manual, "run2").column, manual.review.routine], ["review", []]);
});

test("columns: needs beats everything; a result is read once reviewed, or once the user types to it afterwards", () => {
  const typed = (minutes) => ({ prompts: { first: null, firstAutopilot: false, last: at(minutes), scanned: true } });
  const m = buildModel({
    views: [
      view("q", { state: "needs_input", live: true, waiting: [{ requestId: "r1", kind: "question", text: "Which one?", since: at(-3) }] }),
      view("r", done("Built it", -10)),
      view("rev", done("Built it", -10)),
      view("rep", { ...done("Built it", -10), ...typed(-5), lastUser: { text: "thanks", at: at(-5) } }),
      // A coordinator's or the app's message after the result is in lastUser too, but it isn't the user's reply.
      view("fwd", { ...done("Built it", -10), lastUser: { text: "Next step from your coordinator", at: at(-5) } }),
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
  assert.equal(task(m, "fwd").column, "review", "an agent's message after the result doesn't read it");
  assert.deepEqual(m.review.items.map((i) => [i.type, i.taskId]), [["question", "q"], ["result", "r"], ["result", "fwd"]]);
  assert.deepEqual([m.counts.needs, m.counts.review], [1, 2]);
});

test("a Project's chat sub-session waiting on a plan reaches Needs you; a lone chat or Atlas's session shows only while it waits", () => {
  const app = emptyAppInfo();
  app.coordinators.add("coord");
  for (const id of ["chat-sub", "chat-busy"]) app.coordinatorOf.set(id, "coord");
  const waitingOn = (requestId, kind, text, minutes) => ({ state: "needs_input", live: true, waiting: [{ requestId, kind, text, since: at(minutes) }] });
  const m = buildModel({
    views: [
      view("coord", { isCoordinator: true, title: "Study guide" }),
      // The app creates many Project sub-sessions as chats: they belong to their Project.
      view("chat-sub", { type: "general_chat", title: "Outline", ...waitingOn("p1", "plan", "Approve the outline?", -60) }),
      view("chat-busy", { type: "general_chat", title: "Draft", state: "working" }),
      view("lone", { type: "general_chat", title: "Wombat chat" }),
      view("lone-asks", { type: "general_chat", title: "Asking chat", ...waitingOn("q1", "question", "Which file?", -5) }),
      view("atlas", { title: "Planner", ...waitingOn("q2", "permission", "Run a command?", -2) }),
    ],
    app,
    settings: { curatorSessionId: "atlas" },
    now: NOW,
  });
  const card = task(m, "project:coord");
  assert.deepEqual([card.column, card.needs[0].via, card.sessions.total], ["needs", "Outline", 2]);
  assert.deepEqual(m.agents.find((a) => a.key === "project:coord").sessionIds.sort(), ["chat-busy", "chat-sub", "coord"]);
  assert.deepEqual(m.review.items.map((i) => [i.id, i.type, i.agentKey]), [
    ["chat-sub#p1", "plan", "project:coord"],
    ["lone-asks#q1", "question", "other"],
    ["atlas#q2", "permission", "other"],
  ], "every request, oldest first: a chat outside any Project and Atlas's own session wait under Other sessions");
  assert.ok(!m.tasks.some((t) => t.sessionId === "lone"), "a lone chat that waits on nothing stays out");
  assert.deepEqual([m.counts.needs, m.reconcile], [3, { waiting: 3, notShown: 0, keptOutside: 2 }]);
});

test("a result is also read when its session's own PR merges or closes; Reopen undoes; one that ages out unread says Not opened", () => {
  const DAY = 24 * 60;
  const app = emptyAppInfo();
  const pr = (n, state) => ({ url: `https://github.com/octo/app/pull/${n}`, state, number: n, repo: "octo/app" });
  app.prs.set("merged", pr(1, "merged"));
  app.prs.set("closed", pr(2, "closed"));
  app.prs.set("open", pr(3, "open"));
  app.prs.set("reopened", pr(4, "merged"));
  const m = buildModel({
    views: ["merged", "closed", "open", "reopened"].map((id) => view(id, done(`Opened a PR (${id})`, -30))).concat(view("old", done("Wrote the report", -5 * DAY))),
    app,
    overrides: { "task:reopened": { reopenedAt: at(-10) } },
    now: NOW,
  });
  const state = (id) => [task(m, id).column, task(m, id).reviewed?.resolution ?? null];
  assert.deepEqual(["merged", "closed", "open", "reopened", "old"].map(state), [
    ["done", "PR merged"],
    ["done", "PR closed"],
    ["review", null],
    ["review", null],
    ["done", "Not opened"],
  ]);
  assert.equal(task(m, "old").reviewed.unread, true, "it was never opened: not shown as handled");
  assert.deepEqual(m.review.items.map((i) => [i.taskId, i.type]), [["open", "pr"], ["reopened", "pr"]]);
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

// ---------- B5: asks, PRs and routine runs ----------

test("the ask detector (D2): the last paragraph has to ask you directly; boilerplate, instructions, rhetorical questions, quotes and code don't", () => {
  const asks = [
    ["Parser done.\n\nShould I go ahead with steps 1 to 3 now?", "Should I go ahead with steps 1 to 3 now?"],
    ["Opened the change.\n\nSay if you want it merged before the release.", "Say if you want it merged before the release."],
    ["Two options remain.\n\nWhich one do you prefer: the wombat cache or the quokka index?", "Which one do you prefer: the wombat cache or the quokka index?"],
    ["Want me to open the pull request?", "Want me to open the pull request?"],
    ["I can rename it as well. Is that OK?", "Is that OK?"],
    ["Draft is ready.\n\n**Next:** please confirm the cut-over date.", "Next: please confirm the cut-over date."],
    ["Notes:\n- the export is fixed\n- the cache is warm\n\nDo you want the numbat report too?", "Do you want the numbat report too?"],
  ];
  for (const [text, question] of asks) assert.equal(askOf(text), question, text);
  const not = [
    "All tests pass.\n\nLet me know if you have any questions.",
    "Fixed the flaky test.\n\nLet me know if you want me to add more coverage.",
    "If you'd like, I can also add a changelog entry.",
    "Run `npm test` to check it.",
    "Why did it fail? The token had expired, so I refreshed it and reran the job.",
    "Should I keep the old endpoint?\n\nI kept it, and wrote down why in the notes.",
    "Anything else?",
    "Done.\n\n> Should I deploy it?",
    "Done.\n\n```\nconst ok = ready ? 1 : 2; // should I?\n```",
    "",
  ];
  for (const text of not) assert.equal(askOf(text), null, text);
});

test("previews strip markup: tables, list markers, quotes, fences and the app's references; a row's first line skips headings and rules", () => {
  assert.equal(plain("| Area | State |\n|---|---|\n| Export | done |"), "Area · State Export · done");
  assert.equal(plain("> quoted\n- one\n2. two\n```js\ncode\n```"), "quoted one two code");
  assert.equal(plain('See <copilot-ref kind="session" target-id="x" label="the wombat run" /> for details.'), "See the wombat run for details.");
  assert.equal(firstLine("## Summary\n\n---\n| a | b |\nThe export is **fixed**.\nMore."), "The export is fixed.");
  assert.equal(firstLine("## Only a heading"), "Only a heading");
  assert.equal(firstLine("#5352 now only needs your approval."), "#5352 now only needs your approval.", "a PR number isn't a heading");
  assert.equal(plain("#\n# Title\n#12 is merged"), "Title #12 is merged");
});

test("PRs (REV-5): only the ones a session opened, as repo#N with their state; a merge the app's feed noted counts; once each is merged or closed the result leaves To review", () => {
  assert.deepEqual(prRef("https://git.example.com/team/hub/pull/7"), { repo: "team/hub", number: 7 }, "any GitHub host");
  assert.deepEqual(prRef("https://dev.example.com/org/proj/_git/hub/pullrequest/12"), { repo: "hub", number: 12 });
  const app = emptyAppInfo();
  const url = (n) => `https://git.example.com/team/hub/pull/${n}`;
  app.prs.set("opened", { url: url(2), state: "open", repo: "team/hub", number: 2, mergedAt: null, mergeSeenAt: null });
  app.prs.set("fed", { url: url(3), state: "open", repo: "team/hub", number: 3, mergedAt: null, mergeSeenAt: at(-10) });
  app.prs.set("closed", { url: url(4), state: "closed", repo: "team/hub", number: 4, mergedAt: null, mergeSeenAt: null });
  const m = buildModel({
    views: [
      // It reviewed someone's PR: the link is only in its text.
      view("reviewer", done(`Reviewed ${url(1)}: two comments.`, -30)),
      view("opened", { ...done(`Opened ${url(2)}`, -30), prs: [{ url: url(2), at: at(-31) }] }),
      view("fed", { ...done(`Opened ${url(3)}`, -60), prs: [{ url: url(3), at: at(-61) }] }),
      view("closed", done("Opened it", -40)),
    ],
    app,
    now: NOW,
  });
  assert.deepEqual(m.review.items.map((i) => [i.taskId, i.type]), [["reviewer", "result"], ["opened", "pr"]], "a PR an agent only reviewed isn't one of its own");
  assert.deepEqual(task(m, "reviewer").result.prs, []);
  assert.deepEqual(task(m, "opened").result.prs.map((p) => [p.repo, p.number, p.state]), [["team/hub", 2, "open"]]);
  assert.deepEqual([task(m, "fed").column, task(m, "fed").reviewed.resolution, task(m, "fed").result.prs[0].state], ["done", "PR merged", "merged"]);
  assert.deepEqual([task(m, "closed").column, task(m, "closed").reviewed.resolution], ["done", "PR closed"]);

  // The feed doesn't say which PR merged: for a PR the hub didn't see opened, an earlier PR of the same workspace may
  // be the one, so only the workspace's own state counts.
  app.prs.set("next", { url: url(8), state: "open", repo: "team/hub", number: 8, mergedAt: null, mergeSeenAt: at(-600) });
  const next = buildModel({ views: [view("next", done("Opened the follow-up", -30))], app, now: NOW });
  assert.deepEqual([task(next, "next").column, task(next, "next").result.prs[0].state], ["review", "open"]);
});

test("asks you (D2): they lead To review, counted apart; Atlas's flag promotes a result it has seen, never a newer one; a failure never asks", () => {
  const views = [
    view("plain", done("Shipped the wombat export.", -10)),
    view("asker", done("Two caches are warm.\n\nShould I turn the old one off?", -30)),
    view("later", done("Renamed the quokka files.", -20)),
    view("broken", { task: { summary: "Couldn't reach the server. Should I retry?", success: false, at: at(-15) }, lastEventAt: at(-15) }),
  ];
  const m = buildModel({ views, app: emptyAppInfo(), now: NOW });
  assert.deepEqual(m.review.items.map((i) => [i.taskId, i.ask?.text ?? null]), [
    ["asker", "Should I turn the old one off?"], ["plain", null], ["broken", null], ["later", null],
  ]);
  assert.deepEqual([m.counts.review, m.counts.asks, m.counts.needs], [4, 1, 0], "asks are To review, never Needs you");
  const flag = (generatedAt) => buildModel({ views, app: emptyAppInfo(), now: NOW, overlay: { generated_at: generatedAt, agents: [], tasks: [{ id: "later", asks_user: "Keep the old names too?" }] } });
  assert.deepEqual(flag(at(-5)).review.items.find((i) => i.taskId === "later").ask, { text: "Keep the old names too?", by: "atlas" });
  assert.equal(flag(at(-25)).review.items.find((i) => i.taskId === "later").ask, null, "flagged before that result came: it was about an earlier one");
});

test("routine runs (P2): a session automation's clean turn folds into one line per agent; a turn you started, a PR or a question never does", () => {
  const appWith = (lastRunAt) => {
    const app = emptyAppInfo();
    app.automations.push({ id: "auto", sessionId: "digest", name: "Wombat digest", interval: "daily", hour: 8, minute: 0, nextRunAt: at(600), lastRunAt, paused: false });
    return app;
  };
  const app = appWith(at(-40));
  const run = (extra) => view("digest", { title: "Wombat digest", lastUser: { text: "Run the digest", at: at(-40) }, ...done("No change since yesterday.", -30), ...extra });
  let m = buildModel({ views: [run({})], app, now: NOW });
  assert.deepEqual([task(m, "digest").column, task(m, "digest").reviewed.resolution, m.review.items.length], ["done", "Routine run", 0]);
  assert.deepEqual(m.review.routine.map((r) => [r.agentKey, r.runs, r.last.line]), [["automation:auto", 1, "No change since yesterday."]]);
  // The app may start the run without a message the hub sees: its last_run_at says when.
  m = buildModel({ views: [run({ lastUser: null })], app, now: NOW });
  assert.equal(task(m, "digest").reviewed.resolution, "Routine run");

  // You asked it something after its last run (long enough before its answer not to count as answered live).
  m = buildModel({ views: [run({ lastUser: { text: "Why so quiet?", at: at(-45) }, prompts: { first: null, firstAutopilot: false, last: at(-45), scanned: true } })], app: appWith(at(-60)), now: NOW });
  assert.deepEqual([task(m, "digest").column, m.review.routine.length], ["review", 0]);
  // A run that opened a PR, or asks something, waits in To review.
  m = buildModel({ views: [run({ prs: [{ url: "https://git.example.com/team/hub/pull/5", at: at(-31) }] })], app, now: NOW });
  assert.equal(task(m, "digest").column, "review");
  m = buildModel({ views: [run({ ...done("Two items changed.\n\nShould I file them?", -30) })], app, now: NOW });
  assert.deepEqual([task(m, "digest").column, m.counts.asks], ["review", 1]);

  // The automation's own prompt starts the turn, however long it then runs on autopilot.
  m = buildModel({ views: [run({ turnFrom: { at: at(-40), source: "system", from: null }, lastUser: { text: "keep going", at: at(-32), autopilot: true } })], app: appWith(at(-41)), now: NOW });
  assert.equal(task(m, "digest").reviewed?.resolution, "Routine run");
  // A turn another agent started after the run isn't the schedule's: Atlas passing on your request, or the results of
  // a Project's members, hours after the automation last ran.
  const atlas = "5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  for (const turnFrom of [{ at: at(-20), source: `agent-${atlas}`, from: atlas }, { at: at(-20), source: "agent-coordinator-results", from: null }]) {
    m = buildModel({ views: [run({ turnFrom, lastUser: { text: "Summarize the outage", at: at(-20) }, ...done("The outage came from the cache.", -10) })], app: appWith(at(-480)), now: NOW });
    assert.deepEqual([task(m, "digest").column, m.review.routine.length], ["review", 0], turnFrom.source);
  }
  // An automation that runs as a sub-agent wakes the session when it's done, without a message: that turn is the run's
  // only when the sub-agent that just finished is the automation's (named for it).
  const subagent = () => {
    const a = appWith(at(-42));
    a.automations[0].execution = "coordinator_subagent";
    return a;
  };
  const woke = (by) => run({ lastUser: { text: "Restart it", at: at(-300) }, turnFrom: { at: at(-40), source: "notification", from: null, head: null, by } });
  for (const [label, by, appNow, folds] of [
    ["its sub-agent finished", "Wombat digest", subagent(), true],
    ["your background agent finished", "Migration dry-run", subagent(), false],
    ["nothing named", null, subagent(), false],
    ["an automation that sends its prompt", "Wombat digest", appWith(at(-42)), false],
  ]) {
    m = buildModel({ views: [woke(by)], app: appNow, now: NOW });
    assert.equal(task(m, "digest").reviewed?.resolution === "Routine run", folds, label);
  }
});

test("routine runs (P2): a member automation's prompt the coordinator delivers, and the coordinator's turn on that run's results, fold too; work someone asked for doesn't", () => {
  const app = emptyAppInfo();
  app.coordinators.add("coord");
  app.coordinatorOf.set("member", "coord");
  app.automations.push({ id: "watch", sessionId: "member", name: "Numbat watch", interval: "daily", hour: 9, minute: 0, nextRunAt: at(600), lastRunAt: at(-50), paused: false, promptHead: "Daily numbat watch: check the queue." });
  const coord = (turnFrom) => view("coord", {
    isCoordinator: true, title: "Numbat incidents", lastUser: { text: "Triage done: nothing new.", at: at(-40) }, turnFrom,
    ...done("No change since this morning's update.", -35),
  });
  const member = (head) => view("member", {
    group: { id: "coord", kind: "project" }, turnFrom: { at: at(-50), source: "agent-coord", from: "coord", head }, ...done("Triage done: nothing new.", -45),
  });
  const results = { at: at(-40), source: "agent-coordinator-results", from: null, head: "1 session result(s) are ready." };
  let m = buildModel({ views: [coord({ ...results, scheduled: true, members: ["member"] }), member("Daily numbat watch: check the queue.")], app, now: NOW });
  assert.deepEqual([task(m, "coord").reviewed?.resolution, task(m, "member").reviewed?.resolution, m.review.items.length], ["Routine run", "Routine run", 0]);
  // The coordinator passing on a request, and the results of it.
  m = buildModel({ views: [coord(results), member("Peter wants the export moving fast.")], app, now: NOW });
  assert.deepEqual([m.review.items.map((i) => i.taskId), task(m, "member").reviewed?.resolution ?? null], [["coord"], null]);
  // A workflow run reporting in folds too, unless you started that run by hand.
  for (const [trigger, folds] of [["schedule", true], ["manual", false]]) {
    const runs = emptyAppInfo();
    runs.coordinators.add("coord");
    runs.workflows.push({ id: "wf", name: "Numbat sweep", enabled: true, interval: "daily", hour: 8, minute: 0, nextRunAt: at(600), lastRunAt: at(-50) });
    runs.workflowRuns.push({ id: "r1", workflowId: "wf", sessionId: "sweep", status: "completed", trigger, startedAt: at(-50) });
    m = buildModel({ views: [coord({ at: at(-40), source: "agent-sweep", from: "sweep", head: "Swept: nothing new." }), view("sweep", { lastUser: { text: "Sweep", at: at(-50) }, ...done("Swept: nothing new.", -45) })], app: runs, now: NOW });
    assert.equal(task(m, "coord").reviewed?.resolution === "Routine run", folds, trigger);
  }
});

// ---------- B6: one look ----------

test("progress is a todo list's steps (P4): an agent and its Project card carry its working task's list, and nothing without one", () => {
  const app = emptyAppInfo();
  app.coordinators.add("coord");
  app.coordinatorOf.set("child", "coord");
  const todos = { total: 5, done: 2, inProgress: ["Add tests"], blocked: [], items: [], at: at(-5) };
  const m = buildModel({
    views: [
      view("coord", { isCoordinator: true, title: "Wombat export" }),
      view("child", { state: "working", intent: "Adding tests", todos, group: { id: "coord", kind: "project" } }),
      view("solo", { state: "working", intent: "Reading the schema" }),
    ],
    app,
    now: NOW,
  });
  const steps = { done: 2, total: 5, current: "Add tests" };
  assert.deepEqual(task(m, "child").todo, steps);
  assert.deepEqual([task(m, "project:coord").todo, m.agents.find((a) => a.key === "project:coord").todo], [steps, steps]);
  assert.equal(m.agents.find((a) => a.sessionIds.includes("solo")).todo, null, "no todo list, no progress to show");
});

test("a wake-up run that asked the hub and was told no wake was needed did its job: nothing waited, not a miss", () => {
  const start = Date.UTC(2026, 10, 24, 18, 5);
  const runs = [{ workflowId: "wf", sessionId: "run-1", startedAt: new Date(start).toISOString() }];
  const out = (checks, now = start + 10 * 60_000) => wakeOutcomes({ runs, checks, now })[0].outcome;
  assert.equal(out([{ at: start + 20_000, wake: false }]), "idle");
  assert.equal(out([{ at: start + 20_000, wake: true }]), "missed", "told to wake Atlas, and it didn't come up");
  assert.equal(out([{ at: start + 10_000, wake: false }, { at: start + 20_000, wake: true }]), "missed", "its own check said to wake Atlas");
  assert.equal(out([]), "missed");
  assert.equal(out([{ at: start - 10 * 60_000, wake: false }]), "missed", "a check from another run");
  assert.equal(out([], start + 60_000), "pending");
});