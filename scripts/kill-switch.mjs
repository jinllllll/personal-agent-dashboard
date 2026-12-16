// Kill switch for every installed sidecar and the Agent Hub app: `on` makes the sidecars inert within ~15s (no
// reporting, no message delivery) and stops anything from starting the hub (sidecars, Windows sign-in, the Start
// menu); `off` re-enables them.
import fs from "node:fs";
import path from "node:path";
import { hubHome } from "../hub/config.mjs";

const flag = path.join(hubHome(), "disabled");
const mode = process.argv[2];

if (mode === "on") {
  fs.mkdirSync(hubHome(), { recursive: true });
  fs.writeFileSync(flag, `disabled at ${new Date().toISOString()}\n`);
  console.log(`Kill switch ON (${flag}). Sidecars stop reporting and delivering messages, and nothing starts the hub: not the sidecars, not Windows sign-in, not the Start menu.`);
} else if (mode === "off") {
  fs.rmSync(flag, { force: true });
  console.log("Kill switch OFF. Sidecars resume, and the hub starts again when it's needed.");
} else {
  console.log(`Kill switch is ${fs.existsSync(flag) ? "ON" : "OFF"}. Usage: node scripts/kill-switch.mjs on|off`);
}
