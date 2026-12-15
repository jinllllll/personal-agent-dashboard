// Read-only enrichment from the Copilot app's own database (~/.copilot/data.db):
// titles, mode/model, token totals, and which Project coordinates which session.
// The schema is internal and changes between app versions, so every table and
// column is optional and the database is never written to.
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { promptHead } from "./reducer.mjs";

const DEFAULT_RECENT_MS = 24 * 3600_000;
// An app workflow whose prompt carries this marker and names a session is that session's wake-up alarm (Atlas's, when it
// names the planner session): the hub treats it and its runs as plumbing, not as an agent of its own.
export const WAKE_MARKER = "Agent Hub wake-up";
const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** The session ids a workflow prompt with the wake-up marker names (lowercase), or none. The prompt itself isn't kept. */
export function wakeTargets(prompt) {
  if (typeof prompt !== "string" || !prompt.toLowerCase().includes(WAKE_MARKER.toLowerCase())) return [];
  return [...new Set((prompt.match(UUID_G) || []).map((s) => s.toLowerCase()))];
}

export function emptyAppInfo() {
  return {
    ok: false,
    error: null,
    at: null,
    sessions: new Map(),
    // Whether the sessions table could be read, so a session missing from `sessions` is really gone.
    sessionsRead: false,
    coordinators: new Set(),
    coordinatorOf: new Map(),
    workspaceOf: new Map(),
    automations: [],
    workflows: [],
    workflowRuns: [],
    // Each workflow's latest run per trigger ("schedule", "catch_up", "manual"), over its whole history.
    workflowLastRuns: new Map(),
    // Each workflow's latest run of any kind, with its error: whether it's failing, or blocked on the user.
    workflowLatest: new Map(),
    // Each session automation's latest run (the app keeps one per automation), with its error.
    automationRuns: new Map(),
    // The runs of workflows with the wake-up marker, over their whole history (their sessions are plumbing).
    wakeRuns: [],
    results: [],
    prs: new Map(),
    account: null,
  };
}

const iso = (v) => (typeof v === "number" ? new Date(v).toISOString() : typeof v === "string" ? v : null);

export function readAppDb(dbPath, extraIds = [], recentMs = DEFAULT_RECENT_MS) {
  const out = emptyAppInfo();
  out.at = new Date().toISOString();
  if (!dbPath || !fs.existsSync(dbPath)) {
    out.error = "app database not found";
    return out;
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const columns = (table) => {
      try {
        return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
      } catch {
        return new Set();
      }
    };
    const all = (sql, ...params) => {
      try {
        return db.prepare(sql).all(...params);
      } catch {
        return [];
      }
    };

    if (columns("persistent_projects").has("session_id")) {
      for (const r of all("SELECT session_id FROM persistent_projects")) if (r.session_id) out.coordinators.add(r.session_id);
    }

    // Coordinator links, weakest source first so stronger ones overwrite.
    const cpl = columns("chat_parent_links");
    if (cpl.has("session_id") && (cpl.has("coordinating_creator_session_id") || cpl.has("parent_session_id"))) {
      const parent = cpl.has("coordinating_creator_session_id") && cpl.has("parent_session_id")
        ? "COALESCE(coordinating_creator_session_id, parent_session_id)"
        : cpl.has("coordinating_creator_session_id") ? "coordinating_creator_session_id" : "parent_session_id";
      for (const r of all(`SELECT session_id, ${parent} AS parent FROM chat_parent_links`)) {
        if (r.session_id && r.parent) out.coordinatorOf.set(r.session_id, r.parent);
      }
    }

    const wsCols = columns("workspaces");
    if (wsCols.has("session_id")) {
      const projectNames = new Map();
      const pj = columns("projects");
      if (pj.has("id") && pj.has("name")) for (const r of all("SELECT id, name FROM projects")) projectNames.set(r.id, r.name);
      const want = ["id", "session_id", "project_id", "name", "branch", "coordinating_creator_session_id", "archived_at"].filter((c) => wsCols.has(c));
      for (const r of all(`SELECT ${want.join(", ")} FROM workspaces WHERE session_id IS NOT NULL`)) {
        out.workspaceOf.set(r.session_id, {
          workspaceId: r.id ?? null,
          projectId: r.project_id ?? null,
          projectName: projectNames.get(r.project_id) ?? null,
          name: r.name ?? null,
          branch: r.branch ?? null,
          archived: !!r.archived_at,
        });
        if (r.coordinating_creator_session_id) out.coordinatorOf.set(r.session_id, r.coordinating_creator_session_id);
      }
    }

    const ppa = columns("persistent_project_assignments");
    if (ppa.has("child_session_id") && ppa.has("coordinator_session_id")) {
      for (const r of all("SELECT child_session_id, coordinator_session_id FROM persistent_project_assignments")) {
        if (r.child_session_id && r.coordinator_session_id) out.coordinatorOf.set(r.child_session_id, r.coordinator_session_id);
      }
    }

    const since = new Date(Date.now() - recentMs).toISOString();
    const pick = (table, wanted) => {
      const have = columns(table);
      return wanted.filter((c) => have.has(c));
    };

    // Recurring session automations: each wakes one existing session on a schedule. Their prompt is read only for its
    // start (promptHead), to tell its runs when another session delivers them.
    const autoCols = pick("session_automations", [
      "id", "name", "session_id", "owner_session_id", "interval", "every_minutes", "schedule_hour", "schedule_minute",
      "schedule_day", "cron_expression", "paused_at", "execution", "last_run_at", "next_run_at", "prompt",
    ]);
    if (autoCols.includes("id") && autoCols.includes("session_id")) {
      out.automations = all(`SELECT ${autoCols.join(", ")} FROM session_automations`).map((r) => ({
        id: r.id,
        name: r.name ?? null,
        sessionId: r.session_id,
        ownerSessionId: r.owner_session_id ?? null,
        interval: r.interval ?? null,
        everyMinutes: r.every_minutes ?? null,
        hour: r.schedule_hour ?? null,
        minute: r.schedule_minute ?? 0,
        day: r.schedule_day ?? null,
        cron: r.cron_expression ?? null,
        paused: !!r.paused_at,
        // "session" sends its prompt to the session; "coordinator_subagent" runs it as the session's sub-agent.
        execution: r.execution ?? null,
        lastRunAt: iso(r.last_run_at),
        nextRunAt: iso(r.next_run_at),
        promptHead: typeof r.prompt === "string" && r.prompt.trim() ? promptHead(r.prompt) : null,
      }));
    }

    // App-wide workflows: each run starts a new session. The prompt is read only to find the wake-up marker.
    const wfCols = pick("workflows", [
      "id", "name", "enabled", "interval", "schedule_hour", "schedule_minute", "schedule_day", "cron_expression",
      "mode", "project_id", "last_run_at", "next_run_at", "prompt",
    ]);
    if (wfCols.includes("id") && wfCols.includes("name")) {
      out.workflows = all(`SELECT ${wfCols.join(", ")} FROM workflows`).map((r) => ({
        id: r.id,
        name: r.name,
        enabled: r.enabled == null ? true : !!r.enabled,
        interval: r.interval ?? null,
        hour: r.schedule_hour ?? null,
        minute: r.schedule_minute ?? 0,
        day: r.schedule_day ?? null,
        cron: r.cron_expression ?? null,
        mode: r.mode ?? null,
        projectId: r.project_id ?? null,
        lastRunAt: iso(r.last_run_at),
        nextRunAt: iso(r.next_run_at),
        wakes: wakeTargets(r.prompt),
      }));
    }
    const runCols = pick("workflow_runs", ["id", "task_id", "status", "trigger", "session_id", "started_at", "completed_at", "error_message", "archived_at", "blocked_action_count"]);
    if (runCols.includes("task_id") && runCols.includes("session_id") && runCols.includes("started_at")) {
      out.workflowRuns = all(
        `SELECT ${runCols.join(", ")} FROM workflow_runs WHERE started_at >= ? ORDER BY started_at DESC LIMIT 500`,
        since,
      ).map((r) => ({
        id: r.id ?? null,
        workflowId: r.task_id,
        status: r.status ?? null,
        trigger: r.trigger ?? null,
        sessionId: r.session_id ?? null,
        startedAt: iso(r.started_at),
        completedAt: iso(r.completed_at),
        error: r.error_message ? String(r.error_message).slice(0, 1000) : null,
        archived: !!r.archived_at,
      }));
      const wakeIds = out.workflows.filter((w) => w.wakes.length).map((w) => w.id);
      if (wakeIds.length) {
        out.wakeRuns = all(
          `SELECT task_id, session_id, started_at FROM workflow_runs WHERE session_id IS NOT NULL AND task_id IN (${wakeIds.map(() => "?").join(",")}) ORDER BY started_at DESC LIMIT 2000`,
          ...wakeIds,
        ).map((r) => ({ workflowId: r.task_id, sessionId: r.session_id, startedAt: iso(r.started_at) }));
      }
    }
    if (runCols.includes("task_id") && runCols.includes("trigger") && runCols.includes("started_at")) {
      // SQLite takes the bare `status` from the row with the latest start.
      const status = runCols.includes("status") ? ", status" : "";
      for (const r of all(`SELECT task_id, trigger${status}, MAX(started_at) AS at FROM workflow_runs GROUP BY task_id, trigger`)) {
        if (!r.task_id || !r.trigger) continue;
        if (!out.workflowLastRuns.has(r.task_id)) out.workflowLastRuns.set(r.task_id, {});
        out.workflowLastRuns.get(r.task_id)[r.trigger] = { at: iso(r.at), status: r.status ?? null };
      }
    }
    if (runCols.includes("task_id") && runCols.includes("started_at")) {
      // The latest run of each workflow; SQLite takes the bare columns from that row.
      const extra = ["status", "trigger", "session_id", "completed_at", "error_message", "blocked_action_count"].filter((c) => runCols.includes(c));
      for (const r of all(`SELECT task_id, ${[...extra, "MAX(started_at) AS at"].join(", ")} FROM workflow_runs GROUP BY task_id`)) {
        if (!r.task_id) continue;
        out.workflowLatest.set(r.task_id, {
          status: r.status ?? null,
          trigger: r.trigger ?? null,
          sessionId: r.session_id ?? null,
          at: iso(r.at),
          completedAt: iso(r.completed_at),
          error: r.error_message ? String(r.error_message).slice(0, 1000) : null,
          blockedActions: Number(r.blocked_action_count) || 0,
        });
      }
    }
    // Session automations: the app keeps each one's latest run as JSON. Only its outcome is kept, never its result.
    const sarCols = pick("session_automation_runs", ["automation_id", "run_json"]);
    if (sarCols.length === 2) {
      for (const r of all("SELECT automation_id, run_json FROM session_automation_runs")) {
        let run = null;
        try {
          run = JSON.parse(r.run_json);
        } catch {}
        if (!r.automation_id || !run || typeof run !== "object") continue;
        const error = run.error == null ? null : typeof run.error === "string" ? run.error : run.error.message ?? JSON.stringify(run.error);
        out.automationRuns.set(r.automation_id, {
          status: typeof run.status === "string" ? run.status : null,
          at: iso(run.startedAt),
          completedAt: iso(run.completedAt),
          error: error ? String(error).slice(0, 1000) : null,
          blockedActions: 0,
        });
      }
    }

    // Handoffs that Project child sessions sent to their coordinator.
    const resCols = pick("persistent_project_results", ["id", "coordinator_session_id", "child_session_id", "purpose", "content", "created_at"]);
    if (resCols.includes("child_session_id") && resCols.includes("content") && resCols.includes("created_at")) {
      out.results = all(`SELECT ${resCols.join(", ")} FROM persistent_project_results ORDER BY rowid DESC LIMIT 300`)
        .map((r) => ({
          id: r.id ?? null,
          coordinatorSessionId: r.coordinator_session_id ?? null,
          childSessionId: r.child_session_id,
          purpose: r.purpose ?? null,
          content: typeof r.content === "string" ? r.content.slice(0, 8000) : null,
          createdAt: iso(r.created_at),
        }))
        .filter((r) => r.createdAt && r.createdAt >= since);
    }

    // Pull requests the app opened from a session's workspace, with their state as the app last saw it.
    const prCols = pick("workspaces", ["session_id", "created_pr_html_url", "created_pr_state", "created_pr_number", "created_pr_repo_full_name", "created_pr_merged_at", "updated_at"]);
    if (prCols.includes("session_id") && prCols.includes("created_pr_html_url")) {
      for (const r of all(`SELECT ${prCols.join(", ")} FROM workspaces WHERE created_pr_html_url IS NOT NULL AND session_id IS NOT NULL`)) {
        out.prs.set(r.session_id, {
          url: r.created_pr_html_url,
          state: r.created_pr_state ?? null,
          number: r.created_pr_number ?? null,
          repo: r.created_pr_repo_full_name ?? null,
          mergedAt: iso(r.created_pr_merged_at),
          mergeSeenAt: null,
        });
      }
      // The app's activity feed notes a merge before the workspace's PR state may show it: the latest per session.
      const act = pick("activity_items", ["session_id", "activity_type", "created_at"]);
      if (act.length === 3) {
        for (const r of all("SELECT session_id, MAX(created_at) AS at FROM activity_items WHERE activity_type = 'pr_merged' AND session_id IS NOT NULL GROUP BY session_id")) {
          const pr = out.prs.get(r.session_id);
          if (pr) pr.mergeSeenAt = iso(r.at);
        }
      }
    }

    // Display name only; credential columns are never selected.
    const accCols = pick("accounts", ["name", "login", "is_default"]);
    if (accCols.includes("name") || accCols.includes("login")) {
      const order = accCols.includes("is_default") ? " ORDER BY is_default DESC" : "";
      const row = all(`SELECT ${accCols.filter((c) => c !== "is_default").join(", ")} FROM accounts${order} LIMIT 1`)[0];
      if (row) out.account = { name: row.name ?? null, login: row.login ?? null };
    }

    const sc = columns("sessions");
    if (sc.has("id")) {
      const want = [
        "id", "title", "title_source", "session_type", "mode", "model", "is_running", "archived_at", "updated_at", "created_at",
        "total_input_tokens", "total_output_tokens", "context_current_tokens", "context_input_token_limit",
        "auto_approve", "permission_mode",
      ].filter((c) => sc.has(c));
      const select = `SELECT ${want.join(", ")} FROM sessions`;
      // A failed lookup (the app holding a lock, say) mustn't make sessions look deleted.
      let lookupFailed = false;
      const lookup = (sql, ...args) => {
        try {
          return db.prepare(sql).all(...args);
        } catch {
          lookupFailed = true;
          return [];
        }
      };
      const conditions = [];
      const params = [];
      if (sc.has("is_running")) conditions.push("is_running = 1");
      if (sc.has("updated_at")) {
        conditions.push("updated_at >= ?");
        params.push(new Date(Date.now() - recentMs).toISOString());
      }
      const rows = conditions.length ? lookup(`${select} WHERE ${conditions.join(" OR ")}`, ...params) : [];
      for (const r of rows) out.sessions.set(r.id, normalize(r));
      const more = new Set([...extraIds, ...out.coordinators]);
      for (const a of out.automations) more.add(a.sessionId);
      for (const r of out.workflowRuns) if (r.sessionId) more.add(r.sessionId);
      for (const r of out.results) more.add(r.childSessionId);
      for (const id of out.sessions.keys()) {
        const c = out.coordinatorOf.get(id);
        if (c) more.add(c);
      }
      const missing = [...more].filter((id) => typeof id === "string" && !out.sessions.has(id));
      for (let i = 0; i < missing.length; i += 300) {
        const chunk = missing.slice(i, i + 300);
        for (const r of lookup(`${select} WHERE id IN (${chunk.map(() => "?").join(",")})`, ...chunk)) out.sessions.set(r.id, normalize(r));
      }
      out.sessionsRead = !lookupFailed;
    }
    out.ok = true;
  } catch (err) {
    out.error = String(err?.message || err);
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return out;
}

function normalize(r) {
  return {
    id: r.id,
    title: r.title ?? null,
    // Who named it: "user" (renamed in the app), "agent" or "auto".
    titleSource: r.title_source ?? null,
    type: r.session_type ?? null,
    mode: r.mode ?? null,
    model: r.model ?? null,
    isRunning: r.is_running == null ? null : !!r.is_running,
    archived: !!r.archived_at,
    updatedAt: r.updated_at ?? null,
    createdAt: r.created_at ?? null,
    tokens: { input: r.total_input_tokens ?? null, output: r.total_output_tokens ?? null },
    context: { current: r.context_current_tokens ?? null, limit: r.context_input_token_limit ?? null },
    autoApprove: r.auto_approve == null ? null : !!r.auto_approve,
    permissionMode: r.permission_mode ?? null,
  };
}

// The kinds of session the app lists for the user: repository sessions, chats, Projects and folders. Workflow runs and
// headless CLI runs aren't among them.
const LISTED_TYPES = ["project", "general_chat", "agent", "workspace"];

/**
 * Finished sessions the user could archive (0.15, the weekly cleanup list), newest first: sessions the app lists for
 * them, not archived and not running, idle since `idleBefore`, that aren't a Project's member or a workflow run, have no
 * schedule attached and no open or draft PR, and (for a Project) no member still at work. Read-only; tables or columns
 * this app version lacks are skipped. Returns `[{ id, title, type, updatedAt }]`, or null when it can't read them.
 */
export function readCleanup(dbPath, { idleBefore, limit = 5000 } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const columns = (table) => {
      try {
        return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
      } catch {
        return new Set();
      }
    };
    const sc = columns("sessions");
    if (!["id", "updated_at", "archived_at", "session_type"].every((c) => sc.has(c))) return null;
    const since = new Date(idleBefore).toISOString();
    const params = [since];
    const where = ["s.archived_at IS NULL", "s.updated_at < ?", `s.session_type IN (${LISTED_TYPES.map((t) => `'${t}'`).join(", ")})`];
    const active = `(m.archived_at IS NULL AND (m.updated_at >= ?${sc.has("is_running") ? " OR m.is_running = 1" : ""}))`;
    if (sc.has("is_running")) where.push("(s.is_running IS NULL OR s.is_running = 0)");
    const cpl = columns("chat_parent_links");
    if (cpl.has("session_id")) {
      where.push("NOT EXISTS (SELECT 1 FROM chat_parent_links l WHERE l.session_id = s.id)");
      const parent = cpl.has("coordinating_creator_session_id") && cpl.has("parent_session_id") ? "COALESCE(l.coordinating_creator_session_id, l.parent_session_id)"
        : cpl.has("parent_session_id") ? "l.parent_session_id" : cpl.has("coordinating_creator_session_id") ? "l.coordinating_creator_session_id" : null;
      if (parent) {
        where.push(`NOT EXISTS (SELECT 1 FROM chat_parent_links l JOIN sessions m ON m.id = l.session_id WHERE ${parent} = s.id AND ${active})`);
        params.push(since);
      }
    }
    const ppa = columns("persistent_project_assignments");
    if (ppa.has("child_session_id") && ppa.has("coordinator_session_id")) {
      where.push("NOT EXISTS (SELECT 1 FROM persistent_project_assignments p WHERE p.child_session_id = s.id)");
      where.push(`NOT EXISTS (SELECT 1 FROM persistent_project_assignments p JOIN sessions m ON m.id = p.child_session_id WHERE p.coordinator_session_id = s.id AND ${active})`);
      params.push(since);
    }
    if (columns("workflow_runs").has("session_id")) where.push("NOT EXISTS (SELECT 1 FROM workflow_runs r WHERE r.session_id = s.id)");
    if (columns("session_automations").has("session_id")) where.push("NOT EXISTS (SELECT 1 FROM session_automations a WHERE a.session_id = s.id)");
    const ws = columns("workspaces");
    if (ws.has("session_id")) {
      if (ws.has("created_pr_state")) where.push("NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.session_id = s.id AND w.created_pr_state IN ('open', 'draft'))");
      if (ws.has("archived_at")) where.push("NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.session_id = s.id AND w.archived_at IS NOT NULL)");
      if (ws.has("coordinating_creator_session_id")) {
        where.push("NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.session_id = s.id AND w.coordinating_creator_session_id IS NOT NULL AND w.coordinating_creator_session_id <> s.id)");
      }
    }
    const title = sc.has("title") ? "s.title" : "NULL";
    const rows = db.prepare(`SELECT s.id, ${title} AS title, s.session_type AS type, s.updated_at FROM sessions s WHERE ${where.join(" AND ")} ORDER BY s.updated_at DESC LIMIT ?`)
      .all(...params, limit);
    return rows.map((r) => ({ id: r.id, title: r.title ?? null, type: r.type ?? null, updatedAt: iso(r.updated_at) }));
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/** Group a session under its Project coordinator, else its repository, else "Other". */
export function groupFor(id, app) {
  if (app.coordinators.has(id)) return { id, kind: "project", coordinatorId: id };
  const coordinator = app.coordinatorOf.get(id);
  if (coordinator && coordinator !== id) {
    return { id: coordinator, kind: app.coordinators.has(coordinator) ? "project" : "coordinator", coordinatorId: coordinator };
  }
  const ws = app.workspaceOf.get(id);
  if (ws?.projectId) return { id: `repo:${ws.projectId}`, kind: "repo", label: ws.projectName || "Repository" };
  return { id: "other", kind: "other", label: "Other sessions" };
}
