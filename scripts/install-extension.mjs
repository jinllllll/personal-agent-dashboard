// Installs (or removes) the Agent Hub sidecar extension.
//   node scripts/install-extension.mjs                 -> ~/.copilot/extensions/agent-hub (every new session)
//   node scripts/install-extension.mjs --session <id>  -> only that session (safe for testing)
//   node scripts/install-extension.mjs --uninstall [--session <id>]
//   --no-autostart                                     -> sidecars never start the hub
// A user-scope install also writes ~/.agent-hub/launch.json, which tells sidecars how to
// start the hub (this Node binary and this checkout's hub/server.mjs) when it is down.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, hubHome } from "../hub/config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const copilotHome = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
const args = process.argv.slice(2);
const sessionFlag = args.indexOf("--session");
const sessionId = sessionFlag >= 0 ? args[sessionFlag + 1] : null;
const launchFile = path.join(hubHome(), "launch.json");

if (sessionFlag >= 0 && !/^[A-Za-z0-9-]{8,80}$/.test(sessionId || "")) {
  console.error("Usage: --session <copilot-session-id>");
  process.exit(1);
}

const dir = sessionId
  ? path.join(copilotHome, "session-state", sessionId, "extensions", "agent-hub")
  : path.join(copilotHome, "extensions", "agent-hub");

if (args.includes("--uninstall")) {
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`Removed ${dir}`);
  if (!sessionId) {
    fs.rmSync(launchFile, { force: true });
    console.log(`Removed ${launchFile} (sidecars no longer start the hub)`);
  }
  console.log("Running sessions keep the sidecar until they restart or reload extensions.");
} else {
  if (sessionId && !fs.existsSync(path.join(copilotHome, "session-state", sessionId))) {
    console.error(`No session state folder for ${sessionId} under ${copilotHome}`);
    process.exit(1);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(root, "extension", "extension.mjs"), path.join(dir, "extension.mjs"));
  console.log(`Installed sidecar to ${dir}`);
  if (!sessionId) {
    fs.mkdirSync(hubHome(), { recursive: true });
    const launch = {
      node: process.execPath,
      script: path.join(root, "hub", "server.mjs"),
      port: Number(process.env.AGENT_HUB_PORT || DEFAULT_PORT),
      autostart: !args.includes("--no-autostart"),
    };
    fs.writeFileSync(launchFile, JSON.stringify(launch, null, 2));
    console.log(
      launch.autostart
        ? `Sidecars start the hub when it is down (${launchFile}). Use --no-autostart to turn that off.`
        : `Autostart is off (${launchFile}). Start the hub yourself with \`npm start\`.`,
    );
  }
  console.log(
    sessionId
      ? "Reload extensions in that session to start it."
      : "New sessions load it automatically. Existing sessions pick it up when they restart or reload extensions.",
  );
  console.log(`Uninstall: node scripts/install-extension.mjs --uninstall${sessionId ? ` --session ${sessionId}` : ""}`);
}
