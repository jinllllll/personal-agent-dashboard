// The hub's log: when a sidecar or the app's launcher (app/launch.mjs) starts the hub, the hub's output goes to hub.log
// in the hub's home (or hub.autostart.log when hub.log is locked), each line stamped with its time. People paste that
// log into chats, so it never holds the token, only its fingerprint, and it stays small.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const LOG_MAX_BYTES = 1024 * 1024;
export const LOG_FILES = ["hub.log", "hub.log.1", "hub.autostart.log"];

/** A short, stable name for the token that doesn't give it away: the first 8 hex digits of its SHA-256. */
export function tokenFingerprint(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 8);
}

// How the hub was started, for its first line in hub.log (winapp.mjs startedByOf).
const STARTED = { signin: " (started at Windows sign-in)", start: " (started by its start task)", open: " (started from the Start menu)", sidecar: " (started by a sidecar)" };

/** What the hub prints when it starts. A terminal gets a single-use sign-in link; hub.log only the token's fingerprint. */
export function startupLines({ version, url, token, signInUrl = null, startedBy = null, autostarted = false, toTerminal = false }) {
  return [
    `Agent Hub ${version} listening on ${url}${STARTED[startedBy ?? (autostarted ? "sidecar" : "")] || ""}`,
    toTerminal && signInUrl
      ? `Open this link to sign this browser in (it works once, for 15 minutes):\n  ${signInUrl}`
      : `To sign a browser in, open Agent Hub from the Start menu, or run \`npm run url\` in the agent-hub folder (agent token ${tokenFingerprint(token)}).`,
  ];
}

/** Replaces the token in a log an older hub wrote. Returns how many copies it replaced. */
export function scrubToken(file, token) {
  if (!token) return 0;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return 0;
  }
  const parts = text.split(token);
  if (parts.length === 1) return 0;
  fs.writeFileSync(file, parts.join(`[token ${tokenFingerprint(token)}]`));
  return parts.length - 1;
}

/**
 * Keeps a log under `max` bytes: its contents move to <file>.1 (replacing the older one), and the file is emptied in
 * place. The hub writes through a handle the sidecar opened for appending, which keeps writing to the same file.
 */
export function rotateLog(file, max = LOG_MAX_BYTES) {
  try {
    if (fs.statSync(file).size <= max) return false;
    fs.copyFileSync(file, `${file}.1`);
    fs.truncateSync(file, 0);
    return true;
  } catch {
    return false;
  }
}

/** At start: no copy of the token left in any of the hub's logs, and hub.log under its size. */
export function tidyLogs(home, token, max = LOG_MAX_BYTES) {
  const scrubbed = LOG_FILES.reduce((n, f) => n + scrubToken(path.join(home, f), token), 0);
  const rotated = rotateLog(path.join(home, "hub.log"), max);
  return { scrubbed, rotated };
}
