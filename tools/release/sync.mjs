// tools/release/sync.mjs: keeps the public GitHub copy in step with main and its version tags. `npm run release`
// runs it after pushing to your remotes; run it by hand to sync only:
//
//   node tools/release/sync.mjs [--dry-run] [--as-release] [--keep] [--source <url or path>] [--rev <revision>] [--replace <sha>]
//     --dry-run     do everything except the push, and say what the push would do
//     --as-release  a dry run that checks main as if it were released now: a stand-in release commit on it, so the
//                   copy and the gate include others' work a release would publish (the release tool's dry run)
//     --keep        keep the temp repo and print its path (refs/source/main, refs/source-tags/*, refs/github/main,
//                   refs/heads/main)
//     --source      copy main from this URL or local clone instead of private.json's "source"
//     --rev         rewrite this revision of the fetched main instead, for checks (implies --dry-run),
//                   for example refs/source/main~1
//     --replace     replace GitHub's main with a copy that doesn't build on it (an approved rewrite of the copy's
//                   history), only if GitHub's main is still <sha> and the repo is private
//
// Your settings (the GitHub account and repo, your identities, the text map, the paths that stay out of the copy and
// your own forbidden patterns) are in tools/release/private.json, which git ignores; see private.example.json.
//
// Each run works in a new temp repo, so no checkout is touched:
//   1. Fetch main and the tags from the source, and GitHub's main to compare with.
//   2. Rewrite every commit the same way every time (rewrite.mjs), so a commit always maps to the same copy and
//      GitHub's main only ever fast-forwards. Someone else's commits (a teammate's on the team's main) reach the copy
//      only with a release, as that release's one commit under your identity: no name or email of theirs is published.
//      Those releases are the version tags GitHub has, and the newest one (releaseAnchors): a release whose copy the
//      gate stopped is left to the next one, which carries its work.
//   3. Check the rewrite (each copy differs from its source by exactly that), then run the public-copy gate (gate.mjs)
//      over everything a push sends. Any hit stops the run before the push; the stop says whether the copy has others'
//      work GitHub doesn't have yet, so the release tool can still release to your remotes.
//   4. Push main to GitHub as a fast-forward with gh's github.com login, then confirm GitHub's head. GitHub's main with
//      a commit this tool didn't make stops the run (moving it takes a force-push), unless --replace names it.
//   5. Copy the source's version tags (v1.2.3) that are on main: each becomes a lightweight tag on its copied commit,
//      so no tag object, tagger or tag message reaches GitHub. Tags are only ever added, never moved.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultHomes, findHits, hitLines, pushedDocs, realData, secretValues } from "./gate.mjs";
import { baseEnv, exec, fail, gitAt, indent, loadPrivate, short, Stop } from "./lib.mjs";
import { createRewriter } from "./rewrite.mjs";

// Tags copied to GitHub: version tags only, so a tag's name never carries anything but a version.
export const TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The releases where someone else's work joins the copy (rewrite.mjs's anchors), from the source's version tags under
 * refs/source-tags/: the ones GitHub has already (`published`, tag names), and the newest one on `from`'s first-parent
 * line, the release being published; or `tip`, a commit that stands in for a release that isn't tagged yet. An older
 * release GitHub never got (the gate stopped its copy) isn't one: its work joins the copy with the next release that
 * passes, so one stopped release never holds back the ones after it.
 */
export function releaseAnchors(git, from, { published = new Set(), tip = null } = {}) {
  const tagged = new Map();
  for (const name of git.text(["for-each-ref", "--format=%(refname:strip=2)", "refs/source-tags/"]).split("\n").filter(Boolean)) {
    if (!TAG_RE.test(name)) continue;
    const r = git.run(["rev-parse", "--verify", "--quiet", `refs/source-tags/${name}^{commit}`], { ok: [0, 1] });
    if (r.status !== 0) continue;
    const sha = r.stdout.toString("utf8").trim();
    tagged.set(sha, [...(tagged.get(sha) || []), name]);
  }
  const newest = tip || git.text(["rev-list", "--first-parent", from]).split("\n").find((sha) => tagged.has(sha)) || null;
  const anchors = new Set([...tagged].filter(([, names]) => names.some((n) => published.has(n))).map(([sha]) => sha));
  if (newest) anchors.add(newest);
  return anchors;
}

/**
 * Syncs (or with dryRun, checks) the copy. Returns { kind, text, tip, head, adding, tags }: kind is "none",
 * "create", "fast-forward" or "replace" (GitHub's main has commits that aren't part of this copy).
 */
export function syncGitHub(options, priv, { log = (m) => console.log(`[sync] ${m}`), homes = defaultHomes() } = {}) {
  const opts = { dryRun: false, keep: false, source: priv.source, rev: null, replace: null, asRelease: false, ...options };
  if (opts.rev || opts.asRelease) opts.dryRun = true;
  if (!opts.source) fail(`say where to copy main from: --source, or "source" in ${priv.file}`);
  const { login, repo: ghRepo, url: ghUrl } = priv.github;
  // github.com commands never see a token from the environment (it may belong to another host), only gh's stored login.
  const githubEnv = { ...baseEnv, GH_HOST: "github.com" };
  for (const k of Object.keys(githubEnv)) if (/^(GH|GITHUB)_(ENTERPRISE_)?TOKEN$/i.test(k)) delete githubEnv[k];
  // Per-command git settings for github.com; nothing is written to any git config. The first keeps the HTTPS URL (a
  // global insteadOf may turn github.com URLs into SSH, which signs in as whoever owns the SSH key). The other two
  // make gh's github.com login the only credential helper.
  const GITHUB_GIT = [
    "-c", `url.https://github.com/${login}/.insteadOf=https://github.com/${login}/`,
    "-c", "credential.helper=",
    "-c", "credential.helper=!gh auth git-credential",
  ];
  const gh = (args) => exec("gh", args, { env: githubEnv, cwd: os.tmpdir() }).stdout.toString("utf8").trim();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-github-sync-"));
  const git = gitAt({ gitDir: dir });
  const isAncestor = (a, b) => git.run(["merge-base", "--is-ancestor", a, b], { ok: [0, 1] }).status === 0;
  const remoteRefs = () => new Map(git([...GITHUB_GIT, "ls-remote", `${ghUrl}.git`], { env: githubEnv }).toString("utf8")
    .split("\n").filter(Boolean).map((l) => {
      const [sha, ref] = l.split("\t");
      return [ref, sha];
    }));

  function plan(tip, head) {
    if (head === tip) return { kind: "none", text: "GitHub's main is already this copy" };
    if (!head) return { kind: "create", text: "a push would create GitHub's main" };
    if (isAncestor(head, tip)) return { kind: "fast-forward", text: `a push would fast-forward GitHub's main from ${short(head)}` };
    const foreign = git.text(["log", "--format=%h %an: %s", "-n", "5", head, "--not", tip]);
    return { kind: "replace", text: `GitHub's main ${short(head)} has commits that aren't part of this copy, so the release tool didn't make them:\n${indent(foreign)}\nUpdating it takes --replace ${head}` };
  }

  // The source's version tags on the copied history, each with its copied commit. An annotated source tag is copied
  // as a lightweight one, so its tagger and message stay behind.
  function copiedTags(commits) {
    const mapped = new Map(commits.map((c) => [c.from, c.to]));
    const tags = new Map();
    for (const name of git.text(["for-each-ref", "--format=%(refname:strip=2)", "refs/source-tags/"]).split("\n").filter(Boolean)) {
      const r = git.run(["rev-parse", "--verify", "--quiet", `refs/source-tags/${name}^{commit}`], { ok: [0, 1] });
      const from = r.status === 0 ? r.stdout.toString("utf8").trim() : null;
      if (!TAG_RE.test(name)) log(`Not copying tag ${name}: only version tags like v1.2.3 are copied`);
      else if (!from || !mapped.has(from)) log(`Not copying tag ${name}: it isn't on the copied main`);
      else tags.set(name, { from, to: mapped.get(from) });
    }
    return tags;
  }

  // The tags a push adds. A tag GitHub already has on another commit stops the run: moving it takes a force-push.
  function newTags(tags, refs) {
    const add = [];
    for (const [name, t] of tags) {
      const at = refs.get(`refs/tags/${name}`);
      if (!at) add.push(name);
      else if (at !== t.to) fail(`GitHub's tag ${name} is ${at}, not ${t.to} (the copy of ${short(t.from)}). Moving a tag takes a force-push, so this stops here: ask first.`);
    }
    return add;
  }
  const tagText = (tags, names) => names.map((n) => `${n} -> ${short(tags.get(n).to)}`).join(", ");

  function push(tip, head, p, tags, adding) {
    if (opts.replace && p.kind !== "replace") fail(`--replace isn't needed: ${p.text}. Run without it.`);
    if (p.kind === "none" && !adding.length) log(`${p.text}, with every tag. Nothing to push.`);
    else {
      if (p.kind === "replace") {
        if (opts.replace !== head) fail(`${p.text}. That takes a force-push, so this stops here: ask first.`);
        if (gh(["api", `repos/${ghRepo}`, "--jq", ".private"]) !== "true") fail(`--replace only works while ${ghRepo} is private`);
      }
      if (p.kind === "none") log(`${p.text}.`);
      else log(p.kind === "replace" ? `Replacing GitHub's main ${short(head)} with ${short(tip)}, only if it's still ${short(head)}`
        : `Pushing ${head ? `${short(head)}..${short(tip)}` : `${short(tip)} as a new branch`} to ${ghRepo}`);
      if (adding.length) log(`Adding lightweight tag${adding.length === 1 ? "" : "s"} ${tagText(tags, adding)}`);
      const lease = p.kind === "replace" ? [`--force-with-lease=refs/heads/main:${head}`] : [];
      const specs = [...(p.kind === "none" ? [] : ["refs/heads/main:refs/heads/main"]), ...adding.map((n) => `${tags.get(n).to}:refs/tags/${n}`)];
      const out = git([...GITHUB_GIT, "push", "--porcelain", ...lease, `${ghUrl}.git`, ...specs], { env: githubEnv });
      for (const l of out.toString("utf8").trim().split("\n")) log(`  ${l}`);
    }
    let sha = "";
    for (let i = 0; i < 6 && sha !== tip; i++) {
      if (i) sleep(2000);
      sha = gh(["api", `repos/${ghRepo}/commits/main`, "--jq", ".sha"]);
    }
    const after = remoteRefs();
    if (sha !== tip || after.get("refs/heads/main") !== tip) fail(`GitHub's main is ${sha || "missing"}, not ${tip}`);
    for (const [name, t] of tags) {
      if (after.get(`refs/tags/${name}`) !== t.to) fail(`GitHub's tag ${name} is ${after.get(`refs/tags/${name}`) || "missing"}, not ${t.to}`);
      const type = gh(["api", `repos/${ghRepo}/git/ref/tags/${name}`, "--jq", ".object.type"]);
      if (type !== "commit") fail(`GitHub's tag ${name} points at a ${type} object, not straight at a commit`);
    }
    const others = [...after.keys()].filter((r) => r !== "HEAD" && r !== "refs/heads/main" && !(r.startsWith("refs/tags/") && tags.has(r.slice("refs/tags/".length))));
    const visibility = gh(["api", `repos/${ghRepo}`, "--jq", ".visibility"]);
    const tagged = tags.size ? `; lightweight tags ${[...tags].map(([n, t]) => `${n} -> ${t.to}`).join(", ")}` : "";
    log(`${ghUrl} (${visibility}): main is ${tip}${tagged}${others.length ? `. Other refs, left alone: ${others.join(", ")}` : `, and it has no other ${tags.size ? "refs" : "branches or tags"}`}`);
  }

  try {
    exec("git", ["init", "--quiet", "--bare", "--object-format=sha1", dir], { cwd: os.tmpdir() });
    log(`Fetching main and tags from ${opts.source}`);
    git(["fetch", "--quiet", "--no-tags", opts.source, "+refs/heads/main:refs/source/main", "+refs/tags/*:refs/source-tags/*"]);
    let from = git.text(["rev-parse", "--verify", `${opts.rev || "refs/source/main"}^{commit}`]);
    const who = gh(["api", "user", "--jq", ".login"]);
    if (who !== login) fail(`gh's github.com login is ${who}, not ${login}`);
    const refs = remoteRefs();
    const head = refs.get("refs/heads/main") ?? null;
    if (head) git([...GITHUB_GIT, "fetch", "--quiet", "--no-tags", `${ghUrl}.git`, "+refs/heads/main:refs/github/main"], { env: githubEnv });
    const rewriter = createRewriter({ git, identities: priv.identities, textMap: priv.textMap, exclude: priv.exclude });
    // A release's dry run: a stand-in for the release commit (the same files, under one of your identities), so the
    // copy and the gate see what the release would publish, others' work included.
    let tip = null;
    const tagsAtFrom = git.text(["for-each-ref", "--points-at", from, "--format=%(refname:strip=2)", "refs/source-tags/"]).split("\n");
    if (opts.asRelease && !tagsAtFrom.some((n) => TAG_RE.test(n))) {
      const email = [...priv.identities.keys()][0];
      const id = { GIT_AUTHOR_NAME: "Release", GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: "Release", GIT_COMMITTER_EMAIL: email };
      tip = git.text(["commit-tree", `${from}^{tree}`, "-p", from, "-m", "Release (dry run)"], { env: { ...baseEnv, ...id } });
      log(`Checking as a release: a stand-in release commit ${short(tip)} on ${short(from)}`);
      from = tip;
    }
    const published = new Set([...refs.keys()].filter((r) => r.startsWith("refs/tags/")).map((r) => r.slice("refs/tags/".length)));
    // The copy builds on every release GitHub has, so the source must have all their tags (fetches with --no-tags
    // don't bring them): without one, its work would join a later release and GitHub's main couldn't fast-forward.
    const sourceTags = new Set(git.text(["for-each-ref", "--format=%(refname:strip=2)", "refs/source-tags/"]).split("\n").filter(Boolean));
    const missing = [...published].filter((n) => TAG_RE.test(n) && !sourceTags.has(n));
    if (missing.length) fail(`GitHub has ${missing.join(", ")}, which ${opts.source} doesn't have. Fetch the tags (git fetch --tags ${priv.main || "origin"}) and try again.`);
    const anchors = releaseAnchors(git, from, { published, tip });
    const { tip: copyTip, commits, waiting } = rewriter.rewrite(from, { anchors });
    git(["update-ref", "refs/heads/main", copyTip]);
    rewriter.verify(commits);
    // Releases with others' work in them that GitHub doesn't have yet. A gate stop then may come from that work.
    const fresh = commits.filter((c) => "snapshot" in c && !(head && isAncestor(c.to, head)));
    log(`Checked ${commits.length} commits: each differs from its source only by the identity, the text map${priv.exclude.length ? ` and the ${priv.exclude.length === 1 ? "path that stays" : `${priv.exclude.length} paths that stay`} out` : ""}`
      + `${commits.some((c) => "snapshot" in c) ? `, or is a release with others' work in it as one commit under your name (${commits.filter((c) => "snapshot" in c).length})` : ""}`);
    if (waiting) log(`${waiting} commit${waiting === 1 ? "" : "s"} after the copy's tip wait for the next release: there's someone else's work among them, and the copy gets that with a release`);

    const started = Date.now();
    const docs = pushedDocs(git, copyTip);
    const real = realData(homes);
    const secrets = secretValues({ hubHome: homes.hubHome, hosts: priv.tokenHosts, env: process.env });
    const hits = findHits(docs, { real, secrets, forbidden: priv.forbidden, allowedTerms: priv.allowedTerms, allowedWords: priv.allowedWords, publishedDocs: head ? pushedDocs(git, head) : null });
    if (hits.length) {
      // A gate stop, so the release tool can tell it from other failures, with how many releases in the copy carry
      // others' work GitHub doesn't have yet: with any, the stop may be theirs.
      const err = new Stop(`not pushing; the copy would contain:\n${hitLines(hits).join("\n")}`);
      err.gate = true;
      err.others = fresh.length;
      throw err;
    }
    log(`Gate passed in ${((Date.now() - started) / 1000).toFixed(1)}s: ${docs.length} objects, against ${secrets.length} secrets, `
      + `${priv.forbidden.length} patterns of yours and the generic ones, ${real.ids.size} real ids, ${real.titles.size} real titles and names, `
      + `and ${real.names.size} proper names${head ? ` (new ones only, compared with GitHub's ${short(head)})` : ""}`);
    log(`${commits.length} commits: source ${from} -> copy ${copyTip}${waiting ? ` (the copy of the last release)` : ""}`);

    const tags = copiedTags(commits);
    const adding = newTags(tags, refs);
    if (tags.size) log(`Tags on main: ${tagText(tags, [...tags.keys()])}`);
    const p = plan(copyTip, head);
    if (opts.dryRun) {
      log(`Dry run, nothing pushed: ${p.text}${adding.length ? `, and it would add lightweight tag${adding.length === 1 ? "" : "s"} ${adding.join(", ")}` : ""}.`);
    } else push(copyTip, head, p, tags, adding);
    return { ...p, tip: copyTip, head, adding, tags };
  } finally {
    if (opts.keep) log(`Temp repo kept: ${dir}`);
    else fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function cli() {
  const opts = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--keep") opts.keep = true;
    else if (a === "--as-release") opts.asRelease = true;
    else if (a === "--source" || a === "--rev" || a === "--replace") {
      const v = argv[++i];
      if (!v) fail(`${a} needs a value`);
      if (a === "--source") opts.source = v;
      else if (a === "--rev") opts.rev = v;
      else if (/^[0-9a-f]{40}$/.test(v)) opts.replace = v;
      else fail("--replace needs GitHub's current main as a full 40-character SHA");
    } else fail(`unknown option ${a}. Usage: node tools/release/sync.mjs [--dry-run] [--as-release] [--keep] [--source <url or path>] [--rev <revision>] [--replace <sha>]`);
  }
  syncGitHub(opts, loadPrivate());
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    cli();
  } catch (err) {
    console.error(`[sync] Stopped: ${err instanceof Stop ? err.message : err.stack}`);
    process.exitCode = 1;
  }
}
