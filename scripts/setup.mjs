// `npm run setup`: everything Agent Hub needs on this machine, safe to run again. No admin rights, no Windows service,
// no Windows or Edge policy, and nothing outside your own user profile and this folder.
//   - The sidecar extension, which loads into every new Copilot session (what `npm run install-extension` does).
//   - ~/.agent-hub/launch.json, which says how to start the hub.
//   - On Windows, two Task Scheduler tasks of your own: "Agent Hub (<you>)" starts the hub when you sign in to Windows
//     and opens its window; "Agent Hub start (<you>)" starts the hub when a session's sidecar finds it down, or when
//     the hub restarts after an update. Either way the hub runs outside every Copilot session, so it doesn't stop
//     when one does.
//   - A Start menu entry, Agent Hub, that opens the window: Microsoft Edge's app window, in your Default Edge profile
//     or the one --edge-profile picked. The entry carries the window's taskbar identity, so the taskbar shows the
//     window as Agent Hub, and pinning either one pins the entry.
// Then it opens the window (starting the hub), and prints a single-use sign-in link for another browser.
//   npm run setup -- --no-window-at-sign-in   the hub still starts at sign-in, the window doesn't
//   npm run setup -- --window-at-sign-in      the window opens at sign-in again (the default)
//   npm run setup -- --edge-profile "Profile 1"   the window opens in that Edge profile (a folder in Edge's User Data);
//                                             setup keeps it when it runs again
//   npm run setup -- --no-open                doesn't open the window now (it starts the hub)
//   npm run setup -- --no-link                prints no sign-in link
//   npm run uninstall                         removes all of the above; your data in ~/.agent-hub stays
// It writes only this machine's paths and defaults: no settings travel from one machine to another.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { READY_MS, edgeProfileFolder, edgeUserData, findEdge, health, hubPort, windowAppId } from "../app/launch.mjs";
import { loadOrCreateSignInKey, signInCode } from "../hub/auth.mjs";
import { DEFAULT_PORT, VERSION, hubHome, loadOrCreateToken } from "../hub/config.mjs";
import { SCHTASKS, appOf, readLaunch, runTask, writeLaunch } from "../hub/winapp.mjs";
import { installSidecar, launchPort, removeSidecar, sidecarDir, writeLaunchFor } from "./install-extension.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sys32 = (...p) => path.join(process.env.SystemRoot || "C:\\Windows", "System32", ...p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The user name as it goes into a task's name: letters, digits, dots, dashes and underscores. */
export function taskUser(name = os.userInfo().username) {
  return String(name || "").replace(/[^\w.-]/g, "_").slice(0, 60) || "user";
}

/**
 * "" for the usual hub home (~/.agent-hub). Another one (AGENT_HUB_HOME: a second hub, or a test) gets tasks and a Start
 * menu entry of its own, named with this: the first 6 hex digits of its path's SHA-256.
 */
export function installSuffix(home = hubHome()) {
  const key = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return key(home) === key(path.join(os.homedir(), ".agent-hub")) ? "" : crypto.createHash("sha256").update(key(home)).digest("hex").slice(0, 6);
}

export function taskNames(user = taskUser(), suffix = "") {
  const who = suffix ? `${user} ${suffix}` : user;
  return { signin: `Agent Hub (${who})`, start: `Agent Hub start (${who})` };
}

/** The Start menu entry; null without %APPDATA% (Windows always sets it). */
export function startMenuShortcut(env = process.env, suffix = "") {
  if (!env.APPDATA) return null;
  return path.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", `Agent Hub${suffix ? ` (${suffix})` : ""}.lnk`);
}

/**
 * The Edge profile the window opens in: the one asked for (--edge-profile), else the one setup recorded before, so
 * running setup again doesn't move the window (and its taskbar pin), else Default; each as Edge spells its folder.
 * `matches`: the window will have that profile's taskbar ID, because the launcher names a profile that's there, or
 * Edge has no profiles yet and makes Default first. { profile, matches, problem }
 */
export function chooseProfile({ asked = null, recorded = null, userData = edgeUserData(), readdir, exists = fs.existsSync } = {}) {
  const find = (name) => edgeProfileFolder(userData, name, { readdir, exists });
  const kept = find(recorded) || find("Default");
  const fresh = !userData || !exists(userData);
  const fallback = kept
    ? { profile: kept, matches: true, problem: null }
    : fresh
      ? { profile: "Default", matches: true, problem: null }
      : { profile: "Default", matches: false, problem: "Edge has no Default profile here, so the window opens in the profile you used last, and its taskbar button may read Microsoft Edge. Pick one: npm run setup -- --edge-profile \"Profile 1\"" };
  if (asked === null || asked === undefined) return fallback;
  // Before Edge has made any profile, Default is the one it makes first.
  const got = find(asked) || (fresh && String(asked).toLowerCase() === "default" ? "Default" : null);
  if (got) return { profile: got, matches: true, problem: null };
  const missing = `Edge has no profile "${asked}" (a folder with its Preferences in ${userData || "Edge's User Data"})`;
  return { ...fallback, problem: fallback.matches ? `${missing}, so the window stays in "${fallback.profile}"` : `${missing}. ${fallback.problem}` };
}

/**
 * Arguments as a Windows program reads its command line (the C runtime's rules): quoted when they hold a space or a
 * quote, with backslashes doubled before a quote and before the closing quote.
 */
export function commandLine(args) {
  return args.map((value) => {
    const a = String(value);
    if (a !== "" && !/[\s"]/.test(a)) return a;
    let out = "\"";
    let slashes = 0;
    for (const ch of a) {
      if (ch === "\\") {
        slashes += 1;
        continue;
      }
      out += ch === "\"" ? `${"\\".repeat(slashes * 2 + 1)}"` : `${"\\".repeat(slashes)}${ch}`;
      slashes = 0;
    }
    return `${out}${"\\".repeat(slashes * 2)}"`;
  }).join(" ");
}

/**
 * Why Windows wouldn't pass these paths on as they are, or null: a % reads as a variable to Task Scheduler, a
 * shortcut and Windows Script Host alike.
 */
export function pathProblem(paths) {
  const bad = paths.find((p) => String(p).includes("%"));
  return bad ? `${bad} has a %, which Windows reads as a variable there` : null;
}

/** Whether setup installs (and uninstall removes) the sidecar every Copilot session loads: only for the usual hub home, or a Copilot home of its own. */
export function ownsSidecar(home = hubHome(), env = process.env) {
  return !installSuffix(home) || !!env.COPILOT_HOME;
}

/**
 * What Windows runs for a launcher mode: hidden through Windows Script Host, or Node itself when that's off here.
 * `home` is passed on for a hub home that isn't the usual one.
 */
export function launcherCommand({ mode, node = process.execPath, hidden = true, base = root, home = null }) {
  const launcher = path.join(base, "app", "launch.mjs");
  // Resolved, a folder never ends in a separator, which would run into its closing quote.
  const tail = [mode, ...(home ? ["--home", path.resolve(home)] : [])];
  return hidden
    ? { command: sys32("wscript.exe"), args: ["//B", "//Nologo", "//E:jscript", path.join(base, "app", "hidden.js"), node, launcher, ...tail] }
    : { command: node, args: [launcher, ...tail] };
}

const xml = (s) => String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);

/**
 * A task that runs as you, only while you're signed in, with your normal rights (never elevated). On battery too,
 * with no time limit, at normal priority (tasks default to below normal). Several runs may overlap: the launcher
 * itself makes sure only one hub starts. `atLogon` adds the trigger: when you sign in, after 10 seconds.
 */
export function taskXml({ userId, description, command, args, cwd, atLogon = false }) {
  const trigger = atLogon ? `<LogonTrigger><Enabled>true</Enabled><UserId>${xml(userId)}</UserId><Delay>PT10S</Delay></LogonTrigger>` : "";
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Author>Agent Hub setup</Author><Description>${xml(description)}</Description></RegistrationInfo>
  <Triggers>${trigger}</Triggers>
  <Principals><Principal id="Author"><UserId>${xml(userId)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xml(command)}</Command><Arguments>${xml(commandLine(args))}</Arguments><WorkingDirectory>${xml(cwd)}</WorkingDirectory></Exec></Actions>
</Task>
`;
}

/** Your account's SID, which a task runs as and whose sign-in triggers it. */
function userId() {
  const r = spawnSync(sys32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  return /"(S-1-[0-9-]+)"/.exec(r.stdout || "")?.[1] || `${process.env.USERDOMAIN || os.hostname()}\\${os.userInfo().username}`;
}

/** Whether Windows Script Host runs here (an organization can turn it off), which keeps console windows away. */
function scriptHostWorks() {
  const r = spawnSync(sys32("cscript.exe"), ["//B", "//Nologo", "//E:jscript", path.join(root, "app", "hidden.js")], { windowsHide: true, timeout: 20_000 });
  return r.status === 0;
}

function createTask(name, text) {
  const file = path.join(os.tmpdir(), `agent-hub-task-${process.pid}-${crypto.randomBytes(4).toString("hex")}.xml`);
  // schtasks reads task XML as UTF-16.
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
  try {
    const r = spawnSync(SCHTASKS, ["/Create", "/TN", name, "/XML", file, "/F"], { encoding: "utf8", windowsHide: true });
    return { ok: r.status === 0, out: String(r.stderr || r.stdout || r.error?.message || "").trim() };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function deleteTask(name) {
  const exists = spawnSync(SCHTASKS, ["/Query", "/TN", name], { windowsHide: true, stdio: "ignore" }).status === 0;
  if (!exists) return false;
  return spawnSync(SCHTASKS, ["/Delete", "/TN", name, "/F"], { windowsHide: true, stdio: "ignore" }).status === 0;
}

// Sets and reads back a shortcut's System.AppUserModel.ID through the shell's property store for it.
const SHORTCUT_APP_ID_CS = `using System;
using System.Runtime.InteropServices;
public static class AgentHubShortcut {
  [StructLayout(LayoutKind.Sequential, Pack = 4)] struct PROPERTYKEY { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Explicit, Size = 24)] struct PROPVARIANT { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr p; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    [PreserveSig] int GetCount(out uint c);
    [PreserveSig] int GetAt(uint i, out PROPERTYKEY k);
    [PreserveSig] int GetValue(ref PROPERTYKEY k, out PROPVARIANT v);
    [PreserveSig] int SetValue(ref PROPERTYKEY k, ref PROPVARIANT v);
    [PreserveSig] int Commit();
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHGetPropertyStoreFromParsingName(string path, IntPtr bc, int flags, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);
  [DllImport("ole32.dll")] static extern int PropVariantClear(ref PROPVARIANT v);
  static PROPERTYKEY AppIdKey() { return new PROPERTYKEY { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 }; }
  static IPropertyStore Open(string lnk, int flags) {
    var iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
    IPropertyStore store;
    SHGetPropertyStoreFromParsingName(lnk, IntPtr.Zero, flags, ref iid, out store);
    return store;
  }
  public static string SetAppId(string lnk, string id) {
    var store = Open(lnk, 2);
    var key = AppIdKey();
    var value = new PROPVARIANT { vt = 31, p = Marshal.StringToCoTaskMemUni(id) };
    try {
      Marshal.ThrowExceptionForHR(store.SetValue(ref key, ref value));
      Marshal.ThrowExceptionForHR(store.Commit());
    } finally {
      PropVariantClear(ref value);
      Marshal.ReleaseComObject(store);
    }
    store = Open(lnk, 0);
    try {
      PROPVARIANT read;
      Marshal.ThrowExceptionForHR(store.GetValue(ref key, out read));
      string got = read.vt == 31 ? Marshal.PtrToStringUni(read.p) : null;
      PropVariantClear(ref read);
      return got;
    } finally {
      Marshal.ReleaseComObject(store);
    }
  }
}`;

/** Runs a PowerShell script (Windows PowerShell, so it's there on every Windows) and returns spawnSync's result. */
function powershell(lines, timeout) {
  // No progress records: redirected, Windows PowerShell writes them to stderr, as it does its errors.
  return spawnSync(sys32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
    Buffer.from(["$ProgressPreference = 'SilentlyContinue'", ...lines].join("\n"), "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true, timeout });
}

/**
 * What a PowerShell run said went wrong, from its stderr, when its script couldn't say so itself: redirected, Windows
 * PowerShell writes CLIXML there, and its first error record is the error's first line as a console shows it (its
 * newlines encoded as _x000D__x000A_); other output's first line.
 */
export function psErrorText(stderr) {
  const s = String(stderr || "").trim();
  if (!s.startsWith("#< CLIXML")) return s.split(/\r?\n/)[0] || "";
  const first = /<S S="Error">([\s\S]*?)<\/S>/.exec(s)?.[1] ?? "";
  const entities = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
  return first.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => entities[name]).replace(/\s+/g, " ").trim();
}

const encoded = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/**
 * A script whose errors come back whole, as one stdout line after `marker`: what Windows PowerShell writes to stderr
 * is wrapped at a console's width.
 */
const reporting = (marker, lines) => ["$ErrorActionPreference = 'Stop'", "try {", ...lines.map((l) => `  ${l}`), `} catch { '${marker}' + ($_.Exception.Message -replace '\\s+', ' '); exit 1 }`];
const reported = (stdout, marker) => new RegExp(`^${marker}(.*)$`, "m").exec(String(stdout || ""))?.[1]?.trim() || null;
// spawnSync's timeout is the one thing that kills it.
const spawnProblem = (r) => (r.error ? (r.signal ? "PowerShell took too long" : r.error.message) : null);

/**
 * Writes a shortcut through PowerShell's WScript.Shell; the values travel base64-encoded, so nothing needs quoting.
 * With `appId`, it then gives the shortcut that AppUserModelID (the window's, windowAppId), which only names the
 * window's taskbar button: if that fails the shortcut still works, and `appIdError` says why. Returns
 * { ok, out, appId, appIdError }, `appId` being the one the shortcut reads back with, when it's the one given.
 */
export function createShortcut({ lnk, command, args, icon, description, appId = null }) {
  const r = powershell(reporting("shortcut-error:", [
    `$v = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded({ lnk, command, args: commandLine(args), cwd: root, icon: `${icon},0`, description })}')) | ConvertFrom-Json`,
    "New-Item -ItemType Directory -Force -Path (Split-Path $v.lnk) | Out-Null",
    "$l = (New-Object -ComObject WScript.Shell).CreateShortcut($v.lnk)",
    "$l.TargetPath = $v.command; $l.Arguments = $v.args; $l.WorkingDirectory = $v.cwd; $l.IconLocation = $v.icon; $l.Description = $v.description",
    "$l.Save()",
  ]), 60_000);
  const ok = r.status === 0 && fs.existsSync(lnk);
  const made = { ok, out: ok ? "" : reported(r.stdout, "shortcut-error:") || spawnProblem(r) || psErrorText(r.stderr), appId: null, appIdError: null };
  return ok && appId ? { ...made, ...stampAppId(lnk, appId) } : made;
}

/**
 * Gives a shortcut an AppUserModelID and reads it back, in a PowerShell run of its own: compiling the C# takes it a
 * few seconds, longer on a busy machine, and the shortcut is made either way. { appId, appIdError }
 */
export function stampAppId(lnk, appId, timeout = 180_000) {
  const r = powershell(reporting("appid-error:", [
    `$v = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded({ lnk, appId })}')) | ConvertFrom-Json`,
    `$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(SHORTCUT_APP_ID_CS, "utf8").toString("base64")}'))`,
    "Add-Type -TypeDefinition $cs",
    "'appid:' + [AgentHubShortcut]::SetAppId($v.lnk, $v.appId)",
  ]), timeout);
  const stamped = reported(r.stdout, "appid:");
  if (stamped === appId) return { appId, appIdError: null };
  return { appId: null, appIdError: reported(r.stdout, "appid-error:") || spawnProblem(r) || psErrorText(r.stderr) || `it reads back as ${stamped || "nothing"}` };
}

async function waitReady(base, ms) {
  const until = Date.now() + ms;
  for (;;) {
    const h = await health(base);
    if (h.ready || Date.now() >= until) return h;
    await sleep(500);
  }
}

function parseArgs(argv) {
  const has = (f) => argv.includes(f);
  const atSignIn = has("--no-window-at-sign-in") ? false : has("--window-at-sign-in") ? true : undefined;
  const at = argv.indexOf("--edge-profile");
  return { uninstall: has("--uninstall"), atSignIn, open: !has("--no-open"), link: !has("--no-link"), edgeProfile: at >= 0 ? String(argv[at + 1] ?? "") : null };
}

async function setup(opts) {
  const home = hubHome();
  const say = (line) => console.log(line);
  say(`Agent Hub ${VERSION} setup`);
  // Two hubs can't share a port: a second hub home needs one of its own, before anything is written for it.
  const suffix = installSuffix(home);
  if (suffix && launchPort() === (Number(readLaunch(path.join(os.homedir(), ".agent-hub"))?.port) || DEFAULT_PORT)) {
    say(`This hub home would share port ${launchPort()} with the usual one (~/.agent-hub). Set AGENT_HUB_PORT to another port and run npm run setup again.`);
    return;
  }
  fs.mkdirSync(home, { recursive: true });
  loadOrCreateToken(home);
  // Before anything signs a link with it (the window's launcher and the link setup prints).
  loadOrCreateSignInKey(home);

  // Every Copilot session loads the one sidecar there is, and it reports to the usual hub home: a second hub (another
  // AGENT_HUB_HOME) leaves it alone unless it has a Copilot home of its own.
  if (ownsSidecar(home)) say(`- Sidecar: ${installSidecar()} (loads into every new Copilot session; running ones pick it up when they restart or reload extensions)`);
  else say(`- Sidecar: left as it is (${sidecarDir()}): every Copilot session loads it, and it reports to the usual hub, not ${home}. Set COPILOT_HOME to give this hub one of its own.`);
  const before = appOf(readLaunch(home));
  const recordedProfile = readLaunch(home)?.app?.profile ?? null;
  const recordedAppId = readLaunch(home)?.app?.appId ?? null;
  writeLaunchFor({ autostart: readLaunch(home)?.autostart !== false });

  if (process.platform !== "win32") {
    say(`- launch.json: ${path.join(home, "launch.json")}`);
    say("The app window and the start at sign-in are Windows-only. Start the hub with `npm start`; a running session's sidecar starts it too.");
    return;
  }
  const problem = pathProblem([process.execPath, root, path.resolve(home)]);
  if (problem) {
    say(`- No tasks or Start menu entry: ${problem}. Move it to a folder without one and run npm run setup again; sidecars still start the hub.`);
    return;
  }

  const hidden = scriptHostWorks();
  if (!hidden) say("  Windows Script Host is off on this machine, so the tasks run Node directly: a console window shows for a moment when they do.");
  const node = process.execPath;
  const names = taskNames(taskUser(), suffix);
  const forHome = suffix ? home : null;
  const who = userId();
  const made = {};
  const port = hubPort(home, readLaunch(home));
  const atSignIn = opts.atSignIn ?? before?.atSignIn ?? true;
  for (const [mode, name, atLogon, description] of [
    ["signin", names.signin, true, `Starts Agent Hub, your Copilot sessions' dashboard on http://127.0.0.1:${port}, when you sign in to Windows, and opens its window unless you turned that off in its Settings. Made by npm run setup in ${root}; npm run uninstall removes it.`],
    ["start", names.start, false, `Starts Agent Hub when a Copilot session's sidecar finds it down, or when it restarts after an update, so that it runs outside every Copilot session. Made by npm run setup in ${root}; npm run uninstall removes it.`],
  ]) {
    const { command, args } = launcherCommand({ mode, node, hidden, home: forHome });
    const r = createTask(name, taskXml({ userId: who, description, command, args, cwd: root, atLogon }));
    made[mode] = r.ok;
    say(r.ok
      ? `- Task "${name}": ${atLogon ? `starts the hub when you sign in to Windows${atSignIn ? ", and opens its window" : " (the window doesn't open then)"}` : "starts the hub when a session's sidecar finds it down, or after an update"}`
      : `- Task "${name}" couldn't be made: ${r.out || "schtasks failed"}. Sidecars still start the hub, inside their session.`);
  }

  const edge = findEdge(null);
  const { profile, matches: idMatches, problem: profileProblem } = chooseProfile({ asked: opts.edgeProfile, recorded: recordedProfile });
  // A second hub home's window gets the usual one's ID (the port isn't part of it), so only the usual entry carries it.
  const appId = edge && !suffix && idMatches ? windowAppId({ edge, profile }) : null;
  const lnk = startMenuShortcut(process.env, suffix);
  const { command, args } = launcherCommand({ mode: "open", node, hidden, home: forHome });
  const shortcut = lnk
    ? createShortcut({ lnk, command, args, icon: path.join(root, "app", "agent-hub.ico"), description: "Open Agent Hub, your Copilot sessions' dashboard", appId })
    : { ok: false, out: "%APPDATA% isn't set, so there's no Start menu folder to put it in" };
  say(shortcut.ok ? `- Start menu: Agent Hub (${lnk})${shortcut.appId ? ": the taskbar shows its window as Agent Hub" : ""}` : `- The Start menu entry couldn't be made: ${shortcut.out || "PowerShell failed"}.`);
  if (shortcut.ok && shortcut.appIdError) say(`  Its window's taskbar button may read Microsoft Edge: the entry's taskbar ID couldn't be set (${shortcut.appIdError}).`);

  writeLaunch(home, {
    app: {
      atSignIn,
      tasks: { signin: made.signin ? names.signin : undefined, start: made.start ? names.start : undefined },
      shortcut: shortcut.ok ? lnk : undefined,
      edge: edge ?? undefined,
      profile,
      // The taskbar ID the Start menu entry carries, as read back from it: a pin made before it changed lacks it.
      appId: shortcut.appId ?? undefined,
      hidden,
      root,
      node,
      version: VERSION,
    },
  });
  say(`- launch.json: ${path.join(home, "launch.json")} (the window ${atSignIn ? "opens" : "doesn't open"} when you sign in: Settings → Hub changes that)`);
  if (edge) {
    if (profileProblem) say(`  ${profileProblem}.`);
    if (idMatches) say(`  The window opens in your Edge profile "${profile}". To use another one: npm run setup -- --edge-profile "Profile 1" (its folder's name in Edge's User Data).`);
    // A pin is a copy of the entry from when it was made: one from before the entry had this ID opens a button of its own.
    if (shortcut.appId && before && shortcut.appId !== recordedAppId) say("  If you pinned Agent Hub to the taskbar before, unpin it and pin it again, so the pin and the window share one button.");
  } else say("  Microsoft Edge wasn't found: the window needs it. The dashboard still works in any browser.");

  const base = `http://127.0.0.1:${hubPort(home, readLaunch(home))}`;
  if (fs.existsSync(path.join(home, "disabled"))) {
    say("The kill switch is on, so nothing starts the hub. `npm run enable` turns it off.");
    return;
  }
  // The window opens the way the Start menu entry does (Explorer runs it), so neither it nor a hub it starts belongs to
  // this terminal. Without the window, the start task starts the hub; without that either, the launcher does, from here.
  const opening = opts.open && shortcut.ok && edge;
  if (opening) spawnSync(path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), [lnk], { windowsHide: true, stdio: "ignore" });
  else if (!(await health(base)).up) {
    if (made.start) await runTask(names.start);
    else {
      const { command: cmd, args: argv } = launcherCommand({ mode: "start", node, hidden: false, home: forHome });
      spawn(cmd, argv, { detached: true, windowsHide: true, stdio: "ignore" }).unref();
    }
  }
  const h = await waitReady(base, READY_MS.open);
  say(h.ready ? `- Hub: running on ${base} (${h.version || "?"})` : `- The hub didn't answer on ${base} yet: ${path.join(home, "hub.log")} says why.`);
  if (opening) say("Opening the Agent Hub window…");
  if (opts.link && h.ready) {
    say("To sign in another browser, open this link in it (it works once, for 15 minutes):");
    say(`  ${base}/login?code=${signInCode(home)}`);
  }
  say("To remove all of this: npm run uninstall (your data in ~/.agent-hub stays).");
}

async function uninstall() {
  const home = hubHome();
  const launch = readLaunch(home);
  const app = appOf(launch);
  const removed = [];
  if (process.platform === "win32") {
    const suffix = installSuffix(home);
    const names = new Set([...Object.values(taskNames(taskUser(), suffix)), app?.tasks?.signin, app?.tasks?.start].filter(Boolean));
    for (const name of names) if (deleteTask(name)) removed.push(`task "${name}"`);
    for (const lnk of new Set([startMenuShortcut(process.env, suffix), app?.shortcut].filter(Boolean))) {
      if (fs.existsSync(lnk)) {
        fs.rmSync(lnk, { force: true });
        removed.push(`Start menu entry (${lnk})`);
      }
    }
  }
  if (fs.existsSync(sidecarDir()) && ownsSidecar(home)) {
    removeSidecar();
    removed.push(`the sidecar (${sidecarDir()})`);
  }
  if (launch) {
    fs.rmSync(path.join(home, "launch.json"), { force: true });
    removed.push("launch.json");
  }
  console.log(removed.length ? `Removed: ${removed.join(", ")}.` : "Nothing of Agent Hub's setup was here.");
  if (fs.existsSync(sidecarDir()) && !ownsSidecar(home)) console.log(`The sidecar stays (${sidecarDir()}): it reports to the usual hub, not this one.`);
  // The hub that's running, if it's this install's: hub.json names its pid, and it answers with the same one.
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(path.join(home, "hub.json"), "utf8"));
  } catch {}
  const h = info?.port ? await health(`http://127.0.0.1:${info.port}`) : { up: false };
  if (h.up && Number.isInteger(info.pid) && h.pid === info.pid) {
    try {
      process.kill(info.pid);
      console.log(`Stopped the hub (pid ${info.pid}).`);
    } catch (err) {
      console.log(`Couldn't stop the hub (pid ${info.pid}): ${err.message}`);
    }
  }
  console.log(`Your data stays in ${home} (hub.db, the token, the logs): delete that folder to remove it too.`);
  console.log("Running Copilot sessions keep the sidecar until they restart or reload extensions.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  (opts.uninstall ? uninstall() : setup(opts)).catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
