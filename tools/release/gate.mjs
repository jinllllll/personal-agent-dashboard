// The public-copy gate: everything a push to the public copy would send (commits, file names and files) is checked
// against secrets, your own data and your patterns in private.json. Any hit stops the release.
//
// The patterns in this file are generic: tokens and keys, email addresses, user-profile paths. Anything that names a
// person, an employer, a host or a repo belongs in private.json, which git ignores. Your data is only ever read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

export const GENERIC_FORBIDDEN = [
  [/[A-Za-z0-9._%+-]+@(?!(?:users\.noreply\.github\.com|example\.(?:com|org|net))\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/, "an email address"],
  // A Windows profile path with a real-looking name in it. Placeholders like C:\Users\me or <you> are fine.
  [/\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)(?!(?:me|you|user|name|username|%username%|public|default|<[^>\\/]+>)(?:[\\/"'`\s.,;:)\]]|$))[^\\/\s"'`<>]{2,}/i, "a user-profile path"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/, "a GitHub token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/AccountKey=[A-Za-z0-9+/=]{20,}|SharedAccessSignature=\w/, "an Azure storage key"],
];
// Titles too generic to identify anything.
const GENERIC_TITLE = /^(main|master|new session|untitled|chat|session|autopilot|interactive|plan|default|copilot|github copilot|agent-hub|agent hub)$/i;

export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// A stand-in id, as tests and fixtures write them (00000000-0000-4000-8000-…): a random id never starts with 12 zeros,
// so one quoted in your data (an agent's message about a test, say) isn't taken for a real session's.
const STAND_IN_ID = /^00000000-0000-/i;
const HEX8_RE = /(?<![0-9A-Fa-f-])[0-9A-Fa-f]{8}(?![0-9A-Fa-f])/g;
const WORD_RE = /\b[A-Za-z][a-zA-Z]{2,}\b/g;
const isWordChar = (c) => c !== undefined && /[A-Za-z0-9_]/.test(c);
const isCap = (w) => w[0] >= "A" && w[0] <= "Z";
const short = (sha) => sha.slice(0, 12);

export function textOf(buf) {
  if (buf.includes(0)) return null;
  const s = buf.toString("utf8");
  return Buffer.from(s, "utf8").equals(buf) ? s : null;
}

/** Patterns from private.json, written as [source, flags, what], as [RegExp, what]. */
export function compilePatterns(list = []) {
  return list.map(([source, flags, what]) => [new RegExp(source, flags || ""), what]);
}

/**
 * Your real data, read only and kept in memory: every id-like string, the titles and names of sessions, projects,
 * workspaces, automations and priorities, and proper names (capitalized in your data, almost never in lower case).
 * From the Copilot app's session-state and data.db, the hub's hub.db, and the Secretary's feeds of people's requests.
 */
export function realData({ copilotHome, hubHome }) {
  const ids = new Set();
  const titles = new Set();
  const caps = new Set();
  const lowerCount = new Map();
  const text = (s) => {
    for (const m of s.matchAll(UUID_RE)) if (!STAND_IN_ID.test(m[0])) ids.add(m[0].toLowerCase());
    for (const m of s.matchAll(WORD_RE)) {
      if (isCap(m[0])) caps.add(m[0]);
      else lowerCount.set(m[0].toLowerCase(), (lowerCount.get(m[0].toLowerCase()) || 0) + 1);
    }
  };
  const title = (s) => {
    const t = String(s).trim();
    if (t.length >= 6 && t.length <= 200 && !GENERIC_TITLE.test(t) && !/[\\/{}\r\n]/.test(t)) titles.add(t);
  };
  const state = path.join(copilotHome, "session-state");
  if (!fs.existsSync(state)) throw new Error(`the gate needs ${state} to check against`);
  // The Secretary's feeds of people's requests (0.17): the people, chats and words in them are yours too. The ones in
  // session folders, and the one Settings names (hub.db's requests_feed).
  const feeds = new Set();
  const readFeed = (file) => {
    let json;
    try {
      json = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      return;
    }
    for (const it of Array.isArray(json?.items) ? json.items : []) {
      if (!it || typeof it !== "object") continue;
      for (const v of Object.values(it)) if (typeof v === "string") text(v);
      for (const k of ["from", "where", "owner"]) if (typeof it[k] === "string") title(it[k]);
    }
    if (typeof json?.summary === "string") text(json.summary);
  };
  for (const d of fs.readdirSync(state)) {
    text(d);
    const feed = path.join(state, d, "files", "secretary", "messages.json");
    if (fs.existsSync(feed)) feeds.add(feed);
    let yaml;
    try {
      yaml = fs.readFileSync(path.join(state, d, "workspace.yaml"), "utf8");
    } catch {
      continue;
    }
    for (const m of yaml.matchAll(/^\s*(?:summary|name|title):\s*(.+)$/gm)) {
      const v = m[1].trim().replace(/^["']|["']$/g, "");
      title(v);
      text(v);
    }
  }
  for (const file of [path.join(copilotHome, "data.db"), path.join(hubHome, "hub.db")]) {
    if (!fs.existsSync(file)) throw new Error(`the gate needs ${file} to check against`);
    const db = new DatabaseSync(file, { readOnly: true });
    // Node 22 can collect a statement nobody holds while its rows are still read ("statement has been finalized"),
    // so each one is held until the database closes.
    const held = [];
    try {
      // sqlite_* tables are SQLite's own bookkeeping (table names and counters), not data.
      for (const { name: table } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all()) {
        // The hub writes its nudges from fixed templates; the names in them are titles elsewhere too.
        const ownText = table === "planner_nudges";
        const rows = db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`);
        held.push(rows);
        for (const row of rows.iterate()) {
          if (table === "settings" && row.key === "requests_feed" && typeof row.value === "string") {
            try {
              const saved = JSON.parse(row.value);
              if (typeof saved === "string") feeds.add(saved);
            } catch {}
          }
          for (const [col, v] of Object.entries(row)) {
            if (typeof v !== "string") continue;
            text(v);
            if (!ownText && (/title|name|summary|label|description/i.test(col) || (table === "planner_priorities" && col === "text"))) title(v);
            // The hub keeps each session's state as JSON: its title and its todos' titles.
            if (col === "state_json") {
              for (const m of v.matchAll(/"title":"((?:[^"\\]|\\.){6,200}?)"/g)) {
                try {
                  title(JSON.parse(`"${m[1]}"`));
                } catch {}
              }
            }
          }
        }
      }
    } finally {
      db.close();
      held.length = 0;
    }
  }
  for (const feed of feeds) readFeed(feed);
  const names = new Set([...caps].filter((w) => (lowerCount.get(w.toLowerCase()) || 0) < 3));
  return { ids, prefixes: new Set([...ids].map((id) => id.slice(0, 8))), titles, names };
}

/** Secrets that must never be published: the hub's token and sign-in key, gh's tokens for `hosts`, token variables. */
export function secretValues({ hubHome, hosts = [], env = process.env }) {
  const out = [];
  const add = (what, v) => {
    const s = String(v || "").trim();
    if (s.length >= 20 && !out.some(([, x]) => x === s)) out.push([what, s]);
  };
  try {
    add("the hub token", fs.readFileSync(path.join(hubHome, "token"), "utf8"));
  } catch {}
  try {
    add("the hub's sign-in key", fs.readFileSync(path.join(hubHome, "signin.key"), "utf8"));
  } catch {}
  const ghEnv = { ...env };
  for (const k of Object.keys(ghEnv)) if (/^(GH|GITHUB)_(ENTERPRISE_)?TOKEN$/i.test(k)) delete ghEnv[k];
  for (const host of hosts) {
    const r = spawnSync("gh", ["auth", "token", "--hostname", host], { env: ghEnv, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    if (r.status === 0) add(`gh's ${host} token`, r.stdout.toString("utf8"));
  }
  for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) add(`$${k}`, env[k]);
  return out;
}

/**
 * Everything a push of `tip` sends, as text: commits (authors, committers, messages), trees (file names) and files.
 * `git(args, { input })` runs git in the repo that has `tip` and returns stdout as a Buffer.
 */
export function pushedDocs(git, tip) {
  const names = new Map(git(["rev-list", "--objects", tip]).toString("utf8").trim().split("\n").filter(Boolean).map((l) => {
    const i = l.indexOf(" ");
    return i < 0 ? [l, ""] : [l.slice(0, i), l.slice(i + 1)];
  }));
  const batch = git(["cat-file", "--batch"], { input: Buffer.from(`${[...names.keys()].join("\n")}\n`) });
  const docs = [];
  for (let pos = 0; pos < batch.length;) {
    const nl = batch.indexOf(10, pos);
    const [sha, type, size] = batch.subarray(pos, nl).toString("latin1").split(" ");
    if (type === "missing") throw new Error(`object ${sha} is missing`);
    const body = batch.subarray(nl + 1, nl + 1 + Number(size));
    pos = nl + 1 + Number(size) + 1;
    let text;
    if (type === "tree") {
      const entries = [];
      for (let p = 0; p < body.length;) {
        const nul = body.indexOf(0, p);
        entries.push(body.subarray(body.indexOf(32, p) + 1, nul).toString("utf8"));
        p = nul + 21;
      }
      text = entries.join("\n");
    } else {
      // Anything that isn't valid UTF-8 is read byte for byte, so nothing hides behind an encoding.
      text = textOf(body) ?? body.toString("latin1");
    }
    docs.push({ type, text, lower: text.toLowerCase(), where: `${type} ${short(sha)}${names.get(sha) ? ` ${names.get(sha)}` : ""}` });
  }
  if (docs.length !== names.size) throw new Error(`read ${docs.length} of ${names.size} objects`);
  return docs;
}

function words(docs) {
  const caps = new Set();
  const lower = new Set();
  for (const d of docs) {
    if (d.type === "tree") continue;
    for (const m of d.text.matchAll(WORD_RE)) (isCap(m[0]) ? caps : lower).add(isCap(m[0]) ? m[0] : m[0].toLowerCase());
  }
  // Capitalized and never written in lower case: proper-name-like.
  return { caps, proper: [...caps].filter((w) => !lower.has(w.toLowerCase())) };
}

/**
 * Checks `docs` (pushedDocs of the copy) and returns the hits as [what, [where, ...]]: empty when it's clean.
 * `publishedDocs` is what the public copy has already, so only proper names it doesn't have yet are checked.
 */
export function findHits(docs, { real, secrets = [], forbidden = [], allowedTerms = new Set(), allowedWords = new Set(), publishedDocs = null }) {
  const hits = new Map();
  const hit = (what, where) => {
    if (!hits.has(what)) hits.set(what, new Set());
    hits.get(what).add(where);
  };
  const patterns = [...forbidden, ...GENERIC_FORBIDDEN];
  for (const d of docs) {
    for (const [re, what] of patterns) if (re.test(d.text)) hit(what, d.where);
    for (const [what, v] of secrets) if (d.text.includes(v)) hit(what, d.where);
    for (const m of d.text.matchAll(UUID_RE)) if (real.ids.has(m[0].toLowerCase())) hit(`a real session id (${m[0]})`, d.where);
    for (const m of d.text.matchAll(HEX8_RE)) if (real.prefixes.has(m[0].toLowerCase())) hit(`the start of a real session id (${m[0]})`, d.where);
  }
  // Your titles and names as whole words: several words in any case, one word as written.
  const vocab = new Set();
  for (const d of docs) for (const m of d.lower.matchAll(/[a-z0-9]+/g)) vocab.add(m[0]);
  for (const t of real.titles) {
    if (allowedTerms.has(t)) continue;
    const longest = (t.toLowerCase().match(/[a-z0-9]+/g) || []).sort((a, b) => b.length - a.length)[0];
    if (!longest || !vocab.has(longest)) continue;
    const multi = /\s/.test(t);
    const needle = multi ? t.toLowerCase() : t;
    for (const d of docs) {
      const hay = multi ? d.lower : d.text;
      for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
        if (!isWordChar(hay[i - 1]) && !isWordChar(hay[i + needle.length])) {
          hit(`a real title or name ("${t}")`, d.where);
          break;
        }
      }
    }
  }
  // Proper names this push would publish for the first time, if they also appear in your data.
  const published = publishedDocs ? words(publishedDocs).caps : new Set();
  for (const w of words(docs).proper) {
    if (published.has(w) || allowedWords.has(w) || !real.names.has(w)) continue;
    const re = new RegExp(`\\b${w}\\b`);
    for (const d of docs) if (d.type !== "tree" && re.test(d.text)) hit(`a new proper name that also appears in your data ("${w}")`, d.where);
  }
  return [...hits].map(([what, where]) => [what, [...where]]);
}

export const hitLines = (hits) => hits.map(([what, where]) => `  ${what}: ${where.slice(0, 3).join("; ")}${where.length > 3 ? `; and ${where.length - 3} more` : ""}`);

export const defaultHomes = () => ({
  copilotHome: process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"),
  hubHome: process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub"),
});
