// Installs (or removes) the Agent Hub sidecar extension. `npm run setup` does this too, with the rest of the app.
//   node scripts/install-extension.mjs                 -> ~/.copilot/extensions/agent-hub (every new session)
//   node scripts/install-extension.mjs --session <id>  -> only that session (safe for testing)
//   node scripts/install-extension.mjs --uninstall [--session <id>]
//   --no-autostart                                     -> sidecars never start the hub
// A user-scope install also writes ~/.agent-hub/launch.json, which tells sidecars how to start the hub (this Node
// binary and this checkout's hub/server.mjs) when it is down. It keeps what `npm run setup` added there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_PORT, hubHome } from "../hub/config.mjs";
import { appOf, readLaunch, writeLaunch } from "../hub/winapp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const copilotHome = () => process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");

/** Where the sidecar goes: every new session's extensions, or one session's own. */
export function sidecarDir(sessionId = null) {
  return sessionId
    ? path.join(copilotHome(), "session-state", sessionId, "extensions", "agent-hub")
    : path.join(copilotHome(), "extensions", "agent-hub");
}

/** Copies the sidecar there; returns the folder. */
export function installSidecar(sessionId = null) {
  const dir = sidecarDir(sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(root, "extension", "extension.mjs"), path.join(dir, "extension.mjs"));
  return dir;
}

export function removeSidecar(sessionId = null) {
  fs.rmSync(sidecarDir(sessionId), { recursive: true, force: true });
}

/**
 * launch.json for this Node and this checkout's hub, keeping what setup wrote (its `app` section) and the port it has,
 * unless AGENT_HUB_PORT names another: the app's launcher starts the hub on it.
 */
export function writeLaunchFor({ autostart = true } = {}) {
  return writeLaunch(hubHome(), {
    node: process.execPath,
    script: path.join(root, "hub", "server.mjs"),
    port: launchPort(),
    // A hub the app's launcher starts gets only your saved environment: COPILOT_HOME travels here.
    copilotHome: launchCopilotHome(),
    autostart,
  });
}

/** The port launch.json gets: AGENT_HUB_PORT, else the one it has, else 7788. */
export function launchPort(env = process.env, launch = readLaunch(hubHome())) {
  const valid = (n) => (Number.isInteger(n) && n > 0 && n < 65536 ? n : null);
  return valid(Number(env.AGENT_HUB_PORT)) ?? valid(Number(launch?.port)) ?? DEFAULT_PORT;
}

/** The Copilot home launch.json names: COPILOT_HOME, else the one it has, else none (the hub's default, ~/.copilot). */
export function launchCopilotHome(env = process.env, launch = readLaunch(hubHome())) {
  if (env.COPILOT_HOME) return path.resolve(env.COPILOT_HOME);
  return typeof launch?.copilotHome === "string" && path.isAbsolute(launch.copilotHome) ? launch.copilotHome : undefined;
}

function main(args) {
  const sessionFlag = args.indexOf("--session");
  const sessionId = sessionFlag >= 0 ? args[sessionFlag + 1] : null;
  const launchFile = path.join(hubHome(), "launch.json");
  if (sessionFlag >= 0 && !/^[A-Za-z0-9-]{8,80}$/.test(sessionId || "")) {
    console.error("Usage: --session <copilot-session-id>");
    process.exit(1);
  }
  const dir = sidecarDir(sessionId);

  if (args.includes("--uninstall")) {
    removeSidecar(sessionId);
    console.log(`Removed ${dir}`);
    if (!sessionId) {
      if (appOf(readLaunch(hubHome()))) {
        // The Agent Hub app (`npm run setup`) starts the hub from it too.
        console.log(`Kept ${launchFile}: the Agent Hub app uses it. \`npm run uninstall\` removes the app as well.`);
      } else {
        fs.rmSync(launchFile, { force: true });
        console.log(`Removed ${launchFile} (sidecars no longer start the hub)`);
      }
    }
    console.log("Running sessions keep the sidecar until they restart or reload extensions.");
    return;
  }
  if (sessionId && !fs.existsSync(path.join(copilotHome(), "session-state", sessionId))) {
    console.error(`No session state folder for ${sessionId} under ${copilotHome()}`);
    process.exit(1);
  }
  installSidecar(sessionId);
  console.log(`Installed sidecar to ${dir}`);
  if (!sessionId) {
    const launch = writeLaunchFor({ autostart: !args.includes("--no-autostart") });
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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2));
