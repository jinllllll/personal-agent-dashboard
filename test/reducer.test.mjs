import test from "node:test";
import assert from "node:assert/strict";
import { newSessionState, restoreState, applyEvent, activityLine } from "../hub/reducer.mjs";

const ev = (type, data = {}, extra = {}) => ({ type, data, timestamp: new Date().toISOString(), ...extra });

test("waits are tracked per request and cleared by the matching completion", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("assistant.turn_start", { turnId: "1" }));
  applyEvent(s, ev("permission.requested", { requestId: "p1", permissionRequest: { kind: "shell", fullCommandText: "rm -rf build" } }));
  applyEvent(s, ev("user_input.requested", { requestId: "q1", question: "Which DB?", choices: ["sqlite", "pg"] }));
  assert.deepEqual(Object.keys(s.pending).sort(), ["p1", "q1"]);
  assert.equal(s.pending.p1.text, "shell: rm -rf build");
  applyEvent(s, ev("permission.completed", { requestId: "p1" }));
  assert.deepEqual(Object.keys(s.pending), ["q1"]);
  applyEvent(s, ev("permission.requested", { requestId: "p2", resolvedByHook: true }));
  assert.equal(s.pending.p2, undefined);
  applyEvent(s, ev("session.idle", {}));
  assert.deepEqual(s.pending, {});
});

test("done survives the following idle; a new user message starts work again", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("user.message", { content: "build it" }));
  assert.equal(s.status, "working");
  applyEvent(s, ev("session.task_complete", { summary: "Built", success: true }));
  applyEvent(s, ev("session.idle", {}));
  assert.equal(s.status, "done");
  applyEvent(s, ev("user.message", { content: "now test it" }));
  assert.equal(s.status, "working");
});

test("rejected task_complete does not mark the session done", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("assistant.turn_start", { turnId: "1" }));
  applyEvent(s, ev("session.task_complete", { summary: "x", success: false }));
  assert.equal(s.status, "working");
});

test("last activity moves only on work: resuming, renaming or a mode change in the app doesn't count, and an idle counts only after work", () => {
  const at = (minutes) => new Date(Date.UTC(2030, 0, 2, 9, minutes)).toISOString();
  const s = newSessionState("s1");
  applyEvent(s, ev("user.message", { content: "build it" }, { timestamp: at(0) }));
  applyEvent(s, ev("session.task_complete", { summary: "Built", success: true }, { timestamp: at(5) }));
  applyEvent(s, ev("session.idle", {}, { timestamp: at(6) }));
  assert.equal(s.lastEventAt, at(5), "an idle after the turn has ended isn't work");
  for (const [i, type] of ["session.resume", "session.title_changed", "session.mode_changed", "session.model_change", "session.shutdown", "session.some_new_event"].entries()) {
    applyEvent(s, ev(type, { title: "wombat" }, { timestamp: at(30 + i) }));
  }
  assert.equal(s.lastEventAt, at(5), "housekeeping leaves the last activity where it was");
  applyEvent(s, ev("assistant.turn_start", { turnId: "2" }, { timestamp: at(40) }));
  applyEvent(s, ev("session.idle", {}, { timestamp: at(41) }));
  assert.equal(s.lastEventAt, at(41), "the idle that ends a working turn is");
});

test("errors stick until the next turn starts", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("session.error", { message: "rate limited", errorType: "rate_limit" }));
  applyEvent(s, ev("session.idle", {}));
  assert.equal(s.status, "error");
  applyEvent(s, ev("assistant.turn_start", { turnId: "2" }));
  assert.equal(s.status, "working");
  assert.equal(s.error, null);
});

test("sub-agent events do not change the root agent's status or last tool", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("assistant.turn_start", { turnId: "1" }, { agentId: "sub-1" }));
  applyEvent(s, ev("tool.execution_start", { toolCallId: "t1", toolName: "grep" }, { agentId: "sub-1" }));
  applyEvent(s, ev("session.idle", {}, { agentId: "sub-1" }));
  assert.equal(s.status, "idle");
  assert.equal(s.lastTool, null);
  applyEvent(s, ev("user_input.requested", { requestId: "q", question: "ok?" }, { agentId: "sub-1" }));
  assert.equal(s.pending.q.subagent, true);
});

test("todos summarize progress and in-progress titles", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("agenthub.todos", {
    rows: [
      { id: "a", title: "Research", status: "done" },
      { id: "b", title: "Build hub", status: "in_progress" },
      { id: "c", title: "Write docs", status: "pending" },
    ],
  }));
  assert.equal(s.todos.total, 3);
  assert.equal(s.todos.done, 1);
  assert.deepEqual(s.todos.inProgress, ["Build hub"]);
});

test("activity lines carry a kind for the icon; create_session reads as a handoff", () => {
  assert.deepEqual(activityLine(ev("tool.execution_start", { toolName: "create_session", arguments: { name: "Fix login", kickoff: { prompt: "go" } } })),
    { kind: "handoff", text: "gave this task to Fix login" });
  const mcp = activityLine(ev("tool.execution_start", { toolName: "kusto_query", mcpServerName: "kusto", mcpToolName: "query", arguments: {} }));
  assert.equal(mcp.kind, "mcp");
  assert.match(mcp.text, /^kusto · query/);
  assert.deepEqual(activityLine(ev("user.message", { content: "hello\nthere" })), { kind: "user", text: "You: hello there" });
  assert.equal(activityLine(ev("tool.execution_start", { toolName: "ask_user", arguments: {} })), null);
});

test("the sidecar's UI snapshot replaces open questions, forms and plans but keeps permissions", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("permission.requested", { requestId: "p1", permissionRequest: { kind: "shell", fullCommandText: "ls" } }));
  applyEvent(s, ev("user_input.requested", { requestId: "gone", question: "Stale?" }));
  applyEvent(s, ev("agenthub.pending", {
    userInput: [{ requestId: "q2", question: "Which DB?", choices: ["sqlite", "pg"], allowFreeform: false }],
    plans: [{ requestId: "pl", summary: "Plan", planContent: "# Plan", actions: ["interactive", "autopilot"], recommendedAction: "autopilot" }],
  }));
  assert.deepEqual(Object.keys(s.pending).sort(), ["p1", "pl", "q2"]);
  assert.deepEqual(s.pending.q2.choices, ["sqlite", "pg"]);
  assert.equal(s.pending.q2.allowFreeform, false);
  assert.deepEqual(s.pending.pl.actions, ["interactive", "autopilot"]);
  assert.equal(s.pending.pl.recommendedAction, "autopilot");
});

test("usage is counted once per API call, whichever event reports it", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("assistant.usage", { apiCallId: "c1", inputTokens: 100, outputTokens: 20 }));
  applyEvent(s, ev("session.usage_record", { usage: { apiCallId: "c1", inputTokens: 100, outputTokens: 20 } }));
  applyEvent(s, ev("session.usage_record", { apiCallId: "c2", inputTokens: 5, outputTokens: 1 }));
  const days = Object.values(s.usageByDay);
  assert.equal(days.length, 1);
  assert.deepEqual(days[0], { input: 105, output: 21 });
});

test("create_session and create_pull_request results are remembered for handoffs and PRs", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("tool.execution_start", { toolCallId: "t1", toolName: "create_session", arguments: { name: "Child task" } }));
  applyEvent(s, ev("tool.execution_complete", { toolCallId: "t1", success: true, result: { content: "Created session Child task (id: 0f8fad5b-d9cb-469f-a165-70867728950e)" } }));
  assert.deepEqual(s.spawned.map((x) => [x.name, x.sessionId]), [["Child task", "0f8fad5b-d9cb-469f-a165-70867728950e"]]);
  applyEvent(s, ev("tool.execution_start", { toolCallId: "t2", toolName: "create_pull_request", arguments: { title: "Fix" } }));
  applyEvent(s, ev("tool.execution_complete", { toolCallId: "t2", success: true, result: { content: "Opened https://github.com/o/r/pull/12" } }));
  assert.deepEqual(s.prs.map((p) => p.url), ["https://github.com/o/r/pull/12"]);
});

test("a message another session sent is recorded with the sender's id; other sources and plain prompts aren't", () => {
  const s = newSessionState("s1");
  const atlas = "5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  const member = "7d9f1b3c-5e7a-4c9e-8b1d-3f5a7c9e1b3d";
  applyEvent(s, ev("user.message", { content: "Please rename this session to Quokka report", source: `agent-${atlas}` }));
  applyEvent(s, ev("user.message", { content: "Child results", source: "agent-coordinator-results" }));
  applyEvent(s, ev("user.message", { content: "typed by the user" }));
  applyEvent(s, ev("user.message", { content: "a sub-agent's prompt", source: `agent-${atlas}` }, { agentId: "sub-1" }));
  // A Project's member writing to its coordinator.
  applyEvent(s, ev("user.message", { content: "Triage done", source: `agent-chat-${member}` }));
  assert.deepEqual(s.fromAgents.map((f) => [f.from, f.text]), [[atlas, "Please rename this session to Quokka report"], [member, "Triage done"]]);
  for (let i = 0; i < 25; i++) applyEvent(s, ev("user.message", { content: `note ${i}`, source: `agent-${atlas}` }));
  assert.deepEqual([s.fromAgents.length, s.fromAgents.at(-1).text], [20, "note 24"], "the last 20");
});

test("the turn's starter is the last message that isn't an autopilot continuation or the app's resume message", () => {
  const s = newSessionState("s1");
  const member = "7d9f1b3c-5e7a-4c9e-8b1d-3f5a7c9e1b3d";
  const at = (m) => new Date(Date.UTC(2026, 5, 10, 15, m)).toISOString();
  // The log tail may start reading in the middle of a turn: that turn's start isn't a notification.
  applyEvent(s, ev("assistant.turn_start", {}, { timestamp: at(-1) }));
  assert.equal(s.turnFrom, null);
  applyEvent(s, ev("user.message", { content: "Run the  digest\nnow", source: "system" }, { timestamp: at(0) }));
  applyEvent(s, ev("user.message", { content: "keep going", isAutopilotContinuation: true }, { timestamp: at(5) }));
  applyEvent(s, ev("user.message", { content: "Continue from where you left off." }, { timestamp: at(6) }));
  assert.deepEqual(s.turnFrom, { at: at(0), source: "system", from: null, head: "Run the digest now" });
  applyEvent(s, ev("user.message", { content: "Triage done", source: `agent-chat-${member}` }, { timestamp: at(9) }));
  assert.deepEqual(s.turnFrom, { at: at(9), source: `agent-chat-${member}`, from: member, head: "Triage done" });
  applyEvent(s, ev("user.message", { content: "typed" }, { timestamp: at(12) }));
  assert.deepEqual(s.turnFrom, { at: at(12), source: null, from: null, head: null });
  // Mid-turn, or woken by anything but a sub-agent the app started (a background agent or shell of its own), the
  // turn carries on.
  applyEvent(s, ev("assistant.turn_start", {}, { timestamp: at(13) }));
  applyEvent(s, ev("subagent.started", { toolCallId: "own", agentName: "general-purpose", agentDisplayName: "Scan the queue" }, { timestamp: at(13), agentId: "own" }));
  applyEvent(s, ev("session.idle", {}, { timestamp: at(14) }));
  applyEvent(s, ev("subagent.completed", { toolCallId: "own", agentName: "general-purpose", agentDisplayName: "Scan the queue" }, { timestamp: at(19), agentId: "own" }));
  applyEvent(s, ev("assistant.turn_start", {}, { timestamp: at(20) }));
  assert.equal(s.turnFrom.at, at(12));
  // One the app started while the session was idle (an automation that runs as a sub-agent) starts a turn of its own,
  // named for it, when it just finished; one that failed, or finished long before, doesn't name it.
  for (const [type, id, finished, woke] of [["subagent.completed", "t1", 29, "Wombat refresh"], ["subagent.failed", "t2", 39, null], ["subagent.completed", "t3", 49, undefined]]) {
    applyEvent(s, ev("session.idle", {}, { timestamp: at(finished - 2) }));
    applyEvent(s, ev("subagent.started", { toolCallId: id, agentName: "general-purpose", agentDisplayName: "Wombat refresh" }, { timestamp: at(finished - 1), agentId: id }));
    applyEvent(s, ev(type, { toolCallId: id, agentName: "general-purpose", agentDisplayName: "Wombat refresh" }, { timestamp: at(finished), agentId: id }));
    applyEvent(s, ev("assistant.turn_start", {}, { timestamp: at(woke === undefined ? finished + 5 : finished) }));
    if (woke === undefined) assert.equal(s.turnFrom.at, at(39), "long after: the turn carries on");
    else assert.deepEqual([s.turnFrom.source, s.turnFrom.by], ["notification", woke], `${type} at ${finished}`);
  }
  // Live, the woken session's first root events can come before its turn_start: the first work after idle counts.
  applyEvent(s, ev("session.idle", {}, { timestamp: at(60) }));
  applyEvent(s, ev("subagent.started", { toolCallId: "t4", agentName: "general-purpose", agentDisplayName: "Wombat refresh" }, { timestamp: at(60), agentId: "t4" }));
  applyEvent(s, ev("subagent.completed", { toolCallId: "t4", agentName: "general-purpose", agentDisplayName: "Wombat refresh" }, { timestamp: at(61), agentId: "t4" }));
  applyEvent(s, ev("assistant.message", { content: "Reading its result." }, { timestamp: at(61) }));
  applyEvent(s, ev("tool.execution_start", { toolCallId: "c1", toolName: "read_agent" }, { timestamp: at(62) }));
  applyEvent(s, ev("assistant.turn_start", {}, { timestamp: at(62) }));
  assert.deepEqual([s.turnFrom.at, s.turnFrom.by], [at(62), "Wombat refresh"]);
});

test("a coordinator's results from a scheduled run say so, and the member's idle note right after carries it on", () => {
  const s = newSessionState("coord");
  const member = "7d9f1b3c-5e7a-4c9e-8b1d-3f5a7c9e1b3d";
  const other = "5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  const at = (m) => new Date(Date.UTC(2026, 5, 10, 15, m)).toISOString();
  const record = (assignment, id) => JSON.stringify({ untrusted: true, assignment_id: assignment, project_session_id: null, id, handoff: "Done: nothing new {quiet}." });
  const results = (...records) => `<system_notification>\n${records.length} session result(s) are ready.\n\n${records.map((r, i) => `${i + 1}. ${r}`).join("\n")}\n</system_notification>`;
  const scheduled = record(`assignment:${other}:scheduled:watch-1:2026-06-10T15:00:00.000Z:0`, member);
  applyEvent(s, ev("user.message", { content: results(scheduled), source: "agent-coordinator-results" }, { timestamp: at(0) }));
  assert.deepEqual([s.turnFrom.scheduled, s.turnFrom.members], [true, [member]]);
  applyEvent(s, ev("user.message", { content: 'Chat "Numbat watch" idle.', source: `agent-chat-${member}` }, { timestamp: at(1) }));
  assert.deepEqual([s.turnFrom.scheduled, s.turnFrom.from], [true, member]);
  // The window runs from the run's results, not from the last note; and only the app's idle note carries it on.
  applyEvent(s, ev("user.message", { content: 'Chat "Numbat watch" idle.', source: `agent-chat-${member}` }, { timestamp: at(25) }));
  assert.equal(s.turnFrom.scheduled, true);
  applyEvent(s, ev("user.message", { content: 'Chat "Numbat watch" idle.', source: `agent-chat-${member}` }, { timestamp: at(35) }));
  assert.equal(s.turnFrom.scheduled, undefined);
  applyEvent(s, ev("user.message", { content: results(scheduled), source: "agent-coordinator-results" }, { timestamp: at(36) }));
  applyEvent(s, ev("user.message", { content: "Can you also check the backlog?", source: `agent-chat-${member}` }, { timestamp: at(37) }));
  assert.equal(s.turnFrom.scheduled, undefined);
  // Results from work someone asked for, or mixed with it, aren't a scheduled run's; neither is another member's note.
  const mixed = results(scheduled, record(`assignment:${other}:toolu_01`, other));
  applyEvent(s, ev("user.message", { content: mixed, source: "agent-coordinator-results" }, { timestamp: at(40) }));
  assert.equal(s.turnFrom.scheduled, undefined);
  // The sidecar sends only a message's start: one whose records don't all arrive isn't taken for a scheduled run's.
  applyEvent(s, ev("user.message", { content: mixed.slice(0, mixed.indexOf("2. ")), source: "agent-coordinator-results" }, { timestamp: at(41) }));
  assert.equal(s.turnFrom.scheduled, undefined);
  applyEvent(s, ev("user.message", { content: results(scheduled), source: "agent-coordinator-results" }, { timestamp: at(42) }));
  applyEvent(s, ev("user.message", { content: 'Chat "Quokka" idle.', source: `agent-chat-${other}` }, { timestamp: at(43) }));
  assert.equal(s.turnFrom.scheduled, undefined);
  // Two members' scheduled results: each one's idle note carries the run on.
  const both = results(scheduled, record(`assignment:${other}:scheduled:watch-2:2026-06-10T15:00:00.000Z:0`, other));
  applyEvent(s, ev("user.message", { content: both, source: "agent-coordinator-results" }, { timestamp: at(50) }));
  applyEvent(s, ev("user.message", { content: 'Chat "Numbat watch" idle.', source: `agent-chat-${member}` }, { timestamp: at(51) }));
  applyEvent(s, ev("user.message", { content: 'Chat "Quokka" idle.', source: `agent-chat-${other}` }, { timestamp: at(52) }));
  assert.deepEqual([s.turnFrom.scheduled, s.turnFrom.from], [true, other]);
});

test("a turn cut off mid-way is recorded: the session shut down, or came back in a new runtime, with its turn open; a turn that ended, an abort or a new message isn't", () => {
  const run = (...types) => {
    const s = newSessionState("s1");
    for (const t of types) applyEvent(s, ev(t));
    return s;
  };
  assert.ok(run("assistant.turn_start", "tool.execution_start", "session.shutdown").cutOffAt, "the app shut it down mid-turn");
  assert.equal(run("assistant.turn_start", "assistant.turn_end", "session.shutdown").cutOffAt, null, "closed after its turn ended");
  assert.equal(run("assistant.turn_start", "abort", "session.shutdown").cutOffAt, null, "you stopped it");
  assert.equal(run("assistant.turn_start", "session.error", "session.shutdown").cutOffAt, null, "it failed (counted as such)");
  const crashed = run("user.message", "assistant.turn_start", "session.resume");
  assert.ok(crashed.cutOffAt, "a new runtime while its turn was open: the old one went away");
  assert.equal(crashed.status, "idle");
  applyEvent(crashed, ev("user.message", { content: "Continue from where you left off." }));
  assert.equal(crashed.cutOffAt, null, "a new message carries on");
  const sub = run("assistant.turn_start");
  applyEvent(sub, ev("assistant.turn_end", {}, { agentId: "sub-1" }));
  applyEvent(sub, ev("session.shutdown"));
  assert.ok(sub.cutOffAt, "a sub-agent's turn ending isn't the session's");
});

test("a cut-off that waited on the user says so: an open request, or ask_user running in that turn; a call its runtime lost doesn't mark later cut-offs", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("user.message", { content: "Tidy the burrow" }));
  applyEvent(s, ev("assistant.turn_start"));
  applyEvent(s, ev("tool.execution_start", { toolCallId: "call-ask", toolName: "ask_user", arguments: { question: "Which burrow?" } }));
  applyEvent(s, ev("session.shutdown"));
  assert.deepEqual([!!s.cutOffAt, s.cutOffWaiting], [true, true], "the app restarted while ask_user waited on you");
  // It comes back, you answer in a new message, and it carries on; the old call never completes.
  applyEvent(s, ev("session.resume"));
  applyEvent(s, ev("user.message", { content: "Use the east burrow and finish" }));
  applyEvent(s, ev("assistant.turn_start"));
  applyEvent(s, ev("tool.execution_start", { toolCallId: "call-edit", toolName: "edit", arguments: { path: "burrow.md" } }));
  applyEvent(s, ev("session.shutdown"));
  assert.deepEqual([!!s.cutOffAt, s.cutOffWaiting], [true, false], "an ordinary cut-off: nothing waits on you");
  // A question answered in this turn doesn't count.
  applyEvent(s, ev("session.resume"));
  applyEvent(s, ev("user.message", { content: "carry on" }));
  applyEvent(s, ev("assistant.turn_start"));
  applyEvent(s, ev("tool.execution_start", { toolCallId: "call-ask-2", toolName: "ask_user", arguments: { question: "Which burrow?" } }));
  applyEvent(s, ev("tool.execution_complete", { toolCallId: "call-ask-2", success: true, result: { content: "User selected: east" } }));
  applyEvent(s, ev("session.shutdown"));
  assert.deepEqual([!!s.cutOffAt, s.cutOffWaiting], [true, false]);
  // A plan waiting for approval when the runtime crashes.
  applyEvent(s, ev("session.resume"));
  applyEvent(s, ev("assistant.turn_start"));
  applyEvent(s, ev("exit_plan_mode.requested", { requestId: "p1", summary: "Tidy it" }));
  applyEvent(s, ev("session.resume"));
  assert.deepEqual([!!s.cutOffAt, s.cutOffWaiting], [true, true]);
});

test("a request a lost runtime left open doesn't mark later cut-offs: only what was asked in the turn that was cut off counts", () => {
  const s = newSessionState("s1");
  const at = (m) => new Date(Date.UTC(2026, 10, 24, 15, m)).toISOString();
  applyEvent(s, ev("assistant.turn_start", {}, { timestamp: at(0) }));
  applyEvent(s, ev("permission.requested", { requestId: "perm1", permissionRequest: { kind: "shell", fullCommandText: "ls" } }, { timestamp: at(1) }));
  // Its runtime goes away without a word the hub sees, and you carry on in a new turn; then the app restarts.
  applyEvent(s, ev("user.message", { content: "carry on" }, { timestamp: at(4) }));
  applyEvent(s, ev("assistant.turn_start", {}, { timestamp: at(4) }));
  assert.ok(s.pending.perm1, "still listed");
  applyEvent(s, ev("tool.execution_start", { toolCallId: "call-edit", toolName: "edit", arguments: { path: "a.md" } }, { timestamp: at(5) }));
  applyEvent(s, ev("session.shutdown", {}, { timestamp: at(6) }));
  assert.deepEqual([!!s.cutOffAt, s.cutOffWaiting], [true, false]);
  // One asked in the turn that was cut off counts, at the same instant too.
  const t = newSessionState("s2");
  applyEvent(t, ev("assistant.turn_start", {}, { timestamp: at(10) }));
  applyEvent(t, ev("permission.requested", { requestId: "perm2", permissionRequest: { kind: "shell", fullCommandText: "ls" } }, { timestamp: at(10) }));
  applyEvent(t, ev("session.resume", {}, { timestamp: at(11) }));
  assert.deepEqual([!!t.cutOffAt, t.cutOffWaiting], [true, true]);
});

test("what the user answers, a request first seen in a snapshot, and the ask_user call in the log count for what the agent asks next", () => {
  const run = (...events) => {
    const s = newSessionState("s1");
    applyEvent(s, ev("user.message", { content: "Fix the failing tests" }));
    for (const [type, data] of events) applyEvent(s, ev(type, data));
    return s.saidHeld;
  };
  assert.equal(run(["user_input.requested", { requestId: "q1", question: "What next?", choices: ["Stop here", "Keep going"] }],
    ["user_input.completed", { requestId: "q1", answer: "Merge the PR and deploy it to production", wasFreeform: true }]), 'it mentions "Merge"', "a freeform answer");
  assert.equal(run(["exit_plan_mode.requested", { requestId: "p1", summary: "Tidy it" }], ["exit_plan_mode.completed", { requestId: "p1", approved: false, feedback: "Also delete the old copies" }]), 'it mentions "delete"');
  assert.equal(run(["agenthub.pending", { userInput: [{ requestId: "q2", question: "Delete the 4 stale branches?", choices: ["Yes", "No"] }], elicitation: [], plans: [] }]), 'it mentions "Delete"', "first seen in a snapshot");
  assert.equal(run(["tool.execution_start", { toolCallId: "c1", toolName: "ask_user", arguments: { question: "Archive the old board?", choices: ["Yes", "No"] } }]), 'it mentions "Archive"', "the call in the log");
  assert.equal(run(["tool.execution_start", { toolCallId: "c2", toolName: "ask_user", arguments: { question: "Which one?" } }],
    ["tool.execution_complete", { toolCallId: "c2", success: true, result: { content: "User responded: push it, then force the tag" } }]), 'it mentions "force"', "the answer in the tool's result");
  assert.equal(run(["user_input.requested", { requestId: "q9", question: "Which branches?", choices: ["All", "Some"] }], ["user_input.completed", { requestId: "q9" }]),
    "the hub didn't see how you answered", "an older sidecar's bare completion");
  assert.equal(run(["elicitation.requested", { requestId: "f9", message: "Settings", mode: "form" }]), "the hub didn't see the whole form", "a form too big to send");
  assert.equal(run(["tool.execution_start", { toolCallId: "c9", toolName: "ask_user", arguments: { question: `${"Which wombat export format? ".repeat(8)}…` } }]), null,
    "the sidecar's short copy of the call isn't the request: only its words count");
  // An instruction from another session or an automation counts too; autopilot's "continue" doesn't.
  assert.equal(run(["user.message", { content: "Merge PR #12 and deploy it once CI is green.", source: "agent-5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47" }]), 'it mentions "Merge"');
  assert.equal(run(["user.message", { content: "Send the weekly digest.", source: "system" }]), 'it mentions "Send"');
  assert.equal(run(["user.message", { content: "Carry on, then deploy", isAutopilotContinuation: true }]), null);
  assert.equal(run(["tool.execution_start", { toolCallId: "c3", toolName: "exit_plan_mode", arguments: { summary: "Read the logs" } }],
    ["tool.execution_complete", { toolCallId: "c3", success: true, result: { content: "Plan approved! Exited plan mode. You are now in interactive mode." } }]), null, "the app's own \"approved\" isn't the user's words");
});

test("the same request sent again keeps what was known of it: whose it was and what was said before it, never loosened", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("user.message", { content: "Tidy the burrow" }));
  applyEvent(s, ev("assistant.message", { content: "Next I'll force-push main." }));
  applyEvent(s, ev("user_input.requested", { requestId: "q1", question: "Go ahead?", choices: ["Yes", "No"] }));
  applyEvent(s, ev("user_input.requested", { requestId: "q2", question: "Which one?", choices: ["A", "B"] }, { agentId: "sub-1" }));
  // A prompt (anyone's that has no source) starts over, and both requests come again, as root ones.
  applyEvent(s, ev("user.message", { content: "ok" }));
  applyEvent(s, ev("user_input.requested", { requestId: "q1", question: "Go ahead?", choices: ["Yes", "No"] }));
  applyEvent(s, ev("user_input.requested", { requestId: "q2", question: "Which one?", choices: ["A", "B"] }));
  assert.deepEqual([s.pending.q1.saidHeld, s.pending.q2.subagent, "said" in s.pending.q2], ['it mentions "force"', true, false]);
});

test("a state saved before 0.15 is brought up to date: its cut-off's waiting is unknown, and an ask_user running in its open turn still counts", () => {
  const saved = { ...newSessionState("s1"), cutOffAt: "2026-11-24T15:00:00.000Z", callNames: { "call-a": "ask_user", "call-pr": "create_pull_request" } };
  delete saved.cutOffWaiting;
  delete saved.blockingCalls;
  delete saved.turnStartAt;
  assert.equal(restoreState("s1", saved).cutOffWaiting, "unknown");
  assert.deepEqual(restoreState("s1", { ...saved, cutOffAt: null, turnOpen: true }).blockingCalls, { "call-a": null });
  const open = restoreState("s1", { ...saved, cutOffAt: null, turnOpen: true });
  applyEvent(open, ev("session.shutdown"));
  assert.deepEqual([!!open.cutOffAt, open.cutOffWaiting], [true, true]);
  // One saved by 0.15 keeps what it says.
  assert.deepEqual([restoreState("s1", { ...saved, cutOffWaiting: false }).cutOffWaiting, restoreState("s1", { ...saved, turnOpen: true, blockingCalls: {} }).blockingCalls], [false, {}]);
  assert.equal(restoreState("s1", null).id, "s1");
  // 0.14 kept a running ask_user only as its last tool.
  const v14 = { ...saved, callNames: {}, cutOffAt: null, turnOpen: true, lastTool: { name: "ask_user", callId: "call-14", at: "2026-11-24T15:00:00.000Z", running: true } };
  assert.deepEqual(restoreState("s1", v14).blockingCalls, { "call-14": "2026-11-24T15:00:00.000Z" });
  assert.deepEqual(restoreState("s1", { ...v14, lastTool: { ...v14.lastTool, running: false } }).blockingCalls, {});
});

test("a question, form or plan keeps what the agent said before it asked: the guard's verdict on everything since your last prompt, and its last two messages; the sidecar's snapshot keeps them, and a new runtime drops the old one's permission prompts", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("user.message", { content: "Tidy the burrow" }));
  for (const content of ["Next I'll force-push the rebased branch.", "Running the tests first.", "Tests pass."]) applyEvent(s, ev("assistant.message", { content }));
  applyEvent(s, ev("assistant.message", { content: "a sub-agent's words" }, { agentId: "sub-1" }));
  applyEvent(s, ev("user_input.requested", { requestId: "q1", question: "Go ahead?", choices: ["Yes", "No"] }));
  assert.deepEqual([s.pending.q1.said, s.pending.q1.saidHeld], [["Running the tests first.", "Tests pass."], 'it mentions "force"'], "past the two it keeps");
  applyEvent(s, ev("user_input.requested", { requestId: "q-sub", question: "Which one?" }, { agentId: "sub-1" }));
  assert.deepEqual([s.pending["q-sub"].subagent, "said" in s.pending["q-sub"]], [true, false], "a sub-agent's words aren't kept");
  // The snapshot rebuilds them without these; they're kept. One the hub first sees in a snapshot has none.
  applyEvent(s, ev("agenthub.pending", { userInput: [{ requestId: "q1", question: "Go ahead?", choices: ["Yes", "No"] }, { requestId: "q-sub", question: "Which one?" }, { requestId: "q-new", question: "And this?" }], elicitation: [], plans: [] }));
  assert.deepEqual([s.pending.q1.said?.length, s.pending.q1.saidHeld, s.pending["q-sub"].subagent, "said" in s.pending["q-new"]], [2, 'it mentions "force"', true, false]);
  // Only your own prompt starts over: not an autopilot continuation, the app's resume message, or Atlas's restart.
  applyEvent(s, ev("user.message", { content: "continue", isAutopilotContinuation: true }));
  applyEvent(s, ev("user.message", { content: "Continue from where you left off." }));
  applyEvent(s, ev("user.message", { content: "Agent Hub restart: carry on.", source: "agent-5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47" }));
  assert.equal(s.saidHeld, 'it mentions "force"');
  applyEvent(s, ev("user.message", { content: "Go on" }));
  applyEvent(s, ev("exit_plan_mode.requested", { requestId: "p1", summary: "Tidy it", planContent: "1. Delete the stale branches" }));
  assert.deepEqual([s.pending.p1.said, s.pending.p1.saidHeld], [[], null]);
  // Its own words count for what it asks next, and so does your prompt.
  applyEvent(s, ev("user_input.requested", { requestId: "q2", question: "Same for the next one?", choices: ["Yes", "No"] }));
  assert.equal(s.pending.q2.saidHeld, 'it mentions "Delete"');
  applyEvent(s, ev("user.message", { content: "Rebase onto main and force-push it." }));
  applyEvent(s, ev("assistant.message", { content: "Rebased cleanly; the tests pass." }));
  applyEvent(s, ev("user_input.requested", { requestId: "q3", question: "Ready to push?", choices: ["Yes", "No"] }));
  assert.equal(s.pending.q3.saidHeld, 'it mentions "force"');
  // A new runtime: the old one's permission prompt is gone; the rest wait for the new sidecar's snapshot.
  applyEvent(s, ev("permission.requested", { requestId: "perm1", permissionRequest: { kind: "shell", fullCommandText: "ls" } }));
  applyEvent(s, ev("session.resume"));
  assert.deepEqual(Object.keys(s.pending).sort(), ["p1", "q-new", "q-sub", "q1", "q2", "q3"]);
  // A state saved before the hub checked every message: what the agent said is unknown until your next prompt.
  const old = { ...newSessionState("s2"), lastAssistant: { text: "Next I'll merge it.", at: "2026-11-24T15:00:00.000Z" } };
  delete old.saidHeld;
  assert.match(restoreState("s2", old).saidHeld, /didn't see everything/);
});

test("how the user settled a question, form or plan is kept for Atlas's jury: the 0.7 sidecar's answer, an older sidecar's bare completion, and what the tool returned", () => {
  const s = newSessionState("s1");
  applyEvent(s, ev("assistant.turn_start", { turnId: "1" }));
  applyEvent(s, ev("tool.execution_start", { toolCallId: "call-q", toolName: "ask_user", arguments: { question: "Which DB?", choices: ["sqlite", "pg"] } }));
  applyEvent(s, ev("user_input.requested", { requestId: "q1", toolCallId: "call-q", question: "Which DB?", choices: ["sqlite", "pg"] }));
  assert.equal(s.pending.q1.toolCallId, "call-q");
  // The sidecar's snapshot of what's pending comes right after, without the call: the request keeps its own.
  applyEvent(s, ev("agenthub.pending", { userInput: [{ requestId: "q1", question: "Which DB?", choices: ["sqlite", "pg"] }], elicitation: [], plans: [] }));
  assert.equal(s.pending.q1.toolCallId, "call-q");
  applyEvent(s, ev("user_input.completed", { requestId: "q1", answer: "pg", wasFreeform: false }));
  applyEvent(s, ev("tool.execution_complete", { toolCallId: "call-q", success: true, decisionHead: "User selected: pg" }));
  assert.deepEqual(s.answers.map(({ at, since, ...a }) => a), [{ requestId: "q1", toolCallId: "call-q", kind: "question", answer: "pg", freeform: false }]);
  assert.deepEqual(s.toolResults.map(({ at, ...r }) => r), [{ toolCallId: "call-q", tool: "ask_user", success: true, head: "User selected: pg", detailed: "" }]);

  // An older sidecar says only that the plan was settled; the log's raw result has the words.
  applyEvent(s, ev("exit_plan_mode.requested", { requestId: "p1", summary: "Read the logs" }));
  applyEvent(s, ev("exit_plan_mode.completed", { requestId: "p1" }));
  assert.deepEqual(Object.keys(s.pending), []);
  assert.deepEqual([s.answers[1].kind, s.answers[1].approved], ["plan", undefined]);
  applyEvent(s, ev("tool.execution_start", { toolCallId: "call-p", toolName: "exit_plan_mode", arguments: { summary: "Read the logs" } }));
  applyEvent(s, ev("tool.execution_complete", { toolCallId: "call-p", success: true, result: { content: "Plan approved! Exited plan mode. You are now in autopilot mode.", detailedContent: "Plan approved" } }));
  assert.equal(s.toolResults[1].head, "Plan approved! Exited plan mode. You are now in autopilot mode.");

  applyEvent(s, ev("elicitation.completed", { requestId: "f1", action: "accept", content: { format: "csv", rows: 100 } }));
  applyEvent(s, ev("exit_plan_mode.completed", { requestId: "p2", approved: false, selectedAction: null, feedback: "split it" }));
  assert.deepEqual(s.answers.slice(2).map((a) => [a.kind, a.action ?? null, a.content ?? null, a.approved ?? null, a.feedback ?? null]),
    [["elicitation", "accept", { format: "csv", rows: 100 }, null, null], ["plan", null, null, false, "split it"]]);
  applyEvent(s, ev("permission.completed", { requestId: "x1" }));
  assert.equal(s.answers.length, 4, "a permission isn't the jury's");
});
