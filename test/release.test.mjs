import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compilePatterns, findHits, pushedDocs, realData, secretValues } from "../tools/release/gate.mjs";
import { baseEnv, gitAt, Stop } from "../tools/release/lib.mjs";
import { acquireLock, lockFile, lockHolder } from "../tools/release/lock.mjs";
import { preflight, release } from "../tools/release/release.mjs";
import { createRewriter } from "../tools/release/rewrite.mjs";
import { releaseAnchors } from "../tools/release/sync.mjs";

// Made-up people, hosts and ids only. The planted secrets are put together at run time, so this file itself never
// holds one: the gate checks it too, on every release.
const ME = { name: "Wombat Tester", email: "wombat@example.com" };
const PUBLIC_ME = "Wombat Public <1+wombat@users.noreply.github.com>";
const SESSION_ID = "0badc0de-5eed-4a11-8b0b-00000000f00d";
const HUB_TOKEN = "fixture-hub-token-0123456789abcdefghij";

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-release-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

const as = (who) => ({ ...baseEnv, GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email });

function newRepo(dir, who = ME) {
  fs.mkdirSync(dir, { recursive: true });
  const git = gitAt({ cwd: dir, env: as(who) });
  git(["init", "--quiet", "--initial-branch=main"]);
  // Who git says you are, for the release commit; and no signing, whatever the machine's settings.
  for (const [k, v] of [["user.name", who.name], ["user.email", who.email], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) git(["config", k, v]);
  return git;
}

function commit(git, dir, files, message, who) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  git(["add", "--all"]);
  git(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "commit", "--quiet", "-m", message], who ? { env: as(who) } : undefined);
  return git.text(["rev-parse", "HEAD"]);
}

function fixtureHomes(dir) {
  const copilotHome = path.join(dir, "copilot");
  const hubHome = path.join(dir, "hub");
  fs.mkdirSync(path.join(copilotHome, "session-state", SESSION_ID), { recursive: true });
  fs.mkdirSync(hubHome, { recursive: true });
  fs.writeFileSync(path.join(copilotHome, "session-state", SESSION_ID, "workspace.yaml"), "summary: Wombat burrow survey\n");
  const db = (file, sql, ...rows) => {
    const d = new DatabaseSync(file);
    d.exec(sql);
    for (const r of rows) d.prepare(`insert into ${/create table (\w+)/.exec(sql)[1]} values (${r.map(() => "?").join(", ")})`).run(...r);
    d.close();
  };
  db(path.join(copilotHome, "data.db"), "create table sessions (id text, title text)", [SESSION_ID, "Numbat release train"]);
  db(path.join(hubHome, "hub.db"), "create table notes (body text)", ["Ask Bilby about the move"], ["rerun the fixture with 00000000-0000-4000-8000-000000000042 again"]);
  fs.writeFileSync(path.join(hubHome, "token"), HUB_TOKEN);
  // The Secretary's feed (0.17): the people in it are real data too.
  const feed = path.join(copilotHome, "session-state", SESSION_ID, "files", "secretary", "messages.json");
  fs.mkdirSync(path.dirname(feed), { recursive: true });
  fs.writeFileSync(feed, JSON.stringify({ items: [{ id: "m1", source: "dm", from: "Ondine Placeholder", text: "Can you send the burrow map?" }] }));
  return { copilotHome, hubHome };
}

test("the public-copy gate stops a planted token, email, session id and user-profile path, and passes a clean copy", () => {
  withTemp((dir) => {
    const homes = fixtureHomes(dir);
    const real = realData(homes);
    const secrets = secretValues({ hubHome: homes.hubHome, hosts: [], env: {} });
    const forbidden = compilePatterns([["burrow\\.example", "i", "the team's host"]]);
    const scan = (repoDir, files, published = null) => {
      const git = newRepo(repoDir);
      commit(git, repoDir, files, "Add notes");
      return findHits(pushedDocs(git, "HEAD"), { real, secrets, forbidden, publishedDocs: published && pushedDocs(git, published) }).map(([what]) => what);
    };

    const hits = scan(path.join(dir, "dirty"), {
      "settings.txt": `hub token: ${HUB_TOKEN}\n`,
      "contact.md": `Write to ${["jane.doe", "contoso.com"].join("@")}.\n`,
      "trace.log": `resumed ${SESSION_ID}\n`,
      "paths.md": `Logs are in ${["C:", "Users", "janedoe", "AppData", "Local"].join("\\")}.\n`,
      "keys.txt": `${"gh"}${"p_"}${"Z9y8".repeat(9)}\n`,
      "hosts.md": "Mirror: https://git.burrow.example/hub\n",
      "plan.md": "Next: the numbat release train. Ask Bilby.\n",
      "people.md": "Thanks to Ondine Placeholder for the map.\n",
    });
    for (const want of ["the hub token", "an email address", `a real session id (${SESSION_ID})`, "the start of a real session id (0badc0de)",
      "a user-profile path", "a GitHub token", "the team's host", 'a real title or name ("Numbat release train")',
      'a new proper name that also appears in your data ("Bilby")', 'a real title or name ("Ondine Placeholder")']) {
      assert.ok(hits.includes(want), `${want}: got ${JSON.stringify(hits)}`);
    }

    assert.deepEqual(scan(path.join(dir, "clean"), {
      "readme.md": "A wombat digs. Your sessions are in C:\\Users\\me\\.copilot, or C:\\Users\\<you>\\.copilot.\n",
      "mail.md": "Commits use 1+wombat@users.noreply.github.com, examples use someone@example.com.\n",
      // A stand-in id that your data quotes (an agent's note about a test) isn't a real session's.
      "fixture.md": "a stand-in session, 00000000-0000-4000-8000-000000000042, and its folder 00000000-0000-4000-8000-000000000007\n",
    }), []);
  });
});

test("the rewrite leaves the excluded paths out, maps text and identities, and gives a commit the same copy every time", () => {
  withTemp((dir) => {
    const git = newRepo(dir);
    const source = [
      commit(git, dir, { "README.md": "Clone https://git.example.com/team/hub-src and run it.\n", "hub/a.txt": "alpha\n" }, "Start"),
      commit(git, dir, { ".github/dependabot.yml": "version: 2\n", "README.md": "Clone https://git.example.com/team/hub-src, then run it.\n" }, "Add the bot's config"),
      commit(git, dir, { ".github/workflows/ci.yml": "on: push\n" }, "Add CI from https://git.example.com/team/hub-src"),
    ];
    const settings = { git, identities: new Map([[ME.email, PUBLIC_ME]]), textMap: [["https://git.example.com/team/hub-src", "https://github.com/wombat/hub"]] };
    const excluding = createRewriter({ ...settings, exclude: [".github/dependabot.yml"] });
    const { tip, commits } = excluding.rewrite("HEAD");
    assert.equal(excluding.verify(commits), 3);
    const tree = (sha) => git.text(["ls-tree", "-r", "--name-only", sha]).split("\n");
    assert.deepEqual(tree(commits[1].to), ["README.md", "hub/a.txt"], "a folder the exclusion empties goes too");
    assert.deepEqual(tree(tip), [".github/workflows/ci.yml", "README.md", "hub/a.txt"]);
    assert.equal(git.text(["show", `${tip}:README.md`]), "Clone https://github.com/wombat/hub, then run it.");
    assert.equal(git.text(["log", "-1", "--format=%an <%ae>|%cn <%ce>|%s", tip]), `${PUBLIC_ME}|${PUBLIC_ME}|Add CI from https://github.com/wombat/hub`);
    assert.deepEqual(commits.map((c) => c.from), source);

    assert.equal(createRewriter({ ...settings, exclude: [".github/dependabot.yml"] }).rewrite("HEAD").tip, tip, "the same copy every time");
    const plain = createRewriter({ ...settings, exclude: [] }).rewrite(source[1]);
    assert.equal(plain.commits[0].to, commits[0].to, "a commit without the excluded file keeps its copy, so the public main still fast-forwards");
    assert.throws(() => excluding.verify(plain.commits), /still has \.github\/dependabot\.yml/);

    // Someone else's commit waits, with everything after it, until a release: that's one commit under your name.
    const bot = commit(git, dir, { "hub/b.txt": "beta\n" }, "Bump a dependency", { name: "Rollout Bot", email: "bot@example.org" });
    commit(git, dir, { "hub/c.txt": "gamma\n" }, "Use the new dependency");
    const held = createRewriter({ ...settings, exclude: [".github/dependabot.yml"] }).rewrite("HEAD");
    assert.deepEqual([held.tip, held.waiting], [tip, 2], "nothing new is copied before a release");
    const released = commit(git, dir, { VERSION: "1.1.0\n" }, "Release 1.1.0");
    const rw = createRewriter({ ...settings, exclude: [".github/dependabot.yml"] });
    const out = rw.rewrite("HEAD", { anchors: new Set([released]) });
    assert.equal(rw.verify(out.commits), 4);
    assert.deepEqual([out.commits.at(-1).from, out.commits.at(-1).snapshot, out.tip, out.waiting], [released, tip, out.commits.at(-1).to, 0]);
    assert.equal(git.text(["log", "-1", "--format=%an <%ae>|%P|%s", out.tip]), `${PUBLIC_ME}|${tip}|Release 1.1.0`, "one commit, under your name, on the last copy");
    assert.deepEqual(tree(out.tip), [".github/workflows/ci.yml", "README.md", "VERSION", "hub/a.txt", "hub/b.txt", "hub/c.txt"], "with everyone's work in it");
    assert.doesNotMatch(git.text(["log", "--format=%an %ae %cn %ce", out.tip]), /Rollout Bot|bot@example\.org/, "and nobody else's name or email in its history");
    // After a release, your commits are copied as themselves again, on the release's copy.
    const next = commit(git, dir, { "hub/d.txt": "delta\n" }, "Next thing");
    const later = createRewriter({ ...settings, exclude: [".github/dependabot.yml"] }).rewrite("HEAD", { anchors: new Set([released]) });
    assert.deepEqual([later.commits.at(-1).from, git.text(["rev-parse", `${later.tip}^`])], [next, out.tip]);
    assert.throws(() => createRewriter({ ...settings, exclude: [] }).rewrite(bot, { anchors: new Set([bot]) }), /isn't by one of your identities: a release is yours/);
  });
});

/** A repo at 1.0.0 with two bare remotes, origin and bic, both at its main. */
function releasable(dir) {
  const work = path.join(dir, "work");
  const git = newRepo(work);
  commit(git, work, { "package.json": '{ "name": "fixture", "version": "1.0.0" }\n', "hub/config.mjs": 'export const VERSION = "1.0.0";\n' }, "Start");
  const bare = {};
  for (const remote of ["origin", "bic"]) {
    bare[remote] = path.join(dir, `${remote}.git`);
    gitAt({ cwd: dir }).run(["init", "--quiet", "--bare", "--initial-branch=main", bare[remote]]);
    git(["remote", "add", remote, bare[remote]]);
    git(["push", "--quiet", remote, "main"]);
  }
  const priv = { remotes: ["origin", "bic"], identities: new Map([[ME.email, PUBLIC_ME]]), github: { repo: "wombat/hub" } };
  return { work, git, bare, priv };
}

test("a release stops on any commit the tool didn't make: on a remote's main, or by someone who isn't you", () => {
  withTemp((dir) => {
    const { work, git, bare, priv } = releasable(dir);
    const check = (version = "1.1.0") => preflight({ root: work, version, priv });
    assert.equal(check().tag, "v1.1.0");
    assert.throws(() => check("1.0.0"), /isn't higher than the current 1\.0\.0/);

    // A bot commits straight to one of the copies.
    const bic = gitAt({ gitDir: bare.bic, env: as({ name: "Rollout Bot", email: "bot@example.org" }) });
    const before = bic.text(["rev-parse", "main"]);
    const foreign = bic.text(["commit-tree", `${before}^{tree}`, "-p", before, "-m", "Add a dependency config"]);
    bic(["update-ref", "refs/heads/main", foreign]);
    assert.throws(check, /bic's main has commits that this repo doesn't, so the release tool didn't make them:\n.*Rollout Bot <bot@example\.org>: Add a dependency config/);
    bic(["update-ref", "refs/heads/main", before]);
    assert.equal(check().tag, "v1.1.0");

    // Someone else's commit on main.
    commit(git, work, { "notes.md": "hello\n" }, "Drive-by fix", { name: "Quokka Visitor", email: "quokka@example.org" });
    assert.throws(check, /isn't by one of your identities in private\.json[^]*Quokka Visitor <quokka@example\.org> Drive-by fix/);
    git(["reset", "--quiet", "--hard", "HEAD~1"]);

    fs.writeFileSync(path.join(work, "package.json"), '{ "name": "fixture", "version": "1.0.1" }\n');
    assert.throws(check, /commit or drop these changes first/);
    git(["checkout", "--quiet", "--", "package.json"]);

    git(["update-ref", "refs/tags/v1.1.0", "HEAD"]);
    git(["push", "--quiet", "origin", "v1.1.0"]);
    git(["update-ref", "-d", "refs/tags/v1.1.0"]);
    assert.throws(check, /origin already has v1\.1\.0/);
  });
});

test("a release checks the copy with its own commit before pushing anything, and takes the commit back if that fails", () => {
  withTemp((dir) => {
    const { work, git, bare, priv } = releasable(dir);
    const head = git.text(["rev-parse", "HEAD"]);
    const quiet = { root: work, version: "1.1.0", priv, log: () => {}, tests: () => {} };
    const remote = (name) => gitAt({ cwd: dir }).text(["ls-remote", bare[name], "refs/heads/main", "refs/tags/v1.1.0"]);
    const synced = [];
    const failing = (opts) => {
      synced.push(opts.dryRun ? "dry run" : "push");
      throw new Stop("not pushing; the copy would contain:\n  an email address: commit 0123456789ab");
    };
    assert.throws(() => release({ ...quiet, sync: failing }), /an email address[^]*Nothing was pushed, and the release commit and v1\.1\.0 were taken back/);
    assert.deepEqual(synced, ["dry run"]);
    assert.deepEqual([git.text(["rev-parse", "HEAD"]), git.text(["status", "--porcelain"])], [head, ""]);
    assert.equal(git.run(["rev-parse", "--verify", "--quiet", "refs/tags/v1.1.0"], { ok: [0, 1] }).status, 1, "no tag");
    assert.match(fs.readFileSync(path.join(work, "hub", "config.mjs"), "utf8"), /"1\.0\.0"/);
    for (const name of ["origin", "bic"]) assert.equal(remote(name), `${head}\trefs/heads/main`, `${name} untouched`);

    synced.length = 0;
    const passing = (opts) => {
      synced.push(opts.dryRun ? "dry run" : "push");
      return opts.dryRun ? { kind: "fast-forward" } : { kind: "fast-forward", tags: new Map([["v1.1.0", { to: "c0ffee" }]]) };
    };
    const r = release({ ...quiet, sync: passing, coAuthor: "Copilot App <1+copilot@users.noreply.github.com>" });
    assert.deepEqual(synced, ["dry run", "push"], "checked with the release commit, then synced");
    assert.equal(git.text(["log", "-1", "--format=%B", r.commit]), "Release 1.1.0\n\nCo-authored-by: Copilot App <1+copilot@users.noreply.github.com>");
    assert.equal(git.text(["cat-file", "-t", "refs/tags/v1.1.0"]), "commit", "a lightweight tag");
    assert.match(fs.readFileSync(path.join(work, "package.json"), "utf8"), /"version": "1\.1\.0"/);
    for (const name of ["origin", "bic"]) assert.equal(remote(name), `${r.commit}\trefs/heads/main\n${r.commit}\trefs/tags/v1.1.0`);
  });
});

const TEAMMATE = { name: "Quokka Teammate", email: "quokka@example.org" };
/** A teammate's clone of the team's main (bic), to merge things there the way the team's host would. */
function teammate(dir, bare) {
  const team = path.join(dir, "team");
  gitAt({ cwd: dir, env: as(TEAMMATE) })(["clone", "--quiet", bare.bic, team]);
  const tg = gitAt({ cwd: team, env: as(TEAMMATE) });
  for (const [k, v] of [["user.name", TEAMMATE.name], ["user.email", TEAMMATE.email], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) tg(["config", k, v]);
  const merge = (files, message) => {
    tg(["pull", "--quiet", "--ff-only", "origin", "main"]);
    const sha = commit(tg, team, files, message);
    tg(["push", "--quiet", "origin", "main"]);
    return sha;
  };
  return { merge };
}
const teamPriv = () => ({ remotes: ["bic", "origin"], main: "bic", identities: new Map([[ME.email, PUBLIC_ME]]), github: { repo: "wombat/hub" } });

test("with a team's main, a release builds on what the team merged there, and stops on rewritten history or a stray commit", () => {
  withTemp((dir) => {
    const { work, git, bare } = releasable(dir);
    const priv = teamPriv();
    const check = (opts = {}) => preflight({ root: work, version: "1.1.0", priv, ...opts });
    git(["update-ref", "refs/tags/v1.0.0", "HEAD"]);
    for (const r of ["bic", "origin"]) git(["push", "--quiet", r, "v1.0.0"]);
    const { merge } = teammate(dir, bare);
    const theirs = merge({ "notes.md": "from the team\n" }, "Add notes");

    // A dry run says it would build on it, and leaves main where it is; a release fast-forwards main to it, and their
    // commit is fine: it's on the team's main.
    const head = git.text(["rev-parse", "HEAD"]);
    check({ dryRun: true });
    assert.equal(git.text(["rev-parse", "HEAD"]), head);
    const pf = check();
    assert.deepEqual([pf.head, pf.team.map((t) => t[1])], [theirs, [`${TEAMMATE.name} <${TEAMMATE.email}>`]]);

    // The backup is the team's main's: a commit there the tool didn't make stops the release.
    const og = gitAt({ gitDir: bare.origin, env: as(TEAMMATE) });
    const before = og.text(["rev-parse", "main"]);
    og(["update-ref", "refs/heads/main", og.text(["commit-tree", `${before}^{tree}`, "-p", before, "-m", "Stray"])]);
    assert.throws(() => check(), /origin's main has commits that this repo doesn't[^]*It's a backup of bic's main/);
    og(["update-ref", "refs/heads/main", before]);

    // Main moved on both sides: rebuild on the team's main first.
    commit(git, work, { "mine.md": "mine\n" }, "Mine");
    merge({ "notes.md": "more\n" }, "More notes");
    assert.throws(() => check(), /bic's main moved while you worked[^]*More notes[^]*Rebuild main on it/);
    git(["reset", "--quiet", "--hard", "HEAD~1"]);

    // Someone else's commit that didn't come through the team's main still stops it.
    check();
    commit(git, work, { "drive-by.md": "hi\n" }, "Drive-by fix", { name: "Numbat Visitor", email: "numbat@example.org" });
    assert.throws(() => check(), /isn't by one of your identities in private\.json or on bic's main[^]*Numbat Visitor <numbat@example\.org> Drive-by fix/);
    git(["reset", "--quiet", "--hard", "HEAD~1"]);

    // The team's main without the last release: its history was rewritten.
    const bg = gitAt({ gitDir: bare.bic, env: as(TEAMMATE) });
    bg(["update-ref", "refs/heads/main", bg.text(["commit-tree", `${theirs}^{tree}`, "-m", "Start over"])]);
    assert.throws(() => check(), /bic's main doesn't have v1\.0\.0 any more: its history was rewritten/);
  });
});

test("a release waits for the hub's self-update, and with others' work in it, a gate stop holds back only the public copy", () => {
  withTemp((dir) => {
    const { work, git, bare } = releasable(dir);
    const priv = teamPriv();
    const remote = (name) => gitAt({ cwd: dir }).text(["ls-remote", bare[name], "refs/heads/main", "refs/tags/v1.1.0"]);
    const quiet = { root: work, version: "1.1.0", priv, log: () => {}, tests: () => {} };
    const lock = acquireLock(lockFile(work), "self-update");
    assert.throws(() => release({ ...quiet, sync: () => ({ kind: "none" }) }), /self-update \(pid \d+\) is moving main right now/);
    lock.release();

    const mate = teammate(dir, bare);
    mate.merge({ "notes.md": "from the team\n" }, "Add notes");
    const synced = [];
    // The stop says how many releases in the copy carry others' work GitHub doesn't have yet.
    const gateStop = (others) => (opts) => {
      synced.push(opts.dryRun ? "dry run" : "push");
      const err = new Stop("not pushing; the copy would contain:\n  an email address: notes.md");
      err.gate = true;
      err.others = others;
      throw err;
    };
    const r = release({ ...quiet, sync: gateStop(1) });
    assert.deepEqual([r.copy, synced], [null, ["dry run"]]);
    assert.match(r.blocked, /an email address: notes\.md/);
    for (const name of ["bic", "origin"]) assert.equal(remote(name), `${r.commit}\trefs/heads/main\n${r.commit}\trefs/tags/v1.1.0`, `${name} has the release`);
    assert.equal(lockHolder(lockFile(work)), null, "and the lock is free again");

    // With nobody else's work waiting in the copy, a gate stop is yours to fix: nothing is pushed, and main goes back to
    // where it was before the release fast-forwarded it to the team's new commits. So does a test run that fails.
    mate.merge({ "notes.md": "more from the team\n" }, "More notes");
    const next = { ...quiet, version: "1.2.0" };
    assert.throws(() => release({ ...next, sync: gateStop(0) }), /an email address[^]*v1\.2\.0 were taken back\.\nmain is back at [0-9a-f]{12}/);
    assert.equal(git.text(["rev-parse", "HEAD"]), r.commit);
    const failing = () => {
      throw new Stop("the tests failed (fail 1)");
    };
    assert.throws(() => release({ ...next, sync: () => ({ kind: "fast-forward" }), tests: failing }), /the tests failed \(fail 1\)\nmain is back at/);
    assert.deepEqual([git.text(["rev-parse", "HEAD"]), git.text(["status", "--porcelain"])], [r.commit, ""]);
    assert.equal(remote("origin"), `${r.commit}\trefs/heads/main\n${r.commit}\trefs/tags/v1.1.0`, "nothing pushed");

    // A check that stops it after it saw the team's new commits leaves main alone too: here, a stray commit on the backup.
    const og = gitAt({ gitDir: bare.origin, env: as(TEAMMATE) });
    og(["update-ref", "refs/heads/main", og.text(["commit-tree", `${r.commit}^{tree}`, "-p", r.commit, "-m", "Stray"])]);
    assert.throws(() => release({ ...next, sync: () => ({ kind: "fast-forward" }) }), /origin's main has commits that this repo doesn't/);
    assert.equal(git.text(["rev-parse", "HEAD"]), r.commit);
    og(["update-ref", "refs/heads/main", r.commit]);

    // The team's main moves while the release runs: it refuses the push, and the whole release is taken back.
    const meanwhile = () => mate.merge({ "notes.md": "merged meanwhile\n" }, "Merged meanwhile");
    assert.throws(() => release({ ...next, sync: () => ({ kind: "fast-forward" }), tests: meanwhile }),
      /Nothing was pushed: the release commit and v1\.2\.0 were taken back[^]*\nmain is back at/);
    assert.deepEqual([git.text(["rev-parse", "HEAD"]), git.run(["rev-parse", "--verify", "--quiet", "refs/tags/v1.2.0"], { ok: [0, 1] }).status], [r.commit, 1]);
    assert.equal(remote("origin"), `${r.commit}\trefs/heads/main\n${r.commit}\trefs/tags/v1.1.0`, "the backup didn't get it either");
  });
});

test("a team's main that moves on right after the release's push keeps the release", () => {
  withTemp((dir) => {
    const { work, git, bare } = releasable(dir);
    // A merge lands on the team's main as soon as the release arrives there.
    const hook = path.join(bare.bic, "hooks", "post-receive");
    fs.writeFileSync(hook, [
      "#!/bin/sh",
      "while read old new ref; do",
      '  if [ "$ref" = refs/heads/main ]; then',
      "    c=$(GIT_AUTHOR_NAME=Quokka GIT_AUTHOR_EMAIL=quokka@example.org GIT_COMMITTER_NAME=Quokka GIT_COMMITTER_EMAIL=quokka@example.org \\",
      '      git commit-tree "$new^{tree}" -p "$new" -m "Merged right after")',
      '    git update-ref refs/heads/main "$c"',
      "  fi",
      "done",
      ""].join("\n"));
    fs.chmodSync(hook, 0o755);
    const sync = (opts) => (opts.dryRun ? { kind: "fast-forward" } : { kind: "fast-forward", tags: new Map([["v1.1.0", { to: "c0ffee" }]]) });
    const r = release({ root: work, version: "1.1.0", priv: teamPriv(), log: () => {}, tests: () => {}, sync });
    const refs = (name) => gitAt({ cwd: dir }).text(["ls-remote", bare[name], "refs/heads/main", "refs/tags/v1.1.0"]);
    assert.match(refs("bic"), new RegExp(`${r.commit}\trefs/tags/v1\\.1\\.0`));
    assert.doesNotMatch(refs("bic"), new RegExp(`${r.commit}\trefs/heads/main`), "the team's main moved on");
    assert.equal(refs("origin"), `${r.commit}\trefs/heads/main\n${r.commit}\trefs/tags/v1.1.0`, "and the backup got the release too");
    assert.equal(git.text(["rev-parse", "v1.1.0"]), r.commit);
  });
});

test("a release whose copy the gate stopped doesn't hold back the next one: that one carries its work", () => {
  withTemp((dir) => {
    const work = path.join(dir, "source");
    const git = newRepo(work);
    const a = commit(git, work, { "a.md": "a\n" }, "Start");
    // The team's host merges a pull request with its button: a commit it signs itself, never copied as such.
    fs.writeFileSync(path.join(work, "notes.md"), "from the team\n");
    git(["add", "--all"]);
    const merged = git.text(["hash-object", "-t", "commit", "-w", "--stdin"], { input: Buffer.from([
      `tree ${git.text(["write-tree"])}`, `parent ${a}`, `author ${TEAMMATE.name} <${TEAMMATE.email}> 1700000000 +0000`,
      "committer Team Host <noreply@example.org> 1700000000 +0000", "gpgsig -----BEGIN PGP SIGNATURE-----", " ", " c2lnbmF0dXJl", " -----END PGP SIGNATURE-----",
      "", "Team notes (#1)", ""].join("\n")) });
    git(["update-ref", "refs/heads/main", merged]);
    const r1 = commit(git, work, { "v.md": "1.1.0\n" }, "Release 1.1.0");
    const mine = commit(git, work, { "m.md": "mine\n" }, "Mine");
    const r2 = commit(git, work, { "v.md": "1.2.0\n" }, "Release 1.2.0");
    for (const [name, sha] of [["v1.0.0", a], ["v1.1.0", r1], ["v1.2.0", r2]]) git(["update-ref", `refs/source-tags/${name}`, sha]);
    const sorted = (set) => [...set].sort();
    // GitHub has v1.0.0, and the gate stopped v1.1.0's copy: v1.2.0, the newest, is the one release with the team's work.
    const anchors = releaseAnchors(git, r2, { published: new Set(["v1.0.0"]) });
    assert.deepEqual(sorted(anchors), [a, r2].sort());
    const rewriter = () => createRewriter({ git, identities: new Map([[ME.email, PUBLIC_ME]]), textMap: [], exclude: [] });
    assert.deepEqual(rewriter().rewrite(r2, { anchors }).commits.map((c) => [c.from, "snapshot" in c]), [[a, false], [r2, true]]);
    // Once GitHub has a release, it stays one.
    const both = releaseAnchors(git, r2, { published: new Set(["v1.0.0", "v1.1.0"]) });
    assert.deepEqual(sorted(both), [a, r1, r2].sort());
    assert.deepEqual(rewriter().rewrite(r2, { anchors: both }).commits.map((c) => [c.from, "snapshot" in c]), [[a, false], [r1, true], [mine, false], [r2, false]]);
    // A release's dry run: its stand-in commit is the newest.
    assert.deepEqual(sorted(releaseAnchors(git, mine, { published: new Set(["v1.0.0"]), tip: mine })), [a, mine].sort());
  });
});
