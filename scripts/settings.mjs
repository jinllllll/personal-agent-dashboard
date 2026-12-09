// Shows hub settings, or prints a Settings link that prefills a choice. Nothing is saved from here: you press Save in
// the browser, since only a signed-in browser can change settings.
//   node scripts/settings.mjs                          show settings
//   node scripts/settings.mjs atlas <session-id>       link: Atlas plans the day, answers Ask Atlas, takes "Let Atlas decide"
//   node scripts/settings.mjs orchestrator <id>        the same: there's one Atlas since 0.9
//   node scripts/settings.mjs curator <session-id>     link: the session the Refresh button messages
import fs from "node:fs";
import path from "node:path";
import { hubHome, DEFAULT_PORT } from "../hub/config.mjs";

const [which, value] = process.argv.slice(2);
const PREFILL = { atlas: "atlas", orchestrator: "atlas", curator: "curator" };
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
if (which && (!PREFILL[which] || !value || !SESSION_ID_RE.test(value))) {
  console.error("Usage: node scripts/settings.mjs [atlas|curator <session-id>]");
  process.exit(1);
}
const home = hubHome();
let port = Number(process.env.AGENT_HUB_PORT || DEFAULT_PORT);
try {
  port = JSON.parse(fs.readFileSync(path.join(home, "hub.json"), "utf8")).port || port;
} catch {}
if (which) {
  console.log(`Open this link and press Save in the ${PREFILL[which] === "atlas" ? "Atlas" : "Curator"} card:`);
  console.log(`  http://127.0.0.1:${port}/#/settings?${PREFILL[which]}=${encodeURIComponent(value)}`);
  console.log("(If that browser isn't signed in yet, run `npm run url` first.)");
  process.exit(0);
}
let token;
try {
  token = fs.readFileSync(path.join(home, "token"), "utf8").trim();
} catch {
  console.error("The hub doesn't seem to be set up here (no ~/.agent-hub/token). Start it with `npm start`.");
  process.exit(1);
}
const res = await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
if (!res?.ok) {
  console.error(`The hub isn't answering on port ${port}. Start it with \`npm start\`.`);
  process.exit(1);
}
console.log(JSON.stringify(await res.json(), null, 2));
