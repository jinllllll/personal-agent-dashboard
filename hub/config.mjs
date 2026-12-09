import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const VERSION = "0.10.0";
export const DEFAULT_PORT = 7788;

export function hubHome() {
  return process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub");
}

export function copilotHome() {
  return process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
}

/** Per-install shared secret used by the sidecar extension (bearer) and the dashboard (cookie). */
export function loadOrCreateToken(home) {
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, "token");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const token = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}
