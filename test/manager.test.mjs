import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyAppInfo } from "../hub/appdb.mjs";
import { restartReason, restartMessage, atlasBubble, cleanupList, watchList, ageText, RESTART_GRACE_MS } from "../hub/manager.mjs";

const NOW = Date.parse("2026-06-10T15:00:00Z");
const at = (min) => new Date(NOW + min * 60_000).toISOString();
const view = (id, over = {}) => ({ id, title: `title of ${id}`, cutOffAt: at(-20), waiting: [], type: "project", lastUser: { at: at(-30) }, ...over });

test("a session cut off mid-task is due one restart: top-level or a Project's coordinator, not archived, not waiting, not a scheduled or headless run, not Atlas's or always-on", () => {
  const app = emptyAppInfo();
  app.coordinators.add("coord");
  app.coordinatorOf.set("member", "coord");
  app.sessions.set("arch", { id: "arch", archived: true });
  const skip = new Map([["atlas", "it's Atlas"], ["ao", "it's always on, so Atlas wakes it when it stops"]]);
  const why = (v, extra = {}) => restartReason({ view: v, app, skip, now: NOW, ...extra });
  assert.equal(why(view("solo")), null, "a top-level session");
  assert.equal(why(view("coord")), null, "a Project's coordinator");
  assert.equal(why(view("member")), "its Project owns it");
  assert.equal(why(view("arch")), "it's archived");
  assert.equal(why(view("waits", { waiting: [{ requestId: "r1", kind: "question" }] })), "it waits on you");
  assert.equal(why(view("waited", { cutOffWaiting: true })), "it waited on you when it was cut off");
  assert.equal(why(view("before", { cutOffWaiting: "unknown" })), "it was cut off before the hub could tell whether it waited on you");
  assert.match(why(view("run", { type: "workflow_workspace" })), /workflow run/);
  assert.match(why(view("run2"), { runSessions: new Set(["run2"]) }), /workflow run/);
  assert.match(why(view("auto"), { scheduledAt: at(-25) }), /schedule started its turn/);
  assert.equal(why(view("cli", { client: "github/cli", prompts: { firstAutopilot: true } })), "it's a headless run");
  assert.equal(why(view("atlas")), "it's Atlas");
  assert.match(why(view("ao")), /always on/);
  assert.equal(why(view("old", { cutOffAt: at(-25 * 60) })), "it was cut off more than a day ago");
  assert.equal(why(view("fresh", { cutOffAt: new Date(NOW - RESTART_GRACE_MS + 60_000).toISOString() })), "it was cut off less than 5 minutes ago");
  assert.equal(why(view("again"), { restarts: [{ sessionId: "again", cutOffAt: Date.parse(at(-20)) }] }), "it was restarted once for this cut-off");
  assert.equal(why(view("again"), { restarts: [{ sessionId: "again", cutOffAt: Date.parse(at(-200)) }] }), null, "a new cut-off gets its own restart");
  assert.equal(why(view("fine", { cutOffAt: null })), "it wasn't cut off");
});

test("the restart message is the hub's own text: when it was cut off, who sends it, and to check before repeating anything", () => {
  const text = restartMessage(Date.parse("2026-06-10T09:42:00"));
  assert.match(text, /^Agent Hub restart: your last turn was cut off at 09:42/);
  assert.match(text, /from Atlas, not the user/);
  assert.match(text, /check what already ran/);
});

test("Atlas's bubble is one short line on its day; cleanup lists the newest 20 finished sessions and counts the rest; the watch list is what needs the user", () => {
  assert.equal(atlasBubble({ planAt: Date.parse("2026-06-10T08:12:00"), restarts: { sent: 2, missed: 1 }, needs: { count: 1, oldestAt: NOW - 3 * 3600_000 }, failed: 1, cutOff: 1, now: NOW }),
    "Planned 8:12 AM · restarted 2 (1 didn't come back) · 1 waits on you 3 h · 1 failed · 1 cut off");
  assert.equal(atlasBubble({ needs: { count: 3, oldestAt: NOW - 50 * 3600_000 }, now: NOW }), "3 wait on you 2 d");
  assert.equal(atlasBubble({ now: NOW }), "Nothing waits on you");
  assert.equal(ageText(NOW - 40 * 60_000, NOW), "40 min");

  const rows = Array.from({ length: 25 }, (_, i) => ({ id: `s${i}`, title: i === 3 ? null : `Session ${i}`, type: "project", updatedAt: at(-(20 + i) * 1440) }));
  const c = cleanupList(rows, { alwaysOn: new Set(["s0"]), waiting: new Set(["s1"]), now: NOW });
  assert.equal(c.total, 23, "always-on agents and what waits on you drop out");
  assert.equal(c.items.length, 20);
  assert.deepEqual([c.items[0].id, c.items[0].idleDays], ["s2", 22], "newest first");
  assert.equal(c.items[1].title, "Session s3", "a session with no title gets its id");

  const views = [
    { id: "e", title: "Broken", state: "error", error: { at: at(-60), message: "boom" }, lastEventAt: at(-60) },
    { id: "old", title: "Old failure", state: "error", error: { at: at(-3000), message: "x" }, lastEventAt: at(-3000) },
    { id: "c", title: "Cut", state: "idle", cutOffAt: at(-30) },
    { id: "atlas", title: "Atlas", state: "error", error: { at: at(-5) } },
  ];
  const items = [{ sessionId: "q", title: "Asks", type: "question", since: at(-90) }, { sessionId: "r", title: "Result", type: "result", since: at(-10) }];
  const w = watchList({ views, items, blocking: (i) => i.type === "question", skip: new Set(["atlas"]), now: NOW });
  assert.deepEqual([w.waiting.map((x) => x.title), w.failed.map((x) => x.title), w.cut_off.map((x) => x.title)], [["Asks"], ["Broken"], ["Cut"]]);
});
