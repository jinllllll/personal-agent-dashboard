// Pure event -> session-state reducer. Shared by the live sidecar feed and the
// events.jsonl backfill, so it must tolerate both slimmed and raw SDK events.

export const STATE_PRIORITY = { needs_input: 0, error: 1, done: 2, working: 3, idle: 4, offline: 5 };

export function newSessionState(id) {
  return {
    id,
    title: null,
    meta: {},
    status: "idle",
    statusAt: null,
    pending: {},
    intent: null,
    intentAt: null,
    lastTool: null,
    lastAssistant: null,
    lastUser: null,
    todos: null,
    subagents: {},
    tokens: { input: 0, output: 0 },
    model: null,
    mode: null,
    task: null,
    error: null,
    turns: 0,
    lastType: null,
    lastEventAt: null,
    startedAt: null,
    shutdownAt: null,
  };
}

export function oneLine(value) {
  if (value == null) return "";
  const s = typeof value === "string" ? value : safeJson(value);
  return s.replace(/\s+/g, " ").trim();
}

export function cut(value, max) {
  if (value == null) return null;
  const s = typeof value === "string" ? value : safeJson(value);
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function safeJson(v) {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const TOOL_ARG_KEYS = ["description", "intent", "question", "summary", "command", "path", "pattern", "query", "url", "prompt", "name", "operation", "title", "message"];

export function describeTool(args, max = 160) {
  let a = args;
  if (typeof a === "string") {
    try {
      a = JSON.parse(a);
    } catch {
      return cut(oneLine(a), max);
    }
  }
  if (!a || typeof a !== "object") return "";
  for (const k of TOOL_ARG_KEYS) {
    if (typeof a[k] === "string" && a[k].trim()) return cut(oneLine(a[k]), max);
  }
  return "";
}

// Tools that block on the user; keep their question long enough to show it in full.
const BLOCKING_TOOLS = new Set(["ask_user", "exit_plan_mode"]);

export function describePermission(pr) {
  if (!pr || typeof pr !== "object") return "permission";
  const mcp = pr.serverName ? `${pr.serverName}${pr.toolName ? "/" + pr.toolName : ""}` : null;
  const detail =
    pr.fullCommandText || pr.fileName || pr.path || pr.url || mcp || pr.toolName || pr.extensionName ||
    pr.workflowName || pr.subject || pr.fact || pr.intention || "";
  return cut(oneLine(`${pr.kind || "permission"}: ${detail}`), 300);
}

export function summarizeTodos(rows, at) {
  if (!Array.isArray(rows)) return null;
  const items = rows.slice(0, 200).map((r) => ({
    id: cut(String(r?.id ?? ""), 80),
    title: cut(oneLine(r?.title || r?.id || ""), 140),
    status: String(r?.status || "pending"),
  }));
  const titles = (status) => items.filter((i) => i.status === status).map((i) => i.title);
  return {
    total: items.length,
    done: titles("done").length,
    inProgress: titles("in_progress").slice(0, 3),
    blocked: titles("blocked").slice(0, 3),
    items: items.slice(0, 60),
    at,
  };
}

const WAITING_KIND = {
  "permission.requested": "permission",
  "user_input.requested": "question",
  "elicitation.requested": "elicitation",
  "exit_plan_mode.requested": "plan",
};

/**
 * Applies one event to the session state in place. Returns true when anything
 * visible changed. Sub-agent events (agentId set) only affect waits, usage and
 * sub-agent counts so they never flip the root agent's status.
 */
export function applyEvent(s, ev) {
  if (!ev || typeof ev.type !== "string") return false;
  const d = ev.data && typeof ev.data === "object" ? ev.data : {};
  const ts = typeof ev.timestamp === "string" ? ev.timestamp : new Date().toISOString();
  const root = !ev.agentId;
  const setStatus = (st) => {
    if (s.status !== st) {
      s.status = st;
      s.statusAt = ts;
    }
  };
  let changed = true;

  switch (ev.type) {
    case "agenthub.meta": {
      for (const k of ["title", "name", "summary", "cwd", "branch", "client", "gitRoot", "workspacePath", "sidecarVersion"]) {
        if (typeof d[k] === "string" && d[k]) s.meta[k] = cut(d[k], 300);
      }
      break;
    }
    case "agenthub.todos":
      s.todos = summarizeTodos(d.rows, ts);
      break;
    case "session.start":
      s.startedAt = ts;
      s.shutdownAt = null;
      applyContext(s, d.context);
      if (typeof d.selectedModel === "string") s.model = d.selectedModel;
      if (s.status === "offline") setStatus("idle");
      break;
    case "session.resume":
      s.shutdownAt = null;
      applyContext(s, d.context);
      if (s.status === "offline") setStatus("idle");
      break;
    case "session.title_changed":
      if (!d.title) return false;
      s.title = cut(oneLine(d.title), 200);
      break;
    case "session.mode_changed":
      s.mode = d.newMode ?? s.mode;
      break;
    case "session.model_change":
      s.model = d.newModel ?? s.model;
      break;
    case "user.message":
      if (!root) {
        changed = false;
        break;
      }
      s.lastUser = {
        text: cut(oneLine(d.content), 300),
        at: ts,
        messageId: d.messageId ?? null,
        autopilot: !!d.isAutopilotContinuation,
      };
      s.error = null;
      s.shutdownAt = null;
      setStatus("working");
      break;
    case "assistant.turn_start":
      if (!root) {
        changed = false;
        break;
      }
      s.turns += 1;
      if (typeof d.model === "string") s.model = d.model;
      if (s.status !== "working") {
        s.error = null;
        setStatus("working");
      }
      break;
    case "assistant.intent":
      if (!root || !d.intent) {
        changed = false;
        break;
      }
      s.intent = cut(oneLine(d.intent), 200);
      s.intentAt = ts;
      if (s.status === "idle" || s.status === "offline") setStatus("working");
      break;
    case "tool.execution_start":
      if (!root) {
        changed = false;
        break;
      }
      s.lastTool = {
        name: cut(String(d.toolName ?? "tool"), 80),
        title: d.toolTitle ? cut(String(d.toolTitle), 80) : null,
        detail: describeTool(d.arguments, BLOCKING_TOOLS.has(d.toolName) ? 600 : 160),
        callId: d.toolCallId ?? null,
        at: ts,
        running: true,
        ok: null,
      };
      if (s.status === "idle" || s.status === "offline") setStatus("working");
      break;
    case "tool.execution_complete":
      if (!s.lastTool || !d.toolCallId || s.lastTool.callId !== d.toolCallId) {
        changed = false;
        break;
      }
      s.lastTool.running = false;
      s.lastTool.ok = d.success !== false;
      break;
    case "assistant.message": {
      const text = root ? oneLine(d.content) : "";
      if (!text) {
        changed = false;
        break;
      }
      s.lastAssistant = { text: cut(text, 400), at: ts };
      break;
    }
    case "assistant.turn_end":
      break;
    case "assistant.usage":
      s.tokens.input += num(d.inputTokens);
      s.tokens.output += num(d.outputTokens);
      if (root && typeof d.model === "string") s.model = d.model;
      break;
    case "session.idle":
      if (!root) {
        changed = false;
        break;
      }
      s.pending = {};
      s.subagents = {};
      if (s.lastTool) s.lastTool.running = false;
      if (s.status === "working") setStatus("idle");
      break;
    case "session.autopilot_stopped":
      if (s.status === "working") setStatus("idle");
      else changed = false;
      break;
    case "session.task_complete":
      if (!root) {
        changed = false;
        break;
      }
      s.task = {
        summary: cut(d.summary ?? "", 600),
        success: d.success !== false,
        outcome: d.outcome ?? null,
        at: ts,
      };
      if (d.success !== false) setStatus("done");
      break;
    case "session.error":
      s.error = { message: cut(oneLine(d.message), 400), type: d.errorType ?? null, at: ts };
      setStatus("error");
      break;
    case "abort":
      s.pending = {};
      if (s.lastTool) s.lastTool.running = false;
      if (s.status === "working") setStatus("idle");
      break;
    case "permission.requested":
    case "user_input.requested":
    case "elicitation.requested":
    case "exit_plan_mode.requested": {
      if (!d.requestId || d.resolvedByHook) {
        changed = false;
        break;
      }
      const kind = WAITING_KIND[ev.type];
      const text =
        kind === "permission" ? describePermission(d.permissionRequest)
        : kind === "question" ? cut(d.question, 600)
        : kind === "elicitation" ? cut(d.message, 600)
        : cut(d.summary, 600);
      s.pending[d.requestId] = {
        kind,
        text: text || kind,
        choices: Array.isArray(d.choices) ? d.choices.slice(0, 8).map((c) => cut(String(c), 120)) : null,
        since: ts,
        subagent: !root,
      };
      break;
    }
    case "permission.completed":
    case "user_input.completed":
    case "elicitation.completed":
    case "exit_plan_mode.completed":
      if (!d.requestId || !s.pending[d.requestId]) {
        changed = false;
        break;
      }
      delete s.pending[d.requestId];
      break;
    case "subagent.started":
      s.subagents[d.toolCallId || ev.id || String(Date.now())] = {
        name: cut(String(d.agentDisplayName || d.agentName || "agent"), 60),
        since: ts,
      };
      break;
    case "subagent.completed":
    case "subagent.failed":
      if (!d.toolCallId || !s.subagents[d.toolCallId]) {
        changed = false;
        break;
      }
      delete s.subagents[d.toolCallId];
      break;
    case "session.shutdown":
      s.pending = {};
      s.subagents = {};
      if (s.lastTool) s.lastTool.running = false;
      s.shutdownAt = ts;
      setStatus("offline");
      break;
    default:
      if (!ev.type.startsWith("agenthub.") && (!s.lastEventAt || ts > s.lastEventAt)) s.lastEventAt = ts;
      return false;
  }

  if (!ev.type.startsWith("agenthub.")) {
    s.lastType = ev.type;
    if (!s.lastEventAt || ts > s.lastEventAt) s.lastEventAt = ts;
  }
  return changed;
}

function applyContext(s, ctx) {
  if (!ctx || typeof ctx !== "object") return;
  if (typeof ctx.cwd === "string") s.meta.cwd = cut(ctx.cwd, 300);
  if (typeof ctx.branch === "string") s.meta.branch = cut(ctx.branch, 120);
  if (typeof ctx.repository === "string") s.meta.repository = cut(ctx.repository, 200);
}

/** One human-readable line for the per-session activity log, or null to skip the event. */
export function activityLine(ev) {
  const d = ev?.data && typeof ev.data === "object" ? ev.data : {};
  const sub = ev?.agentId ? "[sub-agent] " : "";
  switch (ev?.type) {
    case "user.message":
      return ev.agentId ? null : `User: ${cut(oneLine(d.content), 240)}`;
    case "assistant.message": {
      const text = oneLine(d.content);
      return text && !ev.agentId ? `Agent: ${cut(text, 240)}` : null;
    }
    case "assistant.intent":
      return ev.agentId ? null : `Intent: ${cut(oneLine(d.intent), 200)}`;
    case "tool.execution_start": {
      if (ev.agentId) return null;
      const detail = describeTool(d.arguments);
      return `Tool ${d.toolName ?? "?"}${detail ? `: ${detail}` : ""}`;
    }
    case "tool.execution_complete":
      return d.success === false ? `${sub}Tool failed: ${cut(oneLine(d.error?.message ?? d.error ?? ""), 200)}` : null;
    case "permission.requested":
      return d.resolvedByHook ? null : `${sub}Needs permission — ${describePermission(d.permissionRequest)}`;
    case "user_input.requested":
      return `${sub}Asks: ${cut(oneLine(d.question), 240)}`;
    case "elicitation.requested":
      return `${sub}Needs input: ${cut(oneLine(d.message), 240)}`;
    case "exit_plan_mode.requested":
      return `Plan ready for approval: ${cut(oneLine(d.summary), 200)}`;
    case "subagent.started":
      return `Sub-agent started: ${d.agentDisplayName || d.agentName || "agent"}`;
    case "subagent.failed":
      return `Sub-agent failed: ${d.agentDisplayName || d.agentName || "agent"}`;
    case "session.task_complete":
      return ev.agentId ? null : `Task complete${d.success === false ? " (rejected)" : ""}: ${cut(oneLine(d.summary), 240)}`;
    case "session.error":
      return `Error: ${cut(oneLine(d.message), 240)}`;
    case "abort":
      return `Turn aborted${d.reason ? ` (${d.reason})` : ""}`;
    case "session.shutdown":
      return "Session shut down";
    case "session.start":
      return "Session started";
    case "session.resume":
      return "Session resumed";
    default:
      return null;
  }
}
