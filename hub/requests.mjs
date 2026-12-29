// People's requests (0.17): the Secretary's local feed of Teams and Outlook requests, as one deduplicated queue that
// Today shows as Needs you, and Atlas reads instead of looking requests up itself.
//
// The feed is a JSON file another session (the Secretary) writes on this machine. The hub only reads it: it never
// writes it, never logs its text, and never notifies, badges or counts from it. Two versions of the feed are read:
//   1: { updatedAt, summary, items: [{ id, source, from, where, text, at, link, priority, why, status }] }, with
//      status open, answered or resolved;
//   2: the same, plus each item's next, owner, due and dupOf, status open, waiting, delegated or done, and a top-level
//      coverage list: [{ source, checkedAt, ok, note }].
// Answered and resolved read as done. Atlas's own asks (its plan's day.asks, before 0.17) fold into the queue: the
// ones that match a feed item (same link, or the same person and much the same words) aren't listed twice.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SOURCES = ["dm", "group", "mention", "email"];
export const PRIORITIES = ["urgent", "today", "week", "fyi"];
const PRIORITY_RANK = { urgent: 0, today: 1, week: 2, fyi: 3 };
const STATUS = { open: "open", waiting: "waiting", delegated: "delegated", done: "done", answered: "done", resolved: "done" };
// A source checked longer ago than this reads as stale (muted, never an alert).
export const STALE_MS = 3 * 3600_000;
// A mark on a request the queue no longer has (its plan changed, or the feed dropped it) is kept this long.
export const MARK_KEEP_MS = 14 * 24 * 3600_000;
// A feed bigger than this isn't read, and only this many of its items are.
export const FEED_MAX_BYTES = 5 * 1024 * 1024;
export const ITEMS_MAX = 1000;
// Where the Secretary keeps its feed, under a session's folder in the Copilot app's session-state.
export const FEED_PARTS = ["files", "secretary", "messages.json"];
const LINK_RE = /^https:\/\/[^\s<>"']+$/;
const ms = (iso) => Date.parse(iso || "") || 0;

function text(value, max) {
  if (typeof value !== "string") return null;
  const s = value.replace(/\s+/g, " ").trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
const isoOf = (value) => {
  if (typeof value !== "string") return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const linkOf = (value) => (typeof value === "string" && value.length <= 2000 && LINK_RE.test(value.trim()) ? value.trim() : null);
// What the log says about a feed that can't be shown: never its path or anything in it.
const PROBLEM_LOG = { none: "none found", missing: "missing", invalid: "not valid JSON, or not a feed", too_big: "too big to read" };

/** A due date as the feed gives it: a day (YYYY-MM-DD, kept as it is) or a moment (as ISO). */
function dueOf(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Number.isFinite(Date.parse(`${s}T00:00:00`)) ? s : null;
  return isoOf(s);
}
/** When a due date ends: a day's end, in local time. */
export const dueAt = (due) => (!due ? Infinity : due.length === 10 ? Date.parse(`${due}T23:59:59`) : ms(due));

/** One feed item, cleaned; null when it has neither an id nor a link to know it by. */
export function cleanItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const link = linkOf(raw.link);
  const ownId = typeof raw.id === "string" || typeof raw.id === "number" ? String(raw.id).trim().slice(0, 300) : "";
  const id = ownId || (link ? `link:${link}` : "");
  if (!id) return null;
  const priority = PRIORITIES.includes(raw.priority) ? raw.priority : "week";
  return {
    id,
    source: SOURCES.includes(raw.source) ? raw.source : null,
    from: text(raw.from, 120),
    where: text(raw.where, 120),
    text: text(raw.text, 600),
    at: isoOf(raw.at),
    link,
    priority,
    why: text(raw.why, 400),
    status: STATUS[typeof raw.status === "string" ? raw.status.toLowerCase() : ""] || "open",
    next: text(raw.next, 300),
    owner: text(raw.owner, 80),
    due: dueOf(raw.due),
    dupOf: typeof raw.dupOf === "string" && raw.dupOf.trim() ? raw.dupOf.trim().slice(0, 300) : null,
    by: "feed",
    dups: 0,
  };
}

/** What the feed says it checked, one entry per source (the last one wins); null when it doesn't say (version 1). */
function cleanCoverage(list) {
  if (!Array.isArray(list)) return null;
  const by = new Map();
  for (const c of list.slice(0, 50)) {
    if (!c || typeof c !== "object" || !SOURCES.includes(c.source)) continue;
    const checkedAt = isoOf(c.checkedAt);
    by.set(c.source, { source: c.source, checkedAt, ok: checkedAt ? c.ok !== false : false, note: text(c.note, 200) });
  }
  return SOURCES.filter((s) => by.has(s)).map((s) => by.get(s));
}

/**
 * The feed, read: { ok: true, version, updatedAt, summary, items, coverage, dropped } or { ok: false, why }. `why`
 * never quotes the file: it's one of a few fixed phrases.
 */
export function parseFeed(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, why: "isn't a feed (no top-level object)" };
  if (json.items !== undefined && !Array.isArray(json.items)) return { ok: false, why: "isn't a feed (items isn't a list)" };
  const raw = Array.isArray(json.items) ? json.items.slice(0, ITEMS_MAX) : [];
  const items = raw.map(cleanItem).filter(Boolean);
  const v2 = Array.isArray(json.coverage) || raw.some((x) => x && typeof x === "object" && ("next" in x || "owner" in x || "due" in x || "dupOf" in x));
  return {
    ok: true,
    version: v2 ? 2 : 1,
    updatedAt: isoOf(json.updatedAt),
    summary: text(json.summary, 300),
    items: dedupe(items),
    coverage: cleanCoverage(json.coverage),
    dropped: raw.length - items.length + Math.max(0, (Array.isArray(json.items) ? json.items.length : 0) - ITEMS_MAX),
  };
}

export const sameLink = (a, b) => !!a && !!b && normLink(a) === normLink(b);
function normLink(l) {
  try {
    const u = new URL(l);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return String(l).trim().replace(/\/+$/, "");
  }
}

/**
 * One item per request: by id first (the newest wins, the later one on a tie), then an item that names another as
 * its duplicate (dupOf) folds into it, then items with the same link fold into the newest. Each kept item counts what
 * folded into it (`dups`).
 */
export function dedupe(items) {
  const byId = new Map();
  items.forEach((it, i) => {
    const prev = byId.get(it.id);
    if (!prev || ms(it.at) >= ms(prev.it.at)) byId.set(it.id, { it: { ...it, dups: (prev ? prev.it.dups + 1 : 0) }, i });
    else prev.it.dups += 1;
  });
  let kept = [...byId.values()].sort((a, b) => a.i - b.i).map((x) => x.it);
  const ids = new Map(kept.map((it) => [it.id, it]));
  // dupOf chains end at the first item that isn't a duplicate (or loops back).
  const rootOf = (it) => {
    const seen = new Set();
    let cur = it;
    while (cur.dupOf && ids.has(cur.dupOf) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = ids.get(cur.dupOf);
    }
    return cur;
  };
  kept = kept.filter((it) => {
    const root = rootOf(it);
    if (root === it) return true;
    root.dups += 1 + it.dups;
    return false;
  });
  const byLink = new Map();
  const out = [];
  for (const it of kept) {
    const key = it.link ? normLink(it.link) : null;
    const prev = key ? byLink.get(key) : null;
    if (!prev) {
      if (key) byLink.set(key, it);
      out.push(it);
      continue;
    }
    const [win, lose] = ms(it.at) > ms(prev.at) ? [it, prev] : [prev, it];
    win.dups += 1 + lose.dups;
    if (win === it) {
      out[out.indexOf(prev)] = it;
      byLink.set(key, it);
    }
  }
  return out;
}

const STOP = new Set(["the", "and", "for", "you", "your", "can", "could", "would", "please", "with", "this", "that", "from", "about", "are", "was", "have", "has", "will", "what", "when", "our", "not", "any", "but", "all", "its", "into", "out", "need", "needs"]);
const words = (s) => new Set(String(s || "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w)));
const nameWords = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\s]/gu, " ").split(/\s+/).filter((w) => w.length >= 2);

/** The same person: one name's words are all in the other's ("Robin" and "Robin Sample"). */
export function samePerson(a, b) {
  const x = nameWords(a);
  const y = nameWords(b);
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, new Set(y)] : [y, new Set(x)];
  return short.every((w) => long.has(w));
}

/** Much the same words: at least half of the shorter text's words, and two of them when it has two or more. */
export function similar(a, b) {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared += 1;
  const small = Math.min(x.size, y.size);
  return shared >= Math.min(2, small) && shared / small >= 0.5;
}

/** An ask from Atlas's plan (its day block) by the hub's key for it: the same ask keeps it from one plan to the next. */
const atlasId = (a) => `atlas:${crypto.createHash("sha256").update(`${a.source}\n${a.from}\n${a.summary}\n${a.link || ""}`).digest("hex").slice(0, 16)}`;

/** An ask from Atlas's plan (its day block) as a queue item, for one that matches nothing in the feed. */
function fromAtlas(a) {
  const id = atlasId(a);
  return {
    id, source: a.source === "email" ? "email" : "teams", from: text(a.from, 120), where: null, text: text(a.summary, 600), at: null,
    link: linkOf(a.link), priority: "today", why: null, status: "open", next: null, owner: null, due: null, dupOf: null, by: "atlas", dups: 0,
  };
}

const byPriority = (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || dueAt(a.due) - dueAt(b.due)
  || (ms(a.at) || Infinity) - (ms(b.at) || Infinity);
const newestFirst = (a, b) => ms(b.at) - ms(a.at);

/**
 * The queue Today shows: open requests by priority (urgent, today, then this week; then by due date, then oldest
 * first), and, collapsed, what waits on someone else (waiting or delegated), FYI and done (newest first).
 * `marks` are yours (0.18), by request id: a marked request is done, until the feed says done itself or the person
 * writes again (a newer `at` than the mark); those marks come back in `ended`, to drop. A feed item an ask of Atlas's
 * plan folds into knows that ask's id too (`alias`), so a mark on either holds for both, whichever way they fold.
 */
export function buildQueue({ items = [], planAsks = [], marks = null } = {}) {
  const all = items.map((it) => ({ ...it }));
  for (const a of planAsks || []) {
    const match = all.find((it) => (a.link && sameLink(a.link, it.link)) || (samePerson(a.from, it.from) && similar(a.summary, `${it.text || ""} ${it.next || ""}`)));
    if (match) {
      match.atlas = true;
      match.alias = [...new Set([...(match.alias || []), atlasId(a)])];
    } else all.push(fromAtlas(a));
  }
  const ended = [];
  for (const it of all) {
    const keys = [it.id, ...(it.alias || [])].filter((k) => marks?.get?.(k));
    if (!keys.length) continue;
    const markedAt = Math.max(...keys.map((k) => marks.get(k).markedAt));
    if (it.status === "done" || ms(it.at) > markedAt) {
      ended.push(...keys);
      continue;
    }
    it.marked = { at: new Date(markedAt).toISOString(), status: it.status };
    it.status = "done";
  }
  const open = all.filter((it) => it.status === "open" && it.priority !== "fyi").sort(byPriority);
  const waiting = all.filter((it) => it.status === "waiting" || it.status === "delegated").sort(newestFirst);
  const fyi = all.filter((it) => it.status === "open" && it.priority === "fyi").sort(newestFirst);
  // What you just marked leads Done.
  const doneAt = (it) => Math.max(ms(it.at), it.marked ? ms(it.marked.at) : 0);
  const done = all.filter((it) => it.status === "done").sort((a, b) => doneAt(b) - doneAt(a));
  return { open, waiting, fyi, done, counts: { open: open.length, waiting: waiting.length, fyi: fyi.length, done: done.length }, ended };
}

/**
 * What the feed checked, for the muted line under the queue: each source's last check (stale after STALE_MS, or
 * not checked), or, for a feed that doesn't say (version 1), only when it was written.
 */
export function coverageOf(feed, now = Date.now()) {
  if (!feed) return null;
  const stale = (iso) => !!iso && now - ms(iso) > STALE_MS;
  if (!feed.coverage) return { listed: false, updatedAt: feed.updatedAt, stale: stale(feed.updatedAt) };
  const by = new Map(feed.coverage.map((c) => [c.source, c]));
  return {
    listed: true,
    updatedAt: feed.updatedAt,
    stale: stale(feed.updatedAt),
    sources: SOURCES.map((s) => {
      const c = by.get(s);
      return { source: s, checkedAt: c?.checkedAt ?? null, ok: c ? c.ok : false, note: c?.note ?? null, stale: stale(c?.checkedAt) };
    }),
  };
}

/** The newest Secretary feed under the Copilot app's session-state, or null. Synchronous: for tests and checks. */
export function findFeed(copilotHome) {
  const state = path.join(copilotHome || "", "session-state");
  let names;
  try {
    names = fs.readdirSync(state);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    const file = path.join(state, name, ...FEED_PARTS);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { file, mtimeMs: st.mtimeMs };
  }
  return best?.file ?? null;
}

/**
 * The same, without blocking: a session-state folder can hold thousands of sessions, and looking in each one can take
 * seconds on a busy machine.
 */
export async function findFeedAsync(copilotHome, concurrency = 8) {
  const state = path.join(copilotHome || "", "session-state");
  let names;
  try {
    names = await fs.promises.readdir(state);
  } catch {
    return null;
  }
  let best = null;
  let next = 0;
  const look = async () => {
    while (next < names.length) {
      const file = path.join(state, names[next++], ...FEED_PARTS);
      try {
        const st = await fs.promises.stat(file);
        if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { file, mtimeMs: st.mtimeMs };
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: concurrency }, look));
  return best?.file ?? null;
}

/**
 * Whether a path can be the feed's: an absolute path on this machine to a .json file, without control characters. A
 * network path (\\server\share) is refused: reading one would sign in to that server.
 */
export const feedPathProblem = (p) => (typeof p !== "string" || !p.trim() ? "must be a path"
  : p.length > 500 ? "is longer than 500 characters"
  : /[\x00-\x1f]/.test(p) ? "has control characters"
  : /^[\\/]{2}/.test(p.trim()) ? "must be on this machine, not a network path"
  : !path.isAbsolute(p) ? "must be an absolute path"
  : !/\.json$/i.test(p.trim()) ? "must name a .json file"
  : null);

/**
 * Reads the feed when it changes: each check compares the file's size and time, and rereads it when they moved. With
 * no path saved, it uses the feed it found before (`remembered`, kept across restarts), and looks for the newest one
 * under session-state in the background only when it has none: at first, every half hour while it finds none, and
 * when the one it found is gone (or quiet for 6 hours, in case the Secretary writes elsewhere now). A feed that can't
 * be read for `graceMs` (the Secretary rewriting it, say) keeps its last good read until then; after that a missing
 * feed is empty, and one that can't be read keeps showing its last good read, marked so. It logs only what state the
 * feed is in, never what's in it.
 */
export class RequestsFeed {
  constructor({ copilotHome, getPath, remembered = null, onChange = () => {}, log = () => {}, now = Date.now, graceMs = 60_000 }) {
    Object.assign(this, { copilotHome, getPath, remembered, onChange, log, now, graceMs });
    const r = remembered?.get?.();
    this.found = typeof r === "string" && r ? r : null;
    this.lost = false;
    this.lastScanAt = 0;
    this.scanning = null;
    this.reset();
  }

  reset() {
    this.key = null;
    this.good = null;
    this.goodPath = null;
    this.readAt = null;
    this.problem = null;
    this.problemSince = null;
    this.loggedState = undefined;
    this.shown = undefined;
  }

  /** The path to read, and whether it was found rather than saved, without looking for one. */
  peek() {
    const saved = this.getPath?.() || null;
    return saved ? { path: saved, auto: false } : { path: this.found, auto: true };
  }

  /** The path to read; with none saved, it looks for one (now with `rescan`, else in the background when due). */
  target(rescan = false) {
    const t = this.peek();
    if (!t.auto) return t;
    if (rescan) this.adopt(findFeed(this.copilotHome));
    else if (this.scanDue()) this.scan();
    return { path: this.found, auto: true };
  }

  scanDue() {
    if (this.scanning) return false;
    const since = this.now() - this.lastScanAt;
    if (!this.found) return !this.lastScanAt || since >= 30 * 60_000;
    let st = null;
    try {
      st = fs.statSync(this.found);
    } catch {}
    // Gone for good: past the grace that covers the Secretary rewriting it, or with no read of it to keep showing.
    if (!st) return (!this.good || this.state() === "missing") && since >= 10 * 60_000;
    return this.now() - st.mtimeMs >= 6 * 3600_000 && since >= 3600_000;
  }

  /**
   * Takes what a look under session-state found. The feed it has stays while it's there and no older than that (it
   * may be back from a rewrite the look caught). One that's gone is dropped and said to be lost, and stays remembered,
   * so a restart looks for it again and says so too.
   */
  adopt(file) {
    this.lastScanAt = this.now();
    const mtime = (f) => {
      try {
        return fs.statSync(f).mtimeMs;
      } catch {
        return null;
      }
    };
    const mine = this.found ? mtime(this.found) : null;
    if (mine !== null && (!file || file === this.found || mine >= (mtime(file) ?? -Infinity))) {
      this.lost = false;
      return;
    }
    if (!file) {
      if (this.found) this.lost = true;
      this.found = null;
      return;
    }
    this.lost = false;
    this.found = file;
    this.remembered?.set?.(file);
  }

  /** Looks for the feed in the background, then reads what it found. */
  scan() {
    if (!this.scanning) {
      this.scanning = findFeedAsync(this.copilotHome)
        .then((file) => this.adopt(file))
        .catch(() => {
          this.lastScanAt = this.now();
        })
        .finally(() => {
          this.scanning = null;
          try {
            this.check();
          } catch {}
        });
    }
    return this.scanning;
  }

  /**
   * Reads the feed if it changed (`rescan`: look for it under session-state now); true, and onChange, when what the
   * queue shows changed, the feed's state included.
   */
  check({ rescan = false } = {}) {
    const { path: file } = this.target(rescan);
    if (this.goodPath && file !== this.goodPath) {
      this.good = null;
      this.goodPath = null;
      this.key = null;
    }
    const r = this.read(file);
    let fresh = false;
    if (r.problem) {
      // The grace runs from the first failure in a row, whatever kind the later ones are.
      if (!this.problem) this.problemSince = this.now();
      this.problem = r.problem;
      this.key = null;
    } else if (r.feed) {
      Object.assign(this, { key: r.key, good: r.feed, goodPath: file, readAt: new Date(this.now()).toISOString(), problem: null, problemSince: null });
      fresh = true;
    }
    // The state moves with time too (a problem outlasting the grace), so it's compared with what was shown last.
    const s = this.state();
    if (s !== this.loggedState) {
      this.loggedState = s;
      const n = this.good?.items.length ?? 0;
      this.log(`[agent-hub] requests feed: ${s === "ok" ? `found (${n} item${n === 1 ? "" : "s"}, version ${this.good?.version})` : PROBLEM_LOG[s]}`);
    }
    const moved = fresh || s !== this.shown;
    this.shown = s;
    if (moved) this.onChange();
    return moved;
  }

  read(file) {
    if (!file) return { problem: "none" };
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return { problem: "missing" };
    }
    if (!st.isFile()) return { problem: "missing" };
    if (st.size > FEED_MAX_BYTES) return { problem: "too_big" };
    const key = `${file}|${st.mtimeMs}|${st.size}`;
    if (key === this.key) return { same: true };
    try {
      // Never quote the parse error: it can carry a piece of the file.
      const feed = parseFeed(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
      return feed.ok ? { feed, key } : { problem: "invalid" };
    } catch {
      return { problem: "invalid" };
    }
  }

  /** ok, or none, missing, invalid or too_big once that has lasted graceMs (until then, a last good read stands). */
  state() {
    if (!this.problem) return this.good ? "ok" : "none";
    if (this.good && this.now() - this.problemSince < this.graceMs) return "ok";
    return this.problem;
  }

  /** The feed to show: its last good read, except a missing one once the grace is over. */
  feed() {
    const s = this.state();
    return s === "missing" || s === "none" ? null : this.good;
  }

  status() {
    const { path: file, auto } = this.peek();
    const s = this.state();
    return {
      path: file,
      auto,
      state: s,
      // Looking for the feed under session-state right now (with none saved).
      looking: auto && !!this.scanning,
      // The feed it found before is gone, and it found no other.
      lost: auto && this.lost && !this.found,
      since: s === "ok" || !this.problemSince ? null : new Date(this.problemSince).toISOString(),
      readAt: this.readAt,
      items: this.good?.items.length ?? 0,
      version: this.good?.version ?? null,
    };
  }
}
