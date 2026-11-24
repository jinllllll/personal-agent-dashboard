// Kill switch for every installed sidecar: `on` makes them inert within ~15s
// (no reporting, no message delivery); `off` re-enables them.
import fs from "node:fs";
import path from "node:path";
import { hubHome } from "../hub/config.mjs";

const flag = path.join(hubHome(), "disabled");
const mode = process.argv[2];

if (mode === "on") {
  fs.mkdirSync(hubHome(), { recursive: true });
  fs.writeFileSync(flag, `disabled at ${new Date().toISOString()}\n`);
  console.log(`Kill switch ON (${flag}). Sidecars stop reporting and delivering messages.`);
} else if (mode === "off") {
  fs.rmSync(flag, { force: true });
  console.log("Kill switch OFF. Sidecars resume.");
} else {
  console.log(`Kill switch is ${fs.existsSync(flag) ? "ON" : "OFF"}. Usage: node scripts/kill-switch.mjs on|off`);
}
