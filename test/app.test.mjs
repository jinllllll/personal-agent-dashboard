import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LOCK_STALE_MS, WINDOW_CODE_MS, acquireLock, chromiumAppId, edgeProfile, findEdge, hubPort, lockHeld, openWindow, run, spawnHub, windowAppId, windowUrl } from "../app/launch.mjs";
import { readSignInCode } from "../hub/auth.mjs";
import { appOf, homeId, readLaunch, startedByOf, tasksRunHere, writeLaunch } from "../hub/winapp.mjs";
import { commandLine, chooseProfile, createShortcut, launcherCommand, ownsSidecar, pathProblem, psErrorText, taskNames, taskUser, taskXml } from "../scripts/setup.mjs";
import { launchCopilotHome, launchPort } from "../scripts/install-extension.mjs";

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-app-test-"));
}
// A stand-in for Edge's User Data folder: what's in it, and which of those are profiles (they have their Preferences).
function fakeUserData(userData, profiles, others = []) {
  return {
    readdir: (dir) => {
      if (dir !== userData) throw Object.assign(new Error("no such folder"), { code: "ENOENT" });
      return [...profiles, ...others];
    },
    exists: (p) => p === userData || profiles.some((name) => p === path.join(userData, name, "Preferences")),
  };
}
// A launch.json whose Node and hub are there: this Node, and a stand-in hub/server.mjs.
function setUp(home, extra = {}) {
  const script = path.join(home, "checkout", "hub", "server.mjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, "");
  const launch = { node: process.execPath, script, port: 7788, autostart: true, ...extra };
  fs.writeFileSync(path.join(home, "launch.json"), JSON.stringify(launch));
  return launch;
}

/**
 * Stand-ins for what the launcher touches outside its home. The hub answers from the `upAt`-th health check on, and is
 * ready from the `readyAt`-th; a started hub may stop at once (`stops`, its exit code). Time moves only when it sleeps.
 */
function fakes({ upAt = 0, readyAt = upAt, stops = null } = {}) {
  let checks = 0;
  let now = 0;
  const calls = { spawned: [], windows: [], toasts: [] };
  return {
    calls,
    deps: {
      health: async () => {
        const n = checks++;
        return { up: n >= upAt, ready: n >= readyAt };
      },
      spawnHub: (opts) => {
        calls.spawned.push(opts);
        const child = Object.assign(new EventEmitter(), { pid: 4321 });
        if (stops !== null) queueMicrotask(() => child.emit("exit", stops));
        return child;
      },
      openWindow: (opts) => calls.windows.push(opts),
      findEdge: () => "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      toast: async (n) => calls.toasts.push(n),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  };
}

test("at sign-in the launcher starts the hub once, under the sidecars' lock, and opens the window once it's ready", async () => {
  const home = tempHome();
  try {
    setUp(home);
    const f = fakes({ upAt: 2, readyAt: 4 });
    const r = await run("signin", { home, deps: f.deps });
    assert.deepEqual([r.started, r.ready, r.opened], [true, true, true]);
    assert.deepEqual(f.calls.spawned.map((s) => s.mode), ["signin"]);
    assert.equal(f.calls.windows.length, 1, "one window, and only after the hub was ready");
    assert.equal(f.calls.windows[0].base, "http://127.0.0.1:7788");
    assert.equal(fs.existsSync(path.join(home, "autostart.lock")), false, "the lock goes once the hub answers");
    assert.match(fs.readFileSync(path.join(home, "launch.log"), "utf8"), /signin pid=\d+ started the hub \(pid 4321\)[\s\S]*opened the window/);
    assert.equal(f.calls.toasts.length, 0);

    // Turned off in Settings: the hub still starts at sign-in, and no window opens.
    writeLaunch(home, { app: { atSignIn: false } });
    const off = fakes({ upAt: 2 });
    const quiet = await run("signin", { home, deps: off.deps });
    assert.deepEqual([quiet.started, quiet.opened, off.calls.windows.length], [true, false, 0]);
    // The Start menu always opens it, and a hub that's running isn't started again.
    const menu = fakes();
    const opened = await run("open", { home, route: "#/review", deps: menu.deps });
    assert.deepEqual([opened.started, opened.opened, menu.calls.spawned.length, menu.calls.windows[0].route], [false, true, 0, "#/review"]);
    assert.equal(menu.calls.windows[0].profile, "Default", "Edge's Default profile when setup recorded none");
    writeLaunch(home, { app: { profile: "Profile 2" } });
    const other = fakes();
    await run("open", { home, deps: other.deps });
    assert.equal(other.calls.windows[0].profile, "Profile 2", "the profile setup recorded");
    // The start task (sidecars, the hub's own restart) never opens a window.
    const task = fakes({ upAt: 2 });
    assert.deepEqual([(await run("start", { home, deps: task.deps })).started, task.calls.windows.length], [true, 0]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the launcher leaves the hub to another starter that holds the lock, and takes over a stale one", async () => {
  const home = tempHome();
  try {
    setUp(home);
    const lock = path.join(home, "autostart.lock");
    // A sidecar (here: this live process) is starting the hub: no second one, and the window waits for that hub.
    fs.writeFileSync(lock, String(process.pid));
    assert.equal(lockHeld(lock), true);
    const f = fakes({ upAt: 5 });
    const r = await run("open", { home, deps: f.deps });
    assert.deepEqual([r.started, r.opened, f.calls.spawned.length], [false, true, 0]);
    assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid), "and it leaves that starter's lock alone");
    // A lock older than 10 seconds is stale, whoever wrote it: the launcher takes it.
    const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
    fs.utimesSync(lock, old, old);
    assert.equal(lockHeld(lock), false);
    const g = fakes({ upAt: 2 });
    assert.equal((await run("start", { home, deps: g.deps })).started, true);
    assert.equal(fs.existsSync(lock), false);
    // Of two starters, only one gets a fresh lock.
    assert.equal(acquireLock(lock), true);
    assert.equal(acquireLock(lock), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a hub that doesn't come up: at sign-in and from the Start menu a notification says so, never a broken window", async () => {
  const home = tempHome();
  try {
    setUp(home);
    const never = fakes({ upAt: Infinity });
    const r = await run("signin", { home, deps: never.deps });
    assert.deepEqual([r.ready, r.opened, never.calls.windows.length], [false, false, 0]);
    assert.deepEqual(never.calls.toasts.map((t) => t.title), ["Agent Hub didn't start"]);
    assert.match(never.calls.toasts[0].body, /didn't answer within 3 minutes\. hub\.log in your \.agent-hub folder says why/);
    assert.equal(fs.existsSync(path.join(home, "autostart.lock")), false, "its lock doesn't outlive the attempt");
    // One that stops as it starts is said at once.
    const stops = fakes({ upAt: Infinity, stops: 1 });
    assert.equal((await run("open", { home, deps: stops.deps })).why, "the hub stopped as it started");
    // The start task has nobody to tell: it only logs.
    const quiet = fakes({ upAt: Infinity });
    await run("start", { home, deps: quiet.deps });
    assert.equal(quiet.calls.toasts.length, 0);
    assert.match(fs.readFileSync(path.join(home, "launch.log"), "utf8"), /start pid=\d+ the hub didn't answer within 2 minutes/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the kill switch: nothing starts the hub, and the window opens only on one that's running anyway", async () => {
  const home = tempHome();
  try {
    setUp(home);
    fs.writeFileSync(path.join(home, "disabled"), "");
    for (const mode of ["signin", "start"]) {
      const f = fakes();
      const r = await run(mode, { home, deps: f.deps });
      assert.deepEqual([r.started, r.opened, f.calls.spawned.length, f.calls.windows.length, f.calls.toasts.length], [false, false, 0, 0, 0], mode);
    }
    const down = fakes({ upAt: Infinity });
    assert.equal((await run("open", { home, deps: down.deps })).opened, false);
    assert.deepEqual([down.calls.spawned.length, down.calls.toasts[0].title], [0, "Agent Hub is turned off"]);
    const up = fakes();
    assert.deepEqual([(await run("open", { home, deps: up.deps })).opened, up.calls.spawned.length], [true, 0]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("without setup, or with a launch.json that names no Node and hub, the launcher starts nothing and says so", async () => {
  const home = tempHome();
  try {
    const none = fakes({ upAt: Infinity });
    const r = await run("open", { home, deps: none.deps });
    assert.deepEqual([r.started, none.calls.spawned.length], [false, 0]);
    assert.match(none.calls.toasts[0].body, /isn't set up here \(no launch\.json\): run npm run setup in the agent-hub folder/);
    fs.writeFileSync(path.join(home, "launch.json"), JSON.stringify({ node: "relative\\node.exe", script: path.join(home, "server.mjs") }));
    assert.match((await run("start", { home, deps: fakes({ upAt: Infinity }).deps })).why, /doesn't name a Node and a hub that are there/);
    await assert.rejects(run("install", { home, deps: none.deps }), /Usage/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the hub it starts is hidden and detached, logs to hub.log, and says it came from the launcher", () => {
  const home = tempHome();
  try {
    const launch = setUp(home, { copilotHome: path.join(home, "copilot") });
    let seen;
    const prev = process.env.AGENT_HUB_AUTOSTARTED;
    process.env.AGENT_HUB_AUTOSTARTED = "1";
    try {
      spawnHub({ home, launch, mode: "signin", spawnFn: (cmd, args, opts) => ((seen = { cmd, args, opts }), Object.assign(new EventEmitter(), { pid: 1, unref() {} })) });
    } finally {
      if (prev === undefined) delete process.env.AGENT_HUB_AUTOSTARTED;
      else process.env.AGENT_HUB_AUTOSTARTED = prev;
    }
    assert.deepEqual([seen.cmd, seen.args, seen.opts.detached, seen.opts.windowsHide], [process.execPath, [launch.script], true, true]);
    assert.equal(typeof seen.opts.stdio[1], "number", "its output goes to hub.log");
    assert.ok(fs.existsSync(path.join(home, "hub.log")));
    assert.deepEqual([seen.opts.env.AGENT_HUB_STARTED_BY, seen.opts.env.AGENT_HUB_AUTOSTARTED], ["signin", undefined]);
    assert.deepEqual([seen.opts.env.AGENT_HUB_HOME, seen.opts.env.AGENT_HUB_PORT, seen.opts.env.COPILOT_HOME], [home, "7788", path.join(home, "copilot")], "what only launch.json can say");
    assert.equal(startedByOf(seen.opts.env), "signin");
    assert.deepEqual([startedByOf({ AGENT_HUB_AUTOSTARTED: "1" }), startedByOf({}), startedByOf({ AGENT_HUB_STARTED_BY: "evil" })], ["sidecar", "hand", "hand"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the window opens at a single-use sign-in link that goes on to a page of the dashboard, and nowhere else", () => {
  const home = tempHome();
  try {
    let seen;
    const before = Date.now();
    const userData = path.join("C:\\L", "Microsoft", "Edge", "User Data");
    const edgeHere = { env: { LOCALAPPDATA: "C:\\L" }, ...fakeUserData(userData, ["Default", "Profile 3"], ["Crashpad"]) };
    openWindow({ home, base: "http://127.0.0.1:7788", route: "#/review", edge: "C:\\Edge\\msedge.exe", ...edgeHere, spawnFn: (cmd, args, opts) => ((seen = { cmd, args, opts }), { unref() {} }) });
    assert.equal(seen.cmd, "C:\\Edge\\msedge.exe");
    assert.equal(seen.opts.windowsHide, undefined, "the window shows");
    assert.equal(seen.args[0], "--profile-directory=Default", "a named profile, so its taskbar identity doesn't follow the last one used");
    const url = new URL(seen.args.find((a) => a.startsWith("--app=")).replace(/^--app=/, ""));
    assert.deepEqual([url.origin, url.pathname, url.searchParams.get("next")], ["http://127.0.0.1:7788", "/login", "#/review"]);
    const code = readSignInCode(home, url.searchParams.get("code"));
    assert.ok(code.ok && code.exp - before <= WINDOW_CODE_MS + 1000, "a short-lived code");
    assert.equal(windowUrl("http://h", "c", "https://evil.example/"), "http://h/login?code=c");
    assert.equal(windowUrl("http://h", "c", "#/x\r\nSet-Cookie: a"), "http://h/login?code=c");
    assert.equal(windowUrl("http://h", "c", null), "http://h/login?code=c");
    const profiles = [];
    const open = (profile, where = edgeHere) => openWindow({ home, base: "http://127.0.0.1:7788", edge: "C:\\Edge\\msedge.exe", profile, ...where, spawnFn: (cmd, args) => (profiles.push(args.length > 1 ? args[0] : "(none)"), { unref() {} }) });
    // As Edge spells the folder; and a profile removed in Edge since, or a folder that isn't one, isn't asked for:
    // Edge would make it, empty.
    for (const profile of ["Profile 3", "profile 3", "..\\..\\x", "--app=https://evil.example/", "Profile 4", "Crashpad"]) open(profile);
    open("Default", { env: {}, ...fakeUserData(userData, ["Default"]) });
    assert.deepEqual(profiles, ["--profile-directory=Profile 3", "--profile-directory=Profile 3", "--profile-directory=Default", "--profile-directory=Default", "(none)", "(none)", "(none)"]);
    assert.deepEqual([edgeProfile(null), edgeProfile({ app: { profile: "Profile 1" } }), edgeProfile({ app: { profile: "a/b" } })], ["Default", "Profile 1", "Default"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the Start menu entry gets the AppUserModelID Edge gives the window, so the taskbar shows it as Agent Hub", () => {
  const env = { "ProgramFiles(x86)": "C:\\Program Files (x86)", ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  // Read off a real taskbar: the window in Edge's Default profile.
  assert.equal(windowAppId({ edge, env }), "MSEdge.127.0.0.1_/login");
  assert.equal(windowAppId({ edge: edge.toUpperCase(), profile: "Default", env }), "MSEdge.127.0.0.1_/login");
  assert.equal(windowAppId({ edge: "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", profile: "Profile 1", env }), "MSEdge.127.0.0.1_/login.UserData.Profile1");
  // Chromium's cut, as read off a real taskbar too: three parts get 20 characters each, kept from both ends.
  assert.equal(chromiumAppId(["MSEdge", "127.0.0.1_/aumid-test", "ahaumidud.Default"]), "MSEdge.127.0.0.1_aumid-test.ahaumidud.Default");
  assert.ok(chromiumAppId(["MSEdge", "x".repeat(100), "y".repeat(100)]).length <= 64);
  // An Edge whose ID this can't tell: installed for one user, a preview channel, or none.
  assert.equal(windowAppId({ edge: "C:\\Users\\u\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe", env }), null);
  assert.equal(windowAppId({ edge: "C:\\Program Files (x86)\\Microsoft\\Edge Beta\\Application\\msedge.exe", env }), null);
  assert.equal(windowAppId({ edge: null, env }), null);
  assert.equal(windowAppId({ edge, profile: "a/b", env }), null);
});

test("the window's Edge profile is Default, or the one --edge-profile picked, and running setup again keeps it", () => {
  const userData = path.join("C:\\L", "Microsoft", "Edge", "User Data");
  const edge = fakeUserData(userData, ["Default", "Profile 1", "Guest Profile"], ["Crashpad"]);
  const pick = (asked, recorded, where = edge) => chooseProfile({ asked, recorded, userData, ...where });
  assert.deepEqual(pick(null, null), { profile: "Default", matches: true, problem: null });
  assert.deepEqual(pick("Profile 1", null), { profile: "Profile 1", matches: true, problem: null });
  assert.deepEqual(pick("profile 1", null), { profile: "Profile 1", matches: true, problem: null }, "as Edge spells it: as typed, Edge would add a second profile on that folder");
  assert.deepEqual(pick(null, "Profile 1"), { profile: "Profile 1", matches: true, problem: null }, "kept, so a taskbar pin keeps matching");
  assert.deepEqual(pick(null, "Profile 7"), { profile: "Default", matches: true, problem: null }, "a recorded one that's gone");
  for (const asked of ["Profile 7", "Guest Profile", "Crashpad", "..\\Other", ""]) {
    const r = pick(asked, "Profile 1");
    assert.deepEqual([r.profile, r.matches], ["Profile 1", true], `${asked}: the window stays where it was`);
    assert.match(r.problem, /Edge has no profile/);
  }
  // Edge without a Default profile (removed, others kept): the window's ID can't be told, and setup says how to pick one.
  const noDefault = pick(null, null, fakeUserData(userData, ["Profile 1"]));
  assert.deepEqual([noDefault.profile, noDefault.matches], ["Default", false]);
  assert.match(noDefault.problem, /no Default profile.*--edge-profile/);
  const neither = pick("Profile 7", null, fakeUserData(userData, ["Profile 1"]));
  assert.equal(neither.matches, false);
  assert.match(neither.problem, /no profile "Profile 7".*no Default profile/);
  assert.doesNotMatch(neither.problem, /stays in/, "the window doesn't stay in a Default that isn't there");
  // Edge not run yet: the first profile it makes is Default.
  const fresh = { readdir: () => { throw Object.assign(new Error("no such folder"), { code: "ENOENT" }); }, exists: () => false };
  assert.deepEqual(pick(null, null, fresh), { profile: "Default", matches: true, problem: null });
  assert.deepEqual(pick("default", null, fresh), { profile: "Default", matches: true, problem: null }, "asked for the one Edge will make");
  assert.match(pick("Profile 1", null, fresh).problem, /no profile "Profile 1".*stays in "Default"/);
});

test("setup's Start menu entry carries the taskbar ID it was given, read back from the shortcut", { skip: process.platform !== "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-lnk-test-"));
  try {
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const base = { command: process.execPath, args: ["--version"], icon: path.join(repo, "app", "agent-hub.ico"), description: "Agent Hub test" };
    const stamped = createShortcut({ ...base, lnk: path.join(dir, "With id.lnk"), appId: "AgentHub.Test.127.0.0.1_/login" });
    assert.deepEqual([stamped.ok, stamped.appId, stamped.appIdError], [true, "AgentHub.Test.127.0.0.1_/login", null]);
    const plain = createShortcut({ ...base, lnk: path.join(dir, "Without.lnk") });
    assert.deepEqual([plain.ok, plain.appId, plain.appIdError], [true, null, null]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("what went wrong in a PowerShell run reads as its message, not the CLIXML Windows PowerShell writes to stderr", () => {
  const clixml = "#< CLIXML\r\n<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\"><S S=\"Error\">New-Item : Access to the path &apos;C:\\x&apos; is denied._x000D__x000A_</S><S S=\"Error\">At line:4 char:1_x000D__x000A_</S></Objs>";
  assert.equal(psErrorText(clixml), "New-Item : Access to the path 'C:\\x' is denied.");
  assert.equal(psErrorText("#< CLIXML\r\n<Objs Version=\"1.1.0.1\"></Objs>"), "", "no error record in it");
  assert.equal(psErrorText("plain text\r\nmore"), "plain text");
  assert.equal(psErrorText(null), "");
});

test("Edge is the one setup found, else where Windows installs it", () => {
  const there = new Set(["C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe", "D:\\Mine\\msedge.exe"]);
  const exists = (p) => there.has(p);
  const env = { "ProgramFiles(x86)": "C:\\PF86", ProgramFiles: "C:\\PF" };
  assert.equal(findEdge({ app: { edge: "D:\\Mine\\msedge.exe" } }, env, exists), "D:\\Mine\\msedge.exe");
  assert.equal(findEdge({ app: { edge: "D:\\Mine\\calc.exe" } }, env, exists), "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe", "only an msedge.exe");
  assert.equal(findEdge(null, {}, exists), null);
});

test("setup's tasks run as you, unelevated and only while you're signed in, on battery too, with no time limit", () => {
  const { command, args } = launcherCommand({ mode: "signin", node: "C:\\Program Files\\nodejs\\node.exe", base: "C:\\repos\\A&B hub" });
  assert.match(command, /wscript\.exe$/i);
  assert.deepEqual(args.slice(0, 3), ["//B", "//Nologo", "//E:jscript"]);
  assert.deepEqual(args.slice(-1), ["signin"]);
  assert.equal(commandLine(["a b", "c", ""]), '"a b" c ""');
  const xml = taskXml({ userId: "S-1-5-21-1", description: "Starts <Agent Hub>", command, args, cwd: "C:\\repos\\A&B hub", atLogon: true });
  for (const part of ["<LogonType>InteractiveToken</LogonType>", "<RunLevel>LeastPrivilege</RunLevel>", "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>", "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", "<Priority>5</Priority>",
    "<LogonTrigger><Enabled>true</Enabled><UserId>S-1-5-21-1</UserId><Delay>PT10S</Delay></LogonTrigger>", "Starts &lt;Agent Hub&gt;",
    "<WorkingDirectory>C:\\repos\\A&amp;B hub</WorkingDirectory>", "&quot;C:\\Program Files\\nodejs\\node.exe&quot;"]) assert.ok(xml.includes(part), part);
  assert.ok(!taskXml({ userId: "S-1-5-21-1", description: "", command, args, cwd: "C:\\x" }).includes("LogonTrigger"), "the start task has no trigger");
  // Without Windows Script Host, the tasks run Node itself.
  assert.deepEqual(launcherCommand({ mode: "start", node: "C:\\n\\node.exe", hidden: false, base: "C:\\x" }), { command: "C:\\n\\node.exe", args: [path.join("C:\\x", "app", "launch.mjs"), "start"] });
  assert.deepEqual(taskNames("numbat"), { signin: "Agent Hub (numbat)", start: "Agent Hub start (numbat)" });
  assert.deepEqual([taskUser("Bilby Q$"), taskUser("")], ["Bilby_Q_", "user"]);
});

test("launch.json: what install-extension writes keeps what setup wrote, and only setup's task names count", () => {
  const home = tempHome();
  try {
    writeLaunch(home, { node: "C:\\n\\node.exe", app: { atSignIn: true, tasks: { signin: "Agent Hub (numbat)", start: "Agent Hub start (numbat)" }, shortcut: "C:\\s\\Agent Hub.lnk" } });
    writeLaunch(home, { node: "C:\\m\\node.exe", autostart: true });
    writeLaunch(home, { app: { atSignIn: false } });
    const launch = readLaunch(home);
    assert.deepEqual([launch.node, launch.autostart, launch.app.atSignIn, launch.app.tasks.start], ["C:\\m\\node.exe", true, false, "Agent Hub start (numbat)"]);
    writeLaunch(home, { app: { shortcut: undefined } });
    assert.equal("shortcut" in readLaunch(home).app, false, "undefined removes a key");
    assert.deepEqual(fs.readdirSync(home), ["launch.json"], "no temporary file left");
    assert.deepEqual(appOf({ app: { tasks: { start: "x & del *", signin: "Agent Hub (n)" }, shortcut: "relative.lnk" } }).tasks, { signin: "Agent Hub (n)", start: null });
    assert.equal(appOf({ app: { shortcut: "relative.lnk" } }).shortcut, null);
    assert.equal(appOf({ node: "x" }), null);
    // The tasks count only while they run this checkout's launcher with a Node that's there.
    const checkout = path.join(home, "checkout");
    fs.mkdirSync(path.join(checkout, "app"), { recursive: true });
    fs.writeFileSync(path.join(checkout, "app", "launch.mjs"), "");
    const here = appOf({ app: { root: checkout, node: process.execPath } });
    assert.equal(tasksRunHere(here, checkout), true);
    assert.equal(tasksRunHere(here, path.join(home, "elsewhere")), false);
    assert.equal(tasksRunHere(appOf({ app: { root: checkout, node: path.join(home, "gone", "node.exe") } }), checkout), false);
    assert.equal(tasksRunHere(appOf({ app: { root: checkout } }), checkout), false, "setup before 0.16 wrote neither");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the tasks' and Start menu entry's command lines reach Node whole: spaces, a folder's last backslash, and no % that Windows would expand", () => {
  // As the C runtime reads it: backslashes doubled before a quote and before the closing quote.
  assert.equal(commandLine(["D:\\Agent Hub\\", "say \"hi\"", "C:\\x\\", ""]), '"D:\\Agent Hub\\\\" "say \\"hi\\"" C:\\x\\ ""');
  // A home with a trailing separator is passed resolved, so it never runs into its closing quote.
  const { args } = launcherCommand({ mode: "open", node: "C:\\n\\node.exe", base: "C:\\x", home: "D:\\Agent Hub\\" });
  assert.deepEqual(args.slice(-3), ["open", "--home", "D:\\Agent Hub"]);
  assert.match(pathProblem(["C:\\ok", "C:\\100%OS%\\hub"]), /C:\\100%OS%\\hub has a %/);
  assert.equal(pathProblem(["C:\\Program Files\\nodejs\\node.exe", "C:\\repos\\A&B hub"]), null);
});

test("a second hub home leaves the sidecar every Copilot session loads alone, unless it has a Copilot home of its own", () => {
  const usual = path.join(os.homedir(), ".agent-hub");
  assert.equal(ownsSidecar(usual, {}), true);
  assert.equal(ownsSidecar(path.join(os.tmpdir(), "another-hub"), {}), false);
  assert.equal(ownsSidecar(path.join(os.tmpdir(), "another-hub"), { COPILOT_HOME: path.join(os.tmpdir(), "copilot") }), true);
});

test("hidden.js hands a program the arguments Task Scheduler gave Windows Script Host, whole", { skip: process.platform !== "win32" }, async () => {
  const dir = tempHome();
  try {
    const wscript = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
    const reporter = path.join(dir, "report.cjs");
    const out = path.join(dir, "argv.json");
    // Written whole, then renamed: on a busy machine the test could read a file that's there but still empty.
    fs.writeFileSync(reporter, "const fs = require('fs'); const out = process.env.AGENT_HUB_TEST_OUT; fs.writeFileSync(out + '.tmp', JSON.stringify(process.argv.slice(2))); fs.renameSync(out + '.tmp', out);\n");
    const hidden = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "hidden.js");
    const sent = ["D:\\Agent Hub", "a&b c", "plain", "--home", "C:\\x y\\z"];
    // The command line exactly as a task or shortcut passes it on: verbatim, quoted by setup.
    const r = spawnSync(wscript, [commandLine(["//B", "//Nologo", "//E:jscript", hidden, process.execPath, reporter, ...sent])],
      { windowsVerbatimArguments: true, env: { ...process.env, AGENT_HUB_TEST_OUT: out }, timeout: 20_000 });
    if (r.status !== 0) return; // Windows Script Host is off here: setup then runs Node directly.
    for (let i = 0; i < 300 && !fs.existsSync(out); i++) await new Promise((res) => setTimeout(res, 100));
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), sent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a hub that answers the port for another hub home isn't this one's: no window on it, and setup's port advice", async () => {
  const home = tempHome();
  try {
    setUp(home);
    const f = fakes();
    f.deps.health = async () => ({ up: true, ready: true, home: homeId(path.join(home, "elsewhere")) });
    for (const mode of ["signin", "open"]) {
      const r = await run(mode, { home, deps: f.deps });
      assert.deepEqual([r.started, r.opened], [false, false], mode);
      assert.match(r.why, /another Agent Hub, for another hub home, answers on http:\/\/127\.0\.0\.1:7788: give this one a port of its own/);
    }
    assert.deepEqual([f.calls.spawned.length, f.calls.windows.length, f.calls.toasts.length], [0, 0, 2]);
    // Its own hub, or one from before 0.16 that doesn't say, opens as before.
    for (const said of [homeId(home), undefined]) {
      const g = fakes();
      g.deps.health = async () => ({ up: true, ready: true, home: said });
      assert.equal((await run("open", { home, deps: g.deps })).opened, true);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the launcher goes by launch.json's port when hub.json is left from a hub that's gone", () => {
  const home = tempHome();
  try {
    const launch = { port: 7799 };
    assert.equal(hubPort(home, launch), 7799);
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(path.join(home, "hub.json"), JSON.stringify({ port: 7788, pid: exited }));
    assert.equal(hubPort(home, launch), 7799, "a stale hub.json");
    fs.writeFileSync(path.join(home, "hub.json"), JSON.stringify({ port: 7811, pid: process.pid }));
    assert.equal(hubPort(home, launch), 7811, "the running hub's own port");
    assert.equal(hubPort(home, {}), 7811);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("running setup or install-extension again keeps the hub's port, unless AGENT_HUB_PORT names another", () => {
  assert.equal(launchPort({}, { port: 7790 }), 7790);
  assert.equal(launchPort({ AGENT_HUB_PORT: "7801" }, { port: 7790 }), 7801);
  assert.equal(launchPort({}, null), 7788);
  assert.equal(launchPort({ AGENT_HUB_PORT: "not a port" }, { port: 99999 }), 7788);
  // The Copilot home a hub started from Task Scheduler or the Start menu reads: what setup saw in COPILOT_HOME.
  assert.equal(launchCopilotHome({ COPILOT_HOME: "D:\\copilot2" }, null), path.resolve("D:\\copilot2"));
  assert.equal(launchCopilotHome({}, { copilotHome: "D:\\copilot2" }), "D:\\copilot2");
  assert.equal(launchCopilotHome({}, {}), undefined);
});

test("processes making the sign-in key at the same moment all sign with the same one", async () => {
  const home = tempHome();
  try {
    const auth = new URL("../hub/auth.mjs", import.meta.url).href;
    const script = `import { loadOrCreateSignInKey } from ${JSON.stringify(auth)}; process.stdout.write(loadOrCreateSignInKey(process.argv[1]));`;
    const one = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, home], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
    });
    const keys = await Promise.all(Array.from({ length: 6 }, one));
    assert.equal(new Set(keys).size, 1, "one key");
    assert.equal(fs.readFileSync(path.join(home, "signin.key"), "utf8").trim(), keys[0]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
