import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../hub/store.mjs";
import { Planner, pushTarget } from "../hub/planner.mjs";

// November 2026: the 23rd is a Monday, the 27th a Friday, the 28th a Saturday.
const at = (d, hh, mm = 0) => new Date(2026, 10, d, hh, mm).getTime();
const day = (d) => `2026-11-${String(d).padStart(2, "0")}`;

function withPlanner(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-planner-"));
  const store = new Store(path.join(dir, "hub.db"));
  const clock = { now: at(23, 8) };
  const planner = new Planner(store, { now: () => clock.now });
  const set = (d, hh, mm = 0) => {
    clock.now = at(d, hh, mm);
  };
  // Sends what's due, the way the hub's tick does, and returns the keys sent.
  const fire = (model) => {
    const due = planner.dueNudges(model);
    for (const n of due) planner.recordNudge(n, !n.skip);
    return due.filter((n) => !n.skip).map((n) => n.key);
  };
  try {
    fn({ planner, set, fire });
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const agent = (key, name, extra = {}) => ({ key, name, kind: "project", visible: true, status: "idle", icon: "code", color: "blue", source: "baseline", description: "", ...extra });
const card = (id, agentKey, title, extra = {}) => ({ id, cardId: id, kind: "session", agentKey, title, column: "done", hidden: false, role: null, result: null, ...extra });
const model = ({ agents = [], tasks = [], items = [] } = {}) => ({ agents, tasks, review: { items }, usage: { days: [], agents: [] } });
const EMPTY = model();

test("nudges: plan, check-in and wrap-up fire once each in their window; never at night, on weekends or on a muted day", () => {
  withPlanner(({ planner, set, fire }) => {
    set(24, 8, 30);
    assert.deepEqual(fire(EMPTY), [], "nothing before the plan prompt");
    set(24, 9, 5);
    assert.deepEqual(fire(EMPTY), ["plan:2026-11-24"], "nothing planned yet");
    assert.deepEqual(fire(EMPTY), [], "once");
    planner.add(day(24), "Write the doc");
    set(24, 14, 10);
    assert.deepEqual(fire(EMPTY), ["checkin:2026-11-24"]);
    set(24, 17, 31);
    assert.deepEqual(fire(EMPTY), ["wrapup:2026-11-24"]);
    set(24, 22, 0);
    assert.deepEqual(planner.dueNudges(EMPTY), [], "quiet hours");
    set(28, 10, 0);
    assert.deepEqual(fire(EMPTY), [], "Saturday");
    set(30, 9, 30);
    planner.setMuted(day(30), true);
    assert.deepEqual(planner.dueNudges(EMPTY), [], "muted for the day");
  });
});

test("a nudge missed while the hub was down fires once on its return that day; one whose window passed never does", () => {
  withPlanner(({ planner, set, fire }) => {
    set(24, 8, 0);
    planner.add(day(24), "Untouched");
    set(24, 15, 0); // the hub was down since 8:00
    const due = planner.dueNudges(EMPTY);
    assert.deepEqual(due.map((n) => [n.key, !!n.skip]), [["plan:2026-11-24", true], ["checkin:2026-11-24", false]]);
    assert.deepEqual(fire(EMPTY), ["checkin:2026-11-24"]);
    assert.deepEqual(fire(EMPTY), []);

    set(25, 8, 0);
    planner.add(day(25), "Another");
    set(25, 18, 0); // down until after the check-in window closed
    assert.deepEqual(fire(EMPTY), ["wrapup:2026-11-25"]);
    set(26, 9, 30);
    assert.ok(!fire(EMPTY).some((k) => k.startsWith("wrapup:2026-11-25")), "yesterday's wrap-up isn't sent late");
  });
});

test("the check-in names only priorities nobody has touched", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const edited = planner.add(day(24), "Edited later");
    planner.add(day(24), "Left alone");
    planner.add(day(24), "An agent is on it", { links: [{ agent_key: "a1" }] });
    set(24, 11, 0);
    planner.update(edited.id, { text: "Edited later, reworded" });
    set(24, 14, 5);
    const n = planner.dueNudges(model({ agents: [agent("a1", "Agent One", { status: "working" })] })).find((x) => x.kind === "checkin");
    assert.equal(n.body, "1 priority hasn't moved yet: Left alone");
  });
});

test("a linked agent that needs you nudges once per request, with a link to it in the review queue", () => {
  withPlanner(({ planner, set, fire }) => {
    set(24, 9, 0);
    planner.add(day(24), "Ship it", { links: [{ agent_key: "a1" }] });
    const item = (id, text) => ({ id, type: "question", agentKey: "a1", taskId: "s1", cardId: "s1", text, since: null });
    const m = (items) => model({ agents: [agent("a1", "Agent One", { status: "needs" }), agent("a2", "Not linked", { status: "needs" })], items: [...items, { ...item("s2#q", "Other"), agentKey: "a2", taskId: "s2", cardId: "s2" }] });
    set(24, 10, 0);
    const first = planner.dueNudges(m([item("s1#r1", "Which branch?")])).find((n) => n.kind === "need");
    assert.deepEqual([first.key, first.title, first.link], ["need:s1#r1", "Agent One needs you", "#/review/s1%23r1"]);
    assert.match(first.body, /“Ship it”: Which branch\?/);
    assert.deepEqual(fire(m([item("s1#r1", "Which branch?")])).filter((k) => k.startsWith("need:")), ["need:s1#r1"], "the unlinked agent's question doesn't nudge");
    assert.deepEqual(fire(m([item("s1#r1", "Which branch?")])).filter((k) => k.startsWith("need:")), [], "once per request");
    assert.deepEqual(fire(m([item("s1#r2", "And the PR title?")])).filter((k) => k.startsWith("need:")), ["need:s1#r2"]);
  });
});

test("the weekly review nudges on its day from its time, until it's accepted", () => {
  withPlanner(({ planner, set, fire }) => {
    set(27, 15, 59);
    assert.ok(!fire(EMPTY).some((k) => k.startsWith("weekly:")));
    set(27, 16, 0);
    assert.ok(fire(EMPTY).includes("weekly:2026-11-23"));
    assert.ok(!fire(EMPTY).includes("weekly:2026-11-23"), "once");
    planner.acceptReview("2026-11-30", { markdown: "Done early", goals: ["A"] });
    set(4 + 30, 16, 30); // Friday December 4th
    assert.ok(!fire(EMPTY).some((k) => k.startsWith("weekly:")), "an accepted review doesn't nudge");
  });
});

test("pushing on a Friday lands on Monday, where it waits as a carry-over; keeping it counts a slip", () => {
  withPlanner(({ planner, set }) => {
    assert.equal(pushTarget(day(24), "next_week"), day(30));
    set(27, 10, 0);
    const p = planner.add(day(27), "Q1 doc");
    const open = planner.add(day(27), "Left open");
    assert.equal(planner.push(p.id, "tomorrow").pushedTo, day(30));
    set(30, 9, 0);
    assert.deepEqual(planner.carryovers(day(30)).map((c) => c.text), ["Q1 doc", "Left open"]);
    const copy = planner.keep(p.id, day(30));
    assert.deepEqual([copy.day, copy.slips, copy.carriedFrom, copy.originId, copy.status], [day(30), 1, p.id, p.id, "open"]);
    planner.discard(open.id, day(30));
    assert.deepEqual(planner.carryovers(day(30)), []);
    assert.equal(planner.get(open.id).status, "dropped");
    assert.throws(() => planner.reopen(p.id), /carried over/, "the original is settled; the copy is the one to change");
  });
});

test("finishing the day moves what's open or flagged on as decided, tomorrow by default", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const [a, b, c, d, e] = ["A", "B", "C", "D", "E"].map((t) => planner.add(day(24), t));
    planner.update(d.id, { done: true });
    planner.cantDo(e.id, "someone_else", "Waiting on approvers", "flag");
    set(24, 17, 40);
    const moved = planner.finish(day(24), [{ id: b.id, to: "next_week" }, { id: c.id, to: "drop" }]);
    assert.deepEqual(moved, { tomorrow: 2, next_week: 1, drop: 1 });
    const row = (x) => planner.get(x.id);
    assert.deepEqual([a, b, c, d, e].map((x) => [row(x).status, row(x).pushedTo]),
      [["pushed", day(25)], ["pushed", day(30)], ["dropped", null], ["done", null], ["pushed", day(25)]]);
    assert.equal(row(e).cant.reason, "someone_else", "the reason stays with it");
    assert.equal(planner.view(EMPTY).phase, "finished");
  });
});

test("what's due from the curator: matches until it has looked (again after an edit), the diary from wrap-up, the weekly review until drafted", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const p = planner.add(day(24), "Ship it");
    planner.add(day(24), "Mine", { mine: true });
    assert.deepEqual(planner.due(EMPTY).matches, [p.id]);
    set(24, 9, 5);
    planner.setSuggestions(p.id, []);
    assert.deepEqual(planner.due(EMPTY).matches, []);
    set(24, 9, 10);
    planner.update(p.id, { text: "Ship it today" });
    assert.deepEqual(planner.due(EMPTY).matches, [p.id], "reworded, so it's matched again");

    assert.equal(planner.due(EMPTY).diary, null);
    set(24, 17, 31);
    assert.equal(planner.due(EMPTY).diary, day(24));
    planner.saveDiaryDraft(day(24), "Draft");
    assert.equal(planner.due(EMPTY).diary, null);
    set(24, 17, 50);
    planner.update(p.id, { done: true });
    assert.equal(planner.due(EMPTY).diary, day(24), "the day changed after the draft");
    planner.saveDiary(day(24), "My own words");
    assert.equal(planner.due(EMPTY).diary, null, "you wrote your own");

    set(27, 16, 1);
    assert.equal(planner.due(EMPTY).weekly_review, "2026-11-23");
    planner.saveReviewDraft("2026-11-23", { markdown: "Draft", goals: ["A"] });
    assert.equal(planner.due(EMPTY).weekly_review, null);
  });
});

test("the diary draft lists priorities with reasons, finished agent work with its PRs, and the sessions you prompted", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const done = planner.add(day(24), "Ship billing", { links: [{ agent_key: "a1" }] });
    const pushed = planner.add(day(24), "Q1 doc");
    planner.update(done.id, { done: true });
    planner.cantDo(pushed.id, "no_time", "meetings", "tomorrow");
    const today = new Date(at(24, 12)).toISOString();
    const m = model({
      agents: [agent("a1", "Invoice reports")],
      tasks: [
        card("s1", "a1", "Dashboard v2", { column: "review", result: { at: today, preview: "Shipped the dashboard.", prs: [{ url: "https://github.com/o/r/pull/7" }] } }),
        card("s2", "a1", "Export fix", { column: "working", result: { at: today, preview: "Interim note", prs: [] }, promptedAt: today }),
      ],
    });
    const md = planner.view(m).diary.markdown;
    assert.match(md, /- \[x\] Ship billing \(with Invoice reports\)/);
    assert.match(md, /- Q1 doc: couldn't do it today \(no time: meetings\), moved to tomorrow/);
    assert.match(md, /\*\*Invoice reports\*\* · Dashboard v2: Shipped the dashboard\. \(\[r#7\]\(https:\/\/github\.com\/o\/r\/pull\/7\)\)/);
    assert.doesNotMatch(md, /Interim note/, "a working session's latest message isn't a result");
    assert.match(md, /### Sessions you prompted\n- \*\*Invoice reports\*\*: Export fix/);
    assert.match(md, /### Blockers\n- Q1 doc: no time: meetings/);
  });
});

test("the week counts each item once across carry-overs: what slipped twice, how many days it couldn't be done", () => {
  withPlanner(({ planner, set }) => {
    set(23, 9, 0);
    const doc = planner.add(day(23), "Q1 doc");
    planner.update(planner.add(day(23), "Quick win").id, { done: true });
    planner.cantDo(doc.id, "no_time", null, "tomorrow");
    set(24, 9, 0);
    const tue = planner.keep(doc.id, day(24));
    planner.cantDo(tue.id, "no_time", "meetings", "tomorrow");
    set(25, 9, 0);
    const wed = planner.keep(tue.id, day(25));
    planner.update(wed.id, { done: true });
    const w = planner.weekView("2026-11-23", EMPTY);
    assert.deepEqual(w.stats, { planned: 2, done: 2, pct: 100, slipped: 1, blocked: 1 });
    assert.deepEqual(w.slipped, [{ text: "Q1 doc", slips: 2, status: "done" }]);
    assert.deepEqual([w.blocked[0].days, w.blocked[0].note], [2, "meetings"]);
    assert.deepEqual(w.days.map((d) => `${d.label} ${d.done}/${d.planned}`), ["Mon 1/2", "Tue 0/1", "Wed 1/1", "Thu 0/0", "Fri 0/0"]);
  });
});

test("the hub's own suggestions: an agent by its name, a lone session by its title, never a weak second match", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    planner.add(day(24), "Ship the Sales Insights dashboard v2");
    planner.add(day(24), "Fix the sales totals export");
    planner.add(day(24), "Sales Insights notes", { mine: true });
    const m = model({
      agents: [agent("sales", "Sales Insights"), agent("hub", "Group progress dashboard"), agent("other", "Other sessions", { kind: "other" })],
      tasks: [card("s1", "other", "Sales totals export"), card("s2", "sales", "Sales Insights")],
    });
    const [ship, fix, mine] = planner.view(m).priorities;
    assert.deepEqual(ship.suggestions.map((s) => s.key), ["agent:sales"], "one per agent, and “dashboard” alone isn't enough");
    assert.deepEqual(fix.suggestions.map((s) => [s.key, s.reason]), [["task:s1", "Mentions “sales” and “totals”"]]);
    assert.deepEqual(mine.suggestions, [], "nothing to suggest for your own work");
  });
});
