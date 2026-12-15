import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAnswers } from "../hub/tail.mjs";

test("the user's answers to ask_user and exit_plan_mode come from the end of a session's log, for sidecars that don't send them", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-answers-"));
  const id = "00000000-0000-4000-8000-000000000042";
  fs.mkdirSync(path.join(home, "session-state", id), { recursive: true });
  const line = (type, data, ts) => JSON.stringify({ type, data, timestamp: ts, id: `${type}-${ts}` });
  fs.writeFileSync(path.join(home, "session-state", id, "events.jsonl"), [
    line("tool.execution_start", { toolCallId: "old", toolName: "ask_user", arguments: { question: "Before?" } }, "2026-06-10T08:00:00.000Z"),
    line("tool.execution_complete", { toolCallId: "old", success: true, result: { content: "User selected: early" } }, "2026-06-10T08:01:00.000Z"),
    line("tool.execution_start", { toolCallId: "q", toolName: "ask_user", arguments: JSON.stringify({ message: "Export settings", requestedSchema: { properties: { format: {}, rows: {} } } }) }, "2026-06-10T10:00:00.000Z"),
    line("tool.execution_start", { toolCallId: "x", toolName: "powershell", arguments: { command: "ls" } }, "2026-06-10T10:00:01.000Z"),
    line("tool.execution_complete", { toolCallId: "x", success: true, result: { content: "files" } }, "2026-06-10T10:00:02.000Z"),
    line("tool.execution_complete", { toolCallId: "q", success: true, result: { content: "User responded: format=json, rows=5" } }, "2026-06-10T10:02:00.000Z"),
    line("tool.execution_start", { toolCallId: "p", toolName: "exit_plan_mode", arguments: { summary: "Read the logs" } }, "2026-06-10T10:05:00.000Z"),
    line("tool.execution_complete", { toolCallId: "p", success: true, result: { content: "Plan approved! Exited plan mode.", detailedContent: "✅ Plan approved" } }, "2026-06-10T10:06:00.000Z"),
    "{not json",
  ].join("\n") + "\n");
  const got = readAnswers(home, id, "2026-06-10T09:00:00.000Z");
  assert.deepEqual(got.map((c) => [c.toolCallId, c.tool, c.question, c.fields, c.head]), [
    ["q", "ask_user", "Export settings", ["format", "rows"], "User responded: format=json, rows=5"],
    ["p", "exit_plan_mode", "Read the logs", null, "Plan approved! Exited plan mode."],
  ]);
  assert.equal(got[1].detailed, "✅ Plan approved");
  assert.deepEqual(readAnswers(home, "../escape", null), [], "only session ids");
  assert.deepEqual(readAnswers(home, "00000000-0000-4000-8000-000000000043", null), [], "no log");
  fs.rmSync(home, { recursive: true, force: true });
});
