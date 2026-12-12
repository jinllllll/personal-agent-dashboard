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
    intents: [],
    lastTool: null,
    lastAssistant: null,
    lastUser: null,
    todos: null,
    todoTimes: {},
    subagents: {},
    tokens: { input: 0, output: 0 },
    model: null,
    mode: null,
    task: null,
    error: null,
    turns: 0,
    toolCalls: 0,
    mcp: {},
    files: [],
    spawned: [],
    prs: [],
    replies: {},
    runsByDay: {},
    usageByDay: {},
    usageSeen: [],
    callNames: {},
    lastType: null,
    lastEventAt: null,
    startedAt: null,
    shutdownAt: null,
    // A top-level turn is under way (from its start until it ends, goes idle, completes, aborts or fails), and when one
    // was cut off: the session shut down with its turn still open (the app restarting, say). A new turn clears it.
    turnOpen: false,
    cutOffAt: null,
    prompts: newPromptRecord(),
    // Messages other sessions sent here, newest last: [{ from: sessionId, at, text }].
    fromAgents: [],
    // The message that started the latest turn (not an autopilot continuation or the app's resume message), or a turn
    // that began without one: { at, source (the message's source, "notification" or null), from: the sending
    // session's id or null, head: the start of a delivered prompt, scheduled and members: a scheduled run's results,
    // by: the sub-agent whose finishing woke it }.
    turnFrom: null,
    // The sub-agent that finished last: { at, name, failed, app: the app started it }, and the ones the app started.
    subagentDone: null,
    appSubagents: [],
    // The last send_session_message this session made: { at, ok, result } (what the app said about it).
    lastSend: null,
    // The newest event applied (lastEventAt is the newest work): the log tail's watermark.
    appliedAt: null,
  };
}

// A message another session sent through the app ("agent-<its session id>"), such as Atlas acting on the user's request.
const FROM_SESSION = /^agent-(?:chat-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** What a session knows about the user's own prompts (see isUserPrompt). */
export function newPromptRecord() {
  return { seen: 0, first: null, firstAutopilot: false, last: null, scanned: false };
}

// The app's automatic resume message after an interrupted turn or restart; nobody typed it.
const RESUME_MESSAGE = /^continue from where you left off\.?$/i;

/** The start of a prompt, to tell a session automation's own prompt when another session delivers it (P2). */
export function promptHead(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
}

// A coordinator's "agent-coordinator-results" message says how many results it reports ("N session result(s) are
// ready"), then one JSON record each; a scheduled automation's run says so in its assignment id
// ("assignment:<coordinator>:scheduled:<automation>:…"). The sidecar sends only the message's start, so the records are
// read by their assignment ids, and a message whose ids don't all arrive isn't taken for a scheduled run's.
const RESULTS_READY = /(\d+) session result\(s\) (?:are|is) ready/;
const ASSIGNMENT_ID = /"assignment_id":"([^"]*)"/g;
const RECORD_SESSION = /"id":"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/;
const SCHEDULED_ASSIGNMENT = /^assignment:[^:]+:scheduled:/;
// The app's note that a member went idle, within this long of its scheduled run's results, is part of that run.
const IDLE_NOTE = /^Chat ".*" idle\.?$/s;
const SCHEDULED_FOLLOW_UP_MS = 30 * 60_000;
// A sub-agent that finished this soon before a turn began without a message is what woke it.
const WOKE_BY_MS = 2 * 60_000;

/**
 * The sessions whose results a coordinator-results message reports, when every one is a scheduled run's (an empty
 * list when their ids were cut off); else null.
 */
export function scheduledResults(content) {
  const text = String(content ?? "");
  const n = Number(RESULTS_READY.exec(text)?.[1]);
  if (!n) return null;
  const ids = [];
  let count = 0;
  for (const m of text.matchAll(ASSIGNMENT_ID)) {
    count += 1;
    if (!SCHEDULED_ASSIGNMENT.test(m[1])) return null;
    const id = RECORD_SESSION.exec(text.slice(m.index, m.index + 400))?.[1];
    if (id) ids.push(id);
  }
  return count === n ? ids.slice(0, 10) : null;
}

/**
 * Whether a user.message is a prompt the user wrote: typed in Copilot, or sent from the dashboard. Messages with a
 * `source` were sent on the user's behalf: "system" (session automations), "autopilot", "agent-<sessionId>" (another
 * session, such as a coordinator's kickoff or forward), "agent-coordinator-results" (child results) and
 * "agent-workspace-<id>". Autopilot continuations, empty messages and the app's resume message don't count either.
 */
export function isUserPrompt(d) {
  if (!d || typeof d !== "object") return false;
  if (d.source != null && d.source !== "") return false;
  if (d.isAutopilotContinuation) return false;
  const text = typeof d.content === "string" ? d.content.trim() : "";
  return !!text && !RESUME_MESSAGE.test(text);
}

/**
 * Folds one root user.message into a prompt record: the latest prompt, and whether the session's first message was a
 * prompt (a workflow run or a headless CLI run starts with a prompt that nobody typed; the hub drops those later).
 */
export function notePrompt(p, ev) {
  const d = ev?.data && typeof ev.data === "object" ? ev.data : {};
  const ts = typeof ev?.timestamp === "string" ? ev.timestamp : new Date().toISOString();
  const first = !p.seen;
  p.seen = (p.seen || 0) + 1;
  if (!isUserPrompt(d)) return false;
  if (first) {
    p.first = ts;
    p.firstAutopilot = d.agentMode === "autopilot";
  }
  if (!p.last || ts > p.last) p.last = ts;
  return true;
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

/** Local calendar day (YYYY-MM-DD) of an ISO timestamp. */
export function dayKey(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function bumpDay(map, key, field, by = 1) {
  if (!key) return;
  const entry = (map[key] ??= {});
  entry[field] = (entry[field] || 0) + by;
  const keys = Object.keys(map).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - 14))) delete map[k];
}

const PR_RE = /https?:\/\/[^\s)"'<>\]]+?\/(?:pull|pullrequest)\/\d+/g;
/** Pull request links (GitHub /pull/N and Azure DevOps /pullrequest/N) found in free text. */
export function findPrLinks(text) {
  if (typeof text !== "string" || !text) return [];
  return [...new Set(text.match(PR_RE) || [])].slice(0, 10);
}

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
const EDIT_TOOLS = new Set(["edit", "create", "apply_patch", "write", "str_replace_editor", "write_file"]);
// Tool calls whose results we read to link work: new sessions (handoffs) and pull requests.
const TRACKED_TOOLS = new Set(["create_session", "create_pull_request", "send_session_message"]);

function argsObject(args) {
  if (args && typeof args === "object") return args;
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {}
  }
  return {};
}

function resultText(d) {
  const r = d?.result;
  if (typeof r === "string") return r.slice(0, 4000);
  if (r && typeof r.content === "string") return r.content.slice(0, 4000);
  if (r && typeof r.detailedContent === "string") return r.detailedContent.slice(0, 4000);
  return "";
}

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

function trackTodoTimes(s, todos, ts) {
  if (!todos) return;
  const next = {};
  for (const t of todos.items) {
    const prev = s.todoTimes?.[t.id] || {};
    const entry = { startedAt: prev.startedAt ?? null, doneAt: prev.doneAt ?? null };
    if (t.status === "in_progress" && !entry.startedAt) entry.startedAt = ts;
    if (t.status === "done" && !entry.doneAt) entry.doneAt = ts;
    if (t.status !== "done") entry.doneAt = null;
    next[t.id] = entry;
  }
  s.todoTimes = next;
}

const WAITING_KIND = {
  "permission.requested": "permission",
  "user_input.requested": "question",
  "elicitation.requested": "elicitation",
  "exit_plan_mode.requested": "plan",
};

function schemaOf(value) {
  if (!value || typeof value !== "object") return null;
  const json = safeJson(value);
  return json.length <= 12_000 ? value : null;
}

/** Full detail of a pending request, as needed to show it and (for questions and plans) answer it. */
function pendingEntry(kind, d, ts, subagent) {
  const base = { kind, since: ts, subagent };
  if (kind === "permission") return { ...base, text: describePermission(d.permissionRequest) };
  if (kind === "question") {
    return {
      ...base,
      text: cut(d.question, 2000) || "Question",
      choices: Array.isArray(d.choices) ? d.choices.slice(0, 12).map((c) => cut(String(c), 300)) : null,
      allowFreeform: d.allowFreeform !== false,
    };
  }
  if (kind === "elicitation") {
    return {
      ...base,
      text: cut(d.message, 2000) || "Input requested",
      mode: d.mode === "url" ? "url" : "form",
      schema: schemaOf(d.requestedSchema),
      source: typeof d.elicitationSource === "string" ? cut(d.elicitationSource, 80) : null,
      url: typeof d.url === "string" ? cut(d.url, 500) : null,
    };
  }
  return {
    ...base,
    text: cut(d.summary, 2000) || "Plan ready for approval",
    planContent: typeof d.planContent === "string" ? cut(d.planContent, 20_000) : null,
    actions: Array.isArray(d.actions) ? d.actions.filter((a) => typeof a === "string").slice(0, 6) : null,
    recommendedAction: typeof d.recommendedAction === "string" ? d.recommendedAction : null,
  };
}

function countUsage(s, d, ts) {
  const id = typeof d.apiCallId === "string" ? d.apiCallId : null;
  if (id) {
    if (s.usageSeen.includes(id)) return;
    s.usageSeen.push(id);
    if (s.usageSeen.length > 60) s.usageSeen.shift();
  }
  const key = dayKey(ts);
  bumpDay(s.usageByDay, key, "input", num(d.inputTokens));
  bumpDay(s.usageByDay, key, "output", num(d.outputTokens));
}

function rememberCall(s, callId, name) {
  if (!callId) return;
  s.callNames[callId] = name;
  const keys = Object.keys(s.callNames);
  if (keys.length > 30) delete s.callNames[keys[0]];
}

function addPr(s, url, at) {
  if (!url || s.prs.some((p) => p.url === url)) return;
  s.prs.push({ url, at });
  if (s.prs.length > 20) s.prs.shift();
}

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
  const wasWorking = s.status === "working";
  // The newest event applied, whatever it was: the log tail skips what it already applied by this. `lastEventAt`
  // is only the newest work.
  const noteApplied = () => {
    if (!ev.type.startsWith("agenthub.") && (!s.appliedAt || ts > s.appliedAt)) s.appliedAt = ts;
  };
  const setStatus = (st) => {
    if (s.status !== st) {
      s.status = st;
      s.statusAt = ts;
    }
  };
  // Root work that starts while the session isn't working, without a message, after a sub-agent the app started finished
  // (an automation that runs as a sub-agent): a turn of its own, `by` that sub-agent. Anything else that wakes the
  // session (a sub-agent or a shell its own turn started) carries that turn on. Only once an event set the status: the
  // log tail may start reading in the middle of a turn.
  const woke = () => {
    if (s.status === "working" || !s.statusAt) return;
    const done = s.subagentDone;
    if (!done?.app || Date.parse(ts) - Date.parse(done.at) > WOKE_BY_MS) return;
    s.turnFrom = { at: ts, source: "notification", from: null, head: null, by: done.failed ? null : done.name };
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
      trackTodoTimes(s, s.todos, ts);
      break;
    case "agenthub.pending": {
      // Authoritative list of open questions, forms and plans from the runtime's UI snapshot.
      const next = {};
      for (const [id, p] of Object.entries(s.pending)) if (p.kind === "permission") next[id] = p;
      const add = (kind, list) => {
        for (const item of Array.isArray(list) ? list : []) {
          if (!item?.requestId) continue;
          const entry = pendingEntry(kind, item, s.pending[item.requestId]?.since ?? ts, false);
          next[item.requestId] = entry;
        }
      };
      add("question", d.userInput);
      add("elicitation", d.elicitation);
      add("plan", d.plans);
      s.pending = next;
      break;
    }
    case "session.start":
      s.startedAt = ts;
      s.shutdownAt = null;
      applyContext(s, d.context);
      if (typeof d.selectedModel === "string") s.model = d.selectedModel;
      if (s.status === "offline") setStatus("idle");
      break;
    case "session.resume":
      s.shutdownAt = null;
      // A new runtime with a turn still open: the old one went away mid-turn (a crash, say). If the app carries on by
      // itself, its next message clears this.
      if (s.turnOpen) {
        s.cutOffAt = ts;
        s.turnOpen = false;
        if (s.status === "working") setStatus("idle");
      }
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
      notePrompt((s.prompts ??= newPromptRecord()), ev);
      s.lastUser = {
        text: cut(oneLine(d.content), 600),
        at: ts,
        messageId: d.messageId ?? null,
        autopilot: !!d.isAutopilotContinuation,
      };
      {
        const from = typeof d.source === "string" ? FROM_SESSION.exec(d.source) : null;
        if (from) {
          (s.fromAgents ??= []).push({ from: from[1], at: ts, text: cut(oneLine(d.content), 200) });
          if (s.fromAgents.length > 20) s.fromAgents.splice(0, s.fromAgents.length - 20);
        }
        const text = typeof d.content === "string" ? d.content.trim() : "";
        if (!d.isAutopilotContinuation && !RESUME_MESSAGE.test(text)) {
          const source = typeof d.source === "string" && d.source ? cut(d.source, 80) : null;
          const turn = { at: ts, source, from: from ? from[1] : null, head: source ? promptHead(text) : null };
          const members = source === "agent-coordinator-results" ? scheduledResults(text) : null;
          const prev = s.turnFrom;
          const since = prev?.since ?? prev?.at;
          if (members) Object.assign(turn, { scheduled: true, members });
          else if (from && prev?.scheduled && prev.members?.includes(from[1]) && IDLE_NOTE.test(text) && Date.parse(ts) - Date.parse(since) <= SCHEDULED_FOLLOW_UP_MS) {
            // The app's note that a member went idle after that run (measured from the run's results).
            Object.assign(turn, { scheduled: true, members: prev.members, since });
          }
          s.turnFrom = turn;
        }
      }
      if (!d.isAutopilotContinuation) bumpDay(s.runsByDay, dayKey(ts), "runs");
      s.error = null;
      s.shutdownAt = null;
      s.cutOffAt = null;
      setStatus("working");
      break;
    case "assistant.turn_start":
      if (!root) {
        changed = false;
        break;
      }
      s.turns += 1;
      s.turnOpen = true;
      s.cutOffAt = null;
      if (typeof d.model === "string") s.model = d.model;
      if (s.status !== "working") {
        woke();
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
      if (s.intents.at(-1)?.text !== s.intent) {
        s.intents.push({ text: s.intent, at: ts });
        if (s.intents.length > 15) s.intents.shift();
      }
      if (s.status === "idle" || s.status === "offline") {
        woke();
        setStatus("working");
      }
      break;
    case "tool.execution_start": {
      if (!root) {
        changed = false;
        break;
      }
      const name = String(d.toolName ?? "tool");
      const args = argsObject(d.arguments);
      s.lastTool = {
        name: cut(name, 80),
        title: d.toolTitle ? cut(String(d.toolTitle), 80) : null,
        detail: describeTool(d.arguments, BLOCKING_TOOLS.has(name) ? 600 : 160),
        callId: d.toolCallId ?? null,
        at: ts,
        running: true,
        ok: null,
      };
      s.toolCalls += 1;
      if (typeof d.mcpServerName === "string" && d.mcpServerName) {
        const key = cut(d.mcpServerName, 60);
        if (s.mcp[key] || Object.keys(s.mcp).length < 30) s.mcp[key] = (s.mcp[key] || 0) + 1;
      }
      if (EDIT_TOOLS.has(name) && typeof args.path === "string" && args.path) {
        const p = cut(args.path, 300);
        if (!s.files.includes(p)) {
          s.files.push(p);
          if (s.files.length > 200) s.files.shift();
        }
      }
      if (TRACKED_TOOLS.has(name)) rememberCall(s, d.toolCallId, name);
      if (name === "create_session") {
        s.spawned.push({ name: cut(oneLine(args.name || describeTool(args) || "new session"), 120), at: ts, callId: d.toolCallId ?? null, sessionId: null });
        if (s.spawned.length > 30) s.spawned.shift();
      }
      if (s.status === "idle" || s.status === "offline") {
        woke();
        setStatus("working");
      }
      break;
    }
    case "tool.execution_complete": {
      const tracked = d.toolCallId ? s.callNames[d.toolCallId] : null;
      // What a tool said, in one line: one that "worked" can still report that nothing happened (a refused send).
      const said = () => {
        const text = d.success === false ? String(d.error?.message ?? (typeof d.error === "string" ? d.error : "")) || resultText(d) : resultText(d);
        return text ? cut(oneLine(text), 240) : null;
      };
      if (tracked) {
        delete s.callNames[d.toolCallId];
        const text = resultText(d);
        if (tracked === "create_session") {
          const id = d.createdSessionId || text.match(/\(id: ([0-9a-f-]{36})\)/i)?.[1] || null;
          const spawn = s.spawned.find((x) => x.callId === d.toolCallId);
          if (spawn && id) spawn.sessionId = id;
        } else if (tracked === "create_pull_request" && d.success !== false) {
          addPr(s, d.prUrl || findPrLinks(text)[0], ts);
        } else if (tracked === "send_session_message") {
          // A wake-up run's send is the hop that matters, whatever the run does after it.
          s.lastSend = { at: ts, ok: d.success !== false, result: said() };
        }
      }
      if (!s.lastTool || !d.toolCallId || s.lastTool.callId !== d.toolCallId) {
        changed = !!tracked;
        break;
      }
      s.lastTool.running = false;
      s.lastTool.ok = d.success !== false;
      s.lastTool.result = said();
      break;
    }
    case "assistant.message": {
      const text = root ? String(d.content ?? "").trim() : "";
      if (!text) {
        changed = false;
        break;
      }
      s.lastAssistant = { text: cut(text, 4000), at: ts, originatingMessageId: d.originatingMessageId ?? null };
      if (typeof d.originatingMessageId === "string") {
        s.replies[d.originatingMessageId] = { text: cut(text, 4000), at: ts };
        const keys = Object.keys(s.replies);
        if (keys.length > 8) delete s.replies[keys[0]];
      }
      break;
    }
    case "assistant.turn_end":
      if (root) s.turnOpen = false;
      break;
    case "assistant.usage":
      s.tokens.input += num(d.inputTokens);
      s.tokens.output += num(d.outputTokens);
      countUsage(s, d, ts);
      if (root && typeof d.model === "string") s.model = d.model;
      break;
    case "session.usage_record":
      // Persisted twin of assistant.usage, seen only in events.jsonl backfill.
      countUsage(s, d.usage && typeof d.usage === "object" ? d.usage : d, ts);
      break;
    case "session.idle":
      if (!root) {
        changed = false;
        break;
      }
      s.pending = {};
      s.subagents = {};
      s.turnOpen = false;
      if (s.lastTool) s.lastTool.running = false;
      if (s.status === "working") setStatus("idle");
      break;
    case "session.autopilot_stopped":
      s.turnOpen = false;
      if (s.status === "working") setStatus("idle");
      else changed = false;
      break;
    case "session.task_complete":
      if (!root) {
        changed = false;
        break;
      }
      s.task = {
        summary: cut(d.summary ?? "", 4000),
        success: d.success !== false,
        outcome: d.outcome ?? null,
        at: ts,
      };
      if (d.success !== false) setStatus("done");
      s.turnOpen = false;
      break;
    case "session.error":
      s.error = { message: cut(oneLine(d.message), 400), type: d.errorType ?? null, at: ts };
      s.turnOpen = false;
      setStatus("error");
      break;
    case "abort":
      s.pending = {};
      s.turnOpen = false;
      if (s.lastTool) s.lastTool.running = false;
      if (s.status === "working") setStatus("idle");
      break;
    case "permission.requested":
    case "user_input.requested":
    case "elicitation.requested":
    case "exit_plan_mode.requested":
      if (!d.requestId || d.resolvedByHook) {
        changed = false;
        break;
      }
      s.pending[d.requestId] = pendingEntry(WAITING_KIND[ev.type], d, ts, !root);
      break;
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
      // One the app started while the session wasn't working (an automation that runs as a sub-agent), not one of its
      // own turn's. Kept past session.idle, which clears `subagents`.
      if (d.toolCallId && s.status !== "working" && s.statusAt) {
        (s.appSubagents ??= []).push(String(d.toolCallId));
        if (s.appSubagents.length > 10) s.appSubagents.shift();
      }
      break;
    case "subagent.completed":
    case "subagent.failed":
      // What finished last, for the turn it may wake (see woke), even if its start went unseen.
      s.subagentDone = {
        at: ts,
        name: cut(String(d.agentDisplayName || d.agentName || ""), 80) || null,
        failed: ev.type === "subagent.failed" || d.cancelled === true,
        app: !!d.toolCallId && (s.appSubagents || []).includes(String(d.toolCallId)),
      };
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
      // Shut down with its turn still open: cut off (the app restarting or closing), not a turn that ended.
      if (s.turnOpen) s.cutOffAt = ts;
      s.turnOpen = false;
      setStatus("offline");
      break;
    default:
      noteApplied();
      if (isWork(ev.type, wasWorking) && (!s.lastEventAt || ts > s.lastEventAt)) s.lastEventAt = ts;
      return false;
  }

  if (!ev.type.startsWith("agenthub.")) {
    s.lastType = ev.type;
    noteApplied();
    if (isWork(ev.type, wasWorking) && (!s.lastEventAt || ts > s.lastEventAt)) s.lastEventAt = ts;
  }
  return changed;
}

// What the user or the agent did, as opposed to the app's housekeeping (resuming or retitling a session, a model or
// mode switch, usage records, shutdown): only these move a session's "last active" (`lastEventAt`).
const WORK_PREFIXES = ["user.", "assistant.", "tool.", "subagent.", "permission.", "user_input.", "elicitation.", "exit_plan_mode."];
const WORK_SESSION_EVENTS = new Set(["session.task_complete", "session.error", "session.autopilot_stopped", "abort"]);
export function isWork(type, wasWorking = false) {
  if (type === "session.idle") return wasWorking;
  return WORK_SESSION_EVENTS.has(type) || WORK_PREFIXES.some((p) => type.startsWith(p));
}

function applyContext(s, ctx) {
  if (!ctx || typeof ctx !== "object") return;
  if (typeof ctx.cwd === "string") s.meta.cwd = cut(ctx.cwd, 300);
  if (typeof ctx.branch === "string") s.meta.branch = cut(ctx.branch, 120);
  if (typeof ctx.repository === "string") s.meta.repository = cut(ctx.repository, 200);
}

const SEARCH_TOOLS = new Set(["grep", "glob", "web_search", "web_fetch", "view", "semantic_code_search", "session_store_sql"]);
const SHELL_TOOLS = new Set(["powershell", "bash", "shell", "read_powershell", "local_shell"]);

/**
 * One activity row for an event: `{ kind, text }` (kind picks the icon), or null to skip it.
 * create_session rows read "gave this task to <name>"; the UI prefixes the acting agent.
 */
export function activityLine(ev) {
  const d = ev?.data && typeof ev.data === "object" ? ev.data : {};
  const sub = ev?.agentId ? "[sub-agent] " : "";
  const line = (kind, text) => ({ kind, text });
  switch (ev?.type) {
    case "user.message":
      return ev.agentId ? null : line("user", `You: ${cut(oneLine(d.content), 240)}`);
    case "assistant.message": {
      const text = oneLine(d.content);
      return text && !ev.agentId ? line("agent", cut(text, 240)) : null;
    }
    case "assistant.intent":
      return ev.agentId ? null : line("intent", cut(oneLine(d.intent), 200));
    case "tool.execution_start": {
      if (ev.agentId) return null;
      const name = String(d.toolName ?? "?");
      const args = argsObject(d.arguments);
      const detail = describeTool(d.arguments);
      if (name === "create_session") return line("handoff", `gave this task to ${cut(oneLine(args.name || detail || "a new session"), 120)}`);
      if (name === "send_session_message") return line("message", `sent a message to another session${detail ? `: ${detail}` : ""}`);
      if (name === "create_pull_request") return line("pr", `opening a pull request${args.title ? `: ${cut(oneLine(args.title), 160)}` : ""}`);
      if (name === "task_complete" || name === "ask_user" || name === "exit_plan_mode") return null;
      const kind = EDIT_TOOLS.has(name) ? "edit"
        : SEARCH_TOOLS.has(name) ? "search"
        : SHELL_TOOLS.has(name) ? "shell"
        : d.mcpServerName ? "mcp"
        : "tool";
      const label = d.mcpServerName ? `${d.mcpServerName} · ${d.mcpToolName || name}` : name;
      return line(kind, `${label}${detail ? `: ${detail}` : ""}`);
    }
    case "tool.execution_complete":
      return d.success === false ? line("error", `${sub}Tool failed: ${cut(oneLine(d.error?.message ?? d.error ?? ""), 200)}`) : null;
    case "permission.requested":
      return d.resolvedByHook ? null : line("permission", `${sub}Needs permission: ${describePermission(d.permissionRequest)}`);
    case "user_input.requested":
      return line("question", `${sub}Asks: ${cut(oneLine(d.question), 240)}`);
    case "elicitation.requested":
      return line("question", `${sub}Needs input: ${cut(oneLine(d.message), 240)}`);
    case "exit_plan_mode.requested":
      return line("plan", `Plan ready for approval: ${cut(oneLine(d.summary), 200)}`);
    case "subagent.started":
      return line("subagent", `Sub-agent started: ${d.agentDisplayName || d.agentName || "agent"}`);
    case "subagent.failed":
      return line("error", `Sub-agent failed: ${d.agentDisplayName || d.agentName || "agent"}`);
    case "session.task_complete":
      return ev.agentId ? null : line("done", `Finished${d.success === false ? " (rejected)" : ""}: ${cut(oneLine(d.summary), 240)}`);
    case "session.error":
      return line("error", `Error: ${cut(oneLine(d.message), 240)}`);
    case "abort":
      return line("stop", `Turn stopped${d.reason ? ` (${d.reason})` : ""}`);
    case "session.shutdown":
      return line("stop", "Session shut down");
    case "session.start":
      return line("start", "Session started");
    case "session.resume":
      return line("start", "Session resumed");
    default:
      return null;
  }
}
