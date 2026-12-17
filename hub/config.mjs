import os from "node:os";
import path from "node:path";
import { loadOrCreateSecret } from "./auth.mjs";

export const VERSION = "0.16.1";
export const DEFAULT_PORT = 7788;

export function hubHome() {
  return process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub");
}

export function copilotHome() {
  return process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
}

/** Per-install shared secret used by the sidecar extension (bearer). Made once, even by two processes at once. */
export function loadOrCreateToken(home) {
  return loadOrCreateSecret(path.join(home, "token"));
}
