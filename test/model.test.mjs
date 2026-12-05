import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, answerable, answerBlock, promptedAt, cronText, scheduleText, lastDays } from "../hub/model.mjs";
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
  assert.equal(cronText("0 9 1 * *"), "Cron 0 9 1 * *", "a day of the month stays as cron");
  assert.equal(cronText("0 9 * *"), "Cron 0 9 * *");
  assert.equal(scheduleText({ interval: "manual", cron: "0 8 * * 1-5" }), "Weekdays at 8:00 AM");
  assert.equal(scheduleText({ interval: "manual" }), "Manual runs only");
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
