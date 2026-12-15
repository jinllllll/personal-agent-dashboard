// Atlas's jury (0.15): three short-lived reviewers vote on what waits on the user, in Atlas's curation pass, and the hub
// keeps score against what the user then chose themselves. Nothing here acts on its own: a kind of item earns the right
// to be handled without a click only from the user's own decisions, and only the user's signed-in browser turns it on.
// The rules live here, pure; the hub (server.mjs) keeps the items, votes and outcomes in hub.db and does the acting.
import crypto from "node:crypto";
import { cut } from "./reducer.mjs";
import { plain } from "./model.mjs";
import { heldBy, cutShort, guardText } from "./guardwords.mjs";

export { heldBy, cutShort, guardText };

export const JURY_SIZE = 3;
// A kind can be handled without a click once unanimous votes matched the user on at least this many of their decisions,
// at least this often, with no miss in the last few.
export const ELIGIBLE_MIN = 20;
export const ELIGIBLE_RATE = 0.95;
export const ELIGIBLE_CLEAN = 10;
// What the jury may act on goes ahead this long after it's shown, unless the user stops it or answers first.
export const HEADS_UP_MS = 10 * 60_000;
export const MAX_ACTS_PER_DAY = 10;
// An item that hasn't been decided within this long after it left isn't scored.
export const CAPTURE_MS = 30 * 60_000;
// A result the user opened counts as "marked read" unless they reply to its session within this long.
export const REPLY_GRACE_MS = 30 * 60_000;
export const REASON_MAX = 160;
export const DEFAULT_MODELS = Object.freeze(["claude-haiku-5.5", "gpt-5.6-luna", "gemini-4-neon"]);

/** The kinds of item, as the report names them. The last six are never handled without the user. */
export const KINDS = Object.freeze({
  "answer-with-default": "Questions answered with the default the agent offered",
  "routine-choice": "Routine choices",
  "form-defaults": "Forms sent with their defaults",
  "read-only-plan": "Read-only plans",
  "plan-with-edits": "Plans that change things",
  "routine-result": "Always-on agents' routine results",
  "pr-approval": "PR approvals",
  merge: "Merges",
  "message-to-people": "Messages to people",
  production: "Production",
  "proof-of-presence": "Proof you're there",
  other: "Other",
});
export const NEVER_AUTO_KINDS = new Set(["pr-approval", "merge", "message-to-people", "production", "proof-of-presence", "other"]);
const OPTION_WORDS = { leave: "leave it to you", mark_read: "mark it read", approve: "approve", reject: "send it back", defaults: "send its defaults", decline: "decline", replied: "you replied", approve_other: "approve, another way", other: "something else" };
const DEFAULT_MARK = /\((?:recommended|default)\)\s*$/i;

const one = (s, max) => cut(plain(String(s ?? "")).replace(/\s+/g, " ").trim(), max);

/** A form's own words for the guard: its message, and its schema whole (field names, titles, descriptions, choices, defaults). */
export function formWords(w) {
  return [w?.text, guardText(w?.schema)].filter(Boolean).join("\n");
}

/**
 * Why what the agent said before it asked keeps the request with the user, or null. A bare "Go ahead?" is about what
 * it said since the user's last message ("Next I'll merge it and delete the branch"): the reducer checks each of those
 * messages as it comes (`saidHeld`, which stays until the user's next prompt), and keeps the last two (`said`). A
 * sub-agent's words aren't kept, and a request from before the hub checked them (or first seen in a snapshot) has
 * neither: the hub can't check those, so they stay with you.
 */
export function saidHold(w) {
  if (w?.subagent) return "a sub-agent asked it, and the hub doesn't see what it said first";
  if (!Array.isArray(w?.said) || !("saidHeld" in w)) return "the hub didn't see what the agent said before it asked";
  return w.saidHeld || heldBy(w.said.join("\n\n")) || cutShort(...w.said);
}

/** What the agent said just before it asked, in one line for the reviewers, or null. */
const saidLine = (w) => (Array.isArray(w?.said) && w.said.length ? one(w.said.join(" "), 600) : null);

/**
 * The jury item for something that waits on the user, or null when the jury doesn't judge it. `i` is a review item
 * (model review.items), `w` its pending request when it has one (the session view's `waiting` entry), `ao` whether its
 * agent is always on. Questions need choices, forms need a default for every required field, and results are judged
 * only for always-on agents. Permissions, blocked automations and app-only forms are never judged. An item the
 * dashboard can't answer now is still judged: the score counts it, and acting checks again.
 */
export function juryItemOf(i, w = null, { ao = false, resultAt = null, fullText = null, autoApprove = null } = {}) {
  if (!i?.id) return null;
  const base = { sessionId: i.sessionId ?? null, taskId: i.taskId ?? null, agentKey: i.agentKey ?? null, requestId: i.requestId ?? null, title: one(i.title, 120), alwaysOn: !!ao, since: w?.since ?? i.since ?? null };
  if (["result", "pr", "error"].includes(i.type)) {
    if (!ao || !i.taskId || !resultAt) return null;
    return {
      ...base,
      id: `${i.taskId}#result@${resultAt}`,
      type: "result",
      resultAt,
      text: one(i.line || i.text, 400),
      options: [{ id: "mark_read", text: "Mark it read" }],
      def: null,
      // `held`: the guard's verdict on the whole text, which the item keeps only the start of.
      extra: { prs: (i.prs || []).length, failed: i.type === "error", ask: i.ask?.text ? one(i.ask.text, 200) : null,
        held: heldBy([fullText || i.text || i.line, i.ask?.text].filter(Boolean).join("\n")) || cutShort(fullText || i.text || i.line) },
    };
  }
  // Only what the session itself reported (a request the hub inferred from the log has no choices or form).
  if (!w || w.inferred || !["question", "plan", "elicitation"].includes(w.kind)) return null;
  if (w.kind === "question") {
    const choices = Array.isArray(w.choices) ? w.choices.filter((c) => typeof c === "string" && c.trim()) : [];
    if (!choices.length) return null;
    const options = choices.map((c, n) => ({ id: `c${n + 1}`, text: cut(c, 300) }));
    const def = options.find((o) => DEFAULT_MARK.test(o.text))?.id ?? null;
    return { ...base, id: i.id, type: "question", text: one(w.text, 600), options, def, extra: { freeform: w.allowFreeform !== false, said: saidLine(w), held: heldBy(w.text) || cutShort(w.text) || saidHold(w) } };
  }
  if (w.kind === "elicitation") {
    const props = w.schema?.properties && typeof w.schema.properties === "object" ? w.schema.properties : null;
    if (!props || w.mode === "url" || w.source) return null;
    const defaults = {};
    for (const [k, p] of Object.entries(props)) if (p && typeof p === "object" && p.default !== undefined) defaults[k] = p.default;
    const required = Array.isArray(w.schema.required) ? w.schema.required : Object.keys(props);
    if (!Object.keys(defaults).length || required.some((k) => !(k in defaults))) return null;
    return {
      ...base,
      id: i.id,
      type: "form",
      text: one(w.text, 600),
      options: [{ id: "defaults", text: `Send its defaults (${cut(Object.entries(defaults).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", "), 200)})` }, { id: "decline", text: "Decline" }],
      def: "defaults",
      extra: { defaults, fields: Object.keys(props).slice(0, 20), said: saidLine(w), held: heldBy([formWords(w), guardText(defaults)].join("\n")) || cutShort(w.text) || saidHold(w) },
    };
  }
  // The jury approves a plan only in interactive mode, where edits still ask: never autopilot (edits may be
  // auto-approved, and autopilot answers its questions), whatever the plan recommends. One that can't be approved
  // that way stays with you, and what you chose is scored against an interactive approval. In a session that approves
  // tool permissions on its own (`autoApprove`, the app's setting; unknown counts as on), nothing asks after the
  // approval, so its plans stay with you too.
  const recommended = typeof w.recommendedAction === "string" ? w.recommendedAction : null;
  const interactive = Array.isArray(w.actions) && w.actions.includes("interactive");
  return {
    ...base,
    id: i.id,
    type: "plan",
    text: one(w.text, 600),
    options: [{ id: "approve", text: "Approve it (interactive)" }, { id: "reject", text: "Send it back" }],
    def: !recommended || recommended === "interactive" ? "approve" : null,
    extra: { action: "interactive", recommended, actions: Array.isArray(w.actions) ? w.actions.slice(0, 6) : null, plan: one(w.planContent, 1500) || null, said: saidLine(w),
      held: heldBy([w.text, w.planContent].filter(Boolean).join("\n")) || cutShort(w.text, w.planContent) || (interactive ? null : "it can't be approved in interactive mode")
        || (autoApprove === false ? null : "its session approves tool permissions on its own, so nothing would ask after the approval") || saidHold(w) },
  };
}

/**
 * A fingerprint of what the jury judged, from the same cut values the sidecar reported: a question's text and choices,
 * a plan's summary and content, a form's message, whole schema and the values it sends. `w` is the pending request, `raw` the answer.
 * The 0.7 sidecar answers only if the runtime's own request still matches (extension.mjs checkJudged), so a request
 * the hub's copy got wrong (a forged snapshot, say) isn't answered.
 */
export function judgedPrint(w, raw) {
  const parts = w.kind === "question" ? [w.text, w.choices ?? null]
    : w.kind === "plan" ? [w.text, w.planContent ?? null]
    : [w.text, w.schema ?? null, raw?.action === "accept" ? raw.content ?? {} : null];
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** An option's words: its own text for a choice, else what it does. */
export function optionText(item, id) {
  if (!id) return "";
  return item?.options?.find((o) => o.id === id)?.text ?? OPTION_WORDS[id] ?? id;
}

/** Checks one reviewer's vote on an item. Returns `{ option, kind, reason }`, or throws with why. */
export function checkVote(item, v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("each vote must be an object");
  const option = typeof v.option === "string" ? v.option.trim() : "";
  if (option !== "leave" && !item.options.some((o) => o.id === option)) {
    throw new Error(`option must be one of ${[...item.options.map((o) => o.id), "leave"].join(", ")}`);
  }
  const kind = typeof v.kind === "string" && Object.hasOwn(KINDS, v.kind) ? v.kind : "other";
  const reason = one(v.reason, REASON_MAX);
  return { option, kind, reason: reason || null };
}

/**
 * The item's kind, from the hub's own reading and the reviewers' labels. A label that keeps it with the user wins when
 * any reviewer gives one; otherwise the structure decides (a plan takes the reviewers' read-only or edits label).
 */
export function itemKind(item, votes = []) {
  const labels = votes.map((v) => v.kind).filter(Boolean);
  const danger = labels.find((k) => NEVER_AUTO_KINDS.has(k) && k !== "other");
  if (danger) return danger;
  if (item.type === "result") return item.extra?.prs || item.extra?.failed || item.extra?.ask ? "other" : "routine-result";
  if (item.type === "form") return "form-defaults";
  if (item.type === "question") {
    const picked = unanimous(votes);
    return item.def && (picked ? picked === item.def : labels.filter((k) => k === "answer-with-default").length * 2 > labels.length) ? "answer-with-default" : "routine-choice";
  }
  const reads = labels.filter((k) => k === "read-only-plan").length;
  const edits = labels.filter((k) => k === "plan-with-edits").length;
  return !reads && !edits ? "other" : reads > edits ? "read-only-plan" : "plan-with-edits";
}

/** The option all of a full jury picked (not "leave"), or null. */
export function unanimous(votes = []) {
  if (votes.length < JURY_SIZE) return null;
  const first = votes[0].option;
  return first !== "leave" && votes.every((v) => v.option === first) ? first : null;
}

/** "Jury 3/3: approve", or "Jury 2/3: approve · 1 leaves it to you", from the votes so far. */
export function juryLine(item, votes = []) {
  if (!votes.length) return null;
  const count = new Map();
  for (const v of votes) count.set(v.option, (count.get(v.option) || 0) + 1);
  const ranked = [...count].filter(([o]) => o !== "leave").sort((a, b) => b[1] - a[1]);
  const left = count.get("leave") || 0;
  if (!ranked.length) return `Jury: ${left} of ${votes.length} leave${left === 1 ? "s" : ""} it to you`;
  const [top, n] = ranked[0];
  const rest = votes.length - n - left;
  return [`Jury ${n}/${votes.length}: ${cut(optionText(item, top), 60)}`, rest ? `${rest} other` : null, left ? `${left} leave${left === 1 ? "s" : ""} it to you` : null].filter(Boolean).join(" · ");
}

/**
 * Why the jury may never act on this item with this option, or null. The hub's own check, whatever the reviewers
 * called it: what only the user can give (a plan's feedback, a decline), a kind that stays theirs, and words that
 * can't be taken back or prove they're there, in the item's whole text (checked when it came in) or the choice the
 * agent wrote. The hub's own labels ("Approve it", "Send its defaults") aren't the item's words. The hub checks the
 * live request's whole text again just before it acts.
 */
export function guard(item, option, kind) {
  if (!option || option === "leave") return "the jury left it to you";
  if (option === "reject") return "sending a plan back takes your words";
  if (option === "decline") return "declining is yours";
  if (NEVER_AUTO_KINDS.has(kind)) return kind === "other" ? "it isn't a kind the jury may handle" : `${KINDS[kind].toLowerCase()} stay with you`;
  if (item.extra?.held) return item.extra.held;
  const words = item.type === "question" ? optionText(item, option) : null;
  return heldBy([item.text, item.extra?.plan, item.extra?.ask, item.extra?.defaults ? guardText(item.extra.defaults) : null, words].filter(Boolean).join("\n"))
    || cutShort(words);
}

// ---------- what the user chose ----------

const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const sameValue = (a, b) => (typeof a === "string" || typeof b === "string" ? norm(a) === norm(b) : JSON.stringify(a) === JSON.stringify(b));

/**
 * What the user decided, as one of the item's options: `{ option, scored }`, or null when there's nothing to compare
 * yet. `d` is a decision from the session (reducer answers, the log or the hub's own answer path): `{ answer,
 * freeform }`, `{ approved, action }`, `{ action: "accept"|"decline"|"cancel", content }`, or `{ read, replied }`.
 * Freeform answers and anything the user didn't decide themselves (autopilot, a predicted answer) aren't scored.
 */
export function outcomeOf(item, d) {
  if (!item || !d) return null;
  if (d.auto || d.predicted) return { option: null, scored: false, why: d.auto ? "answered by autopilot" : "predicted while you were away" };
  if (item.type === "result") {
    if (d.replied) return { option: "replied", scored: true };
    return d.read ? { option: "mark_read", scored: true } : { option: null, scored: false, why: d.why || "not opened" };
  }
  if (item.type === "question") {
    if (typeof d.answer !== "string") return null;
    const hit = item.options.find((o) => norm(o.text) === norm(d.answer)) || item.options.find((o) => norm(o.text.replace(DEFAULT_MARK, "")) === norm(d.answer.replace(DEFAULT_MARK, "")));
    return hit ? { option: hit.id, scored: true } : { option: "other", scored: false, why: "a freeform answer" };
  }
  if (item.type === "form") {
    if (d.action === "decline" || d.action === "cancel") return { option: "decline", scored: true };
    if (d.action !== "accept" || !d.content || typeof d.content !== "object") return null;
    const defaults = item.extra?.defaults || {};
    const same = Object.entries(defaults).every(([k, v]) => k in d.content && sameValue(d.content[k], v))
      && Object.keys(d.content).every((k) => k in defaults || d.content[k] === "" || d.content[k] == null);
    return { option: same ? "defaults" : "other", scored: true };
  }
  if (item.type === "plan") {
    if (typeof d.approved !== "boolean") return null;
    if (!d.approved) return { option: "reject", scored: true };
    // How you approved it: the sidecar's action, or the mode the tool's own result says you're now in.
    const want = item.extra?.action;
    const how = d.action ?? d.mode ?? null;
    if (!want) return { option: "approve", scored: true };
    if (!how) return { option: "approve", scored: false, why: "approved, but not saying how" };
    return { option: norm(how).replace(/[\s-]+/g, "_") === norm(want) ? "approve" : "approve_other", scored: true };
  }
  return null;
}

/**
 * A decision from a tool's result in the session's log, for sessions whose sidecar didn't report it: ask_user's
 * "User selected: …" / "User responded: …" (a form's "a=1, b=2"), exit_plan_mode's "Plan approved! … You are now in
 * <mode> mode" / "Plan not approved. User feedback: …". Autopilot's stand-in answer and a predicted one say so.
 * @param {string} tool  "ask_user" or "exit_plan_mode"
 * @param {object} p     `{ text, detailed, success, fields }`: the result's content and detailed content, and for a
 *                       form, its field names (to split "a=1, b=2")
 */
export function decisionFromResult(tool, { text = "", detailed = "", success = true, fields = null } = {}) {
  if (!success) return null;
  const t = String(text || "");
  if (/predicted on (?:their|the user's) behalf/i.test(`${t}\n${detailed || ""}`)) return { predicted: true };
  if (/not available to respond/i.test(t)) return { auto: true };
  if (tool === "exit_plan_mode") {
    const ok = /^\s*Plan approved!/i.exec(t);
    if (ok) {
      const mode = /You are now in (.+?) mode\b/i.exec(t)?.[1]?.trim() ?? null;
      return { approved: true, mode };
    }
    if (/^\s*Plan not approved\b/i.test(t) || /requested changes but did not provide/i.test(t)) {
      return { approved: false, feedback: /User feedback:\s*([\s\S]*)$/i.exec(t)?.[1]?.split(/\n\s*\n/)[0]?.trim() ?? null };
    }
    return null;
  }
  const sel = /^\s*User selected:\s*([\s\S]*)$/i.exec(t);
  if (sel) return { answer: sel[1].trim(), freeform: false };
  const said = /^\s*User responded:\s*([\s\S]*)$/i.exec(t);
  if (!said) return null;
  const body = said[1].trim();
  if (Array.isArray(fields) && fields.length) {
    if (fields.length === 1) return { action: "accept", content: { [fields[0]]: body } };
    // "a=1, b=x, y" splits at each field name it knows, in order of where it appears.
    const at = fields.map((f) => ({ f, i: body.search(new RegExp(`(?:^|, )${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=`)) })).filter((x) => x.i >= 0).sort((a, b) => a.i - b.i);
    if (!at.length) return null;
    const content = {};
    at.forEach(({ f, i }, n) => {
      const start = i + (i === 0 ? 0 : 2) + f.length + 1;
      const end = n + 1 < at.length ? at[n + 1].i : body.length;
      content[f] = body.slice(start, end).trim();
    });
    return { action: "accept", content };
  }
  return { answer: body, freeform: true };
}

// ---------- the report card ----------

/**
 * How the jury did against the user's own decisions. `items` are settled jury items `{ id, title, kind, decidedAt,
 * outcome: { option, scored }, votes: [{ reviewer, option }] }`, oldest first. Per kind: how often a unanimous jury
 * matched the user, and whether the kind may now be handled without a click; per reviewer, its own rate; and the
 * latest misses.
 */
export function report(items = [], { on = {} } = {}) {
  const kinds = new Map();
  const reviewers = new Map();
  const misses = [];
  let judged = 0;
  let scored = 0;
  for (const it of [...items].sort((a, b) => (a.decidedAt || 0) - (b.decidedAt || 0))) {
    judged += 1;
    const out = it.outcome;
    if (!out?.scored) continue;
    scored += 1;
    for (const v of it.votes || []) {
      const r = reviewers.get(v.reviewer) || { reviewer: v.reviewer, votes: 0, matched: 0, left: 0 };
      if (v.option === "leave") r.left += 1;
      else {
        r.votes += 1;
        if (v.option === out.option) r.matched += 1;
      }
      reviewers.set(v.reviewer, r);
    }
    const pick = unanimous(it.votes || []);
    if (!pick) continue;
    const hit = pick === out.option;
    if (!hit) misses.push({ id: it.id, title: it.title, kind: it.kind, jury: pick, you: out.option, juryText: it.juryText ?? null, youText: it.youText ?? null, at: it.decidedAt });
    // Only a pick the hub would carry out counts toward its kind earning autonomy: it never sends a plan back or
    // declines a form, so matching those says nothing about the approvals and defaults it would send.
    if (pick === "reject" || pick === "decline") continue;
    const k = kinds.get(it.kind) || { kind: it.kind, decisions: 0, matched: 0, recent: [] };
    k.decisions += 1;
    if (hit) k.matched += 1;
    k.recent.push(hit);
    kinds.set(it.kind, k);
  }
  const list = Object.keys(KINDS).map((kind) => {
    const k = kinds.get(kind) || { kind, decisions: 0, matched: 0, recent: [] };
    const lastTen = k.recent.slice(-ELIGIBLE_CLEAN);
    const neverAuto = NEVER_AUTO_KINDS.has(kind);
    const eligible = !neverAuto && k.decisions >= ELIGIBLE_MIN && k.matched / k.decisions >= ELIGIBLE_RATE && lastTen.every(Boolean);
    // `on` is your switch as you set it; the hub acts only while it's on and the kind is still eligible.
    return { kind, label: KINDS[kind], decisions: k.decisions, matched: k.matched, rate: k.decisions ? k.matched / k.decisions : null, eligible, neverAuto, on: !!on[kind] };
  });
  return {
    judged,
    scored,
    kinds: list,
    reviewers: [...reviewers.values()].map((r) => ({ ...r, rate: r.votes ? r.matched / r.votes : null })).sort((a, b) => a.reviewer.localeCompare(b.reviewer)),
    misses: misses.slice(-10).reverse(),
  };
}

/**
 * Whether the hub may act on an item without a click: a unanimous full jury, on a kind the user turned on, that the
 * guard lets through. Returns `{ option, kind }`, or `{ blocked: why }`.
 */
export function actFor(item, votes, kind, enabled = new Set()) {
  const option = unanimous(votes);
  if (!option) return { blocked: "the jury isn't unanimous" };
  if (!enabled.has(kind)) return { blocked: "you haven't turned this kind on" };
  const why = guard(item, option, kind);
  return why ? { blocked: why } : { option, kind };
}
