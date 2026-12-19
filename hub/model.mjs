// Agents, the task pipeline and the review queue. Pure (no I/O) so it is easy to test.
//
// An agent is a long-lived unit of work:
//   project:<coordinatorSessionId>  a Project (or any session that coordinates child sessions); tasks = child sessions
//   automation:<automationId>       a recurring session automation; tasks = runs of its session
//   workflow:<workflowId>           an app workflow; tasks = the sessions its runs start
//   other                           every other session, unless the curator assigns it
//   <custom key>                    a curated agent from the curator overlay
// Precedence for names, icons and notes: user overrides > curator overlay > baseline.
import { cut, dayKey, promptHead } from "./reducer.mjs";

export const COLUMNS = ["queued", "working", "review", "needs", "done"];
export const AGENT_ICONS = [
  "briefcase", "chart", "megaphone", "building", "people", "scale", "code", "bug", "sparkle", "robot",
  "book", "shield", "calendar", "mail", "search", "rocket", "flask", "database", "clock", "repeat", "chat", "globe",
];
export const AGENT_COLORS = ["green", "purple", "orange", "slate", "blue", "yellow", "pink", "teal", "red", "indigo"];
const KIND_ICON = { project: "briefcase", automation: "clock", workflow: "repeat", other: "chat", curated: "sparkle" };
// What waits on the user: questions, plans, permissions and forms (elicitations), and automations the app won't run
// until the user trusts a repository or allows a permission. Results are To review.
export const BLOCKING = new Set(["question", "plan", "permission", "elicitation", "automation"]);
const STATUS_RANK = { needs: 0, working: 1, review: 2, idle: 3 };
const DAY_MS = 24 * 3600_000;
const QUEUE_AHEAD_MS = 24 * 3600_000;
// A schedule this far past its next run without running is overdue.
export const OVERDUE_MS = 5 * 60_000;
// A result this soon after the user's own message to its session counts as answered live (P3).
export const LIVE_ANSWER_MS = 10 * 60_000;
// A session's message this close to its schedule's run is the run's own prompt (P2).
const SCHEDULE_SLACK_MS = 5 * 60_000;
const NO_HANDOFF = /^The session finished without sending a handoff/i;
const REQUEST_WRAPPER = /^(New task from the Agent Hub dashboard|Changes requested from review on the Agent Hub dashboard|Repository:)/i;
const DAY_NAMES = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

export const ms = (iso) => Date.parse(iso || "") || 0;
const latestIso = (...xs) => xs.filter(Boolean).reduce((a, b) => (ms(b) > ms(a) ? b : a), null);

const FAILED_RUN = /^(failed|failure|error|errored)$/i;
const TRUST_BLOCK = /\btrust (?:this|the) (?:repository|repo|folder|directory|workspace)\b/i;
const PERMISSION_BLOCK = /\bpermissions?\b|\bnot allowed\b|\bdenied\b|\bapprov(?:e|al)\b/i;
// A blocked automation with no next run (a manual one) waits on the user only while its blocked run is this recent.
const BLOCKED_RECENT_MS = 3 * DAY_MS;

/**
 * What an automation's latest run says (appdb.mjs workflowLatest or automationRuns): whether it's failing, with the
 * error's first line and the next step, and whether it's blocked on the user: the repository needs trusting, or a
 * permission allowing. Only blocked ones wait on the user; a failing one is shown on the Schedule page.
 */
export function runHealth(run) {
  if (!run) return { latestRun: null, failing: false, blocked: null, next: null };
  const error = run.error ? cut(String(run.error).split(/\r?\n/).find((l) => l.trim()) || "", 200) : null;
  const failing = FAILED_RUN.test(run.status || "");
  let blocked = null;
  if (failing && error && TRUST_BLOCK.test(error)) blocked = "trust";
  else if (run.blockedActions > 0 || (failing && error && PERMISSION_BLOCK.test(error))) blocked = "permission";
  const next = blocked === "trust" ? "Trust its repository in Copilot, then run it again."
    : blocked === "permission" ? "Allow what it asked for in Copilot, then run it again."
    : failing ? (run.sessionId ? "Open its last run in Copilot to see what went wrong." : "Check it in the app's Automations view.")
    : null;
  return {
    latestRun: { status: run.status ?? null, at: run.at ?? null, completedAt: run.completedAt ?? null, error, trigger: run.trigger ?? null, sessionId: run.sessionId ?? null, blockedActions: run.blockedActions || 0 },
    failing,
    blocked,
    next,
  };
}

export function plain(text) {
  return String(text ?? "")
    // The app's references to sessions and other items read as their labels.
    .replace(/<copilot-ref\b[^>]*?\blabel="([^"]*)"[^>]*?\/>/g, "$1")
    .replace(/<copilot-ref\b[^>]*>([\s\S]*?)<\/copilot-ref>/g, "$1")
    .replace(/<copilot-ref\b[^>]*\/?>/g, "")
    // Code fences, table rules and the markers that start quotes and list items say nothing in a one-line preview.
    .replace(/^[ \t]*(?:```|~~~).*$/gm, "")
    .replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/gm, "")
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, cells) => cells.split("|").map((c) => c.trim()).filter(Boolean).join(" · "))
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "")
    .replace(/<\/?(?:br|p|div|span|details|summary|b|i|em|strong|sub|sup)\b[^>]*>/gi, " ")
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
    .replace(/\*\*|__|`|~~/g, "")
    // A heading's marks only: "#5352" (a PR or issue number) isn't a heading.
    .replace(/^#{1,6}(?:[ \t]+|$)/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A result's first line worth reading, markup stripped: not a heading, rule, table or code fence when there's prose. */
export function firstLine(text, max = 160) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let heading = null;
  let fenced = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line || /^(?:-{3,}|\*{3,}|_{3,})$/.test(line) || /^\|/.test(line)) continue;
    if (/^#{1,6}\s/.test(line)) {
      heading ??= plain(line);
      continue;
    }
    const text = plain(line);
    if (text) return cut(text, max);
  }
  return heading ? cut(heading, max) : null;
}

/** A pull request's repo and number from its link, on any GitHub host or Azure DevOps. */
export function prRef(url) {
  const gh = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(url || "");
  if (gh) return { repo: gh[1], number: Number(gh[2]) };
  const ado = /\/_git\/([^/]+)\/pullrequest\/(\d+)/i.exec(url || "");
  return ado ? { repo: ado[1], number: Number(ado[2]) } : { repo: null, number: null };
}

/**
 * The pull requests a session opened (REV-5): the PR the app recorded for its workspace, and its own
 * create_pull_request calls. A link that only appears in its text (a PR it reviewed, say) isn't one of them. Each
 * comes with its repo, number and state (open, draft, merged or closed; null when unknown). The app's activity feed
 * notes a merge before the workspace's PR state may show it.
 */
export function sessionPrs(v, app) {
  const out = [];
  const entry = (url) => {
    let pr = out.find((p) => p.url === url);
    if (!pr) {
      pr = { url, ...prRef(url), state: null, openedAt: null, mergedAt: null };
      out.push(pr);
    }
    return pr;
  };
  for (const p of v?.prs || []) if (p?.url) entry(p.url).openedAt ??= p.at ?? null;
  const own = app?.prs?.get?.(v?.id);
  if (own?.url) {
    const pr = entry(own.url);
    pr.state = own.state ? String(own.state).toLowerCase() : null;
    if (own.repo) pr.repo = own.repo;
    if (Number.isInteger(own.number)) pr.number = own.number;
    pr.mergedAt = own.mergedAt ?? null;
    // A merge the feed noted after this PR was opened. The feed doesn't say which PR merged, so without the PR's
    // opening (a PR the hub didn't see opened) an older PR of the same workspace could be the one: then only the
    // workspace's own state counts.
    if (pr.state !== "merged" && own.mergeSeenAt && pr.openedAt && ms(own.mergeSeenAt) >= ms(pr.openedAt)) {
      pr.state = "merged";
      pr.mergedAt = own.mergeSeenAt;
    }
  }
  return out.slice(0, 8);
}

// D2: a result that asks the user something directly leads To review as "Asks you". It's a guess, so it's
// conservative: only the last paragraph counts, it has to ask the user (a question to "you", or "should I…", "want
// me to…", "say/confirm/choose…"), and the boilerplate that closes many replies ("let me know if…") doesn't count.
const ASK_BOILERPLATE = /\b(?:let me know if|let me know when|if you (?:want|need|have|'d like|would like)(?! it\b| me to\b| this\b| that\b)|any (?:other |more |further )?questions|anything else|hope (?:this|that) helps|feel free|happy to help|does (?:that|this) help)\b/i;
const ASK_TO_YOU = /\b(?:you|your|shall i|should i|do i|can i|may i|want me|would you|could you|which (?:one|option|of)|ok to|okay to|go ahead|proceed|sound(?:s)? good|look(?:s)? good|is (?:that|this) (?:ok|okay|fine|right))\b/i;
const ASK_VERB = /^(?:please\s+)?(?:say|tell me|confirm|choose|pick|decide|approve|reply with|let me know (?:which|whether))\b/i;

/** The question a result's last paragraph asks the user, or null (see D2 above). */
export function askOf(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  // Code blocks, quotes and tables can't ask anything.
  const prose = [];
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      prose.push("");
      continue;
    }
    prose.push(fenced || /^\s*(?:>|\|)/.test(line) ? "" : line);
  }
  const paras = prose.join("\n").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const last = paras.at(-1);
  if (!last) return null;
  const sentences = plain(last).match(/[^.!?]+(?:[.!?]+|$)/g) || [];
  for (const raw of sentences.reverse()) {
    const s = raw.trim();
    if (s.length < 6 || ASK_BOILERPLATE.test(s)) continue;
    // "Next: please confirm…": a short label before the ask doesn't change it.
    const core = s.replace(/^[A-Za-z][\w ]{0,24}:\s+/, "");
    if ((s.endsWith("?") && ASK_TO_YOU.test(s)) || ASK_VERB.test(core)) return cut(s, 200);
  }
  return null;
}

function hash(s) {
  let h = 0x811c9dc5; // FNV-1a: spreads short keys across the palette better than a *31 hash
  for (const c of String(s)) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Local day keys for the last `n` days, oldest first. */
export function lastDays(now, n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(dayKey(new Date(now - i * DAY_MS).toISOString()));
  return out;
}

function clock(hour, minute) {
  if (hour == null) return "";
  const h = Number(hour);
  const m = String(Number(minute) || 0).padStart(2, "0");
  return `${((h + 11) % 12) + 1}:${m} ${h < 12 ? "AM" : "PM"}`;
}

const CUSTOM_SCHEDULE = "Custom schedule";

/** Human description of an automation or workflow schedule (times are the app's local time). */
export function scheduleText(s) {
  // The app keeps a workflow's cron next to an interval of "manual", so the cron wins. One too unusual to say in
  // words is a custom schedule: its next run says when (the Schedule page keeps the cron in a tooltip).
  if (s?.cron) return cronText(s.cron) ?? CUSTOM_SCHEDULE;
  switch (s?.interval) {
    case "minutes":
      return s.everyMinutes === 60 ? "Every hour" : `Every ${s.everyMinutes ?? "?"} min`;
    case "hourly":
      return "Every hour";
    case "daily":
      return `Daily at ${clock(s.hour, s.minute)}`;
    case "weekly":
      return `${DAY_NAMES[s.day] ?? "Weekly"} at ${clock(s.hour, s.minute)}`;
    case "cron":
      return CUSTOM_SCHEDULE;
    case "once":
      return "Once";
    case "manual":
      return "Manual runs only";
    default:
      return s?.interval ? String(s.interval) : "No schedule";
  }
}

const DOW = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const listText = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** The numbers one cron field stands for (numbers, *, lists, ranges and steps), or null for anything else. */
function cronField(field, min, max) {
  const out = new Set();
  for (const part of field.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[4] ? Number(m[4]) : 1;
    const from = m[1] === "*" ? min : Number(m[2]);
    const to = m[1] === "*" ? max : m[3] != null ? Number(m[3]) : m[4] ? max : from;
    if (step < 1 || from < min || to > max || from > to) return null;
    for (let i = from; i <= to; i += step) out.add(i);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * A five-field cron expression in words, for the usual shapes: set times on some days, every few hours between two
 * times, every hour, every few minutes (all day, or between two times). Anything else (days of the month, months, odd
 * steps) is null: too unusual to say in a few words.
 */
export function cronText(expr) {
  const raw = String(expr ?? "").trim().replace(/\s+/g, " ");
  const f = raw.split(" ");
  if (f.length !== 5 || f[2] !== "*" || f[3] !== "*") return null;
  const dows = cronField(f[4].toLowerCase().replace(/sun|mon|tue|wed|thu|fri|sat/g, (d) => String(DOW.indexOf(d))), 0, 7);
  const minutes = cronField(f[0], 0, 59);
  const hours = cronField(f[1], 0, 23);
  if (!dows || !minutes || !hours) return null;
  const days = [...new Set(dows.map((d) => d % 7))].sort((a, b) => a - b).join(",");
  const on = days === "0,1,2,3,4,5,6" ? null : days === "1,2,3,4,5" ? "Weekdays" : days === "0,6" ? "Weekends"
    : listText(days.split(",").map((d) => DAY_NAMES[d]));
  const lead = (text) => (on ? `${on}, ${text[0].toLowerCase()}${text.slice(1)}` : text);
  if (minutes.length === 1) {
    const m = minutes[0];
    if (f[1] === "*") return lead(`Every hour at :${String(m).padStart(2, "0")}`);
    if (hours.length <= 4) return `${on || "Daily"} at ${listText(hours.map((h) => clock(h, m)))}`;
    const step = hours[1] - hours[0];
    if (hours.every((h, i) => !i || h - hours[i - 1] === step)) {
      return lead(`Every ${step === 1 ? "hour" : `${step} hours`} from ${clock(hours[0], m)} to ${clock(hours.at(-1), m)}`);
    }
    return null;
  }
  // Every few minutes: evenly spaced all through the hour, in every hour or in a run of hours.
  const step = minutes[1] - minutes[0];
  if (60 % step || minutes.length !== 60 / step || minutes.some((m, i) => i && m - minutes[i - 1] !== step)) return null;
  const every = `Every ${step === 1 ? "minute" : `${step} min`}`;
  if (f[1] === "*") return lead(every);
  if (hours.some((h, i) => i && h - hours[i - 1] !== 1)) return null;
  return lead(`${every} from ${clock(hours[0], minutes[0])} to ${clock(hours.at(-1), minutes.at(-1))}`);
}

/**
 * The planner's wake-up automations, app workflows whose prompt has the wake-up marker and names the planner's
 * session, and the sessions their runs started. They're plumbing: one row on the Schedule page, and nowhere else.
 */
export function atlasWakeUps(app, plannerId) {
  const id = typeof plannerId === "string" ? plannerId.toLowerCase() : "";
  const workflowIds = new Set(id ? (app?.workflows || []).filter((w) => w.wakes?.includes(id)).map((w) => w.id) : []);
  const sessionIds = new Set();
  for (const r of [...(app?.wakeRuns || []), ...(app?.workflowRuns || [])]) {
    if (r.sessionId && workflowIds.has(r.workflowId)) sessionIds.add(r.sessionId);
  }
  return { workflowIds, sessionIds };
}

/** A wake-up worked if Atlas came up within this long of its run's start. */
export const WAKE_WINDOW_MS = 5 * 60_000;

/**
 * Whether each wake-up run woke Atlas, judged by outcome, not by the run's status (a run "completes" even when its
 * send was refused): Atlas received the run's message, or its sidecar was live within 5 minutes of the run's start.
 * A run that didn't says why, from its own session's last tool and what that tool said.
 * @param {object} p
 * @param {{workflowId, sessionId, startedAt}[]} p.runs   newest first
 * @param {[number, number][]} p.spans                    when Atlas's sidecar was live, [from, to] in ms
 * @param {{from, at}[]} p.received                       messages Atlas got from other sessions (reducer fromAgents)
 * @param {(sessionId) => object|null} p.lastToolOf       a run session's last tool (reducer lastTool)
 */
export function wakeOutcomes({ runs = [], spans = [], received = [], checks = [], lastToolOf = () => null, now = Date.now(), name: atlasLabel = "Atlas" }) {
  return runs.map((r) => {
    const start = ms(r.startedAt);
    const end = start + WAKE_WINDOW_MS;
    const got = received.some((f) => f.from === r.sessionId && ms(f.at) >= start - 60_000 && ms(f.at) <= end);
    const live = spans.some(([from, to]) => from <= end && to >= start);
    // A run that asked the hub (GET /api/atlas/health) and was told no wake was needed did its job: nothing waited.
    // Not if any check in its window said a wake was needed (its own, say).
    const asked = checks.filter((c) => c.at >= start - 60_000 && c.at <= end);
    const idle = asked.length > 0 && asked.every((c) => !c.wake);
    const outcome = got || live ? "woke" : idle ? "idle" : now < end ? "pending" : "missed";
    let reason = null;
    if (outcome === "missed") {
      const tool = lastToolOf(r.sessionId);
      const name = tool?.title || tool?.name;
      reason = !tool ? "Its run left no trace here: the hub didn't see its session."
        : tool.result ? `${name}: ${tool.result}`
        : tool.ok === false ? `${name} failed.`
        : `${atlasLabel} didn't get the run's message (its last step: ${name}).`;
    }
    return { workflowId: r.workflowId, sessionId: r.sessionId, at: r.startedAt, outcome, how: got ? "message" : live ? "live" : null, reason };
  });
}

const ANSWER_MIN_SIDECAR = [0, 3, 0];
function sidecarAtLeast(version, min = ANSWER_MIN_SIDECAR) {
  const parts = String(version ?? "").split(".").map((x) => Number.parseInt(x, 10));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return false;
  for (let i = 0; i < 3; i++) if (parts[i] !== min[i]) return parts[i] > min[i];
  return true;
}

/**
 * Why a pending request can't be answered from the dashboard, or null if it can: "app-only" (permissions, URL or
 * MCP forms), "not-running" (its runtime is gone), "offline" (no live sidecar) or "old-sidecar" (can't deliver answers).
 */
export function answerBlock(w, v) {
  if (!w?.requestId || !["question", "plan", "elicitation"].includes(w.kind)) return "app-only";
  if (w.kind === "elicitation" && (w.mode === "url" || w.source || !w.schema)) return "app-only";
  if (v?.running === false) return "not-running";
  if (!v?.live) return "offline";
  if (v.sidecar && !sidecarAtLeast(v.sidecar.version)) return "old-sidecar";
  return null;
}

/** Whether a pending request can be answered from the dashboard (never permissions). */
export function answerable(w, v) {
  return answerBlock(w, v) === null;
}

/** The latest result a session produced: a handoff, task_complete, final message or error. */
export function resultOf(v, app, run = null) {
  const found = [];
  const handoff = (app?.results || []).find((r) => r.childSessionId === v.id && r.content && !NO_HANDOFF.test(r.content));
  if (handoff) found.push({ kind: "handoff", text: handoff.content, at: handoff.createdAt });
  if (v.task?.summary) found.push({ kind: v.task.success === false ? "error" : "task_complete", text: v.task.summary, at: v.task.at, failed: v.task.success === false });
  const said = v.lastAssistant;
  if (said?.text && ms(said.at) > ms(v.lastUser?.at)) found.push({ kind: "message", text: said.text, at: said.at });
  if (v.state === "error" && v.error) found.push({ kind: "error", text: v.error.message, at: v.error.at, failed: true });
  if (run?.status === "failed") found.push({ kind: "error", text: run.error || "The workflow run failed.", at: run.completedAt || run.startedAt, failed: true });
  if (!found.length) return null;
  const best = found.reduce((a, b) => (ms(b.at) > ms(a.at) ? b : a));
  return { ...best, failed: !!best.failed, prs: sessionPrs(v, app) };
}

function taskStart(v) {
  const times = Object.values(v.todoTimes || {}).map((t) => t.startedAt).filter(Boolean);
  const first = times.length ? times.reduce((a, b) => (ms(a) < ms(b) ? a : b)) : null;
  return first || v.lastUser?.at || v.startedAt || null;
}

/**
 * When the user last prompted a session, or null: a message they wrote (reducer.mjs isUserPrompt) or one they sent
 * from the dashboard. A workflow run, or a headless CLI run (`copilot -p` in autopilot), starts with a prompt that
 * nobody typed, so when that first message is a session's only prompt, the session wasn't prompted.
 * @param {Set<string>} [runSessions] sessions started by workflow runs
 */
export function promptedAt(v, runSessions = null) {
  const p = v?.prompts;
  const launched = v?.type === "workflow_workspace" || !!runSessions?.has?.(v?.id) || (v?.client === "github/cli" && !!p?.firstAutopilot);
  const typed = p?.last && !(launched && p.last === p.first) ? p.last : null;
  return latestIso(typed, v?.dashboardPromptAt);
}

function defaultDescription(agent, counts) {
  switch (agent.kind) {
    case "project":
      return agent.persistent ? `Project with ${agent.sessionIds.length - 1 || "no"} task session${agent.sessionIds.length === 2 ? "" : "s"}` : "Coordinates its own task sessions";
    case "automation":
      return `Recurring session · ${agent.schedules[0]?.text ?? "scheduled"}`;
    case "workflow":
      return `Workflow · ${agent.schedules[0]?.text ?? "manual"}`;
    case "other":
      return "Sessions outside any Project, automation or workflow";
    default:
      return counts ? `Curated · ${agent.sessionIds.length} sessions` : "Curated agent";
  }
}

/**
 * @param {object} p
 * @param {object[]} p.views       session views (hub/server.mjs buildView)
 * @param {object} p.app           read-only app data (hub/appdb.mjs)
 * @param {object|null} p.overlay  curator overlay { generated_at, agents[], tasks[] } (validated)
 * @param {object} p.overrides     user overrides: "agent:<key>" and "task:<id>"
 * @param {object[]} p.outbox      dashboard prompts not yet picked up [{ id, sessionId, text, createdAt }]
 * @param {object[]} p.reviews     review log [{ ts, taskId, agentKey, title, kind, resolution }]
 * @param {object} p.settings      { curatorSessionId, orchestratorSessionId, plannerSessionId }
 */
export function buildModel({ views: allViews, app, overlay = null, overrides = {}, outbox = [], reviews = [], settings = {}, now = Date.now(), cutoffMs = 3 * DAY_MS }) {
  const curatorId = settings.curatorSessionId || null;
  // A session that waits on the user is never left out (see "nothing that waits on the user is out of sight" below).
  const waits = (v) => v.state === "needs_input" && v.waiting?.length > 0;
  // The planner's wake-up runs are plumbing, so their sessions are left out of everything (see atlasWakeUps).
  const wake = atlasWakeUps(app, settings.plannerSessionId || curatorId);
  const views = wake.sessionIds.size ? allViews.filter((v) => !wake.sessionIds.has(v.id) || waits(v)) : allViews;
  const byId = new Map(views.map((v) => [v.id, v]));
  const nowIso = new Date(now).toISOString();
  const today = dayKey(nowIso);
  const week = new Set(lastDays(now, 7));
  const ov = (key) => overrides[key] || {};
  const recent = (iso, span = cutoffMs) => !!iso && now - ms(iso) < span;
  const sessionTitle = (id) => byId.get(id)?.title || app.sessions?.get?.(id)?.title || null;
  const curatedAgents = new Map((overlay?.agents || []).map((a) => [a.key, a]));
  const curatedTasks = new Map((overlay?.tasks || []).map((t) => [t.id, t]));
  // Sessions whose turns a session automation starts, when it last started one (the app's last_run_at), and the start
  // of its prompt: their clean runs are routine (P2), like workflow runs'.
  const automationSessions = new Set((app.automations || []).map((a) => a.sessionId).filter(Boolean));
  // Sessions an automation runs in as a sub-agent, by the automation's name: the session wakes when that sub-agent
  // (named for it) is done, without a message.
  const subagentAutomationNames = new Map();
  for (const a of app.automations || []) {
    if (a.execution !== "coordinator_subagent" || !a.sessionId || !a.name) continue;
    if (!subagentAutomationNames.has(a.sessionId)) subagentAutomationNames.set(a.sessionId, new Set());
    subagentAutomationNames.get(a.sessionId).add(String(a.name).trim().toLowerCase());
  }
  const automationRunAt = new Map();
  const automationHeads = new Map();
  for (const a of app.automations || []) {
    if (a.sessionId && a.lastRunAt) automationRunAt.set(a.sessionId, latestIso(automationRunAt.get(a.sessionId), a.lastRunAt));
    if (a.sessionId && a.promptHead) {
      if (!automationHeads.has(a.sessionId)) automationHeads.set(a.sessionId, new Set());
      automationHeads.get(a.sessionId).add(a.promptHead);
    }
  }

  // ---------- agents ----------
  const agents = new Map();
  const addAgent = (key, base) => {
    if (!agents.has(key)) agents.set(key, { key, sessionIds: [], schedules: [], targetSessionId: null, persistent: false, ...base });
    return agents.get(key);
  };

  const coordinators = new Set(app.coordinators || []);
  for (const v of views) {
    if (v.isCoordinator) coordinators.add(v.id);
    if (["project", "coordinator"].includes(v.group?.kind) && v.group.id !== v.id) coordinators.add(v.group.id);
  }
  // An always-on Project stays one when none of its members is in view any more (its mark keeps its own session in view).
  for (const [key, o] of Object.entries(overrides)) {
    const id = o?.alwaysOn && key.startsWith("agent:project:") ? key.slice("agent:project:".length) : null;
    if (id && byId.has(id)) coordinators.add(id);
  }
  coordinators.delete(curatorId);
  const projectKeyOf = (sid) => {
    if (coordinators.has(sid)) return `project:${sid}`;
    const v = byId.get(sid);
    const c = app.coordinatorOf?.get?.(sid) || (["project", "coordinator"].includes(v?.group?.kind) ? v.group.id : null);
    return c && coordinators.has(c) ? `project:${c}` : null;
  };
  for (const id of coordinators) {
    addAgent(`project:${id}`, { kind: "project", baseName: sessionTitle(id) || "Project", targetSessionId: id, persistent: !!app.coordinators?.has?.(id) });
  }

  const schedule = [];
  const automationAgentOf = new Map();
  for (const a of app.automations || []) {
    const s = app.sessions?.get?.(a.sessionId);
    // A schedule on an archived or deleted session can't run: it's listed, but never overdue and never an agent.
    const sessionState = s?.archived || app.workspaceOf?.get?.(a.sessionId)?.archived ? "archived" : app.sessionsRead && !s ? "gone" : null;
    const lastRun = app.automationRuns?.get?.(a.id);
    // Its runs happen in its own session, so that's where to look when one fails.
    const health = a.paused || sessionState ? runHealth(null) : runHealth(lastRun && { ...lastRun, sessionId: a.sessionId });
    const entry = {
      id: `automation:${a.id}`,
      kind: "automation",
      name: a.name || sessionTitle(a.sessionId) || "Automation",
      text: scheduleText(a),
      cron: a.cron ?? null,
      sessionId: a.sessionId,
      nextRunAt: a.paused ? null : a.nextRunAt,
      lastRunAt: a.lastRunAt,
      runs: null,
      ...health,
      paused: a.paused,
      sessionState,
      overdue: !a.paused && !sessionState && !!a.nextRunAt && ms(a.nextRunAt) < now - OVERDUE_MS,
      wakesAtlas: false,
      isCurator: a.sessionId === curatorId,
      agentKey: null,
    };
    schedule.push(entry);
    if (a.paused || entry.isCurator || sessionState) continue;
    const projectKey = projectKeyOf(a.sessionId);
    const agent = projectKey ? agents.get(projectKey) : addAgent(entry.id, { kind: "automation", baseName: entry.name, targetSessionId: a.sessionId });
    agent.schedules.push(entry);
    entry.agentKey = agent.key;
    automationAgentOf.set(a.sessionId, agent.key);
  }

  const runOfSession = new Map();
  for (const r of app.workflowRuns || []) if (r.sessionId && !runOfSession.has(r.sessionId)) runOfSession.set(r.sessionId, r);
  for (const w of app.workflows || []) {
    const runs = (app.workflowRuns || []).filter((r) => r.workflowId === w.id);
    const last = app.workflowLastRuns?.get?.(w.id) || {};
    const entry = {
      id: `workflow:${w.id}`,
      kind: "workflow",
      name: w.name,
      text: scheduleText(w),
      cron: w.cron ?? null,
      sessionId: null,
      nextRunAt: w.enabled ? w.nextRunAt : null,
      lastRunAt: w.lastRunAt,
      // Its latest run of each kind: on schedule, the catch-up when the app starts, and by hand.
      runs: { scheduled: last.schedule ?? null, catchUp: last.catch_up ?? null, manual: last.manual ?? null },
      ...(w.enabled ? runHealth(app.workflowLatest?.get?.(w.id)) : runHealth(null)),
      paused: !w.enabled,
      sessionState: null,
      overdue: w.enabled && !!w.nextRunAt && ms(w.nextRunAt) < now - OVERDUE_MS,
      wakesAtlas: wake.workflowIds.has(w.id),
      isCurator: false,
      agentKey: null,
    };
    if (!w.enabled && !runs.length) continue;
    schedule.push(entry);
    if (entry.wakesAtlas) continue;
    const agent = addAgent(entry.id, { kind: "workflow", baseName: w.name });
    agent.schedules.push(entry);
    entry.agentKey = agent.key;
  }

  const assigned = new Map();
  // Automations the app won't run until the user acts (trust a repository, allow a permission): they wait on the user
  // while they're scheduled to run again, or for a few days after a manual run was blocked (D1).
  const blockedSchedules = schedule.filter((s) => s.blocked && !s.paused && !s.sessionState
    && (s.nextRunAt || now - ms(s.latestRun?.at) <= BLOCKED_RECENT_MS));
  const blockedOf = new Map();
  for (const s of blockedSchedules) if (s.agentKey && !blockedOf.has(s.agentKey)) blockedOf.set(s.agentKey, s);
  for (const c of curatedAgents.values()) {
    // An overlay written before a workflow was known as Atlas's wake-up may still list it; it stays plumbing.
    if (c.key.startsWith("workflow:") && wake.workflowIds.has(c.key.slice("workflow:".length))) continue;
    if (!agents.has(c.key) && c.key !== "other") {
      addAgent(c.key, { kind: "curated", baseName: c.name || c.key, targetSessionId: c.target_session_id || null });
    }
    for (const sid of c.session_ids || []) if (sid !== curatorId) assigned.set(sid, c.key);
  }

  const sessionAgent = new Map();
  // Sessions the model would leave out but keeps while they wait on the user: nothing that waits on the user is out of
  // sight. They join "Other sessions" until they're answered.
  const keptWaiting = [];
  for (const v of views) {
    // Atlas's own session, and a chat that no Project coordinates (the app creates many Project sub-sessions as chats,
    // and those belong to their Project), aren't agents' work. A wake-up run isn't either (see above).
    const outside = v.id === curatorId || wake.sessionIds.has(v.id) || (v.type === "general_chat" && !projectKeyOf(v.id));
    if (outside && !waits(v)) continue;
    let key = outside ? "other" : assigned.get(v.id) ?? null;
    if (key && key !== "other" && !agents.has(key)) key = null;
    if (!key) {
      const run = runOfSession.get(v.id);
      key = projectKeyOf(v.id) || automationAgentOf.get(v.id) || (run && agents.has(`workflow:${run.workflowId}`) ? `workflow:${run.workflowId}` : null) || "other";
    }
    if (outside) keptWaiting.push(v.id);
    if (key === "other") addAgent("other", { kind: "other", baseName: "Other sessions" });
    sessionAgent.set(v.id, key);
    agents.get(key).sessionIds.push(v.id);
  }

  // ---------- tasks ----------
  const tasks = [];
  const scheduledTurns = {};
  const latestRunStart = new Map();
  for (const r of app.workflowRuns || []) {
    if (ms(r.startedAt) > ms(latestRunStart.get(r.workflowId))) latestRunStart.set(r.workflowId, r.startedAt);
  }
  const runSessions = new Set(runOfSession.keys());
  const prompted = new Map(views.map((v) => [v.id, promptedAt(v, runSessions)]));

  // P2: when a schedule started a session's latest turn, or null. A workflow run (not one started by hand) starts its
  // session with its prompt. A session automation sends its prompt as "system", or through the session's Project
  // coordinator (its own words), or runs as a sub-agent and wakes the session when it's done. A coordinator's results
  // from a scheduled run say so, and a workflow run may report to another session. A turn the user or any other session
  // started never counts. A state saved before 0.11 has no turnFrom: its last message stands in, its sender found
  // among fromAgents, and a run after it counts.
  const scheduledRun = (r) => !!r && r.trigger !== "manual";
  const turnOf = (v) => v.turnFrom
    || (v.lastUser && !v.lastUser.autopilot ? { at: v.lastUser.at, source: undefined, from: undefined, head: promptHead(v.lastUser.text), legacy: true } : null);
  const senderOf = (v, turn) => !turn ? null : !turn.legacy ? turn.from ?? null
    : v.fromAgents?.length && v.fromAgents.at(-1).at === turn.at ? v.fromAgents.at(-1).from : null;
  const scheduledStart = (v, depth = 0) => {
    const run = runOfSession.get(v.id);
    const runAt = scheduledRun(run) ? run.startedAt : null;
    const autoAt = automationRunAt.get(v.id) || null;
    const turn = turnOf(v);
    if (!turn) return latestIso(runAt, autoAt);
    if (turn.scheduled) return turn.at;
    if (automationSessions.has(v.id) && (turn.source === "system" || (turn.head && automationHeads.get(v.id)?.has(turn.head)))) return turn.at;
    // An automation that runs as a sub-agent wakes the session when it's done: a turn that began without a message,
    // right after the sub-agent named for the automation finished.
    if (turn.source === "notification" && turn.by && subagentAutomationNames.get(v.id)?.has(String(turn.by).trim().toLowerCase())) return turn.at;
    const sender = senderOf(v, turn);
    if (runAt && !sender && turn.source == null && (turn.at === v.prompts?.first || Math.abs(ms(turn.at) - ms(runAt)) <= SCHEDULE_SLACK_MS)) return runAt;
    if (sender && depth === 0 && scheduledRun(runOfSession.get(sender))) {
      const sv = byId.get(sender);
      if (!sv || scheduledStart(sv, 1)) return turn.at;
    }
    if (turn.legacy) {
      const at = latestIso(runAt, autoAt);
      if (at && (ms(at) - ms(turn.at) > SCHEDULE_SLACK_MS || (!sender && Math.abs(ms(at) - ms(turn.at)) <= SCHEDULE_SLACK_MS))) return at;
    }
    return null;
  };
  // Every session's scheduled turn, also for the chats the model leaves out: restarts skip what a schedule started.
  for (const v of views) {
    const at = scheduledStart(v);
    if (at) scheduledTurns[v.id] = at;
  }

  for (const v of views) {
    const key = sessionAgent.get(v.id);
    if (!key) continue;
    const agent = agents.get(key);
    const role = agent.targetSessionId === v.id ? (agent.kind === "project" ? "coordinator" : agent.kind === "automation" ? "automation" : "member") : "member";
    const tov = ov(`task:${v.id}`);
    const curated = curatedTasks.get(v.id);
    const run = runOfSession.get(v.id) || null;
    const needs = (v.waiting || []).map((w) => ({
      requestId: w.requestId,
      kind: w.kind,
      text: w.text,
      since: w.since,
      subagent: !!w.subagent,
      answerable: answerable(w, v),
      answerNote: answerBlock(w, v),
      taskId: v.id,
      sessionId: v.id,
      stopped: v.running === false,
      ...(w.kind === "plan" ? { actions: w.actions ?? null, recommendedAction: w.recommendedAction ?? null } : {}),
    }));
    const result = resultOf(v, app, run);
    const superseded = !!run && ms(latestRunStart.get(run.workflowId)) > ms(run.startedAt);
    // A result is read once it's opened from the hub or marked reviewed (both overrides), once the user types to the
    // session after it (promptedAt: their own words, never an agent's, a run's or the app's message), or once the
    // session's own PR merges or closes. Reopen undoes all of these for this result.
    const reopenedAt = tov.reopenedAt && result && ms(tov.reopenedAt) >= ms(result.at) ? tov.reopenedAt : null;
    const reviewedAt = tov.reviewedAt && result && ms(tov.reviewedAt) >= ms(result.at) ? tov.reviewedAt : null;
    const typedAt = prompted.get(v.id) ?? null;
    const replied = !!result && ms(typedAt) > Math.max(ms(result.at), ms(reopenedAt));
    // REV-5: once every PR the session opened is merged or closed, its result has nothing left to review.
    const prs = result?.prs || [];
    const prEnded = !reopenedAt && prs.length && prs.every((p) => p.state === "merged" || p.state === "closed")
      ? (prs.some((p) => p.state === "merged") ? "merged" : "closed") : null;
    // D2: a result that asks the user something: Atlas's asks_user flag on a result it has seen (a flag older than the
    // result is about an earlier one), else the hub's guess from its last paragraph. Never a failure.
    const flaggedAsk = curated?.asks_user && result && ms(overlay?.generated_at) >= ms(result.at) ? curated.asks_user : null;
    const guessed = result && !result.failed ? askOf(result.text) : null;
    const ask = !result || result.failed ? null
      : flaggedAsk ? { text: typeof flaggedAsk === "string" ? flaggedAsk : guessed || firstLine(result.text) || "", by: "atlas" }
      : guessed ? { text: guessed, by: "hub" }
      : null;
    // P2: a turn a schedule started that finished cleanly is routine: it folds into one line per agent, its last run
    // showing, instead of waiting in To review (see scheduledStart). Never a failure, a run that opened a PR, or one
    // that asks or waits on the user, or one the user typed into since.
    const scheduledAt = scheduledTurns[v.id] ?? null;
    const routine = !!scheduledAt && !!result && !reopenedAt && !result.failed && !prs.length && !ask && !needs.length
      && ms(result.at) >= ms(scheduledAt) && !(typedAt && ms(typedAt) >= ms(scheduledAt));
    // A result within 10 minutes of the user's own message to the session was answered live: they most likely watched
    // it come in. That's inferred, so it says so, stays out of the handled counts, and Reopen undoes it.
    const live = !!result && !reopenedAt && !!typedAt && ms(result.at) >= ms(typedAt) && ms(result.at) - ms(typedAt) <= LIVE_ANSWER_MS;
    const read = reviewedAt ? { at: reviewedAt, resolution: tov.resolution || "Reviewed" }
      : replied ? { at: typedAt, resolution: "Replied in Copilot" }
      : prEnded ? { at: null, resolution: prEnded === "merged" ? "PR merged" : "PR closed" }
      : superseded ? { at: null, resolution: "Superseded by a newer run" }
      : live ? { at: result.at, resolution: "Answered live", inferred: true }
      : routine ? { at: result.at, resolution: "Routine run", inferred: true, routine: true }
      : null;

    let column;
    if (needs.length && v.state !== "offline") column = "needs";
    else if (v.state === "working") column = "working";
    else if (result && !read && recent(result.at)) column = "review";
    else column = "done";
    const lastAt = latestIso(v.lastEventAt, result?.at);
    // A flagged session (or the coordinator of a flagged Project card) stays in view however long it's been quiet.
    const keep = !!tov.flagged || (role === "coordinator" && !!ov(`task:project:${v.id}`).flagged);
    if (column === "done" && !recent(lastAt, 7 * DAY_MS) && !keep) continue;

    const describe = column === "needs" ? needs[0].text
      : column === "working" ? v.intent || v.lastAssistant?.text || v.lastUser?.text
      : result?.text || v.intent || v.lastAssistant?.text;
    tasks.push({
      id: v.id,
      kind: "session",
      agentKey: key,
      sessionId: v.id,
      role,
      title: tov.title || curated?.title || (role === "automation" ? agent.schedules[0]?.name || v.title : v.title),
      oneLiner: cut(plain(curated?.one_liner || describe || ""), 240) || null,
      column,
      state: v.state,
      live: !!v.live,
      stopped: v.running === false,
      progressPct: v.todos?.total ? Math.round((v.todos.done / v.todos.total) * 100) : null,
      todo: v.todos?.total ? { done: v.todos.done, total: v.todos.total, current: v.todos.inProgress?.[0] ?? null } : null,
      startedAt: taskStart(v),
      lastEventAt: lastAt,
      readyAt: column === "review" ? result.at : null,
      doneAt: column === "done" ? read?.at || result?.at || v.lastEventAt : null,
      needs,
      result: result ? {
        kind: result.kind,
        preview: cut(plain(result.text), 280),
        // REV-6: the line a row shows, markup stripped.
        line: firstLine(result.text),
        at: result.at,
        prs: result.prs,
        failed: result.failed,
        ask,
      } : null,
      // How its result left To review. One that aged out unread says so instead of looking handled.
      reviewed: read ?? (result && column === "done" ? { at: null, resolution: "Not opened", unread: true } : null),
      // The pipeline card that shows this task: itself, or its Project's card (set below).
      cardId: v.id,
      promptedAt: prompted.get(v.id) ?? null,
      flagged: !!tov.flagged,
      hidden: !!(tov.hidden || curated?.hidden),
    });
  }

  for (const agent of agents.values()) {
    for (const s of agent.schedules) {
      if (!s.nextRunAt || s.paused || s.overdue || s.sessionState) continue;
      const t = ms(s.nextRunAt);
      if (t > now + QUEUE_AHEAD_MS) continue;
      const id = `sched:${s.id}:${s.nextRunAt}`;
      tasks.push({
        id,
        kind: "scheduled",
        agentKey: agent.key,
        sessionId: s.sessionId,
        role: "scheduled",
        title: s.name,
        // Its schedule in words; one too unusual to say has no line, and the card's "Starts" says when.
        oneLiner: s.text === CUSTOM_SCHEDULE ? null : s.text,
        column: "queued",
        startsAt: s.nextRunAt,
        lastEventAt: null,
        needs: [],
        result: null,
        reviewed: null,
        cardId: id,
        promptedAt: s.sessionId ? prompted.get(s.sessionId) ?? null : null,
        // Queued cards are replaced when the run starts, so they can't hold a flag; flag the agent instead.
        flagged: false,
        hidden: false,
      });
    }
  }

  for (const m of outbox) {
    const key = sessionAgent.get(m.sessionId);
    if (!key) continue;
    const text = String(m.text || "");
    // Skip the dashboard's own wrapper lines ("New task from the Agent Hub dashboard…") so the card shows the request itself.
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const first = lines.find((l) => !REQUEST_WRAPPER.test(l)) || lines[0] || text;
    const id = `msg:${m.id}`;
    const createdAt = new Date(m.createdAt).toISOString();
    tasks.push({
      id,
      kind: "request",
      agentKey: key,
      sessionId: m.sessionId,
      role: "request",
      title: cut(plain(first), 90),
      oneLiner: byId.get(m.sessionId)?.live ? "Delivering now" : "Starts when the session next runs",
      column: "queued",
      createdAt,
      lastEventAt: null,
      needs: [],
      result: null,
      reviewed: null,
      cardId: id,
      promptedAt: createdAt,
      flagged: false,
      hidden: false,
    });
  }

  // ---------- Projects: one card each ----------
  // A Project's coordinator and its sub-sessions show as one pipeline card. Their own tasks stay in the model, pointing
  // at the card through cardId, for the agent page, answers and the review queue.
  for (const agent of agents.values()) {
    if (agent.kind !== "project") continue;
    const cardId = `project:${agent.targetSessionId}`;
    const own = tasks.filter((t) => t.agentKey === agent.key && t.kind === "session");
    for (const t of own) t.cardId = cardId;
    const parts = own.filter((t) => !t.hidden);
    // A request from a sub-session the user hid still puts the card in Needs you: nothing that waits on them is hidden.
    const asking = own.filter((t) => t.column === "needs");
    if (!parts.length && !asking.length) continue;
    const tov = ov(`task:${cardId}`);
    const coord = parts.find((t) => t.role === "coordinator") || null;
    const subs = parts.filter((t) => t.role !== "coordinator");
    const needs = asking
      .flatMap((t) => t.needs.map((n) => ({ ...n, via: t.role === "coordinator" ? null : t.title })))
      .sort((a, b) => ms(a.since) - ms(b.since));
    // The session the card is about now: a working sub-session (one with todo progress first), else the coordinator.
    const working = parts
      .filter((t) => t.column === "working")
      .sort((a, b) => (a.role === "coordinator") - (b.role === "coordinator") || (b.progressPct != null) - (a.progressPct != null) || ms(b.lastEventAt) - ms(a.lastEventAt));
    // While anything in the Project works, the coordinator's latest message is an interim note: the card's line, not a
    // result to review. It becomes the Project's result once nothing works any more.
    const interim = working.length && coord && coord.column !== "working" && coord.result && !coord.result.failed
      && ms(coord.result.at) >= ms(coord.promptedAt) ? coord.result : null;
    if (interim) coord.interim = true;
    const column = needs.length ? "needs" : working.length ? "working" : coord?.column === "review" ? "review" : "done";
    const finished = subs.filter((t) => t.column === "done" || t.column === "review").length;
    const latest = [...parts].sort((a, b) => ms(b.lastEventAt) - ms(a.lastEventAt))[0];
    const focus = column === "needs" ? own.find((t) => t.id === needs[0].taskId)
      : column === "working" ? working[0]
      : column === "review" ? coord
      : latest;
    const doing = (t) => {
      if (t.role !== "coordinator" && plain(t.title)) return plain(t.title);
      return plain(t.todo?.current || byId.get(t.sessionId)?.intent || "") || "Coordinating";
    };
    const oneLiner = column === "needs" ? `${needs[0].via ? "Sub-session needs you: " : ""}${plain(needs[0].text)}`
      : column === "working" ? (interim ? interim.preview : doing(focus))
      : column === "review" ? coord.oneLiner
      : subs.length ? `${finished} of ${subs.length} sub-session${subs.length === 1 ? "" : "s"} finished` : coord?.oneLiner;
    const lastEventAt = (parts.length ? parts : asking).reduce((a, t) => latestIso(a, t.lastEventAt), null);
    tasks.push({
      id: cardId,
      kind: "project",
      agentKey: agent.key,
      sessionId: agent.targetSessionId,
      role: "project",
      title: tov.title || ov(`agent:${agent.key}`).name || curatedAgents.get(agent.key)?.name || agent.baseName,
      oneLiner: cut(oneLiner || "", 240) || null,
      // The raw text behind the line (the coordinator's interim note, or the focused session's latest intent or
      // message), shown on hover.
      detail: (interim && column === "working" ? interim.preview : focus?.oneLiner) ?? null,
      focus: focus ? { taskId: focus.id, title: focus.title, role: focus.role } : null,
      column,
      state: column === "working" ? "working" : column === "needs" ? "needs_input" : "idle",
      live: parts.some((t) => t.live),
      stopped: column === "needs" ? !!needs[0].stopped : false,
      progressPct: working[0]?.progressPct ?? (subs.length ? Math.round((finished / subs.length) * 100) : null),
      todo: working[0]?.todo ?? null,
      sessions: { total: subs.length, finished, working: working.filter((t) => t.role !== "coordinator").length },
      startedAt: working[0]?.startedAt ?? coord?.startedAt ?? null,
      lastEventAt,
      readyAt: column === "review" ? coord.readyAt : null,
      doneAt: column === "done" ? parts.reduce((a, t) => latestIso(a, t.doneAt), null) || lastEventAt : null,
      needs,
      result: column === "review" ? coord.result : null,
      reviewed: coord?.reviewed ?? null,
      cardId,
      promptedAt: agent.sessionIds.reduce((a, id) => latestIso(a, prompted.get(id)), null),
      flagged: !!tov.flagged,
      hidden: !!tov.hidden,
    });
  }

  // ---------- agent summaries ----------
  const agentList = [];
  for (const agent of agents.values()) {
    const aov = ov(`agent:${agent.key}`);
    const curated = curatedAgents.get(agent.key);
    const owned = tasks.filter((t) => t.agentKey === agent.key && !t.hidden);
    // The cards the pipeline shows for this agent (a Project's sessions are inside its card).
    const mine = owned.filter((t) => t.cardId === t.id);
    const counts = Object.fromEntries(COLUMNS.map((c) => [c, mine.filter((t) => t.column === c).length]));
    const members = agent.sessionIds.map((id) => byId.get(id)).filter(Boolean);
    const sessionTasks = owned.filter((t) => t.kind === "session" && t.role !== "coordinator");
    const runs = (keys) => members.reduce((n, v) => n + [...keys].reduce((m, k) => m + (v.runsByDay?.[k]?.runs || 0), 0), 0);
    const tasksToday = agent.kind === "automation"
      ? runs([today])
      : sessionTasks.filter((t) => dayKey(t.lastEventAt) === today).length;
    const tasksWeek = agent.kind === "automation"
      ? runs(week)
      : sessionTasks.filter((t) => week.has(dayKey(t.lastEventAt))).length;
    const weekTasks = sessionTasks.filter((t) => week.has(dayKey(t.lastEventAt)));
    const finished = weekTasks.filter((t) => t.column === "done" || t.column === "review").length;
    const finishedToday = sessionTasks.filter((t) => dayKey(t.lastEventAt) === today && (t.column === "done" || t.column === "review")).length;
    // The card shows the agent's active task: a member's task before the coordinator's own session, then one with
    // todo progress, then the most recent.
    const workingTask = mine
      .filter((t) => t.column === "working")
      .sort((a, b) => (a.role === "coordinator") - (b.role === "coordinator") || (b.progressPct != null) - (a.progressPct != null) || ms(b.lastEventAt) - ms(a.lastEventAt))[0];
    const lastEventAt = members.reduce((a, v) => latestIso(a, v.lastEventAt), null);
    // One of its automations the app won't run until the user acts: it waits on the user like a question.
    const blockedRun = blockedOf.get(agent.key) || null;
    const status = counts.needs || blockedRun ? "needs" : counts.working ? "working" : counts.review ? "review" : "idle";
    const next = mine.filter((t) => t.column === "queued" && t.startsAt).sort((a, b) => ms(a.startsAt) - ms(b.startsAt))[0];
    const lastDone = sessionTasks.filter((t) => t.column === "done").sort((a, b) => ms(b.doneAt) - ms(a.doneAt))[0];
    const needTask = mine.find((t) => t.column === "needs");
    const name = aov.name || curated?.name || agent.baseName;
    const ownNames = new Set([name, agent.baseName].map((n) => plain(n).toLowerCase()));
    // A task's title (the curator's when it set one) names the work. A coordinator's or automation's own session is
    // usually titled after the agent itself, so say what it's doing instead. A Project's card already says that.
    const taskLine = (t) => {
      if (t.kind === "project") return plain(t.oneLiner || "") || "Coordinating";
      const title = plain(t.title);
      if (title && !ownNames.has(title.toLowerCase())) return title;
      return plain(t.todo?.current || byId.get(t.sessionId)?.intent || "") || (t.role === "coordinator" ? "Coordinating" : "Working");
    };
    const need = needTask?.needs[0];
    const blockedText = blockedRun ? `Blocked: ${cut(plain(blockedRun.latestRun?.error || blockedRun.next || ""), 90)}` : null;
    const nowLine = status === "needs" ? (need ? `${need.via ? "Sub-session needs you" : "Waiting on you"}: ${cut(plain(need.text || ""), 90)}` : blockedText)
      : status === "working" ? cut(taskLine(workingTask), 110)
      : status === "review" ? `${counts.review} result${counts.review === 1 ? "" : "s"} to review`
      : next ? `Next: ${next.title}` : lastDone ? `Last: ${lastDone.title}` : "Nothing running";
    // The raw text behind the line (latest intent or message, or the full question), shown when hovering it.
    const nowDetail = status === "needs" ? (need ? cut(plain(need.text || ""), 400) : blockedRun?.next) || null
      : status === "working" ? (workingTask.kind === "project" ? workingTask.detail : workingTask.oneLiner) || null
      : null;
    const target = agent.targetSessionId ? byId.get(agent.targetSessionId) : null;
    const targetApp = agent.targetSessionId ? app.sessions?.get?.(agent.targetSessionId) : null;
    const mcp = {};
    const repos = {};
    for (const v of members) {
      for (const [name, n] of Object.entries(v.mcp || {})) mcp[name] = (mcp[name] || 0) + n;
      const repo = v.repo || v.repository || null;
      if (repo) repos[repo] = (repos[repo] || 0) + 1;
    }
    const tools = [
      ...Object.entries(mcp).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, count]) => ({ name, kind: "mcp", count })),
      ...Object.entries(repos).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => ({ name, kind: "repo", count })),
    ];
    const noteDismissed = !!curated?.note && aov.noteDismissedText === curated.note.text;
    // Flags replaced pins in 0.4 (store.mjs migrates them); a flagged agent stays in view past the cutoff.
    const flagged = !!(aov.flagged || aov.pinned);
    // An always-on agent (0.13) stays in view too; the dashboard pins it at the top.
    const alwaysOn = !!aov.alwaysOn;
    const hidden = !!aov.hidden || (!!curated?.hidden && !counts.needs && !blockedRun);
    const visible = !hidden && (alwaysOn || flagged || mine.some((t) => t.flagged) || counts.needs || !!blockedRun || counts.working || counts.review || counts.queued || recent(lastEventAt));
    agentList.push({
      key: agent.key,
      kind: agent.kind,
      source: curated ? "curator" : "baseline",
      name,
      autoName: curated?.name || agent.baseName,
      description: aov.description || curated?.description || defaultDescription(agent, counts),
      icon: aov.icon || curated?.icon || KIND_ICON[agent.kind] || "sparkle",
      color: aov.color || curated?.color || (agent.kind === "other" ? "slate" : AGENT_COLORS[hash(agent.key) % AGENT_COLORS.length]),
      status,
      nowLine,
      nowDetail,
      // What it's doing now while something of it works, even when something else waits on you (the home page).
      workLine: workingTask ? cut(taskLine(workingTask), 110) : null,
      workTaskId: workingTask?.id ?? null,
      counts,
      tasksToday,
      tasksWeek,
      donePct: weekTasks.length ? Math.round((finished / weekTasks.length) * 100) : null,
      progressPct: workingTask?.progressPct ?? (tasksToday ? Math.min(100, Math.round((finishedToday / tasksToday) * 100)) : 0),
      // P4: its working task's todo list ("3 of 5 steps"), the only progress the dashboard shows.
      todo: workingTask?.todo ?? null,
      sessionIds: agent.sessionIds,
      targetSessionId: agent.targetSessionId,
      targetLive: !!target?.live,
      mode: target?.mode || targetApp?.mode || null,
      autoApprove: targetApp?.autoApprove ?? null,
      schedules: agent.schedules.map((s) => ({
        id: s.id, name: s.name, text: s.text, nextRunAt: s.nextRunAt, lastRunAt: s.lastRunAt, overdue: s.overdue, paused: s.paused,
        latestRun: s.latestRun, failing: s.failing, blocked: s.blocked, next: s.next,
      })),
      tools,
      note: curated?.note && !noteDismissed ? curated.note : null,
      priority: curated?.priority ?? null,
      flagged,
      alwaysOn,
      hidden,
      visible,
      lastEventAt,
      promptedAt: agent.sessionIds.reduce((a, id) => latestIso(a, prompted.get(id)), null),
      overrides: { name: aov.name ?? null, description: aov.description ?? null, icon: aov.icon ?? null, color: aov.color ?? null },
    });
  }
  agentList.sort(
    (a, b) =>
      b.flagged - a.flagged ||
      (a.priority ?? Infinity) - (b.priority ?? Infinity) ||
      STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
      (a.kind === "other") - (b.kind === "other") ||
      ms(b.lastEventAt) - ms(a.lastEventAt),
  );
  const visibleAgents = new Set(agentList.filter((a) => a.visible).map((a) => a.key));
  const shownTasks = tasks.filter((t) => !t.hidden && visibleAgents.has(t.agentKey));

  // ---------- what waits on the user: Needs you and To review ----------
  // Computed once here; every page shows these two lists and their counts.
  // - Needs you: every question, plan, form and permission, each once, from any session, hidden or not, whatever the
  //   scope. A Project's sub-sessions bring theirs to the Project's card. Only these raise alerts.
  // - To review: the results of the cards in view (a Project's is its coordinator's, unless the Project still works).
  const cardOf = new Map(tasks.map((t) => [t.id, t]));
  const needsYou = [];
  const toReview = [];
  for (const t of tasks) {
    if (t.kind !== "session") continue;
    const sub = t.cardId !== t.id && t.role !== "coordinator";
    const base = { taskId: t.id, cardId: t.cardId, agentKey: t.agentKey, sessionId: t.sessionId, title: t.title, sub, flagged: !!cardOf.get(t.cardId)?.flagged };
    if (t.column === "needs") {
      for (const n of t.needs) {
        const type = n.kind === "elicitation" && n.answerable ? "question" : n.kind;
        needsYou.push({ id: `${t.id}#${n.requestId}`, ...base, type, requestId: n.requestId, text: n.text, since: n.since, answerable: n.answerable, answerNote: n.answerNote, stopped: !!t.stopped });
      }
    } else if (t.column === "review" && t.result && !sub && !t.interim && !t.hidden && visibleAgents.has(t.agentKey)) {
      const type = t.result.failed ? "error" : t.result.prs.length ? "pr" : "result";
      toReview.push({
        id: `${t.id}#result`, ...base, type, requestId: null, text: t.result.preview, line: t.result.line, prs: t.result.prs,
        // D2: it asks you something (a guess, or Atlas's flag): it leads To review, quoting the question.
        ask: t.result.ask, since: t.readyAt, answerable: false,
      });
    }
  }
  // Automations blocked on the user, one item each. They have no card: Team counts them as "more need you".
  for (const s of blockedSchedules) {
    needsYou.push({
      id: `blocked:${s.id}`,
      taskId: null,
      cardId: null,
      agentKey: s.agentKey,
      sessionId: s.latestRun?.sessionId || s.sessionId || null,
      title: s.name,
      sub: false,
      flagged: false,
      type: "automation",
      requestId: null,
      text: s.latestRun?.error || (s.blocked === "trust" ? "It waits for you to trust its repository." : `${s.latestRun?.blockedActions || "Some"} of its actions were blocked.`),
      next: s.next,
      blocked: s.blocked,
      scheduleId: s.id,
      since: s.latestRun?.at || null,
      answerable: false,
      answerNote: "app-only",
      stopped: false,
    });
  }
  needsYou.sort((a, b) => ms(a.since) - ms(b.since));
  // Asks first, then the rest; each newest first.
  toReview.sort((a, b) => !!b.ask - !!a.ask || ms(b.since) - ms(a.since));
  const items = [...needsYou, ...toReview];
  // P2: routine runs, one line per agent with its last run (and how many in the To review window): a heartbeat that
  // shows the automation runs, without asking for a review.
  const routineByAgent = new Map();
  for (const t of tasks) {
    if (t.kind !== "session" || !t.reviewed?.routine || t.hidden || !visibleAgents.has(t.agentKey) || !recent(t.result?.at)) continue;
    const r = routineByAgent.get(t.agentKey) || { agentKey: t.agentKey, runs: 0, last: null };
    r.runs += 1;
    if (!r.last || ms(t.result.at) > ms(r.last.at)) r.last = { taskId: t.id, sessionId: t.sessionId, title: t.title, at: t.result.at, line: t.result.line };
    routineByAgent.set(t.agentKey, r);
  }
  const routine = [...routineByAgent.values()].sort((a, b) => ms(b.last.at) - ms(a.last.at));
  const reviewedToday = reviews
    .filter((r) => dayKey(r.ts) === today)
    .sort((a, b) => ms(b.ts) - ms(a.ts))
    .slice(0, 30)
    .map((r) => ({ at: r.ts, taskId: r.taskId, agentKey: r.agentKey, title: r.title, kind: r.kind, resolution: r.resolution }));
  // Today's results answered live (inferred), apart from what was reviewed: each can go back to To review.
  const answeredLive = tasks
    .filter((t) => t.kind === "session" && t.reviewed?.resolution === "Answered live" && dayKey(t.reviewed.at) === today
      && (t.cardId === t.id || t.role === "coordinator") && !t.hidden && visibleAgents.has(t.agentKey))
    .sort((a, b) => ms(b.reviewed.at) - ms(a.reviewed.at))
    .slice(0, 12)
    .map((t) => ({ at: t.reviewed.at, taskId: t.id, agentKey: t.agentKey, sessionId: t.sessionId, title: t.title, text: t.result?.preview ?? null }));
  let paceClearAt = null;
  if (reviewedToday.length >= 2 && items.length) {
    const first = Math.min(...reviewedToday.map((r) => ms(r.at)));
    const rate = reviewedToday.length / Math.max(now - first, 60_000);
    const clearAt = now + items.length / rate;
    if (clearAt - now < 12 * 3600_000) paceClearAt = new Date(clearAt).toISOString();
  }
  const oldest = items.reduce((a, i) => (!a || ms(i.since) < ms(a) ? i.since : a), null);

  // ---------- what the planner sent other sessions ----------
  // Atlas messages an agent only when the user asks; each send shows up in the target's log as "agent-<Atlas's id>".
  const plannerId = settings.plannerSessionId || curatorId;
  const atlasSends = plannerId
    ? views.flatMap((v) => (v.fromAgents || []).filter((f) => f.from === plannerId).map((f) => ({ sessionId: v.id, title: v.title || null, at: f.at, text: f.text })))
      .filter((x) => now - ms(x.at) < 7 * DAY_MS)
      .sort((a, b) => ms(a.at) - ms(b.at))
    : [];

  // ---------- usage (tokens per agent per day) ----------
  const days = lastDays(now, 7);
  const tokensOn = (v, d) => {
    const u = v?.usageByDay?.[d];
    return u ? (u.input || 0) + (u.output || 0) : 0;
  };
  // Atlas's own sessions belong to no agent, so they get a row of their own; one an agent counts (a waiting Atlas joins
  // Other sessions) isn't counted twice. Its wake-up runs stay plumbing.
  const atlasIds = [...new Set([settings.plannerSessionId || curatorId, curatorId])].filter((id) => id && !sessionAgent.has(id));
  const atlasByDay = days.map((d) => atlasIds.reduce((n, id) => n + tokensOn(byId.get(id), d), 0));
  const usage = {
    days,
    agents: agentList
      .filter((a) => a.visible || a.sessionIds.length)
      .map((a) => {
        const byDay = days.map((d) => a.sessionIds.reduce((n, id) => n + tokensOn(byId.get(id), d), 0));
        return { key: a.key, name: a.name, color: a.color, icon: a.icon, byDay, total: byDay.reduce((x, y) => x + y, 0) };
      })
      .concat([{ key: "atlas", name: "Atlas", color: "purple", icon: "sparkle", byDay: atlasByDay, total: atlasByDay.reduce((x, y) => x + y, 0), atlas: true }])
      .filter((a) => a.total > 0)
      .sort((a, b) => b.total - a.total),
  };

  schedule.sort((a, b) => b.overdue - a.overdue || a.paused - b.paused || (ms(a.nextRunAt) || Infinity) - (ms(b.nextRunAt) || Infinity));

  // ---------- overview scopes ----------
  // The overview shows one scope: what you prompted today or in the last 7 days, what you flagged, or everything in view
  // (active within the cutoff, plus flags). Each lists its agents and pipeline cards, how much of Needs you and To review
  // it shows, and the requests it leaves out, so nothing that needs you is hidden without a trace.
  const cards = shownTasks.filter((t) => t.cardId === t.id);
  const shownAgents = agentList.filter((a) => a.visible);
  const flaggedAgents = new Set(shownAgents.filter((a) => a.flagged).map((a) => a.key));
  const promptedIn = (iso, keys) => !!iso && keys.has(dayKey(iso));
  const todayKeys = new Set([today]);
  const scope = (taskIn, agentIn) => {
    const ids = new Set(cards.filter(taskIn).map((t) => t.id));
    const withCards = new Set(cards.filter((t) => ids.has(t.id)).map((t) => t.agentKey));
    return {
      agents: shownAgents.filter((a) => agentIn(a) || withCards.has(a.key)).map((a) => a.key),
      tasks: [...ids],
      needs: needsYou.filter((i) => ids.has(i.cardId)).length,
      review: toReview.filter((i) => ids.has(i.cardId)).length,
      moreNeeds: needsYou.filter((i) => !ids.has(i.cardId)).length,
    };
  };
  const scopes = {
    today: scope((t) => promptedIn(t.promptedAt, todayKeys), (a) => promptedIn(a.promptedAt, todayKeys)),
    week: scope((t) => promptedIn(t.promptedAt, week), (a) => promptedIn(a.promptedAt, week)),
    flagged: scope((t) => t.flagged || flaggedAgents.has(t.agentKey), (a) => a.flagged),
    all: scope((t) => t.flagged || t.column !== "done" || recent(t.doneAt || t.lastEventAt), () => true),
  };

  const counts = {
    // The two totals every page shows: Needs you (requests, each once) and To review (results).
    needs: needsYou.length,
    review: toReview.length,
    // Of To review, the results that ask you something (D2): counted apart, never an alert.
    asks: toReview.filter((i) => i.ask).length,
    working: cards.filter((t) => t.column === "working").length,
    queued: cards.filter((t) => t.column === "queued").length,
    tasksToday: agentList.filter((a) => a.visible).reduce((n, a) => n + a.tasksToday, 0),
    agents: visibleAgents.size,
  };
  // A check that nothing waiting is out of sight: every session waiting on the user has a task (Needs you lists it).
  const tasked = new Set(tasks.map((t) => t.sessionId));
  const waitingIds = allViews.filter(waits).map((v) => v.id);
  const reconcile = { waiting: waitingIds.length, notShown: waitingIds.filter((id) => !tasked.has(id)).length, keptOutside: keptWaiting.length };

  return {
    generatedAt: nowIso,
    today,
    agents: agentList,
    tasks: tasks.sort((a, b) => ms(b.lastEventAt || b.startsAt || b.createdAt) - ms(a.lastEventAt || a.startsAt || a.createdAt)),
    review: { items, oldestAt: oldest, reviewedToday, answeredLive, paceClearAt, routine },
    scopes,
    schedule,
    usage,
    counts,
    reconcile,
    atlasSends,
    // When a schedule started each session's latest turn (an automation's or a workflow run's), whatever its card:
    // a scheduled run an app restart cut off isn't restarted (its next run covers it). Not sent to the page.
    scheduledTurns,
  };
}

/** The current-task panel for a session task: steps, timing, results so far and the latest message. */
export function taskDetail(task, v, app) {
  if (!v) return null;
  let steps = null;
  if (v.todos?.items?.length) {
    steps = v.todos.items.map((t) => ({
      title: t.title,
      status: t.status === "done" ? "done" : t.status === "in_progress" ? "working" : t.status === "blocked" ? "blocked" : "pending",
      startedAt: v.todoTimes?.[t.id]?.startedAt ?? null,
      doneAt: v.todoTimes?.[t.id]?.doneAt ?? null,
    }));
  } else if (v.intents?.length) {
    steps = v.intents.map((x, i, all) => ({
      title: x.text,
      status: i === all.length - 1 && v.state === "working" ? "working" : "done",
      startedAt: x.at,
      doneAt: i < all.length - 1 ? all[i + 1].at : null,
    }));
  }
  const startedAt = task?.startedAt ?? null;
  let etaAt = null;
  if (v.todos?.total && v.todos.done > 0 && v.todos.done < v.todos.total && startedAt) {
    const per = (Date.now() - ms(startedAt)) / v.todos.done;
    etaAt = new Date(Date.now() + per * (v.todos.total - v.todos.done)).toISOString();
  }
  const result = resultOf(v, app);
  const handoff = (app?.results || []).find((r) => r.childSessionId === v.id && r.content && !NO_HANDOFF.test(r.content));
  return {
    sessionId: v.id,
    title: task?.title ?? v.title,
    state: v.state,
    live: !!v.live,
    steps,
    startedAt,
    etaAt,
    todo: v.todos?.total ? { done: v.todos.done, total: v.todos.total } : null,
    results: {
      files: v.files?.length ?? 0,
      prs: result?.prs?.length ?? 0,
      toolCalls: v.toolCalls ?? 0,
      tokens: (v.tokens?.input || 0) + (v.tokens?.output || 0),
    },
    recentFiles: (v.files || []).slice(-8).reverse(),
    prs: result?.prs ?? [],
    latest: v.lastAssistant?.text ? { text: v.lastAssistant.text, at: v.lastAssistant.at } : null,
    result: result ? { kind: result.kind, text: result.text, at: result.at, failed: result.failed } : null,
    handoff: handoff ? { text: handoff.content, at: handoff.createdAt } : null,
    pending: v.waiting || [],
    mode: v.mode,
    model: v.model,
    branch: v.branch,
    cwd: v.cwd,
  };
}
