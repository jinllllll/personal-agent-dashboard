// The one-page home: what needs you, who's working, what got done today, Atlas's note, and the rest of your list.
// Pure (no I/O): built from the model (model.mjs) and the planner's view (planner.mjs), so it's easy to test.
//
// "Today" follows the user's rule: the sessions they prompted today (the model's today scope), plus anything that
// needs them: a question, plan or permission whenever it was asked, a result from the last 48 hours. Every row opens
// in the Copilot app; nothing here sends a message.
import { cut, dayKey } from "./reducer.mjs";
import { plain } from "./model.mjs";

/** A working agent with no activity for this long is marked quiet: it may be stuck, or running a long command. */
export const QUIET_MS = 15 * 60_000;
/** Results and PRs wait on you this long; older ones stay in the review queue only. */
export const RESULTS_MS = 48 * 3600_000;
const BLOCKING = new Set(["question", "plan", "permission", "elicitation"]);
// Still on the list: not done, dropped, pushed or given up on.
const ON_LIST = new Set(["open", "blocked"]);
const TOP = 3;
const ms = (iso) => Date.parse(iso || "") || 0;
const latest = (list) => list.filter(Boolean).reduce((a, b) => (ms(b) > ms(a) ? b : a), null);

/**
 * @param {object} p
 * @param {object} p.model      buildModel's output
 * @param {object} [p.planner]  the planner's view (Planner#view), or null
 * @param {number} [p.now]
 */
export function homeView({ model, planner = null, now = Date.now() }) {
  const agents = new Map(model.agents.map((a) => [a.key, a]));
  const who = (key) => {
    const a = agents.get(key);
    return { key, name: a?.name || "Unknown agent", kind: a?.kind || "other", icon: a?.icon || "sparkle", color: a?.color || "slate" };
  };
  const cards = new Map(model.tasks.filter((t) => t.cardId === t.id).map((t) => [t.id, t]));
  const scope = { agents: new Set(model.scopes?.today?.agents || []), tasks: new Set(model.scopes?.today?.tasks || []) };
  return {
    ...needsRows(model, cards, who, now),
    ...workingRows(model, cards, scope, who, now),
    done: doneRows(model, cards, scope, who, model.today),
    overdue: (model.schedule || []).filter((s) => s.overdue),
    ...noteAndList(planner),
  };
}

// "Other sessions" is a bucket, not one agent: its sessions are named by their own titles.
const isBucket = (agent) => agent.kind === "other";

/**
 * Everything waiting on you, one row per pipeline card, so a Project is one row. The row's item is the one to act on:
 * a question, plan or permission before any result, oldest first; then results, newest first (the review queue's order).
 * Questions, plans and permissions count whenever they were asked; results and PRs for 48 hours. `olderResults` counts
 * the ones left out, which the review queue still lists.
 */
function needsRows(model, cards, who, now) {
  const groups = new Map();
  let olderResults = 0;
  for (const item of model.review?.items || []) {
    if (!BLOCKING.has(item.type) && now - ms(item.since) > RESULTS_MS) {
      olderResults += 1;
      continue;
    }
    const key = item.cardId || item.taskId;
    if (groups.has(key)) groups.get(key).push(item);
    else groups.set(key, [item]);
  }
  const needs = [...groups].map(([cardId, items]) => {
    const first = items[0];
    const agent = who(first.agentKey);
    const title = cards.get(cardId)?.title || first.title || null;
    const blocking = BLOCKING.has(first.type);
    return {
      id: cardId,
      agent,
      name: isBucket(agent) ? title || agent.name : agent.name,
      title,
      type: first.type,
      text: cut(plain(first.text), 240),
      since: first.since,
      sessionId: first.sessionId,
      blocking,
      // Asked in a Project's sub-session: that session's title.
      via: first.sub ? first.title : null,
      stopped: !!first.stopped,
      // Opening a result in Copilot counts as reading it, so it moves to Done today.
      resultTaskId: blocking ? null : first.taskId,
      more: items.length - 1,
    };
  });
  return { needs, olderResults };
}

/**
 * One row per agent with something working, a bucket's sessions a row each: `working` for those you prompted today,
 * and `workingEarlier` for the rest (last night's run that's still going, a scheduled one), so nothing at work is
 * hidden without a trace.
 */
function workingRows(model, cards, scope, who, now) {
  const sessions = model.tasks.filter((t) => t.kind === "session" && t.column === "working" && !t.hidden);
  const row = (id, agentKey, name, line, sessionId, mine, fallbackAt, today) => {
    const lastAt = latest(mine.map((t) => t.lastEventAt)) || fallbackAt || null;
    return {
      id,
      agent: who(agentKey),
      name,
      line: line || "Working",
      sessionId,
      lastAt,
      quiet: !!lastAt && now - ms(lastAt) > QUIET_MS,
      // The app says none of them is running: the turn ended without the hub hearing about it.
      stopped: mine.length > 0 && mine.every((t) => t.stopped),
      today,
    };
  };
  const rows = [];
  for (const a of model.agents) {
    if (!a.visible) continue;
    if (isBucket(a)) {
      for (const card of cards.values()) {
        if (card.agentKey !== a.key || card.column !== "working" || card.hidden) continue;
        rows.push(row(card.id, a.key, card.title || a.name, card.oneLiner, card.sessionId, sessions.filter((t) => t.id === card.id), card.lastEventAt, scope.tasks.has(card.id)));
      }
      continue;
    }
    // Its sessions at work. A Project's card shows what waits on you first, so look past it to the sessions.
    const mine = sessions.filter((t) => t.agentKey === a.key);
    const card = cards.get(a.workTaskId) || null;
    if (!mine.length && !card) continue;
    const busy = [...mine].sort((x, y) => (x.role === "coordinator") - (y.role === "coordinator") || ms(y.lastEventAt) - ms(x.lastEventAt))[0];
    const line = a.workLine || (busy && ((busy.role !== "coordinator" && busy.title) || busy.oneLiner));
    // A Project opens its own conversation; another agent, the session it's working in.
    const sessionId = (a.kind === "project" && a.targetSessionId) || card?.sessionId || busy?.sessionId || null;
    rows.push(row(`agent:${a.key}`, a.key, a.name, line, sessionId, mine, card?.lastEventAt, scope.agents.has(a.key)));
  }
  rows.sort((x, y) => ms(y.lastAt) - ms(x.lastAt));
  return { working: rows.filter((r) => r.today), workingEarlier: rows.filter((r) => !r.today) };
}

/** What you prompted today that finished today: one row per card, newest first, with the PRs it opened today. */
function doneRows(model, cards, scope, who, today) {
  const rows = [];
  for (const card of cards.values()) {
    if (card.column !== "done" || card.hidden || !scope.tasks.has(card.id) || dayKey(card.doneAt) !== today) continue;
    const parts = card.kind === "project" ? model.tasks.filter((t) => t.cardId === card.id && t.kind === "session" && !t.hidden) : [card];
    const own = card.kind === "project" ? parts.find((t) => t.role === "coordinator") : card;
    const prs = [];
    for (const t of parts) {
      if (dayKey(t.result?.at) !== today) continue;
      for (const pr of t.result.prs || []) if (!prs.some((p) => p.url === pr.url)) prs.push(pr);
    }
    const agent = who(card.agentKey);
    rows.push({
      id: card.id,
      agent,
      name: isBucket(agent) ? card.title || agent.name : agent.name,
      title: card.title || null,
      text: own?.result?.preview || card.oneLiner || null,
      at: card.doneAt,
      sessionId: card.sessionId,
      prs: prs.slice(0, 6),
      failed: !!own?.result?.failed,
    });
  }
  return rows.sort((x, y) => ms(y.at) - ms(x.at));
}

/**
 * Your list: today's open items in order (Atlas's order once it has planned), then what earlier days left open, newest
 * day first and each day in its own order, so before Atlas plans today yesterday's plan leads.
 * The morning note shows the first three; the rest are plain lines you can remove.
 */
function noteAndList(P) {
  if (!P) return { note: null, list: [] };
  // The planner lists leftovers oldest day first; the sort is stable, so each day keeps its order.
  const leftovers = [...(P.carryovers || [])].sort((a, b) => String(b.fromDate || "").localeCompare(String(a.fromDate || "")));
  const items = [
    ...(P.priorities || [])
      .filter((p) => ON_LIST.has(p.status))
      .sort((a, b) => a.position - b.position)
      .map((p) => ({ id: p.id, text: p.text, why: p.why ?? null, carried: false, from: null })),
    ...leftovers.map((c) => ({ id: c.id, text: c.text, why: null, carried: true, from: c.fromLabel ?? null })),
  ];
  return {
    note: {
      date: P.date,
      weekend: !!P.weekend,
      // Atlas has planned today, so the list is in its order; before that, the top of the list stands in.
      byAtlas: (P.plan?.revision || 0) > 0,
      at: P.plan?.at ?? null,
      planAt: P.settings?.atlas_plan_at ?? null,
      top: items.slice(0, TOP),
      meetings: (P.plan?.day?.meetings || []).map((m) => ({ start: m.start, end: m.end ?? null, title: m.title })),
      // Atlas told the hub about the day (calendar included), so no meetings means none.
      meetingsKnown: !!P.plan?.day,
      // What's waiting on you in email and Teams, from Atlas's look at the day: one line each, with its link.
      asks: (P.plan?.day?.asks || []).map((a) => ({ source: a.source, from: a.from, summary: a.summary, link: a.link ?? null })),
      // From the diary job on (half an hour before the wrap-up): read-only.
      diary: P.evening && P.diary?.markdown
        ? { markdown: P.diary.markdown, source: P.diary.source, at: P.diary.editedAt || P.diary.draftedAt || null }
        : null,
    },
    list: items.slice(TOP),
  };
}
