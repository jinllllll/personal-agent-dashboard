// Sets or clears the curator session that the dashboard's Refresh button messages.
//   node scripts/set-curator.mjs <copilot-session-id>
//   node scripts/set-curator.mjs --clear
//   node scripts/set-curator.mjs            (shows the current settings)
import fs from "node:fs";
import path from "node:path";
import { hubHome } from "../hub/config.mjs";

const arg = process.argv[2];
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
const res = arg
  ? await fetch(url, { method: "PUT", headers, body: JSON.stringify({ curator_session_id: arg === "--clear" ? null : arg }) })
  : await fetch(url, { headers });
const body = await res.json();
if (!res.ok) {
  console.error(body.error || `HTTP ${res.status}`);
  process.exit(1);
}
console.log(JSON.stringify(body, null, 2));
