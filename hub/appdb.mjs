// Read-only enrichment from the Copilot app's own database (~/.copilot/data.db):
// titles, mode/model, token totals, and which Project coordinates which session.
// The schema is internal and changes between app versions, so every table and
// column is optional and the database is never written to.
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_RECENT_MS = 24 * 3600_000;

export function emptyAppInfo() {
  return {
    ok: false,
    error: null,
    at: null,
    sessions: new Map(),
    coordinators: new Set(),
    coordinatorOf: new Map(),
    workspaceOf: new Map(),
  };
}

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

    const sc = columns("sessions");
    if (sc.has("id")) {
      const want = [
        "id", "title", "session_type", "mode", "model", "is_running", "archived_at", "updated_at", "created_at",
        "total_input_tokens", "total_output_tokens", "context_current_tokens", "context_input_token_limit",
      ].filter((c) => sc.has(c));
      const select = `SELECT ${want.join(", ")} FROM sessions`;
      const conditions = [];
      const params = [];
      if (sc.has("is_running")) conditions.push("is_running = 1");
      if (sc.has("updated_at")) {
        conditions.push("updated_at >= ?");
        params.push(new Date(Date.now() - recentMs).toISOString());
      }
      const rows = conditions.length ? all(`${select} WHERE ${conditions.join(" OR ")}`, ...params) : [];
      for (const r of rows) out.sessions.set(r.id, normalize(r));
      const more = new Set([...extraIds, ...out.coordinators]);
      for (const id of out.sessions.keys()) {
        const c = out.coordinatorOf.get(id);
        if (c) more.add(c);
      }
      const missing = [...more].filter((id) => typeof id === "string" && !out.sessions.has(id));
      for (let i = 0; i < missing.length; i += 300) {
        const chunk = missing.slice(i, i + 300);
        for (const r of all(`${select} WHERE id IN (${chunk.map(() => "?").join(",")})`, ...chunk)) out.sessions.set(r.id, normalize(r));
      }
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
    type: r.session_type ?? null,
    mode: r.mode ?? null,
    model: r.model ?? null,
    isRunning: r.is_running == null ? null : !!r.is_running,
    archived: !!r.archived_at,
    updatedAt: r.updated_at ?? null,
    createdAt: r.created_at ?? null,
    tokens: { input: r.total_input_tokens ?? null, output: r.total_output_tokens ?? null },
    context: { current: r.context_current_tokens ?? null, limit: r.context_input_token_limit ?? null },
  };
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
