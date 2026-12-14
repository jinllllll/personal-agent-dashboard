// tools/release/lock.mjs: one lock for the work that moves main in the checkout the hub runs from. The release tool
// holds it while it commits, tags and pushes; the hub's self-update holds it while it fast-forwards, and skips a turn
// while anyone else holds it. It lives in the repo's common git dir, so every worktree sees the same lock.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

// A lock older than this, or held by a process that's gone, was left behind (a crash): it's taken over.
export const LOCK_STALE_MS = 2 * 3600_000;

/** The lock file for the repo at `root` (any worktree of it), or null when `root` isn't a git checkout. */
export function lockFile(root) {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8", windowsHide: true });
  return r.status === 0 && r.stdout.trim() ? path.join(r.stdout.trim(), "agent-hub.lock") : null;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

/** Who holds the lock ({ pid, what, at }), or null when it's free (a stale lock counts as free). */
export function lockHolder(file, now = Date.now()) {
  let held;
  try {
    held = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!held || !Number.isInteger(held.pid) || !Number.isFinite(held.at)) return null;
  if (now - held.at > LOCK_STALE_MS || !alive(held.pid)) return null;
  return held;
}

/**
 * Takes the lock for `what`, or returns null when someone else holds it. The result's release() lets it go (only if
 * it's still ours).
 */
export function acquireLock(file, what, now = Date.now()) {
  const mine = { pid: process.pid, what, at: now };
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, JSON.stringify(mine), { flag: "wx" });
      return {
        file,
        release() {
          try {
            const held = JSON.parse(fs.readFileSync(file, "utf8"));
            if (held.pid === mine.pid && held.at === mine.at) fs.rmSync(file, { force: true });
          } catch {}
        },
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (lockHolder(file, now)) return null;
      // Left behind: take it over.
      fs.rmSync(file, { force: true });
    }
  }
  return null;
}
