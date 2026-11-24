import test from "node:test";
import assert from "node:assert/strict";
import { newSessionState, applyEvent } from "../hub/reducer.mjs";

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
