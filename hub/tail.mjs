// Backfill for sessions without a live sidecar: incrementally reads
// ~/.copilot/session-state/<id>/events.jsonl. Only persisted events are there
// (no session.idle, assistant.intent, user_input.requested), so this is a
// best-effort view; the sidecar is the source of truth for live state.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { newPromptRecord, notePrompt } from "./reducer.mjs";

const INITIAL_BYTES = 256 * 1024;
const MAX_READ = 2 * 1024 * 1024;
const NEWLINE = 10;
const SESSION_ID = /^[A-Za-z0-9-]{8,80}$/;

/**
 * One pass over a session's whole events.jsonl for the user's prompts (see isUserPrompt), plus the client that runs it
 * (workspace.yaml client_name). The live feed and the tail only see recent events, so the hub runs this once per
 * session to learn its first message and its prompts from before the hub knew about it. Read-only.
 */
export async function scanPrompts(copilotHome, id) {
  const out = { ...newPromptRecord(), client: null, found: false };
  if (!SESSION_ID.test(id)) return out;
  const dir = path.join(copilotHome, "session-state", id);
  try {
    const m = /^client_name:[ \t]*(.+)$/m.exec(await fs.promises.readFile(path.join(dir, "workspace.yaml"), "utf8"));
    if (m) out.client = m[1].trim().replace(/^['"]|['"]$/g, "").slice(0, 100);
  } catch {}
  const file = path.join(dir, "events.jsonl");
  try {
    await fs.promises.access(file);
  } catch {
    return out;
  }
  out.found = true;
  const input = fs.createReadStream(file, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"user.message"')) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev?.type === "user.message" && !ev.agentId) notePrompt(out, ev);
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return out;
}

const ANSWER_READ = 2 * 1024 * 1024;
const ANSWER_TOOLS = new Set(["ask_user", "exit_plan_mode"]);

/**
 * How the user answered ask_user and exit_plan_mode since a time, from the end of a session's events.jsonl: each call's
 * question (or plan summary), its form fields, and what the tool returned. For sessions whose sidecar (before 0.7)
 * doesn't send the answer: the hub's jury compares it with its votes. Read-only; the last 2 MB only.
 * @returns {{ toolCallId, tool, startAt, at, success, head, detailed, question, fields }[]} oldest first
 */
export function readAnswers(copilotHome, id, sinceIso) {
  if (!SESSION_ID.test(id)) return [];
  const file = path.join(copilotHome, "session-state", id, "events.jsonl");
  let text;
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, ANSWER_READ);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, buf, 0, len, size - len);
    } finally {
      fs.closeSync(fd);
    }
    text = buf.toString("utf8");
    if (size > len) text = text.slice(text.indexOf("\n") + 1);
  } catch {
    return [];
  }
  const calls = new Map();
  const out = [];
  for (const line of text.split("\n")) {
    const start = line.includes('"tool.execution_start"') && (line.includes('"ask_user"') || line.includes('"exit_plan_mode"'));
    if (!start && !line.includes('"tool.execution_complete"')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const d = ev?.data || {};
    if (ev?.type === "tool.execution_start" && ANSWER_TOOLS.has(d.toolName) && d.toolCallId) {
      if (sinceIso && String(ev.timestamp) < sinceIso) continue;
      let args = d.arguments;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      const props = args?.requestedSchema?.properties;
      calls.set(d.toolCallId, {
        tool: d.toolName,
        startAt: ev.timestamp,
        question: String(args?.question ?? args?.message ?? args?.summary ?? "").slice(0, 300),
        fields: props && typeof props === "object" ? Object.keys(props).slice(0, 20) : null,
      });
    } else if (ev?.type === "tool.execution_complete" && calls.has(d.toolCallId)) {
      const c = calls.get(d.toolCallId);
      calls.delete(d.toolCallId);
      const r = d.result;
      out.push({
        toolCallId: d.toolCallId, ...c, at: ev.timestamp, success: d.success !== false,
        head: String(typeof r === "string" ? r : r?.content ?? "").slice(0, 600),
        detailed: String(r?.detailedContent ?? "").slice(0, 200),
      });
    }
  }
  return out;
}

export class Tailer {
  constructor(copilotHome, onEvents) {
    this.root = path.join(copilotHome, "session-state");
    this.onEvents = onEvents;
    this.offsets = new Map();
    this.skipPartial = new Set();
  }

  poll(ids) {
    for (const id of ids) {
      try {
        this._pollOne(id);
      } catch {}
    }
  }

  _pollOne(id) {
    if (!SESSION_ID.test(id)) return;
    const file = path.join(this.root, id, "events.jsonl");
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    let offset = this.offsets.get(id);
    if (offset === undefined || size < offset) {
      offset = Math.max(0, size - INITIAL_BYTES);
      if (offset > 0) this.skipPartial.add(id);
    }
    if (size === offset) {
      this.offsets.set(id, offset);
      return;
    }
    const len = Math.min(size - offset, MAX_READ);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r");
    let read;
    try {
      read = fs.readSync(fd, buf, 0, len, offset);
    } finally {
      fs.closeSync(fd);
    }
    if (read <= 0) return;
    let start = 0;
    if (this.skipPartial.has(id)) {
      const nl = buf.indexOf(NEWLINE);
      if (nl < 0 || nl >= read) {
        this.offsets.set(id, offset + read);
        return;
      }
      start = nl + 1;
      this.skipPartial.delete(id);
    }
    const lastNl = buf.lastIndexOf(NEWLINE, read - 1);
    if (lastNl < start) {
      if (read === MAX_READ) {
        // A single oversized record: skip past it.
        this.offsets.set(id, offset + read);
        this.skipPartial.add(id);
      }
      return;
    }
    this.offsets.set(id, offset + lastNl + 1);
    const events = [];
    for (const line of buf.toString("utf8", start, lastNl).split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev && typeof ev.type === "string") events.push(ev);
      } catch {}
    }
    if (events.length) this.onEvents(id, events);
  }
}
