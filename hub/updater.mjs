// The hub keeps itself up to date with the team's main: the upstream of the checkout it runs from (main's upstream,
// such as team/main). When the hub asks (every 15 minutes in working hours), it fetches that, and when it has new
// commits main can fast-forward to, runs the tests on them in a separate worktree first. Only if they pass does main
// fast-forward, under the release tool's lock (tools/release/lock.mjs), and the hub restarts once.
//   - Only from main, only fast-forward: everything on the team's main was approved by its code owner (CODEOWNERS).
//   - Never while the release tool holds the lock, over local changes, or when main has commits of its own.
//   - A failed test run leaves the hub as it is, says which test failed, and isn't tried again for the same commit.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireLock, lockFile, lockHolder } from "../tools/release/lock.mjs";

export const UPDATE_EVERY_MS = 15 * 60_000;
export const TEST_TIMEOUT_MS = 20 * 60_000;
const FETCH_TIMEOUT_MS = 2 * 60_000;
const env = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0" });

/** A command run without blocking the hub, killed after `timeoutMs`. Resolves { code, out }. */
function runAsync(cmd, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const child = spawn(cmd, args, { cwd, env: env(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out });
    };
    const timer = setTimeout(() => {
      out += `\n(stopped after ${Math.round(timeoutMs / 60_000)} minutes)`;
      child.kill();
      finish(-1);
    }, timeoutMs);
    child.stdout.on("data", (d) => (out = (out + d).slice(-400_000)));
    child.stderr.on("data", (d) => (out = (out + d).slice(-400_000)));
    child.on("error", (err) => {
      out += `\n${err.message}`;
      finish(-1);
    });
    child.on("close", (code) => finish(code));
  });
}

/** The names of the tests that failed, from `node --test` output (spec or TAP). */
export function failingTests(out) {
  const names = [];
  for (const line of String(out).split(/\r?\n/)) {
    const m = /^\s*✖ (.+?)(?: \(\d[\d.]*m?s\))?$/.exec(line) || /^\s*not ok \d+ - (.+)$/.exec(line);
    if (m && m[1] !== "failing tests:" && !names.includes(m[1].trim())) names.push(m[1].trim());
  }
  return names;
}

/** The repo's own tests, run with this Node in `dir`: { ok, failing, out }. */
export async function nodeTests(dir) {
  const { code, out } = await runAsync(process.execPath, ["--test"], { cwd: dir, timeoutMs: TEST_TIMEOUT_MS });
  return { ok: code === 0, failing: code === 0 ? [] : failingTests(out), out };
}

/**
 * @param {string} root            the checkout the hub runs from
 * @param {() => object} getState  what it remembers ({ failed: <sha> }); setState merges into it
 * @param {(dir: string) => Promise<{ ok, failing }>} runTests
 */
export function createUpdater({ root, getState = () => ({}), setState = () => {}, runTests = nodeTests }) {
  const git = (args, ok = [0]) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: env(), windowsHide: true });
    if (!ok.includes(r.status)) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.error?.message || "").trim().slice(0, 300)}`);
    return r;
  };
  const text = (args, ok) => git(args, ok).stdout.trim();
  const isAncestor = (a, b) => git(["merge-base", "--is-ancestor", a, b], [0, 1]).status === 0;
  const dirty = () => !!text(["status", "--porcelain", "--untracked-files=no"]);
  const skip = (reason) => ({ status: "skipped", reason });
  const file = () => lockFile(root);

  /**
   * One check. Resolves { status, ... }: "current", "updated" { from, to, commits }, "failed" { to, commits, failing },
   * "failed-before" { to } (this commit already failed its tests) or "skipped" { reason }.
   */
  async function check() {
    if (git(["rev-parse", "--is-inside-work-tree"], [0, 128]).status !== 0) return skip("the hub doesn't run from a git checkout");
    const branch = text(["symbolic-ref", "--quiet", "--short", "HEAD"], [0, 1]);
    if (branch !== "main") return skip(`the checkout is on ${branch || "a detached HEAD"}, not main`);
    const up = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "main@{upstream}"], [0, 128]);
    if (up.status !== 0) return skip("main has no upstream to update from");
    const upstream = up.stdout.trim();
    const slash = upstream.indexOf("/");
    const [remote, branchName] = [upstream.slice(0, slash), upstream.slice(slash + 1)];
    if (!remote || !branchName) return skip(`main's upstream ${upstream} isn't a remote branch`);
    const held = lockHolder(file());
    if (held) return skip(`${held.what} is moving main`);
    const fetched = await runAsync("git", ["fetch", "--quiet", "--no-tags", remote, branchName], { cwd: root, timeoutMs: FETCH_TIMEOUT_MS });
    if (fetched.code !== 0) return skip(`couldn't fetch ${upstream}: ${fetched.out.trim().slice(0, 200)}`);
    const to = text(["rev-parse", "--verify", `refs/remotes/${upstream}^{commit}`]);
    const from = text(["rev-parse", "HEAD"]);
    if (isAncestor(to, from)) return { status: "current", head: from };
    if (!isAncestor(from, to)) return skip(`main has commits ${upstream} doesn't, so it can't fast-forward`);
    if (dirty()) return skip("main has changes that aren't committed");
    if (getState().failed === to) return { status: "failed-before", to };
    const commits = text(["log", "--format=%h%x09%an%x09%s", `${from}..${to}`]).split("\n").filter(Boolean).map((l) => {
      const [sha, author, subject] = l.split("\t");
      return { sha, author, subject };
    });

    // Its tests, on the new commits, in a worktree of their own: nothing the hub runs from changes yet.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-update-"));
    let result;
    try {
      git(["worktree", "add", "--quiet", "--detach", dir, to]);
      result = await runTests(dir);
    } catch (err) {
      result = { ok: false, failing: [], out: String(err?.message || err) };
    } finally {
      git(["worktree", "remove", "--force", dir], [0, 128]);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      git(["worktree", "prune"], [0, 128]);
    }
    if (!result.ok) {
      setState({ failed: to });
      return { status: "failed", from, to, commits, failing: result.failing || [] };
    }

    const lock = acquireLock(file(), "the hub's self-update");
    if (!lock) return skip("the release tool is moving main");
    try {
      // Nothing moved while the tests ran.
      if (text(["rev-parse", "HEAD"]) !== from || text(["symbolic-ref", "--quiet", "--short", "HEAD"], [0, 1]) !== "main" || dirty()) {
        return skip("main changed while the tests ran");
      }
      git(["merge", "--ff-only", "--quiet", to]);
    } finally {
      lock.release();
    }
    setState({ failed: null, updatedAt: new Date().toISOString(), to });
    return { status: "updated", from, to, commits };
  }

  return { check };
}
