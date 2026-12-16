import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createUpdater, failingTests } from "../hub/updater.mjs";
import { startHub } from "../hub/server.mjs";
import { acquireLock, lockFile } from "../tools/release/lock.mjs";

// Made-up people only.
const as = (name, email) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });
const git = (cwd, args, who = as("Wombat Tester", "wombat@example.com")) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...who, GIT_TERMINAL_PROMPT: "0" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const configure = (dir) => {
  for (const [k, v] of [["user.name", "Wombat Tester"], ["user.email", "wombat@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) git(dir, ["config", k, v]);
};

/** The checkout a hub runs from, its team's main (a bare repo, its upstream) and a teammate's clone to land changes. */
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-update-test-"));
  const team = path.join(dir, "team.git");
  git(dir, ["init", "--quiet", "--bare", "--initial-branch=main", team]);
  const hub = path.join(dir, "hub");
  git(dir, ["init", "--quiet", "--initial-branch=main", hub]);
  configure(hub);
  fs.writeFileSync(path.join(hub, "app.txt"), "one\n");
  git(hub, ["add", "--all"]);
  git(hub, ["commit", "--quiet", "-m", "Start"]);
  git(hub, ["remote", "add", "team", team]);
  git(hub, ["push", "--quiet", "--set-upstream", "team", "main"]);
  const mate = path.join(dir, "mate");
  git(dir, ["clone", "--quiet", team, mate]);
  configure(mate);
  const land = (text, message, file = "app.txt") => {
    git(mate, ["fetch", "--quiet", "origin"]);
    git(mate, ["reset", "--quiet", "--hard", "origin/main"]);
    fs.writeFileSync(path.join(mate, file), text);
    git(mate, ["add", "--all"]);
    git(mate, ["commit", "--quiet", "-m", message], as("Quokka Teammate", "quokka@example.org"));
    git(mate, ["push", "--quiet", "origin", "main"]);
    return git(mate, ["rev-parse", "HEAD"]);
  };
  return { dir, hub, mate, land, head: () => git(hub, ["rev-parse", "HEAD"]) };
}

test("the hub updates itself from the team's main only after the tests pass there, and only by fast-forward", async () => {
  const { dir, hub, land, head } = setup();
  try {
    let state = {};
    const ran = [];
    let pass = true;
    const updater = createUpdater({
      root: hub,
      getState: () => state,
      setState: (p) => (state = { ...state, ...p }),
      runTests: async (where) => {
        ran.push({ where, text: fs.readFileSync(path.join(where, "app.txt"), "utf8") });
        return pass ? { ok: true, failing: [] } : { ok: false, failing: ["the wombat test"] };
      },
    });
    assert.equal((await updater.check()).status, "current");

    // A teammate's change lands: the tests run on it in a worktree of its own, then main fast-forwards.
    const two = land("two\n", "Second take");
    const start = head();
    const r = await updater.check();
    assert.deepEqual([r.status, r.from, r.to, r.commits.map((c) => [c.author, c.subject])], ["updated", start, two, [["Quokka Teammate", "Second take"]]]);
    assert.equal(head(), two);
    assert.deepEqual([ran.length, ran[0].text], [1, "two\n"]);
    assert.notEqual(path.resolve(ran[0].where), path.resolve(hub), "not where the hub runs");
    assert.equal(git(hub, ["worktree", "list"]).split("\n").length, 1, "and that worktree is gone");

    // Its tests fail: main stays, and that commit isn't tried again.
    pass = false;
    const three = land("three\n", "Third take");
    const failed = await updater.check();
    assert.deepEqual([failed.status, failed.failing, head(), state.failed], ["failed", ["the wombat test"], two, three]);
    assert.deepEqual([(await updater.check()).status, ran.length], ["failed-before", 2]);

    // Not while the release tool holds the lock, over local changes, or when main has commits of its own.
    pass = true;
    land("four\n", "Fourth take");
    const lock = acquireLock(lockFile(hub), "release");
    assert.match((await updater.check()).reason, /release is moving main/);
    lock.release();
    fs.writeFileSync(path.join(hub, "app.txt"), "local edit\n");
    assert.match((await updater.check()).reason, /changes that aren't committed/);
    git(hub, ["checkout", "--quiet", "--", "app.txt"]);
    fs.writeFileSync(path.join(hub, "mine.txt"), "mine\n");
    git(hub, ["add", "--all"]);
    git(hub, ["commit", "--quiet", "-m", "Mine"]);
    assert.match((await updater.check()).reason, /main has commits team\/main doesn't/);
    git(hub, ["reset", "--quiet", "--hard", two]);
    git(hub, ["checkout", "--quiet", "-b", "side"]);
    assert.match((await updater.check()).reason, /on side, not main/);
    git(hub, ["checkout", "--quiet", "main"]);
    assert.equal((await updater.check()).status, "updated");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("the hub's self-update puts what changed, or the failing test, in the bell, and restarts once after an update", async () => {
  const { dir, hub: root, land } = setup();
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  let restarts = 0;
  let pass = true;
  const hub = await startHub({
    home, copilotHome: home, appDbPath: null, tail: false, port: 0, writeHubInfo: false, notify: null, promptScan: false, log: () => {},
    selfUpdate: { root, restart: () => (restarts += 1), restartBlock: () => null, runTests: async () => (pass ? { ok: true, failing: [] } : { ok: false, failing: ["the numbat test"] }) },
  });
  try {
    const bell = () => hub.state().planner.nudges.recent.filter((n) => n.kind.startsWith("update")).map((n) => [n.kind, n.title, n.body]);
    land("two\n", "Second take");
    assert.equal((await hub.tickUpdate({ force: true })).status, "updated");
    assert.equal(restarts, 1);
    assert.deepEqual(bell().map((b) => b.slice(0, 2)), [["update", "Agent Hub updated from the team's main"]]);
    assert.match(bell()[0][2], /1 new commit, with the tests passing: Second take \(Quokka Teammate\)/);
    pass = false;
    land("three\n", "Third take");
    assert.equal((await hub.tickUpdate({ force: true })).status, "failed");
    assert.equal(restarts, 1, "a failed update doesn't restart the hub");
    assert.match(bell().find((b) => b[0] === "update-failed")[2], /Failing: the numbat test\. The hub stays as it is/);
    // A release (or a pull by hand) brings main to the team's main under the running hub: it restarts once to load it.
    git(root, ["merge", "--ff-only", "--quiet", "team/main"]);
    assert.equal((await hub.tickUpdate({ force: true })).status, "moved");
    assert.equal(restarts, 2);
    // Settings can turn it off.
    hub.planner.setSettings({ auto_update: false });
    assert.equal(await hub.tickUpdate({ force: true }), null);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("the self-update waits, moving nothing, while no sidecar would start the hub again after it closes", async () => {
  const { dir, hub: root, land, head } = setup();
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  let restarts = 0;
  let taskThere = false;
  // Started by hand (npm start), with no launch.json for a sidecar to start it again.
  const hub = await startHub({
    home, copilotHome: home, appDbPath: null, tail: false, port: 0, writeHubInfo: false, notify: null, promptScan: false, log: () => {},
    selfUpdate: { root, restart: () => (restarts += 1), runTests: async () => ({ ok: true, failing: [] }) },
    app: { taskExists: async (name) => taskThere && name === "Agent Hub start (wombat)" },
  });
  try {
    const before = head();
    land("two\n", "Second take");
    const r = await hub.tickUpdate({ force: true });
    assert.deepEqual([r.status, restarts, head()], ["skipped", 0, before]);
    assert.match(r.reason, /can't restart itself: no sidecar starts the hub again/);
    assert.match(hub.state().hub.update.waiting, /launch\.json is missing/);
    // A launch.json whose Node isn't there: no sidecar can start it.
    const mine = path.join(root, "hub", "server.mjs");
    fs.mkdirSync(path.dirname(mine), { recursive: true });
    fs.writeFileSync(mine, "");
    const launch = (o) => fs.writeFileSync(path.join(home, "launch.json"), JSON.stringify({ autostart: true, node: process.execPath, script: mine, ...o }));
    launch({ node: path.join(dir, "no-such-node.exe") });
    assert.match((await hub.tickUpdate({ force: true })).reason, /doesn't name a Node and a hub that are there/);
    // One for another folder's hub doesn't count either.
    const elsewhere = path.join(dir, "elsewhere", "hub", "server.mjs");
    fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
    fs.writeFileSync(elsewhere, "");
    launch({ script: elsewhere });
    assert.match((await hub.tickUpdate({ force: true })).reason, /another folder/);
    // This checkout's, but no session's sidecar is live to start it.
    launch({});
    assert.match((await hub.tickUpdate({ force: true })).reason, /no session's sidecar is live/);
    assert.deepEqual([restarts, head()], [0, before]);
    // The app's start task (npm run setup) starts it again outside every session, with no sidecar live: only once
    // Task Scheduler has it, only when it runs this checkout's launcher, and never past the kill switch.
    launch({ app: { tasks: { start: "Agent Hub start (wombat)" } } });
    assert.match((await hub.tickUpdate({ force: true })).reason, /no session's sidecar is live/);
    taskThere = true;
    assert.match((await hub.tickUpdate({ force: true })).reason, /no session's sidecar is live/, "a task setup made for another checkout doesn't count");
    fs.mkdirSync(path.join(root, "app"), { recursive: true });
    fs.writeFileSync(path.join(root, "app", "launch.mjs"), "");
    launch({ app: { tasks: { start: "Agent Hub start (wombat)" }, root, node: process.execPath } });
    fs.writeFileSync(path.join(home, "disabled"), "");
    assert.match((await hub.tickUpdate({ force: true })).reason, /the kill switch is on/);
    fs.rmSync(path.join(home, "disabled"));
    assert.deepEqual([(await hub.tickUpdate({ force: true })).status, restarts], ["updated", 1]);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("a release under the running hub restarts it first, and an update waits if the hub can't restart once its tests pass", async () => {
  const { dir, hub, land, head } = setup();
  try {
    let ran = 0;
    let block = null;
    let pass = false;
    const updater = createUpdater({
      root: hub,
      runTests: async () => {
        ran += 1;
        return pass ? { ok: true, failing: [] } : { ok: false, failing: ["the bilby test"] };
      },
      beforeMove: () => block,
    });
    // A release from the hub's own checkout moves main and lands on the team's main; a failing merge follows it.
    fs.writeFileSync(path.join(hub, "app.txt"), "released\n");
    git(hub, ["commit", "--quiet", "-am", "Release 1.1.0"]);
    git(hub, ["push", "--quiet", "team", "main"]);
    const released = head();
    land("after\n", "Merged after the release");
    const r = await updater.check();
    assert.deepEqual([r.status, r.to, ran], ["moved", released, 0], "it loads the release before trying anything newer");

    // Once the tests pass, the hub must still be able to restart (the last live sidecar may have gone meanwhile).
    const fresh = createUpdater({ root: hub, runTests: async () => (ran += 1, { ok: true, failing: [] }), beforeMove: () => block });
    block = "no session's sidecar is live to start it again";
    const waited = await fresh.check();
    assert.deepEqual([waited.status, head(), ran], ["skipped", released, 1]);
    assert.match(waited.reason, /can't restart itself now: no session's sidecar is live/);
    block = null;
    assert.equal((await fresh.check()).status, "updated");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("a failed update is forgotten once main has that commit; without git, or as a copy inside another repo, it does nothing", async () => {
  const { dir, hub, land } = setup();
  try {
    let state = {};
    const updater = createUpdater({ root: hub, getState: () => state, setState: (p) => (state = { ...state, ...p }), runTests: async () => ({ ok: false, failing: ["the potoroo test"] }) });
    const bad = land("two\n", "Second take");
    assert.deepEqual([(await updater.check()).status, state.failed], ["failed", bad]);
    // Released from here, or pulled by hand: main has it now.
    git(hub, ["merge", "--ff-only", "--quiet", "team/main"]);
    assert.deepEqual([(await updater.check()).status, state.failed], ["moved", null]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  // No git on the PATH: nothing to update, and nothing throws.
  const saved = process.env.PATH;
  process.env.PATH = path.dirname(process.execPath);
  try {
    const updater = createUpdater({ root: os.tmpdir() });
    assert.match((await updater.check()).reason, /git isn't available here/);
  } finally {
    process.env.PATH = saved;
  }
  // A copy of the hub inside another repo (not a clone of its own) leaves that repo alone.
  const outer = setup();
  try {
    const inner = path.join(outer.hub, "tools", "agent-hub");
    fs.mkdirSync(inner, { recursive: true });
    outer.land("two\n", "Their change");
    const before = outer.head();
    const r = await createUpdater({ root: inner, runTests: async () => assert.fail("it runs no tests") }).check();
    assert.match(r.reason, /doesn't run from a git checkout of its own/);
    assert.equal(outer.head(), before);
  } finally {
    fs.rmSync(outer.dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("turning self-update off while a check runs its tests keeps main where it is", async () => {
  const { dir, hub: root, land, head } = setup();
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  let restarts = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const hub = await startHub({
    home, copilotHome: home, appDbPath: null, tail: false, port: 0, writeHubInfo: false, notify: null, promptScan: false, log: () => {},
    selfUpdate: { root, restart: () => (restarts += 1), restartBlock: () => null, runTests: async () => (await gate, { ok: true, failing: [] }) },
  });
  try {
    const before = head();
    land("two\n", "Second take");
    const running = hub.tickUpdate({ force: true });
    hub.planner.setSettings({ auto_update: false });
    release();
    const r = await running;
    assert.deepEqual([r.status, restarts, head()], ["skipped", 0, before]);
    assert.match(r.reason, /turned off in Settings/);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("an update that can't land is said once and not tested again, such as one with uncommitted files in its way", async () => {
  const { dir, hub, mate, land, head } = setup();
  try {
    let state = {};
    let ran = 0;
    const notes = path.join(hub, "notes.md");
    const updater = createUpdater({
      root: hub,
      getState: () => state,
      setState: (p) => (state = { ...state, ...p }),
      runTests: async () => {
        ran += 1;
        // A scratch file turns up where the update adds one while its tests run: the fast-forward refuses.
        fs.writeFileSync(notes, "scratch\n");
        return { ok: true, failing: [] };
      },
    });
    const before = head();
    const to = land("team notes\n", "Add notes", "notes.md");
    const r = await updater.check();
    assert.deepEqual([r.status, r.blocked, head(), ran, state.passed], ["skipped", to, before, 1, to]);
    assert.match(r.reason, /git couldn't fast-forward main/);
    // Next time it's seen before any test run.
    const again = await updater.check();
    assert.deepEqual([again.status, ran, state.blocked.to], ["skipped", 1, to]);
    assert.match(again.reason, /files that aren't committed are where it adds files: notes\.md/);
    // Out of the way: it lands, without running its tests again.
    fs.rmSync(notes);
    assert.deepEqual([(await updater.check()).status, ran, head(), state.blocked, state.passed], ["updated", 1, to, null, null]);

    // A file the update moves (a rename) onto an untracked path is caught before its tests too.
    git(mate, ["fetch", "--quiet", "origin"]);
    git(mate, ["reset", "--quiet", "--hard", "origin/main"]);
    fs.mkdirSync(path.join(mate, "docs"));
    git(mate, ["mv", "notes.md", "docs/notes.md"]);
    git(mate, ["commit", "--quiet", "-m", "Move the notes"], as("Quokka Teammate", "quokka@example.org"));
    git(mate, ["push", "--quiet", "origin", "main"]);
    fs.mkdirSync(path.join(hub, "docs"));
    fs.writeFileSync(path.join(hub, "docs", "notes.md"), "scratch\n");
    const moved = await updater.check();
    assert.deepEqual([moved.status, ran], ["skipped", 1]);
    assert.match(moved.reason, /where it adds files: docs\/notes\.md/);
    // Sorted out by hand (the file moved away, main pulled): the hub forgets the block.
    fs.rmSync(path.join(hub, "docs", "notes.md"));
    git(hub, ["merge", "--ff-only", "--quiet", "team/main"]);
    assert.deepEqual([(await updater.check()).status, state.blocked], ["moved", null]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("the failing tests' names come from node --test output", () => {
  assert.deepEqual(failingTests("✔ fine (2ms)\n✖ the wombat digs (12.5ms)\n✖ failing tests:\n\n✖ the wombat digs (12.5ms)\nnot ok 3 - the numbat counts\n"),
    ["the wombat digs", "the numbat counts"]);
});
