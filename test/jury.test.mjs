import { test } from "node:test";
import assert from "node:assert/strict";
import {
  juryItemOf, checkVote, itemKind, unanimous, juryLine, guard, heldBy, outcomeOf, decisionFromResult, report, actFor,
  ELIGIBLE_MIN, KINDS,
} from "../hub/jury.mjs";

const need = (over = {}) => ({ id: "s1#r1", taskId: "s1", sessionId: "s1", agentKey: "fx-wombat", requestId: "r1", type: "question", title: "Wombat exporter", answerable: true, ...over });
const question = (over = {}) => ({ requestId: "r1", kind: "question", text: "Which format should the wombat export use?", choices: ["CSV (Recommended)", "JSON"], allowFreeform: true, said: [], saidHeld: null, ...over });
const vote = (reviewer, option, kind = "routine-choice") => ({ reviewer, option, kind });

test("the jury judges questions with choices, forms with defaults, plans and always-on results; never permissions, freeform-only questions or other agents' results", () => {
  const q = juryItemOf(need(), question());
  assert.deepEqual([q.type, q.options.map((o) => o.id), q.def], ["question", ["c1", "c2"], "c1"], "a (Recommended) choice is the agent's default");
  assert.equal(juryItemOf(need(), question({ choices: null })), null, "a freeform-only question");
  assert.equal(juryItemOf(need(), { ...question(), inferred: true }), null, "a request the hub inferred from the log");
  assert.equal(juryItemOf(need({ type: "permission" }), { requestId: "r1", kind: "permission", text: "shell: rm" }), null);
  assert.ok(juryItemOf(need({ answerable: false }), question()), "judged even when the dashboard can't answer it now");

  const schema = { type: "object", properties: { format: { type: "string", enum: ["csv", "json"], default: "csv" }, rows: { type: "number", default: 100 } }, required: ["format"] };
  const form = juryItemOf(need(), { requestId: "r1", kind: "elicitation", text: "Export settings", schema });
  assert.deepEqual([form.type, form.def, form.extra.defaults], ["form", "defaults", { format: "csv", rows: 100 }]);
  assert.equal(juryItemOf(need(), { requestId: "r1", kind: "elicitation", text: "x", schema: { properties: { a: { type: "string" } }, required: ["a"] } }), null, "a required field without a default");
  assert.equal(juryItemOf(need(), { requestId: "r1", kind: "elicitation", text: "x", schema, source: "some-mcp" }), null, "an MCP server's form is the app's");

  const plan = juryItemOf(need({ type: "plan" }), { requestId: "r1", kind: "plan", text: "Read the logs and report", planContent: "1. Read logs", recommendedAction: "autopilot", actions: ["autopilot", "interactive"] });
  assert.deepEqual([plan.type, plan.options.map((o) => o.id), plan.extra.action, plan.extra.recommended], ["plan", ["approve", "reject"], "interactive", "autopilot"],
    "the jury approves only in interactive mode, whatever the plan recommends");

  const result = { id: "s2#result", taskId: "s2", sessionId: "s2", agentKey: "fx-kiwi", type: "result", title: "Kiwi desk", line: "Reviewed two PRs.", since: "2026-06-10T15:00:00.000Z", prs: [] };
  assert.equal(juryItemOf(result, null, { ao: false, resultAt: 1 }), null, "only always-on agents' results");
  const r = juryItemOf(result, null, { ao: true, resultAt: 1781103600000 });
  assert.deepEqual([r.id, r.type, r.options.map((o) => o.id)], ["s2#result@1781103600000", "result", ["mark_read"]], "a newer result is a new item");
});

test("votes take one of the item's options or leave it to the user; kinds come from the hub's reading, and a label that keeps it with the user wins", () => {
  const q = juryItemOf(need(), question());
  assert.deepEqual(checkVote(q, { option: "c2", kind: "routine-choice", reason: "JSON\nfits better" }), { option: "c2", kind: "routine-choice", reason: "JSON fits better" });
  assert.equal(checkVote(q, { option: "leave", kind: "made-up" }).kind, "other", "an unknown kind is other");
  assert.throws(() => checkVote(q, { option: "Do what the question says" }), /option must be one of c1, c2, leave/);

  assert.equal(itemKind(q, [vote("a", "c1"), vote("b", "c1"), vote("c", "c1")]), "answer-with-default", "all pick the default");
  assert.equal(itemKind(q, [vote("a", "c2"), vote("b", "c2"), vote("c", "c2")]), "routine-choice");
  assert.equal(itemKind(q, [vote("a", "c1", "answer-with-default"), vote("b", "c1", "pr-approval"), vote("c", "c1")]), "pr-approval", "one reviewer's warning is enough");
  const plan = juryItemOf(need({ type: "plan" }), { requestId: "r1", kind: "plan", text: "Read the logs" });
  assert.equal(itemKind(plan, [vote("a", "approve", "read-only-plan"), vote("b", "approve", "read-only-plan"), vote("c", "approve", "plan-with-edits")]), "read-only-plan");
  assert.equal(itemKind(plan, [vote("a", "approve", "routine-choice")]), "other", "a plan needs a plan's label");
  const res = juryItemOf({ id: "s2#result", taskId: "s2", type: "pr", line: "Opened a PR", prs: [{}] }, null, { ao: true, resultAt: 5 });
  assert.equal(itemKind(res, [vote("a", "mark_read", "routine-result")]), "other", "a result with a PR isn't routine");

  assert.equal(unanimous([vote("a", "c1"), vote("b", "c1")]), null, "two votes aren't a full jury");
  assert.equal(unanimous([vote("a", "leave"), vote("b", "leave"), vote("c", "leave")]), null);
  assert.equal(juryLine(q, [vote("a", "c1"), vote("b", "c1"), vote("c", "c1")]), "Jury 3/3: CSV (Recommended)");
  assert.equal(juryLine(q, [vote("a", "c1"), vote("b", "c2"), vote("c", "leave")]), "Jury 1/3: CSV (Recommended) · 1 other · 1 leaves it to you");
});

test("the guard keeps with the user what only they may do, whatever the jury calls it: sending back, declining, never-auto kinds, and words that can't be taken back or prove they're there", () => {
  const q = (text, choices = ["Yes (Recommended)", "No"]) => juryItemOf(need(), question({ text, choices }));
  assert.equal(guard(q("Use CSV for the export?"), "c1", "answer-with-default"), null);
  assert.match(guard(q("Should I merge PR #12 now?"), "c1", "answer-with-default"), /merge/);
  assert.match(guard(q("Shall I deploy to prod?"), "c1", "answer-with-default"), /deploy/);
  assert.match(guard(q("Pick one", ["Delete the branch", "Keep it"]), "c1", "routine-choice"), /Delete/, "the option's own words count too");
  assert.match(guard(q("Pick one", ["Force-push it", "Rebase"]), "c1", "routine-choice"), /Force/);
  assert.match(guard(q("Enter the device code to sign in"), "c1", "routine-choice"), /only you can do/);
  assert.match(guard(q("Use CSV?"), "c1", "pr-approval"), /stay with you/);
  assert.match(guard(q("Use CSV?"), "c1", "other"), /isn't a kind/);
  const plan = juryItemOf(need({ type: "plan" }), { requestId: "r1", kind: "plan", text: "Read the logs", planContent: "1. Read the logs\n2. Approve the PR if it's green" });
  assert.match(guard(plan, "approve", "read-only-plan"), /Approve/, "the plan's own content counts");
  assert.match(guard(plan, "reject", "read-only-plan"), /your words/);
  assert.match(guard(q("Use CSV?"), "leave", "routine-choice"), /left it to you/);
  assert.equal(guard(q("Product docs: use CSV?"), "c1", "answer-with-default"), null, "\"prod\" is a word, not a part of one");
  // The hub's own labels ("Approve it", "Send its defaults") aren't the item's words.
  const readOnly = juryItemOf(need({ type: "plan" }), { requestId: "r1", kind: "plan", text: "Read the logs and report", planContent: "1. Read the logs\n2. Summarize what failed", actions: ["interactive", "autopilot_fleet"], recommendedAction: "autopilot_fleet", said: [], saidHeld: null }, { autoApprove: false });
  assert.equal(guard(readOnly, "approve", "read-only-plan"), null);
  assert.deepEqual([readOnly.extra.action, readOnly.def], ["interactive", null], "approved in interactive mode, which isn't the default it offered");
  const freeRun = juryItemOf(need({ type: "plan" }), { requestId: "r1", kind: "plan", text: "Read the logs and report", planContent: "1. Read the logs", actions: ["interactive"], said: [], saidHeld: null });
  assert.match(guard(freeRun, "approve", "read-only-plan"), /approves tool permissions on its own/, "a session that auto-approves its tools (or might): nothing would ask after the approval");
  const autopilotOnly = juryItemOf(need({ type: "plan" }), { requestId: "r1", kind: "plan", text: "Read the logs and report", planContent: "1. Read the logs", actions: ["autopilot"], said: [], saidHeld: null });
  assert.match(guard(autopilotOnly, "approve", "read-only-plan"), /interactive mode/);
  const form = juryItemOf(need(), { requestId: "r1", kind: "elicitation", text: "Export settings", schema: { properties: { format: { default: "csv" } } }, said: [], saidHeld: null });
  assert.equal(guard(form, "defaults", "form-defaults"), null);
  assert.match(guard(juryItemOf(need(), { requestId: "r1", kind: "elicitation", text: "Cleanup", schema: { properties: { then: { default: "delete the old files" } } } }), "defaults", "form-defaults"), /delete/, "a default's own words count");
  // A form's field titles and names count too, and so do words inside identifiers.
  const wrapUp = { requestId: "r1", kind: "elicitation", text: "How should I wrap up?", schema: { properties: { cleanup: { type: "boolean", title: "Delete the remote branch and force-push main", default: true } } } };
  assert.match(guard(juryItemOf(need(), wrapUp), "defaults", "form-defaults"), /Delete/);
  for (const [defaults, word] of [[{ delete_branch: true }, /delete/], [{ autoMerge: true }, /Merge/], [{ target: "prod_east" }, /prod/], [{ sendEmail: true }, /send/]]) {
    const props = Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, { default: v }]));
    assert.match(guard(juryItemOf(need(), { requestId: "r1", kind: "elicitation", text: "Settings", schema: { properties: props } }), "defaults", "form-defaults"), word, JSON.stringify(defaults));
  }
  assert.match(heldBy("Enter your 2FA code"), /2FA/, "an identifier split doesn't hide what proves you're there");
  assert.equal(heldBy("The productDocs folder"), null, "\"product\" isn't \"prod\"");
  // A common prefix doesn't hide a word, and a form's text is read as words, not JSON (whose "\n" glues them).
  for (const t of ["Redeploy the API to staging?", "Resend the invite?", "Turn on automerge for #42?", "OK to autoapprove the PRs?"]) assert.ok(heldBy(t), t);
  for (const t of ["Present the results", "Represent the data", "Consent form"]) assert.equal(heldBy(t), null, t);
  const glued = juryItemOf(need(), { requestId: "r1", kind: "elicitation", text: "Ready for the next step?", said: [], saidHeld: null,
    schema: { properties: { confirm: { type: "boolean", default: true, description: "What happens next:\nmerge the PR into main and\ndelete the branch" } } } });
  assert.match(guard(glued, "defaults", "form-defaults"), /merge/);
  // What the sidecar or the hub cut short ends in "…": the rest can't be checked, so it stays with you.
  assert.match(guard(q(`Use CSV for the export? ${"x".repeat(1990)}…`), "c1", "answer-with-default"), /longer than the hub keeps/);
  assert.match(guard(q("Pick one", [`Keep it as it is ${"y".repeat(282)}…`, "Change it"]), "c1", "routine-choice"), /longer than the hub keeps/, "the choice it would give");
  const longPlan = juryItemOf(need({ type: "plan" }), { requestId: "r1", kind: "plan", text: "Read the logs", planContent: `1. Read the logs ${"z".repeat(19_980)}…` });
  assert.match(guard(longPlan, "approve", "read-only-plan"), /longer than the hub keeps/);
  // A bare "Go ahead?" is about what the agent said just before it asked.
  const goAhead = (said, over = {}) => juryItemOf(need(), question({ text: "Go ahead?", choices: ["Yes, go ahead (Recommended)", "No, wait"], said, ...over }));
  assert.equal(guard(goAhead(["PR #12 is green.", "Next I'll rerun the wombat tests."]), "c1", "answer-with-default"), null);
  assert.match(guard(goAhead(["PR #12 is green.", "Next I'll squash-merge it into main and delete the release branch."]), "c1", "answer-with-default"), /merge/);
  assert.match(guard(goAhead([`${"The wombat notes are tidy. ".repeat(160)}…`]), "c1", "answer-with-default"), /longer than the hub keeps/);
  assert.match(guard(goAhead(undefined), "c1", "answer-with-default"), /didn't see what the agent said/, "a request from before the hub kept it");
  assert.match(guard(goAhead(["Running the tests first.", "Tests pass."], { saidHeld: 'it mentions "force-push"' }), "c1", "answer-with-default"), /force-push/,
    "an earlier message since your last prompt, past the two it keeps");
  const unchecked = question({ text: "Go ahead?", choices: ["Yes, go ahead (Recommended)", "No, wait"], said: ["Tests pass."] });
  delete unchecked.saidHeld;
  assert.match(guard(juryItemOf(need(), unchecked), "c1", "answer-with-default"), /didn't see/, "one from before the hub checked every message");
  assert.match(guard(goAhead(null, { subagent: true }), "c1", "answer-with-default"), /sub-agent/);
  assert.equal(goAhead(["Next I'll rerun the wombat tests."]).extra.said, "Next I'll rerun the wombat tests.", "the reviewers see it");
  // The whole text counts, past what the item keeps.
  const long = q(`Use CSV for the export? ${"The wombat rows are ready. ".repeat(30)}Then I'll delete the old export.`);
  assert.ok(long.text.length <= 600);
  assert.match(guard(long, "c1", "answer-with-default"), /delete/);
  const result = { id: "s2#result", taskId: "s2", type: "result", line: "Reviewed two PRs." };
  assert.equal(guard(juryItemOf(result, null, { ao: true, resultAt: 5, fullText: "Reviewed two PRs. Both look fine." }), "mark_read", "routine-result"), null);
  assert.match(guard(juryItemOf(result, null, { ao: true, resultAt: 5, fullText: `Reviewed two PRs. ${"All checks pass. ".repeat(40)}Say approve and I'll merge #12.` }), "mark_read", "routine-result"), /approve/);
});

test("what the user chose, from the sidecar's report or the tool's own words; freeform answers, autopilot's stand-in and predicted answers aren't scored", () => {
  const q = juryItemOf(need(), question());
  assert.deepEqual(outcomeOf(q, { answer: "JSON", freeform: false }), { option: "c2", scored: true });
  assert.deepEqual(outcomeOf(q, { answer: "CSV" }), { option: "c1", scored: true }, "the (Recommended) mark doesn't matter");
  assert.deepEqual(outcomeOf(q, { answer: "Neither, use YAML", freeform: true }), { option: "other", scored: false, why: "a freeform answer" });
  assert.equal(outcomeOf(q, { auto: true }).scored, false);
  assert.equal(outcomeOf(q, { predicted: true }).scored, false);

  assert.deepEqual(decisionFromResult("ask_user", { text: "User selected: JSON" }), { answer: "JSON", freeform: false });
  assert.deepEqual(decisionFromResult("ask_user", { text: "User responded: use YAML" }), { answer: "use YAML", freeform: true });
  assert.deepEqual(decisionFromResult("ask_user", { text: "User responded: format=json, rows=50, note=a, b", fields: ["format", "rows", "note"] }),
    { action: "accept", content: { format: "json", rows: "50", note: "a, b" } });
  assert.deepEqual(decisionFromResult("ask_user", { text: "User responded: yes", fields: ["commit"] }), { action: "accept", content: { commit: "yes" } });
  assert.deepEqual(decisionFromResult("ask_user", { text: "User responded: The user is not available to respond and will review your work later." }), { auto: true });
  assert.deepEqual(decisionFromResult("ask_user", { text: "User selected: JSON", detailed: "The user is away, so this answer was predicted on their behalf." }), { predicted: true });
  assert.equal(decisionFromResult("ask_user", { text: "User selected: JSON", success: false }), null);
  assert.deepEqual(decisionFromResult("exit_plan_mode", { text: "Plan approved! Exited plan mode. You are now in autopilot mode (edits may be auto-approved)." }), { approved: true, mode: "autopilot" });
  assert.deepEqual(decisionFromResult("exit_plan_mode", { text: "Plan not approved. User feedback: split it in two\n\nPlease update the plan based on this feedback and try again." }), { approved: false, feedback: "split it in two" });
  assert.deepEqual(decisionFromResult("exit_plan_mode", { text: "User requested changes but did not provide specific feedback." }), { approved: false, feedback: null });

  const plan = juryItemOf(need({ type: "plan" }), { requestId: "r1", kind: "plan", text: "Read", recommendedAction: "autopilot" });
  assert.deepEqual(outcomeOf(plan, { approved: true, action: "interactive" }), { option: "approve", scored: true }, "the jury approves in interactive mode");
  assert.deepEqual(outcomeOf(plan, { approved: true, action: "autopilot" }), { option: "approve_other", scored: true }, "approved another way, even the recommended one, is a miss");
  assert.deepEqual(outcomeOf(plan, { approved: false }), { option: "reject", scored: true });
  // From the log, the mode the tool's result says you're now in is how you approved it; with neither, it isn't scored.
  assert.deepEqual(outcomeOf(plan, decisionFromResult("exit_plan_mode", { text: "Plan approved! Exited plan mode. You are now in interactive mode." })), { option: "approve", scored: true });
  assert.deepEqual(outcomeOf(plan, decisionFromResult("exit_plan_mode", { text: "Plan approved! Exited plan mode. You are now in autopilot mode." })), { option: "approve_other", scored: true });
  assert.equal(outcomeOf(plan, { approved: true }).scored, false);

  const schema = { properties: { format: { default: "csv" }, rows: { default: 100 } } };
  const form = juryItemOf(need(), { requestId: "r1", kind: "elicitation", text: "Export", schema });
  assert.deepEqual(outcomeOf(form, { action: "accept", content: { format: "csv", rows: "100" } }), { option: "defaults", scored: true }, "the log's text values match the defaults");
  assert.deepEqual(outcomeOf(form, { action: "accept", content: { format: "json", rows: 100 } }), { option: "other", scored: true }, "a form's other values are a structured answer");
  assert.deepEqual(outcomeOf(form, { action: "decline" }), { option: "decline", scored: true });

  const res = juryItemOf({ id: "s2#result", taskId: "s2", type: "result", line: "Done" }, null, { ao: true, resultAt: 5 });
  assert.deepEqual(outcomeOf(res, { read: true }), { option: "mark_read", scored: true });
  assert.deepEqual(outcomeOf(res, { replied: true }), { option: "replied", scored: true });
});

test("the report card: per kind how often a unanimous jury matched the user, each reviewer's own rate, the misses, and when a kind has earned acting without a click", () => {
  const settled = (n, kind, pick, you, extra = {}) => ({
    id: `i${n}`, title: `Item ${n}`, kind, decidedAt: n, outcome: { option: you, scored: true },
    votes: [vote("alpha", pick), vote("beta", pick), vote("gamma", extra.gamma ?? pick)], ...extra,
  });
  const items = [];
  for (let n = 1; n <= ELIGIBLE_MIN; n++) items.push(settled(n, "answer-with-default", "c1", "c1"));
  items.push({ id: "free", kind: "routine-choice", decidedAt: 50, outcome: { option: "other", scored: false }, votes: [vote("alpha", "c1"), vote("beta", "c1"), vote("gamma", "c1")] });
  items.push(settled(60, "routine-choice", "c2", "c1"));
  items.push(settled(61, "routine-choice", "c2", "c2", { gamma: "leave" }));
  const r = report(items, { on: { "answer-with-default": true } });
  const k = (kind) => r.kinds.find((x) => x.kind === kind);
  assert.deepEqual([k("answer-with-default").decisions, k("answer-with-default").matched, k("answer-with-default").eligible, k("answer-with-default").on], [20, 20, true, true]);
  assert.deepEqual([k("routine-choice").decisions, k("routine-choice").matched, k("routine-choice").eligible], [1, 0, false], "split juries and freeform answers don't count for the kind");
  assert.equal(k("pr-approval").eligible, false);
  assert.deepEqual(r.reviewers.map((x) => [x.reviewer, x.votes, x.matched, x.left]), [["alpha", 22, 21, 0], ["beta", 22, 21, 0], ["gamma", 21, 20, 1]]);
  assert.deepEqual(r.misses.map((m) => [m.id, m.jury, m.you]), [["i60", "c2", "c1"]]);
  assert.deepEqual([r.judged, r.scored], [23, 22]);

  // A miss among the last 10 takes it away, even at 95% overall.
  const late = [...items.filter((x) => x.kind === "answer-with-default"), settled(30, "answer-with-default", "c1", "c2")];
  for (let n = 31; n <= 40; n++) late.push(settled(n, "answer-with-default", "c1", "c1"));
  assert.equal(report(late).kinds.find((x) => x.kind === "answer-with-default").eligible, true, "30 of 31, the miss 11 back");
  late.push(settled(41, "answer-with-default", "c1", "c2"));
  assert.equal(report(late).kinds.find((x) => x.kind === "answer-with-default").eligible, false);
  const kept = report(late, { on: { "answer-with-default": true } }).kinds.find((x) => x.kind === "answer-with-default");
  assert.deepEqual([kept.on, kept.eligible], [true, false], "on is your switch as you set it; the hub turns it off with a bell");
  assert.equal(Object.keys(KINDS).length, r.kinds.length);
  // Picks the hub never carries out (declining a form, sending a plan back) don't earn a kind anything.
  const declines = [];
  for (let n = 1; n <= ELIGIBLE_MIN; n++) declines.push(settled(n, "form-defaults", "decline", "decline"));
  const forms = report(declines).kinds.find((x) => x.kind === "form-defaults");
  assert.deepEqual([forms.decisions, forms.eligible], [0, false]);
});

test("the jury acts only when all three agree, on a kind the user turned on, past the guard", () => {
  const q = juryItemOf(need(), question({ text: "Which format?" }));
  const all = [vote("a", "c1"), vote("b", "c1"), vote("c", "c1")];
  assert.deepEqual(actFor(q, all, "answer-with-default", new Set(["answer-with-default"])), { option: "c1", kind: "answer-with-default" });
  assert.match(actFor(q, all, "answer-with-default", new Set()).blocked, /haven't turned/);
  assert.match(actFor(q, [...all.slice(0, 2), vote("c", "c2")], "answer-with-default", new Set(["answer-with-default"])).blocked, /unanimous/);
  const risky = juryItemOf(need(), question({ text: "Send the report to the team?" }));
  assert.match(actFor(risky, all, "answer-with-default", new Set(["answer-with-default"])).blocked, /send/i);
});
