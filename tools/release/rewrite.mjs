// The rewrite that makes the public copy: the same every time, so a commit always maps to the same copy and the
// copy's main only ever fast-forwards.
//
// Each commit keeps its tree, parents, dates and message, except that:
//   - author and committer become the copy's identity for their email ("identities"; anyone else stops the rewrite);
//   - the "textMap" replacements apply to every text file and to the message;
//   - the "exclude" paths are left out (and a folder they leave empty goes too).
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

  function readCommit(sha) {
    const text = textOf(git(["cat-file", "commit", sha]));
    if (text === null) fail(`commit ${short(sha)} isn't valid UTF-8`);
    const i = text.indexOf("\n\n");
    if (i < 0) fail(`can't read commit ${short(sha)}`);
    const header = text.slice(0, i).split("\n");
    if (header.some((l) => l.startsWith(" ") || /^(gpgsig|gpgsig-sha256|mergetag) /.test(l))) {
      fail(`commit ${short(sha)} is signed or has multi-line headers; copying it would drop that`);
    }
    return { header, message: text.slice(i + 2) };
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

  /** Copies `rev` and its history; returns the copy of `rev` and every { from, to } pair, oldest first. */
  function rewrite(rev) {
    const from = git.text(["rev-parse", "--verify", `${rev}^{commit}`]);
    const mapped = new Map();
    const commits = [];
    for (const sha of git.text(["rev-list", "--reverse", "--topo-order", from]).split("\n").filter(Boolean)) {
      const { header, message } = readCommit(sha);
      const lines = header.map((line) => {
        if (line.startsWith("tree ")) return `tree ${mapTree(line.slice(5))}`;
        if (line.startsWith("parent ")) return `parent ${mapped.get(line.slice(7)) ?? fail(`the parent of ${short(sha)} wasn't copied first`)}`;
        if (/^(author|committer) /.test(line)) return mapIdentity(line, sha);
        return line;
      });
      const to = git.text(["hash-object", "-t", "commit", "-w", "--stdin"], { input: Buffer.from(`${lines.join("\n")}\n\n${mapText(message)}`, "utf8") });
      mapped.set(sha, to);
      commits.push({ from: sha, to });
    }
    if (!commits.length) fail("the source has no commits");
    return { tip: mapped.get(from), commits };
  }

  const files = (commit) => new Map(git(["ls-tree", "-r", "-z", "--full-tree", commit]).toString("utf8")
    .split("\0").filter(Boolean).map((l) => {
      const e = parseEntry(l);
      return [e.name, e];
    }));

  /** Reads every copy back and compares it with its source, independently of how it was built. */
  function verify(commits) {
    const mapped = new Map(commits.map((c) => [c.from, c.to]));
    const checked = new Set();
    for (const { from, to } of commits) {
      const bad = (what) => fail(`check failed: copy ${short(to)} of ${short(from)} ${what}`);
      const a = readCommit(from);
      const b = readCommit(to);
      if (a.header.length !== b.header.length) bad("has different header lines");
      a.header.forEach((line, i) => {
        const got = b.header[i];
        if (line.startsWith("tree ")) {
          if (!got.startsWith("tree ")) bad("has no tree where its source has one");
        } else if (line.startsWith("parent ")) {
          if (got !== `parent ${mapped.get(line.slice(7))}`) bad("has the wrong parent");
        } else if (/^(author|committer) /.test(line)) {
          const [, kind, email, when] = /^(\w+) .* <([^<>]*)> (-?\d+ [+-]\d{4})$/.exec(line);
          if (got !== `${kind} ${identities.get(email.toLowerCase())} ${when}`) bad(`has the wrong ${kind} or date`);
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
