import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startHub } from "../hub/server.mjs";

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

async function withHub(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-test-"));
  const hub = await startHub({ home, copilotHome: home, appDbPath: null, tail: false, port: 0, writeHubInfo: false, log: () => {} });
  const bearer = { Authorization: `Bearer ${hub.token}` };
  const browser = { Cookie: `agent_hub=${hub.token}`, Origin: `http://127.0.0.1:${hub.port}` };
  try {
    await fn({ hub, port: hub.port, bearer, browser });
  } finally {
    await hub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const ingest = (port, bearer, sessionId, events) =>
  request(port, { method: "POST", path: "/api/ingest", headers: bearer, body: { sessionId, sidecar: { pid: 42, version: "test" }, events } });

const ts = () => new Date().toISOString();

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

test("a dashboard message is claimed once, then confirmed by the matching user.message", async () => {
  await withHub(async ({ port, bearer, browser }) => {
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
    await ingest(port, bearer, "s1", [{ id: "e1", type: "user.message", timestamp: ts(), data: { content: "please add tests", messageId: "um-1" } }]);
    const state = await request(port, { path: "/api/state", headers: bearer });
    const view = state.json.sessions.find((s) => s.id === "s1");
    assert.equal(view.messages[0].status, "delivered");
    assert.equal(view.state, "working");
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

test("pending waits surface as needs_input in the attention queue", async () => {
  await withHub(async ({ port, bearer }) => {
    await ingest(port, bearer, "s1", [
      { id: "a", type: "assistant.turn_start", timestamp: ts(), data: { turnId: "1" } },
      { id: "b", type: "user_input.requested", timestamp: ts(), data: { requestId: "q1", question: "Ship it?" } },
    ]);
    let view = (await request(port, { path: "/api/state", headers: bearer })).json.sessions.find((s) => s.id === "s1");
    assert.equal(view.state, "needs_input");
    assert.equal(view.attention, true);
    assert.equal(view.waiting[0].text, "Ship it?");
    await ingest(port, bearer, "s1", [{ id: "c", type: "user_input.completed", timestamp: ts(), data: { requestId: "q1" } }]);
    view = (await request(port, { path: "/api/state", headers: bearer })).json.sessions.find((s) => s.id === "s1");
    assert.equal(view.state, "working");
    assert.equal(view.attention, false);
  });
});

test("curator overlay: validated PUT, merged items, and user overrides that survive a refresh", async () => {
  await withHub(async ({ port, bearer, browser }) => {
    await ingest(port, bearer, "s1", [{ id: "a", type: "user.message", timestamp: ts(), data: { content: "build the API" } }]);
    await ingest(port, bearer, "s2", [{ id: "b", type: "user_input.requested", timestamp: ts(), data: { requestId: "q", question: "Which DB?" } }]);
    let items = (await request(port, { path: "/api/items", headers: bearer })).json.items;
    assert.deepEqual(items.map((i) => i.key).sort(), ["session:s1", "session:s2"]);

    const bad = await request(port, { method: "PUT", path: "/api/items", headers: bearer, body: { items: [{ key: "x", session_ids: [] }] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "items[0].title is required");

    const overlay = {
      generated_at: ts(),
      items: [{ key: "backend", title: "Backend", summary: "API and DB", next_step: "Answer the DB question", status: "working", priority: 1,
        session_ids: ["s1", "s2", "ghost"], breakdown: [{ text: "API", status: "in_progress", session_id: "s1" }, { text: "DB", session_id: "s2" }] }],
    };
    const put = await request(port, { method: "PUT", path: "/api/items", headers: bearer, body: overlay });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json.unknown_session_ids, ["ghost"]);
    items = (await request(port, { path: "/api/items", headers: bearer })).json.items;
    assert.equal(items.length, 1);
    assert.equal(items[0].status, "needs_you");
    assert.equal(items[0].needs[0].text, "Which DB?");

    const renamed = await request(port, { method: "POST", path: "/api/items/backend/override", headers: browser, body: { title: "My backend", pinned: true } });
    assert.equal(renamed.status, 200);
    await request(port, { method: "PUT", path: "/api/items", headers: bearer, body: overlay });
    const ctx = (await request(port, { path: "/api/curator/context", headers: bearer })).json;
    const item = ctx.items.find((i) => i.key === "backend");
    assert.equal(item.title, "My backend");
    assert.equal(item.auto_title, "Backend");
    assert.deepEqual(item.overrides, { pinned: true, hidden: false, done: false, title: "My backend" });
    const s2 = ctx.sessions.find((s) => s.id === "s2");
    assert.equal(s2.waiting_for, "question");
    assert.equal(s2.question, "Which DB?");
  });
});

test("Refresh queues one normal message to the curator session, only once it is configured", async () => {
  await withHub(async ({ port, bearer, browser }) => {
    assert.equal((await request(port, { method: "POST", path: "/api/curator/refresh", headers: browser, body: {} })).status, 409);
    const bad = await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { item_cutoff_days: 500 } });
    assert.equal(bad.status, 400);
    const set = await request(port, { method: "PUT", path: "/api/settings", headers: bearer, body: { curator_session_id: "cur-1", item_cutoff_days: 2 } });
    assert.deepEqual(set.json, { curator_session_id: "cur-1", item_cutoff_days: 2 });

    const first = await request(port, { method: "POST", path: "/api/curator/refresh", headers: browser, body: {} });
    assert.equal(first.status, 201);
    const again = await request(port, { method: "POST", path: "/api/curator/refresh", headers: browser, body: {} });
    assert.equal(again.json.deduplicated, true);
    const polled = await request(port, { path: "/api/outbox/cur-1?wait=0", headers: bearer });
    assert.equal(polled.json.messages.length, 1);
    assert.equal(polled.json.messages[0].mode, "enqueue");
    assert.match(polled.json.messages[0].text, /Refresh the Agent Hub item list/);
  });
});
