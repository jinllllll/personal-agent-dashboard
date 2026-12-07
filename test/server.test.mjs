import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { startHub, triggerText } from "../hub/server.mjs";
import { Store } from "../hub/store.mjs";
import { toastXml } from "../hub/notify.mjs";
import { readAppDb } from "../hub/appdb.mjs";

function request(port, { method = "GET", path: p, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: p,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, text });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function withHub(fn, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-test-"));
  const hub = await startHub({ home, copilotHome: home, appDbPath: null, tail: false, port: 0, writeHubInfo: false, runtimeTtlMs: 0, log: () => {}, ...extra });
  const bearer = { Authorization: `Bearer ${hub.token}` };
  const browser = { Cookie: `agent_hub=${hub.token}`, Origin: `http://127.0.0.1:${hub.port}` };
  const state = async () => (await request(hub.port, { path: "/api/state", headers: bearer })).json;
  try {
    await fn({ hub, home, port: hub.port, bearer, browser, state });
  } finally {
    await hub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const ingest = (port, bearer, sessionId, events, version = "0.3.0") =>
  request(port, { method: "POST", path: "/api/ingest", headers: bearer, body: { sessionId, sidecar: { pid: 42, version }, events } });

const ts = () => new Date().toISOString();
let seq = 0;
const e = (type, data = {}) => ({ id: `e${++seq}`, type, timestamp: ts(), data });
// An event from some minutes ago: a prompt whose result comes later than 10 minutes isn't answered live.
const earlier = (minutes, ev) => ({ ...ev, timestamp: new Date(Date.now() - minutes * 60_000).toISOString() });

// A pid that just exited, standing in for a session runtime that went away.
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
// The runtime's inuse.<pid>.lock in the session's state folder, as the Copilot runtime writes it.
function inuseLock(home, id, pid, mtime = null) {
  const dir = path.join(home, "session-state", id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `inuse.${pid}.lock`);
  fs.writeFileSync(file, String(pid));
  if (mtime) fs.utimesSync(file, mtime, mtime);
}

test("rejects missing tokens, foreign Hosts and cross-origin browser writes", async () => {
  await withHub(async ({ port, bearer, browser }) => {
    assert.equal((await request(port, { method: "POST", path: "/api/ingest", body: { sessionId: "s1", events: [] } })).status, 401);
    assert.equal((await request(port, { path: "/api/state", headers: { ...bearer, Host: "evil.example:80" } })).status, 421);
    await ingest(port, bearer, "s1", []);
    const msg = { text: "hi", mode: "enqueue" };
    const foreign = await request(port, { method: "POST", path: "/api/sessions/s1/messages", headers: { ...browser, Origin: "http://127.0.0.1:3000" }, body: msg });
    assert.equal(foreign.status, 403);
    const noOrigin = await request(port, { method: "POST", path: "/api/sessions/s1/messages", headers: { Cookie: browser.Cookie }, body: msg });
    assert.equal(noOrigin.status, 403);
    const ok = await request(port, { method: "POST", path: "/api/sessions/s1/messages", headers: browser, body: msg });
    assert.equal(ok.status, 201);
  });
});

test("the dashboard page is served with a strict CSP", async () => {
  await withHub(async ({ port }) => {
    const page = await request(port, { path: "/" });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"], /script-src 'self'; style-src 'self'/);
    assert.equal(page.headers["x-frame-options"], "DENY");
  });
});

test("a second hub on the same port fails before it opens its database", async () => {
  await withHub(async ({ port }) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-test-"));
    try {
      await assert.rejects(startHub({ home: other, copilotHome: other, appDbPath: null, tail: false, port, writeHubInfo: false, log: () => {} }), { code: "EADDRINUSE" });
      assert.equal(fs.existsSync(path.join(other, "hub.db")), false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

test("the app's internal helper sessions under the Copilot home are hidden, even with a \\\\?\\ path", async () => {
  await withHub(async ({ home, port, bearer, state }) => {
    const probe = `\\\\?\\${path.join(home, "canvas-catalog-probe")}`;
    await ingest(port, bearer, "probe", [e("session.start", { context: { cwd: probe } }), e("user.message", { content: "probe" })]);
    await ingest(port, bearer, "real", [e("session.start", { context: { cwd: "C:\\repo\\project" } }), e("user.message", { content: "work" })]);
    const ids = (await state()).sessions.map((s) => s.id);
    assert.deepEqual(ids, ["real"]);
  });
});

test("a dashboard message is claimed once, then confirmed by the matching user.message", async () => {
  await withHub(async ({ hub, port, bearer, browser, state }) => {
    await ingest(port, bearer, "s1", []);
    const created = await request(port, { method: "POST", path: "/api/sessions/s1/messages", headers: browser, body: { text: "please add tests", mode: "immediate" } });
    assert.equal(created.json.message.status, "pending");

    const other = await request(port, { path: "/api/outbox/s2?wait=0", headers: bearer });
    assert.deepEqual(other.json.messages, []);
    const first = await request(port, { path: "/api/outbox/s1?wait=0&pid=42", headers: bearer });
    assert.equal(first.json.messages.length, 1);
    assert.equal(first.json.messages[0].mode, "immediate");
    const second = await request(port, { path: "/api/outbox/s1?wait=0&pid=42", headers: bearer });
    assert.deepEqual(second.json.messages, []);

    const id = first.json.messages[0].id;
    const accepted = await request(port, { method: "POST", path: `/api/outbox/${id}/ack`, headers: bearer, body: { phase: "accepted", sentMessageId: "um-1" } });
    assert.equal(accepted.json.message.status, "accepted");
    await ingest(port, bearer, "s1", [e("user.message", { content: "please add tests", messageId: "um-1" })]);
    assert.equal(hub.store.getMessage(id).status, "delivered");
    assert.equal((await state()).sessions.find((s) => s.id === "s1").state, "working");
  });
});

test("a waiting long-poll is woken by a new message", async () => {
  await withHub(async ({ port, bearer, browser }) => {
    await ingest(port, bearer, "s1", []);
    const poll = request(port, { path: "/api/outbox/s1?wait=5000", headers: bearer });
    await new Promise((r) => setTimeout(r, 100));
    await request(port, { method: "POST", path: "/api/sessions/s1/messages", headers: browser, body: { text: "wake up", mode: "enqueue" } });
    const res = await poll;
    assert.equal(res.json.messages.length, 1);
    assert.equal(res.json.messages[0].text, "wake up");
  });
});

test("a sidecar that drops its long-poll goes stale after a short grace period", async () => {
  await withHub(async ({ hub, port, bearer }) => {
    await ingest(port, bearer, "s1", []);
    const rec = hub.store.sessions.get("s1");
    await new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/api/outbox/s1?wait=5000", headers: { Host: `127.0.0.1:${port}`, ...bearer } });
      req.on("error", () => {});
      req.end();
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 100);
      }, 100);
    });
    assert.equal(rec.pollsOpen, 0);
    assert.equal(hub.store.isLive(rec), true);
    assert.equal(hub.store.isLive(rec, Date.now() + 11_000), false);
  });
});

test("a sidecar that outlives its runtime doesn't keep the session live or working; its question stays, marked not running", async () => {
  await withHub(async ({ home, port, bearer, browser, state }) => {
    const gone = deadPid();
    inuseLock(home, "w", gone);
    inuseLock(home, "q", gone);
    // Both sidecars still report in, as orphaned sidecars do, but no shutdown event ever came.
    await ingest(port, bearer, "w", [e("user.message", { content: "build it" }), e("assistant.turn_start", { turnId: "1" })]);
    await ingest(port, bearer, "q", [e("assistant.turn_start", { turnId: "1" }), e("user_input.requested", { requestId: "q1", question: "Ship it?" })]);
    const s = await state();
    const session = (id) => s.sessions.find((x) => x.id === id);
    const task = (id) => s.model.tasks.find((t) => t.id === id);
    assert.deepEqual([session("w").live, session("w").state, task("w").column], [false, "idle", "done"]);
    assert.deepEqual([session("q").live, task("q").column, task("q").stopped], [false, "needs", true]);
    assert.deepEqual(s.model.review.items.map((i) => [i.requestId, i.answerable, i.answerNote, i.stopped]), [["q1", false, "not-running", true]]);
    assert.deepEqual([s.model.counts.working, s.hub.liveSidecars], [0, 0]);
    assert.equal(s.model.agents.find((a) => a.key === "other").status, "needs");
    const answer = await request(port, { method: "POST", path: "/api/answers", headers: browser, body: { session_id: "q", request_id: "q1", kind: "question", response: { answer: "yes" } } });
    assert.equal(answer.status, 409);
    assert.match(answer.json.error, /isn't running/);
  });
});

test("a sidecar that goes quiet without a shutdown, with no runtime pid to check, leaves its session not running", async () => {
  await withHub(async ({ hub, port, bearer, state }) => {
    await ingest(port, bearer, "w", [e("assistant.turn_start", { turnId: "1" })]);
    await ingest(port, bearer, "q", [e("assistant.turn_start", { turnId: "1" }), e("user_input.requested", { requestId: "q1", question: "Ship it?" })]);
    for (const id of ["w", "q"]) hub.store.sessions.get(id).sidecar.lastSeen = 0;
    const context = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
    const brief = (id) => context.sessions.filter((x) => x.id === id).map((x) => [x.state, x.live, x.running])[0];
    assert.deepEqual([brief("w"), brief("q")], [["idle", false, false], ["needs_input", false, false]]);
    const tasks = (await state()).model.tasks;
    assert.deepEqual(["w", "q"].map((id) => tasks.find((t) => t.id === id)).map((t) => [t.column, t.stopped]), [["done", true], ["needs", true]]);
  });
});

test("messages wait for a running runtime: an orphaned sidecar can't take them, the session's new sidecar can", async () => {
  await withHub(async ({ home, port, bearer, browser }) => {
    inuseLock(home, "s1", deadPid());
    await ingest(port, bearer, "s1", [e("user.message", { content: "hi" })]);
    const send = (text) => request(port, { method: "POST", path: "/api/sessions/s1/messages", headers: browser, body: { text, mode: "enqueue" } });
    const poll = (query) => request(port, { path: `/api/outbox/s1?wait=0&${query}`, headers: bearer }).then((r) => r.json.messages.map((m) => m.text));
    await send("first");
    assert.deepEqual(await poll("pid=42"), [], "the old sidecar's runtime is gone");
    // The session is opened again: a new runtime, and a 0.3.1 sidecar that says which runtime it belongs to.
    inuseLock(home, "s1", process.pid);
    assert.deepEqual(await poll(`pid=43&ppid=${process.pid}`), ["first"]);
    await send("second");
    assert.deepEqual(await poll("pid=42"), [], "an older sidecar can't take messages while a newer one serves the session");
    assert.deepEqual(await poll(`pid=43&ppid=${process.pid}`), ["second"]);
  });
});

test("a runtime pid seen dead stays dead, even if Windows reuses the number", async () => {
  await withHub(async ({ hub, home, port, bearer, state }) => {
    // The lock predates the death, so a live process with that pid now is a different process.
    inuseLock(home, "r", process.pid, new Date(Date.now() - 60_000));
    await ingest(port, bearer, "r", []);
    hub.store.noteDeadRuntime("r", process.pid);
    await ingest(port, bearer, "r", [e("assistant.turn_start", { turnId: "1" })]);
    const r = (await state()).sessions.find((x) => x.id === "r");
    assert.deepEqual([r.live, r.state], [false, "idle"]);
  });
});

test("prompts are backfilled from each session's log: yours count; kickoffs, automations and headless runs don't", async () => {
  await withHub(async ({ hub, home, port, bearer, browser }) => {
    const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
    const um = (n, data = {}) => ({ type: "user.message", id: `u${++seq}`, timestamp: minutesAgo(n), data: { content: "hello", ...data } });
    const log = (id, events, client = null) => {
      const dir = path.join(home, "session-state", id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "events.jsonl"), events.map((x) => JSON.stringify(x)).join("\n") + "\n");
      if (client) fs.writeFileSync(path.join(dir, "workspace.yaml"), `id: ${id}\nclient_name: ${client}\n`);
    };
    const typed = um(60);
    log("child-one", [um(120, { source: "agent-coord-1" }), typed, um(30, { source: "system" }), um(20, { source: "agent-coordinator-results" })]);
    log("cli-run-1", [um(90, { agentMode: "autopilot" })], "github/cli");
    // The hub meets both sessions after those prompts happened, so only the backfill can see them.
    await ingest(port, bearer, "child-one", [e("assistant.turn_start", { turnId: "9" })]);
    await ingest(port, bearer, "cli-run-1", [e("assistant.turn_start", { turnId: "9" })]);
    await hub.scanPrompts();
    const prompted = async (id) => (await request(port, { path: "/api/curator/context", headers: bearer })).json.sessions.find((s) => s.id === id)?.prompted_at;
    assert.equal(await prompted("child-one"), typed.timestamp);
    assert.equal(await prompted("cli-run-1"), null, "a headless run's own prompt isn't yours");
    // Later prompts arrive live; a dashboard prompt counts as soon as it's sent.
    await ingest(port, bearer, "child-one", [e("user.message", { content: "and the tests?" }), e("user.message", { content: "status", source: "agent-coord-1" })]);
    assert.ok(Date.now() - Date.parse(await prompted("child-one")) < 60_000);
    await request(port, { method: "POST", path: "/api/sessions/cli-run-1/messages", headers: browser, body: { text: "Also check the logs", mode: "enqueue" } });
    assert.ok(Date.now() - Date.parse(await prompted("cli-run-1")) < 60_000);
  });
});

test("flags: one click on an agent or a card; Flagged shows just those; pins from before 0.4 become flags", async () => {
  await withHub(async ({ port, bearer, browser, state }) => {
    await ingest(port, bearer, "s1", [e("user.message", { content: "hi" }), e("assistant.turn_start", { turnId: "1" })]);
    await ingest(port, bearer, "s2", [e("user.message", { content: "hello" })]);
    const flag = (id, flagged) => request(port, { method: "POST", path: `/api/tasks/${id}/flag`, headers: browser, body: { flagged } });
    assert.equal((await flag("s1", "yes")).status, 400);
    assert.equal((await flag("nope", true)).status, 404);
    assert.equal((await flag("s1", true)).status, 200);
    let m = (await state()).model;
    assert.deepEqual([m.tasks.find((t) => t.id === "s1").flagged, m.scopes.flagged.tasks], [true, ["s1"]]);
    // "pinned" is still accepted as the old name of "flagged".
    await request(port, { method: "POST", path: "/api/agents/other/override", headers: browser, body: { pinned: true } });
    m = (await state()).model;
    assert.equal(m.agents.find((a) => a.key === "other").flagged, true);
    assert.deepEqual([...m.scopes.flagged.tasks].sort(), ["s1", "s2"], "a flagged agent brings its cards");
    await flag("s1", false);
    await request(port, { method: "POST", path: "/api/agents/other/override", headers: browser, body: { flagged: false } });
    assert.deepEqual((await state()).model.scopes.flagged, { agents: [], tasks: [], needs: 0, review: 0, moreNeeds: 0 });
    // Queued cards are replaced when they start, so a flag on one would be lost.
    const queued = await request(port, { method: "POST", path: "/api/sessions/s2/messages", headers: browser, body: { text: "Later: tidy up", mode: "enqueue" } });
    assert.equal((await flag(`msg:${queued.json.message.id}`, true)).status, 409);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-store-"));
  try {
    let store = new Store(path.join(dir, "hub.db"));
    store.setOverride("agent:project:p1", { name: "Mine", pinned: true });
    store.close();
    store = new Store(path.join(dir, "hub.db"));
    assert.deepEqual(store.overrides["agent:project:p1"], { name: "Mine", flagged: true });
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Open in Copilot: the hub opens ghapp://sessions/<id> only for a session id it knows, and logs every outcome", async () => {
  const opened = [];
  const logs = [];
  const known = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const broken = "11111111-2222-4333-8444-555555555555";
  const openLink = async (url) => {
    if (url.endsWith(broken)) throw Object.assign(new Error("spawn rundll32.exe ENOENT"), { code: "ENOENT" });
    opened.push(url);
  };
  await withHub(async ({ port, bearer, browser }) => {
    await ingest(port, bearer, known, []);
    await ingest(port, bearer, broken, []);
    const open = (session_id, headers = browser) => request(port, { method: "POST", path: "/api/open-in-copilot", headers, body: { session_id } });
    for (const bad of ["s1", "ghapp://sessions/x", `${known} & calc`, known.toUpperCase(), 42]) {
      assert.equal((await open(bad)).status, 400, String(bad));
    }
    assert.equal((await open("00000000-0000-4000-8000-000000000000")).status, 404, "not a session the hub knows");
    assert.equal((await open(known, { ...browser, Origin: "http://evil.example" })).status, 403);
    assert.equal((await open(known, { Origin: browser.Origin })).status, 401);
    const ok = await open(known);
    assert.deepEqual([ok.status, ok.json.url], [200, `ghapp://sessions/${known}`]);
    const failed = await open(broken);
    assert.equal(failed.status, 502);
    assert.match(failed.json.error, /ENOENT/);
    assert.deepEqual(opened, [`ghapp://sessions/${known}`], "nothing else was launched");
    const opens = logs.filter((l) => l.includes("in Copilot"));
    assert.equal(opens.filter((l) => l.includes("refused (not a session id)")).length, 5, "bad ids are logged, never echoed");
    assert.ok(!opens.some((l) => l.includes("calc")));
    assert.deepEqual(opens.slice(5), [
      "[agent-hub] open in Copilot refused (00000000-0000-4000-8000-000000000000): unknown session",
      `[agent-hub] opened ghapp://sessions/${known} in Copilot`,
      `[agent-hub] open in Copilot failed (${broken}): ENOENT`,
    ]);
  }, { openLink, log: (...a) => logs.push(a.join(" ")) });
});

test("opening a session from any hub page reads its result; Reopen brings it back, past a later prompt", async () => {
  const sid = "2b3c4d5e-6f70-4182-9a3b-4c5d6e7f8091";
  const pause = () => new Promise((r) => setTimeout(r, 5));
  await withHub(async ({ port, bearer, browser, state }) => {
    await ingest(port, bearer, sid, [earlier(20, e("user.message", { content: "write the report" }))]);
    await pause();
    await ingest(port, bearer, sid, [e("session.task_complete", { summary: "Wrote the report", success: true })]);
    const task = async () => (await state()).model.tasks.find((t) => t.id === sid);
    const open = () => request(port, { method: "POST", path: "/api/open-in-copilot", headers: browser, body: { session_id: sid } });
    assert.deepEqual([(await task()).column, (await state()).model.counts.review], ["review", 1]);

    const first = await open();
    assert.deepEqual([first.status, first.json.read], [200, sid], "the reply says which result it read, for Undo");
    const s = await state();
    assert.deepEqual([(await task()).column, (await task()).reviewed.resolution, s.model.counts.review], ["done", "Opened in Copilot", 0]);
    assert.equal(s.model.review.reviewedToday[0].resolution, "Opened in Copilot");
    assert.equal((await open()).json.read, null, "nothing left to read");

    // Reopen: back in To review. A prompt typed before the reopen doesn't read it again; one typed after does. (Each
    // message here ends its turn without a new result.)
    const say = (data) => ingest(port, bearer, sid, [e("user.message", data), e("assistant.turn_end", {}), e("session.idle", {})]);
    await pause();
    await say({ content: "thanks" });
    await pause();
    await request(port, { method: "POST", path: `/api/tasks/${sid}/review`, headers: browser, body: { action: "reopen" } });
    assert.equal((await task()).column, "review");
    await pause();
    await say({ content: "one more thing", source: "agent-9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a" });
    assert.equal((await task()).column, "review", "another agent's message isn't the user's reply");
    await pause();
    await say({ content: "ok, ship it" });
    assert.deepEqual([(await task()).column, (await task()).reviewed?.resolution], ["done", "Replied in Copilot"]);
  }, { openLink: async () => {} });
});

test("a pending question puts its task in Needs you and the review queue until it completes", async () => {
  await withHub(async ({ port, bearer, state }) => {
    await ingest(port, bearer, "s1", [e("assistant.turn_start", { turnId: "1" }), e("user_input.requested", { requestId: "q1", question: "Ship it?" })]);
    let s = await state();
    assert.equal(s.sessions.find((x) => x.id === "s1").state, "needs_input");
    assert.equal(s.model.tasks.find((t) => t.id === "s1").column, "needs");
    assert.deepEqual(s.model.review.items.map((i) => [i.type, i.text, i.answerable]), [["question", "Ship it?", true]]);
    assert.equal(s.model.counts.needs, 1);
    await ingest(port, bearer, "s1", [e("user_input.completed", { requestId: "q1" })]);
    s = await state();
    assert.equal(s.model.tasks.find((t) => t.id === "s1").column, "working");
    assert.deepEqual(s.model.review.items, []);
  });
});

test("dashboard answers: validated against the request, delivered once, never for permissions or offline sessions", async () => {
  await withHub(async ({ hub, home, port, bearer, browser, state }) => {
    await ingest(port, bearer, "s1", [
      e("assistant.turn_start", { turnId: "1" }),
      e("user_input.requested", { requestId: "q1", question: "Pick one", choices: ["a", "b"], allowFreeform: false }),
      e("exit_plan_mode.requested", { requestId: "p1", summary: "Plan", planContent: "# Plan", actions: ["interactive", "autopilot"], recommendedAction: "autopilot" }),
      e("permission.requested", { requestId: "perm1", permissionRequest: { kind: "shell", fullCommandText: "rm -rf build" } }),
    ]);
    const answer = (body) => request(port, { method: "POST", path: "/api/answers", headers: browser, body });
    assert.equal((await answer({ session_id: "s1", request_id: "perm1", kind: "permission", response: { approved: true } })).status, 403);
    assert.equal((await answer({ session_id: "s1", request_id: "perm1", kind: "question", response: { answer: "a" } })).status, 400, "kind must match the request");
    assert.equal((await answer({ session_id: "s1", request_id: "q1", kind: "question", response: { answer: "c" } })).status, 400, "choices only");
    assert.equal((await answer({ session_id: "s1", request_id: "gone", kind: "question", response: { answer: "a" } })).status, 409);
    assert.equal((await answer({ session_id: "s1", request_id: "q1", kind: "question", response: { answer: "a" } })).status, 201);
    assert.equal((await answer({ session_id: "s1", request_id: "q1", kind: "question", response: { answer: "b" } })).status, 409, "only once");
    assert.equal((await answer({ session_id: "s1", request_id: "p1", kind: "plan", response: { approved: false } })).status, 400, "feedback required");
    assert.equal((await answer({ session_id: "s1", request_id: "p1", kind: "plan", response: { approved: true, selectedAction: "fleet" } })).status, 400);
    assert.equal((await answer({ session_id: "s1", request_id: "p1", kind: "plan", response: { approved: true, selectedAction: "autopilot" } })).status, 201);

    const polled = await request(port, { path: "/api/outbox/s1?wait=0&pid=42", headers: bearer });
    const sent = polled.json.messages.map((m) => [m.kind, JSON.parse(m.text)]).sort((x, y) => x[1].requestId.localeCompare(y[1].requestId));
    assert.deepEqual(sent, [
      ["answer", { requestId: "p1", kind: "plan", response: { approved: true, selectedAction: "autopilot" } }],
      ["answer", { requestId: "q1", kind: "question", response: { answer: "a", wasFreeform: false } }],
    ]);
    const q1 = polled.json.messages.find((m) => JSON.parse(m.text).requestId === "q1");
    await request(port, { method: "POST", path: `/api/outbox/${q1.id}/ack`, headers: bearer, body: { phase: "delivered" } });
    assert.deepEqual((await state()).model.review.reviewedToday.map((r) => r.resolution), ["Answered: a"]);

    await ingest(port, bearer, "s2", [e("user_input.requested", { requestId: "q2", question: "Still there?" })]);
    // The runtime still runs, but its sidecar went quiet.
    inuseLock(home, "s2", process.pid);
    hub.store.sessions.get("s2").sidecar.lastSeen = 0;
    const offline = await answer({ session_id: "s2", request_id: "q2", kind: "question", response: { answer: "yes" } });
    assert.equal(offline.status, 409);
    assert.match(offline.json.error, /isn't connected/);

    await ingest(port, bearer, "s3", [e("user_input.requested", { requestId: "q3", question: "Old sidecar?" })], "0.1.0");
    const item = (await state()).model.review.items.find((i) => i.requestId === "q3");
    assert.deepEqual([item.answerable, item.answerNote], [false, "old-sidecar"]);
    const old = await answer({ session_id: "s3", request_id: "q3", kind: "question", response: { answer: "yes" } });
    assert.equal(old.status, 409);
    assert.match(old.json.error, /older Agent Hub sidecar/);
  });
});

test("review actions: mark reviewed, reopen, and send back with feedback", async () => {
  await withHub(async ({ port, bearer, browser, state }) => {
    await ingest(port, bearer, "s3", [earlier(20, e("user.message", { content: "build it" })), e("session.task_complete", { summary: "Built it: https://github.com/o/r/pull/7", success: true })]);
    const column = async () => (await state()).model.tasks.find((t) => t.id === "s3").column;
    let model = (await state()).model;
    assert.deepEqual(model.review.items.map((i) => [i.type, i.taskId]), [["pr", "s3"]]);
    const review = (action) => request(port, { method: "POST", path: "/api/tasks/s3/review", headers: browser, body: { action } });
    assert.equal((await review("reviewed")).status, 200);
    model = (await state()).model;
    assert.equal(model.tasks.find((t) => t.id === "s3").column, "done");
    assert.equal(model.review.reviewedToday[0].resolution, "Marked reviewed");
    await review("reopen");
    assert.equal(await column(), "review");
    // The home page lists it under To review, not Needs you, and a page that opens it some other way can say so.
    const home = (await state()).home;
    assert.deepEqual([home.needs.length, home.toReview.map((r) => [r.type, r.sessionId]), home.totals], [0, [["pr", "s3"]], { needs: 0, review: 1 }]);
    assert.equal((await review("opened")).status, 200);
    const opened = (await state()).model.tasks.find((t) => t.id === "s3");
    assert.deepEqual([opened.column, opened.reviewed.resolution], ["done", "Opened in Copilot"]);
    await review("reopen");

    const sendBack = (body) => request(port, { method: "POST", path: "/api/tasks/s3/send-back", headers: browser, body });
    assert.equal((await sendBack({})).status, 400);
    const back = await sendBack({ feedback: "Add tests" });
    assert.equal(back.status, 201);
    assert.equal(back.json.message.text, "Changes requested from review on the Agent Hub dashboard:\n\nAdd tests");
    assert.equal(await column(), "done");
    const queued = (await state()).model.tasks.find((t) => t.kind === "request");
    assert.deepEqual([queued.title, queued.column], ["Add tests", "queued"]);
  });
});

test("curator overlay v3: validated, groups sessions, renames tasks, and never beats the user's overrides", async () => {
  await withHub(async ({ port, bearer, browser, state }) => {
    await ingest(port, bearer, "s1", [e("user.message", { content: "build the API" })]);
    await ingest(port, bearer, "s2", [e("user_input.requested", { requestId: "q", question: "Which DB?" })]);
    const put = (body) => request(port, { method: "PUT", path: "/api/curator/overlay", headers: bearer, body });

    let bad = await put({ agents: [{ key: "backend", icon: "unicorn" }] });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /^agents\[0\]\.icon must be one of/);
    bad = await put({ agents: [{ key: "b", note: { text: "x", actions: [{ label: "Go", type: "open_url", url: "http://example.com" }] } }] });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /url must be an https/);
    assert.equal((await request(port, { method: "PUT", path: "/api/items", headers: bearer, body: { items: [] } })).status, 410);

    const overlay = {
      generated_at: ts(),
      agents: [{
        key: "backend", name: "Backend", description: "API and DB", icon: "code", color: "teal", session_ids: ["s1", "s2", "ghost"], target_session_id: "s1",
        note: { text: "Answer the DB question", actions: [{ label: "Nudge", type: "message", text: "Please pick a DB" }, { label: "Open", type: "open_task", task_id: "s2" }] },
      }],
      tasks: [{ id: "s1", title: "API", one_liner: "Ship the API" }, { id: "nope" }],
    };
    const ok = await put(overlay);
    assert.equal(ok.status, 200);
    assert.deepEqual([ok.json.unknown_session_ids, ok.json.unknown_task_ids], [["ghost"], ["nope"]]);
    let model = (await state()).model;
    let agent = model.agents.find((a) => a.key === "backend");
    assert.deepEqual([agent.name, agent.status, agent.sessionIds.sort().join()], ["Backend", "needs", "s1,s2"]);
    assert.equal(model.tasks.find((t) => t.id === "s1").title, "API");

    const note = (action) => request(port, { method: "POST", path: "/api/agents/backend/note", headers: browser, body: { action } });
    assert.equal((await note(1)).status, 400, "open actions run in the browser");
    const nudge = await note(0);
    assert.equal(nudge.status, 200);
    assert.deepEqual([nudge.json.message.sessionId, nudge.json.message.text], ["s1", "Please pick a DB"]);
    assert.equal((await state()).model.agents.find((a) => a.key === "backend").note, null, "a used note is dismissed");
    await put(overlay);
    assert.equal((await state()).model.agents.find((a) => a.key === "backend").note, null, "the same note stays dismissed after a refresh");
    await put({ ...overlay, agents: [{ ...overlay.agents[0], note: { text: "A new suggestion" } }] });
    assert.equal((await state()).model.agents.find((a) => a.key === "backend").note.text, "A new suggestion");

    const renamed = await request(port, { method: "POST", path: "/api/agents/backend/override", headers: browser, body: { name: "My backend", flagged: true } });
    assert.equal(renamed.status, 200);
    await put(overlay);
    const ctx = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
    const c = ctx.agents.find((a) => a.key === "backend");
    assert.deepEqual([c.name, c.auto_name, c.flagged, c.user_overrides.name], ["My backend", "Backend", true, "My backend"]);
    assert.equal(ctx.sessions.find((s) => s.id === "s2").question, "Which DB?");
    assert.deepEqual(ctx.counts, { needs_you: 1, to_review: 0 }, "the totals every page shows");
    assert.ok(ctx.allowed.icons.includes("code"));
  });
});

test("New task goes to the chosen agent's session or the orchestrator, and says where it went", async () => {
  await withHub(async ({ port, bearer, browser }) => {
    await ingest(port, bearer, "s1", [e("user.message", { content: "hello" })]);
    const task = (body) => request(port, { method: "POST", path: "/api/tasks", headers: browser, body });
    assert.equal((await task({ text: "Do X" })).status, 409, "no orchestrator yet");
    assert.equal((await task({ text: "Do X", agent_key: "other" })).status, 409, "'Other sessions' has no session to message");
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { orchestrator_session_id: "orch-1" } });
    const sent = await task({ text: "Do X", repo: "agent-hub" });
    assert.equal(sent.status, 201);
    assert.deepEqual([sent.json.target.sessionId, sent.json.target.live], ["orch-1", false]);
    assert.match(sent.json.message.text, /Repository: agent-hub\n\nDo X$/);
  });
});

test("Ask anything goes to the orchestrator, and its reply is matched to the question", async () => {
  await withHub(async ({ port, bearer, browser, state }) => {
    const ask = (text) => request(port, { method: "POST", path: "/api/orchestrator/ask", headers: browser, body: { text } });
    assert.equal((await ask("What's blocked?")).status, 409);
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { orchestrator_session_id: "orch-1", orchestrator_name: "Atlas" } });
    await ingest(port, bearer, "orch-1", []);
    assert.equal((await ask("What's blocked?")).status, 201);
    const polled = await request(port, { path: "/api/outbox/orch-1?wait=0&pid=42", headers: bearer });
    await request(port, { method: "POST", path: `/api/outbox/${polled.json.messages[0].id}/ack`, headers: bearer, body: { phase: "accepted", sentMessageId: "um-7" } });
    await ingest(port, bearer, "orch-1", [
      e("user.message", { content: "What's blocked?", messageId: "um-7" }),
      e("assistant.message", { content: "Nothing is blocked.", originatingMessageId: "um-7" }),
    ]);
    const o = (await state()).orchestrator;
    assert.deepEqual([o.name, o.ask.text, o.ask.status, o.ask.reply.text], ["Atlas", "What's blocked?", "delivered", "Nothing is blocked."]);
  });
});

test("Refresh queues one normal message to the curator session, only once it is configured", async () => {
  await withHub(async ({ port, bearer, browser }) => {
    assert.equal((await request(port, { method: "POST", path: "/api/curator/refresh", headers: browser, body: {} })).status, 409);
    const bad = await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { item_cutoff_days: 500 } });
    assert.equal(bad.status, 400);
    const set = await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { curator_session_id: "cur-1", item_cutoff_days: 2 } });
    assert.deepEqual(set.json, { curator_session_id: "cur-1", planner_session_id: null, orchestrator_session_id: null, orchestrator_name: "Atlas", item_cutoff_days: 2 });

    const first = await request(port, { method: "POST", path: "/api/curator/refresh", headers: browser, body: {} });
    assert.equal(first.status, 201);
    const again = await request(port, { method: "POST", path: "/api/curator/refresh", headers: browser, body: {} });
    assert.equal(again.json.deduplicated, true);
    const polled = await request(port, { path: "/api/outbox/cur-1?wait=0", headers: bearer });
    assert.equal(polled.json.messages.length, 1);
    assert.equal(polled.json.messages[0].mode, "enqueue");
    assert.match(polled.json.messages[0].text, /Refresh the Agent Hub agents and tasks/);
  });
});

// ---------- planner (0.5) ----------

// November 2026: the 24th is a Tuesday, the 27th a Friday.
const nov = (d, hh, mm = 0) => new Date(2026, 10, d, hh, mm).getTime();

test("planner: starting the day asks the curator once; its suggestions are checked, and only the user's click links them", async () => {
  await withHub(async ({ port, bearer, browser }) => {
    const call = (method, p, body) => request(port, { method, path: p, headers: browser, body });
    await ingest(port, bearer, "s1", [e("user.message", { content: "hello" })]);
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { curator_session_id: "cur-1" } });
    const added = await call("POST", "/api/planner/priorities", { text: "  Ship   the export  " });
    assert.deepEqual([added.status, added.json.curator], [201, null], "the day hasn't started, so nobody is asked yet");
    assert.equal((await call("POST", "/api/planner/start", {})).json.curator, "asked");
    const polled = await request(port, { path: "/api/outbox/cur-1?wait=0", headers: bearer });
    assert.deepEqual(polled.json.messages.map((m) => m.text), ["Refresh the Agent Hub agents and tasks (requested from the dashboard)."]);

    const id = added.json.id;
    const put = (matches) => request(port, { method: "PUT", path: "/api/curator/priority-matches", headers: bearer, body: { matches } });
    assert.equal((await put([{ priority_id: id, suggestions: [{ type: "agent", agent_key: "other" }, { type: "boss" }] }])).status, 400);
    assert.equal((await call("GET", "/api/planner")).json.priorities[0].suggestions.length, 0, "a rejected batch saves nothing");
    const ok = await put([{ priority_id: id, suggestions: [{ type: "agent", agent_key: "other", reason: "It ran the export" }, { type: "agent", agent_key: "ghost" }] }, { priority_id: "nope", suggestions: [] }]);
    assert.deepEqual([ok.json.updated, ok.json.unknown_agent_keys, ok.json.unknown_priority_ids], [1, ["ghost"], ["nope"]]);
    let p = (await call("GET", "/api/planner")).json.priorities[0];
    assert.deepEqual([p.text, p.links.length, p.suggestions.map((s) => [s.key, s.source, s.reason])], ["Ship the export", 0, [["agent:other", "curator", "It ran the export"]]]);

    const accepted = await call("POST", `/api/planner/priorities/${id}/suggestion`, { key: "agent:other", accept: true });
    assert.equal(accepted.json.linked, "agent:other");
    p = (await call("GET", "/api/planner")).json.priorities[0];
    assert.deepEqual([p.links.map((l) => l.agentKey), p.owner.kind, p.suggestions], [["other"], "agent", []]);
    const ctx = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
    assert.deepEqual([ctx.today.priorities[0].links, ctx.due.matches], [[{ agent_key: "other" }], []]);
  }, { clock: () => nov(24, 8, 30) });
});

test("planner: the curator's diary and weekly drafts are checked, and the context says what's due", async () => {
  await withHub(async ({ port, bearer, state }) => {
    const put = (p, body) => request(port, { method: "PUT", path: p, headers: bearer, body });
    let ctx = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
    assert.deepEqual([ctx.today.date, ctx.due.weekly_review, ctx.week?.start], ["2026-11-27", "2026-11-23", "2026-11-23"]);
    assert.equal((await put("/api/curator/diary-draft", { date: "2026-11-28", markdown: "x" })).status, 400, "not a future day");
    assert.equal((await put("/api/curator/diary-draft", { date: "2026-11-27", markdown: "" })).status, 400, "not empty");
    assert.equal((await put("/api/curator/diary-draft", { date: "2026-11-27", markdown: "### Today\nGood." })).status, 200);
    assert.equal((await put("/api/curator/weekly-review-draft", { week: "2026-11-24", markdown: "x" })).status, 400, "weeks start on Monday");
    assert.equal((await put("/api/curator/weekly-review-draft", { week: "2026-11-23", markdown: "A good week.", focus_goals: "ship" })).status, 400);
    assert.equal((await put("/api/curator/weekly-review-draft", { week: "2026-11-23", markdown: "A good week.", focus_goals: ["Ship v2", " "] })).status, 200);
    ctx = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
    assert.equal(ctx.due.weekly_review, null);
    const pl = (await state()).planner;
    assert.deepEqual([pl.diary.source, pl.week.review.source, pl.week.review.markdown, pl.week.review.goals], ["curator", "curator", "A good week.", ["Ship v2"]]);
  }, { clock: () => nov(27, 16, 30) });
});

test("nudges go to the desktop notifier with a dashboard link and never the token; they stay in the bell when notifications are off", async () => {
  const notes = [];
  const clock = { now: nov(24, 9, 30) };
  await withHub(async ({ hub, port, browser, state }) => {
    assert.equal((await hub.tickNudges()).key, "plan:2026-11-24");
    assert.deepEqual([notes.length, notes[0].title, notes[0].link], [1, "Plan your day", `http://127.0.0.1:${port}/#/`]);
    assert.equal((await hub.tickNudges()), null, "once");
    assert.equal((await request(port, { method: "POST", path: "/api/planner/notify-test", headers: browser, body: {} })).status, 200);
    assert.equal(notes[1].tag, "test");

    await request(port, { method: "PUT", path: "/api/planner/settings", headers: browser, body: { notifications: false } });
    await request(port, { method: "POST", path: "/api/planner/priorities", headers: browser, body: { text: "Untouched" } });
    clock.now = nov(24, 14, 5);
    assert.equal((await hub.tickNudges()).kind, "checkin");
    assert.equal(notes.length, 2, "notifications are off");
    const bell = (await state()).planner.nudges;
    assert.deepEqual([bell.recent.map((n) => n.kind), bell.unread], [["checkin", "plan"], 2]);
    await request(port, { method: "POST", path: "/api/planner/nudges/read", headers: browser, body: {} });
    assert.equal((await state()).planner.nudges.unread, 0);
    assert.ok(!JSON.stringify(notes).includes(hub.token));
    assert.equal((await request(port, { method: "PUT", path: "/api/planner/settings", headers: browser, body: { checkin_at: "22:00" } })).status, 400, "not in quiet hours");
  }, { clock: () => clock.now, notify: async (n) => notes.push(n) });
  await withHub(async ({ port, browser }) => {
    assert.equal((await request(port, { method: "POST", path: "/api/planner/notify-test", headers: browser, body: {} })).status, 409, "no notifier here");
  });
});

test("giving a priority to an agent sends the task and links the priority to whoever takes it", async () => {
  await withHub(async ({ port, bearer, browser }) => {
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { orchestrator_session_id: "orch-1" } });
    await ingest(port, bearer, "orch-1", [e("user.message", { content: "hi" })]);
    const id = (await request(port, { method: "POST", path: "/api/planner/priorities", headers: browser, body: { text: "Fix the export" } })).json.id;
    const missing = await request(port, { method: "POST", path: "/api/tasks", headers: browser, body: { text: "Fix the export", priority_id: "a1b2c3d4-0000-4000-8000-000000000000" } });
    assert.equal(missing.status, 404);
    const sent = await request(port, { method: "POST", path: "/api/tasks", headers: browser, body: { text: "Fix the export", priority_id: id } });
    assert.deepEqual([sent.status, sent.json.target.sessionId, sent.json.linked_agent_key], [201, "orch-1", "other"]);
    const polled = await request(port, { path: "/api/outbox/orch-1?wait=0", headers: bearer });
    assert.equal(polled.json.messages.length, 1, "the unknown priority sent nothing");
    const p = (await request(port, { path: "/api/planner", headers: bearer })).json.priorities[0];
    assert.deepEqual(p.links.map((l) => l.agentKey), ["other"]);
  }, { clock: () => nov(24, 10) });
});

test("Atlas's plan: drafts are checked and applied, directions reach Atlas as the user's own words, and its reply can be undone", async () => {
  await withHub(async ({ port, bearer, browser, state }) => {
    await ingest(port, bearer, "s1", [e("user.message", { content: "hello" })]);
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { curator_session_id: "cur-1" } });
    const draft = (body) => request(port, { method: "PUT", path: "/api/plan/draft", headers: bearer, body });
    assert.equal((await draft({ revision: 0, priorities: [{ title: " " }] })).status, 400);
    const r1 = await draft({
      revision: 0,
      summary: "A focused day",
      priorities: [{ title: "Ship the export", why: "Due today", owner: "other" }, { title: "Inbox zero", owner: "you" }, { title: "Ghost work", owner: "ghost" }],
      day: { meetings: [{ start: "10:00", title: "Standup" }] },
    });
    assert.deepEqual([r1.status, r1.json.revision, r1.json.state, r1.json.unknown_agent_keys], [200, 1, "applied", ["ghost"]]);
    assert.equal((await draft({ revision: 0, priorities: [] })).status, 409, "written against an old revision");
    let pl = (await state()).planner;
    assert.deepEqual([pl.plan.proposed, pl.plan.summary, pl.plan.day.meetings[0].title], [true, "A focused day", "Standup"]);
    assert.deepEqual(pl.priorities.map((p) => [p.text, p.origin, p.owner.kind, p.links.length, p.suggestions.map((s) => s.key)]),
      [["Ship the export", "atlas", "none", 0, ["agent:other"]], ["Inbox zero", "atlas", "you", 0, []], ["Ghost work", "atlas", "none", 0, []]],
      "Atlas's owner is a suggestion: only the user links");

    const sent = await request(port, { method: "POST", path: "/api/plan/directions", headers: browser, body: { text: "Move inbox zero to the afternoon" } });
    assert.equal(sent.status, 201);
    const polled = await request(port, { path: "/api/outbox/cur-1?wait=0", headers: bearer });
    const msg = polled.json.messages.at(-1);
    assert.equal(msg.kind, "prompt", "the user's own words: a normal message, no automation source");
    assert.ok(msg.text.startsWith(`Plan directions from the Agent Hub dashboard (direction ${sent.json.direction.id}, for revision 1 of the plan for 2026-11-24).`));
    assert.ok(msg.text.endsWith("\n\nMove inbox zero to the afternoon"));
    const ids = pl.priorities.map((p) => p.id);
    const r2 = await draft({ revision: 1, in_reply_to: sent.json.direction.id, changes: "Inbox zero after lunch", priorities: [{ id: ids[0], title: "Ship the export" }, { id: ids[1], title: "Inbox zero (after lunch)" }] });
    assert.deepEqual([r2.json.revision, r2.json.state, r2.json.kind], [2, "applied", "reply"]);
    pl = (await state()).planner;
    assert.deepEqual([pl.plan.directions[0].status, pl.plan.last.changes, pl.priorities.map((p) => p.text)], ["applied", "Inbox zero after lunch", ["Ship the export", "Inbox zero (after lunch)"]]);
    assert.equal((await request(port, { method: "POST", path: "/api/plan/revisions/2/undo", headers: browser, body: {} })).status, 200);
    assert.deepEqual((await state()).planner.priorities.map((p) => p.text), ["Ship the export", "Inbox zero", "Ghost work"]);
    const ctx = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
    assert.deepEqual([ctx.planner_session_id, ctx.today.plan.revision, ctx.today.day.meetings.length, ctx.due.plan, ctx.today.directions[0].status], ["cur-1", 1, 1, null, "applied"]);
  }, { clock: () => nov(24, 8, 30) });
});

test("Atlas's schedule: a plan job missed while Atlas is offline goes out once when it's back inside the window, one automation turn at a time, never as the user's prompt", async () => {
  const clock = { now: nov(24, 8, 0) };
  const notes = [];
  await withHub(async ({ hub, home, port, bearer, browser, state }) => {
    const tick = () => hub.tickAtlas();
    const recorded = async () => (await state()).atlas.triggers.map((t) => [t.key, t.status]);
    const take = async () => (await request(port, { path: "/api/outbox/atlas-1?wait=0&pid=42", headers: bearer })).json.messages[0];
    const delivered = (m) => request(port, { method: "POST", path: `/api/outbox/${m.id}/ack`, headers: bearer, body: { phase: "delivered" } });
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { planner_session_id: "atlas-1" } });
    let r = await tick();
    assert.deepEqual([r.kind, r.status, r.reason], ["plan", "missed", "Atlas isn't running"], "offline at 8:00: missed, not queued");
    clock.now = nov(24, 8, 20);
    assert.equal((await tick()).status, "missed");
    assert.deepEqual(notes.map((n) => n.title), ["Open Atlas to plan your day"], "one notification");
    assert.deepEqual(await recorded(), [["plan:2026-11-24", "missed"]], "recorded once");

    await ingest(port, bearer, "atlas-1", [e("session.start", {})], "0.4.0");
    await ingest(port, bearer, "s2", [e("assistant.turn_start", {})]);
    clock.now = nov(24, 8, 30);
    r = await tick();
    assert.deepEqual([r.key, r.status], ["plan:2026-11-24", "missed"], "the plan goes before a curation pass");
    assert.match(r.reason, /older than 0\.5\.0/, "an old sidecar can't mark automation turns");
    assert.deepEqual(await recorded(), [["plan:2026-11-24", "missed"]], "a curation pass isn't recorded as missed");

    await ingest(port, bearer, "atlas-1", [], "0.5.0");
    clock.now = nov(24, 8, 40);
    r = await tick();
    assert.deepEqual([r.key, r.status, r.retry], ["plan:2026-11-24", "sent", true], "back inside the window: the plan job goes out");
    clock.now = nov(24, 8, 45);
    assert.equal(await tick(), null, "one at a time: Atlas hasn't picked it up yet");
    const trigger = await take();
    assert.deepEqual([trigger.kind, trigger.mode], ["trigger", "enqueue"]);
    assert.ok(trigger.text.startsWith("[Agent Hub schedule: plan, 2026-11-24] Draft today's plan"));
    await request(port, { method: "POST", path: `/api/outbox/${trigger.id}/ack`, headers: bearer, body: { phase: "accepted", sentMessageId: "um-1" } });
    await ingest(port, bearer, "atlas-1", [e("user.message", { content: trigger.text, messageId: "um-1", source: "automation-agent-hub" })], "0.5.0");
    assert.equal(await tick(), null, "one at a time: Atlas is still working on it");
    assert.equal((await request(port, { method: "POST", path: "/api/atlas/check", headers: browser, body: {} })).status, 409);
    await ingest(port, bearer, "atlas-1", [e("assistant.turn_end", {}), e("session.idle", {})], "0.5.0");

    // "Check Atlas": its shell call reports back to the hub.
    const check = await request(port, { method: "POST", path: "/api/atlas/check", headers: browser, body: {} });
    assert.equal(check.status, 201);
    const checkMsg = await take();
    const id = check.json.check.key.slice("check:".length);
    assert.ok(checkMsg.text.includes(`'http://127.0.0.1:${port}/api/atlas/check/${id}'`));
    assert.ok(checkMsg.text.includes("Get-Content (Join-Path $env:USERPROFILE '.agent-hub\\token')"));
    assert.ok(!checkMsg.text.includes(hub.token));
    assert.equal((await request(port, { method: "POST", path: `/api/atlas/check/${id}`, headers: bearer, body: {} })).status, 200);
    assert.ok((await state()).atlas.check.answeredAt);
    await delivered(checkMsg);

    clock.now = nov(24, 9, 0);
    r = await tick();
    assert.deepEqual([r.key, r.status], ["curate:2026-11-24:09:00", "sent"], "then curation, and never a second plan job");
    await delivered(await take());

    // The next morning the kill switch is on until after the plan window: the plan job stays missed, nothing goes late.
    fs.writeFileSync(path.join(home, "disabled"), "");
    clock.now = nov(25, 8, 0);
    r = await tick();
    assert.deepEqual([r.key, r.status, r.reason], ["plan:2026-11-25", "missed", "the kill switch is on"]);
    fs.rmSync(path.join(home, "disabled"));
    clock.now = nov(25, 13, 45);
    r = await tick();
    assert.equal(r?.kind ?? null, "curate", "the plan window closed: no plan job");
    assert.deepEqual((await recorded()).find(([k]) => k === "plan:2026-11-25"), ["plan:2026-11-25", "missed"]);
    assert.equal(notes.length, 1, "only an offline Atlas gets the notification");

    const st = await state();
    assert.equal(st.model.tasks.find((t) => t.id === "atlas-1").promptedAt, null, "automation turns aren't the user's prompts");
    assert.deepEqual([st.atlas.sessionId, st.atlas.live, st.atlas.canTrigger], ["atlas-1", true, true]);
  }, { clock: () => clock.now, notify: async (n) => notes.push(n) });
});

test("a scheduled job whose message expired before Atlas picked it up goes out again inside its window", async () => {
  const clock = { now: nov(24, 8, 0) };
  await withHub(async ({ hub, port, bearer }) => {
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { planner_session_id: "atlas-1" } });
    await ingest(port, bearer, "atlas-1", [e("session.start", {})], "0.5.0");
    const first = await hub.tickAtlas();
    assert.deepEqual([first.kind, first.status], ["plan", "sent"]);
    hub.store.sweep(Date.now() + 11 * 60_000);
    clock.now = nov(24, 8, 15);
    const again = await hub.tickAtlas();
    assert.deepEqual([again.kind, again.status, again.retry], ["plan", "sent", true]);
    assert.notEqual(again.messageId, first.messageId);
    assert.equal(await hub.tickAtlas(), null);
  }, { clock: () => clock.now });
});

test("a daily job Atlas misses because it isn't running gets one notification 10 minutes later, which opens Atlas in Copilot; none if Atlas is back in time", async () => {
  const clock = { now: nov(24, 8, 0) };
  const notes = [];
  const atlas = "5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  await withHub(async ({ hub, port, bearer, browser, state }) => {
    const tick = async () => {
      const r = await hub.tickAtlas();
      return r && [r.kind, r.status];
    };
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { planner_session_id: atlas } });
    assert.deepEqual(await tick(), ["plan", "missed"]);
    clock.now = nov(24, 8, 9);
    await tick();
    assert.equal(notes.length, 0, "not within 10 minutes: a wake-up may still land");
    clock.now = nov(24, 8, 10);
    await tick();
    const link = `ghapp://sessions/${atlas}`;
    assert.deepEqual(notes.map((n) => [n.title, n.link, n.tag]), [["Open Atlas to plan your day", link, "atlas-offline:plan:2026-11-24"]]);
    assert.equal(notes[0].body, "Atlas isn't running, so it missed the plan draft. Open it in Copilot and it catches up, or plan here yourself.");
    assert.deepEqual(notes[0].actions, [{ label: "Open Atlas", link }, { label: "Open Agent Hub", link: `http://127.0.0.1:${port}/#/` }]);
    clock.now = nov(24, 9, 0);
    await tick();
    assert.equal(notes.length, 1, "once per job");
    assert.deepEqual((await state()).planner.nudges.recent.map((n) => [n.kind, n.title, n.link]), [["atlas", "Open Atlas to plan your day", "#/"]]);

    // The diary: Atlas is back within 10 minutes, so the job goes out and nothing is shown.
    await request(port, { method: "POST", path: "/api/planner/priorities", headers: browser, body: { text: "Ship the report" } });
    clock.now = nov(24, 17, 0);
    assert.deepEqual(await tick(), ["diary", "missed"]);
    await ingest(port, bearer, atlas, [e("session.start", {})], "0.5.0");
    clock.now = nov(24, 17, 5);
    assert.deepEqual(await tick(), ["diary", "sent"]);
    clock.now = nov(24, 17, 30);
    await tick();
    assert.equal(notes.length, 1, "Atlas was back in time");
  }, { clock: () => clock.now, notify: async (n) => notes.push(n) });
});

test("missed jobs announced together share one notification; with notifications off or the day muted they go to the bell only", async () => {
  const clock = { now: nov(27, 17, 0) };
  const notes = [];
  await withHub(async ({ hub, port, bearer, browser, state }) => {
    const missTwice = async (a, b) => {
      clock.now = a;
      await hub.tickAtlas();
      clock.now = b;
      await hub.tickAtlas();
    };
    const bell = async () => (await state()).planner.nudges.recent.map((n) => n.title);
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { planner_session_id: "atlas-1" } });
    await request(port, { method: "POST", path: "/api/planner/priorities", headers: browser, body: { text: "Ship the report" } });
    // Friday after 5 PM: the diary and the weekly review are both due.
    await missTwice(nov(27, 17, 0), nov(27, 17, 10));
    assert.deepEqual(notes.map((n) => [n.title, n.body, n.link]), [[
      "Open Atlas: it missed 2 jobs",
      "Atlas isn't running, so it missed the diary draft and the weekly review draft. Open it in Copilot and it catches up.",
      `http://127.0.0.1:${port}/#/`,
    ]], "one notification; Atlas's id here isn't a Copilot session id, so it opens the dashboard");
    assert.equal(notes[0].actions, undefined);
    assert.deepEqual((await bell()).sort(), ["Open Atlas for the weekly review", "Open Atlas to draft your diary"]);

    await request(port, { method: "PUT", path: "/api/planner/settings", headers: browser, body: { notifications: false } });
    await missTwice(nov(30, 8, 0), nov(30, 8, 10));
    assert.equal(notes.length, 1, "notifications are off");
    await request(port, { method: "PUT", path: "/api/planner/settings", headers: browser, body: { notifications: true } });
    await request(port, { method: "POST", path: "/api/planner/mute", headers: browser, body: { muted: true } });
    await request(port, { method: "POST", path: "/api/planner/priorities", headers: browser, body: { text: "Write the summary" } });
    await missTwice(nov(30, 17, 0), nov(30, 17, 10));
    assert.equal(notes.length, 1, "today is muted");
    assert.deepEqual(await bell(), ["Open Atlas to draft your diary", "Open Atlas to plan your day"], "both are in the bell");
  }, { clock: () => clock.now, notify: async (n) => notes.push(n) });
});

test("a notification opens only the local dashboard or a Copilot session's deep link", () => {
  const atlas = "ghapp://sessions/5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  const dashboard = "http://127.0.0.1:7788/#/";
  const buttons = (xml) => [...xml.matchAll(/<action content="([^"]*)" activationType="protocol" arguments="([^"]*)"\/>/g)].map((m) => [m[1], m[2]]);
  const xml = toastXml({
    title: "t", body: "b", link: atlas,
    actions: [{ label: "Open Atlas", link: atlas }, { label: "Open Agent Hub", link: dashboard }, { label: "Settings", link: "ghapp://settings" }, { label: "Run", link: "file:///C:/Windows/System32/calc.exe" }],
  });
  assert.ok(xml.startsWith(`<toast activationType="protocol" launch="${atlas}">`));
  assert.deepEqual(buttons(xml), [["Open Atlas", atlas], ["Open Agent Hub", dashboard]]);
  assert.deepEqual(buttons(toastXml({ title: "t", body: "b", link: dashboard })), [["Open Agent Hub", dashboard]], "one default button");
  for (const bad of ["ghapp://settings", "ghapp://sessions/ABC", `${atlas}/../x`, "https://example.com/", "ms-settings:", null]) {
    const x = toastXml({ title: "t", body: "b", link: bad });
    assert.ok(!x.includes("launch=") && !x.includes("<actions>"), String(bad));
  }
});

test("the day block takes meetings and asks (email or Teams, https links only), and the WorkIQ check reports back only a count", async () => {
  await withHub(async ({ port, bearer, browser, state }) => {
    const put = (day) => request(port, { method: "PUT", path: "/api/plan/day", headers: bearer, body: { day } });
    assert.equal((await put({ asks: [{ source: "slack", from: "A", summary: "B" }] })).status, 400);
    assert.equal((await put({ asks: [{ source: "email", from: "A", summary: "B", link: "javascript:alert(1)" }] })).status, 400);
    const ok = await put({ meetings: [{ start: "09:30", end: "10:00", title: "Standup" }], asks: [{ source: "teams", from: "Robin Sample", summary: "Can you review the rollout plan?", link: "https://example.com/messages/1" }] });
    assert.equal(ok.status, 200);
    const d = (await state()).planner.plan.day;
    assert.deepEqual([d.meetings[0].title, d.asks[0].from, d.asks[0].source, d.asks[0].link], ["Standup", "Robin Sample", "teams", "https://example.com/messages/1"]);

    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { planner_session_id: "atlas-2" } });
    await ingest(port, bearer, "atlas-2", [e("session.start", {})], "0.5.0");
    const check = await request(port, { method: "POST", path: "/api/atlas/check", headers: browser, body: { kind: "workiq" } });
    assert.equal(check.status, 201);
    const msg = (await request(port, { path: "/api/outbox/atlas-2?wait=0&pid=42", headers: bearer })).json.messages[0];
    assert.ok(msg.text.includes("Agent Hub automation check (WorkIQ). Make one read-only WorkIQ call"));
    const id = check.json.check.key.slice("check:".length);
    assert.equal((await request(port, { method: "POST", path: `/api/atlas/check/${id}`, headers: bearer, body: { meetings: "lots" } })).status, 400);
    assert.equal((await request(port, { method: "POST", path: `/api/atlas/check/${id}`, headers: bearer, body: { meetings: 3 } })).status, 200);
    assert.equal((await state()).atlas.checkWorkiq.answer, "3 meetings today");
  }, { clock: () => nov(24, 9, 0) });
});
// ---------- the app's automations, from a fake data.db ----------

/** A small data.db with the app's automation tables, made-up rows only. Returns its path. */
function fakeAppDb(dir, { sessions = [], workflows = [], runs = [], automations = [] }) {
  const file = path.join(dir, "data.db");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, title_source TEXT, session_type TEXT, archived_at TEXT, updated_at TEXT, is_running INTEGER);
    CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, interval TEXT NOT NULL, schedule_hour INTEGER NOT NULL DEFAULT 9,
      schedule_minute INTEGER NOT NULL DEFAULT 0, schedule_day INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL, cron_expression TEXT, last_run_at TEXT, next_run_at TEXT);
    CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL, session_id TEXT, started_at TEXT NOT NULL, completed_at TEXT);
    CREATE TABLE session_automations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, interval TEXT NOT NULL, every_minutes INTEGER,
      schedule_hour INTEGER NOT NULL DEFAULT 9, schedule_minute INTEGER NOT NULL DEFAULT 0, schedule_day INTEGER NOT NULL DEFAULT 1, cron_expression TEXT, name TEXT,
      paused_at TEXT, execution TEXT NOT NULL DEFAULT 'session', last_run_at TEXT, next_run_at TEXT);
  `);
  const insert = (table, row) => {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]));
  };
  for (const r of sessions) insert("sessions", r);
  for (const r of workflows) insert("workflows", r);
  for (const r of runs) insert("workflow_runs", r);
  for (const r of automations) insert("session_automations", r);
  db.close();
  return file;
}
/** What the app itself would do: change its own database between the hub's reads. */
function appWrites(file, sql, ...params) {
  const db = new DatabaseSync(file);
  db.prepare(sql).run(...params);
  db.close();
}
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();

test("overdue automations come from data.db, read-only; a changed count puts one quiet entry in the bell once it holds for two minutes, never a notification", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-appdb-"));
  const NOTES = "2b4d6f80-1a3c-4e5f-8a7b-9c0d1e2f3a4b";
  const ARCHIVED = "3c5e7091-2b4d-4f60-9b8c-0d1e2f3a4b5c";
  const GONE = "4d6f80a2-3c5e-4071-8c9d-1e2f3a4b5c6d";
  const ran = { scheduled: minutesAgo(20 * 1440), olderScheduled: minutesAgo(21 * 1440), catchUp: minutesAgo(4 * 1440) };
  const file = fakeAppDb(dir, {
    sessions: [
      { id: NOTES, title: "wombat notes", updated_at: minutesAgo(30), is_running: 0 },
      { id: ARCHIVED, title: "ocelot backup", archived_at: minutesAgo(60), updated_at: minutesAgo(60), is_running: 0 },
    ],
    workflows: [
      { id: "wf-digest", name: "quokka digest", prompt: "Summarize the day.", interval: "daily", schedule_hour: 8, enabled: 1, next_run_at: minutesAgo(3 * 1440), last_run_at: minutesAgo(4 * 1440) },
      { id: "wf-off", name: "narwhal sync", prompt: "Sync.", interval: "hourly", enabled: 0, next_run_at: minutesAgo(600) },
    ],
    runs: [
      { id: "r1", task_id: "wf-digest", status: "completed", trigger: "schedule", started_at: ran.scheduled },
      { id: "r2", task_id: "wf-digest", status: "failed", trigger: "schedule", started_at: ran.olderScheduled },
      { id: "r3", task_id: "wf-digest", status: "failed", trigger: "catch_up", started_at: ran.catchUp },
    ],
    automations: [
      { id: "sa-late", session_id: NOTES, prompt: "Check in.", interval: "minutes", every_minutes: 20, next_run_at: minutesAgo(45) },
      { id: "sa-soon", session_id: NOTES, prompt: "Check in.", name: "soon check", interval: "daily", next_run_at: minutesAgo(2) },
      { id: "sa-paused", session_id: NOTES, prompt: "Check in.", name: "paused check", interval: "daily", paused_at: minutesAgo(100), next_run_at: minutesAgo(300) },
      { id: "sa-archived", session_id: ARCHIVED, prompt: "Check in.", name: "archived check", interval: "daily", next_run_at: minutesAgo(300) },
      { id: "sa-gone", session_id: GONE, prompt: "Check in.", name: "gone check", interval: "daily", next_run_at: minutesAgo(300) },
    ],
  });
  const clock = { now: Date.now() };
  const notes = [];
  try {
    let unchanged = sha256(file);
    await withHub(async ({ hub, port, bearer, state }) => {
      const reread = () => request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: {} });
      const tick = () => hub.tickAutomations();
      const wait = (ms) => (clock.now += ms);
      const schedule = (await state()).model.schedule;
      const row = (id) => schedule.find((s) => s.id === id);
      assert.deepEqual(schedule.filter((s) => s.overdue).map((s) => [s.id, s.name, s.text]),
        [["workflow:wf-digest", "quokka digest", "Daily at 8:00 AM"], ["automation:sa-late", "wombat notes", "Every 20 min"]]);
      assert.deepEqual(row("workflow:wf-digest").runs, { scheduled: { at: ran.scheduled, status: "completed" }, catchUp: { at: ran.catchUp, status: "failed" }, manual: null },
        "the latest run on schedule (not the older failed one) and the catch-up at app start, each with its status");
      assert.deepEqual(["automation:sa-soon", "automation:sa-paused"].map((id) => row(id).overdue), [false, false], "2 minutes late, paused");
      assert.equal(row("workflow:wf-off"), undefined, "a disabled automation without recent runs isn't listed");
      assert.deepEqual(["automation:sa-archived", "automation:sa-gone"].map((id) => [row(id).sessionState, row(id).overdue]), [["archived", false], ["gone", false]]);

      assert.equal(tick(), null, "a new count waits two minutes");
      wait(60_000);
      assert.equal(tick(), null);
      wait(61_000);
      const first = tick();
      assert.deepEqual([first.title, first.body, first.link], [
        "2 automations are overdue", "1 app-wide automation and 1 session schedule are more than 5 minutes past their next run (was 0).", "#/schedule",
      ]);
      wait(180_000);
      assert.equal(tick(), null, "once per change");
      assert.equal(sha256(file), unchanged, "the hub never writes to data.db");

      // A count that changes back within two minutes (catch-up runs at app start, say) makes no entry.
      appWrites(file, "UPDATE session_automations SET paused_at = ? WHERE id = 'sa-late'", minutesAgo(0));
      await reread();
      assert.equal(tick(), null);
      appWrites(file, "UPDATE session_automations SET paused_at = NULL WHERE id = 'sa-late'");
      await reread();
      wait(180_000);
      assert.equal(tick(), null, "back to 2 within two minutes");

      appWrites(file, "UPDATE workflows SET next_run_at = ? WHERE id = 'wf-digest'", new Date(Date.now() + 3600_000).toISOString());
      unchanged = sha256(file);
      await reread();
      tick();
      wait(121_000);
      assert.equal(tick().body, "1 session schedule is more than 5 minutes past its next run (was 2).");
      const bell = (await state()).planner.nudges.recent.map((n) => [n.kind, n.title, n.link]);
      assert.deepEqual(bell, [["automations", "1 automation is overdue", "#/schedule"], ["automations", "2 automations are overdue", "#/schedule"]]);
      assert.deepEqual(notes, [], "the bell only, never a notification");
      assert.equal(sha256(file), unchanged, "the hub never writes to data.db");
    }, { appDbPath: file, clock: () => clock.now, notify: async (n) => notes.push(n) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Atlas's wake-up automation: only the session ids its prompt names are kept, and its runs stay out of the model, the curator context and curation passes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-appdb-"));
  const ATLAS = "5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  const RUN = "7c6b5a49-3827-4615-a4b3-c2d1e0f9a8b7";
  const file = fakeAppDb(dir, {
    sessions: [{ id: RUN, title: "quokka alarm (1)", session_type: "workflow", updated_at: minutesAgo(5), is_running: 0 }],
    workflows: [{
      id: "wf-wake", name: "quokka alarm", interval: "manual", cron_expression: "55 7,12,16 * * 1-5", enabled: 1, next_run_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
      prompt: `Send this exact message to session ${ATLAS.toUpperCase()} with send_session_message:\n\nAgent Hub wake-up: no action needed.`,
    }],
    runs: [{ id: "r1", task_id: "wf-wake", status: "completed", trigger: "manual", session_id: RUN, started_at: minutesAgo(5) }],
  });
  try {
    const read = readAppDb(file);
    assert.deepEqual(read.workflows.map((w) => [w.id, w.wakes, "prompt" in w]), [["wf-wake", [ATLAS], false]], "the prompt itself isn't kept");
    assert.deepEqual([read.wakeRuns.map((r) => r.sessionId), read.sessionsRead], [[RUN], true]);

    // A Wednesday at 13:45: the plan window has closed and the day hasn't started, so only a curation pass can be due.
    const clock = { now: nov(25, 13, 45) };
    await withHub(async ({ hub, port, bearer, state }) => {
      await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { planner_session_id: ATLAS } });
      await ingest(port, bearer, ATLAS, [e("session.start", {})], "0.5.0");
      await ingest(port, bearer, RUN, [e("session.start", {}), e("assistant.message", { content: "awake" }), e("session.task_complete", { summary: "Sent the wake-up." })], "0.5.0");
      const { model } = await state();
      assert.ok(!model.agents.some((a) => a.key === "workflow:wf-wake") && !model.tasks.some((t) => t.sessionId === RUN));
      assert.deepEqual(model.schedule.map((s) => [s.id, s.wakesAtlas, s.text, s.runs.manual.status]), [["workflow:wf-wake", true, "Weekdays at 7:55 AM, 12:55 PM and 4:55 PM", "completed"]]);
      const ctx = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
      assert.ok(!ctx.sessions.some((s) => s.id === RUN) && !ctx.agents.some((a) => a.key === "workflow:wf-wake"));
      assert.equal(await hub.tickAtlas(), null, "the wake-up's run isn't activity to curate");
      await ingest(port, bearer, "s-other", [e("assistant.turn_start", {})]);
      const r = await hub.tickAtlas();
      assert.deepEqual([r.kind, r.status], ["curate", "sent"], "another session's activity is");
    }, { appDbPath: file, clock: () => clock.now });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the curator context tells Atlas who named each session and what it sent other sessions today", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-appdb-"));
  const ATLAS = "5b2e8f0a-7c4d-4e1b-9f3a-2d6c8e0b1a47";
  const NAMED = "6e5d4c3b-2a19-4f08-a7e6-d5c4b3a29180";
  const file = fakeAppDb(dir, { sessions: [{ id: NAMED, title: "wombat weekly", title_source: "user", updated_at: minutesAgo(5), is_running: 1 }] });
  try {
    await withHub(async ({ port, bearer }) => {
      await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { planner_session_id: ATLAS } });
      await ingest(port, bearer, NAMED, [e("user.message", { content: "Peter asked: please rename this session to Wombat report.", source: `agent-${ATLAS}` })]);
      await ingest(port, bearer, "s-other", [e("user.message", { content: "A coordinator's kickoff", source: "agent-9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a" })]);
      const ctx = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
      assert.deepEqual(ctx.sessions.filter((s) => s.id === NAMED).map((s) => [s.title, s.title_source]), [["wombat weekly", "user"]]);
      assert.deepEqual(ctx.atlas_sends.map((x) => [x.session_id, x.text]), [[NAMED, "Peter asked: please rename this session to Wombat report."]]);
    }, { appDbPath: file });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Atlas's standing instructions are served to it, and every scheduled job points at them; plan and diary keep office hours out", async () => {
  await withHub(async ({ port, bearer }) => {
    const res = await request(port, { path: "/api/atlas/instructions", headers: bearer });
    assert.deepEqual([res.status, res.headers["content-type"]], [200, "text/markdown; charset=utf-8"]);
    assert.ok(res.text.startsWith("# Atlas's standing instructions") && res.text.includes("only when the user asks you to"));
    assert.equal((await request(port, { path: "/api/atlas/instructions" })).status, 401, "the token is required");
  });
  for (const kind of ["plan", "midday", "diary", "weekly", "curate"]) {
    assert.ok(triggerText({ kind, day: "2026-11-24" }, 7788).endsWith("Standing instructions: GET /api/atlas/instructions."), kind);
  }
  for (const kind of ["plan", "midday", "diary", "weekly"]) {
    assert.match(triggerText({ kind, day: "2026-11-24" }, 7788), /three-line summary/, `${kind} ends with a summary in Atlas's chat`);
  }
  assert.match(triggerText({ kind: "plan", day: "2026-11-24" }), /leave office hours out/i);
  assert.match(triggerText({ kind: "diary", day: "2026-11-24" }), /atlas_sends.*office hours out/);
});

// ---------- the day runs itself (0.8) ----------

test("PUT /api/plan/draft: at most 5 picks, marks only on today's items, and it applies at once only after the user's own message to Atlas (D7)", async () => {
  const atlas = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const clock = { now: nov(24, 10, 0) };
  const iso = (t) => new Date(t).toISOString();
  await withHub(async ({ port, bearer, browser }) => {
    await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { planner_session_id: atlas } });
    const add = async (text, headers) => (await request(port, { method: "POST", path: "/api/planner/priorities", headers, body: { text } })).json.id;
    const mine = await add("Mine", browser);
    const agents = await add("From an agent", bearer);
    const ctx = async () => (await request(port, { path: "/api/curator/context", headers: bearer })).json;
    assert.deepEqual((await ctx()).today.priorities.map((p) => [p.text, p.origin]), [["Mine", "you"], ["From an agent", "agent"]], "the token means one of your agents added it");
    const put = (body) => request(port, { method: "PUT", path: "/api/plan/draft", headers: bearer, body: { revision: 0, ...body } });
    const six = ["1", "2", "3", "4", "5", "6"].map((title) => ({ title }));
    const capped = await put({ priorities: [{ id: mine, title: "Mine" }, ...six.slice(0, 5)] });
    assert.equal(capped.status, 200, "five picks plus your own item is fine");
    const tooMany = await put({ priorities: six });
    assert.deepEqual([tooMany.status, /at most 5 items/.test(tooMany.json.error)], [400, true]);
    assert.equal((await put({ priorities: [], marks: six.map(() => ({ priority_id: mine, status: "done" })) })).status, 400, "at most 5 marks");
    assert.equal((await put({ priorities: [], marks: [{ priority_id: mine, status: "deleted" }] })).status, 400, "done or dropped only");
    assert.deepEqual([capped.json.state, capped.json.applied_because], ["pending", null], "the day started at 9:00 and nobody asked");

    // The user writes to Atlas themselves; its first revision after that applies at once.
    await ingest(port, bearer, atlas, [{ ...e("user.message", { content: "Agent work is done, mark it" }), timestamp: iso(nov(24, 10, 5)) }]);
    clock.now = nov(24, 10, 10);
    const reply = await put({ priorities: [], marks: [{ priority_id: agents, status: "done" }] });
    assert.deepEqual([reply.json.state, reply.json.applied_because, reply.json.kind], ["applied", "prompt", "chat"]);
    let p = (await request(port, { path: "/api/planner", headers: browser })).json.priorities.find((x) => x.id === agents);
    assert.deepEqual([p.status, p.mark.from], ["done", "chat"]);
    clock.now = nov(24, 10, 12);
    const again = await put({ revision: reply.json.revision, changes: "Nothing else", priorities: [] });
    assert.deepEqual([again.json.state, /waits for the user's Apply/.test(again.json.note)], ["pending", true], "only the first");
    assert.match((await ctx()).today.plan.next_revision.applies, /Apply/);
    // Undo from the dashboard, one item at a time.
    assert.equal((await request(port, { method: "POST", path: `/api/planner/priorities/${agents}/unmark`, headers: browser, body: {} })).json.status, "open");
    // Thirty-one minutes after a message is too late.
    await ingest(port, bearer, atlas, [{ ...e("user.message", { content: "And one more" }), timestamp: iso(nov(24, 10, 20)) }]);
    clock.now = nov(24, 10, 51);
    assert.equal((await put({ revision: reply.json.revision, changes: "Later", priorities: [] })).json.state, "pending");
  }, { clock: () => clock.now });
});

test("the hub plans at plan_at when Atlas hasn't, and GET /api/planner/history reads the last workdays for npm run stats", async () => {
  const clock = { now: nov(23, 10, 0) };
  await withHub(async ({ hub, port, browser }) => {
    await request(port, { method: "POST", path: "/api/planner/priorities", headers: browser, body: { text: "Left from Monday" } });
    clock.now = nov(24, 8, 59);
    assert.deepEqual(hub.tickPlanner(), { fallback: null, closed: ["2026-11-23"] }, "Monday closed itself overnight; no plan before 9:00");
    clock.now = nov(24, 9, 0);
    assert.deepEqual(hub.tickPlanner(), { fallback: { rev: 1, picks: 1 }, closed: [] });
    const P = (await request(port, { path: "/api/planner", headers: browser })).json;
    assert.deepEqual([P.plan.source, P.stage.current, P.priorities.map((x) => x.text)], ["hub", "work", ["Left from Monday"]]);
    const h = (await request(port, { path: "/api/planner/history?days=2", headers: browser })).json;
    assert.deepEqual(h.days.map((d) => [d.date, d.plan?.by, d.plan?.onTime, d.closed?.by ?? null]), [["2026-11-24", "hub", true, null], ["2026-11-23", "list", false, "night"]]);
    assert.equal((await request(port, { path: "/api/planner/history?days=0", headers: browser })).status, 400);
  }, { clock: () => clock.now });
});

test("a result within 10 minutes of your own message is answered live: it leaves To review on its own, apart from what you reviewed, and Reopen brings it back", async () => {
  await withHub(async ({ port, bearer, browser, state }) => {
    await ingest(port, bearer, "s7", [e("user.message", { content: "what's the status?" }), e("session.task_complete", { summary: "All green", success: true })]);
    let s = await state();
    const t = s.model.tasks.find((x) => x.id === "s7");
    assert.deepEqual([t.column, t.reviewed.resolution, t.reviewed.inferred, s.model.counts.review], ["done", "Answered live", true, 0]);
    assert.deepEqual([s.model.review.answeredLive.map((x) => x.taskId), s.model.review.reviewedToday], [["s7"], []], "a guess isn't a review");
    await request(port, { method: "POST", path: "/api/tasks/s7/review", headers: browser, body: { action: "reopen" } });
    s = await state();
    assert.deepEqual([s.model.tasks.find((x) => x.id === "s7").column, s.model.counts.review, s.model.review.answeredLive.length], ["review", 1, 0]);
    // Eleven minutes after the message, the result waits in To review.
    await ingest(port, bearer, "s8", [earlier(11, e("user.message", { content: "write it up" })), e("session.task_complete", { summary: "Wrote it", success: true })]);
    assert.equal((await state()).model.tasks.find((x) => x.id === "s8").column, "review");
  });
});
