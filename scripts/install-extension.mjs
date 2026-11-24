// Installs (or removes) the Agent Hub sidecar extension.
//   node scripts/install-extension.mjs                 -> ~/.copilot/extensions/agent-hub (every new session)
//   node scripts/install-extension.mjs --session <id>  -> only that session (safe for testing)
//   node scripts/install-extension.mjs --uninstall [--session <id>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const copilotHome = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
const args = process.argv.slice(2);
const sessionFlag = args.indexOf("--session");
const sessionId = sessionFlag >= 0 ? args[sessionFlag + 1] : null;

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
  console.log("Running sessions keep the sidecar until they restart or reload extensions.");
} else {
  if (sessionId && !fs.existsSync(path.join(copilotHome, "session-state", sessionId))) {
    console.error(`No session state folder for ${sessionId} under ${copilotHome}`);
    process.exit(1);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(root, "extension", "extension.mjs"), path.join(dir, "extension.mjs"));
  console.log(`Installed sidecar to ${dir}`);
  console.log(
    sessionId
      ? "Reload extensions in that session to start it."
      : "New sessions load it automatically. Existing sessions pick it up when they restart or reload extensions.",
  );
  console.log(`Uninstall: node scripts/install-extension.mjs --uninstall${sessionId ? ` --session ${sessionId}` : ""}`);
}
