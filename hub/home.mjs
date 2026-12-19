// The one-page home: what needs you, what's to review, who's working, what got done today, Atlas's note, and the rest
// of your list. Pure (no I/O): built from the model (model.mjs) and the planner's view (planner.mjs), so it's easy to
// test.
//
// Needs you and To review are the model's own two lists, whose counts every page shows, one row per card (a Project
// is one row). Needs you holds questions, plans, forms and permissions from any day; To review lists results from the
// last 48 hours, and a line counts the older ones. Working and Done today follow the user's rule for "today": the
// sessions they prompted today (the model's today scope). Every row opens in the Copilot app; nothing here sends a
// message.
import { cut, dayKey } from "./reducer.mjs";
import { BLOCKING, plain } from "./model.mjs";

/** A working agent with no activity for this long is marked quiet: it may be stuck, or running a long command. */
export const QUIET_MS = 15 * 60_000;
/** Home lists results from this long; the rest of To review is a line that leads to the review queue. */
export const RESULTS_MS = 48 * 3600_000;
// Still on the list: not done, dropped, pushed or given up on.
const ON_LIST = new Set(["open", "blocked"]);
const TOP = 3;
const ms = (iso) => Date.parse(iso || "") || 0;

/**
 * @param {object} p
 * @param {object} p.model      buildModel's output
 * @param {object} [p.planner]  the planner's view (Planner#view), or null
 * @param {object} [p.requests] Today's queue of people's requests (requests.mjs buildQueue), or null
 * @param {number} [p.now]
 */
export function homeView({ model, planner = null, requests = null, now = Date.now() }) {
  const agents = new Map(model.agents.map((a) => [a.key, a]));
  const who = (key) => {
    const a = agents.get(key);
    return { key, name: a?.name || "Unknown agent", kind: a?.kind || "other", icon: a?.icon || "sparkle", color: a?.color || "slate" };
  };
  const cards = new Map(model.tasks.filter((t) => t.cardId === t.id).map((t) => [t.id, t]));
  const scope = { agents: new Set(model.scopes?.today?.agents || []), tasks: new Set(model.scopes?.today?.tasks || []) };
  const items = model.review?.items || [];
  const results = items.filter((i) => !BLOCKING.has(i.type));
  const fresh = (i) => now - ms(i.since) <= RESULTS_MS;
  return {
    // The totals every page shows (asks are part of To review, counted apart).
    totals: { needs: model.counts.needs, review: model.counts.review, asks: model.counts.asks ?? 0 },
    needs: rowsByCard(items.filter((i) => BLOCKING.has(i.type)), cards, who),
    toReview: rowsByCard(results.filter(fresh), cards, who),
    olderResults: results.filter((i) => !fresh(i)).length,
    // P2: clean scheduled runs, one line per agent with its last run.
    routine: model.review?.routine || [],
    ...workingRows(model, agents, cards, scope, who, now),
    done: doneRows(model, cards, scope, who, model.today),
    overdue: (model.schedule || []).filter((s) => s.overdue),
    ...noteAndList(planner, requests),
  };
}

// "Other sessions" is a bucket, not one agent: its sessions are named by their own titles.
const isBucket = (agent) => agent.kind === "other";

/**
 * One row per pipeline card, in the model's order (requests oldest first, results newest first). A row is about its
 * card's first item, and counts the rest.
 */
function rowsByCard(items, cards, who) {
  const groups = new Map();
  for (const item of items) {
    // A blocked automation has no card: it's a row of its own.
    const key = item.cardId || item.taskId || item.id;
    if (groups.has(key)) groups.get(key).push(item);
    else groups.set(key, [item]);
  }
  return [...groups].map(([cardId, list]) => {
    const first = list[0];
    const agent = who(first.agentKey);
    const title = cards.get(cardId)?.title || first.title || null;
    return {
      id: cardId,
      itemId: first.id,
      agent,
      name: isBucket(agent) || !first.agentKey ? title || agent.name : agent.name,
      title,
      type: first.type,
      text: cut(plain(first.text), 240),
      // A result's first line, the question it asks you (D2) and the PRs its session opened (REV-5).
      line: first.line ?? null,
      ask: first.ask ?? null,
      prs: first.prs ?? [],
      next: first.next ?? null,
      since: first.since,
      sessionId: first.sessionId,
      // Asked in a Project's sub-session: that session's title.
      via: first.sub ? first.title : null,
      stopped: !!first.stopped,
      more: list.length - 1,
    };
  });
}

/**
 * One row per agent whose card is working (a bucket's sessions a row each): `working` for those you prompted today,
 * and `workingEarlier` for the rest (last night's run that's still going, a scheduled one), so nothing at work is
 * hidden without a trace. A card that waits on you is under Needs you instead, never in both.
 */
function workingRows(model, agents, cards, scope, who, now) {
  const row = (id, agent, name, line, card, today) => {
    const lastAt = card.lastEventAt || null;
    return {
      id,
      agent,
      name,
      line: line || "Working",
      // A Project's card opens its own conversation; another agent's, the session it's working in.
      sessionId: card.sessionId,
      lastAt,
      quiet: !!lastAt && now - ms(lastAt) > QUIET_MS,
      // The app says it isn't running: the turn ended without the hub hearing about it.
      stopped: !!card.stopped,
      today,
    };
  };
  const rows = [];
  for (const a of model.agents) {
    if (!a.visible) continue;
    const agent = who(a.key);
    if (isBucket(a)) {
      for (const card of cards.values()) {
        if (card.agentKey !== a.key || card.column !== "working" || card.hidden) continue;
        rows.push(row(card.id, agent, card.title || a.name, card.oneLiner, card, scope.tasks.has(card.id)));
      }
      continue;
    }
    // The card the agent works on now (the model's pick); a Project has one card.
    const card = cards.get(a.workTaskId);
    if (!card || card.column !== "working") continue;
    rows.push(row(`agent:${a.key}`, agent, a.name, a.workLine, card, scope.agents.has(a.key)));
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
 * Your list: today's open items in the plan's order (Atlas's, or the hub's fallback), then what earlier days left open,
 * newest day first and each day in its own order, so before the day is planned yesterday's plan leads.
 * The morning note shows the first three; the rest are plain lines you can remove.
 */
function noteAndList(P, requests = null) {
  if (!P) return { note: null, list: [] };
  // The planner lists leftovers newest day first already; sorting again (stable) keeps each day's order.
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
    // Who planned today: Atlas, the hub's fallback, or nobody yet (the top of the list stands in).
    source: P.plan?.source ?? null,
    byAtlas: P.plan?.source === "atlas",
      at: P.plan?.at ?? null,
      planAt: P.settings?.atlas_plan_at ?? null,
    fallbackAt: P.settings?.plan_at ?? null,
      top: items.slice(0, TOP),
      meetings: (P.plan?.day?.meetings || []).map((m) => ({ start: m.start, end: m.end ?? null, title: m.title })),
      // Atlas told the hub about the day (calendar included), so no meetings means none.
      meetingsKnown: !!P.plan?.day,
      // What people wait on you for (0.17): the top of Today's Needs you queue, the Secretary's feed with the asks
      // Atlas's plan still carries folded in, one line each with its link; the rest is counted.
      asks: (requests?.open || []).slice(0, TOP).map((r) => ({ id: r.id, source: r.source, from: r.from, where: r.where ?? null, text: r.next || r.text, link: r.link ?? null, priority: r.priority, due: r.due ?? null, owner: r.owner ?? null, at: r.at ?? null, by: r.by })),
      asksMore: Math.max(0, (requests?.open?.length || 0) - TOP),
      // From the diary job on (half an hour before the wrap-up): read-only.
      diary: P.evening && P.diary?.markdown
        ? { markdown: P.diary.markdown, source: P.diary.source, at: P.diary.editedAt || P.diary.draftedAt || null }
        : null,
    },
    list: items.slice(TOP),
  };
}
