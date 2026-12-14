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
  const land = (text, message) => {
    fs.writeFileSync(path.join(mate, "app.txt"), text);
    git(mate, ["commit", "--quiet", "-am", message], as("Quokka Teammate", "quokka@example.org"));
    git(mate, ["push", "--quiet", "origin", "main"]);
    return git(mate, ["rev-parse", "HEAD"]);
  };
  return { dir, hub, land, head: () => git(hub, ["rev-parse", "HEAD"]) };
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
    selfUpdate: { root, restart: () => (restarts += 1), runTests: async () => (pass ? { ok: true, failing: [] } : { ok: false, failing: ["the numbat test"] }) },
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
    // Settings can turn it off.
    hub.planner.setSettings({ auto_update: false });
    assert.equal(await hub.tickUpdate({ force: true }), null);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("the failing tests' names come from node --test output", () => {
  assert.deepEqual(failingTests("✔ fine (2ms)\n✖ the wombat digs (12.5ms)\n✖ failing tests:\n\n✖ the wombat digs (12.5ms)\nnot ok 3 - the numbat counts\n"),
    ["the wombat digs", "the numbat counts"]);
});
