import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, SCHEMA_VERSION } from "../hub/store.mjs";
import { Planner, pushTarget, cleanDayBlock, withoutLeftOut, diaryMarkdown, indexModel } from "../hub/planner.mjs";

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
    assert.deepEqual(w.stats, { planned: 2, done: 2, pct: 100, likely: 0, shipped: 0, merged: 0, opened: 0, waiting: 0, slipped: 1, blocked: 1 });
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

// ---------- Atlas (0.5) ----------

const item = (title, extra = {}) => ({ id: null, title, why: null, owner: null, agentKeys: [], taskIds: [], newAgentName: null, ...extra });

test("Atlas's morning draft is applied at once; the user's wording, removals and order survive its next revision", () => {
  withPlanner(({ planner, set }) => {
    set(24, 8, 0);
    const r1 = planner.saveDraft(day(24), { summary: "A writing day", items: [item("Write the Q1 doc", { why: "Due Friday", owner: "you" }), item("Ship billing", { owner: "a1" }), item("Read the digest")] }, { base: 0 });
    assert.deepEqual([r1.rev, r1.state, r1.kind], [1, "applied", "draft"]);
    let rows = planner.list(day(24));
    assert.deepEqual(rows.map((r) => [r.text, r.origin, r.mine, r.why]), [["Write the Q1 doc", "atlas", true, "Due Friday"], ["Ship billing", "atlas", false, null], ["Read the digest", "atlas", false, null]]);
    assert.deepEqual(rows[1].suggestions.map((s) => [s.key, s.source]), [["agent:a1", "atlas"]], "an agent is only suggested: linking takes the user's click");
    assert.equal(planner.due(EMPTY).plan, null, "drafted");

    set(24, 8, 30);
    const [doc, billing, digest] = rows;
    planner.update(doc.id, { text: "Write the Q1 planning doc" });
    planner.remove(digest.id);
    planner.add(day(24), "Call the bank");
    assert.throws(() => planner.saveDraft(day(24), { items: [] }, { base: 0 }), /at revision 1/, "a draft against an old revision is a conflict");
    planner.saveDraft(day(24), {
      changes: "Billing first",
      items: [item("Ship billing", { id: billing.id }), item("Write the Q1 doc (outline only)", { id: doc.id }), item("Read the digest"), item("Prep the 1:1")],
    }, { base: 1 });
    rows = planner.list(day(24));
    assert.deepEqual(rows.map((r) => r.text), ["Ship billing", "Write the Q1 planning doc", "Prep the 1:1", "Call the bank"],
      "Atlas's order, the user's wording, no digest (the user removed it), and the user's own item kept");
    assert.equal(planner.planView(day(24)).proposed, true);
  });
});

test("a revision answering the user's direction applies at once and can be undone; one Atlas offers unasked after the day started waits", () => {
  withPlanner(({ planner, set }) => {
    set(24, 8, 0);
    planner.saveDraft(day(24), { items: [item("A"), item("B")] }, { base: 0 });
    set(24, 9, 0);
    planner.start(day(24));
    planner.addDirection(day(24), { id: "d1", text: "Drop B, add C" });
    set(24, 9, 5);
    const r2 = planner.saveDraft(day(24), { changes: "Swapped B for C", items: [item("A", { id: planner.list(day(24))[0].id }), item("C")] }, { base: 1, inReplyTo: "d1" });
    assert.deepEqual([r2.state, r2.kind], ["applied", "reply"]);
    assert.deepEqual(planner.list(day(24)).map((r) => r.text), ["A", "C"]);
    assert.deepEqual(planner.directionsView(day(24)).map((d) => [d.id, d.status, d.appliedRevision]), [["d1", "applied", 2]]);
    assert.deepEqual(planner.planView(day(24)).last, { rev: 2, at: new Date(at(24, 9, 5)).toISOString(), kind: "reply", changes: "Swapped B for C", inReplyTo: "d1", basis: "prompt" });

    planner.undo(day(24), 2);
    assert.deepEqual(planner.list(day(24)).map((r) => r.text), ["A", "B"], "back to revision 1");
    assert.equal(planner.currentRevision(day(24)), 1);

    set(24, 13, 30);
    const r3 = planner.saveDraft(day(24), { changes: "Afternoon: C instead of B", items: [item("C")] }, { base: 1, kind: "midday" });
    assert.deepEqual([r3.state, planner.list(day(24)).map((r) => r.text)], ["pending", ["A", "B"]], "nothing changes until the user applies it");
    planner.applyPending(day(24), r3.rev);
    assert.deepEqual(planner.list(day(24)).map((r) => r.text), ["C"]);
  });
});

test("a draft can carry an earlier day's item in; undoing it puts the item back with the carry-overs", () => {
  withPlanner(({ planner, set }) => {
    set(23, 10, 0);
    const old = planner.add(day(23), "Q1 doc");
    set(24, 8, 0);
    planner.saveDraft(day(24), { items: [item("Q1 doc, second try", { id: old.id })] }, { base: 0 });
    const [copy] = planner.list(day(24));
    assert.deepEqual([copy.text, copy.slips, copy.carriedFrom], ["Q1 doc, second try", 1, old.id]);
    assert.deepEqual(planner.carryovers(day(24)), []);
    planner.undo(day(24), 1);
    assert.deepEqual([planner.list(day(24)).length, planner.carryovers(day(24)).map((c) => c.id)], [0, [old.id]]);
  });
});

test("your wording sticks across days (0.18.1): what you reworded or made yours stays so when the hub, Atlas or you carry it on, and Atlas's revisions leave it alone; it still ages into the Backlog", () => {
  withPlanner(({ planner, set }) => {
    const look = (d) => planner.list(day(d)).map((r) => [r.text, r.origin, r.mine, [...r.userSet], [...r.inherited]]);
    // Monday: Atlas's plan; the user rewords one item and makes the other theirs.
    set(23, 8, 0);
    planner.saveDraft(day(23), { items: [item("Write the Q1 doc", { owner: "a1" }), item("Ship billing", { owner: "a1" })] }, { base: 0 });
    const [doc, billing] = planner.list(day(23));
    set(23, 8, 30);
    planner.update(doc.id, { text: "Q1 doc: just the outline" });
    planner.update(billing.id, { mine: true });

    // Tuesday: the hub carries both in with what the user set. They're still its untouched picks, so Atlas's late
    // first draft replaces its plan, but can't reword one or take the other off the user.
    set(24, 9, 0);
    assert.deepEqual(planner.tick(EMPTY).fallback, { rev: 1, picks: 2 });
    assert.deepEqual(look(24), [["Q1 doc: just the outline", "hub", false, [], ["text"]], ["Ship billing", "hub", true, [], ["mine"]]]);
    assert.deepEqual(planner.context(EMPTY).today.priorities.map((p) => p.user_set), [["text"], ["mine"]], "Atlas is told to leave them alone");
    const [docTue, billingTue] = planner.list(day(24));
    set(24, 10, 30);
    const r2 = planner.saveDraft(day(24), { items: [item("Write the Q1 doc", { id: docTue.id, owner: "a1" }), item("Ship billing", { id: billingTue.id, owner: "a1" })] }, { base: 1 });
    assert.deepEqual([r2.state, r2.basis], ["applied", "replaces"]);
    assert.deepEqual(look(24).map((x) => x.slice(0, 3)), [["Q1 doc: just the outline", "hub", false], ["Ship billing", "hub", true]]);
    // A revision may still withdraw a pick it no longer lists, and its undo brings the pick back as it was.
    set(24, 10, 45);
    const r3 = planner.saveDraft(day(24), { changes: "Just the doc", items: [item("Write the Q1 doc", { id: docTue.id })] }, { base: 2, promptAt: at(24, 10, 40) });
    assert.deepEqual([r3.state, look(24).map((x) => x[0]), planner.carryovers(day(24)).map((c) => [c.text, c.mine])],
      ["applied", ["Q1 doc: just the outline"], [["Ship billing", true]]]);
    planner.undo(day(24), 3);
    assert.deepEqual(look(24), [["Q1 doc: just the outline", "hub", false, [], ["text"]], ["Ship billing", "hub", true, [], ["mine"]]]);

    // Wednesday: Atlas carries the doc in under its own title, and the user keeps the other: both stay as the user set them.
    set(25, 8, 0);
    planner.saveDraft(day(25), { items: [item("Write the Q1 doc", { id: docTue.id, owner: "a1" })] }, { base: 0 });
    planner.keep(billingTue.id, day(25));
    assert.deepEqual(look(25), [["Q1 doc: just the outline", "atlas", false, [], ["text"]], ["Ship billing", "you", true, [], ["mine"]]]);

    // Nobody touched the doc since Monday, so after the hub carries it on Thursday it folds into the Backlog, worded as
    // the user left it; the one they kept on Wednesday still waits.
    set(26, 9, 0);
    planner.tick(EMPTY);
    set(27, 8, 0);
    assert.deepEqual(planner.backlog(day(27)).map((r) => [r.text, r.day, [...r.inherited]]), [["Q1 doc: just the outline", day(26), ["text"]]]);
    assert.deepEqual(planner.carryovers(day(27)).map((r) => [r.text, r.mine, [...r.inherited]]), [["Ship billing", true, ["mine"]]]);
  });
});

test("Atlas's schedule: weekday jobs in their windows, curation only after changes, nothing at night, and a passed window is skipped", () => {
  withPlanner(({ planner, set }) => {
    const due = (ctx = {}) => planner.dueTriggers(ctx).map((t) => (t.skip ? `skip ${t.key}` : t.key));
    const record = (ctx = {}) => {
      for (const t of planner.dueTriggers(ctx)) planner.recordTrigger(t, t.skip ? "skipped" : "sent");
    };
    set(24, 7, 30);
    assert.deepEqual(due(), []);
    set(24, 8, 0);
    assert.deepEqual(due(), ["plan:2026-11-24"]);
    record();
    assert.deepEqual(due(), [], "once");
    assert.deepEqual(due({ overlayAt: 1, activityAt: 2 }), ["curate:2026-11-24:08:00"], "sessions changed since the overlay");
    assert.deepEqual(due({ overlayAt: 2, activityAt: 1 }), [], "nothing changed");
    set(24, 8, 45);
    record({ overlayAt: 1, activityAt: 2 });
    assert.deepEqual(due({ overlayAt: 1, activityAt: 2 }), [], "one curation per slot");
    set(24, 9, 0);
    assert.deepEqual(due({ overlayAt: 1, activityAt: 2 }), ["curate:2026-11-24:09:00"]);

    planner.add(day(24), "Open item");
    planner.start(day(24));
    set(24, 13, 30);
    assert.deepEqual(due(), ["midday:2026-11-24"], "half an hour before the check-in");
    set(24, 17, 0);
    assert.deepEqual(due(), ["skip midday:2026-11-24", "diary:2026-11-24"], "the midday window passed; the diary is due before the wrap-up");
    set(24, 21, 30);
    assert.deepEqual(due(), [], "never at night");
    set(28, 10, 0);
    assert.deepEqual(due({ overlayAt: 1, activityAt: 2 }), [], "weekend");
    set(27, 15, 30);
    assert.ok(due().includes("weekly:2026-11-23"), "the weekly review half an hour before its time");
    planner.setSettings({ atlas_triggers: false });
    assert.deepEqual(due(), [], "turned off");
  });
});

test("a job Atlas couldn't take stays due while its window is open and goes out once; after the window it stays missed", () => {
  withPlanner(({ planner, set }) => {
    const due = () => planner.dueTriggers().filter((t) => !t.wait).map((t) => `${t.skip ? "skip " : ""}${t.key}${t.retry ? " (retry)" : ""}`);
    set(24, 8, 0);
    const [plan] = planner.dueTriggers();
    planner.recordTrigger(plan, "missed", "Atlas isn't running");
    set(24, 8, 40);
    assert.deepEqual(due(), ["plan:2026-11-24 (retry)"], "Atlas came back inside the window");
    planner.recordTrigger(plan, "sent", null, "m-1");
    planner.recordTrigger(plan, "missed", "too late");
    assert.deepEqual([planner.trigger(plan.key).status, planner.trigger(plan.key).messageId], ["sent", "m-1"], "sent is final");
    assert.deepEqual(due(), [], "one plan job a day");
    planner.reopenTrigger(plan.key, "Atlas didn't pick up the message in time");
    assert.deepEqual(due(), ["plan:2026-11-24 (retry)"], "a message that never reached Atlas can go out again");

    set(25, 8, 0);
    planner.recordTrigger(planner.dueTriggers()[0], "missed", "Atlas isn't running");
    set(25, 13, 30);
    assert.deepEqual(due(), [], "the window closed while Atlas was away: nothing late, and no skip over the miss");
    assert.deepEqual([planner.trigger("plan:2026-11-25").status, planner.trigger("plan:2026-11-25").reason], ["missed", "Atlas isn't running"]);
  });
});

test("due.plan and due.midday follow their jobs' windows, so a later turn doesn't draft a morning plan", () => {
  withPlanner(({ planner, set }) => {
    set(24, 7, 59);
    assert.equal(planner.due(EMPTY).plan, null);
    set(24, 8, 0);
    assert.equal(planner.due(EMPTY).plan, day(24));
    set(24, 13, 29);
    planner.recordTrigger({ key: "plan:2026-11-24", kind: "plan", day: day(24) }, "sent", null, "m-1");
    set(24, 14, 0);
    assert.equal(planner.due(EMPTY).plan, day(24), "sent just before the window closed: still due while Atlas works on it");
    set(24, 14, 30);
    assert.equal(planner.due(EMPTY).plan, null);
    set(24, 17, 0);
    assert.deepEqual([planner.due(EMPTY).plan, planner.view(EMPTY).evening], [null, true], "the diary turn sees no plan job");
    set(25, 9, 0);
    planner.add(day(25), "Open item");
    planner.start(day(25));
    set(25, 13, 30);
    assert.equal(planner.due(EMPTY).midday, day(25));
    set(25, 15, 0);
    assert.equal(planner.due(EMPTY).midday, null, "an hour after the check-in");
    set(28, 9, 0);
    assert.equal(planner.due(EMPTY).plan, null, "weekend");
  });
});

test("the 9:00 nudge names the top three and what their agents are doing, and who planned the day", () => {
  withPlanner(({ planner, set }) => {
    set(24, 8, 0);
    planner.saveDraft(day(24), { items: [item("A"), item("B", { owner: "you" })] }, { base: 0 });
    planner.add(day(24), "C", { links: [{ agent_key: "a1" }] });
    planner.add(day(24), "D");
    set(24, 9, 1);
    const n = planner.dueNudges(model({ agents: [agent("a1", "Agent One", { status: "working" })] })).find((x) => x.kind === "plan");
    assert.deepEqual([n.title, n.body], ["Your top 3 for today, planned by Atlas", "1. A\n2. B (you)\n3. C (Agent One: working)"]);
    set(24, 14, 0);
    assert.equal(planner.dueNudges(EMPTY).find((x) => x.kind === "plan")?.skip, true, "a top three after the check-in would be stale");
  });
});

test("an item Atlas suggests deferring stays on the list until the user moves it", () => {
  withPlanner(({ planner, set }) => {
    set(24, 8, 0);
    planner.saveDraft(day(24), { items: [item("A"), item("B")] }, { base: 0 });
    const [a, b] = planner.list(day(24));
    planner.saveDraft(day(24), { changes: "B can wait", items: [item("A", { id: a.id })], deferrals: [{ priorityId: b.id, to: "tomorrow", reason: "Busy day" }] }, { base: 1 });
    assert.deepEqual(planner.list(day(24)).map((r) => r.text), ["A", "B"]);
    assert.deepEqual(planner.planView(day(24)).deferrals.map((d) => [d.text, d.toDate, d.reason]), [["B", day(25), "Busy day"]]);
    planner.push(b.id, day(25));
    assert.deepEqual(planner.planView(day(24)).deferrals, [], "handled once it's moved");
  });
});
test("the meetings you leave out never make your day: any title containing one of your words, in any case; none by default", () => {
  withPlanner(({ planner, set }) => {
    set(24, 8, 0);
    const meetings = [
      { start: "09:00", end: "09:30", title: "Team sync" },
      { start: "10:00", title: "Wombat Hours with platform" },
      { start: "11:00", title: "WOMBAT HOUR: billing" },
      { start: "12:00", title: "Quokka standup" },
    ];
    planner.setDayBlock(day(24), { meetings });
    assert.equal(planner.dayInfo(day(24)).dayBlock.meetings.length, 4, "none by default");
    assert.throws(() => planner.setSettings({ leave_out_meetings: "Wombat Hour" }), /list/);
    assert.deepEqual(planner.setSettings({ leave_out_meetings: [" wombat  hour ", "Wombat Hour", "", "quokka"] }).leave_out_meetings, ["wombat hour", "quokka"]);
    assert.deepEqual(planner.dayInfo(day(24)).dayBlock.meetings.map((m) => m.title), ["Team sync"]);
    // The block is kept as Atlas sent it: other changes to the day don't drop the meetings for good.
    planner.setMuted(day(24), true);
    planner.setSettings({ leave_out_meetings: [] });
    assert.equal(planner.dayInfo(day(24)).dayBlock.meetings.length, 4);
    assert.equal(withoutLeftOut({ meetings: [{ start: "10:00", title: "Quokka" }] }, ["quokka"]), null, "nothing else in the block");
  });
});

// ---------- the day runs itself (0.8) ----------

const waitingOn = (key, name) => model({
  agents: [agent(key, name, { status: "needs" })],
  items: [{ id: "s1#q1", type: "question", agentKey: key, taskId: "s1", cardId: "s1", text: "Which branch?", since: null }],
});

test("Atlas offline: at plan_at the hub plans up to 5 leftovers (what waits on you, slips, age); yours and your agents' aren't capped, and the day runs without a click", () => {
  withPlanner(({ planner, set }) => {
    set(20, 10); // Friday the 20th
    const old = planner.add(day(20), "Old report");
    set(23, 10);
    planner.keep(old.id, day(23));
    for (const t of ["B", "C", "D", "E", "F"]) planner.add(day(23), t);
    planner.add(day(23), "G for Agent One", { links: [{ agent_key: "a1" }] });
    set(24, 8, 0);
    planner.add(day(24), "Added by an agent", { origin: "agent" });
    planner.add(day(24), "Mine today");
    const m = waitingOn("a1", "Agent One");
    set(24, 8, 59);
    assert.deepEqual([planner.tick(m).fallback, planner.dayInfo(day(24)).startedAt], [null, null], "nothing before plan_at");
    set(24, 9, 0);
    assert.deepEqual(planner.tick(m).fallback, { rev: 1, picks: 5 });
    assert.deepEqual(planner.list(day(24)).map((r) => r.text), ["Mine today", "G for Agent One", "Old report", "B", "C", "D", "Added by an agent"],
      "your item, then the picks (an agent waiting on you, the slipped one, then the oldest), then your agent's; nothing of theirs or yours is capped");
    assert.deepEqual(planner.carryovers(day(24)).map((c) => c.text), ["E", "F"], "the rest wait as leftovers");
    const v = planner.view(m);
    assert.deepEqual([v.plan.source, v.plan.fallback.picks, v.plan.fallback.replaceable, v.stage.current, v.stage.startedBy, v.startedAt],
      ["hub", 5, true, "work", "clock", new Date(at(24, 9, 0)).toISOString()]);
    assert.equal(planner.tick(m).fallback, null, "once a day");
    const n = planner.dueNudges(m).find((x) => x.kind === "plan");
    assert.deepEqual([n.title, n.body], ["Your top 3 for today, planned by the hub", "1. Mine today\n2. G for Agent One (Agent One: needs you)\n3. Old report"]);
    // Midday, wrap-up and the diary come due though nobody started the day.
    set(24, 13, 30);
    assert.ok(planner.dueTriggers().some((t) => t.key === "midday:2026-11-24" && !t.wait && !t.skip));
    set(24, 17, 0);
    assert.ok(planner.dueTriggers().some((t) => t.key === "diary:2026-11-24" && !t.wait && !t.skip));
    set(24, 17, 30);
    assert.ok(planner.dueNudges(m).some((x) => x.kind === "wrapup" && !x.skip));
  });
});

test("a late first draft from Atlas replaces the hub's untouched fallback; once you've touched or kept it, Atlas's draft waits", () => {
  withPlanner(({ planner, set }) => {
    set(23, 10);
    for (const t of ["A", "B", "C"]) planner.add(day(23), t);
    set(24, 9, 0);
    planner.tick(EMPTY);
    const rows = planner.list(day(24));
    assert.deepEqual(rows.map((r) => [r.text, r.origin]), [["A", "hub"], ["B", "hub"], ["C", "hub"]]);
    assert.equal(planner.due(EMPTY).plan, day(24), "Atlas's plan job still waits for its own draft");
    set(24, 10, 30);
    const r = planner.saveDraft(day(24), { items: [item("B, first", { id: rows[1].id }), item("Write the doc")] }, { base: 1 });
    assert.deepEqual([r.state, r.kind, r.basis], ["applied", "draft", "replaces"]);
    assert.deepEqual(planner.list(day(24)).map((x) => x.text), ["B, first", "Write the doc"], "Atlas's plan in its order; the hub's other picks are withdrawn");
    assert.deepEqual(planner.carryovers(day(24)).map((x) => [x.text, x.status, x.pushedTo]), [["A", "open", null], ["C", "open", null]], "back with the leftovers, as they were");
    assert.deepEqual([planner.planView(day(24)).source, planner.due(EMPTY).plan], ["atlas", null]);

    // The next day you reword one of the hub's picks first: Atlas's late draft then waits for your Apply.
    set(25, 9, 0);
    planner.tick(EMPTY);
    const first = planner.list(day(25))[0];
    planner.update(first.id, { text: "Reworded by you" });
    set(25, 10, 30);
    const late = planner.saveDraft(day(25), { items: [item("Something else")] }, { base: 1 });
    assert.deepEqual([late.state, late.basis, planner.list(day(25))[0].text], ["pending", null, "Reworded by you"]);

    // And on the day after, Keep this plan makes the hub's plan yours.
    set(26, 9, 0);
    planner.tick(EMPTY);
    planner.start(day(26));
    set(26, 10, 30);
    assert.equal(planner.saveDraft(day(26), { items: [item("Anything")] }, { base: 1 }).state, "pending");
    assert.deepEqual([planner.dayInfo(day(26)).startedBy, !!planner.dayInfo(day(26)).confirmedAt], ["clock", true]);
  });
});

test("D7: only Atlas's first revision within 30 minutes of your own message applies at once; others wait for Apply", () => {
  withPlanner(({ planner, set }) => {
    set(24, 8, 0);
    assert.equal(planner.saveDraft(day(24), { items: [item("A"), item("B")] }, { base: 0 }).basis, "early", "before the day starts");
    set(24, 10, 0);
    const asked = at(24, 9, 45);
    const first = planner.saveDraft(day(24), { changes: "C first", items: [item("C")] }, { base: 1, promptAt: asked });
    assert.deepEqual([first.state, first.kind, first.basis], ["applied", "chat", "prompt"]);
    set(24, 10, 5);
    assert.equal(planner.saveDraft(day(24), { changes: "And D", items: [item("D")] }, { base: 2, promptAt: asked }).state, "pending", "only the first after your message");
    set(24, 11, 0);
    assert.equal(planner.saveDraft(day(24), { changes: "E", items: [item("E")] }, { base: 2, promptAt: at(24, 10, 29) }).state, "pending", "31 minutes after your message");
    assert.equal(planner.saveDraft(day(24), { changes: "F", items: [item("F")] }, { base: 2 }).state, "pending", "nobody asked");
    set(24, 11, 10);
    assert.equal(planner.saveDraft(day(24), { changes: "G", items: [item("G")] }, { base: 2, promptAt: at(24, 11, 5) }).state, "applied", "a new message, and the first since");
    assert.deepEqual(planner.plans(day(24)).map((p) => `${p.rev} ${p.state}`), ["1 applied", "2 applied", "3 superseded", "4 superseded", "5 superseded", "6 applied"]);
  });
});

test("Atlas's done and dropped marks are soft: labelled, undoable one by one or with their revision, never a delete", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const [a, b, c] = ["A", "B", "C"].map((t) => planner.add(day(24), t));
    set(24, 10, 0);
    const r = planner.saveDraft(day(24), { changes: "A is done, B dropped", items: [], marks: [{ priorityId: a.id, status: "done" }, { priorityId: b.id, status: "dropped" }] }, { base: 0, promptAt: at(24, 9, 50) });
    assert.equal(r.state, "applied");
    assert.deepEqual(planner.view(EMPTY).priorities.map((p) => [p.text, p.status, p.mark?.from ?? null]), [["A", "done", "chat"], ["B", "dropped", "chat"], ["C", "open", null]]);
    assert.equal(planner.list(day(24)).length, 3, "nothing deleted");
    planner.unmark(a.id);
    assert.deepEqual([planner.get(a.id).status, planner.get(a.id).mark], ["open", null]);
    planner.undo(day(24), r.rev);
    assert.equal(planner.get(b.id).status, "open", "undoing the revision takes its marks back");
    // A revision that waits carries its marks until you apply it; then they read as Atlas's, not your chat's.
    set(24, 11, 0);
    const later = planner.saveDraft(day(24), { changes: "C is done", items: [], marks: [{ priorityId: c.id, status: "done" }] }, { base: 0 });
    assert.deepEqual([later.state, planner.get(c.id).status, planner.planView(day(24)).pending.marks], ["pending", "open", 1]);
    planner.applyPending(day(24), later.rev);
    assert.deepEqual([planner.get(c.id).status, planner.get(c.id).mark.from], ["done", "atlas"]);
    planner.update(c.id, { done: false });
    assert.equal(planner.get(c.id).mark, null, "your own change replaces the mark");
  });
});

test("Atlas's proposals you never touched don't carry over or count as planned; what it carried in from earlier still does", () => {
  withPlanner(({ planner, set }) => {
    set(23, 10);
    const old = planner.add(day(23), "Yours from Monday");
    set(24, 8, 0);
    planner.saveDraft(day(24), { items: [item("Atlas's idea"), item("Picked up", { id: old.id }), item("Taken up")] }, { base: 0 });
    planner.update(planner.list(day(24)).find((r) => r.text === "Taken up").id, { text: "Taken up, by you" });
    set(25, 9, 0);
    assert.deepEqual(planner.carryovers(day(25)).map((c) => c.text).sort(), ["Picked up", "Taken up, by you"]);
    assert.equal(planner.weekView("2026-11-23", EMPTY).stats.planned, 2, "the idea nobody took up isn't counted");
    const md = diaryMarkdown({ day: day(24), rows: planner.list(day(24)), idx: indexModel(EMPTY), today: day(25) });
    assert.doesNotMatch(md, /Atlas's idea/);
    assert.match(md, /- 1 suggestion nobody took up/);
  });
});

test("P1: leftovers nobody touched for 3 workdays fold into the Backlog however often the hub carries them; the weekly review clears it, nothing is deleted, and any can come back", () => {
  withPlanner(({ planner, set }) => {
    set(23, 10);
    planner.add(day(23), "Stale");
    planner.add(day(23), "Kept fresh");
    set(24, 9, 0);
    planner.tick(EMPTY);
    set(25, 9, 0);
    planner.tick(EMPTY);
    planner.update(planner.list(day(25)).find((r) => r.text === "Kept fresh").id, { text: "Kept fresh, edited" });
    set(26, 9, 0);
    planner.tick(EMPTY);
    assert.deepEqual(planner.list(day(26)).map((r) => r.text).sort(), ["Kept fresh, edited", "Stale"], "carried in by the hub each morning");
    set(27, 9, 0);
    planner.tick(EMPTY);
    assert.deepEqual(planner.list(day(27)).map((r) => r.text), ["Kept fresh, edited"], "touched on Wednesday, so it's still offered");
    assert.deepEqual(planner.backlog(day(27)).map((r) => [r.text, r.day]), [["Stale", day(26)]], "untouched since Monday: three workdays");
    assert.deepEqual(planner.view(EMPTY).backlog.count, 1);

    planner.acceptReview("2026-11-23", { markdown: "A week", goals: [] });
    assert.deepEqual([planner.backlog(day(27)).length, planner.carryovers(day(27)).length], [0, 0], "the review cleared it");
    const [cleared] = planner.weekView("2026-11-23", EMPTY).cleared;
    assert.equal(cleared.text, "Stale");
    assert.ok(planner.get(cleared.id), "nothing is deleted");
    planner.reopenReview("2026-11-23");
    assert.equal(planner.backlog(day(27)).length, 1, "reopening the review puts it back");
    planner.acceptReview("2026-11-23", { markdown: "A week", goals: [] });
    const back = planner.keep(cleared.id, day(27));
    assert.deepEqual([back.text, back.day, back.origin, planner.weekView("2026-11-23", EMPTY).cleared.length], ["Stale", day(27), "you", 0]);
  });
});

test("a day nobody finished closes itself at night, labelled, keeping the hub's diary as its record; one you reopened stays open", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const p = planner.add(day(24), "Ship it");
    set(24, 20, 59);
    assert.deepEqual(planner.closeDays(EMPTY), []);
    set(24, 21, 0);
    assert.deepEqual(planner.closeDays(EMPTY), [day(24)]);
    const info = planner.dayInfo(day(24));
    assert.deepEqual([info.finishedBy, info.finishedAt, planner.get(p.id).status], ["night", at(24, 21, 0), "open"], "nothing on the list moves");
    assert.match(info.recordMd, /- \[ \] Ship it: still open/);
    assert.deepEqual([planner.view(EMPTY).stage.current, planner.view(EMPTY).stage.finishedBy], ["diary", "night"]);
    planner.reopenDay(day(24));
    set(24, 21, 30);
    assert.deepEqual(planner.closeDays(EMPTY), [], "you reopened it: it stays open");
    // A night the hub was down: the day closes on its next tick, at that night's time.
    set(25, 9, 0);
    planner.add(day(25), "Another");
    set(26, 8, 0);
    assert.deepEqual([planner.closeDays(EMPTY), planner.dayInfo(day(25)).finishedAt], [[day(25)], at(25, 21, 0)]);
    set(26, 9, 0);
    planner.add(day(26), "Third");
    set(26, 17, 40);
    planner.finish(day(26));
    assert.deepEqual(planner.weekView("2026-11-23", EMPTY).days.filter((d) => d.closedBy).map((d) => [d.label, d.closedBy]), [["Wed", "night"], ["Thu", "you"]]);
  });
});

test("Atlas's jobs say why they wait, and a skipped one keeps the real reason; the plan job waits only for Atlas's own draft", () => {
  withPlanner(({ planner, set }) => {
    const record = () => {
      for (const t of planner.dueTriggers()) planner.recordTrigger(t, t.skip ? "skipped" : t.wait ? "waiting" : "missed", t.reason || (t.skip || t.wait ? null : "Atlas isn't running"));
    };
    const status = (key) => [planner.trigger(key)?.status, planner.trigger(key)?.reason];
    set(23, 10);
    planner.add(day(23), "Left over");
    set(24, 8, 0);
    record();
    set(24, 9, 0);
    planner.tick(EMPTY);
    assert.deepEqual(planner.dueTriggers().map((t) => `${t.key}${t.retry ? " (retry)" : ""}`), ["plan:2026-11-24 (retry)"], "the hub's fallback doesn't stop Atlas's plan job");
    planner.recordTrigger({ key: "plan:2026-11-24", kind: "plan", day: day(24) }, "sent", null, "m-1");
    planner.saveDraft(day(24), { items: [item("Left over", { id: planner.list(day(24))[0].id })] }, { base: 1 });
    planner.update(planner.list(day(24))[0].id, { done: true });
    set(24, 13, 30);
    record();
    assert.deepEqual(status("midday:2026-11-24"), ["waiting", "nothing open"]);
    set(24, 15, 0);
    record();
    assert.deepEqual(status("midday:2026-11-24"), ["skipped", "nothing open"], "the real reason, not just that its time passed");
    // The hub was down for the whole window: the skip says so.
    set(25, 9, 0);
    planner.add(day(25), "Open item");
    set(25, 15, 0);
    record();
    assert.match(status("midday:2026-11-25")[1], /never got a turn/);
  });
});

test("hub.db: an older database is backed up before its schema changes; a new or current one isn't", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-schema-"));
  try {
    const file = path.join(dir, "hub.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('marker', '"from before"');`);
    old.close();
    let store = new Store(file);
    new Planner(store);
    assert.equal(store.schema.from, 0);
    assert.ok(store.schema.backup && fs.existsSync(store.schema.backup), "a copy in backups/");
    const copy = new DatabaseSync(store.schema.backup, { readOnly: true });
    assert.deepEqual([copy.prepare("SELECT value FROM settings WHERE key = 'marker'").get().value, copy.prepare("PRAGMA user_version").get().user_version], ['"from before"', 0]);
    copy.close();
    assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
    store.close();
    store = new Store(file);
    assert.deepEqual([store.schema.from, store.schema.backup], [SCHEMA_VERSION, null], "already current");
    store.close();
    const fresh = new Store(path.join(dir, "fresh.db"));
    new Planner(fresh);
    assert.equal(fresh.schema.backup, null, "a new database has nothing to back up");
    fresh.close();
    assert.equal(fs.readdirSync(path.join(dir, "backups")).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a signed-in browser's visits are saved at most every 10 minutes, even in steady use, and one away too long is signed out", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-browsers-"));
  try {
    const file = path.join(dir, "hub.db");
    const DAY = 24 * 3600_000;
    const t0 = Date.parse("2026-11-24T09:00:00Z");
    const [a, b] = ["a".repeat(64), "b".repeat(64)];
    let store = new Store(file);
    store.addBrowser(a, "wombat", t0);
    store.addBrowser(b, "quokka", t0);
    for (let t = t0; t <= t0 + DAY; t += 5 * 60_000) store.browser(a, 90 * DAY, t);
    store.close();
    store = new Store(file);
    assert.ok(t0 + DAY - store.browsers.get(a).lastSeen <= 10 * 60_000, "kept while in use, not only after a gap");
    assert.equal(store.pruneBrowsers(90 * DAY, t0 + 90.5 * DAY), 1);
    store.close();
    store = new Store(file);
    assert.deepEqual([...store.browsers.keys()], [a], "the one away for 90 days is gone for good");
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a mark on a pick the revision doesn't list marks it, never withdraws it; carrying today's item into a later day moves it on, so Finish day still works", () => {
  withPlanner(({ planner, set }) => {
    set(23, 10);
    planner.add(day(23), "X report");
    planner.add(day(23), "Y doc");
    set(24, 9, 0);
    planner.tick(EMPTY);
    const [x, y] = planner.list(day(24));
    set(24, 10, 0);
    const r = planner.saveDraft(day(24), { changes: "X is done", items: [item("Y doc", { id: y.id })], marks: [{ priorityId: x.id, status: "done" }] }, { base: 1, promptAt: at(24, 9, 55) });
    assert.equal(r.state, "applied");
    assert.deepEqual([planner.get(x.id)?.status, planner.get(x.id)?.mark?.status], ["done", "done"], "marked, not deleted");
    assert.deepEqual(planner.carryovers(day(24)).map((c) => c.text), [], "and not back with the leftovers");

    // Monday evening Atlas plans Tuesday and carries one of Monday's open items into it.
    set(30, 9, 0);
    const a = planner.add(day(30), "A");
    const b = planner.add(day(30), "B");
    set(30, 18, 0);
    planner.saveDraft("2026-12-01", { items: [item("B, tomorrow", { id: b.id })] }, { base: 0 });
    assert.deepEqual([planner.get(b.id).status, planner.get(b.id).pushedTo], ["pushed", "2026-12-01"], "moved on, as when you keep it");
    assert.deepEqual(planner.finish(day(30)), { tomorrow: 1, next_week: 0, drop: 0 }, "only A was left to decide");
    assert.equal(planner.get(a.id).status, "pushed");
  });
});

test("history: a job is done once its draft lands, else it says why; items written just before Atlas's first revision are its plan, and a list made the evening before keeps its time", () => {
  withPlanner(({ planner, set }) => {
    const trigger = (key, kind, d, status, reason = null) => planner.recordTrigger({ key, kind, day: day(d) }, status, reason, status === "sent" ? `m-${key}` : null);
    // Tuesday: an older hub wrote Atlas's items a moment before stamping its revision.
    set(24, 8, 0);
    trigger("plan:2026-11-24", "plan", 24, "sent");
    const wombat = planner.add(day(24), "Wombat doc");
    set(24, 8, 1);
    planner.saveDraft(day(24), { items: [item("Wombat doc", { id: wombat.id })] }, { base: 0 });
    set(24, 11, 30);
    trigger("midday:2026-11-24", "midday", 24, "skipped", "the day hasn't started");
    set(24, 17, 0);
    trigger("diary:2026-11-24", "diary", 24, "sent");
    planner.saveDiaryDraft(day(24), "# Tuesday\n\nThe wombat doc went out.");
    // Wednesday's list was made Tuesday evening; Atlas wasn't running at 8.
    set(24, 21, 0);
    planner.add(day(25), "Quokka review");
    set(25, 8, 0);
    trigger("plan:2026-11-25", "plan", 25, "missed", "Atlas isn't running");
    // Friday: the weekly review's draft landed, and two curation passes went out (a missed one doesn't count).
    set(27, 10, 0);
    trigger("curate:2026-11-27:10:00", "curate", 27, "sent");
    set(27, 11, 0);
    trigger("curate:2026-11-27:11:00", "curate", 27, "missed", "Atlas isn't running");
    set(27, 12, 0);
    trigger("curate:2026-11-27:12:00", "curate", 27, "sent");
    set(27, 16, 30);
    trigger("weekly:2026-11-23", "weekly", 27, "sent");
    planner.saveReviewDraft("2026-11-23", { markdown: "# The week" });

    set(27, 18, 0);
    const h = Object.fromEntries(planner.history(4).map((d) => [d.date, d]));
    const iso = (d, hh, mm = 0) => new Date(at(d, hh, mm)).toISOString();
    assert.deepEqual(h[day(24)].plan, { at: iso(24, 8, 1), by: "atlas", onTime: true }, "not \"list\": its items came with the revision");
    assert.deepEqual(h[day(24)].jobs, {
      plan: { status: "sent", reason: null, at: iso(24, 8), done: true },
      midday: { status: "skipped", reason: "the day hasn't started", at: iso(24, 11, 30), done: false },
      diary: { status: "sent", reason: null, at: iso(24, 17), done: true },
      weekly: null,
    });
    assert.deepEqual([h[day(25)].plan, h[day(25)].jobs.plan.done, h[day(25)].jobs.plan.reason],
      [{ at: iso(24, 21), by: "list", onTime: true }, false, "Atlas isn't running"]);
    assert.equal(h[day(26)].jobs.plan, null, "no job, no draft: nothing to show");
    assert.deepEqual([h[day(27)].jobs.weekly.done, h[day(26)].jobs.weekly], [true, null], "the weekly review only on its day");
    assert.deepEqual(planner.curation(day(27)), { today: 2, lastAt: iso(27, 12) });
  });
});

// ---------- B5: done from evidence, and a retro that helps ----------

const isoAt = (d, hh, mm = 0) => new Date(at(d, hh, mm)).toISOString();
const pr = (n, state, extra = {}) => ({ url: `https://git.example.com/team/hub/pull/${n}`, repo: "team/hub", number: n, state, mergedAt: null, openedAt: null, ...extra });

test("looks done (D8): a linked session's merged PR, or a finished result you opened, after it was planned; a closed PR asks to drop it; never a name match", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const merged = planner.add(day(24), "Ship the wombat export");
    const opened = planner.add(day(24), "Write the quokka notes");
    const closed = planner.add(day(24), "Try the numbat cache");
    const named = planner.add(day(24), "Bilby dashboard");
    const early = planner.add(day(24), "Tidy the old report");
    const guessed = planner.add(day(24), "Answer the review");
    planner.link(merged.id, { task_id: "s-merge" });
    planner.link(opened.id, { task_id: "s-read" });
    planner.link(closed.id, { task_id: "s-closed" });
    planner.link(early.id, { task_id: "s-early" });
    planner.link(guessed.id, { task_id: "s-live" });
    const m = model({
      agents: [agent("a", "Builder"), agent("b", "Bilby dashboard")],
      tasks: [
        card("s-merge", "a", "Export", { column: "review", result: { kind: "task_complete", at: isoAt(24, 10), prs: [pr(7, "merged", { mergedAt: isoAt(24, 11) })] } }),
        card("s-read", "a", "Notes", { result: { kind: "task_complete", at: isoAt(24, 10), prs: [] }, reviewed: { at: isoAt(24, 10, 30), resolution: "Opened in Copilot" } }),
        card("s-closed", "a", "Cache", { result: { kind: "task_complete", at: isoAt(24, 10), prs: [pr(9, "closed")] }, reviewed: { at: null, resolution: "PR closed" } }),
        card("s-early", "a", "Report", { result: { kind: "task_complete", at: isoAt(24, 8), prs: [] }, reviewed: { at: isoAt(24, 8, 30), resolution: "Reviewed" } }),
        card("s-live", "a", "Review", { result: { kind: "message", at: isoAt(24, 10), prs: [] }, reviewed: { at: isoAt(24, 10), resolution: "Answered live", inferred: true } }),
        // Named like the item, unlinked, with a merged PR: not evidence for it.
        card("s-bilby", "b", "Bilby dashboard", { result: { kind: "task_complete", at: isoAt(24, 10), prs: [pr(11, "merged", { mergedAt: isoAt(24, 10) })] } }),
      ],
    });
    set(24, 12, 0);
    const by = (p) => planner.view(m).priorities.find((x) => x.id === p.id);
    assert.deepEqual([by(merged).looksDone?.kind, by(merged).looksDone?.pr?.number], ["pr", 7]);
    assert.deepEqual([by(opened).looksDone?.kind, by(opened).looksDone?.sessionId], ["result", "s-read"]);
    assert.deepEqual([by(closed).looksDone, by(closed).dropHint?.pr?.number], [null, 9], "closed without merging: drop it?");
    assert.deepEqual([by(named).looksDone, by(named).dropHint], [null, null], "no link, no evidence");
    assert.equal(by(early).looksDone, null, "a result from before it was planned isn't evidence");
    assert.equal(by(guessed).looksDone, null, "an inferred read isn't yours");
    // Waved off, it stays off; confirmed, it's done like any other.
    planner.dismiss(opened.id, by(opened).looksDone.key);
    assert.equal(by(opened).looksDone, null);
    planner.update(merged.id, { done: true });
    assert.deepEqual([by(merged).status, by(merged).looksDone], ["done", null]);
  });
});

test("looks done (D8): a read the hub inferred from the PR's merge isn't yours, and a carried copy counts from when it was first planned", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const ticket = planner.add(day(24), "Close the wombat ticket");
    const exportItem = planner.add(day(24), "Ship the quokka export");
    planner.link(ticket.id, { task_id: "s-gone" });
    planner.link(exportItem.id, { task_id: "s-night" });
    const m = model({
      agents: [agent("a", "Builder")],
      tasks: [
        card("s-gone", "a", "Ticket", { result: { kind: "task_complete", at: isoAt(24, 10), prs: [pr(12, "merged", { mergedAt: isoAt(24, 11) })] }, reviewed: { at: null, resolution: "PR merged" } }),
        card("s-night", "a", "Export", { result: { kind: "task_complete", at: isoAt(24, 18), prs: [pr(13, "merged", { mergedAt: isoAt(24, 19) })] }, reviewed: { at: null, resolution: "PR merged" } }),
      ],
    });
    set(24, 12, 0);
    const looks = (id) => planner.view(m).priorities.find((x) => x.id === id)?.looksDone;
    assert.equal(looks(ticket.id)?.kind, "pr");
    planner.dismiss(ticket.id, looks(ticket.id).key);
    assert.equal(looks(ticket.id), null, "Not yet sticks: the hub's own read isn't you opening it");
    // The PR merged overnight, after the item was planned; the next morning the hub carries it in.
    set(25, 8, 0);
    const copy = planner.keep(exportItem.id, day(25), { origin: "hub" });
    assert.deepEqual([looks(copy.id)?.kind, looks(copy.id)?.pr?.number], ["pr", 13]);
    assert.equal(planner.weekView(day(23), m).stats.likely, 1);
  });
});

test("Monday's suggested goals fit a goal's length, so keeping them is still one tap", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    planner.add(day(24), `Write the quokka notes ${"with every detail ".repeat(9)}`.trim());
    set(30, 8, 0);
    const goals = planner.view(EMPTY).monday.goals;
    assert.ok(goals[0].length <= 160 && goals[0].startsWith("Write the quokka notes"), goals[0]);
    planner.acceptReview(day(23), { goals });
    assert.deepEqual(planner.view(EMPTY).focusGoals, goals);
  });
});

test("the week (PLAN-5) leads with what shipped: PRs the sessions opened, merged or still open; then waits over 2 days; done with 'look done' beside; effort by PRs", () => {
  withPlanner(({ planner, set }) => {
    set(23, 9, 0);
    planner.link(planner.add(day(23), "Ship the wombat export").id, { task_id: "s1" });
    planner.update(planner.add(day(23), "Quick win").id, { done: true });
    set(25, 10, 0);
    const m = model({
      agents: [agent("a", "Builder"), agent("b", "Reviewer")],
      tasks: [
        card("s1", "a", "Export", { lastEventAt: isoAt(24, 12), result: { kind: "task_complete", at: isoAt(24, 10), prs: [pr(7, "merged", { mergedAt: isoAt(24, 12) })] } }),
        card("s2", "a", "Docs", { column: "review", lastEventAt: isoAt(25, 9), result: { kind: "task_complete", at: isoAt(25, 9), prs: [pr(8, "open", { openedAt: isoAt(25, 9) })] } }),
        // It reviewed a PR: none of its own.
        card("s3", "b", "Review", { lastEventAt: isoAt(25, 9), result: { kind: "message", at: isoAt(25, 9), prs: [] } }),
      ],
      items: [{ id: "s3#q", type: "question", agentKey: "b", sessionId: "s3", text: "Which branch?", since: isoAt(22, 9) }],
    });
    const w = planner.weekView(day(23), m);
    assert.deepEqual([w.shipped.merged.map((p) => p.number), w.shipped.opened.map((p) => p.number)], [[7], [8]]);
    assert.deepEqual([w.stats.done, w.stats.planned, w.stats.likely, w.stats.shipped], [1, 2, 1, 2], "done counts only what you confirmed");
    assert.deepEqual(w.waiting.map((x) => [x.name, x.text]), [["Reviewer", "Which branch?"]]);
    assert.ok(w.markdown.startsWith("Shipped: 1 PR merged (hub#7), and 1 PR opened that is still open. Waiting on you for over 2 days: Reviewer (“Which branch?”). 1 of 2 priorities done (50%), and 1 more look done."), w.markdown);
    assert.deepEqual(w.effort.map((e) => [e.name, e.prs, e.tasks]), [["Builder", 2, 2], ["Reviewer", 0, 1]], "by PRs");
    assert.deepEqual(planner.weekView(addDaysKey(day(23), -7), m).waiting, [], "an earlier week's list would be today's");
  });
});
const addDaysKey = (key, n) => {
  const d = new Date(`${key}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

test("Monday's note (P7): last week's three lines and its goals until you keep them; keeping is the one tap that sets the week's focus (D9)", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    planner.update(planner.add(day(24), "Ship the wombat export").id, { done: true });
    planner.add(day(24), "Write the quokka notes");
    set(30, 8, 0);
    let v = planner.view(EMPTY);
    assert.equal(v.monday.week, day(23));
    assert.deepEqual(v.monday.lines, ["No PRs were merged or opened.", "1 of 2 priorities done.", "Nothing slipped twice."]);
    assert.deepEqual([v.monday.goals, v.monday.goalsSource], [["Write the quokka notes"], "hub"]);
    assert.deepEqual(v.focusGoals, [], "nothing is set until you keep it");
    set(31, 8, 0);
    assert.equal(planner.view(EMPTY).monday, null, "Monday only: no notice the rest of the week");
    set(30, 9, 0);
    planner.acceptReview(day(23), { goals: v.monday.goals });
    v = planner.view(EMPTY);
    assert.deepEqual([v.monday, v.focusGoals], [null, ["Write the quokka notes"]]);
  });
});

test("the wrap-up (PLAN-6) says what the agents shipped, what waits on you and what looks done, even on a day without a list", () => {
  withPlanner(({ planner, set }) => {
    const m = model({
      agents: [agent("a", "Builder")],
      tasks: [card("s1", "a", "Export", { column: "review", result: { kind: "task_complete", at: isoAt(24, 15), prs: [pr(7, "open", { openedAt: isoAt(24, 15) })] } })],
      items: [{ id: "s2#q", type: "question", agentKey: "a", sessionId: "s2", text: "Which branch?", since: isoAt(24, 16) }],
    });
    set(24, 17, 35);
    assert.equal(planner.dueNudges(m).find((x) => x.kind === "wrapup")?.body, "Agents shipped 1 PR · 1 waits on you.");
    set(25, 9, 0);
    const p = planner.add(day(25), "Ship the wombat export");
    planner.link(p.id, { task_id: "s3" });
    const later = model({
      agents: [agent("a", "Builder")],
      tasks: [card("s3", "a", "Export", { result: { kind: "task_complete", at: isoAt(25, 10), prs: [pr(8, "merged", { mergedAt: isoAt(25, 11) })] } })],
    });
    set(25, 17, 35);
    assert.equal(planner.dueNudges(later).find((x) => x.kind === "wrapup")?.body,
      "Agents shipped 1 PR · 1 looks done. 0 of 1 done. Finish the day to move on what's left (1 open), or it closes itself tonight.");
    set(26, 17, 35);
    assert.ok(!planner.dueNudges(EMPTY).some((x) => x.kind === "wrapup" && !x.skip), "nothing to say and no list: no nudge");
  });
});

// ---------- B6: one look ----------

test("a priority's links pass on their working task's steps (P4), never a bare percentage", () => {
  withPlanner(({ planner, set }) => {
    set(24, 9, 0);
    const p = planner.add(day(24), "Ship the wombat export");
    planner.link(p.id, { task_id: "s1" });
    const m = model({ agents: [agent("a", "Builder")], tasks: [card("s1", "a", "Export", { column: "working", progressPct: 40, todo: { done: 2, total: 5, current: "Add tests" } })] });
    const v = planner.view(m).priorities.find((x) => x.id === p.id);
    assert.deepEqual([v.links[0].todo, v.live.todo], [{ done: 2, total: 5, current: "Add tests" }, { done: 2, total: 5, current: "Add tests" }]);
    const idle = model({ agents: [agent("a", "Builder")], tasks: [card("s1", "a", "Export", { column: "review", todo: { done: 5, total: 5 } })] });
    assert.equal(planner.view(idle).priorities.find((x) => x.id === p.id).links[0].todo, null, "only while it works");
  });
});
