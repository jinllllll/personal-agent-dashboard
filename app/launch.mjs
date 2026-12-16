// Agent Hub's launcher (Windows). The Start menu entry and the two Task Scheduler tasks `npm run setup` creates run it
// through app/hidden.js, so it never opens a console window:
//   node app/launch.mjs start          starts the hub if it isn't running. This is the start task, which the sidecars
//                                      and the hub's own restart run: Task Scheduler starts it outside any Copilot
//                                      session, so it doesn't stop when one does.
//   node app/launch.mjs signin         the same at Windows sign-in, then opens the Agent Hub window unless that's off
//                                      (Settings → Hub, or `npm run setup -- --no-window-at-sign-in`).
//   node app/launch.mjs open [#/page]  the same from the Start menu, then opens the window.
// `--home <folder>` names a hub home other than the usual ~/.agent-hub (setup passes it for a second hub or a test).
// The window is Microsoft Edge's app window (msedge --app) in the Edge profile setup recorded (Default unless you
// picked another), so it shares that profile's sign-in, and the taskbar shows it as Agent Hub (windowAppId). It
// opens only once the hub answers, at a single-use sign-in link that signs it in if it isn't already.
// The kill switch (~/.agent-hub/disabled) stops all three from starting the hub: at sign-in nothing opens.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { signInCode } from "../hub/auth.mjs";
import { DEFAULT_PORT, hubHome } from "../hub/config.mjs";
import { windowsToast } from "../hub/notify.mjs";
import { ROUTE_RE, homeId } from "../hub/winapp.mjs";

export const MODES = ["start", "signin", "open"];
// The sidecar's autostart lock (extension.mjs): one starter at a time, stale after 10 s or once its process is gone.
export const LOCK_STALE_MS = 10_000;
// How long each mode waits for the hub to answer. Sign-in is slow on a busy machine.
export const READY_MS = { start: 90_000, signin: 180_000, open: 60_000 };
// The window's sign-in link is used at once, so it's short-lived.
export const WINDOW_CODE_MS = 2 * 60_000;
// Where the window opens. Its identity on the taskbar comes from this path (windowAppId).
export const WINDOW_PATH = "/login";
// An Edge profile's folder name under User Data: "Default", "Profile 1" and so on.
export const EDGE_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;
// Windows' limit on an AppUserModelID, as Chromium counts it.
const APP_ID_MAX = 64;
const LOG_MAX_BYTES = 256 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

const validPort = (n) => Number.isInteger(n) && n > 0 && n < 65536;
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
};

/**
 * Where the hub listens: the running hub's hub.json while its process is there, else launch.json, else 7788. (A hub
 * stopped without closing, at sign-out say, leaves its hub.json behind.)
 */
export function hubPort(home, launch) {
  const info = readJson(path.join(home, "hub.json"));
  const running = Number(info?.port);
  if (validPort(running) && alive(Number(info?.pid))) return running;
  const configured = Number(launch?.port);
  return validPort(configured) ? configured : DEFAULT_PORT;
}

/** The hub's /healthz: { up, ready, home }. A hub still starting answers with `starting: true`. */
export async function health(base, timeoutMs = 1500) {
  try {
    const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel?.();
      return { up: false, ready: false };
    }
    const body = await res.json().catch(() => ({}));
    return { up: true, ready: body?.starting !== true, pid: body?.pid ?? null, version: body?.version ?? null, home: typeof body?.home === "string" ? body.home : null };
  } catch {
    return { up: false, ready: false };
  }
}

/** True while another starter holds a fresh lock and is still running (the sidecar's rule). */
export function lockHeld(file, now = Date.now()) {
  try {
    if (now - fs.statSync(file).mtimeMs >= LOCK_STALE_MS) return false;
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    // A fresh lock without a pid is being written right now.
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Takes the lock with this process's pid in it, or returns false if another starter has it. */
export function acquireLock(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, "wx");
  } catch (err) {
    if (err?.code !== "EEXIST" || lockHeld(file)) return false;
    // Rename is atomic: of several starters replacing the same stale lock, only one moves it aside.
    const aside = `${file}.${process.pid}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      return false;
    }
    fs.rmSync(aside, { force: true });
    try {
      fd = fs.openSync(file, "wx");
    } catch {
      return false;
    }
  }
  try {
    fs.writeSync(fd, String(process.pid));
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

export function releaseLock(file) {
  try {
    if (fs.readFileSync(file, "utf8").trim() === String(process.pid)) fs.rmSync(file, { force: true });
  } catch {}
}

/** Why launch.json can't start the hub, or null. The sidecar checks the same. */
export function launchProblem(launch) {
  if (!launch) return "Agent Hub isn't set up here (no launch.json): run `npm run setup` in the agent-hub folder";
  const node = String(launch.node || "");
  const script = String(launch.script || "");
  if (!path.isAbsolute(node) || !path.isAbsolute(script) || path.basename(script) !== "server.mjs" || !fs.existsSync(node) || !fs.existsSync(script)) {
    return "launch.json doesn't name a Node and a hub that are there: run `npm run setup` in the agent-hub folder again";
  }
  return null;
}

/**
 * Starts `node hub/server.mjs` hidden and detached, its output appended to hub.log (or hub.autostart.log when hub.log
 * is locked), and says how it was started. Resolves the child, whose `exit` the caller may watch.
 */
export function spawnHub({ home, launch, mode, spawnFn = spawn }) {
  let out = null;
  for (const file of ["hub.log", "hub.autostart.log"]) {
    try {
      out = fs.openSync(path.join(home, file), "a");
      break;
    } catch {}
  }
  const env = { ...process.env, AGENT_HUB_STARTED_BY: mode, AGENT_HUB_HOME: home };
  delete env.AGENT_HUB_AUTOSTARTED;
  if (validPort(Number(launch.port))) env.AGENT_HUB_PORT = String(launch.port);
  // Task Scheduler and Explorer give the launcher only your saved environment: setup recorded a COPILOT_HOME of its own.
  if (typeof launch.copilotHome === "string" && path.isAbsolute(launch.copilotHome)) env.COPILOT_HOME = launch.copilotHome;
  try {
    const child = spawnFn(String(launch.node), [String(launch.script)], {
      cwd: path.dirname(path.dirname(String(launch.script))),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", out ?? "ignore", out ?? "ignore"],
      env,
    });
    child.unref?.();
    return child;
  } finally {
    if (out !== null) fs.closeSync(out);
  }
}

/** Microsoft Edge: the one launch.json names, else where Windows installs it. */
export function findEdge(launch, env = process.env, exists = fs.existsSync) {
  const under = (dir) => (dir ? path.join(dir, "Microsoft", "Edge", "Application", "msedge.exe") : null);
  const candidates = [launch?.app?.edge, under(env["ProgramFiles(x86)"]), under(env.ProgramFiles), under(env.LOCALAPPDATA)];
  return candidates.find((p) => typeof p === "string" && path.isAbsolute(p) && path.basename(p).toLowerCase() === "msedge.exe" && exists(p)) || null;
}

/** The address the window opens: a single-use sign-in link, which goes on to `route` (a signed-in window just goes). */
export function windowUrl(base, code, route = null) {
  return `${base}${WINDOW_PATH}?code=${encodeURIComponent(code)}${route && ROUTE_RE.test(route) ? `&next=${encodeURIComponent(route)}` : ""}`;
}

/** The Edge profile the window opens in: the one setup recorded, else Default. */
export function edgeProfile(launch) {
  const profile = launch?.app?.profile;
  return typeof profile === "string" && EDGE_PROFILE_RE.test(profile) ? profile : "Default";
}

/** Edge's User Data folder, where its profiles are; null without %LOCALAPPDATA%. */
export function edgeUserData(env = process.env) {
  return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Microsoft", "Edge", "User Data") : null;
}

/**
 * Edge profile `name`'s folder as Edge spells it, or null: a profile is a folder in User Data with its Preferences in
 * it (and not the profile picker's or a guest one). Edge's names are case-sensitive and Windows' folders aren't, so a
 * name in another case comes back as the folder is spelled: asked for as typed, Edge would add a second profile on
 * the same folder.
 */
export function edgeProfileFolder(userData, name, { readdir = (dir) => fs.readdirSync(dir), exists = fs.existsSync } = {}) {
  if (!userData || typeof name !== "string" || !EDGE_PROFILE_RE.test(name) || /^(System|Guest) Profile$/i.test(name)) return null;
  let entries;
  try {
    entries = readdir(userData);
  } catch {
    return null;
  }
  const folder = entries.find((e) => e === name) ?? entries.find((e) => typeof e === "string" && e.toLowerCase() === name.toLowerCase());
  return folder && EDGE_PROFILE_RE.test(folder) && exists(path.join(userData, folder, "Preferences")) ? folder : null;
}

/**
 * Chromium's AppUserModelID from its parts (shell_integration_win.cc): dotted, at most 64 characters, each part longer
 * than its share cut to its first and last halves, spaces as underscores.
 */
export function chromiumAppId(parts) {
  const share = Math.floor((APP_ID_MAX - (parts.length - 1)) / parts.length);
  return parts.map((p) => (p.length > share ? p.slice(0, Math.floor(share / 2)) + p.slice(p.length - Math.ceil(share / 2)) : p)).join(".").replace(/ /g, "_");
}

/**
 * The AppUserModelID Edge gives the window, which the taskbar groups and names it by: Edge's own ("MSEdge", for the
 * Edge Windows installs), the app's name (the host and path it opened at, `${host}_${path}`), and for a profile other
 * than Default its User Data and profile folder names. Setup gives the Start menu entry the same one, so the window's
 * button is Agent Hub's, with its name and icon, and pinning either pins the entry. Null when Edge is another one (an
 * install for one user, a preview channel), whose ID this can't tell.
 */
export function windowAppId({ edge, profile = "Default", env = process.env }) {
  const installed = [env["ProgramFiles(x86)"], env.ProgramFiles].filter(Boolean)
    .map((dir) => path.win32.join(dir, "Microsoft", "Edge", "Application", "msedge.exe").toLowerCase());
  if (typeof edge !== "string" || !installed.includes(path.win32.resolve(edge).toLowerCase()) || !EDGE_PROFILE_RE.test(profile)) return null;
  // The launcher's address is always on 127.0.0.1; the port isn't part of it.
  const parts = ["MSEdge", `127.0.0.1_${WINDOW_PATH}`];
  if (profile !== "Default") parts.push(`User Data.${profile}`.replace(/[^A-Za-z0-9.]/g, ""));
  return chromiumAppId(parts);
}

/**
 * Opens Edge's app window on the dashboard, in a named profile: without one Edge picks the last one used, and the
 * window's taskbar identity (windowAppId) would change with it. A profile that isn't there (removed in Edge since)
 * isn't named, or Edge would make it, empty: the window opens in the last one used instead.
 */
export function openWindow({ home, base, route = null, edge, profile = "Default", env = process.env, readdir, exists, spawnFn = spawn }) {
  const url = windowUrl(base, signInCode(home, { ttlMs: WINDOW_CODE_MS }), route);
  const folder = edgeProfileFolder(edgeUserData(env), EDGE_PROFILE_RE.test(profile) ? profile : "Default", { readdir, exists });
  const child = spawnFn(edge, [...(folder ? [`--profile-directory=${folder}`] : []), `--app=${url}`], { detached: true, stdio: "ignore" });
  child.unref?.();
  return child;
}

function logTo(home, mode) {
  const file = path.join(home, "launch.log");
  return (message) => {
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.truncateSync(file, 0);
    } catch {}
    try {
      fs.appendFileSync(file, `${new Date().toISOString()} ${mode} pid=${process.pid} ${message}\n`);
    } catch {}
  };
}

/**
 * Makes sure the hub runs: starts it when nothing answers and no other starter (a sidecar, another launcher) holds the
 * lock, then waits until it's ready. Resolves { started, ready, exited }.
 */
export async function ensureHub({ home, launch, mode, base, deps, log, readyMs = READY_MS[mode] }) {
  const lock = path.join(home, "autostart.lock");
  let child = null;
  let exited = null;
  let mine = false;
  if (!(await deps.health(base)).up) {
    mine = acquireLock(lock);
    if (mine) {
      // Another starter may have brought it up while this one took the lock.
      if (!(await deps.health(base)).up) {
        child = deps.spawnHub({ home, launch, mode });
        child.on?.("exit", (code) => {
          exited = code ?? -1;
        });
        child.on?.("error", (err) => {
          exited = -1;
          log(`couldn't start the hub: ${err?.message || err}`);
        });
        log(`started the hub (pid ${child.pid ?? "?"})`);
      }
    } else log("another starter holds the lock: waiting for its hub");
  }
  const until = deps.now() + readyMs;
  let ready = false;
  let other = false;
  try {
    for (;;) {
      const h = await deps.health(base);
      // Like the sidecar, the lock is kept until the new hub answers, so nobody starts a second one meanwhile.
      if (h.up && mine) {
        releaseLock(lock);
        mine = false;
      }
      if (isForeign(h, home)) {
        other = true;
        break;
      }
      if (h.ready) {
        ready = true;
        break;
      }
      if (exited !== null || deps.now() >= until) break;
      await deps.sleep(500);
    }
  } finally {
    if (mine) releaseLock(lock);
  }
  return { started: !!child, ready, exited, foreign: other };
}

/** A hub that answers this port for another hub home (one from before 0.16 doesn't say, and counts as this one). */
const isForeign = (h, home) => !!h?.up && typeof h.home === "string" && h.home !== homeId(home);

/**
 * One run of the launcher. `deps` replaces what it touches outside the hub's home, for tests: health, spawnHub,
 * openWindow, findEdge, toast, now and sleep. Resolves what happened: { started, ready, opened, why }.
 */
export async function run(mode, { home = hubHome(), route = null, deps = {} } = {}) {
  const d = { health, spawnHub, openWindow, findEdge, toast: windowsToast, now: Date.now, sleep, ...deps };
  if (!MODES.includes(mode)) throw new Error(`Usage: node app/launch.mjs ${MODES.join("|")} [#/page]`);
  fs.mkdirSync(home, { recursive: true });
  const log = logTo(home, mode);
  const say = (title, body, link = null) => d.toast({ title, body, link, tag: `launch-${mode}` }).catch((err) => log(`couldn't show a notification: ${err?.message || err}`));
  const launch = readJson(path.join(home, "launch.json"));
  const base = `http://127.0.0.1:${hubPort(home, launch)}`;
  const page = route && ROUTE_RE.test(route) ? route : null;
  let started = false;
  const done = (result) => {
    if (result.why) log(result.why);
    return { started, ...result };
  };

  if (fs.existsSync(path.join(home, "disabled"))) {
    // The kill switch: nothing starts the hub. From the Start menu, a hub that's running anyway still opens.
    const h = mode === "open" ? await d.health(base) : { up: false };
    if (!h.up || isForeign(h, home)) {
      if (mode === "open") await say("Agent Hub is turned off", "Its kill switch is on, so it doesn't start. To turn it back on, run npm run enable in the agent-hub folder.");
      return done({ ready: false, opened: false, why: "the kill switch is on: not starting the hub" });
    }
  } else {
    const problem = launchProblem(launch);
    if (problem) {
      if (mode !== "start") await say("Agent Hub can't start", `${problem.replace(/`/g, "")}.`);
      return done({ ready: false, opened: false, why: problem });
    }
    const hub = await ensureHub({ home, launch, mode, base, deps: d, log });
    started = hub.started;
    if (hub.foreign) {
      const why = `another Agent Hub, for another hub home, answers on ${base}: give this one a port of its own (AGENT_HUB_PORT) and run npm run setup again`;
      if (mode !== "start") await say("Agent Hub can't start", `${why[0].toUpperCase()}${why.slice(1)}.`);
      return done({ ready: false, opened: false, why });
    }
    if (!hub.ready) {
      const why = hub.exited !== null ? "the hub stopped as it started" : `the hub didn't answer within ${Math.round(READY_MS[mode] / 60_000)} minutes`;
      if (mode !== "start") await say("Agent Hub didn't start", `${why[0].toUpperCase()}${why.slice(1)}. hub.log in your .agent-hub folder says why.`);
      return done({ ready: false, opened: false, why });
    }
    if (mode === "start") return done({ ready: true, opened: false, why: started ? null : "the hub was already running" });
    if (mode === "signin" && launch.app?.atSignIn === false) return done({ ready: true, opened: false, why: "the window doesn't open at sign-in (turned off)" });
  }
  const edge = d.findEdge(launch);
  if (!edge) {
    await say("Agent Hub is running", "Microsoft Edge wasn't found to open its window: open the dashboard in your browser.", `${base}/`);
    return done({ ready: true, opened: false, why: "Microsoft Edge wasn't found" });
  }
  d.openWindow({ home, base, route: page, edge, profile: edgeProfile(launch) });
  log(`opened the window${page ? ` at ${page}` : ""}`);
  return done({ ready: true, opened: true, why: null });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  // node app/launch.mjs <mode> [#/page] [--home <hub home>]: setup passes --home for a hub home that isn't the usual one.
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--home");
  const home = at >= 0 && argv[at + 1] && path.isAbsolute(argv[at + 1]) ? path.resolve(argv[at + 1]) : hubHome();
  const rest = at >= 0 ? argv.filter((_, i) => i !== at && i !== at + 1) : argv;
  const [mode] = rest;
  const route = rest.find((a) => a.startsWith("#/")) || null;
  run(mode, { home, route }).then(() => process.exit(0), (err) => {
    try {
      fs.appendFileSync(path.join(home, "launch.log"), `${new Date().toISOString()} ${mode} pid=${process.pid} failed: ${err?.stack || err}\n`);
    } catch {}
    process.exit(1);
  });
}

export const LAUNCHER = fileURLToPath(import.meta.url);
