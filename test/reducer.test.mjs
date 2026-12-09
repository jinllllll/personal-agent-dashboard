import test from "node:test";
import assert from "node:assert/strict";
import { newSessionState, applyEvent, activityLine } from "../hub/reducer.mjs";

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
  applyEvent(s, ev("user.message", { content: "Run the digest", source: "system" }, { timestamp: at(0) }));
  applyEvent(s, ev("user.message", { content: "keep going", isAutopilotContinuation: true }, { timestamp: at(5) }));
  applyEvent(s, ev("user.message", { content: "Continue from where you left off." }, { timestamp: at(6) }));
  assert.deepEqual(s.turnFrom, { at: at(0), source: "system", from: null });
  applyEvent(s, ev("user.message", { content: "Triage done", source: `agent-chat-${member}` }, { timestamp: at(9) }));
  assert.deepEqual(s.turnFrom, { at: at(9), source: `agent-chat-${member}`, from: member });
  applyEvent(s, ev("user.message", { content: "typed" }, { timestamp: at(12) }));
  assert.deepEqual(s.turnFrom, { at: at(12), source: null, from: null });
});
