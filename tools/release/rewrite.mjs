// The rewrite that makes the public copy: the same every time, so a commit always maps to the same copy and the
// copy's main only ever fast-forwards.
//
// Each commit of yours keeps its tree, parents, dates and message, except that:
//   - author and committer become the copy's identity for their email ("identities");
//   - the "textMap" replacements apply to every text file and to the message;
//   - the "exclude" paths are left out (and a folder they leave empty goes too).
// Someone else's commits aren't copied as such: a release that includes them becomes one snapshot commit (rewrite).
import { textOf } from "./gate.mjs";
import { fail, short } from "./lib.mjs";

export const textMapper = (textMap) => (s) => textMap.reduce((t, [from, to]) => t.split(from).join(to), s);

function parseEntry(line) {
  const tab = line.indexOf("\t");
  const [mode, type, sha] = line.slice(0, tab).split(" ");
  return { mode, type, sha, name: line.slice(tab + 1) };
}

/** `git` runs in the repo that holds the source commits (see lib.mjs gitAt); the copies are written there too. */
export function createRewriter({ git, identities, textMap = [], exclude = [] }) {
  const mapText = textMapper(textMap);
  const isExcluded = (p) => exclude.some((x) => p === x || p.startsWith(`${x}/`));

  function readCommit(sha, buf = null) {
    const text = textOf(buf || git(["cat-file", "commit", sha]));
    if (text === null) fail(`commit ${short(sha)} isn't valid UTF-8`);
    const i = text.indexOf("\n\n");
    if (i < 0) fail(`can't read commit ${short(sha)}`);
    const header = text.slice(0, i).split("\n");
    if (header.some((l) => l.startsWith(" ") || /^(gpgsig|gpgsig-sha256|mergetag) /.test(l))) {
      fail(`commit ${short(sha)} is signed or has multi-line headers; copying it would drop that`);
    }
    return { header, message: text.slice(i + 2) };
  }

  // What the rewrite needs to know about any commit: its parents, and whether it's yours. A commit that isn't copied
  // as itself (someone else's, such as a merge the team's host signed) is only ever read this far, never strictly.
  function peekCommit(sha) {
    const buf = git(["cat-file", "commit", sha]);
    const raw = buf.toString("latin1");
    const end = raw.indexOf("\n\n");
    const header = (end < 0 ? raw : raw.slice(0, end)).split("\n").filter((l) => !l.startsWith(" "));
    const emails = header.filter((l) => /^(author|committer) /.test(l)).map((l) => (/<([^<>]*)> -?\d+ [+-]\d{4}$/.exec(l)?.[1] || "").toLowerCase());
    return {
      buf,
      parents: header.filter((l) => l.startsWith("parent ")).map((l) => l.slice(7)),
      yours: emails.length > 0 && emails.every((e) => identities.has(e)),
    };
  }

  function mapIdentity(line, sha) {
    const m = /^(author|committer) (.*) <([^<>]*)> (-?\d+ [+-]\d{4})$/.exec(line);
    if (!m) fail(`can't read the ${line.split(" ")[0]} of commit ${short(sha)}`);
    const to = identities.get(m[3].toLowerCase());
    if (!to) fail(`the ${m[1]} of commit ${short(sha)} is ${m[2]} <${m[3]}>, who isn't one of your identities. Copying their commits needs their agreement.`);
    return `${m[1]} ${to} ${m[4]}`;
  }

  const blobMemo = new Map();
  function mapBlob(sha) {
    if (!blobMemo.has(sha)) {
      const text = textOf(git(["cat-file", "blob", sha]));
      const mapped = text === null ? null : mapText(text);
      blobMemo.set(sha, mapped === null || mapped === text ? sha
        : git.text(["hash-object", "-w", "--no-filters", "--stdin"], { input: Buffer.from(mapped, "utf8") }));
    }
    return blobMemo.get(sha);
  }

  // Only trees with a changed file below them are rebuilt; mktree writes them in git's canonical form. A tree with an
  // excluded path below it depends on where it is, so it's remembered by path too. Returns null for a folder that
  // excluding leaves empty.
  const treeMemo = new Map();
  function mapTree(sha, prefix = "") {
    const placed = exclude.some((x) => x.startsWith(prefix));
    const key = placed ? `${prefix}\0${sha}` : sha;
    if (!treeMemo.has(key)) {
      const entries = git(["ls-tree", "-z", sha]).toString("utf8").split("\0").filter(Boolean).map(parseEntry);
      const kept = [];
      let changed = false;
      for (const e of entries) {
        const p = `${prefix}${e.name}`;
        if (placed && isExcluded(p)) {
          changed = true;
          continue;
        }
        const next = e.type === "tree" ? mapTree(e.sha, `${p}/`)
          : e.type === "blob" && (e.mode === "100644" || e.mode === "100755") ? mapBlob(e.sha)
          : e.sha;
        if (next === null) {
          changed = true;
          continue;
        }
        if (next !== e.sha) {
          e.sha = next;
          changed = true;
        }
        kept.push(e);
      }
      treeMemo.set(key, !changed ? sha
        : !kept.length && prefix ? null
        : git.text(["mktree", "-z"], { input: Buffer.from(kept.map((e) => `${e.mode} ${e.type} ${e.sha}\t${e.name}\0`).join(""), "utf8") }));
    }
    return treeMemo.get(key);
  }

  /**
   * Copies `rev` and its history; returns the copy's tip and every { from, to } pair, oldest first.
   *
   * A commit is copied as itself when it's by one of your identities and all its parents were copied. Someone else's
   * commit (a teammate's, a bot's, a merge made on the team's host) isn't: it waits, and so does everything built on it,
   * until a release (a commit in `anchors`, the version tags). That release is copied as one snapshot commit: its tree
   * and message under your identity, on the copy of the last commit before it that was copied. So others' work reaches
   * the copy without their names or emails, the copy depends only on the source and its tags, and it only grows. The
   * tip is the copy of `rev`, or of the last commit before it that was copied.
   */
  function rewrite(rev, { anchors = new Set() } = {}) {
    const from = git.text(["rev-parse", "--verify", `${rev}^{commit}`]);
    const mapped = new Map();
    const firstParent = new Map();
    const commits = [];
    const nearestCopied = (sha) => {
      let at = sha;
      while (at && !mapped.has(at)) at = firstParent.get(at);
      return at || null;
    };
    for (const sha of git.text(["rev-list", "--reverse", "--topo-order", from]).split("\n").filter(Boolean)) {
      const { parents, yours, buf } = peekCommit(sha);
      firstParent.set(sha, parents[0] || null);
      const asItself = yours && parents.every((p) => mapped.has(p));
      if (!asItself && !anchors.has(sha)) continue;
      if (!asItself && !yours) fail(`version tag on commit ${short(sha)}, which isn't by one of your identities: a release is yours`);
      const { header, message } = readCommit(sha, buf);
      let lines;
      let snapshot;
      if (asItself) {
        lines = header.map((line) => {
          if (line.startsWith("tree ")) return `tree ${mapTree(line.slice(5))}`;
          if (line.startsWith("parent ")) return `parent ${mapped.get(line.slice(7))}`;
          if (/^(author|committer) /.test(line)) return mapIdentity(line, sha);
          return line;
        });
      } else {
        const base = nearestCopied(parents[0]);
        snapshot = base ? mapped.get(base) : null;
        lines = [];
        let parentDone = false;
        for (const line of header) {
          if (line.startsWith("parent ")) {
            if (!parentDone && snapshot) lines.push(`parent ${snapshot}`);
            parentDone = true;
          } else if (line.startsWith("tree ")) lines.push(`tree ${mapTree(line.slice(5))}`);
          else if (/^(author|committer) /.test(line)) lines.push(mapIdentity(line, sha));
          else lines.push(line);
        }
      }
      const to = git.text(["hash-object", "-t", "commit", "-w", "--stdin"], { input: Buffer.from(`${lines.join("\n")}\n\n${mapText(message)}`, "utf8") });
      mapped.set(sha, to);
      commits.push(snapshot === undefined ? { from: sha, to } : { from: sha, to, snapshot });
    }
    const at = nearestCopied(from);
    if (!at) fail("the source has no commits that can be copied");
    // What waits for the next release: commits on the first-parent line after the copied tip.
    let waiting = 0;
    for (let s = from; s && s !== at; s = firstParent.get(s)) waiting += 1;
    return { tip: mapped.get(at), commits, waiting };
  }

  const files = (commit) => new Map(git(["ls-tree", "-r", "-z", "--full-tree", commit]).toString("utf8")
    .split("\0").filter(Boolean).map((l) => {
      const e = parseEntry(l);
      return [e.name, e];
    }));

  /** Reads every copy back and compares it with its source, independently of how it was built. */
  function verify(commits) {
    const mapped = new Map(commits.map((c) => [c.from, c.to]));
    const copies = new Set(commits.map((c) => c.to));
    const checked = new Set();
    for (const c of commits) {
      const { from, to } = c;
      const bad = (what) => fail(`check failed: copy ${short(to)} of ${short(from)} ${what}`);
      const a = readCommit(from);
      const b = readCommit(to);
      // A snapshot (a release with others' work in it) has one parent, another copy, where its source has its own.
      const snap = "snapshot" in c;
      if (snap && c.snapshot !== null && !copies.has(c.snapshot)) bad("sits on a commit that isn't part of the copy");
      const want = [];
      let parentDone = false;
      for (const line of a.header) {
        if (!line.startsWith("parent ")) want.push(line);
        else if (!snap) want.push(`parent ${mapped.get(line.slice(7))}`);
        else {
          if (!parentDone && c.snapshot) want.push(`parent ${c.snapshot}`);
          parentDone = true;
        }
      }
      if (want.length !== b.header.length) bad("has different header lines");
      want.forEach((line, i) => {
        const got = b.header[i];
        if (line.startsWith("tree ")) {
          if (!got.startsWith("tree ")) bad("has no tree where its source has one");
        } else if (line.startsWith("parent ")) {
          if (got !== line) bad("has the wrong parent");
        } else if (/^(author|committer) /.test(line)) {
          const [, kind, email, when] = /^(\w+) .* <([^<>]*)> (-?\d+ [+-]\d{4})$/.exec(line);
          const who = identities.get(email.toLowerCase());
          if (!who || got !== `${kind} ${who} ${when}`) bad(`has the wrong ${kind} or date`);
        } else if (got !== line) bad(`changed its ${line.split(" ")[0]} line`);
      });
      if (b.message !== mapText(a.message)) bad("has a message other than the mapped source message");
      const fa = files(from);
      const fb = files(to);
      for (const p of fb.keys()) if (isExcluded(p)) bad(`still has ${p}, which stays out of the copy`);
      const kept = [...fa].filter(([p]) => !isExcluded(p));
      if (kept.length !== fb.size) bad(`has ${fb.size} files where its source has ${kept.length} outside the excluded paths`);
      for (const [p, x] of kept) {
        const y = fb.get(p);
        if (!y || y.mode !== x.mode || y.type !== x.type) bad(`lost ${p} or changed its type`);
        if (x.sha === y.sha || checked.has(`${x.sha}:${y.sha}`)) continue;
        const before = textOf(git(["cat-file", "blob", x.sha]));
        if (before === null || textOf(git(["cat-file", "blob", y.sha])) !== mapText(before)) bad(`changed ${p} beyond the text map`);
        checked.add(`${x.sha}:${y.sha}`);
      }
    }
    return commits.length;
  }

  return { rewrite, verify, mapText };
}
