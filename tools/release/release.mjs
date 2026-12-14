// tools/release/release.mjs: one command for a release, so no step is forgotten and nothing slips through.
//
//   npm run release -- <version> [--dry-run] [--co-author "Name <email>"]
//
//   0. Takes the lock the hub's self-update also takes (lock.mjs), so main moves for one of them at a time.
//   1. Checks: on main with nothing uncommitted; <version> is new and higher than package.json's; no remote has
//      v<version> yet. The team's main (private.json's "main") still has the last release (else its history was
//      rewritten, which stops the release), and what the team merged there since is built on: main fast-forwards to it
//      (if main has its own commits too, rebuild on it first). Your other remotes are backups of it, so a commit there
//      this tool didn't make stops the release. Every commit since the last release is by one of your identities, or
//      on the team's main (it came through its reviews).
//   2. Runs the tests.
//   3. Bumps package.json and hub/config.mjs, commits "Release <version>" (with a Co-authored-by trailer if you pass
//      --co-author) and tags it v<version>, a lightweight tag, so no tagger name or email lands anywhere.
//   4. Dry-runs the GitHub sync (sync.mjs) on that: the rewrite, its check, the public-copy gate, and GitHub's main
//      must fast-forward. Any problem takes the release commit and the tag back, before anything is pushed, except a
//      gate stop in a release with others' work in it: that release still goes to your remotes, and GitHub waits.
//   5. Pushes main and the tag to each remote, the team's main first (atomic, never forced), then syncs GitHub from
//      this repo, and checks every head and tag.
//   --dry-run runs steps 1, 2 and 4 on main as it is (it doesn't fast-forward main), and commits nothing
//   (--skip-tests skips step 2, with --dry-run only).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { fail, gitAt, HERE, indent, loadPrivate, short, Stop } from "./lib.mjs";
import { acquireLock, lockFile, lockHolder } from "./lock.mjs";
import { syncGitHub } from "./sync.mjs";

const SEMVER = /^\d+\.\d+\.\d+$/;
const compare = (a, b) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};
// Where the version lives: package.json, and the hub's own copy that /healthz reports.
const VERSION_FILES = [
  ["package.json", /("version":\s*")([^"]+)(")/],
  ["hub/config.mjs", /(export const VERSION = ")([^"]+)(";)/],
];

/**
 * Step 1. Returns what the release builds on; stops with a message on anything that isn't right. When the team's main
 * (priv.main) has new commits, main fast-forwards to them (a dry run only says it would).
 */
export function preflight({ root, version, priv, dryRun = false, log = () => {} }) {
  const git = gitAt({ cwd: root });
  const current = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (!SEMVER.test(version)) fail(`"${version}" isn't a version like 1.2.3`);
  if (!SEMVER.test(current || "") || compare(version, current) <= 0) fail(`${version} isn't higher than the current ${current}`);
  const tag = `v${version}`;
  const branch = git.run(["symbolic-ref", "--quiet", "--short", "HEAD"], { ok: [0, 1] }).stdout.toString("utf8").trim();
  if (branch !== "main") fail(`releases start from main, and this checkout is on ${branch || "a detached HEAD"}`);
  const dirty = git.text(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) fail(`commit or drop these changes first:\n${indent(dirty)}`);
  if (git.run(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { ok: [0, 1] }).status === 0) fail(`${tag} already exists here`);
  const isAncestor = (a, b) => git.run(["merge-base", "--is-ancestor", a, b], { ok: [0, 1] }).status === 0;
  const lastTag = () => git.run(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "HEAD"], { ok: [0, 128] }).stdout.toString("utf8").trim();
  const lastBefore = lastTag();
  let teamMain = null;
  let integrated = "";
  // The team's main first (priv.remotes starts with it): the release builds on it, and the others are backups of it.
  for (const remote of priv.remotes) {
    log(`Checking ${remote}`);
    const refs = new Map(git.text(["ls-remote", remote, "refs/heads/main", `refs/tags/${tag}`]).split("\n").filter(Boolean).map((l) => l.split("\t").reverse()));
    if (refs.has(`refs/tags/${tag}`)) fail(`${remote} already has ${tag}`);
    const theirs = refs.get("refs/heads/main");
    if (!theirs) continue;
    if (git.run(["cat-file", "-e", `${theirs}^{commit}`], { ok: [0, 1, 128] }).status !== 0) {
      git(["fetch", "--quiet", "--no-tags", remote, `+refs/heads/main:refs/remotes/${remote}/main`]);
    }
    if (remote === priv.main) {
      // Its history only grows: a release it no longer has means someone rewrote it.
      if (lastBefore && !isAncestor(lastBefore, theirs)) fail(`${remote}'s main doesn't have ${lastBefore} any more: its history was rewritten. Stop and ask before releasing.`);
      integrated = git.text(["log", "--format=%h %an: %s", `HEAD..${theirs}`]);
      if (integrated) {
        if (!isAncestor("HEAD", theirs)) {
          fail(`${remote}'s main moved while you worked:\n${indent(integrated)}\nRebuild main on it (git rebase ${remote}/main), test again, then release.`);
        }
        // What the team merged there is built on, not refused: main fast-forwards to it, and the tests run on the result.
        if (dryRun) log(`${remote}'s main has new commits; a release fast-forwards main to them first:\n${indent(integrated)}`);
        else {
          git(["merge", "--ff-only", "--quiet", theirs]);
          log(`${remote}'s main had new commits; main now builds on them:\n${indent(integrated)}`);
        }
      }
      teamMain = theirs;
      continue;
    }
    const foreign = git.text(["log", "--format=%h %an <%ae>: %s", `HEAD..${theirs}`]);
    if (foreign) {
      fail(`${remote}'s main has commits that this repo doesn't, so the release tool didn't make them:\n${indent(foreign)}\n`
        + `${priv.main ? `It's a backup of ${priv.main}'s main` : "The other repos are one-way copies of this one"}. Bring those commits into main by hand (or have them dropped), then release again.`);
    }
  }
  const last = lastTag();
  // Commits by others are fine once they're on the team's main: they came through its reviews (CODEOWNERS).
  const strangers = git.text(["log", "--format=%H%x09%an <%ae>%x09%ce%x09%s", last ? `${last}..HEAD` : "HEAD"]).split("\n").filter(Boolean)
    .filter((l) => {
      const [, author, committer] = l.split("\t");
      return !priv.identities.has(/<([^<>]*)>$/.exec(author)[1].toLowerCase()) || !priv.identities.has(committer.toLowerCase());
    });
  const team = teamMain ? strangers.filter((l) => isAncestor(l.split("\t")[0], teamMain)) : [];
  const others = strangers.filter((l) => !team.includes(l));
  if (others.length) {
    fail(`${others.length === 1 ? "this commit isn't" : "these commits aren't"} by one of your identities in private.json${priv.main ? ` or on ${priv.main}'s main` : ""}, and copying someone else's commits needs their agreement:\n`
      + indent(others.map((l) => l.split("\t").filter((_, i) => i !== 2).map((x, i) => (i === 0 ? x.slice(0, 7) : x)).join(" ")).join("\n")));
  }
  // The release commit is made as whoever git says you are, so that has to be one of your identities too.
  for (const [what, v] of [["author", "GIT_AUTHOR_IDENT"], ["committer", "GIT_COMMITTER_IDENT"]]) {
    const email = /<([^<>]*)>/.exec(git.text(["var", v]))?.[1]?.toLowerCase();
    if (!email || !priv.identities.has(email)) fail(`git would make the release commit with the ${what} ${email || "unknown"}, which isn't one of your identities in private.json`);
  }
  return { git, tag, current, last: last || null, head: git.text(["rev-parse", "HEAD"]), team: team.map((l) => l.split("\t")) };
}

function runTests(root, log) {
  log("Running the tests");
  const r = spawnSync(process.execPath, ["--test"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const counts = out.split("\n").filter((l) => /^ℹ (tests|pass|fail) \d+/.test(l)).map((l) => l.slice(2).trim()).join(", ");
  if (r.status !== 0) fail(`the tests failed (${counts || `exit ${r.status}`}):\n${out.split("\n").filter((l) => /^✖|not ok|Error|assert/i.test(l)).slice(0, 30).join("\n")}`);
  log(`Tests passed: ${counts}`);
}

function bump(root, from, to) {
  for (const [file, re] of VERSION_FILES) {
    const p = path.join(root, file);
    const text = fs.readFileSync(p, "utf8");
    const m = re.exec(text);
    if (!m || m[2] !== from) fail(`${file} doesn't say ${from}`);
    fs.writeFileSync(p, text.replace(re, `$1${to}$3`));
  }
}

/** `sync` and `tests` stand in for the GitHub sync and the test run in the release tool's own tests. */
export function release({ root, version, dryRun = false, skipTests = false, coAuthor = null, priv, log = (m) => console.log(`[release] ${m}`), sync = syncGitHub, tests = runTests }) {
  if (skipTests && !dryRun) fail("--skip-tests only goes with --dry-run: a release always runs the tests");
  if (coAuthor && !/^[^<>\n]+ <[^<>\s]+@[^<>\s]+>$/.test(coAuthor)) fail(`--co-author needs "Name <email>", not "${coAuthor}"`);
  // The hub's self-update moves main too: one of them at a time.
  const file = lockFile(root);
  let lock = null;
  if (!dryRun && file) {
    lock = acquireLock(file, "release");
    if (!lock) {
      const held = lockHolder(file);
      fail(`${held ? `${held.what} (pid ${held.pid})` : "something else"} is moving main right now; try again in a few minutes`);
    }
  }
  try {
    return releaseLocked({ root, version, dryRun, skipTests, coAuthor, priv, log, sync, tests });
  } finally {
    lock?.release();
  }
}

function releaseLocked({ root, version, dryRun, skipTests, coAuthor, priv, log, sync, tests }) {
  const { git, tag, current, last, head, team } = preflight({ root, version, priv, dryRun, log });
  log(`Releasing ${version} (from ${current}${last ? `, ${last}` : ""}) on main ${short(head)}, to ${priv.remotes.join(", ")} and ${priv.github.repo}`);
  if (team.length) log(`It includes ${team.length} commit${team.length === 1 ? "" : "s"} by others from ${priv.main}'s main; the public copy gets them as part of the release's own commit`);
  if (!skipTests) tests(root, log);
  // The public copy is checked before anything is pushed. When the gate stops something that came from the team's main
  // (someone else's work), the release still goes to your remotes; the public copy waits, and the result says why.
  let blocked = null;
  const check = () => {
    try {
      const c = sync({ dryRun: true, source: root }, priv, { log: (m) => log(`  ${m}`) });
      if (c.kind === "replace") fail(c.text);
    } catch (err) {
      if (!(err instanceof Stop && err.gate && team.length)) throw err;
      blocked = err.message;
      log(`The public copy waits: ${err.message}`);
    }
  };
  if (dryRun) {
    check();
    log(`Dry run: everything checks out${blocked ? ", except the public copy" : ""}. A release would commit "Release ${version}" on ${short(head)} and tag it ${tag}, check the copy again with that commit, then push both to ${priv.remotes.join(" and ")}${blocked ? "" : ` and sync ${priv.github.repo}`}.`);
    return null;
  }

  bump(root, current, version);
  const msg = path.join(os.tmpdir(), `agent-hub-release-${process.pid}.txt`);
  fs.writeFileSync(msg, `Release ${version}\n${coAuthor ? `\nCo-authored-by: ${coAuthor}\n` : ""}`);
  try {
    git(["commit", "--quiet", "-F", msg, "--", ...VERSION_FILES.map(([f]) => f)]);
  } finally {
    fs.rmSync(msg, { force: true });
  }
  const commit = git.text(["rev-parse", "HEAD"]);
  // A lightweight tag even if tag.gpgSign is set, and only if the tag is still new.
  git(["update-ref", `refs/tags/${tag}`, commit, ""]);
  log(`Committed ${short(commit)} "Release ${version}" and tagged it ${tag}; checking the copy with it before anything is pushed`);
  try {
    blocked = null;
    check();
  } catch (err) {
    // Nothing has left this repo yet: take the commit and the tag back.
    git(["update-ref", "-d", `refs/tags/${tag}`, commit]);
    git(["reset", "--quiet", "--keep", head]);
    if (err instanceof Stop) err.message += `\nNothing was pushed, and the release commit and ${tag} were taken back.`;
    throw err;
  }

  const after = (step) => `\nThe release commit and ${tag} are here already. Once that's fixed, finish by hand: ${step}`;
  for (const [i, remote] of priv.remotes.entries()) {
    const rest = priv.remotes.slice(i);
    try {
      git(["push", "--porcelain", "--atomic", remote, "refs/heads/main:refs/heads/main", `refs/tags/${tag}:refs/tags/${tag}`]);
      const refs = git.text(["ls-remote", remote, "refs/heads/main", `refs/tags/${tag}`]);
      if (!refs.includes(`${commit}\trefs/heads/main`) || !refs.includes(`${commit}\trefs/tags/${tag}`)) fail(`${remote} doesn't show main and ${tag} at ${short(commit)}:\n${indent(refs)}`);
    } catch (err) {
      if (err instanceof Stop) err.message += after(`${rest.map((r) => `git push ${r} main ${tag}`).join("; ")}; node tools/release/sync.mjs --source .`);
      throw err;
    }
    log(`${remote}: main and ${tag} are ${short(commit)}`);
  }
  if (blocked) {
    log(`Released ${version}: ${tag} is ${commit} on ${priv.remotes.join(" and ")}. ${priv.github.repo} wasn't synced: ${blocked}`);
    return { commit, copy: null, tag, blocked };
  }
  let synced;
  try {
    synced = sync({ source: root }, priv, { log: (m) => log(`  ${m}`) });
  } catch (err) {
    if (err instanceof Stop) err.message += after("node tools/release/sync.mjs --source .");
    throw err;
  }
  const copy = synced.tags.get(tag)?.to;
  if (!copy) fail(`${priv.github.repo} didn't get ${tag}`);
  log(`Released ${version}: ${tag} is ${commit} on ${priv.remotes.join(" and ")}, and ${copy} on ${priv.github.repo}`);
  return { commit, copy, tag };
}

function cli() {
  // Always the repo this tool belongs to, wherever it's run from.
  const opts = { root: path.resolve(HERE, "..", ".."), version: null };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--skip-tests") opts.skipTests = true;
    else if (a === "--co-author") opts.coAuthor = argv[++i] || fail("--co-author needs \"Name <email>\"");
    else if (!a.startsWith("-") && !opts.version) opts.version = a;
    else fail(`unknown option ${a}`);
  }
  if (!opts.version) fail("Usage: npm run release -- <version> [--dry-run] [--skip-tests] [--co-author \"Name <email>\"]");
  release({ ...opts, priv: loadPrivate() });
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    cli();
  } catch (err) {
    console.error(`[release] Stopped: ${err instanceof Stop ? err.message : err.stack}`);
    process.exitCode = 1;
  }
}
