// Agent Hub as a Windows app (0.16): what `npm run setup` records in ~/.agent-hub/launch.json, and the Task Scheduler
// calls the hub, the launcher and setup share. The sidecar (extension.mjs) can't import this, and carries its own copy
// of the little it needs: the start task's name and `schtasks /Run`.
//
// launch.json's `app` section, which only setup writes (Settings changes `atSignIn`):
//   atSignIn  whether the window opens when you sign in to Windows (the hub starts then either way)
//   tasks     { signin, start }: "Agent Hub (<you>)" runs at sign-in, "Agent Hub start (<you>)" on request
//   shortcut  the Start menu entry; edge: Microsoft Edge; hidden: false when Windows Script Host is off here, so the
//             tasks run Node directly (and a console window shows for a moment)
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// A page of the dashboard a link may open at, such as "#/review": the window's `next`, checked by the hub too.
export const ROUTE_RE = /^#\/[A-Za-z0-9/_:.%-]{0,200}$/;
// A task name setup makes: letters, digits, spaces, dots, dashes, underscores and parentheses only.
export const TASK_NAME_RE = /^[\w .()-]{1,120}$/;
export const SCHTASKS = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");

/**
 * Which hub home a hub serves, as /healthz says it: a short hash of the home's path. A launcher leaves alone a hub that
 * answers its port for another home (a second install on the same port).
 */
export function homeId(home) {
  const key = process.platform === "win32" ? path.resolve(home).toLowerCase() : path.resolve(home);
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 12);
}

export function readLaunch(home) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(home, "launch.json"), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Writes launch.json with `patch` merged into what's there: keys at the top level, and `app` one level down, so
 * `npm run install-extension` keeps what setup wrote and Settings changes only `atSignIn`. A key set to undefined
 * goes. Written to a temporary file first, so a sidecar never reads half of it.
 */
export function writeLaunch(home, patch) {
  const before = readLaunch(home) || {};
  const next = { ...before, ...patch };
  if (patch.app && typeof patch.app === "object") next.app = { ...(before.app && typeof before.app === "object" ? before.app : {}), ...patch.app };
  for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
  if (next.app) for (const [k, v] of Object.entries(next.app)) if (v === undefined) delete next.app[k];
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, "launch.json");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      break;
    } catch (err) {
      // A sidecar reading it at that moment: try again shortly.
      if (i >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(err?.code)) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  return next;
}

/** launch.json's app section, checked, or null when setup hasn't made one here. */
export function appOf(launch) {
  const a = launch?.app;
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  const name = (n) => (typeof n === "string" && TASK_NAME_RE.test(n) ? n : null);
  const file = (p) => (typeof p === "string" && path.isAbsolute(p) ? p : null);
  return {
    atSignIn: a.atSignIn !== false,
    tasks: { signin: name(a.tasks?.signin), start: name(a.tasks?.start) },
    shortcut: file(a.shortcut),
    edge: file(a.edge),
    hidden: a.hidden !== false,
    // What the tasks and the shortcut run: this checkout's launcher, with this Node (setup writes them in).
    root: file(a.root),
    node: file(a.node),
  };
}

/**
 * Whether the app's tasks start the hub from `checkout`: they run its launcher with a Node that's there. A checkout
 * that moved, or a Node that changed since setup, needs `npm run setup` again.
 */
export function tasksRunHere(app, checkout) {
  const key = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return !!app?.root && !!app.node && key(app.root) === key(checkout) && fs.existsSync(app.node) && fs.existsSync(path.join(app.root, "app", "launch.mjs"));
}

function schtasks(args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve({ ok: false, out: "Task Scheduler is Windows-only" });
    try {
      execFile(SCHTASKS, args, { windowsHide: true, timeout: timeoutMs, encoding: "utf8" }, (err, stdout, stderr) => {
        resolve({ ok: !err, out: String(stderr || stdout || err?.message || "").trim() });
      });
    } catch (err) {
      resolve({ ok: false, out: String(err?.message || err) });
    }
  });
}

/** Whether this user has a task of this name. */
export async function taskExists(name) {
  return TASK_NAME_RE.test(String(name || "")) && (await schtasks(["/Query", "/TN", name])).ok;
}

/** Asks Task Scheduler to run a task now: { ok, out }. It starts outside the caller's process tree (and job). */
export function runTask(name) {
  if (!TASK_NAME_RE.test(String(name || ""))) return Promise.resolve({ ok: false, out: "not a task name setup makes" });
  return schtasks(["/Run", "/TN", name]);
}

/** How this hub was started, from what its starter said: the launcher's mode, a sidecar, or by hand. */
export function startedByOf(env = process.env) {
  const by = env.AGENT_HUB_STARTED_BY;
  if (by === "signin" || by === "start" || by === "open") return by;
  return env.AGENT_HUB_AUTOSTARTED ? "sidecar" : "hand";
}
