// Shared helpers for the release tools: running git, stopping with a message, and reading private.json.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compilePatterns } from "./gate.mjs";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PRIVATE_FILE = path.join(HERE, "private.json");

/** A planned stop, with a message for the person running the tool (no stack trace). */
export class Stop extends Error {}
export const fail = (m) => {
  throw new Stop(m);
};
export const short = (sha) => sha.slice(0, 12);
export const indent = (s) => s.split("\n").map((l) => `  ${l}`).join("\n");
export const baseEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

export function exec(cmd, args, { cwd, env = baseEnv, input, ok = [0] } = {}) {
  const r = spawnSync(cmd, args, {
    cwd, input, env, maxBuffer: 1 << 30, windowsHide: true,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (r.error) throw r.error;
  if (!ok.includes(r.status)) {
    const shown = args.filter((x, i) => x !== "-c" && args[i - 1] !== "-c").slice(0, 4).join(" ");
    fail(`${cmd} ${shown} failed (exit ${r.status}): ${r.stderr.toString("utf8").trim().slice(0, 800)}`);
  }
  return r;
}

/**
 * git in a work tree (`cwd`) or in a bare repo (`gitDir`, named explicitly, since with safe.bareRepository=explicit
 * git only opens a bare repo that's named). git(args) returns stdout as a Buffer; git.text trims it to a string;
 * git.run returns the whole result, for exit codes listed in `ok`.
 */
export function gitAt({ cwd, gitDir, env = baseEnv }) {
  const opts = (o = {}) => {
    const e = o.env ?? env;
    return { cwd: o.cwd ?? cwd ?? gitDir, env: gitDir ? { ...e, GIT_DIR: gitDir } : e, input: o.input, ok: o.ok };
  };
  const git = (args, o) => exec("git", args, opts(o)).stdout;
  git.run = (args, o) => exec("git", args, opts(o));
  git.text = (args, o) => git(args, o).toString("utf8").trim();
  return git;
}

/** private.json: everything that names you, your employer, your hosts and repos. Git ignores it. */
export function loadPrivate(file = PRIVATE_FILE) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    fail(`${file} is missing. Copy private.example.json next to it to private.json and fill it in.`);
  }
  let p;
  try {
    p = JSON.parse(raw);
  } catch (err) {
    fail(`${file} isn't valid JSON: ${err.message}`);
  }
  const need = (ok, what) => ok || fail(`${file}: ${what}`);
  need(Array.isArray(p.remotes) && p.remotes.length && p.remotes.every((r) => typeof r === "string" && r), '"remotes" lists your git remotes, like ["origin"]');
  need(p.main === undefined || p.main === null || (typeof p.main === "string" && p.remotes.includes(p.main)), '"main" names the remote whose main is the team\'s (one of "remotes")');
  need(typeof p.github?.login === "string" && /^[\w-]+\/[\w.-]+$/.test(p.github?.repo || ""), '"github" has your "login" and the copy\'s "repo" (owner/name)');
  need(p.identities && typeof p.identities === "object" && Object.keys(p.identities).length, '"identities" maps your commit emails to the copy\'s "Name <email>"');
  for (const v of Object.values(p.identities)) need(/^[^<>]+ <[^<>\s]+@[^<>\s]+>$/.test(v), `"${v}" isn't "Name <email>"`);
  need(Array.isArray(p.textMap ?? []) && (p.textMap ?? []).every((x) => Array.isArray(x) && x.length === 2 && x.every((s) => typeof s === "string") && x[0]), '"textMap" is a list of ["from", "to"] pairs');
  need(Array.isArray(p.exclude ?? []) && (p.exclude ?? []).every((x) => typeof x === "string" && x && !x.startsWith("/") && !x.endsWith("/")), '"exclude" lists repo paths like "dir/file.txt"');
  let forbidden;
  try {
    forbidden = compilePatterns(p.forbidden ?? []);
  } catch (err) {
    fail(`${file}: a "forbidden" pattern doesn't compile: ${err.message}`);
  }
  return {
    file,
    // The team's main comes first: it's where releases land, and the other remotes are backups of it.
    remotes: p.main ? [p.main, ...p.remotes.filter((r) => r !== p.main)] : p.remotes,
    main: p.main || null,
    source: p.source || null,
    github: { login: p.github.login, repo: p.github.repo, url: `https://github.com/${p.github.repo}` },
    identities: new Map(Object.entries(p.identities).map(([k, v]) => [k.toLowerCase(), v])),
    textMap: p.textMap ?? [],
    exclude: p.exclude ?? [],
    forbidden,
    allowedTerms: new Set(p.allowedTerms ?? []),
    allowedWords: new Set(p.allowedWords ?? []),
    tokenHosts: p.tokenHosts ?? ["github.com"],
  };
}
