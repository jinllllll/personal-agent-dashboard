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
 * @param {() => string|null} beforeMove  asked under the lock just before main moves: a reason not to, or null
 */
export function createUpdater({ root, getState = () => ({}), setState = () => {}, runTests = nodeTests, beforeMove = () => null }) {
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
  // Where main was when the hub started. Once main moves some other way (a release, a pull by hand), the hub runs
  // older code than its checkout has: check() says "moved", and the hub restarts once before anything else. Without
  // git (not on the PATH) there's nothing to update, and the hub still starts.
  let startHead = null;
  try {
    startHead = git(["rev-parse", "--verify", "--quiet", "HEAD"], [0, 1, 128]).stdout.trim() || null;
  } catch {}

  /**
   * One check. Resolves { status, ... }: "current", "updated" { from, to, commits }, "moved" { from, to } (main is on
   * the team's line, but not where the hub started), "failed" { to, commits, failing }, "failed-before" { to } (this
   * commit already failed its tests) or "skipped" { reason }.
   */
  async function check() {
    // Only a checkout of its own: a copy of the hub inside another repo (one that isn't a clone) leaves that repo alone.
    let top;
    try {
      const r = git(["rev-parse", "--show-toplevel"], [0, 128]);
      top = r.status === 0 ? r.stdout.trim() : null;
    } catch (err) {
      return skip(`git isn't available here (${err.message})`);
    }
    const real = (p) => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return path.resolve(p);
      }
    };
    const same = (a, b) => (process.platform === "win32" ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b));
    if (!top || !same(top, root)) return skip("the hub doesn't run from a git checkout of its own");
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
    // The fetch takes a while: a release may have started meanwhile.
    const heldNow = lockHolder(file());
    if (heldNow) return skip(`${heldNow.what} is moving main`);
    const to = text(["rev-parse", "--verify", `refs/remotes/${upstream}^{commit}`]);
    const from = text(["rev-parse", "HEAD"]);
    // A commit that failed its tests, passed them or couldn't land here, and that main has anyway now (released, or
    // pulled by hand), is forgotten.
    const s = getState();
    const has = (sha) => !!sha && git(["merge-base", "--is-ancestor", sha, from], [0, 1, 128]).status === 0;
    const forget = Object.fromEntries([["failed", s.failed], ["passed", s.passed], ["blocked", s.blocked?.to]].filter(([, sha]) => has(sha)).map(([k]) => [k, null]));
    if (Object.keys(forget).length) setState(forget);
    // Main moved under the running hub, and it's on the team's line (no commits of its own, such as a release still
    // under way): load that first, whatever the team's main has since.
    if (startHead && from !== startHead && isAncestor(from, to) && !dirty()) return { status: "moved", from: startHead, to: from };
    if (isAncestor(to, from)) return { status: "current", head: from };
    if (!isAncestor(from, to)) return skip(`main has commits ${upstream} doesn't, so it can't fast-forward`);
    if (dirty()) return skip("main has changes that aren't committed");
    if (getState().failed === to) return { status: "failed-before", to };
    // An update that can't land: said once in the bell (kept by commit) and in Settings, and its tests aren't run again.
    const blockedBy = (reason) => {
      setState({ blocked: { to, reason } });
      return { status: "skipped", reason, blocked: to };
    };
    // Files that aren't committed where the team's main adds files: the fast-forward would refuse to overwrite them.
    const key = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    const untracked = new Set(git(["ls-files", "-z", "--others", "--exclude-standard"]).stdout.split("\0").filter(Boolean).map(key));
    const inTheWay = git(["diff", "-z", "--no-renames", "--name-only", "--diff-filter=A", from, to]).stdout.split("\0").filter((p) => p && untracked.has(key(p)));
    if (inTheWay.length) return blockedBy(`files that aren't committed are where it adds files: ${inTheWay.slice(0, 3).join(", ")}${inTheWay.length > 3 ? ` and ${inTheWay.length - 3} more` : ""}`);
    if (getState().blocked) setState({ blocked: null });
    const commits = text(["log", "--format=%h%x09%an%x09%s", `${from}..${to}`]).split("\n").filter(Boolean).map((l) => {
      const [sha, author, subject] = l.split("\t");
      return { sha, author, subject };
    });

    // Its tests, on the new commits, in a worktree of their own: nothing the hub runs from changes yet. A commit
    // whose tests already passed here (it couldn't land then) isn't tested again.
    let result = getState().passed === to ? { ok: true, failing: [] } : null;
    if (!result) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-update-"));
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
    }
    if (!result.ok) {
      setState({ failed: to });
      return { status: "failed", from, to, commits, failing: result.failing || [] };
    }
    setState({ passed: to });

    const lock = acquireLock(file(), "the hub's self-update");
    if (!lock) return skip("the release tool is moving main");
    try {
      // Nothing moved while the tests ran, and the hub can still restart onto it (that may have changed meanwhile).
      if (text(["rev-parse", "HEAD"]) !== from || text(["symbolic-ref", "--quiet", "--short", "HEAD"], [0, 1]) !== "main" || dirty()) {
        return skip("main changed while the tests ran");
      }
      const waits = beforeMove();
      if (waits) return skip(`the hub can't restart itself now: ${waits}`);
      try {
        git(["merge", "--ff-only", "--quiet", to]);
      } catch (err) {
        return blockedBy(`git couldn't fast-forward main: ${String(err?.message || err).slice(0, 200)}`);
      }
    } finally {
      lock.release();
    }
    // The hub restarts onto it now: that's where it starts from as far as "moved" goes.
    startHead = to;
    setState({ failed: null, passed: null, blocked: null, updatedAt: new Date().toISOString(), to });
    return { status: "updated", from, to, commits };
  }

  return { check };
}
