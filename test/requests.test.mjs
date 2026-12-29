import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RequestsFeed, STALE_MS, buildQueue, coverageOf, feedPathProblem, findFeed, findFeedAsync, parseFeed } from "../hub/requests.mjs";

// Made-up people and messages only.
const item = (over) => ({ id: "m1", source: "dm", from: "Robin Sample", where: "Robin Sample", text: "Can you review the rollout plan?", at: "2026-12-18T10:00:00Z", link: "https://chat.example.test/m/1", priority: "today", why: "Asked you directly", status: "open", ...over });

test("the feed reads in both versions: answered and resolved are done, and only safe links and known items count", () => {
  const v1 = parseFeed({ updatedAt: "2026-12-18T18:30:00Z", summary: "3 open", items: [
    item({ id: "a", status: "answered" }), item({ id: "b", status: "resolved", link: "https://chat.example.test/m/2" }), item({ id: "c", link: "javascript:alert(1)" }),
    { source: "dm", text: "no id and no link" }, "not an item", item({ id: "d", priority: "someday", status: "pending", source: "fax", link: "https://chat.example.test/m/4" }),
  ] });
  assert.equal(v1.ok, true);
  assert.equal(v1.version, 1);
  assert.equal(v1.coverage, null, "a version 1 feed doesn't list what it checked");
  assert.deepEqual(v1.items.map((i) => [i.id, i.status, i.link ? "link" : null]), [["a", "done", "link"], ["b", "done", "link"], ["c", "open", null], ["d", "open", "link"]]);
  assert.deepEqual([v1.items[3].priority, v1.items[3].source], ["week", null], "an unknown priority reads as this week, an unknown source as none");
  assert.equal(v1.dropped, 2);

  const v2 = parseFeed({ updatedAt: "2026-12-18T18:30:00Z", coverage: [{ source: "dm", checkedAt: "2026-12-18T18:30:00Z", ok: true }, { source: "email", checkedAt: null }, { source: "pager" }],
    items: [item({ status: "delegated", next: "Reply with the rollout date", owner: "Rowan Fixture", due: "2026-12-19" })] });
  assert.equal(v2.version, 2);
  assert.deepEqual(v2.coverage.map((c) => [c.source, !!c.checkedAt, c.ok]), [["dm", true, true], ["email", false, false]]);
  assert.deepEqual([v2.items[0].status, v2.items[0].next, v2.items[0].owner, v2.items[0].due], ["delegated", "Reply with the rollout date", "Rowan Fixture", "2026-12-19"]);
  for (const bad of [null, [], "x", { items: "x" }]) assert.equal(parseFeed(bad).ok, false);
});

test("one request each: by id (the newest wins), then what names another as its duplicate, then by link", () => {
  const { items } = parseFeed({ items: [
    item({ id: "a", text: "old wording", at: "2026-12-18T09:00:00Z" }),
    item({ id: "a", text: "new wording", at: "2026-12-18T11:00:00Z" }),
    item({ id: "b", link: "https://chat.example.test/m/9", status: "answered" }),
    item({ id: "c", link: "https://chat.example.test/m/10", dupOf: "b" }),
    item({ id: "d", link: "https://chat.example.test/m/11", at: "2026-12-18T08:00:00Z" }),
    item({ id: "e", link: "https://CHAT.example.test/m/11/", at: "2026-12-18T12:00:00Z", text: "the same message, seen again" }),
    item({ id: "f", link: "https://chat.example.test/m/12", dupOf: "g" }),
    item({ id: "g", link: "https://chat.example.test/m/13", dupOf: "f" }),
  ] });
  assert.deepEqual(items.map((i) => [i.id, i.dups]), [["a", 1], ["b", 1], ["e", 1], ["f", 0], ["g", 0]]);
  assert.equal(items[0].text, "new wording");
  assert.equal(items[1].status, "done", "a duplicate of an answered request goes with it");
});

test("Atlas's plan asks fold into the queue: the same link, or the same person in much the same words; the rest join it", () => {
  const feed = parseFeed({ items: [item({ id: "a" }), item({ id: "b", from: "Juniper Sorrel", text: "Sign off the wombat budget", link: "https://chat.example.test/m/2", priority: "week" })] }).items;
  const q = buildQueue({ items: feed, planAsks: [
    { source: "teams", from: "Robin", summary: "Review the rollout plan", link: null },
    { source: "email", from: "Someone Else", summary: "Anything", link: "https://chat.example.test/m/2" },
    { source: "email", from: "Rowan Fixture", summary: "Approve the travel request", link: "https://mail.example.test/x" },
    { source: "teams", from: "Robin Sample", summary: "Lunch on Friday?", link: null },
  ] });
  assert.deepEqual(q.open.map((i) => [i.from, i.by]), [["Robin Sample", "feed"], ["Rowan Fixture", "atlas"], ["Robin Sample", "atlas"], ["Juniper Sorrel", "feed"]]);
  assert.equal(q.open[1].source, "email");
  assert.equal(q.open[2].source, "teams");
});

test("the queue: open requests by priority, then due date, then oldest; waiting or delegated, FYI and done apart, newest first", () => {
  const own = (over) => item({ link: `https://chat.example.test/m/${over.id}`, ...over });
  const q = buildQueue({ items: parseFeed({ items: [
    own({ id: "week-old", priority: "week", at: "2026-12-10T09:00:00Z" }),
    own({ id: "today-late", priority: "today", at: "2026-12-18T12:00:00Z" }),
    own({ id: "today-due", priority: "today", at: "2026-12-18T13:00:00Z", due: "2026-12-18" }),
    own({ id: "urgent", priority: "urgent", at: "2026-12-18T14:00:00Z" }),
    own({ id: "today-early", priority: "today", at: "2026-12-18T08:00:00Z" }),
    own({ id: "fyi-1", priority: "fyi", at: "2026-12-18T07:00:00Z" }),
    own({ id: "fyi-2", priority: "fyi", at: "2026-12-18T09:00:00Z" }),
    own({ id: "waiting", status: "waiting" }),
    own({ id: "delegated", status: "delegated", priority: "urgent" }),
    own({ id: "fyi-done", priority: "fyi", status: "done" }),
  ] }).items });
  assert.deepEqual(q.open.map((i) => i.id), ["urgent", "today-due", "today-early", "today-late", "week-old"]);
  assert.deepEqual(q.fyi.map((i) => i.id), ["fyi-2", "fyi-1"]);
  assert.deepEqual(q.waiting.map((i) => i.id).sort(), ["delegated", "waiting"]);
  assert.deepEqual(q.done.map((i) => i.id), ["fyi-done"]);
  assert.deepEqual(q.counts, { open: 5, waiting: 2, fyi: 2, done: 1 });
});

test("your marks (0.18): a request you mark is done, from the feed or Atlas's plan, until the feed says done or the person writes again", () => {
  const at = (min) => new Date(Date.parse("2026-12-18T09:00:00Z") + min * 60_000).toISOString();
  const own = (over) => item({ link: `https://chat.example.test/m/${over.id}`, ...over });
  const items = parseFeed({ items: [
    own({ id: "open", at: at(0) }),
    own({ id: "waiting", status: "waiting", at: at(5) }),
    own({ id: "wrote-again", priority: "week", at: at(30) }),
    own({ id: "feed-done", status: "resolved", at: at(10) }),
    own({ id: "fyi", priority: "fyi", at: at(12) }),
  ] }).items;
  const planAsks = [{ source: "teams", from: "Rowan Fixture", summary: "Sign the travel form", link: null }];
  const plain = buildQueue({ items, planAsks });
  assert.deepEqual([plain.counts, plain.ended], [{ open: 3, waiting: 1, fyi: 1, done: 1 }, []]);
  const atlasId = plain.open.find((i) => i.by === "atlas").id;
  const mark = (min) => ({ markedAt: Date.parse(at(min)) });
  const marks = new Map([["open", mark(20)], ["waiting", mark(21)], [atlasId, mark(22)], ["wrote-again", mark(20)], ["feed-done", mark(20)], ["gone", mark(20)]]);
  const q = buildQueue({ items, planAsks, marks });
  assert.deepEqual(q.open.map((i) => i.id), ["wrote-again"], "a newer message than your mark brings it back");
  assert.deepEqual(q.done.map((i) => i.id), [atlasId, "waiting", "open", "feed-done"], "what you just marked leads Done");
  assert.deepEqual(q.done.slice(0, 3).map((i) => i.marked), [{ at: at(22), status: "open" }, { at: at(21), status: "waiting" }, { at: at(20), status: "open" }]);
  assert.equal(q.done[3].marked, undefined);
  assert.deepEqual(q.counts, { open: 1, waiting: 0, fyi: 1, done: 4 });
  assert.deepEqual(q.ended.sort(), ["feed-done", "wrote-again"], "the marks to drop: the feed says done, or the person wrote again");
  assert.equal(items[0].status, "open", "the feed's own items aren't changed");
});

test("a mark holds across the fold of an ask of Atlas's plan into the feed's row for the same request, either way round", () => {
  const ask = { source: "teams", from: "Rowan Fixture", summary: "Sign the travel form", link: "https://chat.example.test/m/9" };
  const askId = buildQueue({ planAsks: [ask] }).open[0].id;
  const row = parseFeed({ items: [item({ id: "m9", from: "Rowan Fixture", link: ask.link, at: "2026-12-18T09:00:00Z" })] }).items;
  const marks = (...pairs) => new Map(pairs.map(([id, iso]) => [id, { markedAt: Date.parse(iso) }]));
  let q = buildQueue({ items: row, planAsks: [ask], marks: marks([askId, "2026-12-18T09:30:00Z"]) });
  assert.deepEqual([q.done.map((i) => [i.id, i.alias, !!i.marked]), q.ended], [[["m9", [askId], true]], []], "the ask you marked, now in the feed");
  q = buildQueue({ items: row, planAsks: [ask], marks: marks([askId, "2026-12-18T08:30:00Z"], ["m9", "2026-12-18T08:30:00Z"]) });
  assert.deepEqual([q.open.map((i) => i.id), q.ended.sort()], [["m9"], [askId, "m9"].sort()], "written again since: open, and both marks end");
  q = buildQueue({ planAsks: [ask], marks: marks([askId, "2026-12-18T09:30:00Z"], ["m9", "2026-12-18T09:30:00Z"]) });
  assert.deepEqual(q.done.map((i) => [i.id, !!i.marked]), [[askId, true]], "the feed's row you marked, gone from the feed: the ask stays done");
});

test("coverage: each source's last check, stale after 3 hours, failed or not checked; a version 1 feed says only when it was written", () => {
  const now = Date.parse("2026-12-18T20:00:00Z");
  const at = (h) => new Date(now - h * 3600_000).toISOString();
  const v2 = parseFeed({ updatedAt: at(0.5), items: [], coverage: [
    { source: "dm", checkedAt: at(0.5), ok: true }, { source: "group", checkedAt: at(4), ok: true }, { source: "mention", checkedAt: at(1), ok: false, note: "timed out" },
  ] });
  const c = coverageOf(v2, now);
  assert.deepEqual(c.sources.map((s) => [s.source, !!s.checkedAt, s.ok, s.stale]), [["dm", true, true, false], ["group", true, true, true], ["mention", true, false, false], ["email", false, false, false]]);
  assert.equal(STALE_MS, 3 * 3600_000);
  assert.deepEqual(coverageOf(parseFeed({ updatedAt: at(5), items: [] }), now), { listed: false, updatedAt: at(5), stale: true });
  assert.equal(coverageOf(null, now), null);
});

test("the feed's path is an absolute .json path, and with none saved the newest feed under session-state is found", () => {
  assert.equal(feedPathProblem(path.resolve("feeds", "messages.json")), null);
  for (const bad of ["messages.json", "", "   ", `${path.resolve("x")}.txt`, `${path.resolve("x")}\n.json`, "\\\\server\\share\\messages.json", "//server/share/messages.json", null]) assert.ok(feedPathProblem(bad), String(bad));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-requests-"));
  try {
    assert.equal(findFeed(home), null);
    const put = (id, mtime) => {
      const file = path.join(home, "session-state", id, "files", "secretary", "messages.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{}");
      fs.utimesSync(file, mtime, mtime);
      return file;
    };
    put("older", new Date(Date.now() - 60_000));
    const newest = put("newer", new Date());
    fs.mkdirSync(path.join(home, "session-state", "no-feed"), { recursive: true });
    assert.equal(findFeed(home), newest);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("with no path saved, the reader looks for the feed in the background, remembers it across restarts, and looks again only when it's gone", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-requests-"));
  const file = path.join(home, "session-state", "s1", "files", "secretary", "messages.json");
  let remembered = null;
  let now = 1_000_000;
  const reader = () => new RequestsFeed({ copilotHome: home, getPath: () => null, remembered: { get: () => remembered, set: (p) => (remembered = p) }, now: () => now });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ items: [item({ id: "a" })] }));
    assert.equal(await findFeedAsync(home), file);
    const feed = reader();
    feed.check();
    assert.ok(feed.scanning, "nothing found before: it looks, without blocking");
    assert.equal(feed.status().state, "none");
    await feed.scanning;
    assert.deepEqual([feed.status().state, feed.status().path, remembered], ["ok", file, file]);

    // After a restart it reads what it remembered, and doesn't look again.
    const next = reader();
    next.check();
    assert.deepEqual([next.scanning, next.status().state], [null, "ok"]);
    // Gone for a moment (the Secretary rewriting it): it doesn't look, and the last read stands.
    fs.rmSync(path.join(home, "session-state", "s1"), { recursive: true, force: true });
    next.check();
    assert.deepEqual([next.scanning, next.status().state], [null, "ok"]);
    // Back during a look: the look keeps it.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ items: [item({ id: "a" })] }));
    next.adopt(null);
    assert.deepEqual([next.status().path, next.status().lost], [file, false]);
    next.check();
    assert.equal(next.status().state, "ok", "read again, it's fine");
    // Gone past the grace (and ten minutes after its last look): it looks, finds none, and says it lost it; then it
    // looks at most every half hour.
    now += 10 * 60_000;
    fs.rmSync(path.join(home, "session-state", "s1"), { recursive: true, force: true });
    next.check();
    assert.equal(next.scanning, null, "not within the grace");
    now += 61_000;
    next.check();
    assert.ok(next.scanning);
    await next.scanning;
    assert.deepEqual([next.status().state, next.status().lost], ["none", true], "and says it lost it, so Today can say so");
    now += 29 * 60_000;
    next.check();
    assert.equal(next.scanning, null);
    now += 60_000;
    next.check();
    assert.ok(next.scanning);
    await next.scanning;
    // It still remembers where the feed was, so after a restart it looks once and says it's lost again.
    assert.equal(remembered, file);
    const again = reader();
    again.check();
    assert.ok(again.scanning, "nothing of it to keep showing: it looks at once");
    await again.scanning;
    assert.deepEqual([again.status().state, again.status().lost], ["none", true]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the reader rereads a changed feed, keeps its last good read through a short failure, and never logs what's in it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-requests-"));
  const file = path.join(dir, "messages.json");
  let now = 1_000_000;
  let saved = file;
  const logs = [];
  let changes = 0;
  const feed = new RequestsFeed({ copilotHome: dir, getPath: () => saved, log: (m) => logs.push(m), onChange: () => (changes += 1), now: () => now, graceMs: 60_000 });
  const write = (items) => {
    fs.writeFileSync(file, JSON.stringify({ updatedAt: "2026-12-18T18:30:00Z", items }));
    now += 1000;
  };
  try {
    assert.equal(feed.check(), true);
    assert.equal(feed.status().state, "missing", "nothing there yet: no last good read to keep");
    write([item({ id: "a", text: "PRIVATE-WORDS-1" })]);
    assert.equal(feed.check(), true);
    assert.deepEqual([feed.status().state, feed.feed().items.length], ["ok", 1]);
    assert.equal(feed.check(), false, "an unchanged file isn't read again");
    write([item({ id: "a" }), item({ id: "b", link: "https://chat.example.test/m/2" })]);
    fs.utimesSync(file, new Date(now + 5000), new Date(now + 5000));
    assert.equal(feed.check(), true);
    assert.equal(feed.feed().items.length, 2);

    // The Secretary rewriting it: a broken read, then the file gone for a moment, keep the last good read.
    fs.writeFileSync(file, "{ PRIVATE-WORDS-2 is not JSON");
    now += 1000;
    assert.equal(feed.check(), false);
    fs.rmSync(file);
    now += 1000;
    assert.equal(feed.check(), false);
    assert.deepEqual([feed.status().state, feed.feed().items.length], ["ok", 2]);
    // Still gone once the grace is over: nothing to show, and the page says so.
    now += 60_000;
    assert.equal(feed.check(), true);
    assert.deepEqual([feed.status().state, feed.feed()], ["missing", null]);
    write([item({ id: "c", text: "PRIVATE-WORDS-3" })]);
    assert.equal(feed.check(), true);
    assert.deepEqual([feed.status().state, feed.feed().items[0].id], ["ok", "c"]);

    // Broken past the grace: its last good read stays, marked.
    fs.writeFileSync(file, "[1, 2");
    now += 1000;
    assert.equal(feed.check(), false, "a broken read keeps the last good one for a while");
    now += 61_000;
    assert.equal(feed.check(), true);
    assert.deepEqual([feed.status().state, feed.feed().items[0].id], ["invalid", "c"]);
    saved = null;
    feed.reset();
    assert.equal(feed.check(), true);
    assert.equal(feed.status().state, "none", "nothing saved, and no feed under session-state");
    assert.ok(changes >= 6);
    assert.ok(logs.length >= 3);
    assert.ok(logs.every((l) => !/PRIVATE-WORDS|Robin|rollout|messages\.json/.test(l)), logs.join("\n"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
