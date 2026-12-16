// Who may call the hub, and what for.
//   you    a browser you signed in, by its session cookie. Sign-in is a single-use link from `npm run url`; the
//          agent token can't sign a browser in.
//   agent  the agent token in ~/.agent-hub/token, which the sidecars and Atlas read: they report in, take their
//          messages and write what Atlas writes, and can add to your list. Nothing else.
// Reads are open to both. Every route that isn't listed for the agent is yours alone.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// A sign-in link works once, within this long of `npm run url`.
export const SIGNIN_TTL_MS = 15 * 60_000;
// A browser that hasn't been back for this long is signed out.
export const SESSION_IDLE_MS = 90 * 24 * 3600_000;
// After the agent token is rotated, the previous one still works this long, so sidecars and Atlas pick up the new one.
export const PREVIOUS_TOKEN_MS = 60 * 60_000;

const AGENT_ROUTES = [
  ["POST", /^\/api\/ingest$/],
  ["POST", /^\/api\/outbox\/[^/]+$/], // the claim
  ["GET", /^\/api\/outbox\/[^/]+$/], // the claim of sidecars before 0.6, until they're gone
  ["POST", /^\/api\/outbox\/[^/]+\/ack$/],
  ["PUT", /^\/api\/curator\/(?:overlay|priority-matches|diary-draft|weekly-review-draft|bubbles)$/],
  ["PUT", /^\/api\/plan\/(?:draft|day)$/],
  ["POST", /^\/api\/atlas\/check\/[^/]+$/],
  // Atlas's report on a wake of an always-on agent (the user's mark is theirs alone: PUT /api/agents/<key>/always-on).
  ["POST", /^\/api\/always-on\/wakes\/[^/]+$/],
  // 0.15: Atlas's report on the restarts it sent, and its jury's votes. Acting on the votes is the user's alone.
  ["POST", /^\/api\/atlas\/restarts\/[^/]+$/],
  ["PUT", /^\/api\/jury\/votes$/],
];
// Allowed to both: your list takes items from you and from your agents, and a retired endpoint explains itself.
const SHARED_ROUTES = [["POST", /^\/api\/planner\/priorities$/], ["PUT", /^\/api\/items$/]];
const matches = (routes, method, p) => routes.some(([m, re]) => m === method && re.test(p));

/** Who may call a route: "agent", "you", or "both". */
export function scopeOf(method, p) {
  if (matches(AGENT_ROUTES, method, p)) return "agent";
  if (matches(SHARED_ROUTES, method, p) || method === "GET") return "both";
  return "you";
}

/** The sidecars' own high-volume calls, which aren't logged as writes. */
export const isSidecarTraffic = (method, p) => p === "/api/ingest" || /^\/api\/outbox\//.test(p);

export const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * The key that signs sign-in links. It stays in the hub's home and is never a credential by itself. Made once, by
 * whoever needs it first: of two processes making it at the same moment (setup and the window's launcher, say), the
 * one that creates the file wins, and the other uses its key, so both sign with the same one.
 */
export function loadOrCreateSignInKey(home) {
  return loadOrCreateSecret(path.join(home, "signin.key"));
}

/** A secret file of at least 32 characters, read, or made with an exclusive create (see loadOrCreateSignInKey). */
export function loadOrCreateSecret(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const read = () => {
    try {
      const text = fs.readFileSync(file, "utf8").trim();
      return text.length >= 32 ? text : null;
    } catch {
      return null;
    }
  };
  const existing = read();
  if (existing) return existing;
  const fresh = crypto.randomBytes(32).toString("base64url");
  try {
    fs.writeFileSync(file, `${fresh}\n`, { mode: 0o600, flag: "wx" });
    return fresh;
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }
  // Another process made it a moment ago, and may still be writing it.
  for (let i = 0; i < 40; i++) {
    const theirs = read();
    if (theirs) return theirs;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  // A file that stays too short is broken: replace it, as before.
  fs.writeFileSync(file, `${fresh}\n`, { mode: 0o600 });
  return fresh;
}

const sign = (key, text) => crypto.createHmac("sha256", key).update(text).digest("base64url");

/** A single-use sign-in code: <nonce>.<expiry ms>.<signature>. */
export function signInCode(home, { ttlMs = SIGNIN_TTL_MS, now = Date.now() } = {}) {
  const nonce = crypto.randomBytes(18).toString("base64url");
  const exp = now + ttlMs;
  return `${nonce}.${exp}.${sign(loadOrCreateSignInKey(home), `${nonce}.${exp}`)}`;
}

/** Checks a sign-in code's signature and expiry (not whether it was used: the store keeps that). */
export function readSignInCode(home, code, now = Date.now()) {
  const m = /^([A-Za-z0-9_-]{16,64})\.(\d{10,16})\.([A-Za-z0-9_-]{43})$/.exec(String(code || ""));
  if (!m) return { ok: false, reason: "invalid" };
  const exp = Number(m[2]);
  if (!safeEqual(m[3], sign(loadOrCreateSignInKey(home), `${m[1]}.${m[2]}`))) return { ok: false, reason: "invalid" };
  if (now > exp) return { ok: false, reason: "expired" };
  return { ok: true, nonce: m[1], exp };
}

/**
 * The agent token, as the file says now. When the file changes (rotated by Settings or `npm run rotate-token`), the
 * new one takes over and the previous one keeps working for an hour.
 */
export class AgentToken {
  constructor(file, { now = () => Date.now(), log = () => {} } = {}) {
    this.file = file;
    this.now = now;
    this.log = log;
    this.current = null;
    this.previous = null;
    this.previousUntil = 0;
    this.rotatedAt = null;
    this.checkedAt = 0;
    this.load();
  }

  load() {
    let text = null;
    try {
      text = fs.readFileSync(this.file, "utf8").trim();
    } catch {}
    if (!text || text.length < 32 || text === this.current) return false;
    if (this.current) {
      this.previous = this.current;
      this.previousUntil = this.now() + PREVIOUS_TOKEN_MS;
      this.rotatedAt = new Date(this.now()).toISOString();
      this.log(`[agent-hub] agent token rotated (${sha256(this.previous).slice(0, 8)} -> ${sha256(text).slice(0, 8)}); the previous one works for another hour`);
    }
    this.current = text;
    return true;
  }

  /** Writes a new token. The previous one keeps working for an hour. */
  rotate() {
    const next = crypto.randomBytes(32).toString("base64url");
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${next}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.load();
    return next;
  }

  /** Whether `t` is the agent token (or the previous one, within its hour). Re-reads the file at most once a second. */
  check(t) {
    if (!t) return false;
    if (this.current && safeEqual(t, this.current)) return true;
    if (this.previous && this.now() < this.previousUntil && safeEqual(t, this.previous)) return true;
    if (this.now() - this.checkedAt >= 1000) {
      this.checkedAt = this.now();
      if (this.load()) return safeEqual(t, this.current);
    }
    return false;
  }

  get fingerprint() {
    return this.current ? sha256(this.current).slice(0, 8) : null;
  }
}
