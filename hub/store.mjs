import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { newSessionState, restoreState, applyEvent, activityLine } from "./reducer.mjs";

// hub.db's schema version (PRAGMA user_version). Raise it with every change to the tables here or in planner.mjs; an
// existing hub.db from before is copied to backups/ first. 0 is every hub.db before Agent Hub 0.8; 2 adds signed-in
// browsers and used sign-in links (0.10); 3 adds Atlas's jury: what it judged, its votes and what you chose (0.15); 4
// adds your marks on people's requests (0.18).
export const SCHEMA_VERSION = 4;
// The jury's items (and their votes) are kept this long, for the report card.
const JURY_KEEP_MS = 120 * 24 * 3600_000;

/** "20261207-091500" in local time, for backup names. */
function stamp(t = Date.now()) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * A consistent copy of an open database (SQLite's "vacuum into", safe in WAL mode) at backups/hub-v<from>-<stamp>.db next to it.
 * Returns the copy's path. Throws when it can't be written: then nothing is migrated.
 */
export function backupDatabase(db, dbPath, from) {
  const dir = path.join(path.dirname(dbPath), "backups");
  fs.mkdirSync(dir, { recursive: true });
  let file = path.join(dir, `hub-v${from}-${stamp()}.db`);
  for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `hub-v${from}-${stamp()}-${i}.db`);
  db.exec(`vacuum into '${file.replace(/'/g, "''")}'`);
  return file;
}

export const LIVE_MS = 90_000;
const SEEN_LIMIT = 4000;
const ACTIVITY_KEEP = 300;
const PROMPT_TTL_MS = 24 * 3600_000;
const ABORT_TTL_MS = 60_000;
// An answer is only meaningful while its question is still open.
const ANSWER_TTL_MS = 10 * 60_000;
// A scheduled trigger for Atlas that nobody picked up soon is dropped: the schedule never builds a backlog.
const TRIGGER_TTL_MS = 10 * 60_000;
const TRIGGER_OPEN_MS = 30 * 60_000;
const CLAIM_TIMEOUT_MS = 60_000;
const OPEN = new Set(["claimed", "accepted", "unconfirmed"]);

const parse = (json, fallback) => {
  try {
    return json ? JSON.parse(json) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * Hub state: session records (in memory, write-behind to SQLite), the activity
 * log and the outbox of dashboard -> session messages.
 *
 * Outbox lifecycle (at-most-once, never retried automatically):
 *   pending -> claimed (sidecar took it) -> accepted (session.send resolved)
 *           -> delivered (matching user.message seen, or abort done)
 *   pending -> cancelled | expired;  claimed/accepted -> failed;
 *   claimed with no ack for 60s -> unconfirmed (user may resend manually)
 */
export class Store {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
    // busy_timeout first: a second hub starting at the same moment must wait for the lock, not crash on it.
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    // An existing hub.db at an older schema version is backed up before any table changes (here or in the planner).
    const from = Number(this.db.prepare("PRAGMA user_version").get()?.user_version) || 0;
    const existing = this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n > 0;
    this.schema = { from, to: SCHEMA_VERSION, backup: null };
    if (existing && from < SCHEMA_VERSION) {
      try {
        this.schema.backup = backupDatabase(this.db, dbPath, from);
      } catch (err) {
        this.db.close();
        throw new Error(`hub.db needs an update (schema ${from} to ${SCHEMA_VERSION}), but its backup couldn't be written, so nothing was changed: ${err?.message || err}`);
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        sidecar_json TEXT,
        source TEXT,
        flags_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activity (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        type TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS activity_by_session ON activity(session_id, seq);
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT,
        mode TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        claimed_by TEXT,
        sent_message_id TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS outbox_by_session ON outbox(session_id, status);
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS item_overrides (
        key TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reviews (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_key TEXT,
        title TEXT,
        kind TEXT,
        resolution TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS browser_sessions (
        hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        agent TEXT
      );
      CREATE TABLE IF NOT EXISTS signin_used (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jury_items (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        left_at INTEGER,
        settled_at INTEGER,
        outcome_json TEXT,
        kind TEXT,
        act_json TEXT
      );
      CREATE INDEX IF NOT EXISTS jury_items_by_settled ON jury_items(settled_at);
      CREATE TABLE IF NOT EXISTS jury_votes (
        item_id TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        at INTEGER NOT NULL,
        option TEXT NOT NULL,
        kind TEXT,
        reason TEXT,
        PRIMARY KEY (item_id, reviewer)
      );
      CREATE TABLE IF NOT EXISTS request_marks (
        id TEXT PRIMARY KEY,
        marked_at INTEGER NOT NULL,
        request_at TEXT,
        source TEXT,
        seen_at INTEGER
      );
    `);
    // Columns added after v0.2; ALTER is a no-op error when they already exist.
    for (const sql of ["ALTER TABLE activity ADD COLUMN kind TEXT", "ALTER TABLE outbox ADD COLUMN ref TEXT"]) {
      try {
        this.db.exec(sql);
      } catch {}
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS outbox_by_ref ON outbox(session_id, ref)");
    this.q = {
      allSessions: this.db.prepare("SELECT * FROM sessions"),
      upsertSession: this.db.prepare(`
        INSERT INTO sessions (id, state_json, sidecar_json, source, flags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json, sidecar_json = excluded.sidecar_json,
          source = excluded.source, flags_json = excluded.flags_json, updated_at = excluded.updated_at`),
      insertActivity: this.db.prepare("INSERT INTO activity (session_id, ts, type, text, kind) VALUES (?, ?, ?, ?, ?)"),
      activity: this.db.prepare("SELECT session_id, ts, type, text, kind FROM activity WHERE session_id = ? ORDER BY seq DESC LIMIT ?"),
      pruneActivity: this.db.prepare(`
        DELETE FROM activity WHERE seq IN (
          SELECT seq FROM (SELECT seq, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY seq DESC) AS rn FROM activity)
          WHERE rn > ?)`),
      insertMsg: this.db.prepare(
        "INSERT INTO outbox (id, session_id, kind, text, mode, status, created_at, updated_at, ref) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)"),
      openAnswer: this.db.prepare(
        "SELECT * FROM outbox WHERE session_id = ? AND kind = 'answer' AND ref = ? AND status IN ('pending', 'claimed', 'accepted', 'delivered', 'unconfirmed') LIMIT 1"),
      pendingPrompts: this.db.prepare(
        "SELECT id, session_id, text, created_at FROM outbox WHERE kind = 'prompt' AND status = 'pending' ORDER BY created_at LIMIT 100"),
      expireAnswers: this.db.prepare(
        "UPDATE outbox SET status = 'expired', updated_at = ? WHERE status = 'pending' AND kind = 'answer' AND created_at < ? RETURNING session_id"),
      insertReview: this.db.prepare("INSERT INTO reviews (ts, task_id, agent_key, title, kind, resolution) VALUES (?, ?, ?, ?, ?, ?)"),
      reviewsSince: this.db.prepare("SELECT ts, task_id, agent_key, title, kind, resolution FROM reviews WHERE ts >= ? ORDER BY seq DESC LIMIT 200"),
      pruneReviews: this.db.prepare("DELETE FROM reviews WHERE ts < ?"),
      getMsg: this.db.prepare("SELECT * FROM outbox WHERE id = ?"),
      claim: this.db.prepare(
        "UPDATE outbox SET status = 'claimed', claimed_by = ?, updated_at = ? WHERE session_id = ? AND status = 'pending' RETURNING *"),
      setStatus: this.db.prepare(
        "UPDATE outbox SET status = ?, updated_at = ?, sent_message_id = COALESCE(?, sent_message_id), error = COALESCE(?, error) WHERE id = ?"),
      openBySentId: this.db.prepare(
        "SELECT id FROM outbox WHERE session_id = ? AND sent_message_id = ? AND status IN ('claimed', 'accepted', 'unconfirmed')"),
      recentMsgs: this.db.prepare("SELECT * FROM outbox WHERE session_id = ? ORDER BY created_at DESC LIMIT ?"),
      expirePrompts: this.db.prepare(
        "UPDATE outbox SET status = 'expired', updated_at = ? WHERE status = 'pending' AND kind = 'prompt' AND created_at < ? RETURNING session_id"),
      expireAborts: this.db.prepare(
        "UPDATE outbox SET status = 'expired', updated_at = ? WHERE status = 'pending' AND kind = 'abort' AND created_at < ? RETURNING session_id"),
      expireTriggers: this.db.prepare(
        "UPDATE outbox SET status = 'expired', updated_at = ? WHERE status = 'pending' AND kind = 'trigger' AND created_at < ? RETURNING session_id"),
      lastTrigger: this.db.prepare(
        "SELECT * FROM outbox WHERE session_id = ? AND kind = 'trigger' AND created_at > ? ORDER BY created_at DESC LIMIT 1"),
      staleClaims: this.db.prepare(`
        UPDATE outbox SET status = 'unconfirmed', updated_at = ?,
          error = 'sidecar claimed the message but never confirmed it; not retried automatically'
        WHERE status = 'claimed' AND updated_at < ? RETURNING session_id`),
      openPromptLike: this.db.prepare(
        "SELECT * FROM outbox WHERE session_id = ? AND kind = 'prompt' AND text = ? AND status IN ('pending', 'claimed', 'accepted') AND created_at > ? ORDER BY created_at DESC LIMIT 1"),
      setSetting: this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
      deleteSetting: this.db.prepare("DELETE FROM settings WHERE key = ?"),
      setOverride: this.db.prepare(
        "INSERT INTO item_overrides (key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at"),
      deleteOverride: this.db.prepare("DELETE FROM item_overrides WHERE key = ?"),
      addBrowser: this.db.prepare("INSERT INTO browser_sessions (hash, created_at, last_seen, agent) VALUES (?, ?, ?, ?)"),
      seeBrowser: this.db.prepare("UPDATE browser_sessions SET last_seen = ? WHERE hash = ?"),
      dropBrowser: this.db.prepare("DELETE FROM browser_sessions WHERE hash = ?"),
      useSignIn: this.db.prepare("INSERT OR IGNORE INTO signin_used (nonce, expires_at) VALUES (?, ?)"),
      pruneSignIns: this.db.prepare("DELETE FROM signin_used WHERE expires_at < ?"),
      juryAdd: this.db.prepare("INSERT OR IGNORE INTO jury_items (id, created_at, data_json) VALUES (?, ?, ?)"),
      juryGet: this.db.prepare("SELECT * FROM jury_items WHERE id = ?"),
      juryOpen: this.db.prepare("SELECT * FROM jury_items WHERE settled_at IS NULL ORDER BY created_at LIMIT 500"),
      jurySettled: this.db.prepare("SELECT * FROM jury_items WHERE settled_at IS NOT NULL AND settled_at >= ? ORDER BY settled_at"),
      juryUpdate: this.db.prepare("UPDATE jury_items SET left_at = ?, settled_at = ?, outcome_json = ?, kind = ?, act_json = ? WHERE id = ?"),
      juryVote: this.db.prepare("INSERT OR IGNORE INTO jury_votes (item_id, reviewer, at, option, kind, reason) VALUES (?, ?, ?, ?, ?, ?)"),
      juryVotes: this.db.prepare("SELECT reviewer, at, option, kind, reason FROM jury_votes WHERE item_id = ? ORDER BY at, reviewer"),
      juryVotesSince: this.db.prepare(
        "SELECT v.item_id, v.reviewer, v.at, v.option, v.kind, v.reason FROM jury_votes v JOIN jury_items i ON i.id = v.item_id WHERE i.created_at >= ? ORDER BY v.at, v.reviewer"),
      juryPruneVotes: this.db.prepare("DELETE FROM jury_votes WHERE item_id IN (SELECT id FROM jury_items WHERE created_at < ?)"),
      juryPrune: this.db.prepare("DELETE FROM jury_items WHERE created_at < ?"),
      markRequest: this.db.prepare(
        "INSERT INTO request_marks (id, marked_at, request_at, source, seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET marked_at = excluded.marked_at, request_at = excluded.request_at, source = excluded.source, seen_at = excluded.seen_at"),
      unmarkRequest: this.db.prepare("DELETE FROM request_marks WHERE id = ?"),
      seeRequestMark: this.db.prepare("UPDATE request_marks SET seen_at = ? WHERE id = ?"),
    };
    // Your marks on people's requests (0.18), by request id: done in the dashboard, whatever the Secretary's feed says.
    this.requestMarksMap = new Map(this.db.prepare("SELECT id, marked_at, request_at, source, seen_at FROM request_marks").all()
      .map((r) => [r.id, { id: r.id, markedAt: r.marked_at, requestAt: r.request_at ?? null, source: r.source ?? null, seenAt: r.seen_at ?? r.marked_at }]));
    // Signed-in browsers, by the hash of their cookie (the cookie itself is never stored).
    this.browsers = new Map(this.db.prepare("SELECT hash, created_at, last_seen, agent FROM browser_sessions").all()
      .map((r) => [r.hash, { hash: r.hash, createdAt: r.created_at, lastSeen: r.last_seen, savedAt: r.last_seen, agent: r.agent ?? null }]));
    this.settings = new Map(this.db.prepare("SELECT key, value FROM settings").all().map((r) => [r.key, parse(r.value, null)]));
    this.overrides = Object.fromEntries(this.db.prepare("SELECT key, json FROM item_overrides").all().map((r) => [r.key, parse(r.json, {})]));
    // v0.4: flags replace pins. A pinned agent becomes a flagged one, once.
    for (const [key, o] of Object.entries(this.overrides)) {
      if ("pinned" in o) this.setOverride(key, { pinned: null, ...(o.pinned ? { flagged: true } : {}) });
    }
    this.sessions = new Map();
    this.dirty = new Set();
    this.listeners = new Set();
    this.waiters = new Map();
    for (const row of this.q.allSessions.all()) {
      const rec = this._newRecord(row.id, restoreState(row.id, parse(row.state_json, {})));
      rec.sidecar = parse(row.sidecar_json, null);
      rec.source = row.source ?? null;
      rec.flags = parse(row.flags_json, {}) || {};
      this.sessions.set(row.id, rec);
    }
  }

  _newRecord(id, state) {
    return { state, sidecar: null, source: null, flags: {}, seen: new Set(), seenQueue: [], recentUserIds: [], pollsOpen: 0 };
  }

  onChange(fn) {
    this.listeners.add(fn);
  }

  _emit(id) {
    this.dirty.add(id);
    for (const fn of this.listeners) fn(id);
  }

  ensure(id) {
    let rec = this.sessions.get(id);
    if (!rec) {
      rec = this._newRecord(id, newSessionState(id));
      this.sessions.set(id, rec);
      this.dirty.add(id);
    }
    return rec;
  }

  isLive(rec, now = Date.now()) {
    return !!rec?.sidecar && (rec.pollsOpen > 0 || now - (rec.sidecar.lastSeen || 0) < LIVE_MS);
  }

  touchSidecar(id, info = {}) {
    const rec = this.ensure(id);
    const wasLive = this.isLive(rec);
    const next = { ...(rec.sidecar || {}), lastSeen: Date.now() };
    if (Number.isInteger(info?.pid)) next.pid = info.pid;
    // The runtime process that loaded the sidecar (reported since 0.3.1).
    if (Number.isInteger(info?.ppid) && info.ppid > 4) {
      next.ppid = info.ppid;
      next.ppidSeen = next.lastSeen;
    }
    if (typeof info?.version === "string") next.version = info.version.slice(0, 20);
    if (typeof info?.startedAt === "string") next.startedAt = info.startedAt.slice(0, 40);
    rec.sidecar = next;
    rec.source = "sidecar";
    this.dirty.add(id);
    if (!wasLive) this._emit(id);
  }

  /**
   * Remembers that a runtime process of this session exited. A process seen dead never comes back, so if Windows
   * later reuses its pid, the session's old lock file or sidecar must not make it look alive again.
   */
  noteDeadRuntime(id, pid) {
    const rec = this.sessions.get(id);
    if (!rec || !Number.isInteger(pid)) return;
    const dead = (rec.flags.deadRuntimes ??= {});
    if (dead[pid]) return;
    dead[pid] = new Date().toISOString();
    const keys = Object.keys(dead);
    if (keys.length > 20) delete dead[keys[0]];
    this.dirty.add(id);
  }

  /** Let a sidecar that vanished go stale after `graceMs` unless it reconnects first. */
  markSidecarLost(id, graceMs) {
    const rec = this.sessions.get(id);
    if (!rec?.sidecar) return;
    rec.sidecar.lastSeen = Math.min(rec.sidecar.lastSeen || 0, Date.now() - LIVE_MS + graceMs);
    this.dirty.add(id);
  }

  /** Applies a batch of events from the sidecar ("sidecar") or the events.jsonl backfill ("tail"). */
  ingest(id, events, source) {
    const rec = this.ensure(id);
    let changed = false;
    for (const ev of events) {
      if (!ev || typeof ev !== "object" || typeof ev.type !== "string") continue;
      if (typeof ev.id === "string") {
        if (rec.seen.has(ev.id)) continue;
        rec.seen.add(ev.id);
        rec.seenQueue.push(ev.id);
        if (rec.seenQueue.length > SEEN_LIMIT) rec.seen.delete(rec.seenQueue.shift());
      }
      // The log only replays history: skip anything we already applied (an equal timestamp is the event we last
      // applied). A state saved before 0.9 has no appliedAt; its lastEventAt was the same mark then.
      const applied = rec.state.appliedAt || rec.state.lastEventAt;
      if (source === "tail" && applied && typeof ev.timestamp === "string" && ev.timestamp <= applied) continue;
      if (applyEvent(rec.state, ev)) changed = true;
      const line = activityLine(ev);
      if (line) {
        this.q.insertActivity.run(id, typeof ev.timestamp === "string" ? ev.timestamp : new Date().toISOString(), ev.type, line.text, line.kind);
        changed = true;
      }
      const messageId = ev.type === "user.message" && !ev.agentId ? ev.data?.messageId : null;
      if (typeof messageId === "string") {
        rec.recentUserIds.push(messageId);
        if (rec.recentUserIds.length > 50) rec.recentUserIds.shift();
        if (this._markDelivered(id, messageId)) changed = true;
      }
    }
    if (source === "tail" && rec.source !== "sidecar") rec.source = "tail";
    if (changed) this._emit(id);
    return changed;
  }

  _markDelivered(sessionId, messageId) {
    const rows = this.q.openBySentId.all(sessionId, messageId);
    for (const r of rows) this.q.setStatus.run("delivered", Date.now(), null, null, r.id);
    return rows.length > 0;
  }

  activity(id, limit = 50) {
    return this.q.activity.all(id, Math.max(1, Math.min(limit, 300)));
  }

  /** Recent activity across several sessions (an agent's feed), newest first. */
  activityFor(ids, limit = 60) {
    const list = [...new Set(ids)].slice(0, 200);
    if (!list.length) return [];
    const sql = `SELECT session_id, ts, type, text, kind FROM activity WHERE session_id IN (${list.map(() => "?").join(",")}) ORDER BY ts DESC, seq DESC LIMIT ?`;
    return this.db.prepare(sql).all(...list, Math.max(1, Math.min(limit, 300)));
  }

  createMessage(sessionId, kind, text, mode, ref = null) {
    const id = crypto.randomUUID();
    const now = Date.now();
    this.q.insertMsg.run(id, sessionId, kind, text ?? null, mode ?? null, now, now, ref);
    const rec = this.ensure(sessionId);
    // A prompt sent from the dashboard is the user prompting this session, even before it's delivered.
    if (kind === "prompt") rec.flags.dashboardPromptAt = new Date(now).toISOString();
    this._emit(sessionId);
    this._wake(sessionId);
    return this.messageView(this.q.getMsg.get(id));
  }

  /**
   * Merges a full events.jsonl scan (tail.mjs scanPrompts) into a session's prompt record. The scan saw the session's
   * first message, so its view of that wins; the latest prompt is whichever is newer, since events may have arrived
   * while it ran.
   */
  applyPromptScan(id, scan) {
    const rec = this.ensure(id);
    const p = (rec.state.prompts ??= { seen: 0, first: null, firstAutopilot: false, last: null, scanned: false });
    if (scan?.seen) {
      p.first = scan.first;
      p.firstAutopilot = !!scan.firstAutopilot;
      p.seen = Math.max(p.seen || 0, scan.seen);
    }
    if (scan?.last && (!p.last || scan.last > p.last)) p.last = scan.last;
    if (scan?.client && !rec.state.meta.client) rec.state.meta.client = scan.client;
    p.scanned = true;
    this._emit(id);
  }

  /** The dashboard answer already sent (or in flight) for a pending request, if any. */
  answerFor(sessionId, requestId) {
    return this.messageView(this.q.openAnswer.get(sessionId, requestId));
  }

  pendingPrompts() {
    return this.q.pendingPrompts.all().map((r) => ({ id: r.id, sessionId: r.session_id, text: r.text, createdAt: r.created_at }));
  }

  logReview({ taskId, agentKey = null, title = null, kind = null, resolution }) {
    this.q.insertReview.run(new Date().toISOString(), String(taskId).slice(0, 200), agentKey, title ? String(title).slice(0, 200) : null, kind, String(resolution).slice(0, 80));
    this.reviewsChanged = true;
  }

  reviewsSince(iso) {
    return this.q.reviewsSince.all(iso).map((r) => ({ ts: r.ts, taskId: r.task_id, agentKey: r.agent_key, title: r.title, kind: r.kind, resolution: r.resolution }));
  }

  claim(sessionId, claimant) {
    const rows = this.q.claim.all(claimant, Date.now(), sessionId);
    if (!rows.length) return [];
    this._emit(sessionId);
    return rows
      .sort((a, b) => a.created_at - b.created_at)
      .map((r) => ({ id: r.id, sessionId: r.session_id, kind: r.kind, text: r.text, mode: r.mode, createdAt: r.created_at }));
  }

  ack(id, body = {}) {
    const m = this.q.getMsg.get(id);
    if (!m) return null;
    const now = Date.now();
    const sentId = typeof body.sentMessageId === "string" ? body.sentMessageId.slice(0, 200) : null;
    const error = typeof body.error === "string" ? body.error.slice(0, 500) : null;
    if (body.phase === "accepted" && (m.status === "claimed" || m.status === "unconfirmed")) {
      const alreadySeen = sentId && this.sessions.get(m.session_id)?.recentUserIds.includes(sentId);
      this.q.setStatus.run(alreadySeen ? "delivered" : "accepted", now, sentId, null, id);
    } else if (body.phase === "delivered" && OPEN.has(m.status)) {
      this.q.setStatus.run("delivered", now, sentId, null, id);
    } else if (body.phase === "failed" && OPEN.has(m.status)) {
      this.q.setStatus.run("failed", now, null, error || "failed", id);
    } else {
      return this.messageView(m);
    }
    this._emit(m.session_id);
    return this.messageView(this.q.getMsg.get(id));
  }

  cancel(id) {
    const m = this.q.getMsg.get(id);
    if (!m) return null;
    if (m.status !== "pending") return { conflict: true, message: this.messageView(m) };
    this.q.setStatus.run("cancelled", Date.now(), null, null, id);
    this._emit(m.session_id);
    return { message: this.messageView(this.q.getMsg.get(id)) };
  }

  recentMessages(sessionId, limit = 5) {
    return this.q.recentMsgs.all(sessionId, limit).map((r) => this.messageView(r));
  }

  /** An identical prompt still in flight to this session (used to de-duplicate curator refreshes). */
  openPrompt(sessionId, text, withinMs) {
    return this.messageView(this.q.openPromptLike.get(sessionId, text, Date.now() - withinMs));
  }

  /** The newest trigger to this session in the last half hour, whatever became of it (Atlas gets one at a time). */
  lastTrigger(sessionId) {
    return this.messageView(this.q.lastTrigger.get(sessionId, Date.now() - TRIGGER_OPEN_MS));
  }

  getSetting(key, fallback = null) {
    return this.settings.has(key) ? this.settings.get(key) : fallback;
  }

  setSetting(key, value) {
    if (value === null || value === undefined) {
      this.settings.delete(key);
      this.q.deleteSetting.run(key);
    } else {
      this.settings.set(key, value);
      this.q.setSetting.run(key, JSON.stringify(value));
    }
  }

  // ----- your marks on people's requests (0.18) -----

  /** id -> { id, markedAt, requestAt, source, seenAt }: requests you marked done in the dashboard. */
  requestMarks() {
    return this.requestMarksMap;
  }

  markRequest(id, { markedAt = Date.now(), requestAt = null, source = null, seenAt = markedAt } = {}) {
    const m = { id, markedAt, requestAt, source, seenAt };
    this.q.markRequest.run(id, markedAt, requestAt, source, seenAt);
    this.requestMarksMap.set(id, m);
    return m;
  }

  /** Notes that these marked requests are still in the queue; written at most hourly, as it only times the prune. */
  seeRequestMarks(ids, now = Date.now()) {
    for (const id of ids) {
      const m = this.requestMarksMap.get(id);
      if (!m || now - m.seenAt < 3600_000) continue;
      m.seenAt = now;
      this.q.seeRequestMark.run(now, id);
    }
  }

  /** Drops these marks; returns how many there were. */
  unmarkRequests(ids) {
    let n = 0;
    for (const id of ids) {
      if (!this.requestMarksMap.delete(id)) continue;
      this.q.unmarkRequest.run(id);
      n += 1;
    }
    return n;
  }

  // ----- signed-in browsers -----

  addBrowser(hash, agent = null, now = Date.now()) {
    const b = { hash, createdAt: now, lastSeen: now, savedAt: now, agent: agent ? String(agent).slice(0, 300) : null };
    this.q.addBrowser.run(hash, now, now, b.agent);
    this.browsers.set(hash, b);
    return b;
  }

  /** The signed-in browser with this cookie hash, or null once it's been idle too long. Notes that it's back. */
  browser(hash, idleMs, now = Date.now()) {
    const b = this.browsers.get(hash);
    if (!b) return null;
    if (now - b.lastSeen > idleMs) {
      this.dropBrowser(hash);
      return null;
    }
    b.lastSeen = now;
    // Saved at most every 10 minutes.
    if (now - b.savedAt > 10 * 60_000) {
      this.q.seeBrowser.run(now, hash);
      b.savedAt = now;
    }
    return b;
  }

  /** Signs out the browsers that haven't been back for `idleMs`; returns how many. */
  pruneBrowsers(idleMs, now = Date.now()) {
    let n = 0;
    for (const b of [...this.browsers.values()]) {
      if (now - b.lastSeen <= idleMs) continue;
      this.dropBrowser(b.hash);
      n += 1;
    }
    return n;
  }

  dropBrowser(hash) {
    this.browsers.delete(hash);
    this.q.dropBrowser.run(hash);
  }

  /** Signs out every browser but `keep`; returns how many. */
  dropBrowsersExcept(keep) {
    let n = 0;
    for (const hash of [...this.browsers.keys()]) {
      if (hash === keep) continue;
      this.dropBrowser(hash);
      n += 1;
    }
    return n;
  }

  /** Marks a sign-in link used. False if it already was. */
  useSignIn(nonce, expiresAt, now = Date.now()) {
    this.q.pruneSignIns.run(now);
    return this.q.useSignIn.run(nonce, expiresAt).changes === 1;
  }

  /**
   * Merges validated fields into the user's override for a key ("agent:<key>" or "task:<id>").
   * A null value deletes the field; `{ reset: true }` clears the whole override.
   */
  setOverride(key, patch = {}) {
    const next = patch.reset === true ? {} : { ...(this.overrides[key] || {}) };
    if (patch.reset !== true) {
      for (const [field, value] of Object.entries(patch)) {
        if (field === "reset" || value === undefined) continue;
        if (value === null || value === false || value === "") delete next[field];
        else next[field] = value;
      }
    }
    if (Object.keys(next).length) {
      this.overrides[key] = next;
      this.q.setOverride.run(key, JSON.stringify(next), Date.now());
    } else {
      delete this.overrides[key];
      this.q.deleteOverride.run(key);
    }
    this.overridesChanged = true;
    return next;
  }

  messageView(r) {
    return r && {
      id: r.id,
      sessionId: r.session_id,
      kind: r.kind,
      text: r.text,
      mode: r.mode,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      error: r.error ?? null,
      ref: r.ref ?? null,
      sentMessageId: r.sent_message_id ?? null,
    };
  }

  getMessage(id) {
    return this.messageView(this.q.getMsg.get(id));
  }

  addWaiter(sessionId, fn) {
    let set = this.waiters.get(sessionId);
    if (!set) this.waiters.set(sessionId, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size) this.waiters.delete(sessionId);
    };
  }

  _wake(sessionId) {
    const set = this.waiters.get(sessionId);
    if (set) for (const fn of [...set]) fn();
  }

  setFlags(id, body = {}) {
    const rec = this.ensure(id);
    if (body.ack === true) rec.flags.ackAt = new Date().toISOString();
    if (typeof body.pinned === "boolean") rec.flags.pinned = body.pinned;
    if (body.snoozeMinutes === null || body.snoozeMinutes === 0) delete rec.flags.snoozeUntil;
    else if (Number.isFinite(body.snoozeMinutes) && body.snoozeMinutes > 0) {
      rec.flags.snoozeUntil = new Date(Date.now() + Math.min(body.snoozeMinutes, 7 * 24 * 60) * 60_000).toISOString();
    }
    this._emit(id);
    return rec.flags;
  }

  /** Time-based outbox transitions. */
  sweep(now = Date.now()) {
    const touched = new Set();
    for (const r of this.q.expirePrompts.all(now, now - PROMPT_TTL_MS)) touched.add(r.session_id);
    for (const r of this.q.expireAborts.all(now, now - ABORT_TTL_MS)) touched.add(r.session_id);
    for (const r of this.q.expireTriggers.all(now, now - TRIGGER_TTL_MS)) touched.add(r.session_id);
    for (const r of this.q.expireAnswers.all(now, now - ANSWER_TTL_MS)) touched.add(r.session_id);
    for (const r of this.q.staleClaims.all(now, now - CLAIM_TIMEOUT_MS)) touched.add(r.session_id);
    for (const id of touched) this._emit(id);
  }

  persist() {
    if (!this.dirty.size) return;
    const ids = [...this.dirty];
    this.dirty.clear();
    this.db.exec("BEGIN");
    try {
      for (const id of ids) {
        const rec = this.sessions.get(id);
        if (!rec) continue;
        this.q.upsertSession.run(
          id,
          JSON.stringify(rec.state),
          rec.sidecar ? JSON.stringify(rec.sidecar) : null,
          rec.source,
          JSON.stringify(rec.flags || {}),
          Date.now(),
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      for (const id of ids) this.dirty.add(id);
      throw err;
    }
  }

  pruneActivity() {
    this.q.pruneActivity.run(ACTIVITY_KEEP);
    this.q.pruneReviews.run(new Date(Date.now() - 14 * 24 * 3600_000).toISOString());
    const juryCutoff = Date.now() - JURY_KEEP_MS;
    this.q.juryPruneVotes.run(juryCutoff);
    this.q.juryPrune.run(juryCutoff);
  }

  // ----- Atlas's jury (0.15): what it judged, its votes, and what you chose -----

  _juryRow(r) {
    if (!r) return null;
    return {
      ...parse(r.data_json, {}),
      id: r.id,
      createdAt: r.created_at,
      leftAt: r.left_at ?? null,
      settledAt: r.settled_at ?? null,
      outcome: parse(r.outcome_json, null),
      kind: r.kind ?? null,
      act: parse(r.act_json, null),
    };
  }
  /** Adds an item the jury may judge, once: the first time it's seen. Returns whether it's new. */
  juryAdd(item, now = Date.now()) {
    const { id, ...data } = item;
    return this.q.juryAdd.run(id, now, JSON.stringify(data)).changes > 0;
  }
  juryItem(id) {
    return this._juryRow(this.q.juryGet.get(id));
  }
  /** The items not settled yet, oldest first, each with its votes. */
  juryOpen() {
    return this.q.juryOpen.all().map((r) => ({ ...this._juryRow(r), votes: this.juryVotes(r.id) }));
  }
  /** The items settled since a time, oldest first, each with its votes. */
  jurySettled(sinceMs = 0) {
    const rows = this.q.jurySettled.all(sinceMs);
    if (!rows.length) return [];
    const votes = new Map();
    for (const v of this.q.juryVotesSince.all(Math.min(...rows.map((r) => r.created_at)))) {
      if (!votes.has(v.item_id)) votes.set(v.item_id, []);
      votes.get(v.item_id).push({ reviewer: v.reviewer, at: v.at, option: v.option, kind: v.kind, reason: v.reason });
    }
    return rows.map((r) => ({ ...this._juryRow(r), votes: votes.get(r.id) || [] }));
  }
  juryVotes(id) {
    return this.q.juryVotes.all(id);
  }
  /** One reviewer's vote; its first vote on an item stands. Returns whether it was taken. */
  juryVote(itemId, reviewer, v, now = Date.now()) {
    return this.q.juryVote.run(itemId, reviewer, now, v.option, v.kind ?? null, v.reason ?? null).changes > 0;
  }
  /** Saves an item's progress: when it left, when it was settled and how, its kind, and an action the jury may take. */
  jurySave(item) {
    this.q.juryUpdate.run(item.leftAt ?? null, item.settledAt ?? null, item.outcome ? JSON.stringify(item.outcome) : null, item.kind ?? null,
      item.act ? JSON.stringify(item.act) : null, item.id);
  }

  /** Records the schema version once every table is up to date (the planner calls this after its own changes). */
  finishMigration() {
    if (this.schema.from < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  close() {
    try {
      this.persist();
    } finally {
      this.db.close();
    }
  }
}
