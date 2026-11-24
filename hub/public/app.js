const STATE_LABEL = { needs_input: "Needs input", error: "Error", done: "Done", working: "Working", idle: "Idle", offline: "Offline" };
const STATE_ORDER = ["needs_input", "error", "done", "working", "idle", "offline"];
const ITEM_LABEL = { needs_you: "Needs you", error: "Error", working: "Working", blocked: "Blocked", idle: "Idle", done: "Done", hidden: "Hidden" };
const WAIT_LABEL = { permission: "Permission", question: "Question", elicitation: "Input needed", plan: "Plan approval" };
const FEED_LABEL = { live: "live", log: "log only", none: "no data" };
const MSG_LABEL = {
  pending: "waiting for sidecar",
  claimed: "sending",
  accepted: "accepted by session",
  delivered: "delivered",
  failed: "failed",
  cancelled: "cancelled",
  expired: "expired",
  unconfirmed: "unconfirmed",
};
const GROUP_KIND = { project: "Project", coordinator: "Coordinator", repo: "Repository", other: "" };
const TODO_ICON = { done: "✓", in_progress: "▶", blocked: "✗", pending: "○" };
const QUIET_MS = 2 * 3600_000;
const SECTIONS = ["needs", "active", "done", "hidden"];

function loadExpanded() {
  try {
    return new Set(JSON.parse(sessionStorage.getItem("agentHub.expanded") || "[]"));
  } catch {
    return new Set();
  }
}

const ui = {
  sessions: new Map(),
  items: [],
  hub: null,
  curator: null,
  settings: null,
  filter: "",
  showQuiet: localStorage.getItem("agentHub.showQuiet") === "1",
  tab: location.hash === "#agents" ? "agents" : "items",
  connectedOnce: false,
};
const cards = new Map();
const groupEls = new Map();
const rows = new Map();
const expanded = loadExpanded();
let renderQueued = false;

const $ = (sel) => document.querySelector(sel);

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// Element.replaceChildren() turns null into the text "null", so drop empty slots first.
function fill(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
}

// Agent text is markdown; show it as plain text (it is always inserted with textContent).
function plain(text) {
  return String(text ?? "")
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
    .replace(/\*\*|__|`/g, "");
}

const toMs = (v) => (typeof v === "number" ? v : /^\d+$/.test(String(v || "")) ? Number(v) : Date.parse(v || "") || 0);

function ago(value) {
  const t = toMs(value);
  if (!t) return "—";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const hours = Math.round(m / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

function agoSpan(value, prefix = "", suffix = "") {
  return h("span", { "data-ago": value ?? "", "data-prefix": prefix, "data-suffix": suffix }, prefix + ago(value) + suffix);
}

function tick() {
  for (const el of document.querySelectorAll("[data-ago]")) {
    el.textContent = (el.dataset.prefix || "") + ago(el.dataset.ago) + (el.dataset.suffix || "");
  }
}

function fmtNum(n) {
  if (n == null) return "—";
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(text, isError = false) {
  const el = $("#toast");
  el.textContent = text;
  el.className = isError ? "toast error" : "toast";
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 3500);
}

const sid = (id) => encodeURIComponent(id);

async function sendMessage(sessionId, text, mode) {
  await api(`/api/sessions/${sid(sessionId)}/messages`, { text, mode });
  toast(mode === "immediate" ? "Steering message sent" : "Message queued");
}

async function stopSession(sessionId, title) {
  if (!confirm(`Stop the current turn in "${title}"?`)) return;
  try {
    await api(`/api/sessions/${sid(sessionId)}/abort`, {});
    toast("Stop request sent");
  } catch (e) {
    toast(`Stop failed: ${e.message}`, true);
  }
}

async function cancelMessage(messageId) {
  try {
    await api(`/api/messages/${encodeURIComponent(messageId)}/cancel`, {});
  } catch (e) {
    toast(`Cancel failed: ${e.message}`, true);
  }
}

function messageRow(m) {
  const text = m.kind === "abort" ? "Stop request" : m.text || "";
  return h("li", { title: m.error ? `${text}\n\n${m.error}` : text },
    h("span", { class: `tag m-${m.status}` }, MSG_LABEL[m.status] || m.status),
    m.mode === "immediate" ? h("span", { class: "tag" }, "steer") : null,
    h("span", { class: "m-text" }, text),
    agoSpan(m.updatedAt),
    m.status === "pending" ? h("button", { class: "link", onclick: () => cancelMessage(m.id) }, "cancel") : null,
  );
}

async function loadActivity(sessionId, list) {
  try {
    const { activity } = await api(`/api/sessions/${sid(sessionId)}/activity?limit=60`);
    fill(list, ...activity.map((a) => h("li", {}, h("time", { title: a.ts }, new Date(a.ts).toLocaleTimeString()), plain(a.text))));
    if (!activity.length) fill(list, h("li", {}, "No activity recorded yet."));
  } catch (e) {
    fill(list, h("li", {}, `Could not load activity: ${e.message}`));
  }
}

function agentMeta(v) {
  return [
    STATE_LABEL[v.state] + (v.note ? ` (${v.note})` : ""),
    v.live ? "live" : FEED_LABEL[v.feed] || v.feed,
    v.isCoordinator ? "Project coordinator" : null,
    v.mode,
    v.model,
    v.tokens?.input || v.tokens?.output ? `${fmtNum(v.tokens.input)} in · ${fmtNum(v.tokens.output)} out` : null,
    v.context?.current && v.context?.limit ? `ctx ${Math.round((v.context.current / v.context.limit) * 100)}%` : null,
    v.branch ? `branch ${v.branch}` : null,
  ].filter(Boolean).join(" · ");
}

function agentRows(ids, limit = 6) {
  const out = [];
  for (const id of ids.slice(0, limit)) {
    const v = ui.sessions.get(id);
    if (!v) continue;
    out.push(
      h("div", { class: "pop-row" },
        h("span", { class: `dot s-${v.state}` }),
        h("div", { class: "pop-body" }, h("div", { class: "pop-title" }, v.title), h("div", { class: "pop-meta" }, agentMeta(v)), h("code", { class: "pop-id" }, v.id)),
      ),
    );
  }
  if (ids.length > limit) out.push(h("div", { class: "pop-more" }, `+${ids.length - limit} more`));
  return out;
}

// ---------------- "Working on" items ----------------

class ItemRow {
  constructor(key) {
    this.key = key;
    this.item = null;
    this.memberViews = [];
    this.target = null;
    this.optionsSig = "";
    this.dot = h("span", { class: "dot" });
    this.titleEl = h("span", { class: "item-title" });
    this.progressEl = h("span", { class: "item-progress" });
    this.agoEl = h("span", { class: "item-ago" });
    this.summaryEl = h("div", { class: "item-summary" });
    this.needEl = h("div", { class: "need" });
    this.popover = h("div", { class: "popover", role: "tooltip" });
    this.head = h("div", { class: "item-head", role: "button", tabindex: "0", "aria-expanded": "false" },
      this.dot,
      h("div", { class: "item-main" }, h("div", { class: "item-line" }, this.titleEl, this.progressEl, this.agoEl), this.summaryEl, this.needEl),
      this.popover,
    );
    this.head.addEventListener("click", () => this.toggle());
    this.head.addEventListener("keydown", (e) => {
      if (e.target !== this.head) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.toggle();
      }
    });

    this.nextEl = h("div", { class: "next" });
    this.needsFullEl = h("div", { class: "needs-full" });
    this.breakdownEl = h("ul", { class: "breakdown" });
    this.targetSel = h("select", { class: "target", "aria-label": "Send to" });
    this.targetSel.addEventListener("change", () => {
      this.target = this.targetSel.value;
      this.renderTarget();
      this.renderBreakdown();
    });
    this.textarea = h("textarea", { rows: "2", placeholder: "Message this agent…  (Ctrl+Enter = Steer now)" });
    this.textarea.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.send("immediate");
      }
    });
    this.steerBtn = h("button", { class: "btn primary", title: "Deliver now. It lands after the tool call that is currently running.", onclick: () => this.send("immediate") }, "Steer now");
    this.queueBtn = h("button", { class: "btn", title: "Queue it. The session picks it up when its current turn ends.", onclick: () => this.send("enqueue") }, "Queue");
    this.stopBtn = h("button", { class: "btn danger", title: "Abort the current turn", onclick: () => this.stop() }, "Stop");
    this.hintEl = h("div", { class: "hint" });
    this.msgsEl = h("ul", { class: "msgs" });
    this.composer = h("div", { class: "composer" },
      h("label", { class: "target-row" }, h("span", {}, "To"), this.targetSel),
      this.textarea,
      h("div", { class: "actions" }, this.steerBtn, this.queueBtn, this.stopBtn),
      this.hintEl,
      this.msgsEl,
    );
    this.activityList = h("ol", { class: "activity" });
    this.activity = h("details", { class: "more" }, h("summary", {}, "Activity"), this.activityList);
    this.activity.addEventListener("toggle", () => this.activity.open && this.target && loadActivity(this.target, this.activityList));
    this.pinBtn = h("button", { class: "btn small", onclick: () => this.override({ pinned: !this.item?.overrides.pinned }) });
    this.renameBtn = h("button", { class: "btn small", onclick: () => this.rename() }, "Rename");
    this.doneBtn = h("button", { class: "btn small", onclick: () => this.override({ done: !this.item?.overrides.done }) });
    this.hideBtn = h("button", { class: "btn small", onclick: () => this.override({ hidden: !this.item?.overrides.hidden }) });
    this.resetBtn = h("button", { class: "btn small", title: "Clear your pin, name, hide and done changes", onclick: () => this.override({ reset: true }) }, "Reset");
    this.sourceEl = h("span", { class: "item-source" });
    this.body = h("div", { class: "item-body" },
      this.nextEl,
      this.needsFullEl,
      this.breakdownEl,
      this.composer,
      this.activity,
      h("div", { class: "item-actions" }, this.pinBtn, this.renameBtn, this.doneBtn, this.hideBtn, this.resetBtn, this.sourceEl),
    );
    this.body.hidden = true;
    this.el = h("article", { class: "item", id: `item-${key}` }, this.head, this.body);
  }

  get open() {
    return expanded.has(this.key);
  }

  toggle() {
    if (this.open) expanded.delete(this.key);
    else expanded.add(this.key);
    sessionStorage.setItem("agentHub.expanded", JSON.stringify([...expanded]));
    this.render();
  }

  update(item) {
    const members = item.sessionIds.map((id) => ui.sessions.get(id));
    const same = this.item === item && members.length === this.memberViews.length && members.every((v, i) => v === this.memberViews[i]);
    this.item = item;
    this.memberViews = members;
    if (!same) this.render();
  }

  render() {
    const it = this.item;
    if (!it) return;
    const open = this.open;
    this.el.className = `item s-${it.status}${open ? " open" : ""}${it.overrides.pinned ? " pinned" : ""}`;
    this.head.setAttribute("aria-expanded", String(open));
    this.dot.className = `dot s-${it.status}`;
    this.dot.title = ITEM_LABEL[it.status] || it.status;
    this.titleEl.textContent = (it.overrides.pinned ? "★ " : "") + it.title;
    this.titleEl.title = it.title;
    this.progressEl.textContent = it.progress ? `${it.progress.done}/${it.progress.total} ${it.progress.unit}` : "";
    fill(this.agoEl, agoSpan(it.lastEventAt));
    this.agoEl.title = it.lastEventAt ? `Last update ${new Date(it.lastEventAt).toLocaleString()}` : "";
    const summary = plain(it.summary || "");
    this.summaryEl.textContent = summary;
    this.summaryEl.title = summary;
    this.summaryEl.hidden = !summary;

    const need = it.needs[0];
    const asker = (n) => (n.sessionId !== it.primarySessionId ? `${n.sessionTitle}: ` : "");
    if (need) {
      this.needEl.className = "need";
      const text = plain(asker(need) + need.text);
      fill(this.needEl,
        h("span", { class: "need-kind" }, WAIT_LABEL[need.kind] || "Needs you"),
        h("span", { class: "need-text", title: text }, text),
        it.needs.length > 1 ? h("span", { class: "need-more" }, `+${it.needs.length - 1} more`) : null,
        agoSpan(need.since, "waiting "),
      );
      this.needEl.hidden = false;
    } else if (it.error) {
      this.needEl.className = "need error";
      const text = plain((it.error.sessionId !== it.primarySessionId ? `${it.error.sessionTitle}: ` : "") + it.error.message);
      fill(this.needEl, h("span", { class: "need-kind" }, "Error"), h("span", { class: "need-text", title: text }, text));
      this.needEl.hidden = false;
    } else {
      this.needEl.hidden = true;
    }

    fill(this.popover, h("div", { class: "pop-head" }, it.sessionIds.length ? `Agents (${it.sessionIds.length})` : "No agents linked"), ...agentRows(it.sessionIds));

    this.body.hidden = !open;
    if (open) this.renderBody();
  }

  renderBody() {
    const it = this.item;
    this.nextEl.hidden = !it.nextStep;
    fill(this.nextEl, it.nextStep ? [h("strong", {}, "Next step: "), plain(it.nextStep)] : []);

    fill(this.needsFullEl, ...it.needs.map((n) =>
      h("div", { class: "wait" },
        h("div", { class: "wait-head" }, h("strong", {}, `${WAIT_LABEL[n.kind] || n.kind} from ${n.sessionTitle}`), agoSpan(n.since, "waiting ")),
        h("div", { class: "wait-text" }, plain(n.text)),
        n.choices?.length ? h("div", { class: "choices" }, n.choices.map((c) => h("span", { class: "choice" }, c))) : null,
        h("div", { class: "wait-hint" }, "Answer it in the Copilot app, or steer the agent below."),
      ),
    ));

    const ids = it.sessionIds;
    if (!ids.includes(this.target)) this.target = it.primarySessionId && ids.includes(it.primarySessionId) ? it.primarySessionId : ids[0] ?? null;
    const options = ids.map((id) => {
      const v = ui.sessions.get(id);
      return [id, v ? `${v.title} · ${STATE_LABEL[v.state] || v.state}${v.live ? "" : " · not connected"}` : id];
    });
    const sig = JSON.stringify(options);
    if (sig !== this.optionsSig) {
      this.optionsSig = sig;
      fill(this.targetSel, ...options.map(([id, label]) => h("option", { value: id }, label)));
    }
    if (this.target) this.targetSel.value = this.target;
    this.composer.hidden = !ids.length;

    this.renderBreakdown();
    this.renderTarget();

    this.pinBtn.textContent = it.overrides.pinned ? "★ Unpin" : "☆ Pin";
    this.doneBtn.textContent = it.overrides.done ? "Reopen" : "Mark done";
    this.hideBtn.textContent = it.overrides.hidden ? "Unhide" : "Hide";
    const o = it.overrides;
    this.resetBtn.hidden = !(o.pinned || o.hidden || o.done || o.title);
    fill(this.sourceEl,
      it.source === "curator"
        ? ["Curated", ui.curator?.overlayReceivedAt ? [" ", agoSpan(ui.curator.overlayReceivedAt, "", " ago")] : null]
        : "Auto-generated from your sessions",
      it.missingSessionIds?.length ? ` · ${it.missingSessionIds.length} linked session(s) not found` : null,
    );
  }

  renderBreakdown() {
    const it = this.item;
    const pickable = it.kind !== "session";
    fill(this.breakdownEl, ...it.breakdown.map((b) => {
      const v = b.sessionId ? ui.sessions.get(b.sessionId) : null;
      const canPick = pickable && b.sessionId && it.sessionIds.includes(b.sessionId);
      const li = h("li", { class: `${canPick ? "pick" : ""}${canPick && b.sessionId === this.target ? " target" : ""}`, title: v ? agentMeta(v) : null },
        h("span", { class: `dot s-${b.status}` }),
        h("span", { class: "bd-text" }, plain(b.text)),
        b.detail ? h("span", { class: "bd-detail", title: plain(b.detail) }, plain(b.detail)) : h("span", { class: "bd-detail" }),
        b.progress ? h("span", { class: "bd-meta" }, `${b.progress.done}/${b.progress.total}`) : null,
        b.lastEventAt ? h("span", { class: "bd-meta" }, agoSpan(b.lastEventAt)) : null,
      );
      if (canPick) {
        li.addEventListener("click", () => {
          this.target = b.sessionId;
          this.targetSel.value = b.sessionId;
          this.renderTarget();
          this.renderBreakdown();
          this.textarea.focus();
        });
      }
      return li;
    }));
    this.breakdownEl.hidden = !it.breakdown.length;
  }

  renderTarget() {
    const v = this.target ? ui.sessions.get(this.target) : null;
    this.stopBtn.disabled = !v?.live || !["working", "needs_input"].includes(v?.state);
    this.hintEl.textContent = v && !v.live
      ? "This agent's sidecar isn't connected. The message waits and is delivered the next time the session runs with the extension loaded."
      : "";
    fill(this.msgsEl, ...(v?.messages || []).slice(0, 3).map(messageRow));
    if (this.activity.open && this.target) {
      clearTimeout(this.activityTimer);
      this.activityTimer = setTimeout(() => loadActivity(this.target, this.activityList), 600);
    }
  }

  async send(mode) {
    const text = this.textarea.value.trim();
    if (!text || !this.target) return this.textarea.focus();
    this.steerBtn.disabled = this.queueBtn.disabled = true;
    try {
      await sendMessage(this.target, text, mode);
      this.textarea.value = "";
    } catch (e) {
      toast(`Send failed: ${e.message}`, true);
    } finally {
      this.steerBtn.disabled = this.queueBtn.disabled = false;
    }
  }

  stop() {
    const v = ui.sessions.get(this.target);
    if (v) stopSession(v.id, v.title);
  }

  async override(patch) {
    try {
      await api(`/api/items/${encodeURIComponent(this.key)}/override`, patch);
    } catch (e) {
      toast(`Could not update: ${e.message}`, true);
    }
  }

  rename() {
    const name = prompt("Rename this item. Leave it empty to go back to the generated name.", this.item?.title || "");
    if (name !== null) this.override({ title: name.trim() || null });
  }
}

function placeChildren(parent, desired, allowMove) {
  const wanted = new Set(desired);
  for (const el of [...parent.children]) if (!wanted.has(el)) el.remove();
  if (!allowMove) {
    for (const el of desired) if (el.parentNode !== parent) parent.append(el);
    return;
  }
  desired.forEach((el, i) => {
    if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null);
  });
}

const interacting = () => ["TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);

function renderItems() {
  const f = ui.filter.trim().toLowerCase();
  const matches = (it) =>
    !f || [it.title, it.summary, it.nextStep, ...it.sessionIds.map((id) => ui.sessions.get(id)?.title), ...it.needs.map((n) => n.text)]
      .some((x) => x && String(x).toLowerCase().includes(f));
  const bySection = Object.fromEntries(SECTIONS.map((s) => [s, []]));
  for (const it of ui.items) if (matches(it)) (bySection[it.section] || bySection.active).push(it);
  const allowMove = !interacting();
  for (const name of SECTIONS) {
    const els = bySection[name].map((it) => {
      let row = rows.get(it.key);
      if (!row) rows.set(it.key, (row = new ItemRow(it.key)));
      row.update(it);
      return row.el;
    });
    placeChildren($(`#list-${name}`), els, allowMove);
    $(`#cnt-${name}`).textContent = String(bySection[name].length);
  }
  $("#cnt-needs").hidden = !bySection.needs.length;
  $("#empty-needs").hidden = bySection.needs.length > 0 || !ui.connectedOnce;
  $("#empty-active").hidden = bySection.active.length > 0 || !ui.connectedOnce;
  $("#sec-done").hidden = !bySection.done.length;
  $("#sec-hidden").hidden = !bySection.hidden.length;
  const keys = new Set(ui.items.map((i) => i.key));
  for (const [key, row] of rows) {
    if (!keys.has(key)) {
      row.el.remove();
      rows.delete(key);
    }
  }

  const working = ui.items.filter((i) => i.section === "active" && i.status === "working").length;
  fill($("#counts"),
    bySection.needs.length ? h("span", { class: "count hot" }, h("b", {}, String(bySection.needs.length)), " need you") : null,
    h("span", { class: "count" }, h("b", {}, String(working)), " working"),
    h("span", { class: "count" }, h("b", {}, String(bySection.active.length)), " active"),
  );

  const c = ui.curator;
  fill($("#curatorNote"),
    c?.sessionId
      ? [`Items are curated by "${c.title}"`, c.overlayReceivedAt ? [", updated ", agoSpan(c.overlayReceivedAt, "", " ago")] : ", which hasn't sent a list yet", ". Press Refresh to regenerate."]
      : "Items are generated automatically from your sessions: one per Project, plus one per standalone session.",
  );
  const refresh = $("#refresh");
  refresh.disabled = !c?.sessionId;
  refresh.title = c?.sessionId
    ? `Ask the curator agent ("${c.title}") to regenerate the item list`
    : "No curator agent is configured. Set curator_session_id (see README).";
}

// ---------------- "All agents" cards ----------------

function feedTitle(v) {
  if (v.live) return `Sidecar connected${v.sidecar?.pid ? ` (pid ${v.sidecar.pid})` : ""}: live status, messages delivered immediately.`;
  if (v.sidecar?.lastSeen) return `Sidecar last seen ${ago(v.sidecar.lastSeen)} ago. Showing what the session log says.`;
  if (v.feed === "log") return "No sidecar in this session yet. Status comes from its events log (no live intent or idle signal).";
  return "No data from this session yet.";
}

class Card {
  constructor(id) {
    this.id = id;
    this.v = null;
    this.titleEl = h("h3", { class: "title" });
    this.pillsEl = h("div", { class: "pills" });
    this.waitingEl = h("div", { class: "waiting" });
    this.outcomeEl = h("div", { class: "outcome" });
    this.intentEl = h("div", { class: "intent" });
    this.progressEl = h("div", { class: "progress" });
    this.metaEl = h("div", { class: "meta" });
    this.textarea = h("textarea", { rows: "2", placeholder: "Message this session…  (Ctrl+Enter = Steer now)" });
    this.textarea.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.send("immediate");
      }
    });
    this.steerBtn = h("button", { class: "btn primary", onclick: () => this.send("immediate") }, "Steer now");
    this.queueBtn = h("button", { class: "btn", onclick: () => this.send("enqueue") }, "Queue");
    this.stopBtn = h("button", { class: "btn danger", onclick: () => this.v && stopSession(this.v.id, this.v.title) }, "Stop");
    this.hintEl = h("div", { class: "hint" });
    this.msgsEl = h("ul", { class: "msgs" });
    this.activityList = h("ol", { class: "activity" });
    this.activity = h("details", { class: "more" }, h("summary", {}, "Activity"), this.activityList);
    this.activity.addEventListener("toggle", () => this.activity.open && loadActivity(this.id, this.activityList));
    this.el = h("article", { class: "card", id: `card-${id}` },
      h("div", { class: "card-head" }, this.titleEl, this.pillsEl),
      this.waitingEl,
      this.outcomeEl,
      this.intentEl,
      this.progressEl,
      this.metaEl,
      h("div", { class: "composer" }, this.textarea, h("div", { class: "actions" }, this.steerBtn, this.queueBtn, this.stopBtn), this.hintEl, this.msgsEl),
      this.activity,
      h("div", { class: "card-foot" }, h("code", { class: "sid", title: "Session id" }, id)),
    );
  }

  update(v) {
    if (this.v === v) return;
    this.v = v;
    this.el.dataset.state = v.state;
    this.el.classList.toggle("coordinator", !!v.isCoordinator);
    this.titleEl.textContent = v.title;
    this.titleEl.title = `${v.title}\n${v.id}`;
    fill(this.pillsEl,
      h("span", { class: `pill s-${v.state}` }, STATE_LABEL[v.state] || v.state, v.note ? ` · ${v.note}` : ""),
      h("span", { class: `feed f-${v.feed}`, title: feedTitle(v) }, FEED_LABEL[v.feed] || v.feed),
      v.isCoordinator ? h("span", { class: "tag" }, "Project coordinator") : null,
      v.mode ? h("span", { class: "tag" }, v.mode) : null,
      v.subagents?.length ? h("span", { class: "tag", title: v.subagents.map((s) => s.name).join(", ") }, `${v.subagents.length} sub-agent${v.subagents.length > 1 ? "s" : ""}`) : null,
    );
    fill(this.waitingEl, ...v.waiting.map((w) =>
      h("div", { class: "wait" },
        h("div", { class: "wait-head" }, h("strong", {}, WAIT_LABEL[w.kind] || w.kind, w.subagent ? " (sub-agent)" : ""), agoSpan(w.since, "waiting ")),
        h("div", { class: "wait-text" }, plain(w.text)),
        w.choices?.length ? h("div", { class: "choices" }, w.choices.map((c) => h("span", { class: "choice" }, c))) : null,
      ),
    ));
    if (v.state === "error" && v.error) {
      this.outcomeEl.className = "outcome error";
      fill(this.outcomeEl, h("strong", {}, "Error: "), plain(v.error.message) || "unknown error");
    } else if (v.state === "done" && v.task) {
      this.outcomeEl.className = "outcome done";
      fill(this.outcomeEl, h("strong", {}, "Done: "), plain(v.task.summary) || "task complete");
    } else {
      fill(this.outcomeEl);
    }
    const said = plain(v.lastAssistant?.text);
    fill(this.intentEl,
      v.intent ? h("div", { class: "now" }, v.intent) : null,
      said ? h("div", { class: "said", title: said }, said) : v.lastUser?.text ? h("div", { class: "said" }, `Last ask: ${plain(v.lastUser.text)}`) : null,
    );
    const t = v.todos;
    if (t?.total) {
      const pct = Math.round((t.done / t.total) * 100);
      const bar = h("span");
      bar.style.width = `${pct}%`;
      const current = t.inProgress?.[0] ? `▶ ${t.inProgress[0]}` : t.blocked?.[0] ? `✗ blocked: ${t.blocked[0]}` : "";
      fill(this.progressEl,
        h("div", { class: "bar" }, bar),
        h("div", { class: "progress-label" }, h("span", { class: "current", title: current }, current), h("span", {}, `${t.done}/${t.total} todos`)),
      );
    } else {
      fill(this.progressEl);
    }
    const tool = v.lastTool ? plain(`${v.lastTool.name}${v.lastTool.detail ? `: ${v.lastTool.detail}` : ""}`) : null;
    fill(this.metaEl,
      tool ? h("span", { class: `tool${v.lastTool.running ? " running" : ""}`, title: tool }, tool) : null,
      h("span", {}, "updated ", agoSpan(v.lastEventAt, "", " ago")),
      v.model ? h("span", {}, v.model) : null,
      v.tokens?.input || v.tokens?.output ? h("span", {}, `${fmtNum(v.tokens.input)} in · ${fmtNum(v.tokens.output)} out`) : null,
      v.branch ? h("span", { title: v.cwd || "" }, `branch ${v.branch}`) : null,
    );
    this.stopBtn.disabled = !v.live || !["working", "needs_input"].includes(v.state);
    this.hintEl.textContent = v.live ? "" : "Sidecar not connected. Messages wait and are delivered the next time this session runs with the extension loaded.";
    fill(this.msgsEl, ...v.messages.map(messageRow));
    if (this.activity.open) {
      clearTimeout(this.activityTimer);
      this.activityTimer = setTimeout(() => loadActivity(this.id, this.activityList), 800);
    }
  }

  async send(mode) {
    const text = this.textarea.value.trim();
    if (!text) return this.textarea.focus();
    try {
      await sendMessage(this.id, text, mode);
      this.textarea.value = "";
    } catch (e) {
      toast(`Send failed: ${e.message}`, true);
    }
  }
}

function groupEl(g) {
  let ge = groupEls.get(g.id);
  if (!ge) {
    const label = h("h2");
    const kind = h("span", { class: "group-kind" });
    const stats = h("span", { class: "group-stats" });
    const grid = h("div", { class: "grid" });
    ge = { root: h("section", { class: "group" }, h("div", { class: "group-head" }, label, kind, stats), grid), label, kind, stats, grid };
    groupEls.set(g.id, ge);
  }
  return ge;
}

const isQuiet = (v) =>
  !(v.attention || v.live || v.isCoordinator || v.isRunning === true || Date.now() - toMs(v.lastEventAt) < QUIET_MS);

function renderAgents() {
  const all = [...ui.sessions.values()];
  const f = ui.filter.trim().toLowerCase();
  const matches = (v) => !f || [v.title, v.id, v.group.label, v.intent, v.cwd, v.branch, v.repo].some((x) => x && String(x).toLowerCase().includes(f));
  const visible = all.filter((v) => matches(v) && (ui.showQuiet || !isQuiet(v)));
  const counts = {};
  for (const v of visible) counts[v.state] = (counts[v.state] || 0) + 1;
  const hidden = all.filter(matches).length - visible.length;
  fill($("#counts"),
    ...STATE_ORDER.filter((s) => counts[s]).map((s) => h("span", { class: "count" }, h("b", {}, String(counts[s])), ` ${STATE_LABEL[s].toLowerCase()}`)),
    hidden > 0 ? h("span", { class: "count", title: "Not running and quiet for 2h+. Use 'Show not running'." }, `${hidden} hidden`) : null,
  );
  const byGroup = new Map();
  for (const v of visible) {
    let g = byGroup.get(v.group.id);
    if (!g) byGroup.set(v.group.id, (g = { ...v.group, items: [] }));
    g.items.push(v);
  }
  const kindRank = { project: 0, coordinator: 1, repo: 2, other: 3 };
  const ordered = [...byGroup.values()].sort((a, b) => (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9) || String(a.label).localeCompare(String(b.label)));
  const allowMove = !interacting();
  const roots = [];
  for (const g of ordered) {
    g.items.sort((a, b) => (b.id === g.id) - (a.id === g.id) || (a.state === "offline") - (b.state === "offline") || String(a.title).localeCompare(String(b.title)));
    const ge = groupEl(g);
    ge.label.textContent = g.label;
    ge.kind.textContent = GROUP_KIND[g.kind] || "";
    ge.kind.hidden = !GROUP_KIND[g.kind];
    const working = g.items.filter((v) => v.state === "working").length;
    ge.stats.textContent = `${g.items.length} session${g.items.length > 1 ? "s" : ""}${working ? ` · ${working} working` : ""}`;
    placeChildren(ge.grid, g.items.map((v) => {
      let card = cards.get(v.id);
      if (!card) cards.set(v.id, (card = new Card(v.id)));
      card.update(v);
      return card.el;
    }), allowMove);
    roots.push(ge.root);
  }
  placeChildren($("#groups"), roots, allowMove);
  for (const [id, card] of cards) {
    if (!ui.sessions.has(id)) {
      card.el.remove();
      cards.delete(id);
    }
  }
  $("#empty").hidden = visible.length > 0 || !ui.connectedOnce;
}

// ---------------- shell ----------------

function render() {
  renderQueued = false;
  if (ui.locked) return;
  const items = ui.tab === "items";
  $("#itemsView").hidden = !items;
  $("#agentsView").hidden = items;
  $("#tabItems").classList.toggle("on", items);
  $("#tabAgents").classList.toggle("on", !items);
  document.body.classList.toggle("tab-agents", !items);
  if (items) renderItems();
  else renderAgents();
  const needs = ui.items.filter((i) => i.section === "needs").length;
  document.title = needs ? `(${needs}) Agent Hub` : "Agent Hub";
  const live = [...ui.sessions.values()].filter((v) => v.live).length;
  const appDb = ui.hub?.appDb;
  $("#footer").textContent =
    `Agent Hub ${ui.hub?.version ?? ""} · ${ui.sessions.size} sessions tracked · ${live} live sidecar${live === 1 ? "" : "s"} · ` +
    `app DB: ${appDb?.ok ? "read OK" : appDb?.error || "not read"} · items from the last ${ui.settings?.item_cutoff_days ?? "?"} days`;
}

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  // rAF is paused in background tabs; keep the tab title (needs-you count) fresh anyway.
  if (document.hidden) setTimeout(render, 250);
  else requestAnimationFrame(render);
}

function setTab(tab) {
  ui.tab = tab;
  history.replaceState(null, "", tab === "agents" ? "#agents" : location.pathname);
  render();
}

function setConn(state) {
  const el = $("#conn");
  el.className = `conn ${state ? "on" : "off"}`;
  el.title = state ? "Live: connected to the hub" : "Disconnected from the hub. Retrying…";
}

function showLocked() {
  ui.locked = true;
  $("#locked").hidden = false;
  $("#itemsView").hidden = true;
  $("#agentsView").hidden = true;
  setConn(false);
}

function applyItems(payload) {
  ui.items = payload.items || [];
  ui.curator = payload.curator || null;
  ui.settings = payload.settings || null;
}

function connect() {
  const es = new EventSource("/api/stream");
  es.addEventListener("snapshot", (e) => {
    const snap = JSON.parse(e.data);
    ui.hub = snap.hub;
    ui.sessions = new Map(snap.sessions.map((v) => [v.id, v]));
    applyItems(snap);
    ui.connectedOnce = true;
    setConn(true);
    scheduleRender();
  });
  es.addEventListener("session", (e) => {
    const v = JSON.parse(e.data);
    ui.sessions.set(v.id, v);
    scheduleRender();
  });
  es.addEventListener("remove", (e) => {
    ui.sessions.delete(JSON.parse(e.data).id);
    scheduleRender();
  });
  es.addEventListener("items", (e) => {
    applyItems(JSON.parse(e.data));
    scheduleRender();
  });
  es.onopen = () => setConn(true);
  es.onerror = async () => {
    setConn(false);
    if (es.readyState !== EventSource.CLOSED) return;
    try {
      const res = await fetch("/api/state", { credentials: "same-origin" });
      if (res.status === 401) return showLocked();
    } catch {}
    setTimeout(connect, 3000);
  };
}

async function boot() {
  $("#tabItems").addEventListener("click", () => setTab("items"));
  $("#tabAgents").addEventListener("click", () => setTab("agents"));
  $("#filter").addEventListener("input", (e) => {
    ui.filter = e.target.value;
    scheduleRender();
  });
  const quiet = $("#showQuiet");
  quiet.checked = ui.showQuiet;
  quiet.addEventListener("change", () => {
    ui.showQuiet = quiet.checked;
    localStorage.setItem("agentHub.showQuiet", quiet.checked ? "1" : "0");
    scheduleRender();
  });
  $("#refresh").addEventListener("click", async () => {
    try {
      const r = await api("/api/curator/refresh", {});
      toast(r.deduplicated ? "A refresh request is already on its way to the curator" : "Asked the curator to refresh the item list");
    } catch (e) {
      toast(e.message, true);
    }
  });
  for (const id of ["sec-done", "sec-hidden"]) {
    const el = document.getElementById(id);
    el.open = sessionStorage.getItem(`agentHub.${id}`) === "1";
    el.addEventListener("toggle", () => sessionStorage.setItem(`agentHub.${id}`, el.open ? "1" : "0"));
  }
  render();
  try {
    const res = await fetch("/api/state", { credentials: "same-origin" });
    if (res.status === 401) return showLocked();
  } catch {
    setConn(false);
  }
  connect();
  setInterval(tick, 1000);
  setInterval(scheduleRender, 30_000);
}

boot();
