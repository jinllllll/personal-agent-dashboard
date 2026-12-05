// Prints, read-only, the numbers the improvement plan tracks: what waits on you, how results leave To review, and
// whether the hub's logs are free of its token. Later batches add theirs.
//   npm run stats
import fs from "node:fs";
import path from "node:path";
import { hubHome } from "../hub/config.mjs";
import { LOG_FILES } from "../hub/hublog.mjs";

const home = hubHome();
let token;
let port;
try {
  token = fs.readFileSync(path.join(home, "token"), "utf8").trim();
  port = JSON.parse(fs.readFileSync(path.join(home, "hub.json"), "utf8")).port;
} catch {
  console.error("The hub doesn't seem to be running (no ~/.agent-hub/hub.json). Start it with `npm start`.");
  process.exit(1);
}
let state;
try {
  const res = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  state = await res.json();
} catch (err) {
  console.error(`The hub isn't answering on port ${port} (${err.message}). Start it with \`npm start\`.`);
  process.exit(1);
}

const m = state.model;
const lines = [`Agent Hub ${state.hub.version} · ${new Date().toLocaleString()}`, ""];
const out = (s = "") => lines.push(s);

out("What waits on you (every page shows these two numbers)");
out(`  Needs you  ${m.counts.needs}  questions, plans, forms and permissions`);
out(`  To review  ${m.counts.review}  results and PRs`);
const r = m.reconcile;
if (r) {
  const outside = r.keptOutside ? `, ${r.keptOutside} of them outside any agent (under Other sessions)` : "";
  out(`  Sessions waiting on you: ${r.waiting}, ${r.notShown ? `${r.notShown} NOT shown anywhere` : "all shown"}${outside}`);
}
out();

// The model keeps a week of finished tasks, and each says how its result left To review.
const exits = new Map();
for (const t of m.tasks) {
  if (t.kind !== "session" || t.column !== "done" || !t.result || !t.reviewed) continue;
  exits.set(t.reviewed.resolution, (exits.get(t.reviewed.resolution) || 0) + 1);
}
const HANDLED = ["Opened in Copilot", "Replied in Copilot", "Marked reviewed", "Sent back with feedback", "PR merged", "PR closed"];
const handled = HANDLED.reduce((n, k) => n + (exits.get(k) || 0), 0);
const unread = exits.get("Not opened") || 0;
out("How results left To review in the last 7 days");
if (!exits.size) out("  None yet");
for (const [how, n] of [...exits].sort((a, b) => b[1] - a[1])) out(`  ${how.padEnd(26)} ${n}`);
if (handled + unread) out(`  Opened, replied to, reviewed or PR ended: ${handled} of ${handled + unread} (${Math.round((100 * handled) / (handled + unread))}%; the goal is 70% or more)`);
out();

// The token never belongs in a log: people paste logs into chats.
const hits = [];
for (const name of LOG_FILES) {
  let text;
  try {
    text = fs.readFileSync(path.join(home, name), "utf8");
  } catch {
    continue;
  }
  const n = text.split("\n").filter((l) => l.includes(token)).length;
  if (n) hits.push(`${name} (${n} line${n === 1 ? "" : "s"})`);
}
out(`Hub logs: ${hits.length ? `the token is in ${hits.join(", ")}. Restart the hub to scrub it.` : "no token"}`);
console.log(lines.join("\n"));
