// Shows or changes hub settings through its API.
//   node scripts/settings.mjs                          show settings
//   node scripts/settings.mjs curator <session-id>     session the Refresh button messages
//   node scripts/settings.mjs orchestrator <session-id> session behind "Ask anything" and New task
//   node scripts/settings.mjs <curator|orchestrator> --clear
import fs from "node:fs";
import path from "node:path";
import { hubHome } from "../hub/config.mjs";

const [which, value] = process.argv.slice(2);
const FIELDS = { curator: "curator_session_id", orchestrator: "orchestrator_session_id" };
if (which && !FIELDS[which]) {
  console.error("Usage: node scripts/settings.mjs [curator|orchestrator] [<session-id>|--clear]");
  process.exit(1);
}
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
const url = `http://127.0.0.1:${port}/api/settings`;
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const res = which && value
  ? await fetch(url, { method: "PUT", headers, body: JSON.stringify({ [FIELDS[which]]: value === "--clear" ? null : value }) })
  : await fetch(url, { headers });
const body = await res.json();
if (!res.ok) {
  console.error(body.error || `HTTP ${res.status}`);
  process.exit(1);
}
console.log(JSON.stringify(body, null, 2));
