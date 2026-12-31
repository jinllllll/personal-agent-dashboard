"use strict";
// Agent Hub dashboard (v0.3). Plain DOM, no dependencies, no build step.
// The hub serves this page with a strict CSP (script-src 'self'; style-src 'self'): nothing here uses
// inline scripts, style attributes or innerHTML. Dynamic sizes go through the CSSOM, which CSP allows.
(() => {
  const DAY = 86_400_000;
  const app = document.getElementById("app");
  const toastBox = document.getElementById("toasts");
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);
  const AGENT_ICONS = ["briefcase", "chart", "megaphone", "building", "people", "scale", "code", "bug", "sparkle", "robot", "book",
    "shield", "calendar", "mail", "search", "rocket", "flask", "database", "clock", "repeat", "chat", "globe"];
  const AGENT_COLORS = ["green", "purple", "orange", "slate", "blue", "yellow", "pink", "teal", "red", "indigo"];
  const COLUMNS = [
    { id: "queued", label: "Queued", tone: "grey", empty: "Nothing scheduled in the next 24 hours" },
    { id: "working", label: "Working", tone: "blue", empty: "No agent is working right now" },
    { id: "review", label: "To review", tone: "orange", empty: "Nothing to review" },
    { id: "needs", label: "Needs you", tone: "purple", empty: "Nothing needs you" },
    { id: "done", label: "Done", tone: "green", empty: "Nothing finished in this range" },
  ];
  const COLUMN_LABEL = Object.fromEntries(COLUMNS.map((c) => [c.id, c.label]));
  const COLUMN_ORDER = { needs: 0, working: 1, review: 2, queued: 3, done: 4 };
  // UX's colour map: one state, one word and one tone on every page. Purple is only for what waits on you (Needs you),
  // orange for results to review, red for failures, yellow (with an icon) for warnings; unread dots and flags are ink.
  const TONE = { needs: "purple", working: "blue", review: "orange", idle: "grey", done: "green", queued: "grey", failed: "red", warning: "yellow" };
  const STATUS_LABEL = { needs: "Needs you", working: "Working", review: "To review", idle: "Idle", done: "Done", queued: "Queued", failed: "Failed" };
  const NEED_LABEL = { question: "Question", elicitation: "Input request", plan: "Plan", permission: "Permission", automation: "Blocked automation" };
  const TYPE_LABEL = { question: "Question", elicitation: "Input request", permission: "Permission", plan: "Plan", automation: "Blocked automation", result: "Result", pr: "Pull request", error: "Error" };
  // What waits on you, the hub's BLOCKING (hub/model.mjs): an automation the app won't run until you act counts too.
  const BLOCKING = new Set(["question", "plan", "permission", "elicitation", "automation"]);
  const PLAN_ACTION = { exit_only: "Approve plan only", interactive: "Approve & implement", autopilot: "Approve & autopilot", autopilot_fleet: "Approve & fleet" };
  const RESULT_KIND = { handoff: "Handoff", task_complete: "Task complete", message: "Final message", error: "Error" };
  const ACTIVITY = {
    user: ["user", "slate"], agent: ["chat", "blue"], intent: ["bolt", "blue"], handoff: ["forward", "orange"], message: ["send", "blue"],
    pr: ["pr", "green"], edit: ["edit", "yellow"], search: ["search", "slate"], shell: ["terminal", "slate"], mcp: ["plug", "purple"],
    tool: ["tool", "slate"], error: ["alert", "red"], permission: ["shield", "purple"], question: ["help", "purple"], plan: ["list", "purple"],
    subagent: ["robot", "indigo"], done: ["check", "green"], stop: ["stop", "red"], start: ["play", "green"],
  };
  const REVIEW_TABS = [
    { id: "all", label: "All", types: null },
    { id: "questions", label: "Questions", types: ["question", "elicitation", "permission"] },
    { id: "plans", label: "Plans", types: ["plan"] },
    { id: "results", label: "Results", types: ["result", "error"] },
    { id: "prs", label: "PRs", types: ["pr"] },
  ];
  // What the overview shows: agents you prompted today or this week, what you flagged, or everything in view.
  const SCOPES = [
    { id: "today", label: "Today", sub: "you prompted today", word: "today", empty: ["You haven't prompted an agent today", "Agents you message today, in Copilot or from here, show up in Today. Switch to This week or All to see the rest."] },
    { id: "week", label: "This week", sub: "you prompted this week", word: "this week", empty: ["You haven't prompted an agent this week", "Agents you message show up here for 7 days. Switch to All to see everything in view."] },
    { id: "flagged", label: "Flagged", sub: "flagged", word: "flagged", empty: ["Nothing is flagged", "Flag an agent or a task with its flag button to keep it here, whenever you last touched it."] },
    { id: "all", label: "All", sub: "in view", word: "in view", empty: ["No agents in view yet", "Projects, automations, workflows and sessions show up here as soon as they do something."] },
  ];

  // ---------- DOM ----------

  const PROPS = new Set(["value", "checked", "selected", "disabled", "multiple", "readOnly"]);
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") el.className = v;
        else if (k === "style") for (const [p, val] of Object.entries(v)) el.style.setProperty(p, val);
        else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
        else if (PROPS.has(k)) el[k] = v;
        else el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const c of kids.flat(Infinity)) {
      if (c === null || c === undefined || c === false || c === "") continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const C = (cx, cy, r) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
  const ICONS = {
    logo: `${C(12, 12, 2.6)}${C(5.5, 5.5, 1.8)}${C(18.5, 5.5, 1.8)}${C(5.5, 18.5, 1.8)}${C(18.5, 18.5, 1.8)}M10.2 10.2 6.8 6.8M13.8 10.2l3.4-3.4M10.2 13.8l-3.4 3.4M13.8 13.8l3.4 3.4`,
    grid: "M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z",
    review: `${C(12, 12, 9)}M8 12.3l2.7 2.7L16 9.7`,
    calendar: "M4 6.5h16V20H4zM4 10.5h16M8.5 3.5v4M15.5 3.5v4",
    usage: "M4 4v16h16M7.5 15l3.5-4 3 2.5 5-6",
    settings: `M4 7h8.5M16.5 7H20M4 17h2.5M10.5 17H20${C(14.5, 7, 2)}${C(8.5, 17, 2)}`,
    bell: "M6 16.5v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0",
    sparkle: { fill: true, d: "M12 2.5c.7 4.6 2.9 6.8 7.5 7.5-4.6.7-6.8 2.9-7.5 7.5-.7-4.6-2.9-6.8-7.5-7.5 4.6-.7 6.8-2.9 7.5-7.5zM19 15.5c.3 1.9 1.1 2.7 3 3-1.9.3-2.7 1.1-3 3-.3-1.9-1.1-2.7-3-3 1.9-.3 2.7-1.1 3-3z" },
    search: `${C(11, 11, 6.5)}M20 20l-4.3-4.3`,
    plus: "M12 5v14M5 12h14",
    people: `${C(9, 8, 3.2)}M3 19.5c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5${C(17, 9, 2.4)}M16.5 14c2.7 0 4.5 2 4.5 4.8`,
    user: `${C(12, 8, 4)}M4.5 20.5c0-4 3.4-6.5 7.5-6.5s7.5 2.5 7.5 6.5`,
    back: "M19 12H5M11 6l-6 6 6 6",
    forward: "M5 12h14M13 6l6 6-6 6",
    close: "M6 6l12 12M18 6 6 18",
    check: "M5 12.5l4.5 4.5L19 7.5",
    checks: "M2.5 12.5l4 4L14 8.5M10.5 15.5l1 1L21 7",
    send: "M21 3 10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5z",
    stop: "M7 7h10v10H7z",
    edit: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4",
    external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
    refresh: "M20 11.5A8 8 0 1 1 17.6 6M20 4v5h-5",
    undo: "M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
    clock: `${C(12, 12, 9)}M12 7.5V12l3 2`,
    terminal: "M3.5 5h17v14h-17zM7 9.5l3 2.5-3 2.5M12.5 15H17",
    file: "M6.5 3h7.5l4 4v14h-11.5zM14 3v4h4M9.5 13h5M9.5 17h5",
    pr: `${C(6, 6, 2.2)}${C(6, 18, 2.2)}${C(18, 18, 2.2)}M6 8.2v7.6M18 15.8V9.5a3 3 0 0 0-3-3h-4M13 4l-2.5 2.5L13 9`,
    chat: "M4 5h16v11H10l-4.5 3.5V16H4z",
    alert: "M12 3.5 2.5 20h19zM12 10v4.5M12 17.2h.01",
    shield: "M12 3l7.5 3v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6z",
    help: `${C(12, 12, 9)}M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.1 1-1.1 1.8v.3M12 17h.01`,
    list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
    play: "M7.5 5v14l11-7z",
    tool: "M15 3.5a5 5 0 0 0-4.6 7L3.5 17.4l3.1 3.1 6.9-6.9a5 5 0 0 0 7-4.6l-3 1.5-3-3z",
    plug: "M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v4",
    bolt: "M13 2.5 4.5 14H12l-1 7.5L19.5 10H12z",
    moon: "M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z",
    flag: "M5 21V4M5 4.5c2.3-1.4 4.6-1.4 7 0s4.7 1.4 7 0V13c-2.3 1.4-4.6 1.4-7 0s-4.7-1.4-7 0",
    eyeOff: "M3 3l18 18M10.6 6.1c.5-.1.9-.1 1.4-.1 5 0 9 6 9 6a16 16 0 0 1-2.7 3.3M6.6 6.6C4.2 8.1 3 12 3 12s4 6 9 6c1.6 0 3-.4 4.3-1.1",
    dot: C(12, 12, 3),
    briefcase: "M4 8h16v11.5H4zM9 8V5.5h6V8M4 13h16",
    chart: "M5 20v-8M10 20V5M15 20v-6M20 20v-10",
    megaphone: "M4 10v4h3.5L16 18.5v-13L7.5 10zM19 9.5a3.5 3.5 0 0 1 0 5M7.5 14l1.2 5.5H11L10 14",
    building: "M5.5 21V4h9v17M14.5 9H19v12M3 21h18M8.5 8h3M8.5 12h3M8.5 16h3",
    scale: "M12 3.5v17M7.5 20.5h9M4.5 7h15M7.5 7l-3 7h6zM16.5 7l-3 7h6z",
    code: "M9 7l-5 5 5 5M15 7l5 5-5 5",
    bug: "M8 10h8v5a4 4 0 0 1-8 0zM9.5 10V8.5a2.5 2.5 0 0 1 5 0V10M4 13.5h4M16 13.5h4M5 8.5l3 2M19 8.5l-3 2M5 19.5l3-2.5M19 19.5l-3-2.5",
    robot: "M5 9h14v10.5H5zM12 5.5V9M12 4.5h.01M9.5 13.5h.01M14.5 13.5h.01M9.5 16.5h5M3 13v3M21 13v3",
    book: "M5 4.5h12.5V20H7a2 2 0 0 1-2-2zM5 18a2 2 0 0 1 2-2h10.5",
    mail: "M3.5 6h17v12h-17zM3.5 7l8.5 6 8.5-6",
    rocket: "M12 2.5c2.9 2 4.5 5.2 4.5 9.5v4.5h-9V12c0-4.3 1.6-7.5 4.5-9.5zM7.5 13.5l-3 3v3h3M16.5 13.5l3 3v3h-3M12 9.5h.01M10.5 19.5h3",
    flask: "M9 3h6M10 3v6.5L5 18.5a1.8 1.8 0 0 0 1.6 2.5h10.8a1.8 1.8 0 0 0 1.6-2.5L14 9.5V3M7.5 15h9",
    database: "M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3zM5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3",
    repeat: "M17 2.5l3 3-3 3M4 11.5v-2a4 4 0 0 1 4-4h12M7 21.5l-3-3 3-3M20 12.5v2a4 4 0 0 1-4 4H4",
    globe: `${C(12, 12, 9)}M3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9M12 3C9.5 5.5 8.2 8.5 8.2 12s1.3 6.5 3.8 9`,
    sun: `${C(12, 12, 4)}M12 2.5v2M12 19.5v2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M2.5 12h2M19.5 12h2M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4`,
    grip: { fill: true, d: `${C(9, 6, 1.5)}${C(15, 6, 1.5)}${C(9, 12, 1.5)}${C(15, 12, 1.5)}${C(9, 18, 1.5)}${C(15, 18, 1.5)}` },
    more: { fill: true, d: `${C(5.5, 12, 1.7)}${C(12, 12, 1.7)}${C(18.5, 12, 1.7)}` },
    ban: `${C(12, 12, 9)}M5.6 5.6l12.8 12.8`,
    bellOff: "M8.2 6.4A6 6 0 0 1 18 11.5v4M6 11.5v5l-1.5 2h13M10 20.5a2 2 0 0 0 4 0M3.5 3.5l17 17",
    link: "M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2",
    arrowUp: "M12 19V5M6 11l6-6 6 6",
    arrowDown: "M12 5v14M6 13l6 6 6-6",
    trash: "M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5M14 11v5",
    target: `${C(12, 12, 9)}${C(12, 12, 5)}${C(12, 12, 1.2)}`,
    inbox: "M4 13.5h4.5l1.5 2.5h4l1.5-2.5H20M4 13.5 6.5 5h11l2.5 8.5V19H4z",
  };
  const SVG_NS = "http://www.w3.org/2000/svg";
  function icon(name, cls) {
    const def = ICONS[name] || ICONS.dot;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", cls ? `ic ${cls}` : "ic");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", typeof def === "string" ? def : def.d);
    if (def.fill) {
      path.setAttribute("fill", "currentColor");
      path.setAttribute("stroke", "none");
    }
    svg.append(path);
    return svg;
  }

  // ---------- formatting ----------

  const ms = (iso) => (iso ? Date.parse(iso) || 0 : 0);
  const enc = encodeURIComponent;
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
  const cut = (s, n) => {
    const t = String(s ?? "");
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const clampPct = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
  function fmtNum(n) {
    const v = Number(n) || 0;
    if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 1e4 ? 0 : 1)}K`;
    return String(v);
  }
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  function ago(iso) {
    const t = ms(iso);
    if (!t) return "";
    const d = Math.max(0, Date.now() - t);
    if (d < 45_000) return "just now";
    if (d < 3_600_000) return `${Math.round(d / 60_000)} min`;
    if (d < DAY) return `${Math.round(d / 3_600_000)} h`;
    return `${Math.round(d / DAY)} d`;
  }
  function agoText(iso) {
    const a = ago(iso);
    return !a || a === "just now" ? a : `${a} ago`;
  }
  const clockOnly = (iso) => (ms(iso) ? new Date(ms(iso)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "");
  function timeLabel(iso) {
    const t = ms(iso);
    if (!t) return "";
    const d = new Date(t);
    const now = new Date();
    const time = clockOnly(iso);
    if (sameDay(d, now)) return time;
    if (sameDay(d, new Date(now.getTime() + DAY))) return `tomorrow ${time}`;
    if (sameDay(d, new Date(now.getTime() - DAY))) return `yesterday ${time}`;
    return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} ${time}`;
  }
  function dayHeading(iso) {
    const d = new Date(ms(iso));
    const now = new Date();
    if (sameDay(d, now)) return "Today";
    if (sameDay(d, new Date(now.getTime() - DAY))) return "Yesterday";
    return d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
  }
  function dayLabel(key) {
    const [y, m, d] = String(key).split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString([], { weekday: "short" });
  }
  function dur(span) {
    const m = Math.max(1, Math.round(span / 60_000));
    if (m < 60) return `${m} min`;
    const hrs = Math.floor(m / 60);
    return m % 60 ? `${hrs} h ${m % 60} min` : `${hrs} h`;
  }
  function prName(url) {
    const gh = /^https?:\/\/[^/]+\/[^/]+\/([^/]+)\/pull\/(\d+)/i.exec(url);
    if (gh) return `${gh[1]}#${gh[2]}`;
    const ado = /_git\/([^/]+)\/pullrequest\/(\d+)/i.exec(url);
    return ado ? `${ado[1]}#${ado[2]}` : cut(url.replace(/^https:\/\//, ""), 40);
  }
  // REV-5: a pull request a session opened reads "repo#N", on any host.
  const prRefText = (p) => (p.number && p.repo ? `${String(p.repo).split("/").pop()}#${p.number}` : prName(p.url));
  const baseName = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);

  // ---------- atoms ----------

  const pill = (tone, text) => h("span", { class: `pill t-${tone}` }, h("i", { class: "pdot" }), text);
  const statusPill = (status) => pill(TONE[status] || "grey", STATUS_LABEL[status] || status);
  function bar(pct, tone) {
    return h("div", { class: "bar" }, h("i", { class: `bar-fill t-${tone}`, style: { width: `${clampPct(pct)}%` } }));
  }
  // P4: progress is a todo list's steps, said in words ("3 of 5 steps"); a bar only ever sits beside those words.
  const stepsText = (todo) => (todo?.total ? `${todo.done} of ${todo.total} steps` : null);
  function stepsBar(todo, tone = "blue") {
    if (!todo?.total) return null;
    const text = stepsText(todo);
    return h("div", { class: "steps-line", title: todo.current ? `Now: ${todo.current}` : null },
      h("span", { class: "steps-text" }, text),
      h("div", { class: "bar", role: "progressbar", "aria-label": text, "aria-valuemin": "0", "aria-valuemax": String(todo.total), "aria-valuenow": String(todo.done) },
        h("i", { class: `bar-fill t-${tone}`, style: { width: `${clampPct((todo.done / todo.total) * 100)}%` } })));
  }
  function avatar(agent, size = "md") {
    return h("span", { class: `av av-${size} c-${agent?.color || "slate"}`, title: size === "xs" ? agent?.name : null }, icon(agent?.icon || "sparkle"));
  }
  const stat = (n, label) => h("div", { class: "stat" }, h("div", { class: "stat-n" }, n), h("div", { class: "stat-l" }, label));
  const onEnter = (fn) => (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      fn(e);
    }
  };
  // The app's browser canvas doesn't hand ghapp:// links to Windows, so the hub opens them for us. The href stays,
  // and is followed as a fallback when the hub can't open it.
  const GHAPP_SESSION = /^ghapp:\/\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
  async function openInApp(e, url) {
    const m = GHAPP_SESSION.exec(url);
    if (!m) return;
    e.preventDefault();
    if (!(await openThroughHub(m[1], e.currentTarget))) window.location.href = url;
  }

  // ---------- the four atoms ----------
  // Pages build their status words, rows, empty or health lines and Copilot links from these, so one state has one
  // word and one tone everywhere (B1 converts the pages it touches; later batches the rest).

  // 1. The status pill (statusPill above) and an item's pill: purple names a request (it waits on you), orange a
  //    result to review, red a failure.
  function itemPill(i) {
    if (i.type === "error") return pill("red", "Failed");
    if (BLOCKING.has(i.type)) return pill("purple", TYPE_LABEL[i.type] || "Needs you");
    // D2: a result that asks you something. Outlined, because it's a guess (or Atlas's flag), not a request.
    if (i.ask) {
      return h("span", { class: "pill t-orange pill-outline", title: i.ask.by === "atlas" ? `${atlasName()} says it asks you something` : "Its last paragraph seems to ask you something (the hub's guess)" },
        h("i", { class: "pdot" }), "Asks you");
    }
    return pill("orange", i.type === "pr" ? "PR to review" : "To review");
  }
  // What a row says about an item: the question it asks you, else its first line.
  const itemLine = (i) => (i.ask?.text ? `“${i.ask.text}”` : i.line || i.text || null);

  // 2. The row: avatar, name and pill, one line of text, a time on the right. The whole row opens the session in
  //    Copilot (Enter too); without a session it opens `fallback`, the hub's own page.
  function itemRow({ agent, name, pill: tag = null, via = null, text = null, meta = null, sessionId, fallback = null, cls = "", extra = null, before = null, key = null }) {
    const open = (e) => {
      before?.();
      openSession(e, sessionId, fallback);
    };
    return h("div", {
      class: `hrow${cls ? ` ${cls}` : ""}`,
      role: "button",
      tabindex: "0",
      "data-key": key || (sessionId ? `${sessionId}|${name}` : null),
      // Where a click goes is part of what the page shows, so a changed target is never skipped as "nothing changed".
      "data-session": sessionId || null,
      title: sessionId ? "Open in Copilot" : "Open its page",
      onclick: open,
      onkeydown: (e) => e.target === e.currentTarget && onEnter(open)(e),
    },
    avatar(agent, "sm"),
    h("div", { class: "hrow-body" },
      h("div", { class: "hrow-top" }, h("span", { class: "hrow-name" }, name), tag, via ? h("span", { class: "hrow-via" }, via) : null),
      text ? h("div", { class: "hrow-text" }, text) : null,
      extra),
    h("div", { class: "hrow-meta" }, meta),
    icon("external", "hrow-go"));
  }

  // 3. The empty or health line: a flat icon and one line, with an optional action.
  function infoLine(text, { ic = "checks", tone = "green", action = null, cls = "" } = {}) {
    return h("div", { class: `info-line t-${tone}${cls ? ` ${cls}` : ""}` }, icon(ic), h("span", { class: "grow" }, text), action);
  }

  // 4. The Copilot link: a click opens the session in the Copilot app, where you act, and reads its result (it leaves
  //    To review, and the toast's Undo puts it back). "Details" (detailsLink) is the sibling link to the hub's page.
  function openInCopilot(sessionId, cls = "btn ghost", label = "Open in Copilot") {
    if (!sessionId) return null;
    const url = `ghapp://sessions/${enc(sessionId)}`;
    return h("a", {
      class: cls,
      href: url,
      title: "Open this session in the GitHub Copilot app",
      "aria-label": label || "Open in Copilot",
      onclick: (e) => {
        e.stopPropagation();
        openInApp(e, url);
      },
    }, icon("external"), label);
  }
  const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  async function openThroughHub(sessionId, btn = null) {
    const res = await act(btn, () => api("POST", "/api/open-in-copilot", { session_id: sessionId }));
    if (!res) return false;
    if (res.read) {
      toast("Opened in the Copilot app. Its result left To review.", "ok", {
        label: "Undo",
        run: () => act(null, () => api("POST", `/api/tasks/${enc(res.read)}/review`, { action: "reopen" }), "Back in To review"),
      });
    } else toast("Opened in the Copilot app");
    return true;
  }
  /**
   * One click into the Copilot app: opens the session through the hub. Without a session, or when the hub can't open
   * it, the hub's own page opens instead (an app canvas blocks ghapp:// links, so following one wouldn't help).
   */
  async function openSession(e, sessionId, fallback) {
    e?.preventDefault();
    e?.stopPropagation();
    if (sessionId && SESSION_UUID.test(sessionId) && (await openThroughHub(sessionId))) return true;
    if (fallback) go(fallback);
    return false;
  }
  // A small link to the hub's own page, inside a card or row whose click opens Copilot.
  const detailsLink = (href) => h("a", { class: "details-link", href, title: "Open its page in the hub", onclick: (e) => e.stopPropagation() }, "Details");

  // 5. The agent row (UX-6): a row about an agent opens it in Copilot, where you act (Enter too); its Details link opens
  //    the hub's page. With no session to open (an automation whose session is gone), the row isn't a link: it shows
  //    what it knows (its error, inline) and Details.
  function agentRowProps(a, cls, sessionId = null, key = null) {
    const sid = sessionId || (a ? agentSession(a) : null);
    if (!sid || !SESSION_UUID.test(sid)) return { class: cls, "data-key": key };
    const open = (e) => openSession(e, sid, a ? agentHref(a.key) : null);
    return {
      class: `${cls} clickable`,
      role: "button",
      tabindex: "0",
      "data-key": key,
      "data-session": sid,
      title: `Open ${a?.name || "it"} in Copilot`,
      onclick: open,
      onkeydown: (e) => e.target === e.currentTarget && onEnter(open)(e),
    };
  }
  function emptyCard(title, text, ...actions) {
    return h("section", { class: "card empty-card" }, h("h2", { class: "col-title" }, title), text ? h("p", { class: "muted" }, text) : null,
      actions.length ? h("div", { class: "row gap" }, actions) : null);
  }

  // Safe Markdown subset: paragraphs, headings, lists, tables, quotes, code, bold and https/ghapp links.
  const SAFE_URL = /^(https:\/\/|ghapp:\/\/)[^\s<>"']+$/;
  function link(url, text) {
    if (!SAFE_URL.test(url)) return document.createTextNode(text || url);
    return h("a", {
      href: url,
      target: url.startsWith("https://") ? "_blank" : null,
      rel: "noopener noreferrer",
      onclick: (e) => {
        e.stopPropagation();
        openInApp(e, url);
      },
    }, text || url);
  }
  const prLink = (p) => h("a", {
    class: `pr-chip${p.state ? ` pr-${p.state}` : ""}`,
    href: p.url,
    target: "_blank",
    rel: "noopener noreferrer",
    title: `${p.repo || prName(p.url)}${p.number ? ` #${p.number}` : ""}${p.state ? `: ${p.state}` : ""}`,
    onclick: (e) => e.stopPropagation(),
  }, icon("pr"), prRefText(p), p.state ? h("span", { class: "pr-state" }, ` · ${p.state}`) : null);
  // The app's references to sessions, PRs and other items, as chips: a session's opens it in Copilot.
  const REF_TAG = /^<copilot-ref\b([^>]*?)\/?>(?:([^<]*)<\/copilot-ref>)?$/;
  function refChip(tag) {
    const m = REF_TAG.exec(tag);
    const attr = (name) => (m ? new RegExp(`\\b${name}="([^"]*)"`).exec(m[1])?.[1] ?? null : null);
    const kind = attr("kind");
    const target = attr("target-id");
    const label = attr("label") || m?.[2]?.trim() || target || kind || "reference";
    if (kind === "session" && SESSION_UUID.test(target || "")) {
      const url = `ghapp://sessions/${target}`;
      return h("a", { class: "ref-chip", href: url, title: "Open in Copilot", onclick: (e) => {
        e.stopPropagation();
        openInApp(e, url);
      } }, icon("external"), label);
    }
    if (target && SAFE_URL.test(target)) return h("a", { class: "ref-chip", href: target, target: "_blank", rel: "noopener noreferrer", onclick: (e) => e.stopPropagation() }, icon(kind === "pr" ? "pr" : "external"), label);
    return h("span", { class: "ref-chip" }, label);
  }
  const INLINE = /(<copilot-ref\b[^>]*?\/>|<copilot-ref\b[^>]*>[^<]*<\/copilot-ref>|<\/?copilot-ref\b[^>]*>)|(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\([^)\s]+\))|((?:https:\/\/|ghapp:\/\/)[^\s<>"'`)\]]+)/g;
  function inline(text) {
    const out = [];
    let last = 0;
    for (const m of text.matchAll(INLINE)) {
      if (m.index > last) out.push(text.slice(last, m.index));
      const tok = m[0];
      if (m[1]) {
        // A stray opening or closing tag says nothing on its own.
        if (/\/>$/.test(tok) || (/<\/copilot-ref>$/.test(tok) && !tok.startsWith("</"))) out.push(refChip(tok));
      } else if (m[2]) out.push(h("code", {}, tok.slice(1, -1)));
      else if (m[3]) out.push(h("strong", {}, tok.slice(2, -2)));
      else if (m[4]) {
        const parts = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
        out.push(link(parts[2], parts[1]));
      } else {
        let url = tok;
        let trail = "";
        while (/[.,;:!?]$/.test(url)) {
          trail = url.slice(-1) + trail;
          url = url.slice(0, -1);
        }
        out.push(link(url), trail);
      }
      last = m.index + tok.length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }
  const LIST_RE = /^\s*([-*+]|\d+[.)])\s+/;
  const TABLE_RE = /^\s*\|.*\|\s*$/;
  const SEP_RE = /^\s*\|?\s*:?-{2,}/;
  function md(src, cls = "md") {
    const root = h("div", { class: cls });
    const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
    let para = [];
    const flush = () => {
      if (para.length) root.append(h("p", {}, inline(para.join(" "))));
      para = [];
    };
    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        flush();
        const buf = [];
        for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) buf.push(lines[i]);
        i++;
        root.append(h("pre", {}, h("code", {}, buf.join("\n"))));
      } else if (/^#{1,6}\s+/.test(line)) {
        flush();
        const level = Math.min(6, line.match(/^#+/)[0].length + 2);
        root.append(h(`h${level}`, {}, inline(line.replace(/^#+\s+/, ""))));
        i++;
      } else if (LIST_RE.test(line)) {
        flush();
        const list = h(/^\s*\d/.test(line) ? "ol" : "ul");
        for (; i < lines.length && LIST_RE.test(lines[i]); i++) {
          const item = lines[i].replace(LIST_RE, "");
          const box = /^\[( |x|X)\]\s+/.exec(item);
          list.append(h("li", {}, box ? h("span", { class: `tbox${box[1].trim() ? " on" : ""}` }) : null, inline(box ? item.slice(box[0].length) : item)));
        }
        root.append(list);
      } else if (TABLE_RE.test(line)) {
        flush();
        const rows = [];
        for (; i < lines.length && TABLE_RE.test(lines[i]); i++) rows.push(lines[i]);
        const header = rows.length > 1 && SEP_RE.test(rows[1]);
        const cells = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        const body = rows.filter((r) => !SEP_RE.test(r));
        root.append(h("div", { class: "table-wrap" }, h("table", {}, body.map((r, k) => h("tr", {}, cells(r).map((c) => h(header && k === 0 ? "th" : "td", {}, inline(c))))))));
      } else if (/^\s*>/.test(line)) {
        flush();
        const buf = [];
        for (; i < lines.length && /^\s*>/.test(lines[i]); i++) buf.push(lines[i].replace(/^\s*>\s?/, ""));
        root.append(h("blockquote", {}, inline(buf.join(" "))));
      } else if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
        flush();
        root.append(h("hr"));
        i++;
      } else if (!line.trim()) {
        flush();
        i++;
      } else {
        para.push(line.trim());
        i++;
      }
    }
    flush();
    return root;
  }

  // ---------- state ----------

  let S = null; // latest /api/state payload
  let D = { agents: new Map(), tasks: new Map(), items: new Map() };
  let stateVer = 0;
  const conn = { online: null, auth: true };
  // The stream's 15-second heartbeat: when the hub last computed its model, how its app-data reads go, live sidecars.
  const beat = { data: null, heardAt: 0, retryAt: 0 };
  const ui = {
    route: parseRoute(),
    agent: "all", // pipeline agent filter
    scope: SCOPES.some((x) => x.id === localStorage.getItem("agenthub.scope")) ? localStorage.getItem("agenthub.scope") : "today",
    // P5: Team shows a roster of small cards, or the big cards (remembered).
    teamView: localStorage.getItem("agenthub.teamView") === "cards" ? "cards" : "roster",
    // D10: the stacked pipeline's lanes opened past their first three cards.
    openLanes: new Set(),
    // Team's pinned always-on cards whose line is opened to the whole bubble and the rest.
    aoOpen: new Set(),
    rtab: "all", // review tab
    picked: new Map(), // agent key -> selected task id
    expanded: new Set(),
    feedAll: false, // activity feed: highlights only, or every tool call
    editing: null, // the priority whose text is being edited
    editFrom: "text", // where its editor was opened: its text, or its ⋯ menu ("more")
    diaryEdit: false,
    reviewEdit: null, // the week whose review text is being edited
    // The one-page home: which of its collapsible parts are open.
    homeOverdue: false,
    homeDone: false,
    homeMore: false,
    homeEarlier: false,
    // Today's leftovers checklist: all of them, or the newest five, and which are ticked to keep.
    carryAll: false,
    carrySel: new Set(),
    // Today's Needs you from people: every open request or the first five, and which folded group is open (none).
    reqAll: false,
    reqGroup: null,
  };
  const drag = { id: null }; // the priority being dragged
  const drafts = new Map(); // text typed into inputs, kept across re-renders
  const prefillsApplied = new Set(); // Settings choices prefilled from a command-line link, each applied once
  const sent = new Map(); // review item id -> time an answer was posted from this page
  const cache = { task: new Map(), activity: new Map(), week: new Map(), sessions: new Map(), access: new Map(), jury: new Map(), app: new Map() };
  const overlays = []; // close functions, topmost last

  const orchName = () => S?.settings?.orchestrator_name || S?.orchestrator?.name || "Atlas";
  const isBlocking = (i) => BLOCKING.has(i.type);
  const needsText = (n) => `${n} need${n === 1 ? "s" : ""} you`;
  const isSent = (id) => Date.now() - (sent.get(id) || 0) < 120_000;
  const theme = () => localStorage.getItem("agenthub.theme") || "light";
  function effectiveTheme() {
    const t = theme();
    if (t !== "system") return t;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  // The theme on the page, and its theme-color: the page's background, which Edge uses for the title bar only of a site
  // installed as an app (the Agent Hub window, Edge's plain app window, keeps Edge's own).
  function applyTheme() {
    const t = effectiveTheme();
    document.documentElement.dataset.theme = t;
    const bar = document.querySelector('meta[name="theme-color"]');
    const color = t === "dark" ? "#08090b" : "#e6e7eb";
    if (bar && bar.getAttribute("content") !== color) bar.setAttribute("content", color);
  }

  function setState(payload) {
    S = payload;
    D = {
      agents: new Map(S.model.agents.map((a) => [a.key, a])),
      tasks: new Map(S.model.tasks.map((t) => [t.id, t])),
      items: new Map(S.model.review.items.map((i) => [i.id, i])),
    };
    stateVer += 1;
    beat.heardAt = Date.now();
    conn.online = true;
    conn.auth = true;
    scheduleRender();
    paintBell();
    paintPalette();
  }

  // ---------- hub API ----------

  async function api(method, url, body) {
    let res;
    try {
      res = await fetch(url, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error("The hub isn't reachable right now.");
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) {
      const err = new Error(data?.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function toast(text, tone = "ok", action = null) {
    const el = h("div", { class: `toast toast-${tone}`, role: "status" }, h("span", {}, text),
      action ? h("button", {
        class: "toast-act",
        onclick: () => {
          el.remove();
          action.run();
        },
      }, action.label) : null);
    toastBox.append(el);
    const life = action ? 8000 : tone === "error" ? 6000 : 3500;
    setTimeout(() => el.classList.add("out"), life);
    setTimeout(() => el.remove(), life + 500);
  }

  /** Runs a user action: disables its button meanwhile and reports success or the hub's error. */
  async function act(btn, fn, ok) {
    // A disabled button loses focus. If it had it, it gets it back when the action is done, or what took its place does.
    const had = btn && document.activeElement === btn ? focusOf(btn) : null;
    if (btn) btn.disabled = true;
    try {
      const result = await fn();
      if (ok) toast(typeof ok === "function" ? ok(result) : ok);
      stateVer += 1;
      return result || {};
    } catch (err) {
      toast(err.message, "error");
      return null;
    } finally {
      if (btn) btn.disabled = false;
      if (had && (!document.activeElement || document.activeElement === document.body)) {
        if (btn.isConnected) btn.focus({ preventScroll: true });
        else refocus(had);
      }
    }
  }

  /** Cached GET for page details; refetched when the hub state changes, at most every `gap` ms. */
  function ensure(map, key, url, gap = 2500) {
    let c = map.get(key);
    if (!c) {
      c = { data: null, error: null, loading: false, at: 0, ver: -1, timer: null };
      map.set(key, c);
    }
    if (c.loading || c.ver === stateVer) return c;
    const wait = c.at + gap - Date.now();
    if (wait > 0) {
      if (!c.timer) {
        c.timer = setTimeout(() => {
          c.timer = null;
          scheduleRender();
        }, wait + 20);
      }
      return c;
    }
    c.loading = true;
    c.at = Date.now();
    c.ver = stateVer;
    api("GET", url)
      .then((data) => {
        c.data = data;
        c.error = null;
      }, (err) => {
        c.error = err;
      })
      .finally(() => {
        c.loading = false;
        scheduleRender();
      });
    return c;
  }

  // ---------- live connection ----------

  let stream = null;
  function connect() {
    stream?.close();
    stream = new EventSource("/api/stream");
    stream.addEventListener("state", (e) => {
      try {
        setState(JSON.parse(e.data));
      } catch {}
    });
    stream.addEventListener("tick", (e) => {
      try {
        beat.data = JSON.parse(e.data);
        beat.heardAt = Date.now();
        paintFresh();
      } catch {}
    });
    stream.onerror = () => {
      probe();
    };
  }

  /** "Updated 10:42" from the hub's heartbeat. Amber once nothing has been heard for a minute, or the app's data is old. */
  function freshness() {
    const b = beat.data;
    const at = b?.computedAt || (beat.heardAt ? new Date(beat.heardAt).toISOString() : null);
    if (!at) return { text: "Connecting…", stale: false, title: "" };
    if (Date.now() - beat.heardAt > 60_000) {
      return { text: `Updated ${clockOnly(at)}`, stale: true, title: `Nothing from the hub since ${clockOnly(at)}. Reconnecting; what you see may be out of date.` };
    }
    if (b?.appDb?.ok && b.appDb.error) {
      return {
        text: `App data from ${clockOnly(b.appDb.at)}`,
        stale: true,
        title: `The hub can't read the Copilot app's data right now (${cut(b.appDb.error, 160)}). Projects, automations and titles are as of ${clockOnly(b.appDb.at)}.`,
      };
    }
    return { text: `Updated ${clockOnly(at)}`, stale: false, title: "The hub pushes changes as they happen and checks in every 15 seconds." };
  }

  /** Repaints the freshness stamp and the live-sidecar count in place, without a full render. */
  function paintFresh() {
    const el = document.getElementById("fresh");
    if (el) {
      const f = freshness();
      el.textContent = f.text;
      el.title = f.title;
      el.classList.toggle("stale", f.stale);
      // Team's toolbar shows it only when it's stale.
      if (el.dataset.quiet) el.hidden = !f.stale;
    }
    const live = document.getElementById("live-sidecars");
    if (live && beat.data) live.textContent = String(beat.data.liveSidecars);
  }

  async function probe() {
    try {
      const res = await fetch("/api/state", { cache: "no-store", credentials: "same-origin" });
      if (res.status === 401) {
        conn.auth = false;
        conn.online = true;
        stream?.close();
        render(true);
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      setState(await res.json());
      if (!stream || stream.readyState === EventSource.CLOSED) connect();
    } catch {
      if (conn.online !== false) {
        conn.online = false;
        render(true);
      }
    }
  }

  // ---------- rendering ----------

  const pointer = { down: false };
  document.addEventListener("pointerdown", () => {
    pointer.down = true;
  }, true);
  const release = () => setTimeout(() => {
    pointer.down = false;
  }, 0);
  document.addEventListener("pointerup", release, true);
  document.addEventListener("pointercancel", release, true);

  /** True while a re-render would disturb the user (mid-click, an open select, a text selection). */
  function busy() {
    // A re-render mid-drag would drop the row being dragged.
    if (pointer.down || drag.id) return true;
    const a = document.activeElement;
    if (a && a.tagName === "SELECT" && app.contains(a)) return true;
    const sel = document.getSelection();
    const typing = a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA");
    return !!(sel && !sel.isCollapsed && sel.anchorNode && app.contains(sel.anchorNode) && !typing);
  }

  let queued = false;
  let deferredSince = 0;
  let lastPage = "";
  let lastSig = "";
  function scheduleRender() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => render(false));
  }
  const rerender = () => render(true);

  function render(force) {
    queued = false;
    if (!force && busy()) {
      deferredSince ||= Date.now();
      if (Date.now() - deferredSince < 20_000) {
        setTimeout(scheduleRender, 400);
        return;
      }
    }
    deferredSince = 0;
    applyTheme();
    if (!S || !conn.auth) {
      lastSig = "";
      app.replaceChildren(bootScreen());
      return;
    }
    const pageKey = `${ui.route.page}:${ui.route.key || ""}`;
    let page;
    try {
      page = (PAGES[ui.route.page] || PAGES.today)();
    } catch (err) {
      console.error(err);
      page = emptyCard("This page hit a snag", String(err?.message || err));
    }
    const main = h("main", { class: `main page-${ui.route.page}`, id: "main", tabindex: "-1", "data-scroll": `main:${pageKey}` }, page);
    // The one-page home has no rail: everything it offers is on the page, and a button leads back.
    const home = ui.route.page === "home";
    // A11Y-6: "Skip to content" is the first Tab stop on every page.
    const skip = h("a", {
      class: "skip-link",
      href: "#",
      onclick: (e) => {
        e.preventDefault();
        document.getElementById("main")?.focus();
      },
    }, "Skip to content");
    const frame = h("div", { class: `frame${home ? " home-frame" : ""}${conn.online === false ? " is-offline" : ""}` },
      skip, home ? null : rail(), h("div", { class: "content" }, home ? homeHeader() : header(), banners(), main));
    const needs = S.model.counts.needs;
    document.title = needs ? `(${needs}) Agent Hub` : "Agent Hub";
    // A push that changes nothing on this page leaves the page alone, so focus, selection and the reading position stay.
    const sig = signature(frame);
    if (!force && pageKey === lastPage && sig === lastSig) return;
    const snap = pageKey === lastPage ? snapshot() : null;
    lastPage = pageKey;
    lastSig = sig;
    app.replaceChildren(frame);
    if (snap) restore(snap);
  }

  /** What a rendered page shows: its markup plus the form state that markup doesn't carry. */
  function signature(root) {
    let sig = root.outerHTML;
    for (const el of root.querySelectorAll("input, select, textarea, option")) sig += `\u0001${el.value}${el.checked ? 1 : 0}${el.selected ? 1 : 0}`;
    return sig;
  }

  const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";
  /**
   * A stable name for a focusable element, so focus finds its way back after a render replaces the page: its own key,
   * else the key of the row or card it sits in plus what it is (a link's target, a button's label).
   */
  function focusName(el) {
    if (el.dataset.key) return `key:${el.dataset.key}`;
    const owner = el.closest("[data-key], [data-id]");
    const label = el.getAttribute("aria-label") || (el.tagName === "A" ? "" : (el.textContent || "").trim().slice(0, 40));
    return [owner ? owner.dataset.key || owner.dataset.id : "", el.tagName, el.getAttribute("href") || "", label].join("|");
  }

  /** Where focus is, in terms a re-render can find again: a draft's key, else its name and the keyed rows around it. */
  function focusOf(a) {
    if (!a || a === document.body || !app.contains(a)) return null;
    if (a.dataset?.k) return { k: a.dataset.k, s: a.selectionStart, e: a.selectionEnd };
    const name = focusName(a);
    const same = [...app.querySelectorAll(FOCUSABLE)].filter((x) => focusName(x) === name);
    // The keyed rows and cards around it, nearest first: if it goes, focus moves to the nearest one that's left.
    const owners = [];
    for (let o = a.closest("[data-key], [data-id]"); o; o = o.parentElement?.closest("[data-key], [data-id]")) owners.push(o.dataset.key || o.dataset.id);
    return { name, n: Math.max(0, same.indexOf(a)), owners };
  }
  function snapshot() {
    const focus = focusOf(document.activeElement);
    const scroll = {};
    for (const el of app.querySelectorAll("[data-scroll]")) scroll[el.dataset.scroll] = [el.scrollTop, el.scrollLeft];
    return { focus, scroll };
  }
  /** Puts focus back where focusOf found it, or on what took its place. */
  function refocus(f) {
    if (!f) return;
    let el = null;
    if (f.k) el = app.querySelector(`[data-k="${CSS.escape(f.k)}"]`);
    else {
      const same = [...app.querySelectorAll(FOCUSABLE)].filter((x) => focusName(x) === f.name);
      el = same[Math.min(f.n, same.length - 1)] || null;
      // The control changed (Flag became Unflag, say) or went: focus its row or card instead, or the nearest one around
      // it that's left, or else the page, instead of losing focus.
      for (const key of el ? [] : f.owners || []) {
        const owner = app.querySelector(`[data-key="${CSS.escape(key)}"], [data-id="${CSS.escape(key)}"]`);
        el = owner ? (owner.matches(FOCUSABLE) ? owner : owner.querySelector(FOCUSABLE)) : null;
        if (el) break;
      }
      if (!el) el = document.getElementById("main");
    }
    if (!el) return;
    el.focus({ preventScroll: true });
    try {
      if (f.s != null) el.setSelectionRange(f.s, f.e);
    } catch {}
  }
  function restore(snap) {
    for (const el of app.querySelectorAll("[data-scroll]")) {
      const v = snap.scroll[el.dataset.scroll];
      if (v) [el.scrollTop, el.scrollLeft] = v;
    }
    refocus(snap.focus);
  }

  /** An input or textarea whose text survives re-renders (kept in `drafts` under key `k`). */
  function draftInput(tag, k, props = {}) {
    const el = h(tag, { ...props, "data-k": k, value: drafts.get(k) ?? props.value ?? "" });
    el.addEventListener("input", () => drafts.set(k, el.value));
    return el;
  }

  // ---------- routing ----------

  function parseRoute() {
    const raw = location.hash.replace(/^#\/?/, "");
    const [path, query = ""] = raw.split("?");
    let parts;
    try {
      parts = path.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      parts = [];
    }
    const q = new URLSearchParams(query);
    // Today is the landing page; the team overview moved to #/team in 0.5.
    if (!parts.length) return { page: "today" };
    if (parts[0] === "home") return { page: "home" };
    if (parts[0] === "team") return { page: "overview" };
    if (parts[0] === "week") return { page: "week", key: parts[1] || null };
    if (parts[0] === "agent" && parts[1]) return { page: "agent", key: parts[1], task: q.get("task") };
    if (parts[0] === "review") return { page: "review", item: parts[1] || null };
    // `npm run atlas` and `npm run curator` print a Settings link that prefills the choice (it isn't saved until Save).
    if (parts[0] === "settings") return { page: "settings", prefill: { atlas: q.get("atlas"), curator: q.get("curator") } };
    if (["schedule", "usage"].includes(parts[0])) return { page: parts[0] };
    return { page: "today" };
  }
  function go(hash) {
    if (location.hash === hash) {
      ui.route = parseRoute();
      rerender();
    } else {
      location.hash = hash;
    }
  }
  function replaceRoute(hash) {
    history.replaceState(null, "", hash);
    ui.route = parseRoute();
  }
  window.addEventListener("hashchange", () => {
    ui.route = parseRoute();
    closeBell();
    rerender();
  });
  const agentHref = (key, taskId) => `#/agent/${enc(key)}${taskId ? `?task=${enc(taskId)}` : ""}`;
  const reviewHref = (id) => `#/review/${enc(id)}`;
  /** The hub's own page for a pipeline card: its question or result in the review queue, else its agent page. */
  function hubTaskHref(t) {
    // A Project's card opens the sub-session (or coordinator) it's about.
    const need = t.needs?.[0];
    if (t.column === "needs" && need) return reviewHref(`${need.taskId || t.id}#${need.requestId}`);
    const own = t.kind === "project" ? t.focus?.taskId : t.id;
    // Only queued results open in the review queue: a Project's sub-session results go to its coordinator instead.
    const queued = t.kind === "project" || t.cardId === t.id || t.role === "coordinator";
    if (t.column === "review" && t.result && own && queued) return reviewHref(`${own}#result`);
    return agentHref(t.agentKey, own);
  }
  function openTask(t) {
    go(hubTaskHref(t));
  }
  // Where Peter can act, for the click that opens Copilot: the session something waits on him in, a Project's own
  // conversation, or the session itself.
  function taskSession(t) {
    return t?.needs?.[0]?.sessionId || t?.sessionId || null;
  }
  function agentSession(a) {
    if (!a) return null;
    const waiting = S.model.review.items.filter((i) => i.agentKey === a.key && isBlocking(i) && i.sessionId).sort((x, y) => ms(x.since) - ms(y.since))[0];
    if (waiting) return waiting.sessionId;
    if (a.targetSessionId) return a.targetSessionId;
    // "Other sessions" is a bucket, not one conversation.
    if (a.key === "other") return null;
    const latest = S.model.tasks.filter((t) => t.agentKey === a.key && t.kind === "session").sort((x, y) => ms(y.lastEventAt) - ms(x.lastEventAt))[0];
    return latest?.sessionId || null;
  }
  const openAgent = (e, a) => openSession(e, agentSession(a), agentHref(a.key));
  // Whether a session is running a turn now (not just connected): Steer and Stop only make sense then.
  const sessionWorking = (id) => !!id && S.model.tasks.some((t) => t.sessionId === id && t.kind === "session" && t.state === "working");

  // ---------- scope and flags ----------

  /** The overview's current scope: its agents, pipeline cards, its share of Needs you and To review, and what it leaves out. */
  function scopeNow() {
    const s = S.model.scopes?.[ui.scope] || S.model.scopes?.all;
    return { agents: new Set(s?.agents || []), tasks: new Set(s?.tasks || []), needs: s?.needs ?? 0, review: s?.review ?? 0, moreNeeds: s?.moreNeeds || 0 };
  }
  function setScope(id) {
    ui.scope = id;
    localStorage.setItem("agenthub.scope", id);
    rerender();
  }
  function flagButton(flagged, what, send, cls = "flag-btn") {
    const label = `${flagged ? "Unflag" : "Flag"} ${what}`;
    return h("button", {
      class: `${cls}${flagged ? " on" : ""}`,
      title: label,
      "aria-label": label,
      "aria-pressed": flagged ? "true" : "false",
      onclick: (e) => {
        // Flag buttons sit inside clickable cards and links.
        e.preventDefault();
        e.stopPropagation();
        act(e.currentTarget, () => send(!flagged), flagged ? `Unflagged ${what}` : `Flagged ${what}`);
      },
    }, icon("flag"));
  }
  const flagAgent = (a, cls) => flagButton(!!a.flagged, a.name, (on) => api("POST", `/api/agents/${enc(a.key)}/override`, { flagged: on }), cls);
  const flagTask = (id, flagged, title, cls) => flagButton(!!flagged, cut(title || "this task", 60), (on) => api("POST", `/api/tasks/${enc(id)}/flag`, { flagged: on }), cls);

  // ---------- chrome ----------

  function initials() {
    const u = S?.hub?.user;
    const name = String(u?.name || u?.login || "").trim();
    if (!name) return "Me";
    const words = name.split(/[\s._-]+/).filter(Boolean);
    return (words.length > 1 ? words[0][0] + words[words.length - 1][0] : name.slice(0, 2)).toUpperCase();
  }

  function rail() {
    const page = ui.route.page;
    const c = S.model.counts;
    const P = S.planner;
    // The review queue's badge: purple when something needs you, else orange for results to review; its label has both.
    const both = `${needsText(c.needs)} · ${c.review} to review${c.asks ? ` (${c.asks} ${c.asks === 1 ? "asks" : "ask"} you)` : ""}`;
    const badge = c.needs ? h("span", { class: "badge t-purple", title: both }, c.needs)
      : c.review ? h("span", { class: "badge t-orange", title: both }, c.review) : null;
    // Today's dot: purple when a priority's agent needs you; ink when it's time to plan or wrap up, or a nudge is unread.
    const todayDot = P && (P.attention || P.nudges.unread || P.counts.needs)
      ? h("i", { class: `rail-dot ${P.counts.needs ? "t-purple" : "t-ink"}` }) : null;
    // UX-4: each item says what it is under its icon; Week, the weekly review, sits under Today.
    const item = (id, ic, label, extra, href = `#/${id}`, on = page === id, title = label) => h("a", {
      class: `rail-item${on ? " on" : ""}`,
      href,
      title,
      "aria-label": title,
      "aria-current": on ? "page" : null,
    }, icon(ic), h("span", { class: "rail-label", "aria-hidden": "true" }, label), extra);
    return h("nav", { class: "rail", "aria-label": "Pages" },
      h("a", { class: "logo", href: "#/", title: "Agent Hub", "aria-label": "Agent Hub: Today" }, icon("logo")),
      h("div", { class: "rail-items" },
        // A11Y-7: Today's dot is said, not only shown.
        item("today", "sun", "Today", todayDot, "#/", page === "today",
          todayDot ? `Today: ${P.counts.needs ? "an agent on your list needs you" : "needs your attention"}` : "Today"),
        item("week", "target", "Week", null, "#/week", page === "week", "Weekly review"),
        item("team", "grid", "Team", null, "#/team", page === "overview" || page === "agent", "Your AI team"),
        item("review", "review", "Review", badge, "#/review", page === "review", `Review queue: ${both}`),
        item("schedule", "calendar", "Schedule"),
        item("usage", "usage", "Usage"),
        item("settings", "settings", "Settings"),
        item("home", "file", "Home", null, "#/home", page === "home", "One-page home")),
      h("div", { class: "me", title: S.hub.user?.name || S.hub.user?.login || "You" }, initials()));
  }

  function titles() {
    const visible = scopeNow().agents.size;
    const home = h("a", { href: "#/" }, "Agent Hub");
    const sep = h("span", { class: "sep", "aria-hidden": "true" }, "›");
    switch (ui.route.page) {
      case "today": return [[home, sep, h("span", {}, S.planner ? longDate(S.planner.date) : "Today")], greeting()];
      case "week": return [[home, sep, h("a", { href: "#/" }, "Today"), h("span", { class: "sep", "aria-hidden": "true" }, "›"), h("span", {}, "Week")], "Weekly review"];
      case "agent": {
        const a = D.agents.get(ui.route.key);
        return [[home, sep, h("a", { href: "#/team" }, "Team"), h("span", { class: "sep", "aria-hidden": "true" }, "›"),
          h("span", {}, a ? (a.kind === "project" ? "Project" : a.kind === "automation" ? "Automation" : a.kind === "workflow" ? "Workflow" : "Agent") : "Agent")], a?.name || "Agent"];
      }
      case "review": return [[home, sep, h("span", {}, "Review")], "Review queue"];
      case "schedule": return [[home, sep, h("span", {}, "Schedule")], "Schedule"];
      case "usage": return [[home, sep, h("span", {}, "Usage")], "Usage"];
      case "settings": return [[home, sep, h("span", {}, "Settings")], "Settings"];
      default: return [[home, sep, h("span", {}, `Team · ${plural(visible, "agent")}`)], "Team"];
    }
  }

  function header() {
    // Team has one slim toolbar instead (teamHeader).
    if (ui.route.page === "overview") return teamHeader();
    const [crumbs, title] = titles();
    return h("header", { class: "head" },
      h("div", { class: "head-l" }, h("div", { class: "crumbs" }, crumbs), h("h1", { class: "title" }, title)),
      headTools());
  }

  /** A header's right end: the "Updated" stamp, Ask Atlas and the bell. `quiet` shows the stamp only when it's stale. */
  function headTools(quiet = false) {
    const { needs, review } = S.model.counts;
    // The bell's dot means only what waits on you. Results to review and nudges are listed inside, quietly.
    const label = needs ? needsText(needs) : "Nothing needs you";
    const f = freshness();
    const askName = `Ask ${orchName()} anything (${IS_MAC ? "⌘K" : "Ctrl+K"})`;
    return h("div", { class: "head-r" },
      h("span", { class: `fresh${f.stale ? " stale" : ""}`, id: "fresh", title: f.title, "data-quiet": quiet ? "1" : null, hidden: quiet && !f.stale }, f.text),
      // A11Y-5: named even when the panel is too narrow for its words.
      h("button", { class: "ask", "data-key": "ask", "aria-label": askName, title: askName, "aria-keyshortcuts": IS_MAC ? "Meta+K" : "Control+K", "aria-haspopup": "dialog", onclick: () => openPalette() },
        icon("sparkle", "spark"), h("span", { class: "ask-text", "aria-hidden": "true" }, `Ask ${orchName()} anything…`), h("kbd", { "aria-hidden": "true" }, IS_MAC ? "⌘K" : "Ctrl K")),
      h("button", {
        class: "icon-btn bell",
        "data-key": "bell",
        title: `${label} · ${review} to review`,
        "aria-label": `${label}. ${review} to review.`,
        "aria-haspopup": "dialog",
        "aria-expanded": bell.close ? "true" : "false",
        onclick: toggleBell,
      }, icon("bell"), needs ? h("i", { class: "bell-dot" }) : null));
  }

  // ---------- Team's toolbar (0.14) ----------
  // One slim row instead of a title: the scope (it filters the pipeline and the agents below), what else needs you,
  // the agent filter and New task; then Ask and the bell.

  /** What Team shows now: its scope, the always-on agents (pinned, so left out of the rest) and what else needs you. */
  function teamCtx() {
    const sc = scopeNow();
    const scope = SCOPES.find((x) => x.id === ui.scope) || SCOPES[0];
    const aoKeys = new Set(AO().agents.map((x) => x.key));
    const agents = S.model.agents.filter((a) => sc.agents.has(a.key));
    const others = agents.filter((a) => !aoKeys.has(a.key));
    if (ui.agent !== "all" && !others.some((a) => a.key === ui.agent)) ui.agent = "all";
    // "N more need you" counts what waits on you off the board: outside the scope (the hub's count), and an always-on
    // agent's, which its pinned card shows instead.
    const pinned = new Set(S.model.tasks.filter((t) => sc.tasks.has(t.id) && aoKeys.has(t.agentKey)).map((t) => t.id));
    const moreNeeds = sc.moreNeeds + S.model.review.items.filter((i) => isBlocking(i) && pinned.has(i.cardId)).length;
    return { sc, scope, aoKeys, agents, others, moreNeeds };
  }

  function teamHeader() {
    const ctx = teamCtx();
    const n = (id) => S.model.scopes?.[id]?.agents?.length ?? 0;
    return h("header", { class: "head tbar" },
      h("h1", { class: "sr-only" }, "Team"),
      h("div", { class: "tbar-l" },
        h("div", { class: "seg scope", role: "group", "aria-label": "Scope" }, SCOPES.map((x) => h("button", {
          class: ui.scope === x.id ? "on" : null,
          "aria-pressed": ui.scope === x.id ? "true" : "false",
          title: `Agents ${x.sub}`,
          onclick: () => setScope(x.id),
        }, x.id === "flagged" ? icon("flag") : null, x.label, h("span", { class: "seg-n" }, n(x.id))))),
        // Needs-you items stay one click away even when the board leaves them out.
        ctx.moreNeeds ? h("a", { class: "more-needs", href: "#/review", title: "Open the review queue" }, h("i", { class: "pdot t-purple" }),
          `${ctx.moreNeeds} more need${ctx.moreNeeds === 1 ? "s" : ""} you`, icon("forward")) : null,
        h("label", { class: "chip" }, icon("people"),
          h("select", {
            class: "chip-select",
            "aria-label": "Filter by agent",
            onchange: (e) => {
              ui.agent = e.target.value;
              e.target.blur();
              rerender();
            },
          }, h("option", { value: "all", selected: ui.agent === "all" }, "All agents"), ctx.others.map((a) => h("option", { value: a.key, selected: ui.agent === a.key }, a.name)))),
        // In a mid-width panel only its icon shows (style.css), so its name is set here.
        h("button", { class: "btn primary new-task", "data-key": "new-task", "aria-label": "New task", title: "New task", onclick: () => openNewTask(ui.agent === "all" ? null : ui.agent) },
          icon("plus"), h("span", { class: "new-task-text" }, "New task"))),
      headTools(true));
  }

  function banners() {
    const out = [];
    if (conn.online === false) {
      out.push(h("div", { class: "banner t-red" }, icon("alert"),
        h("div", { class: "grow" }, h("b", {}, "Hub offline. "), "Reconnecting… Any running Copilot session's Agent Hub sidecar restarts it within a minute, or run ",
          h("code", {}, "npm start"), " in the agent-hub folder. What you see is the last known state."),
        h("button", { class: "btn sm soft", onclick: probe }, icon("refresh"), "Retry")));
    }
    if (S.hub.killSwitch) {
      out.push(h("div", { class: "banner t-orange" }, icon("shield"),
        h("div", { class: "grow" }, h("b", {}, "Kill switch is on. "), "Sidecars stay inert, so nothing is live and messages aren't delivered. Run ",
          h("code", {}, "npm run enable"), " to turn it off.")));
    }
    if (S.hub.appDb && !S.hub.appDb.ok) {
      out.push(h("div", { class: "banner t-orange" }, icon("alert"),
        h("div", { class: "grow" }, h("b", {}, "Can't read the Copilot app's data. "), "Projects, automations and workflows may be missing",
          S.hub.appDb.error ? ` (${cut(S.hub.appDb.error, 160)})` : "", ".")));
    }
    return out.length ? h("div", { class: "banners" }, out) : null;
  }

  function bootScreen() {
    const logo = h("span", { class: "logo big" }, icon("logo"));
    if (!conn.auth) {
      return h("div", { class: "boot" }, h("div", { class: "boot-card" }, logo, h("h1", {}, "Sign in to Agent Hub"),
        h("p", {}, "This browser isn't signed in. Open Agent Hub from the Start menu or the taskbar: its window signs in by itself."),
        h("p", { class: "muted small" }, "Without the app, run ", h("code", {}, "npm run url"), " in the agent-hub folder and open the link it prints here: it works once, for 15 minutes.")));
    }
    if (conn.online === false) {
      return h("div", { class: "boot" }, h("div", { class: "boot-card" }, logo, h("h1", {}, "Agent Hub is offline"),
        h("p", {}, "It starts again by itself when a Copilot session's sidecar finds it down, or when you open Agent Hub from the Start menu. You can also run ", h("code", {}, "npm start"), " in the agent-hub folder."),
        h("button", { class: "btn primary", onclick: probe }, icon("refresh"), "Try again")));
    }
    return h("div", { class: "boot" }, h("div", { class: "boot-card" }, logo, h("h1", {}, "Connecting to Agent Hub…")));
  }

  // ---------- always-on agents (0.13) ----------
  // The agents you keep running: pinned at the top of Team, Today and the home page, each with its emoji and a bubble
  // of what it's doing today. A click opens it in Copilot, Details its page here, Edit its emoji and how Atlas wakes it.

  const AO = () => S.alwaysOn || { agents: [], palette: [], quietChoices: [], watch: null };
  const AO_STATE = {
    working: ["blue", "Working"], idle: ["grey", "Idle"], needs: ["purple", "Needs you"], stopped: ["yellow", "Stopped"],
    "no-session": ["grey", "No session"], archived: ["grey", "Archived"], gone: ["grey", "Not found"], unknown: ["grey", "Unknown"],
  };
  // How it stopped, in the pill: its last turn failed, the app cut its turn off, it went quiet, or its loop stopped.
  const AO_STOP = { error: ["red", "Failed"], cutoff: ["yellow", "Cut off"], quiet: ["yellow", "Quiet"], loop: ["yellow", "Loop stopped"] };
  // Or its own schedule: overdue, or its last run failed.
  const aoStopWord = (x) => (x.rule === "schedule" ? (x.scheduleWhy === "failed" ? ["red", "Run failed"] : ["yellow", "Schedule late"]) : AO_STOP[x.rule]);
  function aoWord(x) {
    if (x.state === "stopped") return x.next?.state === "waking" ? ["blue", "Waking"] : aoStopWord(x) || AO_STATE.stopped;
    // An idle chat with a loop that runs: the loop is what's on. Grey once it's overdue outside working hours, which
    // isn't a stop (a PC asleep at night, say).
    if (x.state === "idle" && x.loop?.lastAt && !x.loop.missing) return [x.loop.overdue ? "grey" : "green", `Loop ran ${timeLabel(x.loop.lastAt)}`];
    return AO_STATE[x.state] || ["grey", x.state];
  }
  const minutesWord = (m) => (m % 60 ? `${m} minutes` : m === 60 ? "an hour" : `${m / 60} hours`);
  const RECENT_WAKE_MS = 3 * 3600_000;
  // What happens next for a stopped one (the hub's aoNext), in words.
  function aoNextText(x) {
    const name = atlasName();
    const n = x.next || {};
    const w = AO().watch;
    switch (n.state) {
      case "waking": return `${name} is waking it.`;
      case "soon": return `${name} wakes it if it's still stopped at ${clockOnly(n.at)}.`;
      case "retry": return `${name} tries again at ${clockOnly(n.at)}.`;
      case "due": return `${name} is about to wake it.`;
      case "later": return w ? `${name} wakes it in working hours, from ${hhmm(w.from)} on weekdays.` : `${name} wakes it in working hours.`;
      case "stuck": return `${name} tried ${n.tries || 3} times today, so open it in Copilot.`;
      case "waiting": return `Waiting for ${name}: ${n.reason}.`;
      case "off": return `The hub's schedule for ${name} is off (Settings, ${name}), so nothing wakes it.`;
      default: return "";
    }
  }
  // What stopped it, in words (the hub's rule).
  function aoStopText(x) {
    const l = x.loop;
    switch (x.rule) {
      case "error": return "Its last turn failed.";
      case "cutoff": return "Its turn was cut off: the app restarted or crashed mid-turn.";
      case "quiet": return `No turn for ${minutesWord(x.quietMinutes || 60)}.`;
      case "loop":
        if (l?.failedRun >= 3 && !l.stale) return `Its last ${l.failedRun} loop passes failed.`;
        return l?.lastAt ? `Its loop hasn't run since ${timeLabel(l.lastAt)}.` : "Its loop hasn't run.";
      case "schedule": {
        const s = (x.schedules || []).find((y) => y.id === x.scheduleId);
        if (!s) return x.reason ? `${x.reason[0].toUpperCase()}${x.reason.slice(1)}.` : "Its schedule stopped.";
        if (x.scheduleWhy === "failed") {
          const ran = s.latestRun?.completedAt || s.latestRun?.at;
          return `The last run of "${s.name}" failed${ran ? ` at ${timeLabel(ran)}` : ""}.`;
        }
        return `"${s.name}" didn't run${s.nextRunAt ? ` at ${timeLabel(s.nextRunAt)}` : ""} as scheduled.`;
      }
      default: return "It stopped.";
    }
  }
  // Under the bubble: why it stopped and what happens next; else a red alert (its loop file can't be read, or a wake
  // didn't wake it, for a few hours); else a schedule of its own that failed or is late (with a recent wake that woke
  // it); else that wake; else how its loop's last pass went; else when its schedule runs next.
  function aoWakeLine(x) {
    const w = aoWakeInfo(x);
    return w ? infoLine(w.text, { ic: w.ic, tone: w.tone, cls: "aon-wake" }) : null;
  }
  /** aoWakeLine's words, icon and tone: `{ text, ic, tone }`, or null. */
  function aoWakeInfo(x) {
    const name = atlasName();
    const line = (text, ic, tone) => ({ text, ic, tone });
    if (x.state === "stopped") {
      const stuck = x.next?.state === "stuck";
      return line(`${aoStopText(x)} ${aoNextText(x)}`.trim(), stuck ? "alert" : "clock", stuck || x.rule === "error" ? "red" : "yellow");
    }
    const w = x.wake;
    const recent = w?.outcome && Date.now() - ms(w.outcomeAt) < RECENT_WAKE_MS ? w : null;
    const wokeText = recent?.outcome === "woke" ? (recent.how === "itself" ? `Back by itself at ${clockOnly(recent.outcomeAt)}.` : `${name} woke it at ${clockOnly(recent.outcomeAt)}.`) : "";
    // Its own schedules, only while it's idle or working: otherwise its pill and `why` say what matters (no session to
    // wake, the kill switch…). One whose last run failed or that's late (a stop a wake already covered, or with the
    // schedule rule off) comes first: it stays so until its next run.
    const active = x.state === "idle" || x.state === "working";
    const own = active ? x.schedules || [] : [];
    const bad = own.find((y) => y.failing) || own.find((y) => y.overdue && y.nextRunAt);
    const l = x.loop;
    // Red first: a loop check that can't read its file, and a wake that didn't wake it, say something needs a look.
    if (l?.missing) return line("Can't read its loop file. Check the path under Edit.", "alert", "red");
    if (recent?.outcome === "missed") return line(`Didn't wake at ${clockOnly(recent.outcomeAt)}: ${recent.reason}.`, "alert", "red");
    if (bad) {
      const ran = bad.latestRun?.completedAt || bad.latestRun?.at;
      const text = bad.failing ? `"${bad.name}": its last run failed${ran ? ` at ${timeLabel(ran)}` : ""}.` : `"${bad.name}" was due at ${timeLabel(bad.nextRunAt)}.`;
      return line(`${text} ${wokeText}`.trim(), bad.failing ? "alert" : "clock", "yellow");
    }
    if (wokeText) return line(wokeText, "check", "green");
    if (l?.last) {
      const failed = l.failedRun > 0;
      const when = l.last.startedAt ? ` at ${timeLabel(l.last.startedAt)}` : "";
      return line(`Last loop pass${when}${l.last.outcome ? `: ${l.last.outcome}` : ""}.${failed ? ` ${plural(l.failedRun, "failed pass", "failed passes")} in a row.` : ""}`,
        failed ? "alert" : "repeat", failed ? "red" : "green");
    }
    const s = own.filter((y) => y.nextRunAt).sort((a, b) => ms(a.nextRunAt) - ms(b.nextRunAt))[0];
    if (s) return line(`"${s.name}" runs next at ${timeLabel(s.nextRunAt)}.`, "repeat", "green");
    // "Needs you" is its pill already; the rest (no session, archived…) says why it can't be woken.
    return x.why && x.state !== "needs" ? line(x.why, "help", "grey") : null;
  }
  /** When Atlas wakes them, for a tooltip: its working hours, or that its schedule is off. */
  function aoWatchText() {
    const w = AO().watch;
    if (!w) return null;
    return w.on === false ? `${atlasName()}'s schedule is off (Settings, ${atlasName()}), so nothing wakes it.`
      : `${atlasName()} wakes it when it stops, ${hhmm(w.from)} to ${hhmm(w.until)} on weekdays.`;
  }
  function aoCard(x) {
    const session = x.sessionId && SESSION_UUID.test(x.sessionId) ? x.sessionId : null;
    const open = (e) => openSession(e, session, agentHref(x.key));
    const [tone, word] = aoWord(x);
    const b = x.bubble;
    return h("div", { class: "aon", role: "listitem", "data-key": `ao:${x.key}`, "data-session": session },
      // The card's one button covers it, so the whole card opens the agent; Details and Edit sit above it.
      h("button", {
        class: "aon-open",
        title: session ? `Open ${x.name} in Copilot` : `Open ${x.name}'s page`,
        "aria-label": `${x.name}, ${word}${session ? "" : ". Opens its page"}`,
        onclick: open,
      }),
      h("span", { class: "aon-emoji", role: "img", "aria-label": x.emojiName }, x.emoji),
      h("div", { class: "aon-body" },
        h("div", { class: "aon-top" }, h("span", { class: "aon-name" }, x.name), pill(tone, word)),
        h("div", { class: `aon-bubble${b ? "" : " quiet"}` }, b ? b.text : "Nothing yet today."),
        h("div", { class: "aon-meta" },
          b ? h("span", {}, `${b.by === "atlas" ? atlasName() : b.by === "loop" ? "From its loop" : "From its activity"} · ${clockOnly(b.at)}`) : null,
          h("span", { class: "aon-links" },
            detailsLink(agentHref(x.key)),
            h("button", {
              class: "link-btn aon-edit",
              "aria-label": `Edit ${x.name}'s always-on settings`,
              onclick: (e) => {
                e.stopPropagation();
                openAlwaysOn(x);
              },
            }, "Edit"))),
        aoWakeLine(x)));
  }
  function alwaysOnStrip() {
    const A = AO();
    if (!A.agents.length && !A.atlas) return null;
    const w = A.watch;
    const sub = !A.agents.length ? null : !w ? null : w.on === false ? `${atlasName()}'s schedule is off (Settings, ${atlasName()}), so nothing wakes them`
      : `${atlasName()} wakes them when they stop, ${hhmm(w.from)} to ${hhmm(w.until)} on weekdays`;
    return h("section", { class: "aon-strip", "aria-label": "Always on", "data-key": "ao-strip" },
      h("div", { class: "aon-head" }, h("h2", { class: "panel-title" }, "Always on"), sub ? h("span", { class: "muted small" }, sub) : null),
      h("div", { class: "aon-list", role: "list" }, A.atlas ? atlasCard(A.atlas) : null, A.agents.map(aoCard)));
  }
  // Team's pinned row (0.14): one compact card per always-on agent, with no heading. Its emoji, name and a status dot,
  // then one line: its bubble. What waits on you comes first: a question takes the bubble's place, with the pipeline's
  // buttons to answer it, and a result to review gets its pill and Review. A stop, or a wake or loop gone wrong, says
  // why instead. Its loop or schedule is a small icon whose tooltip also says when Atlas wakes it. A click on the line
  // opens it whole, with who wrote it and when; the rest of the card opens the agent in Copilot.
  function aoPins() {
    const A = AO();
    if (!A.agents.length && !A.atlas) return null;
    return h("section", { class: "aon-pins", "aria-labelledby": "aon-pins-h", "data-key": "ao-pins" },
      h("h2", { class: "sr-only", id: "aon-pins-h" }, "Always on"),
      h("div", { class: "aon-pin-list", role: "list" }, A.atlas ? atlasPin(A.atlas) : null, A.agents.map(aoPin)));
  }
  function aoPin(x) {
    const session = x.sessionId && SESSION_UUID.test(x.sessionId) ? x.sessionId : null;
    const mine = S.model.review.items.filter((i) => i.agentKey === x.key);
    const asks = mine.filter(isBlocking);
    const ask = asks[0] || null;
    const result = ask ? null : mine.find((i) => !isBlocking(i)) || null;
    const [tone, word] = aoWord(x);
    const calm = !ask && !result && (x.state === "working" || x.state === "idle");
    const said = ask ? "Needs you" : result ? (result.type === "error" ? "Failed" : "To review") : word;
    const status = ask ? pill("purple", asks.length > 1 ? `Needs you · ${asks.length}` : "Needs you")
      : result ? itemPill(result)
      : calm ? h("i", { class: `aon-dot t-${tone}${x.state === "working" ? " on" : ""}`, role: "img", "aria-label": word, title: word })
      : pill(tone, word);
    const wake = aoWakeInfo(x);
    const alarm = !ask && wake && (x.state === "stopped" || wake.tone === "red") ? wake : null;
    const b = x.bubble;
    const byline = b ? `${b.by === "atlas" ? atlasName() : b.by === "loop" ? "From its loop" : "From its activity"} · ${clockOnly(b.at)}` : null;
    const watch = aoWatchText();
    const off = AO().watch?.on === false;
    const open = ui.aoOpen.has(x.key);
    const text = ask ? itemLine(ask) || TYPE_LABEL[ask.type] : alarm ? alarm.text : b ? b.text : "Nothing yet today.";
    // The small icon: its loop or schedule, else that it's always on (a warning when Atlas's schedule is off).
    const ic = wake && !alarm ? wake : watch ? { ic: off ? "alert" : "bolt", tone: off ? "yellow" : "grey" } : null;
    const icText = [wake && !alarm ? wake.text : null, watch].filter(Boolean).join(" ");
    return h("div", { class: `aon-pin${open ? " open" : ""}`, role: "listitem", "data-key": `ao:${x.key}`, "data-session": session },
      // The card's one button covers it, so the card opens the agent; the line, Details and Edit sit above it.
      h("button", {
        class: "aon-open",
        title: session ? `Open ${x.name} in Copilot` : `Open ${x.name}'s page`,
        "aria-label": `${x.name}, ${said}${session ? "" : ". Opens its page"}`,
        onclick: (e) => openSession(e, session, agentHref(x.key)),
      }),
      h("span", { class: "aon-emoji", role: "img", "aria-label": x.emojiName }, x.emoji),
      h("div", { class: "aon-top" }, h("span", { class: "aon-name" }, x.name), status),
      h("div", { class: "aon-tools" },
        ic ? h("span", { class: `aon-ic t-${ic.tone}`, role: "img", "aria-label": icText, title: icText }, icon(ic.ic)) : null,
        detailsLink(agentHref(x.key)),
        h("button", {
          class: "aon-edit",
          title: "Edit",
          "aria-label": `Edit ${x.name}'s always-on settings`,
          onclick: (e) => {
            e.stopPropagation();
            openAlwaysOn(x);
          },
        }, icon("edit"))),
      h("button", {
        class: `aon-line${ask ? " waits" : alarm ? ` aon-alert t-${alarm.tone}` : b ? "" : " quiet"}`,
        "aria-expanded": open ? "true" : "false",
        title: open ? null : [text, ask || alarm ? null : byline].filter(Boolean).join("\n"),
        onclick: () => {
          if (open) ui.aoOpen.delete(x.key);
          else ui.aoOpen.add(x.key);
          rerender();
        },
      }, alarm ? icon(alarm.ic) : null, h("span", { class: "aon-line-text" }, text)),
      open ? h("div", { class: "aon-more" },
        (ask || alarm) && b ? h("div", { class: "aon-bubble" }, b.text) : null,
        byline ? h("div", { class: "aon-by" }, byline) : null,
        result ? h("div", { class: "aon-res" }, itemLine(result)) : null,
        wake && !alarm ? infoLine(wake.text, { ic: wake.ic, tone: wake.tone, cls: "aon-wake" }) : null,
        watch ? infoLine(watch, { ic: off ? "alert" : "clock", tone: off ? "yellow" : "grey", cls: "aon-wake" }) : null) : null,
      ask ? pinAsk(ask) : result ? [juryRow(result.id), h("div", { class: "tc-actions" }, h("button", { class: "btn sm soft", onclick: () => go(reviewHref(result.id)) }, "Review"))] : null);
  }
  // An always-on agent's request, answered from its pinned card with the pipeline's buttons for it. A blocked
  // automation has no card: it's settled in the app.
  function pinAsk(i) {
    const t = i.cardId ? D.tasks.get(i.cardId) : null;
    const n = t?.needs?.find((y) => y.requestId === i.requestId && (y.taskId || t.id) === i.taskId);
    if (t && n) return needButtons(t, n);
    return h("div", { class: "tc-actions" }, openInCopilot(i.sessionId, "btn sm primary", "Open in Copilot"),
      h("button", { class: "btn sm soft", onclick: () => go(reviewHref(i.id)) }, "Review"));
  }

  // ---------- Atlas, the session manager (0.15) ----------
  // Pinned first among the always-on agents: whether it's live, one line on its day (the hub's: what it planned, what
  // it restarted, what waits on you), and how its wake-up went, since the hub can't wake Atlas itself. Its card opens
  // its chat; Details goes to its card in Settings. It manages the agents, so it's in no pipeline or roster.

  /** Atlas's word and tone, an alarm when it isn't running, and the lines that open under its bubble. */
  function atlasInfo(x) {
    const w = x.wake;
    const [tone, word] = x.state === "offline" ? ["yellow", "Not running"] : x.state === "needs" ? ["purple", "Needs you"]
      : x.state === "working" ? ["blue", "Working"] : ["green", "Live"];
    const alarm = x.state !== "offline" ? null
      : w?.outcome === "missed" ? { text: `Not running: its wake-up at ${clockOnly(w.at)} didn't wake it. ${w.reason || ""}`.trim(), tone: "red", ic: "alert" }
      : !x.wakeUps ? { text: "Not running, and no wake-up is set up: open it in Copilot.", tone: "red", ic: "alert" }
      : { text: x.nextWakeAt ? `Not running. Its wake-up runs at ${clockOnly(x.nextWakeAt)}.` : "Not running: open it in Copilot.", tone: "yellow", ic: "clock" };
    const r = x.restarts || {};
    const lines = [
      w ? `Wake-up at ${clockOnly(w.at)}: ${w.outcome === "woke" ? "it woke" : w.outcome === "pending" ? "under way" : w.outcome === "idle" ? "nothing waited" : "it didn't wake"}.` : "No wake-up workflow: after the app restarts, open it once.",
      r.on ? `Restarts on: ${r.today ? `${plural(r.today, "restart")} today${r.back ? `, ${r.back} came back` : ""}${r.missed ? `, ${r.missed} didn't` : ""}` : "none today"}${r.due ? `, ${r.due} due` : ""}.`
        : `Restarts are off${r.due ? `, and ${plural(r.due, "session")} was cut off mid-task` : ""} (Settings, ${x.name}).`,
      x.jury?.on ? "Its jury votes on what waits on you." : null,
    ].filter(Boolean);
    return { tone, word, alarm, lines };
  }
  function atlasPin(x) {
    const session = x.sessionId && SESSION_UUID.test(x.sessionId) ? x.sessionId : null;
    const { tone, word, alarm, lines } = atlasInfo(x);
    const calm = x.state === "working" || x.state === "idle";
    const open = ui.aoOpen.has("atlas");
    const text = alarm ? alarm.text : x.bubble?.text || "";
    const tip = `${x.name} manages your sessions: it plans your day, restarts sessions an app restart cut off, and its jury votes on what waits on you.`;
    return h("div", { class: `aon-pin atlas-pin${open ? " open" : ""}`, role: "listitem", "data-key": "ao:atlas", "data-session": session },
      h("button", {
        class: "aon-open",
        title: session ? `Open ${x.name} in Copilot` : `${x.name}'s settings`,
        "aria-label": `${x.name}, your session manager, ${word}`,
        onclick: (e) => openSession(e, session, "#/settings"),
      }),
      h("span", { class: "aon-emoji", role: "img", "aria-label": x.emojiName }, x.emoji),
      h("div", { class: "aon-top" }, h("span", { class: "aon-name" }, x.name),
        calm ? h("i", { class: `aon-dot t-${tone}${x.state === "working" ? " on" : ""}`, role: "img", "aria-label": word, title: word }) : pill(tone, word)),
      h("div", { class: "aon-tools" },
        h("span", { class: "aon-ic t-grey", role: "img", "aria-label": tip, title: tip }, icon("people")),
        detailsLink("#/settings")),
      h("button", {
        class: `aon-line${alarm ? ` aon-alert t-${alarm.tone}` : ""}`,
        "aria-expanded": open ? "true" : "false",
        title: open ? null : [text, ...lines].join("\n"),
        onclick: () => {
          if (open) ui.aoOpen.delete("atlas");
          else ui.aoOpen.add("atlas");
          rerender();
        },
      }, alarm ? icon(alarm.ic) : null, h("span", { class: "aon-line-text" }, text)),
      open ? h("div", { class: "aon-more" },
        alarm && x.bubble ? h("div", { class: "aon-bubble" }, x.bubble.text) : null,
        h("div", { class: "aon-by" }, `The hub's line on ${x.name}'s day · ${clockOnly(x.bubble?.at)}`),
        lines.map((l) => infoLine(l, { ic: "dot", tone: "grey", cls: "aon-wake" }))) : null);
  }
  /** Atlas on Today and the home page, in the always-on strip. */
  function atlasCard(x) {
    const session = x.sessionId && SESSION_UUID.test(x.sessionId) ? x.sessionId : null;
    const { tone, word, alarm, lines } = atlasInfo(x);
    return h("div", { class: "aon atlas-card", role: "listitem", "data-key": "ao:atlas", "data-session": session },
      h("button", {
        class: "aon-open",
        title: session ? `Open ${x.name} in Copilot` : `${x.name}'s settings`,
        "aria-label": `${x.name}, your session manager, ${word}`,
        onclick: (e) => openSession(e, session, "#/settings"),
      }),
      h("span", { class: "aon-emoji", role: "img", "aria-label": x.emojiName }, x.emoji),
      h("div", { class: "aon-body" },
        h("div", { class: "aon-top" }, h("span", { class: "aon-name" }, x.name), pill(tone, word)),
        h("div", { class: "aon-bubble" }, x.bubble?.text || ""),
        h("div", { class: "aon-meta" }, h("span", {}, `Your session manager · ${clockOnly(x.bubble?.at)}`), h("span", { class: "aon-links" }, detailsLink("#/settings"))),
        alarm ? infoLine(alarm.text, { ic: alarm.ic, tone: alarm.tone, cls: "aon-wake" }) : infoLine(lines[0], { ic: "clock", tone: "grey", cls: "aon-wake" })));
  }

  // ---------- Atlas's jury (0.15) ----------
  // A quiet line on what waits on you: "Jury 3/3: approve", each reviewer's reason on hover. Nothing to click: "Do it"
  // answers with the jury's choice now, and before the jury handles a kind you let it, a heads-up says when, with Stop.

  function juryRow(id, { actions = true } = {}) {
    const j = S.jury?.items?.[id];
    if (!j) return null;
    const why = [j.act ? j.line : null, ...j.votes.map((v) => `${v.reviewer}: ${v.option}${v.reason ? `. ${v.reason}` : ""}`), j.guard ? `Stays with you: ${j.guard}.` : null, j.stopped ? `It didn't go ahead: ${j.stopped.replace(/\.$/, "")}.` : null]
      .filter(Boolean).join("\n");
    const run = (path, label, then) => (e) => {
      e.stopPropagation();
      e.preventDefault();
      act(e.currentTarget, () => api("POST", `/api/jury/items/${enc(j.id)}/${path}`, {}), label).then((ok) => {
        if (ok && then) then();
      });
    };
    const result = id.endsWith("#result");
    return h("div", { class: "jury-line", title: why, "data-key": `jury:${id}` },
      icon("people"),
      // A heads-up leads with when, so a narrow card still shows it; the tally is in the tooltip.
      h("span", { class: "jury-text" }, j.act ? `Goes ahead at ${clockOnly(j.act.at)}: ${j.act.option}` : j.line),
      !actions ? null
        : j.act ? h("button", { class: "link-btn", "aria-label": `Stop: leave "${j.act.option}" to you`, onclick: run("stop", "Stopped: it waits for you") }, "Stop")
        : j.doIt ? h("button", {
          class: "link-btn",
          title: result ? "Mark it read now" : `Answer "${j.doIt}" now`,
          "aria-label": result ? "Do it: mark it read" : `Do it: answer ${j.doIt}`,
          onclick: run("do", result ? "Marked read" : `Answered "${j.doIt}"`, () => {
            if (!result) sent.set(id, Date.now());
            rerender();
          }),
        }, "Do it") : null);
  }
  /** The jury's report card: per kind, how often a unanimous jury matched you; each reviewer's rate; the latest misses. */
  function juryReportView(r, { toggles = false } = {}) {
    if (!r) return h("p", { class: "muted small" }, "Loading the jury's report…");
    const kinds = r.kinds.filter((k) => k.decisions || k.on);
    const turn = (k, on, btn) => act(btn, () => api("PUT", "/api/jury/autonomy", { kind: k.kind, on }), on ? `The jury handles ${k.label.toLowerCase()} now, after a 10-minute heads-up` : `${k.label}: back to shadow scoring`)
      .then((ok) => {
        if (ok) cache.jury.clear();
        rerender();
      });
    const right = (k) => {
      if (!toggles) return k.on ? pill("green", "Handled") : k.eligible ? pill("green", "Earned") : null;
      if (k.neverAuto) return h("span", { class: "muted small" }, "Always yours");
      if (!k.eligible && !k.on) return h("span", { class: "muted small" }, "Not yet");
      return h("label", { class: "check jr-toggle" }, h("input", { type: "checkbox", checked: !!k.on, onchange: (e) => turn(k, e.target.checked, e.target) }), h("span", {}, "Without a click"));
    };
    return h("div", { class: "jury-report", "data-key": "jury-report" },
      kinds.length ? h("div", { class: "jr-rows" }, kinds.map((k) => h("div", { class: "jr-row" },
        h("span", { class: "jr-kind" }, k.label),
        h("span", { class: "jr-score" }, `Unanimous jury matched you ${k.matched} of ${k.decisions}`),
        right(k))))
        : h("p", { class: "muted small" }, "Nothing to compare yet: the jury's votes count once you've decided the items yourself."),
      r.reviewers.length ? h("p", { class: "muted small" }, `Each reviewer: ${r.reviewers.map((x) => `${x.reviewer} ${x.matched} of ${x.votes}`).join(" · ")}.`) : null,
      r.misses.length ? h("div", { class: "list" }, h("div", { class: "label" }, `Latest misses · ${r.misses.length}`),
        r.misses.slice(0, 5).map((m) => h("div", { class: "slip-row" }, icon("ban"),
          h("span", { class: "grow" }, `“${cut(m.title || "An item", 60)}”: the jury chose “${cut(m.juryText || m.jury, 40)}”, you “${cut(m.youText || m.you, 40)}”`),
          m.at ? h("span", { class: "tag" }, clockOnly(new Date(m.at).toISOString())) : null))) : null);
  }
  // On an agent's page: keep it always on, or its emoji and Edit once it is. Both share a key, so focus stays here
  // when one becomes the other.
  function alwaysOnRow(a) {
    const x = AO().agents.find((y) => y.key === a.key);
    const off = AO().watch?.on === false;
    const name = atlasName();
    if (x) {
      return h("div", { class: "ao-row", "data-key": `ao-row:${a.key}` }, h("span", { class: "aon-emoji sm", role: "img", "aria-label": x.emojiName }, x.emoji),
        h("span", { class: "grow" }, h("b", {}, "Always on. "), off ? `${name}'s schedule is off, so nothing wakes it.` : `${name} wakes it when it stops.`),
        h("button", { class: "btn sm soft", "aria-label": `Edit ${x.name}'s always-on settings`, onclick: () => openAlwaysOn(x) }, "Edit"));
    }
    if (a.key === "other") return null;
    return h("button", {
      class: "btn sm soft ao-make",
      "data-key": `ao-row:${a.key}`,
      title: off ? `Pin it at the top. ${name}'s schedule is off, so nothing wakes it.` : `Pin it at the top, and let ${name} wake it when it stops`,
      onclick: (e) => act(e.currentTarget, () => api("PUT", `/api/agents/${enc(a.key)}/always-on`, {}),
        `${a.name} is always on now.${off ? "" : ` ${name} wakes it when it stops.`}`),
    }, icon("bolt"), "Keep it always on");
  }
  function openAlwaysOn(x) {
    const A = AO();
    let emoji = x.emoji;
    // The buttons stay put when one is picked (only their state changes), so keyboard focus stays on the pick.
    const picks = A.palette.map((e) => h("button", {
      class: `emoji-pick${e.emoji === emoji ? " on" : ""}`,
      type: "button",
      title: e.name,
      "aria-label": e.name,
      "aria-pressed": e.emoji === emoji ? "true" : "false",
      "data-emoji": e.emoji,
      onclick: () => {
        emoji = e.emoji;
        for (const b of picks) {
          const on = b.dataset.emoji === emoji;
          b.classList.toggle("on", on);
          b.setAttribute("aria-pressed", on ? "true" : "false");
        }
      },
    }, e.emoji));
    const grid = h("div", { class: "emoji-grid", role: "group", "aria-label": "Avatar" }, picks);
    const quiet = h("select", { class: "input" },
      h("option", { value: "", selected: !x.quietMinutes }, "Never (the default)"),
      A.quietChoices.map((m) => h("option", { value: String(m), selected: x.quietMinutes === m }, `After ${minutesWord(m)} without a turn`)));
    const loopFile = h("input", { class: "input", value: x.loop?.path || "", placeholder: "Optional: the full path of a file its loop writes on every pass", spellcheck: "false" });
    const loopMinutes = h("input", { class: "input", type: "number", min: "15", max: "1440", step: "5", value: String(x.loop?.minutes || 60) });
    // The schedule rule, for an agent with schedules of its own and a session to wake: on unless you turn it off.
    const scheds = x.sessionId ? x.schedules || [] : [];
    const watchSchedule = scheds.length ? h("input", { type: "checkbox", checked: x.scheduleCheck !== false }) : null;
    const message = h("textarea", { class: "input", rows: "4", value: x.message || "", placeholder: x.defaultMessage, maxlength: "1000" });
    const save = async (btn) => {
      const body = {
        emoji,
        message: message.value.trim() || null,
        quiet_minutes: quiet.value ? Number(quiet.value) : null,
        loop_file: loopFile.value.trim() || null,
        loop_minutes: Number(loopMinutes.value) || null,
      };
      if (watchSchedule) body.schedule_check = watchSchedule.checked;
      if (await act(btn, () => api("PUT", `/api/agents/${enc(x.key)}/always-on`, body), "Saved")) close();
    };
    const remove = async (btn) => {
      if (await act(btn, () => api("DELETE", `/api/agents/${enc(x.key)}/always-on`, {}), `${x.name} isn't always on any more`)) close();
    };
    const l = x.loop;
    const loopNow = !l ? null : l.missing ? "The hub can't read this file now."
      : `${l.lastAt ? `Last change ${timeLabel(l.lastAt)}` : "No change seen yet"}${l.last ? `; last pass ${l.last.startedAt ? timeLabel(l.last.startedAt) : ""}${l.last.outcome ? `, ${l.last.outcome}` : ""}` : ""}.`;
    const close = modal(`Always on: ${x.name}`,
      h("div", { class: "form" },
        h("div", { class: "ffield" }, h("span", { class: "flabel" }, "Avatar"), grid),
        h("p", { class: "muted small" }, `${atlasName()} wakes it when it stops: its last turn failed, or the app cut its turn off (a restart or a crash). `
          + "A session the app closed after its turn ended is just idle."),
        watchSchedule ? h("label", { class: "check" }, watchSchedule, h("span", {},
          `Watch its ${scheds.length === 1 ? "schedule" : "schedules"} (${scheds.map((s) => `"${s.name}"`).join(", ")}): `
          + `stopped when ${scheds.length === 1 ? "it's" : "one is"} overdue or its last run failed. A paused schedule never counts.`)) : null,
        h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Also when it's quiet"), quiet),
        h("div", { class: "form two" },
          h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Loop check: its loop's file"), loopFile),
          h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Stopped after (minutes of working hours)"), loopMinutes)),
        h("p", { class: "muted small" }, "For an agent whose work runs outside its chat, such as a scheduled task. It counts as stopped when nothing in the file's folder "
          + "changes for that many minutes of working hours (a long pass that's still writing its log isn't a stop), or when its last 3 passes failed "
          + "(JSON lines with an outcome).", loopNow ? [" ", h("b", {}, loopNow)] : null),
        h("label", { class: "ffield" }, h("span", { class: "flabel" }, `What ${atlasName()} sends it`), message),
        h("p", { class: "muted small" }, `Leave the message empty for the default. ${atlasName()} sends it queued, never as an interrupt, and says so in its chat; `
          + `the bell says whether it woke. It waits 5 minutes after the agent stops, tries at most 3 times a day, and only in working hours.`)),
      [h("button", { class: "btn ghost", onclick: (e) => remove(e.currentTarget) }, icon("trash"), "Take off always-on"), h("span", { class: "grow" }),
        h("button", { class: "btn ghost", onclick: () => close() }, "Cancel"),
        h("button", { class: "btn primary", onclick: (e) => save(e.currentTarget) }, "Save")]);
  }

  // ---------- page: Team (the overview) ----------
  // 0.14: the always-on agents pinned in one compact row, then the task pipeline as the page's body, then the other
  // agents. The scope, the agent filter and New task are in the toolbar (teamHeader).

  function pageOverview() {
    const ctx = teamCtx();
    return h("div", { class: "overview" }, aoPins(), pipeline(ctx), teamAgents(ctx));
  }

  function setTeamView(view) {
    ui.teamView = view;
    localStorage.setItem("agenthub.teamView", view);
    rerender();
  }

  // The agents in scope, at the bottom: P5's roster of small cards by default, the big cards behind the toggle
  // (remembered). Always-on agents are pinned at the top instead.
  function teamAgents(ctx) {
    const { agents, others, scope } = ctx;
    if (!others.length) {
      return agents.length ? null
        : emptyCard(scope.empty[0], scope.empty[1], ...(ui.scope === "all" ? [] : [h("button", { class: "btn soft", onclick: () => setScope("all") }, "Show all")]));
    }
    const roster = ui.teamView !== "cards";
    return h("section", { class: "team-agents", "aria-labelledby": "team-agents-h" },
      h("div", { class: "team-agents-head" }, h("h2", { class: "sec-label", id: "team-agents-h" }, "Agents"),
        h("div", { class: "seg view", role: "group", "aria-label": "How agents are shown" }, [["roster", "Roster", "Every agent as a small card"], ["cards", "Big cards", "Bigger cards with what each is doing"]]
          .map(([id, label, title]) => h("button", { class: ui.teamView === id ? "on" : null, "aria-pressed": ui.teamView === id ? "true" : "false", title, onclick: () => setTeamView(id) }, label)))),
      roster ? h("div", { class: "roster", role: "list", "aria-label": "Your agents" }, others.map(rosterCard))
        : h("div", { class: "strip", "data-scroll": "strip" }, others.map(agentCard)));
  }

  // What a sessionless automation can't open in Copilot shows instead: its schedule's last error, inline.
  function agentError(a) {
    const s = (a?.schedules || []).find((x) => x.blocked || x.failing);
    if (!s) return null;
    return `${s.blocked ? "Blocked" : "Last run failed"}${s.latestRun?.error ? `: ${oneLine(s.latestRun.error, 140)}` : ""}`;
  }

  // P5: the roster's small white card: the agent, its status and what it's doing. A click opens it in Copilot.
  function rosterCard(a) {
    const session = agentSession(a);
    const open = (e) => openAgent(e, a);
    const error = session ? null : agentError(a);
    const line = error || (a.todo ? `${stepsText(a.todo)} · ${a.nowLine || ""}` : a.nowLine);
    return h("div", {
      class: `rcard${a.flagged ? " flagged" : ""}`,
      role: "listitem",
      "data-key": `roster:${a.key}`,
      "data-session": session,
    },
    h("button", {
      class: "rcard-open",
      title: session ? `Open ${a.name} in Copilot` : `Open ${a.name}'s page`,
      "aria-label": `${a.name}, ${STATUS_LABEL[a.status] || a.status}${session ? "" : ". Opens its page"}`,
      onclick: open,
    }),
    h("div", { class: "rcard-top" }, avatar(a, "sm"), h("span", { class: "rcard-name" }, a.name)),
    h("div", { class: "rcard-meta" }, statusPill(a.status), detailsLink(agentHref(a.key))),
    line ? h("div", { class: `rcard-line${error ? " t-red" : ""}`, title: a.nowDetail || line }, error ? icon("alert") : null, line) : null);
  }

  function agentCard(a) {
    const open = (e) => openAgent(e, a);
    const session = agentSession(a);
    const error = session ? null : agentError(a);
    return h("div", {
      class: `card acard${a.flagged ? " flagged" : ""}`,
      role: "button",
      tabindex: "0",
      "data-key": `agent:${a.key}`,
      "data-session": session,
      title: session ? `Open ${a.name} in Copilot` : `Open ${a.name}'s page`,
      onclick: open,
      onkeydown: (e) => e.target === e.currentTarget && onEnter(open)(e),
    },
      h("div", { class: "acard-top" }, avatar(a), h("div", { class: "acard-tr" }, flagAgent(a), statusPill(a.status))),
      h("div", { class: "acard-name" }, a.name),
      h("div", { class: `acard-now${error ? " t-red" : ""}`, title: a.nowDetail || error || null }, error || a.nowLine),
      h("div", { class: "acard-foot" }, h("span", {}, `${plural(a.tasksToday, "task")} today`), detailsLink(agentHref(a.key))),
      stepsBar(a.todo, TONE[a.status] || "blue"));
  }

  function pipeline(ctx) {
    const by = Object.fromEntries(COLUMNS.map((c) => [c.id, []]));
    // Always-on agents live in their pinned row: their tasks, sub-sessions and queued runs stay off the board.
    for (const t of S.model.tasks) {
      if (ctx.sc.tasks.has(t.id) && !ctx.aoKeys.has(t.agentKey) && (ui.agent === "all" || t.agentKey === ui.agent)) by[t.column]?.push(t);
    }
    by.queued.sort((a, b) => ms(a.startsAt || a.createdAt) - ms(b.startsAt || b.createdAt));
    by.working.sort((a, b) => ms(b.lastEventAt) - ms(a.lastEventAt));
    by.review.sort((a, b) => ms(b.readyAt) - ms(a.readyAt));
    by.needs.sort((a, b) => ms(a.needs[0]?.since) - ms(b.needs[0]?.since));
    by.done.sort((a, b) => ms(b.doneAt) - ms(a.doneAt));
    // A result to review can sit on a card that's in another column (a Project that also waits on you): it still
    // counts under To review, with a line saying where it is.
    const onBoard = new Set(COLUMNS.flatMap((c) => by[c.id].map((t) => t.id)));
    const inReview = new Set(by.review.map((t) => t.id));
    const elsewhere = S.model.review.items.filter((i) => !isBlocking(i) && onBoard.has(i.cardId) && !inReview.has(i.cardId));
    // No title or counts above it: each column says its own.
    return h("section", { class: "panel pipeline", "aria-labelledby": "pipeline-h" },
      h("h2", { class: "sr-only", id: "pipeline-h" }, "Task pipeline"),
      h("div", { class: "kanban" }, COLUMNS.map((c) => column(c, by[c.id], c.id === "review" ? elsewhere : []))));
  }

  // D10: under 1,050 px the lanes stack by urgency (see style.css), each showing its first three cards and "Show N more".
  const LANE_CARDS = 3;
  const LANE_ICON = { queued: "clock", working: "bolt", review: "checks", needs: "help", done: "check" };
  function toggleLane(id) {
    if (ui.openLanes.has(id)) ui.openLanes.delete(id);
    else ui.openLanes.add(id);
    rerender();
  }

  function column(col, list, elsewhere = []) {
    const shown = list.slice(0, 40);
    // Needs you counts requests (a card can hold more than one), like every other page; the rest count cards.
    const n = col.id === "needs" ? list.reduce((x, t) => x + (t.needs?.length || 0), 0) : list.length + elsewhere.length;
    const where = elsewhere.length ? h("a", { class: "kmore", href: "#/review", title: "Open them in the review queue" },
      `+${plural(elsewhere.length, "result")} on ${elsewhere.length === 1 ? "a card" : "cards"} in another column`) : null;
    const open = ui.openLanes.has(col.id);
    const hidden = Math.max(0, shown.length - LANE_CARDS);
    return h("section", { class: `kcol k-${col.id}${open ? " open" : ""}`, "aria-label": `${col.label}: ${n}` },
      h("h3", { class: "kcol-head" }, h("i", { class: `pdot t-${col.tone}` }), h("span", {}, col.label), h("span", { class: "kcount" }, n)),
      h("div", { class: "kcol-body", "data-scroll": `col:${col.id}` },
        shown.length ? shown.map(taskCard) : elsewhere.length ? null : infoLine(col.empty, { ic: LANE_ICON[col.id] || "checks", tone: "grey", cls: "kempty" }),
        list.length > shown.length ? h("div", { class: "kmore kcap" }, `+${list.length - shown.length} more`) : null,
        hidden ? h("button", { class: "kshow", "data-key": `lane:${col.id}`, "aria-expanded": open ? "true" : "false", onclick: () => toggleLane(col.id) },
          open ? "Show fewer" : `Show ${hidden} more`, icon(open ? "arrowUp" : "arrowDown")) : null,
        where));
  }

  function taskCard(t) {
    const a = D.agents.get(t.agentKey);
    const need = t.needs?.[0];
    const project = t.kind === "project";
    const stopped = need ? need.stopped ?? t.stopped : t.stopped;
    let right;
    if (t.column === "queued") right = t.startsAt ? `Starts ${timeLabel(t.startsAt)}` : "Requested";
    else if (t.column === "working") right = t.startedAt ? h("span", { title: `Started ${timeLabel(t.startedAt)}` }, `Started ${ago(t.startedAt)}`) : null;
    else if (t.column === "review") right = h("span", { title: `To review since ${timeLabel(t.readyAt)}` }, agoText(t.readyAt));
    else if (t.column === "needs") right = stopped ? h("span", { class: "tc-stopped", title: "Its session isn't running any more" }, icon("stop"), `Not running · ${ago(need?.since)}`)
      : `${NEED_LABEL[need?.kind] || "Needs you"}${t.needs.length > 1 ? ` +${t.needs.length - 1}` : ""} · ${ago(need?.since)}`;
    // A result that aged out of To review unopened says so, instead of a check that looks handled.
    else if (t.reviewed?.unread) right = h("span", { class: "done-at unread", title: "It left To review after the cutoff without being opened" }, "Not opened");
    else right = h("span", { class: "done-at", title: t.reviewed?.resolution || null }, icon("check"), timeLabel(t.doneAt));
    const ask = t.column === "review" ? t.result?.ask : null;
    const line = project && t.column !== "review" ? t.oneLiner : t.column === "needs" ? need?.text : t.column === "working" || t.column === "queued" ? t.oneLiner
      : t.column === "review" ? (ask ? `“${ask.text}”` : t.result?.line || t.oneLiner) : null;
    // UX-5: the agent's name is whole, wrapping, never cut; a Project's card names the sub-session it's about. A card
    // whose title already names its agent shows only its avatar.
    const who = project
      ? need?.via || (t.sessions?.total ? `${plural(t.sessions.total, "sub-session")}${t.sessions.working > 1 ? ` · ${t.sessions.working} working` : ""}` : "Project")
      : a?.name || "Unknown agent";
    const namesAgent = !project && a?.name && String(t.title || "").toLowerCase().includes(a.name.toLowerCase());
    return h("div", {
      class: `tcard tc-${t.column}${t.flagged ? " flagged" : ""}`,
      role: "button",
      tabindex: "0",
      "data-key": `task:${t.id}`,
      "data-session": taskSession(t),
      // The title and the line show one line each: the tooltip has both whole.
      title: [...new Set([t.title, (project ? t.detail : null) || line || t.oneLiner].filter(Boolean))].join("\n"),
      onclick: (e) => openSession(e, taskSession(t), hubTaskHref(t)),
      // Enter on a button inside the card (flag, Answer, Approve) belongs to that button.
      onkeydown: (e) => e.target === e.currentTarget && onEnter((ev) => openSession(ev, taskSession(t), hubTaskHref(t)))(e),
    },
    // Queued runs and requests are replaced when they start, so only their agent can carry a flag. A title that is the
    // agent's name (a Project's, or one that names its agent) wraps whole: names are never cut.
    h("div", { class: "tc-head" }, h("div", { class: `tc-title${project || namesAgent ? " whole" : ""}` }, t.title), t.kind === "scheduled" || t.kind === "request" ? null : flagTask(t.id, t.flagged, t.title)),
    line ? h("div", { class: `tc-line${ask ? " tc-ask" : ""}` }, ask ? [h("span", { class: "pill t-orange pill-outline tc-ask-pill" }, "Asks you"), " ", line] : line) : null,
    t.column === "working" ? stepsBar(t.todo, "blue") : null,
    // 0.14: one short meta line: the agent (its name wraps onto a line of its own when it must, never cut), when, Details.
    h("div", { class: "tc-meta" },
      h("span", { class: "tc-agent", title: project ? t.focus?.title || a?.name : null }, avatar(a, "xs"), namesAgent ? null : h("span", { class: "tc-agent-name" }, who)),
      h("span", { class: "tc-end" }, right ? h("span", { class: "tc-when" }, right) : null, detailsLink(hubTaskHref(t)))),
    (t.column === "review" || t.column === "done") && t.result?.prs?.length ? h("div", { class: "tc-prs" }, t.result.prs.slice(0, 3).map(prLink)) : null,
    t.column === "needs" && need ? needButtons(t, need) : null);
  }

  function needButtons(t, n) {
    // On a Project's card, the request belongs to one of its sessions.
    const id = `${n.taskId || t.id}#${n.requestId}`;
    const sessionId = n.sessionId || t.sessionId;
    const stop = (fn) => (e) => {
      e.stopPropagation();
      fn(e);
    };
    const review = h("button", { class: "btn sm soft", onclick: stop(() => go(reviewHref(id))) }, "Review");
    if (isSent(id)) return h("div", { class: "tc-actions" }, h("span", { class: "sent-note" }, icon("check"), "Answer sent"));
    // A session that stopped can only be picked up in the app.
    if (n.stopped ?? t.stopped) return [juryRow(id, { actions: false }), h("div", { class: "tc-actions" }, openInCopilot(sessionId, "btn sm primary", "Open in Copilot"))];
    if (n.kind === "plan" && n.answerable) {
      return [juryRow(id), h("div", { class: "tc-actions" }, h("button", { class: "btn sm primary", onclick: stop((e) => approvePlan(id, sessionId, n, e.currentTarget)) }, "Approve"), review)];
    }
    if (n.answerable) return [juryRow(id), h("div", { class: "tc-actions" }, h("button", { class: "btn sm primary", onclick: stop(() => go(reviewHref(id))) }, "Answer"))];
    return [juryRow(id, { actions: false }), h("div", { class: "tc-actions" }, openInCopilot(sessionId, "btn sm primary", "Open"), review)];
  }

  async function approvePlan(itemId, sessionId, n, btn) {
    const action = n.recommendedAction || (n.actions?.length ? n.actions[0] : null);
    const response = action ? { approved: true, selectedAction: action } : { approved: true };
    const done = await act(btn, () => api("POST", "/api/answers", { session_id: sessionId, request_id: n.requestId, kind: "plan", response }),
      `Plan approved${action ? ` (${PLAN_ACTION[action] || action})` : ""}.`);
    if (done) {
      sent.set(itemId, Date.now());
      rerender();
    }
  }

  // ---------- page: agent ----------

  function pageAgent() {
    const key = ui.route.key;
    const a = key ? D.agents.get(key) : null;
    if (!a) {
      return emptyCard("This agent isn't in view", "It may be hidden, or it hasn't done anything for a while.",
        h("a", { class: "btn soft", href: "#/team" }, icon("back"), "Back to your team"));
    }
    // A Project's own card isn't a task here: its sessions are, so you can drill into each one.
    const tasks = S.model.tasks
      .filter((t) => t.agentKey === key && !t.hidden && t.kind !== "project")
      .sort((x, y) => COLUMN_ORDER[x.column] - COLUMN_ORDER[y.column] || ms(y.lastEventAt || y.startsAt || y.createdAt) - ms(x.lastEventAt || x.startsAt || x.createdAt));
    const want = ui.route.task || ui.picked.get(key);
    const t = tasks.find((x) => x.id === want) || tasks[0] || null;
    return h("div", { class: "agent-page" }, profile(a, t), currentTask(a, t, tasks), activityPanel(a));
  }

  function profile(a, t) {
    return h("section", { class: "card col prof", "data-scroll": `prof:${a.key}` },
      h("div", { class: "prof-top" },
        h("button", { class: "round-btn", title: "Back", "aria-label": "Back", onclick: () => (history.length > 1 ? history.back() : go("#/team")) }, icon("back")),
        h("div", { class: "row gap" }, flagAgent(a, "round-btn flag-round"), statusPill(a.status))),
      avatar(a, "xl"),
      h("h2", { class: "prof-name" }, a.name),
      h("p", { class: "prof-desc" }, a.description),
      alwaysOnRow(a),
      h("div", { class: "stats" }, stat(a.tasksToday, "Tasks today"), stat(a.tasksWeek, "This week"), stat(a.donePct == null ? "–" : `${a.donePct}%`, "Done")),
      h("div", { class: "label" }, "Tools"),
      a.tools.length
        ? h("div", { class: "tools" }, a.tools.map((x) => h("span", {
          class: "tool-chip",
          title: x.kind === "mcp" ? `MCP server · ${plural(x.count, "call")}` : `Repository · ${plural(x.count, "session")}`,
        }, icon(x.kind === "mcp" ? "plug" : "code"), h("span", {}, x.name))))
        : h("div", { class: "muted small tools" }, "No MCP servers or repositories used yet"),
      h("div", { class: "label" }, "Limits"),
      h("div", { class: "limits" }, limitRows(a)),
      a.note ? noteCard(a) : null,
      h("div", { class: "grow" }),
      h("div", { class: "prof-actions" },
        // UX-6: the labelled black way into Copilot comes first.
        openInCopilot(a.targetSessionId || t?.sessionId || a.sessionIds[0], "btn primary", "Open in Copilot"),
        h("button", {
          class: "btn soft",
          disabled: !sessionWorking(a.targetSessionId),
          title: sessionWorking(a.targetSessionId) ? "Stop its current turn" : "It isn't running a turn, so there's nothing to stop",
          onclick: (e) => stopSession(a.targetSessionId, a.name, e.currentTarget),
        }, icon("stop"), "Stop"),
        h("button", { class: "btn ghost", onclick: () => openEdit(a) }, icon("edit"), "Edit")));
  }

  function limitRows(a) {
    const rows = [];
    const row = (tone, ic, text, title) => h("div", { class: "limit", title }, h("span", { class: `lim-ic t-${tone}` }, icon(ic)), h("span", {}, text));
    if (a.mode === "autopilot") rows.push(row("green", "check", "Runs on its own (autopilot)"));
    else if (a.mode === "interactive") rows.push(row("purple", "shield", "Asks you as it goes (interactive)"));
    else if (a.mode === "plan") rows.push(row("purple", "list", "Plans first, then asks you"));
    else if (a.mode) rows.push(row("grey", "dot", `Mode: ${a.mode}`));
    if (a.autoApprove === true) rows.push(row("green", "check", "Approves tool permissions on its own"));
    else if (a.autoApprove === false) rows.push(row("purple", "shield", "Tool permissions need your approval"));
    for (const s of a.schedules) {
      const when = s.paused ? "paused" : s.overdue ? `overdue, was due ${timeLabel(s.nextRunAt)}` : s.nextRunAt ? `next ${timeLabel(s.nextRunAt)}` : "";
      rows.push(row(s.overdue ? "orange" : "blue", s.overdue ? "alert" : "clock", `${s.text}${when ? ` · ${when}` : ""}`, s.name));
      if (s.blocked || s.failing) {
        rows.push(row(s.blocked ? "purple" : "red", s.blocked ? "shield" : "alert",
          `${s.blocked ? "Blocked" : "Last run failed"}${s.latestRun?.error ? `: ${cut(s.latestRun.error, 120)}` : ""}`, s.next || null));
      }
    }
    if (!a.schedules.length) rows.push(row("grey", "chat", "No schedule: works when you message it"));
    if (!a.mode && a.autoApprove == null) rows.unshift(row("grey", "help", "Mode unknown until its session reports in"));
    return rows;
  }

  function noteCard(a) {
    const n = a.note;
    const actions = n.actions || [];
    return h("div", { class: "note" },
      h("div", { class: "note-head" }, h("span", { class: "note-ic" }, icon("sparkle")), `${orchName()} note`),
      h("div", { class: "note-text" }, n.text),
      h("div", { class: "note-actions" },
        actions.map((x, i) => noteAction(a, x, i)),
        actions.some((x) => x.type === "dismiss") ? null : h("button", { class: "btn sm ghost", onclick: (e) => noteDo(a, "dismiss", e.currentTarget) }, "Not now")));
  }

  function noteAction(a, x, i) {
    const cls = i === 0 ? "btn sm primary" : "btn sm ghost";
    if (x.type === "open_url") return h("a", { class: cls, href: x.url, target: x.url.startsWith("https://") ? "_blank" : null, rel: "noopener noreferrer", onclick: (e) => openInApp(e, x.url) }, x.label);
    if (x.type === "open_task") {
      return h("button", {
        class: cls,
        onclick: () => {
          const t = D.tasks.get(x.task_id);
          if (t) openTask(t);
          else toast("That task isn't in view any more.", "error");
        },
      }, x.label);
    }
    if (x.type === "dismiss") return h("button", { class: cls, onclick: (e) => noteDo(a, "dismiss", e.currentTarget) }, x.label);
    return h("button", {
      class: cls,
      title: `Sends: ${x.text}`,
      onclick: (e) => {
        // The curator wrote this text, so show it before it goes out with your authority.
        if (window.confirm(`Send this message${a.targetSessionId || x.session_id ? "" : ` to ${orchName()}`}?\n\n${x.text}`)) noteDo(a, i, e.currentTarget);
      },
    }, x.label);
  }

  function noteDo(a, action, btn) {
    return act(btn, () => api("POST", `/api/agents/${enc(a.key)}/note`, { action }), action === "dismiss" ? "Note dismissed" : "Sent");
  }

  function stopSession(sessionId, name, btn) {
    if (!sessionId || !window.confirm(`Stop the current turn in ${name}?`)) return;
    act(btn, () => api("POST", `/api/sessions/${enc(sessionId)}/abort`, {}), "Stop requested");
  }

  function taskSwitcher(a, tasks, t) {
    return h("label", { class: "switcher" }, h("span", { class: "muted small" }, `Task ${tasks.indexOf(t) + 1} of ${tasks.length}`),
      h("select", {
        class: "chip-select",
        "aria-label": "Switch task",
        onchange: (e) => {
          const id = e.target.value;
          e.target.blur();
          ui.picked.set(a.key, id);
          replaceRoute(agentHref(a.key, id));
          rerender();
        },
      }, tasks.map((x) => h("option", { value: x.id, selected: x.id === t.id }, `${COLUMN_LABEL[x.column]} · ${x.role === "coordinator" ? "Project conversation" : cut(x.title, 70)}`))));
  }

  function currentTask(a, t, tasks) {
    const box = (...kids) => h("section", { class: "card col task" }, kids);
    const switcher = t && tasks.length > 1 ? taskSwitcher(a, tasks, t) : null;
    if (!t) {
      return box(h("h2", { class: "task-title" }, "Nothing in view"), h("p", { class: "muted" }, "This agent has no current or recent task."),
        h("div", { class: "grow" }), a.targetSessionId ? composer(a.targetSessionId, a.targetLive, `Message ${a.name}…`, sessionWorking(a.targetSessionId)) : null);
    }
    if (t.kind === "scheduled") {
      return box(switcher, taskHead(t, `Starts ${timeLabel(t.startsAt)}`, pill("grey", "Queued")),
        h("p", { class: "muted" }, `${t.oneLiner ? `${t.oneLiner}. ` : ""}This run hasn't started yet; it shows up as working when it does.`));
    }
    if (t.kind === "request") {
      return box(switcher, taskHead(t, `Requested ${agoText(t.createdAt)}`, pill("grey", "Queued")),
        h("p", { class: "muted" }, t.oneLiner),
        h("div", { class: "row gap" }, h("button", { class: "btn soft", onclick: (e) => cancelRequest(t, e.currentTarget) }, icon("close"), "Cancel request")));
    }
    const c = ensure(cache.task, t.id, `/api/tasks/${enc(t.id)}`);
    const d = c.data?.detail || null;
    const sub = t.column === "working" ? [t.startedAt ? `Started ${timeLabel(t.startedAt)}` : "Working", d?.etaAt ? `about ${dur(ms(d.etaAt) - Date.now())} left` : null].filter(Boolean).join(" · ")
      : t.column === "review" ? `Ready ${agoText(t.readyAt)}`
      : t.column === "needs" ? `Waiting on you since ${timeLabel(t.needs[0]?.since)}`
      : t.doneAt ? `Done ${timeLabel(t.doneAt)}` : "";
    const top = statusPill(t.column);
    const result = d?.result;
    const showResult = !!result && (t.column === "review" || t.column === "done");
    // Skip the latest message only when the result card above already shows that same message.
    const latest = d?.latest && !(showResult && result.kind === "message" && result.text === d.latest.text) ? d.latest : null;
    return box(
      switcher,
      taskHead(t, sub, top),
      stepsBar(t.todo, TONE[t.column] || "blue"),
      h("div", { class: "task-scroll", "data-scroll": `task:${t.id}` },
        t.needs.map((n) => h("div", { class: "callout t-purple" }, icon(n.kind === "plan" ? "list" : n.kind === "permission" ? "shield" : "help"),
          h("div", { class: "grow" }, h("b", {}, `${NEED_LABEL[n.kind] || "Needs you"}: `), cut(n.text, 400)),
          h("a", { class: "btn sm primary", href: reviewHref(`${t.id}#${n.requestId}`) }, n.answerable ? "Answer" : "Review"))),
        d?.steps?.length ? steps(d.steps) : h("p", { class: "muted small steps-empty" }, c.loading && !d ? "Loading…" : "No steps reported yet. Steps appear when the agent writes a todo list."),
        d ? h("div", { class: "label" }, "Results so far") : null,
        d ? resultTiles(d) : null,
        d?.prs?.length ? h("div", { class: "pr-row" }, d.prs.map(prLink)) : null,
        d?.recentFiles?.length ? h("div", { class: "files" }, d.recentFiles.map((f) => h("span", { class: "file-chip", title: f }, icon("file"), baseName(f)))) : null,
        showResult ? messageCard(result.kind === "error" ? "alert" : "checks", RESULT_KIND[result.kind] || "Result", result.at, result.text, `res:${t.id}`) : null,
        latest ? messageCard("chat", "Latest message", latest.at, latest.text, `msg:${t.id}`) : null),
      composer(t.sessionId, t.live, `Message ${cut(t.title, 40)}…`, sessionWorking(t.sessionId)));
  }

  function taskHead(t, sub, right) {
    return h("div", { class: "task-head" },
      h("div", { class: "grow" }, h("h2", { class: "task-title" }, t.title), sub ? h("div", { class: "sub" }, sub) : null),
      right);
  }

  function steps(list) {
    const MAX = 7;
    let start = 0;
    if (list.length > MAX) {
      const open = list.findIndex((s) => s.status !== "done");
      start = Math.max(0, Math.min((open < 0 ? list.length : open) - 2, list.length - MAX));
    }
    const shown = list.slice(start, start + MAX);
    const firstPending = list.findIndex((s) => s.status === "pending");
    return h("ol", { class: "steps" },
      start ? h("li", { class: "step s-done s-more" }, h("span", { class: "step-ic" }, icon("check")), h("div", { class: "step-sub" }, `${plural(start, "earlier step")} done`)) : null,
      shown.map((s, k) => {
        const n = start + k + 1;
        const mark = s.status === "done" ? icon("check") : s.status === "working" ? h("i", { class: "step-dot" }) : s.status === "blocked" ? icon("alert") : h("span", {}, n);
        const sub = s.status === "done" ? (s.doneAt ? `Done ${timeLabel(s.doneAt)}` : "Done")
          : s.status === "working" ? (s.startedAt ? `Started ${timeLabel(s.startedAt)}` : "In progress")
          : s.status === "blocked" ? "Blocked" : n - 1 === firstPending ? "Up next" : "Pending";
        return h("li", { class: `step s-${s.status}` }, h("span", { class: "step-ic" }, mark),
          h("div", { class: "step-body" }, h("div", { class: "step-title" }, s.title), h("div", { class: "step-sub" }, sub)),
          s.status === "working" ? pill("blue", "Working") : null);
      }),
      list.length > start + MAX ? h("li", { class: "step s-pending s-more" }, h("span", { class: "step-ic" }, "…"), h("div", { class: "step-sub" }, `${plural(list.length - start - MAX, "more step")}`)) : null);
  }

  function resultTiles(d) {
    const tile = (n, label, tone) => h("div", { class: "rtile" }, h("div", { class: "rnum" }, n), h("div", { class: "rlabel" }, h("i", { class: `pdot t-${tone}` }), label));
    return h("div", { class: "rtiles" },
      tile(d.results.files, d.results.files === 1 ? "file changed" : "files changed", "yellow"),
      tile(d.results.prs, d.results.prs === 1 ? "pull request" : "pull requests", "green"),
      tile(fmtNum(d.results.toolCalls), "tool calls", "blue"),
      tile(fmtNum(d.results.tokens), "tokens", "purple"));
  }

  function messageCard(ic, label, at, text, key) {
    const long = String(text || "").length > 700;
    const open = ui.expanded.has(key);
    return h("div", { class: "msg-card" },
      h("div", { class: "msg-head" }, icon(ic), h("span", { class: "grow" }, label), h("span", { class: "muted small" }, timeLabel(at))),
      h("div", { class: long && !open ? "clamp" : null }, md(text)),
      long ? h("button", {
        class: "link-btn",
        onclick: () => {
          if (open) ui.expanded.delete(key);
          else ui.expanded.add(key);
          rerender();
        },
      }, open ? "Show less" : "Show more") : null);
  }

  function composer(sessionId, live, placeholder, working = false) {
    const k = `compose:${sessionId}`;
    const send = async (mode, btn) => {
      const text = (drafts.get(k) || "").trim();
      if (!text) return toast("Type a message first.", "error");
      const done = await act(btn, () => api("POST", `/api/sessions/${enc(sessionId)}/messages`, { text, mode }),
        mode === "immediate" ? "Sent. It lands in the running turn." : live ? "Queued for its next turn." : "Queued. It's delivered when the session next runs.");
      if (done) {
        drafts.delete(k);
        rerender();
      }
    };
    const input = draftInput("textarea", k, {
      class: "composer-input",
      rows: "2",
      placeholder,
      onkeydown: (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          send(working ? "immediate" : "enqueue");
        }
      },
    });
    // Running means a turn is under way; a connected session that's idle takes a queued message as its next turn.
    const state = working ? [" Running · Steer now lands in the running turn", "green"]
      : live ? [" Idle · connected · a queued message starts its next turn", "blue"]
      : [" Not running · a queued message waits for its next run", "grey"];
    return h("div", { class: "composer" }, input,
      h("div", { class: "composer-bar" },
        h("span", { class: "muted small" }, h("i", { class: `pdot t-${state[1]}` }), state[0]),
        h("div", { class: "row gap-s" },
          working ? h("button", { class: "btn sm ghost", title: "Stop the current turn", onclick: (e) => stopSession(sessionId, "this session", e.currentTarget) }, icon("stop"), "Stop") : null,
          h("button", { class: "btn sm soft", onclick: (e) => send("enqueue", e.currentTarget) }, "Queue"),
          h("button", { class: "btn sm primary", disabled: !working, title: working ? null : "Steer is for a turn under way; Queue starts the next one", onclick: (e) => send("immediate", e.currentTarget) }, icon("send"), "Steer now"))));
  }

  function cancelRequest(t, btn) {
    act(btn, () => api("POST", `/api/messages/${enc(t.id.replace(/^msg:/, ""))}/cancel`, {}), "Request cancelled");
  }

  const LOW_SIGNAL = new Set(["search", "shell", "tool"]);
  /** Shortens absolute Windows paths to their last two segments so feed rows stay readable. */
  const shortPaths = (text) => String(text).replace(/\b[A-Za-z]:\\[^\s"'<>|,;]+/g, (p) => {
    const parts = p.split("\\").filter(Boolean);
    return parts.length > 3 ? `…\\${parts.slice(-2).join("\\")}` : p;
  });

  function activityPanel(a) {
    const c = ensure(cache.activity, a.key, `/api/agents/${enc(a.key)}/activity?limit=200`);
    const all = c.data?.activity || [];
    const rows = [];
    for (const r of ui.feedAll ? all : all.filter((x) => !LOW_SIGNAL.has(x.kind))) {
      const prev = rows[rows.length - 1];
      if (prev && prev.kind === r.kind && prev.text === r.text && prev.sessionId === r.sessionId) prev.repeat = (prev.repeat || 1) + 1;
      else if (rows.length < 80) rows.push({ ...r });
    }
    const working = a.status === "working";
    const connected = a.targetLive || S.model.tasks.some((t) => t.agentKey === a.key && t.live);
    const items = [];
    let day = null;
    for (const r of rows) {
      const heading = dayHeading(r.ts);
      if (heading !== day) {
        day = heading;
        if (heading !== "Today" || items.length) items.push(h("div", { class: "fday" }, heading));
      }
      items.push(feedRow(r, a));
    }
    const toggle = h("div", { class: "seg mini" }, [[false, "Highlights"], [true, "All"]].map(([v, label]) => h("button", {
      class: !!ui.feedAll === v ? "on" : null,
      title: v ? "Every tool call" : "Hides searches, shell commands and other routine tool calls",
      onclick: () => {
        ui.feedAll = v;
        rerender();
      },
    }, label)));
    return h("section", { class: "card col act" },
      h("div", { class: "act-head" }, h("h2", { class: "col-title" }, "Activity"), toggle),
      h("div", { class: "sub live-line" }, h("i", { class: `pdot t-${working ? "green" : connected ? "blue" : "grey"}` }),
        working ? "Running now" : connected ? `Idle · connected${a.lastEventAt ? ` · last active ${agoText(a.lastEventAt)}` : ""}`
        : a.lastEventAt ? `Last active ${agoText(a.lastEventAt)}` : "No activity yet"),
      h("div", { class: "feed", "data-scroll": `feed:${a.key}` },
        items.length ? items : h("div", { class: "muted small pad-y" }, c.loading || !c.data ? "Loading…"
          : all.length ? "Only routine tool calls so far. Switch to All to see them." : "Nothing recorded yet. Activity appears once its sessions report in.")));
  }

  function feedRow(r, a) {
    const [ic, tone] = ACTIVITY[r.kind] || ACTIVITY.tool;
    const actor = r.orchestrator ? orchName() : r.sessionId === a.targetSessionId ? a.name : r.sessionTitle;
    const text = shortPaths(r.kind === "handoff" ? `${actor} ${r.text}` : r.text);
    return h("div", { class: "frow" }, h("span", { class: `fic t-${tone}` }, icon(ic)),
      h("div", { class: "fbody" }, h("div", { class: "ftext", title: r.text }, text, r.repeat ? h("span", { class: "repeat" }, ` ×${r.repeat}`) : null),
        h("div", { class: "fmeta" }, clockOnly(r.ts), a.sessionIds.length > 1 && r.kind !== "handoff" ? ` · ${cut(r.sessionTitle, 40)}` : "")));
  }

  // ---------- page: review queue ----------

  function pageReview() {
    const r = S.model.review;
    let tab = REVIEW_TABS.find((x) => x.id === ui.rtab) || REVIEW_TABS[0];
    const inTab = (i, t) => !t.types || t.types.includes(i.type);
    const routed = ui.route.item ? D.items.get(ui.route.item) : null;
    if (routed && !inTab(routed, tab)) {
      tab = REVIEW_TABS[0];
      ui.rtab = "all";
    }
    const items = r.items.filter((i) => inTab(i, tab));
    const sel = routed && items.includes(routed) ? routed : items[0] || null;
    if (sel && sel.id !== ui.route.item) replaceRoute(reviewHref(sel.id));
    return h("div", { class: "review-page" }, reviewList(r, items, tab, sel), reviewDetail(sel));
  }

  function reviewList(r, items, tab, sel) {
    const { needs, review, asks: askCount = 0 } = S.model.counts;
    const blocking = items.filter(isBlocking);
    const asked = items.filter((i) => !isBlocking(i) && i.ask);
    const results = items.filter((i) => !isBlocking(i) && !i.ask);
    // Keyboard and "Mark reviewed" follow this order to the next item.
    ui.reviewOrder = [...blocking, ...asked, ...results].map((i) => i.id);
    // The queue isn't scoped: its groups add up to the totals every page shows.
    const group = (title, list) => (list.length ? [h("div", { class: "label rq-group" }, `${title} · ${list.length}`), list.map((i) => reviewRow(i, sel))] : null);
    return h("section", { class: "card col rq" },
      h("div", { class: "rq-head" },
        h("div", {}, h("h2", { class: "col-title" }, "Waiting for you"),
          h("div", { class: "sub" }, r.items.length ? `${needsText(needs)} · ${review} to review${askCount ? ` (${askCount} ${askCount === 1 ? "asks" : "ask"} you)` : ""} · oldest ${ago(r.oldestAt)}` : "All clear")),
        h("button", { class: "round-btn", title: "Mark every result and PR reviewed (not the ones that ask you something)", "aria-label": "Mark all reviewed", onclick: (e) => markAll(e.currentTarget) }, icon("checks"))),
      h("div", { class: "tabs" }, REVIEW_TABS.map((x) => {
        const n = x.types ? r.items.filter((i) => x.types.includes(i.type)).length : r.items.length;
        return h("button", {
          class: `tab${tab.id === x.id ? " on" : ""}`,
          onclick: () => {
            ui.rtab = x.id;
            replaceRoute("#/review");
            rerender();
          },
        }, x.label, h("span", { class: "tab-n" }, n));
      })),
      h("div", { class: "rq-items", "data-scroll": "rq-items" },
        items.length ? [group("Needs you", blocking), group("Asks you", asked), group(asked.length ? "More to review" : "To review", results)]
          : infoLine(tab.id === "all" ? "Nothing is waiting for you." : "Nothing here.", { cls: "rq-empty" }),
        tab.id === "all" || tab.id === "results" ? routineFold(r.routine, "rq-routine") : null),
      r.reviewedToday.length || r.answeredLive?.length ? h("div", { class: "rq-done", "data-scroll": "rq-done" }, reviewedToday(r), answeredLive(r)) : null,
      r.paceClearAt ? h("div", { class: "pace" }, h("span", { class: "note-ic" }, icon("sparkle")), `At this pace the queue is clear by ${clockOnly(r.paceClearAt)}.`) : null);
  }

  // P2: scheduled runs that finished cleanly, one line per agent with its last run: proof the automations run, with
  // nothing to review. A failure, a PR or a question never folds here.
  function routineFold(list, cls) {
    if (!list?.length) return null;
    const runs = list.reduce((n, x) => n + x.runs, 0);
    return homeFold(`routine-fold ${cls}`, `fold:${cls}`,
      [icon("repeat"), h("span", { class: "grow" }, `Routine runs · ${plural(runs, "clean run")} from ${plural(list.length, "agent")}`)],
      list.map((x) => {
        const a = D.agents.get(x.agentKey);
        return itemRow({
          agent: a,
          name: a?.name || x.last.title || "Automation",
          text: x.last.line || "Finished",
          meta: [h("span", { title: timeLabel(x.last.at) }, ago(x.last.at)), x.runs > 1 ? h("span", { class: "hrow-more", title: `${plural(x.runs, "clean run")} in the review window` }, `×${x.runs}`) : null],
          sessionId: x.last.sessionId,
          fallback: agentHref(x.agentKey, x.last.taskId),
          key: `routine:${x.agentKey}`,
          cls: "quiet",
        });
      }));
  }

  // Results that came back within 10 minutes of the user's own message to them: most likely read as they arrived, so
  // they left To review on their own. That's a guess, so it's kept apart from what was reviewed, and Reopen puts one back.
  function answeredLive(r) {
    const list = r.answeredLive || [];
    if (!list.length) return null;
    return [
      h("div", { class: "label" }, `Answered live · ${list.length}`),
      h("div", { class: "muted small rq-note" }, "Came back within 10 minutes of your message, so they left To review on their own."),
      list.map((x) => h("div", { class: "rq-done-row" }, avatar(D.agents.get(x.agentKey), "xs"),
        h("div", { class: "rq-body" }, h("div", { class: "rq-title small" }, x.title),
          h("div", { class: "rq-sub" }, `Answered live (a guess) · ${clockOnly(x.at)}`,
            h("button", {
              class: "link-btn",
              title: "Put it back in To review",
              onclick: (e) => act(e.currentTarget, () => api("POST", `/api/tasks/${enc(x.taskId)}/review`, { action: "reopen" }), "Back in To review"),
            }, icon("undo"), "Reopen"))))),
    ];
  }

  function reviewRow(i, sel) {
    const a = D.agents.get(i.agentKey);
    const type = i.ask ? "Asks you" : TYPE_LABEL[i.type] || i.type;
    const line = isBlocking(i) ? null : itemLine(i);
    return h("a", { class: `rq-item${sel?.id === i.id ? " on" : ""}${isBlocking(i) ? " blocking" : ""}${i.ask ? " is-ask" : ""}`, href: reviewHref(i.id), "data-key": `rq:${i.id}`, "data-session": i.sessionId || null, title: "Open in Copilot", onclick: (e) => openSession(e, i.sessionId, reviewHref(i.id)) },
      avatar(a, "sm"),
      h("div", { class: "rq-body" },
        h("div", { class: "rq-title" }, i.flagged ? icon("flag", "rq-flag") : null, i.title),
        line ? h("div", { class: `rq-line${i.ask ? " rq-ask" : ""}`, title: i.ask?.text || i.text || null }, line) : null,
        juryRow(i.id, { actions: false }),
        h("div", { class: "rq-sub" }, `${a?.name || "Agent"} · ${i.sub ? `Sub-session ${type.toLowerCase()}` : type}${i.stopped ? " · not running" : ""} · `,
          i.prs?.length ? [h("span", { class: "rq-prs" }, i.prs.slice(0, 2).map(prRefText).join(", ")), " · "] : null,
          detailsLink(reviewHref(i.id)))),
      isSent(i.id) ? pill("blue", "Sent") : h("span", { class: "rq-age" }, ago(i.since)));
  }

  // Answers and reads from today. A result read here (opened, marked, replied to) can go back to To review.
  function reviewedToday(r) {
    if (!r.reviewedToday.length) return null;
    const RESULT_KINDS = new Set(["handoff", "task_complete", "message", "error", "result", "pr"]);
    return [
      h("div", { class: "label" }, `Reviewed today · ${r.reviewedToday.length}`),
      r.reviewedToday.slice(0, 12).map((x) => {
        const t = D.tasks.get(x.taskId);
        const reopen = RESULT_KINDS.has(x.kind) && t?.column === "done" ? h("button", {
          class: "link-btn",
          title: "Put it back in To review",
          onclick: (e) => act(e.currentTarget, () => api("POST", `/api/tasks/${enc(x.taskId)}/review`, { action: "reopen" }), "Back in To review"),
        }, icon("undo"), "Reopen") : null;
        return h("div", { class: "rq-done-row" }, avatar(D.agents.get(x.agentKey), "xs"),
          h("div", { class: "rq-body" }, h("div", { class: "rq-title small" }, x.title), h("div", { class: "rq-sub" }, `${x.resolution} · ${clockOnly(x.at)}`, reopen)),
          h("span", { class: "ok" }, icon("check")));
      }),
    ];
  }

  function markAll(btn) {
    if (!window.confirm("Mark every waiting result and pull request as reviewed? Questions, plans and results that ask you something stay in the queue.")) return;
    act(btn, () => api("POST", "/api/review/mark-all", {}), (res) => `Marked ${plural(res.count || 0, "item")} reviewed`);
  }
  // REV-6: after "Mark reviewed", the next item in the queue opens, not the first.
  function markReviewed(btn, i) {
    const order = ui.reviewOrder || [];
    const at = order.indexOf(i.id);
    const next = at >= 0 ? order[at + 1] || order[at - 1] || null : null;
    return act(btn, () => api("POST", `/api/tasks/${enc(i.taskId)}/review`, { action: "reviewed" }), "Marked reviewed").then((done) => {
      if (done && next && ui.route.page === "review") replaceRoute(reviewHref(next));
      if (done) rerender();
    });
  }

  function reviewDetail(i) {
    if (!i) {
      return h("section", { class: "card col rd rd-empty" }, h("span", { class: "big-ic" }, icon("checks")), h("h2", { class: "col-title" }, "You're all caught up"),
        h("p", { class: "muted" }, "Questions, plans and results from your agents land here."));
    }
    if (i.type === "automation") return automationDetail(i);
    const a = D.agents.get(i.agentKey);
    const t = D.tasks.get(i.taskId);
    const c = ensure(cache.task, i.taskId, `/api/tasks/${enc(i.taskId)}`);
    const detail = c.data?.detail || null;
    const pending = detail?.pending?.find((p) => p.requestId === i.requestId) || null;
    const need = t?.needs?.find((n) => n.requestId === i.requestId) || null;
    const asked = isBlocking(i);
    const head = h("div", { class: "rd-head" }, avatar(a, "md"),
      h("div", { class: "rd-titles" }, h("h2", { class: "col-title" }, i.title),
        h("div", { class: "sub" }, `${asked ? "From" : "Written by"} ${i.sub ? `a sub-session of ${a?.name || "a Project"}` : a?.name || "an agent"} · ${asked ? "asked" : "ready"} ${agoText(i.since)}`)),
      itemPill(i),
      // Flags the pipeline card this item belongs to (a Project's card for its sub-sessions).
      flagTask(i.cardId || i.taskId, i.flagged, D.tasks.get(i.cardId)?.title || i.title, "round-btn flag-round"),
      // UX-6: the labelled way into Copilot first; Details opens the task on its agent page.
      openInCopilot(i.sessionId, "btn sm primary", "Open in Copilot"),
      h("a", { class: "btn sm ghost", href: agentHref(i.agentKey, i.taskId), title: "Open the task on its agent page" }, "Details"));
    let parts;
    if (i.type === "question" && (need?.kind || pending?.kind) === "elicitation") parts = formDetail(i, pending, a);
    else if (i.type === "question") parts = questionDetail(i, pending, a);
    else if (i.type === "plan") parts = planDetail(i, pending, need, a);
    else if (i.type === "permission" || i.type === "elicitation") parts = blockedDetail(i, pending);
    else parts = resultDetail(i, t, detail, a);
    return h("section", { class: "card col rd" }, head, juryRow(i.id), h("div", { class: "rd-body", "data-scroll": `rd:${i.id}` }, parts[0]), parts[1]);
  }

  function sentCallout(i) {
    return h("div", { class: "callout t-blue" }, icon("send"),
      h("div", {}, h("b", {}, "Answer sent. "), `Sent at ${clockOnly(new Date(sent.get(i.id)).toISOString())}. The session's sidecar delivers it once, and the item clears when the session picks it up.`));
  }
  const ANSWER_NOTE = {
    offline: "This session's sidecar isn't connected, so it can only be answered in the Copilot app.",
    "old-sidecar": "This session runs an older Agent Hub sidecar that can't deliver answers yet. Answer it in the Copilot app; the sidecar updates when the session restarts.",
    "app-only": "This request can only be answered in the Copilot app.",
    "not-running": "This session isn't running any more, so it can only be picked up in the Copilot app.",
  };
  function offlineCallout(i) {
    return h("div", { class: "callout t-orange" }, icon("alert"),
      h("div", { class: "grow" }, ANSWER_NOTE[i.answerNote] || ANSWER_NOTE.offline),
      openInCopilot(i.sessionId, "btn sm soft", "Open in Copilot"));
  }

  async function sendAnswer(i, kind, response, btn, ok) {
    const done = await act(btn, () => api("POST", "/api/answers", { session_id: i.sessionId, request_id: i.requestId, kind, response }), ok);
    if (done) {
      sent.set(i.id, Date.now());
      rerender();
    }
  }

  function questionDetail(i, p, a) {
    const k = `ans:${i.id}`;
    const choices = p?.choices || [];
    const freeform = p ? p.allowFreeform !== false : true;
    const done = isSent(i.id);
    const submit = (btn) => {
      const answer = String(drafts.get(k) || "").trim();
      if (!answer) return toast(choices.length ? "Pick a choice or type an answer." : "Type an answer first.", "error");
      sendAnswer(i, "question", { answer }, btn, `Answer sent to ${a?.name || "the agent"}`);
    };
    const body = h("div", { class: "doc" },
      h("div", { class: "doc-label" }, icon("help"), "Question"),
      md(p?.text || i.text),
      choices.length ? h("div", { class: "choices" }, choices.map((choice) => h("button", {
        class: `choice${drafts.get(k) === choice ? " on" : ""}`,
        disabled: done || !i.answerable,
        onclick: () => {
          drafts.set(k, choice);
          rerender();
        },
      }, choice))) : null,
      done ? sentCallout(i) : !i.answerable ? offlineCallout(i) : null);
    const input = freeform ? draftInput("input", k, {
      class: "spark-input",
      placeholder: choices.length ? "Pick a choice above, or type your own answer…" : "Type your answer…",
      disabled: done || !i.answerable,
      onkeydown: onEnter(() => submit(null)),
    }) : null;
    const foot = h("div", { class: "rd-bar" },
      input ? h("div", { class: "spark-box" }, icon("sparkle"), input) : null,
      h("div", { class: "rd-actions" }, h("span", { class: "muted small" }, "Your answer goes to this exact question, once."),
        h("button", { class: "btn primary", disabled: done || !i.answerable, onclick: (e) => submit(e.currentTarget) }, icon("send"), "Send answer")));
    return [body, foot];
  }

  function formField(i, name, s, required, disabled) {
    const k = `form:${i.id}:${name}`;
    const title = s.title || name;
    let input;
    if (s.type === "boolean") {
      const on = drafts.has(k) ? drafts.get(k) : s.default === true;
      input = h("label", { class: "check" }, h("input", { type: "checkbox", checked: !!on, disabled, onchange: (e) => drafts.set(k, e.target.checked) }), h("span", {}, title));
    } else if (s.type === "array") {
      const it = s.items || {};
      const opts = Array.isArray(it.enum) ? it.enum.map((v) => [String(v), String(v)]) : Array.isArray(it.anyOf) ? it.anyOf.map((o) => [String(o.const), o.title || String(o.const)]) : [];
      const cur = new Set(drafts.has(k) ? drafts.get(k) : Array.isArray(s.default) ? s.default.map(String) : []);
      input = h("div", { class: "checks" }, opts.map(([v, label]) => h("label", { class: "check" }, h("input", {
        type: "checkbox",
        checked: cur.has(v),
        disabled,
        onchange: (e) => {
          const next = new Set(drafts.has(k) ? drafts.get(k) : cur);
          if (e.target.checked) next.add(v);
          else next.delete(v);
          drafts.set(k, [...next]);
        },
      }), h("span", {}, label))));
    } else if (Array.isArray(s.enum) || Array.isArray(s.oneOf)) {
      const opts = Array.isArray(s.enum) ? s.enum.map((v, j) => [String(v), s.enumNames?.[j] ?? String(v)]) : s.oneOf.map((o) => [String(o.const), o.title || String(o.const)]);
      const cur = drafts.has(k) ? drafts.get(k) : s.default != null ? String(s.default) : "";
      input = h("select", {
        class: "input",
        "data-k": k,
        disabled,
        onchange: (e) => {
          drafts.set(k, e.target.value);
          e.target.blur();
        },
      }, h("option", { value: "", selected: !cur }, required ? "Choose…" : "–"), opts.map(([v, label]) => h("option", { value: v, selected: v === cur }, label)));
    } else {
      const num = s.type === "number" || s.type === "integer";
      input = draftInput("input", k, { class: "input", type: num ? "number" : "text", disabled, placeholder: s.default != null ? String(s.default) : "" });
    }
    return h("div", { class: "ffield" },
      s.type === "boolean" ? null : h("div", { class: "flabel" }, title, required ? h("span", { class: "req" }, " *") : null),
      input, s.description ? h("div", { class: "fdesc" }, s.description) : null);
  }

  function formContent(i, schema) {
    const out = {};
    for (const [name, s] of Object.entries(schema?.properties || {})) {
      const k = `form:${i.id}:${name}`;
      if (s.type === "boolean") {
        out[name] = drafts.has(k) ? !!drafts.get(k) : s.default === true;
        continue;
      }
      let v = drafts.has(k) ? drafts.get(k) : s.default;
      if (v === undefined || v === null || v === "") continue;
      if (s.type === "number" || s.type === "integer") {
        v = Number(v);
        if (!Number.isFinite(v)) continue;
        if (s.type === "integer") v = Math.trunc(v);
      } else if (s.type === "array") {
        if (!Array.isArray(v)) continue;
        v = v.map(String);
      } else {
        v = String(v);
      }
      out[name] = v;
    }
    return out;
  }

  function formDetail(i, p, a) {
    const done = isSent(i.id);
    const off = done || !i.answerable;
    const schema = p?.schema || null;
    const required = new Set(schema?.required || []);
    const body = h("div", { class: "doc" },
      h("div", { class: "doc-label" }, icon("help"), "Input requested"),
      md(p?.text || i.text),
      schema ? h("div", { class: "form" }, Object.entries(schema.properties || {}).map(([name, s]) => formField(i, name, s || {}, required.has(name), off)))
        : h("p", { class: "muted small" }, "Loading the form…"),
      done ? sentCallout(i) : !i.answerable ? offlineCallout(i) : null);
    const foot = h("div", { class: "rd-bar" }, h("div", { class: "rd-actions" },
      h("button", { class: "btn danger-text", disabled: off, onclick: (e) => sendAnswer(i, "elicitation", { action: "decline" }, e.currentTarget, "Declined") }, icon("close"), "Decline"),
      h("button", {
        class: "btn primary",
        disabled: off || !schema,
        onclick: (e) => sendAnswer(i, "elicitation", { action: "accept", content: formContent(i, schema) }, e.currentTarget, `Sent to ${a?.name || "the agent"}`),
      }, icon("send"), "Submit")));
    return [body, foot];
  }

  function planDetail(i, p, need, a) {
    const k = `fb:${i.id}`;
    const done = isSent(i.id);
    const off = done || !i.answerable;
    const actions = p?.actions?.length ? p.actions : need?.actions?.length ? need.actions : [];
    const rec = p?.recommendedAction || need?.recommendedAction || actions[0] || null;
    const approve = (action, btn) => sendAnswer(i, "plan", action ? { approved: true, selectedAction: action } : { approved: true }, btn,
      `Plan approved${action ? ` (${PLAN_ACTION[action] || action})` : ""}`);
    const sendBack = (btn) => {
      const feedback = String(drafts.get(k) || "").trim();
      if (!feedback) return toast("Say what should change before sending the plan back.", "error");
      sendAnswer(i, "plan", { approved: false, feedback }, btn, "Plan sent back with your feedback");
    };
    const body = h("div", { class: "doc" },
      h("div", { class: "doc-label" }, icon("list"), "Plan"),
      md(p?.text || i.text),
      p?.planContent ? h("div", { class: "plan-content" }, md(p.planContent)) : p ? null : h("p", { class: "muted small" }, "Loading the plan…"),
      done ? sentCallout(i) : !i.answerable ? offlineCallout(i) : null);
    const others = actions.filter((x) => x !== rec);
    const foot = h("div", { class: "rd-bar" },
      h("div", { class: "spark-box" }, icon("sparkle"), draftInput("input", k, { class: "spark-input", placeholder: `Ask ${a?.name || "the agent"} to change the plan…`, disabled: off, onkeydown: onEnter((e) => sendBack(e.currentTarget)) })),
      h("div", { class: "rd-actions" },
        h("button", { class: "btn danger-text", disabled: off, onclick: (e) => sendBack(e.currentTarget) }, icon("undo"), "Send back"),
        h("div", { class: "row gap-s" },
          others.map((x) => h("button", { class: "btn soft", disabled: off, onclick: (e) => approve(x, e.currentTarget) }, PLAN_ACTION[x] || x)),
          h("button", { class: "btn primary", disabled: off, onclick: (e) => approve(rec, e.currentTarget) }, icon("check"), rec ? PLAN_ACTION[rec] || rec : "Approve"))));
    return [body, foot];
  }

  // An automation the Copilot app won't run until you act: trust its repository, or allow a permission (D1).
  function automationDetail(i) {
    const a = D.agents.get(i.agentKey);
    const s = S.model.schedule.find((x) => x.id === i.scheduleId) || null;
    const head = h("div", { class: "rd-head" }, a ? avatar(a, "md") : h("span", { class: "av av-md c-slate" }, icon("repeat")),
      h("div", { class: "rd-titles" }, h("h2", { class: "col-title" }, i.title),
        h("div", { class: "sub" }, `${s ? `${SCOPE_LABEL[s.kind] || "Automation"} · ${s.text}` : "Automation"} · blocked ${agoText(i.since)}`)),
      itemPill(i),
      i.sessionId ? openInCopilot(i.sessionId, "round-btn", null) : null);
    const body = h("div", { class: "doc" },
      h("div", { class: "doc-label" }, icon("shield"), i.blocked === "trust" ? "Waiting for you to trust its repository" : "Waiting for a permission"),
      h("p", {}, i.text),
      h("div", { class: "callout t-purple" }, icon("shield"),
        h("div", {}, h("b", {}, "Next: "), i.next || "Open it in Copilot.", " The Copilot app won't run it until then. The hub only reads its runs; it never changes them.")),
      s ? h("p", { class: "muted small" }, lastRunsFull(s), s.nextRunAt ? ` · next run ${timeLabel(s.nextRunAt)}` : "") : null);
    const foot = h("div", { class: "rd-bar" }, h("div", { class: "rd-actions" },
      h("a", { class: "btn soft", href: "#/schedule" }, icon("calendar"), "Open Schedule"),
      i.sessionId ? openInCopilot(i.sessionId, "btn primary", "Open in Copilot") : null));
    return h("section", { class: "card col rd" }, head, h("div", { class: "rd-body", "data-scroll": `rd:${i.id}` }, body), foot);
  }

  function blockedDetail(i, p) {
    const body = h("div", { class: "doc" },
      h("div", { class: "doc-label" }, icon(i.type === "permission" ? "shield" : "help"), i.type === "permission" ? "Permission request" : "Input request"),
      md(p?.text || i.text),
      p?.url ? h("p", {}, link(p.url)) : null,
      h("div", { class: "callout t-purple" }, icon("shield"),
        h("div", {}, i.type === "permission"
          ? "Permission requests are the last safety gate, so they're only answered in the Copilot app, never from the dashboard."
          : "This request can only be answered in the Copilot app.")));
    const foot = h("div", { class: "rd-bar" }, h("div", { class: "rd-actions" }, h("span", {}), openInCopilot(i.sessionId, "btn primary", "Open in Copilot")));
    return [body, foot];
  }

  function resultDetail(i, t, d, a) {
    const k = `sb:${i.taskId}`;
    const r = d?.result || null;
    const text = r?.text || d?.handoff?.text || t?.result?.preview || i.text;
    const prs = d?.prs?.length ? d.prs : t?.result?.prs || [];
    const field = (label, ...value) => [h("div", { class: "df-k" }, label), h("div", { class: "df-v" }, value)];
    const sendBack = (btn) => {
      const feedback = String(drafts.get(k) || "").trim();
      if (!feedback) return toast(`Say what ${a?.name || "the agent"} should change first.`, "error");
      act(btn, () => api("POST", `/api/tasks/${enc(i.taskId)}/send-back`, { feedback }), `Sent back to ${a?.name || "the agent"}`).then((done) => {
        if (done) {
          drafts.delete(k);
          rerender();
        }
      });
    };
    const body = h("div", { class: "doc" },
      h("div", { class: "doc-fields" },
        field("Type", RESULT_KIND[r?.kind || t?.result?.kind] || TYPE_LABEL[i.type] || "Result"),
        field("Session", t?.title || i.title),
        d?.branch ? field("Branch", d.branch) : null,
        prs.length ? field("Pull requests", h("div", { class: "pr-row" }, prs.map(prLink))) : null,
        d?.recentFiles?.length ? field("Files", `${plural(d.results.files, "file")} changed · ${d.recentFiles.slice(0, 4).map(baseName).join(", ")}`) : null),
      md(text));
    const foot = h("div", { class: "rd-bar" },
      h("div", { class: "spark-box" }, icon("sparkle"), draftInput("input", k, { class: "spark-input", placeholder: `Ask ${a?.name || "the agent"} for changes…`, onkeydown: onEnter((e) => sendBack(e.currentTarget)) })),
      h("div", { class: "rd-actions" },
        h("button", { class: "btn danger-text", onclick: (e) => sendBack(e.currentTarget) }, icon("undo"), "Send back"),
        h("div", { class: "row gap-s" },
          h("a", { class: "btn soft", href: agentHref(i.agentKey, i.taskId) }, "Open task"),
          h("button", {
            class: "btn primary",
            onclick: (e) => markReviewed(e.currentTarget, i),
          }, icon("check"), "Mark reviewed"))));
    return [body, foot];
  }

  // ---------- page: schedule ----------

  function pageSchedule() {
    const list = S.model.schedule;
    const now = Date.now();
    const overdue = list.filter((s) => s.overdue);
    // Failing or blocked now (scheduled to run again, or failed in the last 3 days), and not already listed as overdue,
    // whose rows say so too. An old failure of a manual one stays in its section, marked.
    const failing = list.filter((s) => (s.failing || s.blocked) && !s.overdue && (s.nextRunAt || now - ms(s.latestRun?.at) <= 3 * DAY));
    const listed = new Set([...overdue, ...failing].map((s) => s.id));
    const upcoming = list.filter((s) => !listed.has(s.id) && !s.paused && !s.sessionState && s.nextRunAt).sort((a, b) => ms(a.nextRunAt) - ms(b.nextRunAt));
    const section = (title, rows, note, render = schedRow) => (rows.length ? h("section", { class: "card pad sched" },
      h("div", { class: "panel-head" }, h("div", {}, h("h2", { class: "panel-title" }, title), note ? h("div", { class: "sub" }, note) : null), h("span", { class: "kcount" }, rows.length)),
      rows.map(render)) : null);
    return h("div", { class: "narrow" },
      section("Failing", failing, "Their latest run failed. Blocked ones wait on you, so they also count in Needs you.", overdueRow),
      section("Overdue", overdue, "Enabled and not paused, but more than 5 minutes past their next run without running.", overdueRow),
      section("Next 24 hours", upcoming.filter((s) => ms(s.nextRunAt) - now <= DAY), "Runs show up as Queued on the pipeline"),
      section("Later", upcoming.filter((s) => ms(s.nextRunAt) - now > DAY)),
      section("Manual, paused or on archived sessions", list.filter((s) => !listed.has(s.id) && (s.paused || s.sessionState || !s.nextRunAt))),
      list.length ? null : emptyCard("No schedules", "Session schedules and app-wide automations from the Copilot app appear here."));
  }

  const SCOPE_LABEL = { automation: "Session schedule", workflow: "App-wide automation" };
  const scheduleTags = (s) => [
    s.isCurator ? h("span", { class: "tag" }, "curator") : null,
    s.wakesAtlas ? h("span", { class: "tag", title: `Messages ${atlasName()} so it's running for its jobs. Its runs aren't shown as agent work.` }, `Wakes ${atlasName()}`) : null,
  ];
  // How the last wake-up went, judged by whether Atlas came up within 5 minutes, not by the run's status.
  function wakeLine(w, { withLink = false } = {}) {
    if (!w) return null;
    const name = atlasName();
    const at = timeLabel(w.at);
    if (w.outcome === "woke") return h("div", { class: "wake-line t-green" }, icon("check"), h("span", {}, `The ${at} wake-up woke ${name}${w.how === "message" ? ": it got the message" : ": it was running"}.`));
    if (w.outcome === "idle") return h("div", { class: "wake-line t-grey" }, icon("check"), h("span", {}, `The ${at} wake-up checked: nothing waited for ${name}, so it didn't wake it.`));
    if (w.outcome === "pending") return h("div", { class: "wake-line t-grey" }, h("i", { class: "spinner" }), h("span", {}, `Wake-up at ${at}: waiting for ${name} to come up…`));
    return h("div", { class: "wake-line t-red" }, icon("alert"),
      h("span", { class: "grow" }, h("b", {}, `Didn't wake ${name} at ${at}. `), w.reason || ""),
      withLink && w.sessionId ? openInCopilot(w.sessionId, "link-btn", "Open the run") : null);
  }
  const cadence = (s) => h("div", { class: "sub", title: s.cron ? `cron ${s.cron}` : null }, `${SCOPE_LABEL[s.kind] || "Schedule"} · ${s.text}`);
  // An app-wide automation's runs: on its schedule, the catch-up when the app starts, or by hand.
  const RUN_KINDS = [["scheduled", "on schedule"], ["catchUp", "at app start"], ["manual", "by hand"]];
  const runNote = (r) => `${agoText(r.at)}${r.status === "failed" ? " (failed)" : ""}`;
  function lastRunShort(s) {
    const runs = RUN_KINDS.map(([k, how]) => [s.runs?.[k], how]).filter(([r]) => r?.at).sort((a, b) => ms(b[0].at) - ms(a[0].at));
    if (runs.length) return `Last ran ${runNote(runs[0][0])} ${runs[0][1]}`;
    return s.lastRunAt ? `Last ran ${agoText(s.lastRunAt)}` : "Hasn't run yet";
  }
  function lastRunsFull(s) {
    const r = s.runs;
    if (!r || !RUN_KINDS.some(([k]) => r[k]?.at)) return s.lastRunAt ? `Last ran ${agoText(s.lastRunAt)}` : "Hasn't run yet";
    return [
      r.scheduled?.at ? `Last scheduled run ${runNote(r.scheduled)}` : "Never ran on schedule",
      r.catchUp?.at ? `catch-up at app start ${runNote(r.catchUp)}` : null,
      r.manual?.at ? `by hand ${runNote(r.manual)}` : null,
    ].filter(Boolean).join(" · ");
  }
  function spanText(span) {
    const m = Math.max(1, Math.round(span / 60_000));
    if (m < 60) return `${m} min`;
    const hrs = Math.round(m / 60);
    return hrs < 48 ? plural(hrs, "hour") : plural(Math.round(hrs / 24), "day");
  }

  // A failing or blocked schedule's latest run: when, the error's first line, and what to do next.
  function healthLine(s) {
    if (!s.failing && !s.blocked) return null;
    const r = s.latestRun;
    return h("div", { class: `srow-fail${s.blocked ? " blocked" : ""}` }, icon(s.blocked ? "shield" : "alert"),
      h("span", {}, `${s.blocked ? "Blocked" : "Failed"} ${agoText(r?.at) || ""}${r?.error ? `: ${r.error}` : ""} `, s.next ? h("b", {}, s.next) : null));
  }

  function overdueRow(s) {
    const a = s.agentKey ? D.agents.get(s.agentKey) : null;
    const lastRun = s.latestRun?.sessionId && (s.failing || s.blocked) ? s.latestRun.sessionId : null;
    const pillFor = s.blocked ? pill("purple", "Blocked") : s.failing ? pill("red", "Failing") : pill("orange", "Overdue");
    return h("div", agentRowProps(a, "srow od", s.kind === "automation" && !s.sessionState ? s.sessionId : null, `od:${s.id}`),
      a ? avatar(a, "sm") : h("span", { class: "av av-sm c-slate" }, icon(s.kind === "workflow" ? "repeat" : "clock")),
      h("div", { class: "srow-body" },
        h("div", { class: "srow-title" }, s.name, scheduleTags(s), a ? detailsLink(agentHref(a.key)) : null),
        cadence(s),
        h("div", { class: "srow-runs" }, lastRunsFull(s)),
        healthLine(s),
        s.wakesAtlas ? wakeLine(S.atlas?.wake?.last) : null),
      s.overdue ? h("div", { class: "srow-when" }, h("div", { class: "od-late" }, `Overdue ${spanText(Date.now() - ms(s.nextRunAt))}`), h("div", { class: "sub" }, `Was due ${timeLabel(s.nextRunAt)}`))
        : h("div", { class: "srow-when" }, h("div", {}, s.nextRunAt ? timeLabel(s.nextRunAt) : "–"), h("div", { class: "sub" }, s.nextRunAt ? "Next run" : "Manual")),
      lastRun ? openInCopilot(lastRun, "btn sm soft", "Open last run") : pillFor);
  }

  function schedRow(s) {
    const a = s.agentKey ? D.agents.get(s.agentKey) : null;
    const status = s.paused ? pill("grey", "Paused") : s.sessionState ? pill("grey", s.sessionState === "archived" ? "Session archived" : "Session deleted")
      : s.blocked ? pill("purple", "Blocked") : s.failing ? pill("red", "Failing")
      : s.overdue ? pill("orange", "Overdue") : s.nextRunAt ? pill("blue", "Scheduled") : pill("grey", "Manual");
    const when = s.nextRunAt && !s.sessionState ? (s.overdue ? `Was due ${timeLabel(s.nextRunAt)}` : timeLabel(s.nextRunAt)) : "–";
    return h("div", agentRowProps(a, "srow", s.kind === "automation" && !s.sessionState ? s.sessionId : null, `sched:${s.id}`),
      a ? avatar(a, "sm") : h("span", { class: "av av-sm c-slate" }, icon(s.kind === "workflow" ? "repeat" : "clock")),
      h("div", { class: "srow-body" }, h("div", { class: "srow-title" }, s.name, scheduleTags(s), a ? detailsLink(agentHref(a.key)) : null), cadence(s), healthLine(s),
        s.wakesAtlas ? wakeLine(S.atlas?.wake?.last) : null),
      h("div", { class: "srow-when" }, h("div", {}, when), h("div", { class: "sub" }, lastRunShort(s))),
      status);
  }

  // ---------- page: usage ----------

  function pageUsage() {
    const u = S.model.usage;
    const totals = u.days.map((_, i) => u.agents.reduce((n, a) => n + (a.byDay[i] || 0), 0));
    const max = Math.max(1, ...u.agents.flatMap((a) => a.byDay));
    const week = totals.reduce((x, y) => x + y, 0);
    return h("div", { class: "narrow" },
      h("div", { class: "stats wide" }, stat(fmtNum(totals[totals.length - 1] || 0), "Tokens today"), stat(fmtNum(week), "Last 7 days"),
        stat(u.agents[0] ? cut(u.agents[0].key === "atlas" ? atlasName() : u.agents[0].name, 28) : "–", "Top agent this week")),
      h("section", { class: "card pad" },
        h("div", { class: "panel-head" }, h("div", {}, h("h2", { class: "panel-title" }, "Tokens per agent per day"),
          h("div", { class: "sub" }, "Input plus output tokens from each session's usage records, last 7 days"))),
        u.agents.length ? h("div", { class: "usage" },
          h("div", { class: "urow uhead" }, h("span", {}, "Agent"), u.days.map((d) => h("span", { class: "uday" }, dayLabel(d))), h("span", { class: "utotal" }, "Total")),
          u.agents.map((a) => {
            // Atlas's own sessions aren't an agent's: its row opens Atlas in Copilot, and has no page of its own.
            const atlas = a.key === "atlas";
            return h("div", agentRowProps(atlas ? null : D.agents.get(a.key) || null, "urow", atlas ? S.atlas?.sessionId : null, `usage:${a.key}`),
              h("span", { class: "uname" }, avatar(a, "xs"), h("span", {}, atlas ? atlasName() : a.name), atlas ? null : detailsLink(agentHref(a.key))),
              a.byDay.map((n) => h("span", { class: "ucell", title: `${n.toLocaleString()} tokens` },
                h("i", { class: `ubar c-${a.color}`, style: { height: `${n ? Math.max(4, Math.round((n / max) * 100)) : 0}%` } }))),
              h("span", { class: "utotal" }, fmtNum(a.total)));
          }),
          h("div", { class: "urow ufoot" }, h("span", {}, "All"), totals.map((n) => h("span", { class: "uday" }, fmtNum(n))), h("span", { class: "utotal" }, fmtNum(week))))
          : infoLine("No token usage recorded in the last 7 days.", { ic: "usage", tone: "grey" })));
  }

  // ---------- page: settings ----------

  function pageSettings() {
    const st = S.settings;
    // Session pickers come from GET /api/sessions; workflow runs and wake-ups are left out, they're never a choice.
    const sess = ensure(cache.sessions, "all", "/api/sessions", 10_000);
    const allSessions = sess.data?.sessions || [];
    const pickable = allSessions.filter((x) => !x.run);
    const sessionSelect = (k, current, none = "None") => {
      const value = drafts.has(k) ? drafts.get(k) : current || "";
      const sel = h("select", {
        class: "input",
        "data-k": k,
        onchange: (e) => {
          drafts.set(k, e.target.value);
          e.target.blur();
        },
      }, h("option", { value: "", selected: !value }, none),
      pickable.map((x) => h("option", { value: x.id, selected: x.id === value }, `${cut(x.title, 70)}${x.live ? " · live" : ""}`)));
      if (value && !pickable.some((x) => x.id === value)) {
        const known = allSessions.find((x) => x.id === value);
        sel.append(h("option", { value, selected: true }, known ? cut(known.title, 70) : sess.data ? `${value.slice(0, 8)}… (not in view)` : "Loading…"));
      }
      return sel;
    };
    const save = (btn, body, ok, keys) => act(btn, () => api("PUT", "/api/settings", body), ok).then((done) => {
      if (done) {
        for (const k of keys) drafts.delete(k);
        rerender();
      }
    });
    const val = (k, fallback) => (drafts.has(k) ? drafts.get(k) : fallback);
    const row = (label, value) => h("div", { class: "kv" }, h("span", { class: "muted" }, label), h("span", {}, value));
    const hiddenAgents = S.model.agents.filter((a) => a.hidden);
    const flaggedAgents = S.model.agents.filter((a) => a.flagged);
    const flaggedTasks = S.model.tasks.filter((t) => t.flagged && t.cardId === t.id);
    const hiddenTasks = S.model.tasks.filter((t) => t.hidden);
    const unhideAgent = (a, btn) => act(btn, () => api("POST", `/api/agents/${enc(a.key)}/override`, { hidden: false }), `${a.name} is visible again`);
    const unflagAgent = (a, btn) => act(btn, () => api("POST", `/api/agents/${enc(a.key)}/override`, { flagged: false }), `${a.name} unflagged`);
    const unflagTask = (t, btn) => act(btn, () => api("POST", `/api/tasks/${enc(t.id)}/flag`, { flagged: false }), "Task unflagged");
    const unhideTask = (t, btn) => act(btn, () => api("POST", `/api/tasks/${enc(t.id)}/review`, { action: "unhide" }), "Task is visible again");
    // A choice prefilled from the command line (P10): it's a draft until Save, and applied only once.
    const pre = ui.route.prefill || {};
    const prefilled = [];
    for (const [k, draft, card] of [["atlas", "set:planner", "Atlas"], ["curator", "set:curator", "Curator"]]) {
      const id = pre[k];
      if (!id) continue;
      if (!prefillsApplied.has(`${draft}:${id}`)) {
        prefillsApplied.add(`${draft}:${id}`);
        drafts.set(draft, id);
      }
      if (drafts.get(draft) === id) prefilled.push(card);
    }
    return h("div", { class: "narrow settings" },
      prefilled.length ? infoLine(`Prefilled from the command line: press Save in the ${prefilled.join(" and the ")} card${prefilled.length > 1 ? "s" : ""} to keep it. Nothing changes until you do.`, { ic: "edit", tone: "blue" }) : null,
      atlasSettingsCard(sessionSelect, allSessions),
      atlasManagerCard(),
      h("section", { class: "card pad" },
        h("h2", { class: "panel-title" }, "Curator"),
        h("p", { class: "sub" }, `The session that names agents, writes notes and hides noise through the curator API; ${orchName()} unless you choose another. Refresh queues one message to it.`),
        h("div", { class: "form" }, h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Session"), sessionSelect("set:curator", st.curator_session_id))),
        row("Last overlay", S.curator.overlayGeneratedAt ? `${timeLabel(S.curator.overlayGeneratedAt)} (${agoText(S.curator.overlayReceivedAt || S.curator.overlayGeneratedAt)})` : "None yet"),
        h("div", { class: "row gap" },
          h("button", { class: "btn primary", onclick: (e) => save(e.currentTarget, { curator_session_id: val("set:curator", st.curator_session_id) || null }, "Curator saved", ["set:curator"]) }, "Save"),
          h("button", {
            class: "btn soft",
            disabled: !st.curator_session_id,
            onclick: (e) => act(e.currentTarget, () => api("POST", "/api/curator/refresh", {}), (r) => (r.deduplicated ? "A refresh is already queued" : "Refresh requested")),
          }, icon("refresh"), "Refresh now"))),
      plannerSettingsCard(),
      requestsSettingsCard(),
      h("section", { class: "card pad" },
        h("h2", { class: "panel-title" }, "View"),
        h("div", { class: "form two" },
          h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Hide agents and results after (days)"),
            draftInput("input", "set:cutoff", { class: "input", type: "number", min: "0.25", max: "90", step: "0.25", value: String(st.item_cutoff_days) })),
          h("div", { class: "ffield" }, h("span", { class: "flabel" }, "Theme"), h("div", { class: "seg" }, [["light", "Light"], ["dark", "Dark"], ["system", "System"]].map(([id, label]) => h("button", {
            class: theme() === id ? "on" : null,
            onclick: () => {
              localStorage.setItem("agenthub.theme", id);
              rerender();
            },
          }, label))))),
        h("div", { class: "row gap" }, h("button", {
          class: "btn primary",
          onclick: (e) => {
            const days = Number(val("set:cutoff", st.item_cutoff_days));
            save(e.currentTarget, { item_cutoff_days: days }, "Saved", ["set:cutoff"]);
          },
        }, "Save"))),
      h("section", { class: "card pad" },
        h("h2", { class: "panel-title" }, "Hidden and flagged"),
        hiddenAgents.length || flaggedAgents.length || flaggedTasks.length || hiddenTasks.length ? h("div", { class: "list" },
          flaggedAgents.map((a) => h("div", { class: "lrow" }, avatar(a, "xs"), h("span", { class: "grow" }, a.name, h("span", { class: "tag" }, "flagged")), h("button", { class: "btn sm soft", onclick: (e) => unflagAgent(a, e.currentTarget) }, "Unflag"))),
          flaggedTasks.slice(0, 30).map((t) => h("div", { class: "lrow" }, icon("flag"), h("span", { class: "grow" }, t.title, h("span", { class: "tag" }, "flagged task")), h("button", { class: "btn sm soft", onclick: (e) => unflagTask(t, e.currentTarget) }, "Unflag"))),
          hiddenAgents.map((a) => h("div", { class: "lrow" }, avatar(a, "xs"), h("span", { class: "grow" }, a.name, h("span", { class: "tag" }, "hidden agent")), h("button", { class: "btn sm soft", onclick: (e) => unhideAgent(a, e.currentTarget) }, "Show"))),
          hiddenTasks.slice(0, 30).map((t) => h("div", { class: "lrow" }, icon("eyeOff"), h("span", { class: "grow" }, t.title, h("span", { class: "tag" }, "hidden task")), h("button", { class: "btn sm soft", onclick: (e) => unhideTask(t, e.currentTarget) }, "Show"))))
          : infoLine("Nothing is hidden or flagged. Flag agents and tasks with their flag button; hide an agent with Edit on its page.", { ic: "flag", tone: "grey" })),
      accessCard(row),
      h("section", { class: "card pad" },
        h("h2", { class: "panel-title" }, "Hub"),
        h("div", { class: "kvs" },
          row("Version", `${S.hub.version} · pid ${S.hub.pid}`),
          row("Running since", `${timeLabel(S.hub.startedAt)} (${agoText(S.hub.startedAt)})${STARTED_BY[S.hub.startedBy] ? `, ${STARTED_BY[S.hub.startedBy]}` : ""}`),
          row("Live sidecars", h("span", { id: "live-sidecars" }, beat.data ? String(beat.data.liveSidecars) : "…")),
          row("Starts", hubStartLine()),
          row("App window", appWindowLine()),
          row("Kill switch", S.hub.killSwitch ? "On: sidecars are inert and nothing starts the hub (npm run enable)" : "Off (npm run disable turns it on)"),
          row("Updates", hubUpdateLine()),
          row("Copilot app data", S.hub.appDb?.ok ? "Readable (read-only)" : `Unavailable${S.hub.appDb?.error ? `: ${cut(S.hub.appDb.error, 80)}` : ""}`)),
        S.hub.app?.signInTask ? h("label", { class: "check" }, h("input", {
          type: "checkbox",
          checked: S.hub.app.atSignIn !== false,
          onchange: (e) => {
            const on = e.currentTarget.checked;
            act(e.currentTarget, () => api("PUT", "/api/app", { atSignIn: on }), on ? "The window opens when you sign in to Windows" : "The window won't open at sign-in: the hub still starts").then(() => cache.app.clear());
          },
        }), h("span", {}, "Open the Agent Hub window when I sign in to Windows (the hub starts then either way)")) : null,
        S.hub.update ? h("label", { class: "check" }, h("input", {
          type: "checkbox",
          checked: S.planner?.settings?.auto_update !== false,
          onchange: (e) => {
            const on = e.currentTarget.checked;
            act(e.currentTarget, () => api("PUT", "/api/planner/settings", { auto_update: on }), on ? "The hub updates itself again" : "The hub won't update itself");
          },
        }), h("span", {}, "Update from the team's main once its tests pass here (every 15 minutes in working hours, fast-forward only, then a restart)")) : null));
  }
  // How the hub was started (winapp.mjs startedByOf).
  const STARTED_BY = {
    signin: "started at Windows sign-in",
    start: "started by its start task",
    open: "started from the Start menu",
    sidecar: "started by a session's sidecar, so it stops when that session does",
    hand: "started by hand",
  };
  // When the hub starts by itself: through the app's tasks (`npm run setup`), or a session's sidecar.
  function hubStartLine() {
    const a = S.hub.app;
    if (a?.signInTask && a?.startTask) return "At Windows sign-in, and when a session's sidecar finds it down: Task Scheduler starts it, outside every Copilot session";
    if (a?.startTask) return "When a session's sidecar finds it down: Task Scheduler starts it, outside every Copilot session";
    if (S.hub.autostart) return "When a session's sidecar finds it down, and then it stops with that session (npm run setup starts it at Windows sign-in, outside every session)";
    return "Only by hand: npm start (npm run setup starts it at Windows sign-in)";
  }
  // The Agent Hub window (`npm run setup`): its Start menu entry, and whether it opens at sign-in. What Task Scheduler
  // has is GET /api/app's to say.
  function appWindowLine() {
    const a = S.hub.app;
    if (!a) return "Not set up: npm run setup adds Agent Hub to the Start menu, as its own window (Windows)";
    const now = ensure(cache.app, "me", "/api/app", 30_000).data?.app;
    const gone = now?.setUp ? [now.tasks?.signin, now.tasks?.start].filter((t) => t?.name && !t.exists).map((t) => `“${t.name}”`) : [];
    if (gone.length) return `Task Scheduler doesn't have ${gone.join(" or ")} any more: run npm run setup again`;
    if (now?.setUp && now.runsHere === false) return "Its tasks start another folder's Agent Hub, or a Node that isn't there any more: run npm run setup again here";
    if (now?.setUp && !now.startMenu) return "Its Start menu entry is gone: run npm run setup again";
    if (!a.signInTask) return "Agent Hub in the Start menu, but setup couldn't make its sign-in task, so nothing opens or starts when you sign in: run npm run setup again";
    return `Agent Hub in the Start menu${a.atSignIn !== false ? ", and it opens when you sign in to Windows" : ""}`;
  }
  // How the hub's self-update stands: its last update, or the commit whose tests failed.
  function hubUpdateLine() {
    const u = S.hub.update;
    if (!u) return "Off: this hub doesn't update itself";
    if (S.planner?.settings?.auto_update === false) return "Off (turn it on below)";
    if (u.waiting) return `On, but waiting: the hub can't restart itself now (${u.waiting})`;
    if (u.blocked) return `On, but the team's main at ${String(u.blocked.to || "").slice(0, 7)} can't land here: ${u.blocked.reason}`;
    if (u.failed) return `On. The team's main at ${String(u.failed).slice(0, 7)} failed its tests here, so the hub stays as it is until main moves`;
    return u.updatedAt ? `On. Last updated ${timeLabel(u.updatedAt)}, to ${String(u.to || "").slice(0, 7)}` : "On, from the team's main (main's upstream)";
  }

  // Who can use the hub: the browsers you signed in, and the agent token the sidecars and Atlas read.
  function accessCard(row) {
    const c = ensure(cache.access, "me", "/api/access", 10_000);
    const a = c.data;
    const head = [h("h2", { class: "panel-title" }, "Access"),
      h("p", { class: "sub" }, "The Agent Hub window signs in by itself. Another browser signs in with a single-use link from ", h("code", {}, "npm run url"), ". The sidecars and Atlas use the agent token in ",
        h("code", {}, "~/.agent-hub/token"), ": it can report in, deliver messages, write Atlas's drafts and add to your list, but it can't answer, approve, message sessions or change settings.")];
    if (!a) return h("section", { class: "card pad" }, head, h("p", { class: "muted small" }, c.error ? cut(c.error.message, 160) : "Loading…"));
    const others = a.browsers.filter((b) => !b.current).length;
    const refresh = () => {
      cache.access.clear();
      rerender();
    };
    const rotate = (btn) => {
      if (!window.confirm("Rotate the agent token? The sidecars and Atlas move to the new one by themselves, and the old one keeps working for an hour.")) return;
      act(btn, () => api("POST", "/api/access/rotate-token", {}), "Agent token rotated").then(refresh);
    };
    return h("section", { class: "card pad" }, head,
      h("div", { class: "kvs" },
        row("Signed-in browsers", h("div", {}, a.browsers.map((b) => h("div", {}, `${b.name}${b.current ? " (this one)" : ""} · since ${timeLabel(b.createdAt)} · last seen ${agoText(b.lastSeen) || "just now"}`)))),
        row("Agent token", `fingerprint ${a.token.fingerprint}${a.token.rotatedAt ? ` · rotated ${timeLabel(a.token.rotatedAt)}` : ""}`)),
      h("div", { class: "row gap" },
        h("button", {
          class: "btn soft",
          disabled: !others,
          onclick: (e) => act(e.currentTarget, () => api("POST", "/api/access/sign-out-others", {}), (r) => `Signed out ${plural(r.signedOut, "browser")}`).then(refresh),
        }, others ? `Sign out ${plural(others, "other browser")}` : "No other browsers"),
        h("button", { class: "btn soft", onclick: (e) => rotate(e.currentTarget) }, icon("refresh"), "Rotate the agent token")));
  }

  function atlasSettingsCard(sessionSelect, allSessions = []) {
    const A = S.atlas;
    const P = S.planner;
    if (!A || !P) return null;
    const s = P.settings;
    const name = atlasName();
    const KEYS = ["atlas_plan_at", "work_from", "work_until", "curate_every", "atlas_triggers"];
    const val = (k) => (drafts.has(`atlas:${k}`) ? drafts.get(`atlas:${k}`) : s[k]);
    const time = (k) => draftInput("input", `atlas:${k}`, { class: "input", type: "time", step: "300", value: s[k] });
    const field = (label, ...kids) => h("label", { class: "ffield" }, h("span", { class: "flabel" }, label), ...kids);
    const on = h("input", { type: "checkbox", checked: !!val("atlas_triggers"), onchange: (e) => drafts.set("atlas:atlas_triggers", e.target.checked) });
    const titleOf = (id) => {
      const t = allSessions.find((x) => x.id === id)?.title;
      return t ? `“${cut(t, 48)}”` : `session ${id.slice(0, 8)}…`;
    };
    const save = async (btn) => {
      const session = drafts.has("set:planner") ? drafts.get("set:planner") : S.settings.planner_session_id || "";
      const newName = String(drafts.has("set:name") ? drafts.get("set:name") : S.settings.orchestrator_name || "").trim() || null;
      if (!(await act(btn, () => api("PUT", "/api/settings", { planner_session_id: session || null, orchestrator_name: newName })))) return;
      const body = Object.fromEntries(KEYS.map((k) => [k, val(k)]));
      body.curate_every = Number(body.curate_every);
      body.atlas_triggers = on.checked;
      if (await act(btn, () => api("PUT", "/api/planner/settings", body), `${name}'s settings saved`)) {
        for (const k of KEYS) drafts.delete(`atlas:${k}`);
        drafts.delete("set:planner");
        drafts.delete("set:name");
        rerender();
      }
    };
    // One Atlas: a curator in another session splits the work, and a separate orchestrator from before is gone.
    const curator = S.settings.curator_session_id;
    const split = !!(curator && A.sessionId && curator !== A.sessionId);
    const legacy = S.settings.legacy_orchestrator_session_id;
    const status = !A.sessionId ? "No session: choose one here, or set the curator below."
      : `${A.title ? cut(A.title, 48) : `${A.sessionId.slice(0, 8)}…`} · ${A.live ? "running" : "not running"} · sidecar ${A.sidecarVersion || "unknown"}`
        + (A.canTrigger ? "" : ". The schedule needs sidecar 0.5: reload its extensions.");
    const checkLine = (c, what) => !c ? null
      : c.answeredAt ? `${what}: answered at ${clockOnly(c.answeredAt)}${c.answer && c.answer !== "ok" ? ` (${c.answer})` : ""}.`
      : c.status === "sent" ? `${what}: sent at ${clockOnly(c.at)}, not answered yet. If it's waiting for your approval, that shows in the review queue.`
      : `${what}: ${c.status}${c.reason ? `, ${c.reason}` : ""}.`;
    const checks = [checkLine(A.check, "Last check"), checkLine(A.checkWorkiq, "Last WorkIQ check")].filter(Boolean);
    const runCheck = (btn, kind) => act(btn, () => api("POST", "/api/atlas/check", { kind }), `Check sent to ${name}`);
    return h("section", { class: "card pad" },
      h("h2", { class: "panel-title" }, name),
      h("p", { class: "sub" }, `One session does all of this: it plans your day, answers Ask ${name} (${IS_MAC ? "⌘K" : "Ctrl K"}), takes new tasks when you let ${name} decide, and runs the curation passes. `
        + `It drafts your plan each morning, revises it when you give directions, and drafts the diary and the weekly review. `
        + `The hub wakes it on this schedule with fixed messages marked as automations, which carry no authority of yours: only in this session, never at night or with the kill switch on. `
        + `If ${name} isn't running, a job is missed, not queued; it still goes out if ${name} is back before the job's window closes. `
        + `After 10 minutes, a notification offers to open ${name}.`),
      legacy ? infoLine(`Ask ${name} used to go to ${titleOf(legacy)}. It now goes to ${name}, the session that plans your day.`, {
        ic: "inbox",
        tone: "blue",
        action: h("button", { class: "btn sm soft", onclick: (e) => act(e.currentTarget, () => api("PUT", "/api/settings", { orchestrator_session_id: null }), "Dismissed") }, "Dismiss"),
      }) : null,
      split ? infoLine(`The curator is another session, ${titleOf(curator)}: Refresh now goes there, and everything else to ${name}. Choose ${name}'s session as the curator below to keep one ${name}.`, { ic: "alert", tone: "orange" }) : null,
      h("div", { class: "form two" },
        field("Session", sessionSelect("set:planner", S.settings.planner_session_id, "Same as the curator")),
        field("Name", draftInput("input", "set:name", { class: "input", value: S.settings.orchestrator_name, placeholder: "Atlas", maxlength: "40" })),
        h("div", { class: "ffield" }, h("span", { class: "flabel" }, "Status"), h("div", { class: "muted small" }, status),
          A.sessionId ? h("div", { class: "muted small", title: `${name}'s session id, for a wake-up automation's prompt` }, "Session id ", h("code", {}, A.sessionId)) : null),
        field("Draft the plan at", time("atlas_plan_at")),
        field("Curation pass every (minutes)", draftInput("input", "atlas:curate_every", { class: "input", type: "number", min: "15", max: "240", step: "5", value: String(s.curate_every) })),
        field("Working hours from", time("work_from")),
        field("Working hours until", time("work_until"))),
      h("label", { class: "check" }, on, h("span", {}, `Let the hub wake ${name} on this schedule`)),
      h("p", { class: "muted small" }, `Also on the schedule: a midday re-plan, the diary and the weekly review, each half an hour before your check-in, wrap-up and review times. Curation runs only when sessions changed since its last pass.`),
      h("div", { class: "row gap" },
        h("button", { class: "btn primary", onclick: (e) => save(e.currentTarget) }, "Save"),
        h("button", { class: "btn soft", disabled: !A.sessionId, title: `Sends ${name} one automation message whose shell call reports back to the hub`, onclick: (e) => runCheck(e.currentTarget, "hub") }, icon("bolt"), `Check ${name}`),
        h("button", { class: "btn soft", disabled: !A.sessionId, title: `Also has ${name} make one read-only WorkIQ call for today's meetings`, onclick: (e) => runCheck(e.currentTarget, "workiq") }, icon("calendar"), "Check WorkIQ"),
        A.sessionId ? openInCopilot(A.sessionId, "btn ghost", "Open in Copilot") : null),
      checks.length ? h("p", { class: "muted small" }, checks.join(" ")) : null,
      jobsGrid(A.jobs),
      h("div", { class: "atlas-lines" },
        h("div", { class: "muted small" }, A.curation?.today
          ? `Curation: ${plural(A.curation.today, "pass", "passes")} today, the last at ${clockOnly(A.curation.lastAt)}. It runs every ${s.curate_every} minutes in working hours, only when sessions changed.`
          : `Curation: no pass today yet. It runs every ${s.curate_every} minutes in working hours, only when sessions changed.`),
        A.wake ? wakeLine(A.wake.last, { withLink: true })
          : h("div", { class: "muted small" }, `Wake-up: none set up. After the Copilot app restarts, open ${name} once, or add a wake-up automation (README, Waking Atlas).`)));
  }

  /**
   * Atlas as your session manager (0.15): restarts of sessions an app restart cut off (off until you turn them on),
   * its jury, and the jury's report card, where a kind it earned can go ahead without a click.
   */
  function atlasManagerCard() {
    const P = S.planner;
    if (!P) return null;
    const s = P.settings;
    const name = atlasName();
    const x = AO().atlas;
    const val = (k) => (drafts.has(`mgr:${k}`) ? drafts.get(`mgr:${k}`) : s[k]);
    const restarts = h("input", { type: "checkbox", checked: !!val("atlas_restarts"), onchange: (e) => drafts.set("mgr:atlas_restarts", e.target.checked) });
    const jury = h("input", { type: "checkbox", checked: val("jury") !== false, onchange: (e) => drafts.set("mgr:jury", e.target.checked) });
    const save = async (btn) => {
      if (await act(btn, () => api("PUT", "/api/planner/settings", { atlas_restarts: restarts.checked, jury: jury.checked }), `${name}'s duties saved`)) {
        drafts.delete("mgr:atlas_restarts");
        drafts.delete("mgr:jury");
        cache.jury.clear();
        rerender();
      }
    };
    const c = s.jury ? ensure(cache.jury, "jury", "/api/jury", 10_000) : null;
    const r = x?.restarts;
    const today = r ? (r.today ? `Today: ${plural(r.today, "restart")}${r.back ? `, ${r.back} came back` : ""}${r.missed ? `, ${r.missed} didn't` : ""}.` : "None today.") : "";
    return h("section", { class: "card pad", "data-key": "settings-manager" },
      h("h2", { class: "panel-title" }, `${name} as your session manager`),
      h("p", { class: "sub" }, `${name} watches your sessions: what waits on you, failed or cut off mid-task, in its bubble, your plan and the diary, with no new notifications. `
        + `On Fridays the weekly review lists finished sessions you could archive in Copilot; ${name} never archives anything.`),
      h("label", { class: "check" }, restarts, h("span", {}, `Restart sessions an app restart or crash cut off mid-task: ${name} sends each one message to carry on, once, in working hours`)),
      h("p", { class: "muted small" }, `Only sessions of yours and Project coordinators (a Project restarts its own), never one that waits on you (or waited on you when it was cut off, or whose Project does), an automation or workflow run, `
        + `an archived session or an always-on agent (${name} wakes those). At most 10 a day; each ends in the bell: it came back, or it didn't. ${today}`),
      h("label", { class: "check" }, jury, h("span", {}, `Let ${name}'s jury vote on what waits on you, in its curation passes (${(s.jury_models || []).join(", ")})`)),
      h("p", { class: "muted small" }, `Three short-lived reviewers each pick one of the item's own options, or leave it to you. The hub compares their votes with what you then choose, `
        + `in Copilot or here. A kind of item goes ahead without a click only once a unanimous jury matched you 95% of the time over 20 of your decisions, with no miss in the last 10, `
        + `and only when you turn it on below; even then you get a 10-minute heads-up. Permissions, blocked automations, PR approvals and merges, messages to people, `
        + `anything about production, and anything that mentions merging, approving, deploying, sending, deleting, archiving or forcing always wait for you. `
        + `Turned off, the jury neither votes nor goes ahead on anything.`),
      h("div", { class: "row gap" }, h("button", { class: "btn primary", onclick: (e) => save(e.currentTarget) }, "Save")),
      s.jury ? juryReportView(c?.data?.report ?? null, { toggles: true }) : null);
  }

  const JOB_ROWS = [["plan", "Plan"], ["midday", "Midday"], ["diary", "Diary"], ["weekly", "Weekly review"]];
  const JOB_WORD = { done: ["green", "Done"], sent: ["blue", "Sent"], missed: ["orange", "Missed"], skipped: ["grey", "Skipped"], waiting: ["grey", "Waiting"] };
  /** A job on Atlas's card: done once its draft landed, else how its message went, with the reason. */
  function jobCell(j) {
    if (!j) return h("span", { class: "jcell-none", "aria-label": "not due" }, "–");
    const st = j.done ? "done" : j.status;
    const [tone, word] = JOB_WORD[st] || ["grey", st || "–"];
    const el = pill(tone, word);
    el.title = [j.at ? `${word} · ${timeLabel(j.at)}` : word, !j.done && j.reason ? j.reason : null].filter(Boolean).join(": ");
    return el;
  }
  /** Atlas's daily jobs over the last workdays, oldest first, and why today's aren't done yet. */
  function jobsGrid(days) {
    if (!days?.length) return null;
    const cols = [...days].reverse();
    const rows = JOB_ROWS.filter(([k]) => k !== "weekly" || cols.some((d) => d.jobs[k]));
    const today = days[0];
    const notes = rows.map(([k, label]) => [label, today.jobs[k]]).filter(([, j]) => j && !j.done && j.reason)
      .map(([label, j]) => `${label}: ${JOB_WORD[j.status]?.[1].toLowerCase() || j.status}, ${j.reason}.`);
    return h("div", { class: "jgrid-wrap" },
      h("div", { class: "label" }, `Jobs, last ${cols.length} workdays`),
      h("div", { class: "jgrid", role: "table", "aria-label": `${atlasName()}'s jobs over the last ${cols.length} workdays`, style: { "--cols": String(cols.length) } },
        h("div", { class: "jg-row jg-head", role: "row" }, h("span", { role: "columnheader" }, "Job"),
          cols.map((d) => h("span", { role: "columnheader" }, `${d.weekday.slice(0, 3)} ${Number(d.date.slice(8))}`))),
        rows.map(([k, label]) => h("div", { class: "jg-row", role: "row" }, h("span", { class: "jg-label", role: "rowheader" }, label),
          cols.map((d) => h("span", { role: "cell" }, jobCell(d.jobs[k])))))),
      notes.length ? h("p", { class: "muted small" }, `Today: ${notes.join(" ")}`) : null);
  }

  function plannerSettingsCard() {
    const P = S.planner;
    if (!P) return null;
    const s = P.settings;
    const FIELDS = ["plan_at", "checkin_at", "wrapup_at", "weekly_day", "weekly_at", "notifications"];
    const val = (k) => (drafts.has(`plan:${k}`) ? drafts.get(`plan:${k}`) : s[k]);
    const time = (k, name = null) => draftInput("input", `plan:${k}`, { class: "input", type: "time", step: "300", value: s[k], "aria-label": name });
    const field = (label, ...kids) => h("label", { class: "ffield" }, h("span", { class: "flabel" }, label), ...kids);
    const day = h("select", {
      class: "input",
      "data-k": "plan:weekly_day",
      "aria-label": "Weekly review day",
      onchange: (e) => {
        drafts.set("plan:weekly_day", Number(e.target.value));
        e.target.blur();
      },
    }, WEEKDAY_NAMES.map((name, i) => h("option", { value: String(i), selected: Number(val("weekly_day")) === i }, name)));
    const notif = h("input", { type: "checkbox", checked: !!val("notifications"), onchange: (e) => drafts.set("plan:notifications", e.target.checked) });
    // Comma-separated in the box, a list in the settings.
    const leaveOut = draftInput("input", "plan:leave_out_meetings", { class: "input", value: (s.leave_out_meetings || []).join(", "), placeholder: "None", maxlength: "600" });
    const save = async (btn) => {
      const body = Object.fromEntries(FIELDS.map((k) => [k, val(k)]));
      body.weekly_day = Number(body.weekly_day);
      body.notifications = notif.checked;
      body.leave_out_meetings = String(leaveOut.value || "").split(",").map((x) => x.trim()).filter(Boolean);
      if (await act(btn, () => api("PUT", "/api/planner/settings", body), "Planning times saved")) {
        for (const k of [...FIELDS, "leave_out_meetings"]) drafts.delete(`plan:${k}`);
        rerender();
      }
    };
    return h("section", { class: "card pad" },
      h("h2", { class: "panel-title" }, "Daily planning"),
      h("p", { class: "sub" }, `When the hub nudges you about your priorities. Nothing fires between ${hhmm(P.nudges.quiet.from)} and ${hhmm(P.nudges.quiet.until)}, and there are no daily nudges on weekends. A nudge missed while the hub was down comes once when it's back, on the same day.`),
      h("div", { class: "form two" },
        field("Plan your day (only if nothing is planned)", time("plan_at")),
        field("Check-in (priorities nobody has touched)", time("checkin_at")),
        field("Wrap-up and diary", time("wrapup_at")),
        field("Weekly review", h("div", { class: "row gap-s nowrap" }, day, time("weekly_at", "Weekly review time"))),
        field("Leave out meetings whose title contains (comma-separated)", leaveOut)),
      h("label", { class: "check" }, notif, h("span", {}, "Show nudges as Windows notifications too (they always show in the bell), and one when something new needs you")),
      h("p", { class: "muted small" }, "Something new that needs you (a question, plan, permission or blocked automation still waiting after a minute) comes as one notification, batched, never at night or on a muted day. Clicking a notification opens the dashboard in your default browser. If that browser isn't signed in to the hub yet, run ",
        h("code", {}, "npm run url"), " once and open the link it prints there. Notifications never contain your token."),
      h("div", { class: "row gap" },
        h("button", { class: "btn primary", onclick: (e) => save(e.currentTarget) }, "Save"),
        h("button", { class: "btn soft", onclick: (e) => act(e.currentTarget, () => api("POST", "/api/planner/notify-test", {}), "Test notification sent: look at the corner of your screen") }, icon("bell"), "Send a test notification")));
  }

  // 0.17: where Today's Needs you from people comes from: the Secretary's feed, a file on this machine.
  function requestsSettingsCard() {
    const R = S.requests;
    if (!R) return null;
    const f = R.feed || {};
    const saved = S.settings.requests_feed || "";
    const k = "set:requests_feed";
    const input = draftInput("input", k, { class: "input", value: saved, placeholder: "Empty: the hub finds it on its own", maxlength: "500", spellcheck: "false" });
    const status = f.state === "ok" ? `Reading ${plural(f.items, "request")}${R.feed.updatedAt ? `, written ${timeLabel(R.feed.updatedAt)}` : ""}${f.readAt ? `; read ${timeLabel(f.readAt)}` : ""}`
      : f.state === "none" ? (f.looking ? "Looking for the Secretary's feed in your Copilot sessions' folders…"
        : f.lost ? "The feed the hub found is gone. It looks for another every half hour."
        : "No feed found. The Secretary writes one in its session's files\\secretary folder (messages.json).")
      : f.state === "missing" ? (f.auto ? "The feed the hub found is gone. It's looking for another." : "Nothing at the saved path.")
      : f.state === "too_big" ? "The file is over 5 MB, so the hub doesn't read it."
      : "The file isn't a feed the hub can read: not valid JSON, or its items aren't a list.";
    const save = (btn, value) => act(btn, () => api("PUT", "/api/settings", { requests_feed: value }), value ? "Feed saved" : "The hub finds the feed on its own").then((r) => {
      if (r) {
        drafts.delete(k);
        rerender();
      }
    });
    return h("section", { class: "card pad" },
      h("h2", { class: "panel-title" }, "Requests"),
      h("p", { class: "sub" }, "Today's Needs you from people comes from the Secretary's feed of Teams and email requests: a file on this machine that the hub only reads. Nothing in it is logged, and it never notifies you or adds to a count."),
      h("div", { class: "kvs" },
        h("div", { class: "kv" }, h("span", { class: "muted" }, "Feed"), h("span", {}, status)),
        f.path ? h("div", { class: "kv" }, h("span", { class: "muted" }, f.auto ? "Found at" : "Saved path"), h("span", { class: "req-path" }, f.path)) : null),
      h("div", { class: "form" }, h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Feed file (leave empty to find it on its own)"), input)),
      h("div", { class: "row gap" },
        h("button", { class: "btn primary", onclick: (e) => save(e.currentTarget, String(input.value || "").trim() || null) }, "Save"),
        h("button", { class: "btn soft", disabled: !saved, onclick: (e) => save(e.currentTarget, null) }, icon("search"), "Find it on its own")));
  }

  // ---------- page: today (priorities, diary, nudges) ----------

  const CANT = [["blocked", "Blocked"], ["someone_else", "Needs someone else"], ["no_time", "No time"]];
  const NUDGE_ICON = { plan: ["sun", "orange"], checkin: ["clock", "blue"], wrapup: ["moon", "indigo"], weekly: ["calendar", "green"], need: ["help", "purple"], "needs-you": ["help", "purple"], atlas: ["sparkle", "orange"], automations: ["repeat", "orange"], "always-on": ["play", "green"], "always-on-missed": ["alert", "red"], update: ["refresh", "green"], "update-failed": ["alert", "red"], restart: ["refresh", "green"], "restart-missed": ["alert", "red"], jury: ["people", "blue"] };
  const PRIO_ORDER = { open: 0, done: 1, blocked: 2, pushed: 3, dropped: 4 };
  const LINK_STATUS = { review: "has a result for you", queued: "queued", done: "done", idle: "idle" };
  const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const prioUrl = (id, action) => `/api/planner/priorities/${enc(id)}${action ? `/${action}` : ""}`;
  const prioPost = (btn, id, action, body, ok) => act(btn, () => api("POST", prioUrl(id, action), body || {}), ok);
  const inSentence = (label) => (/^(Today|Tomorrow|Yesterday)$/.test(label) ? label.toLowerCase() : label);
  const onDay = (label) => (/^(Today|Yesterday)$/.test(label) ? label.toLowerCase() : `on ${label}`);
  const oneLine = (s, n) => cut(String(s || "").replace(/\s+/g, " ").trim(), n);
  function hhmm(t) {
    const [hr, mi] = String(t || "0:0").split(":").map(Number);
    return new Date(2000, 0, 1, hr, mi).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  function dateOf(key) {
    const [y, m, d] = String(key).split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  const longDate = (key) => dateOf(key).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
  const shortDate = (key) => dateOf(key).toLocaleDateString([], { month: "short", day: "numeric" });
  function greeting() {
    const hr = new Date().getHours();
    const daypart = S.planner?.daypart || (hr < 12 ? "morning" : hr < 18 ? "afternoon" : "evening");
    const first = String(S.hub.user?.name || "").trim().split(/\s+/)[0];
    return first ? `Good ${daypart}, ${first}` : `Good ${daypart}`;
  }

  function pageToday() {
    const P = S.planner;
    if (!P) return emptyCard("Daily planning needs a newer hub", "Restart the hub to get Agent Hub 0.5.");
    return h("div", { class: "today-page" },
      alwaysOnStrip(),
      h("div", { class: "today" },
        h("div", { class: "today-main" }, planCard(P), P.phase !== "plan" || P.evening || P.diary.source !== "hub" ? diaryCard(P) : null),
        h("div", { class: "today-side" }, teamCard(), weekCard(P), nudgeCard(P))));
  }

  function planCard(P) {
    const planning = P.phase === "plan";
    const rows = [...P.priorities].sort((a, b) => PRIO_ORDER[a.status] - PRIO_ORDER[b.status] || a.position - b.position);
    const c = P.counts;
    return h("section", { class: `card plan${planning ? " planning" : ""}` },
      stageHeader(P),
      atlasBar(P),
      P.plan?.day ? dayBlockView(P.plan.day) : null,
      requestsBlock(S.requests),
      !planning && c.total ? h("div", { class: "plan-bar steps-line" }, h("span", { class: "steps-text" }, `${c.done} of ${c.total} done`), bar((c.done / c.total) * 100, "green")) : null,
      P.focusGoals.length ? h("div", { class: "focus" }, h("span", { class: "focus-l" }, icon("target"), "This week's focus"), P.focusGoals.map((g) => h("span", { class: "goal" }, g))) : null,
      pendingCallout(P),
      rows.length ? h("div", { class: "prio-head" }, h("h2", { class: "panel-title" }, "Today's priorities"), h("span", { class: "sub" }, dayLine(c))) : null,
      rows.length ? h("div", { class: "prios" }, rows.map((p) => prioRow(p, P, rows))) : null,
      deferralList(P),
      P.phase === "finished" ? null : addBox(P),
      planning && P.priorities.length > 5 ? h("div", { class: "muted small plan-hint" }, "That's more than 5. A short list is easier to finish: push the rest to tomorrow from their ⋯ menu.") : null,
      P.carryovers.length ? carryBox(P) : null,
      P.backlog?.count ? infoLine(`${plural(P.backlog.count, "older item")} ${P.backlog.count === 1 ? "is" : "are"} in the Backlog: nobody touched ${P.backlog.count === 1 ? "it" : "them"} for 3 workdays. The weekly review clears it, and nothing is deleted.`,
        { ic: "inbox", tone: "grey", cls: "backlog-line", action: h("a", { class: "btn sm soft", href: "#/week" }, "See them") }) : null,
      directionsBox(P),
      planHistory(P));
  }

  // ---------- the day's stages ----------
  // The header names the stage the day is in (Plan · Work · Wrap up · Diary) with its time, and carries the one next
  // step. The clock moves the day on: it starts at the plan time once there's a plan and closes itself at night, so the
  // black button only confirms; it's never disabled and never a gate.

  const STAGES = [["plan", "Plan"], ["work", "Work"], ["wrapup", "Wrap up"], ["diary", "Diary"]];

  function stageHeader(P) {
    const st = P.stage || { current: P.phase === "finished" ? "diary" : P.phase === "day" ? "work" : P.phase, planAt: P.settings.plan_at, wrapupAt: P.settings.wrapup_at, closeAt: "21:00" };
    const cur = STAGES.findIndex(([k]) => k === st.current);
    const time = {
      plan: `by ${hhmm(st.planAt)}`,
      work: P.startedAt ? `since ${clockOnly(P.startedAt)}` : `from ${hhmm(st.planAt)}`,
      wrapup: hhmm(st.wrapupAt),
      diary: P.finishedAt ? `${st.finishedBy === "night" ? "closed" : "finished"} ${clockOnly(P.finishedAt)}` : `closes ${hhmm(st.closeAt)}`,
    };
    return h("div", { class: "stage-head" },
      h("div", { class: "stage-top" },
        h("div", { class: "plan-date grow" }, icon("sun"), longDate(P.date)),
        stageButton(P, st)),
      P.weekend ? null : h("ol", { class: "stages", "aria-label": "Your day" }, STAGES.map(([k, label], i) => h("li", {
        class: `stage ${i < cur ? "past" : i === cur ? "now" : "next"}`,
        "aria-current": i === cur ? "step" : null,
      }, h("span", { class: "stage-dot" }, i < cur ? icon("check") : null), h("span", { class: "stage-l" }, label), h("span", { class: "stage-t" }, time[k])))),
      h("p", { class: "stage-sub" }, stageLine(P, st)));
  }

  /** The day's one next step: never disabled; the clock moves the day on without it. */
  function stageButton(P, st) {
    if (st.current === "diary") {
      return h("button", { class: "btn sm soft", onclick: (e) => act(e.currentTarget, () => api("POST", "/api/planner/reopen-day", {}), "Day reopened") }, icon("undo"), "Reopen");
    }
    if (st.current === "wrapup") return h("button", { class: "btn primary", onclick: () => openFinishDay(P) }, icon("moon"), "Finish day");
    if (!P.priorities.length) {
      return h("button", {
        class: "btn primary",
        onclick: () => {
          const input = app.querySelector(".plan .addbox-input");
          input?.focus();
          toast("Type what matters today and press Enter.");
        },
      }, icon("plus"), "Add your first priority");
    }
    if (!st.confirmed) return h("button", { class: "btn primary", onclick: (e) => keepPlan(e.currentTarget) }, "Keep this plan", icon("forward"));
    return h("button", { class: "btn sm soft", onclick: () => openFinishDay(P) }, icon("moon"), "Finish day");
  }

  /** One line under the stages: where the day is, and what happens next on its own. */
  function stageLine(P, st) {
    const name = atlasName();
    if (P.weekend) return P.priorities.length ? "The weekend: nothing runs on its own." : "The weekend: no plan, no nudges.";
    if (st.current === "diary") {
      return st.finishedBy === "night"
        ? `The day closed itself at ${clockOnly(P.finishedAt)}. What's still open waits as a leftover.`
        : `You finished the day at ${clockOnly(P.finishedAt)}. What you moved on waits in that day's plan.`;
    }
    if (st.current === "wrapup") return `Time to wrap up: tick off what's done and look over the diary, then finish the day. If you don't, it closes itself at ${hhmm(st.closeAt)}.`;
    if (st.current === "work") {
      const how = st.startedBy === "clock" ? `It started on its own at ${hhmm(st.planAt)}.` : "You started it.";
      return st.confirmed ? `${how} Wrap-up at ${hhmm(st.wrapupAt)}.`
        : `${how} Keep this plan to make it yours: ${name}'s later changes then wait for your Apply.`;
    }
    if (!P.priorities.length) {
      return `What matters today? Add 3 to 5 priorities.${P.plan?.atlasDrafted ? "" : ` If ${name} hasn't drafted a plan by ${hhmm(st.planAt)}, the hub plans from what's waiting.`}`;
    }
    return `${P.plan?.proposed ? `${name} drafted this plan; change anything, and your changes stay. ` : ""}The day starts on its own at ${hhmm(st.planAt)}, or now with Keep this plan.`;
  }

  async function keepPlan(btn) {
    const r = await act(btn, () => api("POST", "/api/planner/start", {}));
    if (r) toast(r.curator === "asked" ? `Plan kept. ${atlasName()} is matching agents to your priorities.` : "Plan kept. It's yours now.");
  }

  // ---------- Atlas on the plan ----------

  const atlasName = () => S.atlas?.name || orchName();
  const REV_KIND = { draft: "Morning draft", reply: "After your direction", midday: "Midday suggestion", fallback: "The hub's plan", chat: "After your message", update: "Atlas's update" };
  const REV_STATE = { applied: "applied", pending: "waiting for you", dismissed: "dismissed", undone: "undone", superseded: "replaced" };
  // A job Atlas missed, in the past tense: what was true then, not now (it may well be running again).
  const missedText = (t, name, what) => (/isn't running/.test(t.reason || "")
    ? `${name} was offline at ${clockOnly(t.at)} and missed ${what}`
    : `${name} missed ${what} at ${clockOnly(t.at)}${t.reason ? ` (${t.reason})` : ""}`);

  /** Who planned the day: Atlas's proposal and summary, the hub's fallback, or where Atlas is with it (drafting, offline, not yet). */
  function atlasBar(P) {
    const A = S.atlas;
    const name = atlasName();
    const pl = P.plan || {};
    if (pl.source === "hub") {
      const why = !A?.sessionId ? "No planner session is chosen, so the hub planned from what was waiting."
        : pl.fallback?.replaceable ? `${name} hasn't drafted today's plan yet. Its first draft replaces this one while you haven't changed it.`
        : `${name} hasn't drafted today's plan yet. You've made this one yours, so its draft will wait for your Apply.`;
      return h("div", { class: "atlas-bar hub-plan" },
        h("span", { class: "atlas-badge" }, icon("inbox"), "The hub's plan", pl.at ? h("span", { class: "atlas-at" }, ` · ${clockOnly(pl.at)}`) : null),
        h("span", { class: "atlas-summary grow" }, why),
        A?.sessionId && !A.live ? openInCopilot(A.sessionId, "btn sm soft", `Open ${name}`) : null);
    }
    if (!A?.sessionId) return null;
    if (pl.revision) {
      return h("div", { class: "atlas-bar" },
        h("span", { class: "atlas-badge" }, icon("sparkle"), pl.proposed ? `Proposed by ${name}` : `Planned with ${name}`, pl.at ? h("span", { class: "atlas-at" }, ` · ${clockOnly(pl.at)}`) : null),
        pl.summary ? h("span", { class: "atlas-summary" }, pl.summary) : null);
    }
    if (P.phase !== "plan" || P.weekend) return null;
    const t = A.triggers.find((x) => x.kind === "plan" && x.day === P.date);
    if (t?.status === "sent" && !t.stale && !["failed", "expired", "cancelled"].includes(t.messageStatus)) {
      return h("div", { class: "atlas-bar" }, h("span", { class: "atlas-badge" }, h("i", { class: "spinner" }), `${name} is drafting your plan…`));
    }
    const scheduled = !!P.settings.atlas_triggers;
    // A plan job Atlas missed still goes out when it's back, until half an hour before the check-in.
    const catchUp = scheduled && t?.status !== "sent" && pl.planBy && Date.now() < Date.parse(pl.planBy);
    const fallback = !pl.fallback ? ` If there's no plan by ${hhmm(pl.fallbackAt || P.settings.plan_at)}, the hub plans from what's waiting.` : "";
    if (!A.live) {
      const w = A.wake?.last;
      return h("div", { class: "callout t-orange atlas-off" }, icon("moon"),
        h("div", { class: "grow" }, h("b", {}, `${name} is offline. `), catchUp
          ? `When it's back before ${clockOnly(pl.planBy)}, it drafts today's plan.${fallback}`
          : `It can't draft today's plan until it's running.${fallback}`,
          w?.outcome === "missed" ? h("div", { class: "small" }, `Its ${timeLabel(w.at)} wake-up didn't wake it: ${w.reason}`) : null),
        openInCopilot(A.sessionId, "btn sm soft", "Open in Copilot"));
    }
    return h("div", { class: "atlas-bar" },
      h("span", { class: "atlas-badge" }, icon("sparkle"), t?.status === "missed" ? `${missedText(t, name, "the draft")}; it's running now.`
        : !scheduled || pl.planDue ? `No plan from ${name} yet today` : `${name} drafts your plan at ${hhmm(P.settings.atlas_plan_at)}`),
      h("span", { class: "grow" }),
      h("button", { class: "btn sm soft", onclick: (e) => sendDirection(e.currentTarget, "Please draft today's plan now.") }, "Ask it now"));
  }

  // ---------- people's requests (0.17): the Secretary's queue ----------
  // Today's Needs you from people: the Secretary's feed of Teams and email requests, deduplicated by the hub, with the
  // asks Atlas's plan still carries folded in. Open ones first, by priority; what waits on others, FYI and done stay
  // folded. Nothing here notifies, badges or counts anywhere else, and a stale or missing source is a muted line.
  const REQ_SOURCE = {
    dm: { ic: "chat", label: "DM", tone: "indigo", line: "Teams DMs" },
    group: { ic: "people", label: "Group chat", tone: "indigo", line: "group chats" },
    mention: { ic: "megaphone", label: "Mention", tone: "indigo", line: "mentions" },
    email: { ic: "mail", label: "Email", tone: "blue", line: "email" },
    teams: { ic: "chat", label: "Teams", tone: "indigo" },
  };
  const REQ_SHOWN = 5;
  const reqSource = (s) => REQ_SOURCE[s] || { ic: "chat", label: "Message", tone: "slate" };
  // A request's owner when it isn't you; yours (or none) goes without saying.
  function otherOwner(owner) {
    const o = String(owner || "").trim().toLowerCase();
    if (!o || o === "you" || o === "me") return null;
    const name = String(S.hub.user?.name || "").trim().toLowerCase();
    return name && (o === name || o === name.split(/\s+/)[0]) ? null : String(owner).trim();
  }
  function dueText(due) {
    if (!due) return null;
    const day = due.length === 10;
    const end = day ? dateOf(due).getTime() + DAY - 1 : ms(due);
    const label = day ? (sameDay(dateOf(due), new Date()) ? "today" : shortDate(due)) : timeLabel(due);
    return `${end < Date.now() ? "was due" : "due"} ${label}`;
  }
  function requestRow(r, { compact = false } = {}) {
    const src = reqSource(r.source);
    const owner = otherOwner(r.owner);
    const meta = [r.from || "Someone", r.where && r.where !== r.from && r.source !== "dm" ? `in ${r.where}` : null, src.label,
      owner ? `owner ${owner}` : null, dueText(r.due), r.at ? ago(r.at) : null, r.by === "atlas" ? `from ${atlasName()}'s plan` : null].filter(Boolean);
    const mark = r.status === "done" ? null : r.priority === "urgent" ? pill("red", "Urgent") : r.priority === "today" && !compact ? pill("orange", "Today") : null;
    const href = typeof r.link === "string" && r.link.startsWith("https://") && SAFE_URL.test(r.link) ? r.link : null;
    const more = [r.next && r.text ? r.text : null, r.why ? `Why: ${r.why}` : null].filter(Boolean).join("\n\n");
    const what = `the ${src.label === "DM" ? "DM" : src.label.toLowerCase()} from ${r.from || "someone"}`;
    return h("div", { class: `req-row${compact ? " compact" : ""}`, "data-key": `req:${r.id}` },
      h("span", { class: `req-src t-${src.tone}`, title: src.label }, icon(src.ic)),
      h("div", { class: "req-body" },
        h("div", { class: "req-text", title: more || null }, mark, mark ? " " : null, r.next || r.text || "No text"),
        h("div", { class: "req-meta" }, meta.join(" · "))),
      href ? h("a", {
        class: "btn sm soft req-open",
        href,
        target: "_blank",
        rel: "noopener noreferrer",
        title: "Open the message",
        "aria-label": `Open ${what}`,
        onclick: (e) => e.stopPropagation(),
      }, icon("external"), "Open") : null,
      // Yours to fold away once dealt with (0.18); a request the feed itself says is done has nothing to undo.
      r.status !== "done" ? h("button", {
        class: "req-done",
        title: "Mark done",
        "aria-label": `Mark done: ${what}`,
        onclick: (e) => markRequest(r, true, e.currentTarget),
      }, icon("check"))
        : r.marked ? h("button", {
          class: "btn sm soft req-reopen",
          title: "Back to Needs you",
          "aria-label": `Reopen ${what}`,
          onclick: (e) => markRequest(r, false, e.currentTarget),
        }, "Reopen") : null);
  }

  const REQ_RANK = { urgent: 0, today: 1, week: 2, fyi: 3 };
  // The hub's own order (requests.mjs): open by priority, due date, then oldest; the rest newest first.
  const reqDue = (due) => (!due ? Infinity : due.length === 10 ? Date.parse(`${due}T23:59:59`) : ms(due));
  const REQ_ORDER = {
    open: (a, b) => (REQ_RANK[a.priority] ?? 2) - (REQ_RANK[b.priority] ?? 2) || reqDue(a.due) - reqDue(b.due) || (ms(a.at) || Infinity) - (ms(b.at) || Infinity),
    newest: (a, b) => ms(b.at) - ms(a.at),
  };
  /** Moves a request between the queue's groups on the page at once, as the hub's next push will. */
  function moveRequest(r, done, markedAt) {
    const R = S?.requests;
    if (done && S.home?.note?.asks) S.home.note.asks = S.home.note.asks.filter((a) => a.id !== r.id);
    if (!R) return;
    let it = null;
    for (const g of ["open", "waiting", "fyi", "done"]) {
      const i = (R[g] || []).findIndex((x) => x.id === r.id);
      if (i >= 0) it = R[g].splice(i, 1)[0];
    }
    if (!it) return;
    if (done) R.done.unshift({ ...it, marked: { at: markedAt || new Date().toISOString(), status: it.status }, status: "done" });
    else {
      const back = { ...it, status: it.marked?.status || "open" };
      delete back.marked;
      const g = back.status === "waiting" || back.status === "delegated" ? "waiting" : back.priority === "fyi" ? "fyi" : "open";
      R[g].push(back);
      R[g].sort(g === "open" ? REQ_ORDER.open : REQ_ORDER.newest);
    }
    R.counts = { open: R.open.length, waiting: R.waiting.length, fyi: R.fyi.length, done: R.done.length };
  }

  /**
   * Marks a request done, or back (Reopen, Undo): kept by the hub, never written to the Secretary's feed. The row moves
   * at once, and focus goes on to the next row's button, so a run of them can be cleared from the keyboard.
   */
  async function markRequest(r, done, btn = null) {
    const row = btn?.closest(".req-row");
    const next = [row?.nextElementSibling, row?.previousElementSibling].find((x) => x?.matches?.(".req-row"))?.dataset.key || null;
    const res = await act(btn, async () => {
      const out = await api("POST", "/api/requests/mark", { id: r.id, done });
      moveRequest(r, done, out?.marked_at);
      rerender();
      const pick = (sel) => (sel ? app.querySelector(sel) : null);
      const key = (k) => `[data-key="${CSS.escape(k)}"]`;
      const to = btn
        ? pick(next && `${key(next)} ${done ? ".req-done" : ".req-reopen"}`) || pick('.reqs-toggle[data-group="done"]') || pick(".note-asks-more")
        : pick(`${key(`req:${r.id}`)} .req-done`);
      to?.focus({ preventScroll: true });
      return out;
    });
    if (!res) return;
    if (done) toast("Marked done", "ok", { label: "Undo", run: () => markRequest(r, false) });
    else toast("Reopened");
  }
  /** What the feed checked, in one muted line: each source's last check, or what's wrong with the feed. */
  function coverageText(R) {
    const f = R.feed || {};
    const c = R.coverage;
    if (f.state === "none") return f.lost ? "The Secretary's feed is gone; the hub looks for it every half hour (Settings → Requests)" : "No Secretary feed found yet (Settings → Requests)";
    if (f.state === "missing") return f.auto ? "The feed the hub found is gone; it's looking for another (Settings → Requests)" : "Nothing at the feed's saved path (Settings → Requests)";
    if (f.state === "too_big") return "The feed is too big to read (Settings → Requests)";
    if (f.state === "invalid") return `The feed can't be read since ${timeLabel(f.since)}${f.items ? `, so this is what it said at ${timeLabel(f.readAt)}` : " (Settings → Requests)"}`;
    if (!c) return null;
    if (!c.listed) return `Feed ${c.updatedAt ? timeLabel(c.updatedAt) : "time unknown"}${c.stale ? " (stale)" : ""} · it doesn't list its sources`;
    return c.sources.map((s) => {
      const line = reqSource(s.source).line || s.source;
      if (!s.checkedAt) return `${line} not checked`;
      return `${line} ${s.ok ? "" : "failed "}${timeLabel(s.checkedAt)}${s.stale ? " (stale)" : ""}`;
    }).join(" · ");
  }
  function requestsBlock(R) {
    if (!R) return null;
    const f = R.feed || {};
    const c = R.counts || { open: 0, waiting: 0, fyi: 0, done: 0 };
    // No Secretary here (none found, ever), and nothing from Atlas's plan: nothing to show.
    if (f.auto && f.state === "none" && !f.lost && !(c.open + c.waiting + c.fyi + c.done)) return null;
    const shown = ui.reqAll ? R.open : R.open.slice(0, REQ_SHOWN);
    const more = R.open.length - shown.length;
    const groups = [["waiting", "Waiting", "Waiting on someone, or delegated", R.waiting], ["fyi", "FYI", "For your information", R.fyi], ["done", "Done", "Answered or done", R.done]]
      .filter((g) => g[3].length);
    const open = groups.find((g) => g[0] === ui.reqGroup);
    const toggle = (k) => () => {
      ui.reqGroup = ui.reqGroup === k ? null : k;
      rerender();
    };
    const cov = coverageText(R);
    return h("div", { class: "reqs", role: "region", "aria-label": "Needs you from people" },
      h("div", { class: "reqs-head" }, h("span", { class: "dayblock-l" }, icon("people"), "Needs you"),
        h("span", { class: "reqs-sub" }, R.open.length ? `${R.open.length} from people` : "from people")),
      R.open.length ? h("div", { class: "reqs-list" }, shown.map((r) => requestRow(r))) : h("div", { class: "reqs-empty" }, "Nothing from people waits on you."),
      more > 0 || (ui.reqAll && R.open.length > REQ_SHOWN) ? h("button", {
        class: "link-btn reqs-more",
        onclick: () => {
          ui.reqAll = !ui.reqAll;
          rerender();
        },
      }, more > 0 ? `Show ${more} more` : "Show fewer") : null,
      groups.length ? h("div", { class: "reqs-groups" }, groups.map(([k, label, title, list]) => h("button", {
        class: "reqs-toggle",
        title,
        "data-group": k,
        "aria-expanded": String(ui.reqGroup === k),
        onclick: toggle(k),
      }, `${label} · ${list.length}`))) : null,
      open ? h("div", { class: "reqs-list reqs-folded", role: "list", "aria-label": open[2] },
        open[3].slice(0, 60).map((r) => requestRow(r, { compact: true })),
        open[3].length > 60 ? h("div", { class: "reqs-empty" }, `and ${open[3].length - 60} more`) : null) : null,
      cov ? h("div", { class: "reqs-cov" }, cov) : null);
  }

  function dayBlockView(d) {
    // Its asks fold into the Needs you queue below (requestsBlock), with the Secretary's feed.
    if (!d.summary && !d.meetings?.length && !d.notes) return null;
    return h("div", { class: "dayblock" },
      h("div", { class: "dayblock-row" },
        h("span", { class: "dayblock-l" }, icon("calendar"), "Your day"),
        d.summary ? h("span", { class: "dayblock-sum" }, d.summary) : null,
        d.meetings?.length ? h("div", { class: "meetings" }, d.meetings.map((m) => h("span", { class: "meeting", title: m.end ? `${hhmm(m.start)} to ${hhmm(m.end)}` : null }, h("b", {}, hhmm(m.start)), m.title))) : null),
      d.notes ? h("div", { class: "muted small dayblock-notes" }, d.notes) : null);
  }

  async function sendDirection(btn, text) {
    const r = await act(btn, () => api("POST", "/api/plan/directions", { text }));
    if (r) toast(r.live ? `Sent to ${atlasName()}.` : `${atlasName()} isn't running. It'll pick this up when it's next running.`);
    return r;
  }

  /** "Tell Atlas what to change…", and what became of the last direction: updating, waiting for Atlas, or the change it made. */
  function directionsBox(P) {
    const A = S.atlas;
    if (!A?.sessionId || P.phase === "finished") return null;
    const name = atlasName();
    const k = "plan:direction";
    const input = draftInput("input", k, { class: "addbox-input", maxlength: "2000", placeholder: `Tell ${name} what to change…`, "aria-label": `Tell ${name} what to change` });
    const send = async (btn) => {
      const text = input.value.trim();
      if (!text) return;
      if (await sendDirection(btn, text)) {
        drafts.delete(k);
        input.value = "";
      }
    };
    input.addEventListener("keydown", onEnter(() => send(null)));
    const dirs = P.plan?.directions || [];
    const last = dirs[dirs.length - 1];
    const change = P.plan?.last;
    let status = null;
    if (last && ["queued", "sent", "delivered"].includes(last.status)) {
      status = A.live
        ? h("div", { class: "dir-status" }, h("i", { class: "spinner" }), h("span", { class: "grow" }, h("b", {}, "Updating… "), `${name} is revising the plan: “${cut(last.text, 90)}”`))
        : h("div", { class: "dir-status t-orange" }, icon("clock"), h("span", { class: "grow" }, `${name} isn't running. It'll pick up “${cut(last.text, 70)}” when it's next running.`), openInCopilot(A.sessionId, "btn sm soft", "Open in Copilot"));
    } else if (last?.status === "failed") {
      status = h("div", { class: "dir-status t-red" }, icon("alert"), h("span", { class: "grow" }, `Couldn't send “${cut(last.text, 60)}”: ${last.error || "it failed"}.`));
    }
    return h("div", { class: "directions" },
      h("label", { class: "addbox atlas-box" }, icon("sparkle"), input,
        h("button", { class: "btn sm primary", onclick: (e) => send(e.currentTarget) }, icon("send"), "Send")),
      status,
      !status && change ? h("div", { class: "dir-change" }, icon("check"),
        h("span", { class: "grow" }, h("b", {}, `${name} updated the plan`), change.changes ? `: ${change.changes}` : "", h("span", { class: "muted" }, ` · ${clockOnly(change.at)}`)),
        h("button", { class: "btn sm ghost", onclick: (e) => act(e.currentTarget, () => api("POST", `/api/plan/revisions/${change.rev}/undo`, {}), "Undone: back to the previous plan") }, icon("undo"), "Undo")) : null);
  }

  /** A revision Atlas offered that waits for the user (D7): nothing changes until they apply it. */
  function pendingCallout(P) {
    const pd = P.plan?.pending;
    if (!pd) return null;
    const run = (btn, action, ok) => act(btn, () => api("POST", `/api/plan/revisions/${pd.rev}/${action}`, {}), ok);
    return h("div", { class: "callout t-purple" }, icon("sparkle"),
      h("div", { class: "grow" },
        h("b", {}, `${atlasName()} suggests changes${pd.kind === "midday" ? " for the afternoon" : ""}: `), pd.changes || pd.summary || "a revised plan.",
        pd.titles?.length ? h("div", { class: "muted small mt" }, pd.titles.join(" · ")) : null,
        pd.marks ? h("div", { class: "muted small" }, `It also marks ${plural(pd.marks, "item")} done or dropped; each can be undone.`) : null),
      h("button", { class: "btn sm primary", onclick: (e) => run(e.currentTarget, "apply", "Plan updated") }, "Apply"),
      h("button", { class: "btn sm ghost", onclick: (e) => run(e.currentTarget, "dismiss", "Dismissed") }, "Dismiss"));
  }

  function deferralList(P) {
    const list = P.plan?.deferrals || [];
    if (!list.length || P.phase === "finished") return null;
    return h("div", { class: "deferrals" }, list.map((d) => h("div", { class: "deferral" }, icon("forward"),
      h("div", { class: "grow" }, `${atlasName()} suggests moving `, h("b", {}, d.text), ` to ${inSentence(d.toLabel)}`, d.reason ? h("span", { class: "muted" }, `: ${d.reason}`) : null),
      h("button", { class: "btn sm soft", onclick: (e) => prioPost(e.currentTarget, d.priorityId, "push", { to: d.toDate }, `Moved to ${inSentence(d.toLabel)}`) }, "Move it"),
      h("button", { class: "btn sm ghost", onclick: (e) => act(e.currentTarget, () => api("POST", `/api/plan/deferrals/${enc(d.priorityId)}/keep`, {})) }, "Keep"))));
  }

  function planHistory(P) {
    const hist = P.plan?.history || [];
    if (hist.length < 2) return null;
    const open = !!ui.planHistory;
    return h("div", { class: "plan-history" },
      h("button", {
        class: "link-btn",
        "aria-expanded": open ? "true" : "false",
        onclick: () => {
          ui.planHistory = !open;
          rerender();
        },
      }, icon(open ? "arrowUp" : "arrowDown"), `Plan history · ${plural(hist.length, "revision")}`),
      open ? h("div", { class: "hist" }, [...hist].reverse().map((r) => h("div", { class: `hist-row s-${r.state}` },
        h("span", { class: "hist-rev" }, `#${r.rev}`),
        h("span", { class: "muted small" }, clockOnly(r.at)),
        h("span", { class: "grow" }, r.changes || r.summary || REV_KIND[r.kind] || r.kind),
        h("span", { class: "tag" }, `${REV_KIND[r.kind] || r.kind} · ${REV_STATE[r.state] || r.state}`)))) : null);
  }

  function dayLine(c) {
    if (!c.total) return "Nothing planned yet. Add what matters below.";
    const parts = [`${c.done} of ${c.total} done`];
    if (c.working) parts.push(`${c.working} being worked on`);
    if (c.needs) parts.push(`${c.needs} need${c.needs === 1 ? "s" : ""} you`);
    return parts.join(" · ");
  }

  function prioRow(p, P, rows) {
    const open = p.status === "open";
    return h("div", {
      class: `prio s-${p.status}`,
      "data-id": p.id,
      ondragover: (e) => dragOver(e, p.id),
      ondragleave: (e) => e.currentTarget.classList.remove("drop-before", "drop-after"),
      ondrop: (e) => dropOn(e, p.id, rows),
    },
    h("span", { class: "prio-grip", title: "Drag to reorder", draggable: "true", ondragstart: (e) => dragStart(e, p.id), ondragend: dragEnd }, icon("grip")),
    prioCheck(p),
    h("div", { class: "prio-main" },
      ui.editing === p.id ? prioEditor(p) : h("div", { class: "prio-text" },
        // An open priority's text is its Edit button (Tab, then Enter), with a quiet pencil on hover or focus.
        open ? h("button", {
          class: "prio-t editable",
          "data-key": `prio-t:${p.id}`,
          title: "Edit",
          "aria-label": `Edit “${p.text}”`,
          onclick: () => editPrio(p),
        }, p.text, icon("edit", "prio-pen")) : h("span", { class: "prio-t" }, p.text),
        p.carried ? h("span", { class: "tag", title: `From an earlier day${p.origin === "hub" ? "; the hub picked it" : p.origin === "atlas" ? `; ${atlasName()} picked it` : ""}${p.slips > 1 ? `, carried ${p.slips} times` : ""}` }, p.slips > 1 ? `from earlier ×${p.slips}` : "from earlier") : null,
        p.mark ? markTag(p) : null),
      p.why && ui.editing !== p.id ? h("div", { class: "prio-why" }, p.why) : null,
      prioLine(p),
      open ? evidenceChips(p) : null,
      open ? suggestionChips(p) : null),
    h("div", { class: "prio-right" }, ownerChip(p), prioPill(p),
      h("button", { class: "more-btn", "data-key": `prio-more:${p.id}`, title: "More", "aria-label": `More for “${cut(p.text, 40)}”`, "aria-haspopup": "menu", onclick: (e) => openMenu(e.currentTarget, prioMenu(p, P, rows)) }, icon("more"))));
  }

  // Atlas marked it done or dropped: from the user's own chat with it, or in a revision they applied. Soft: one click undoes it.
  function markTag(p) {
    const name = atlasName();
    return h("span", { class: "tag mark-tag", title: `${name} marked it ${p.mark.status}${p.mark.from === "chat" ? " after your message in its chat" : " in a change you applied"}` },
      `${p.mark.status === "done" ? "Done" : "Dropped"} ${p.mark.from === "chat" ? "from your chat" : `by ${name}`}`,
      h("button", { class: "link-btn", title: "Put it back as it was", onclick: (e) => prioPost(e.currentTarget, p.id, "unmark", {}, "Undone") }, icon("undo"), "Undo"));
  }

  // D8: what its linked sessions show. Outlined, because the hub infers it from its links; one tap confirms it, or
  // waves it off for good.
  function evidenceChips(p) {
    const e = p.looksDone || p.dropHint;
    if (!e) return null;
    const done = !!p.looksDone;
    return h("div", { class: "evidence" },
      h("span", { class: `pill pill-outline ${done ? "t-green" : "t-grey"}`, title: "From its linked sessions" }, h("i", { class: "pdot" }), done ? "Looks done" : "Drop it?"),
      h("a", {
        class: "evidence-why",
        href: "#",
        "data-session": e.sessionId || null,
        title: "Open that session in Copilot",
        onclick: (ev) => openSession(ev, e.sessionId, null),
      }, e.text),
      e.pr ? prLink(e.pr) : null,
      h("button", {
        class: "btn sm soft",
        onclick: (ev) => (done
          ? act(ev.currentTarget, () => api("PATCH", prioUrl(p.id), { done: true }), "Marked done")
          : prioPost(ev.currentTarget, p.id, "drop", {}, "Dropped")),
      }, icon(done ? "check" : "close"), done ? "Mark done" : "Drop it"),
      h("button", {
        class: "btn sm ghost",
        title: done ? "It isn't done: stop suggesting it" : "Keep it on the list",
        onclick: (ev) => prioPost(ev.currentTarget, p.id, "suggestion", { key: e.key, accept: false }, "Kept open"),
      }, done ? "Not yet" : "Keep it"));
  }

  function prioCheck(p) {
    if (p.status === "open" || p.status === "done") {
      const done = p.status === "done";
      return h("button", {
        class: `pcheck${done ? " on" : ""}`,
        title: done ? "Mark as not done" : "Mark as done",
        "aria-label": done ? `Mark “${cut(p.text, 40)}” as not done` : `Mark “${cut(p.text, 40)}” as done`,
        "aria-pressed": done ? "true" : "false",
        onclick: (e) => act(e.currentTarget, () => api("PATCH", prioUrl(p.id), { done: !done })),
      }, icon("check"));
    }
    return h("span", { class: `pcheck ghost s-${p.status}`, "aria-hidden": "true" }, icon({ pushed: "forward", dropped: "close", blocked: "ban" }[p.status]));
  }

  function prioLine(p) {
    const why = p.cant ? `${p.cant.label}${p.cant.note ? `: ${p.cant.note}` : ""}` : "";
    if (p.status === "pushed") return h("div", { class: "prio-line" }, p.cant ? `Couldn't do it today (${why}). ` : "", `Moved to ${inSentence(p.pushedLabel)}.`);
    if (p.status === "dropped") return h("div", { class: "prio-line" }, "Dropped.");
    if (p.status === "blocked") return h("div", { class: "prio-line t-red" }, `Can't do: ${why || "blocked"}`);
    return p.links.length ? h("div", { class: "prio-links" }, p.links.map(linkChip)) : null;
  }

  function linkChip(l) {
    if (l.missing) return h("span", { class: "lchip missing", title: "It's no longer in view" }, icon("alert"), l.name);
    const need = l.needs?.[0];
    const href = need ? reviewHref(need.itemId) : agentHref(l.agentKey, l.kind === "task" ? l.taskId : null);
    const session = need ? S.model.review.items.find((i) => i.id === need.itemId)?.sessionId
      : l.kind === "task" ? taskSession(D.tasks.get(l.taskId)) : agentSession(D.agents.get(l.agentKey));
    const label = need ? `needs you: ${oneLine(need.text, 70)}`
      : l.status === "working" ? `working${l.todo ? ` · ${stepsText(l.todo)}` : ""}${l.line ? ` · ${oneLine(l.line, 60)}` : ""}`
      : LINK_STATUS[l.status] || l.status || "";
    return h("a", { class: `lchip t-${need ? "purple" : TONE[l.status] || "grey"}`, href, "data-session": session || null, title: `Open in Copilot: ${l.kind === "task" && l.agentName ? `${l.agentName}: ${l.name}` : l.name}`, onclick: (e) => openSession(e, session, href) },
      avatar({ icon: l.icon, color: l.color, name: l.name }, "xs"),
      h("span", { class: "lchip-name" }, l.kind === "task" ? cut(l.name, 44) : l.name),
      label ? h("span", { class: "lchip-st" }, label) : null);
  }

  function ownerChip(p) {
    const o = p.owner;
    if (o.kind === "you") return h("span", { class: "owner you", title: "You're doing this yourself" }, h("span", { class: "owner-me", "aria-hidden": "true" }, initials()), "You");
    if (o.kind === "agent") {
      return h("span", { class: "owner", title: o.more ? `${o.name} and ${plural(o.more, "more link")}` : o.name },
        avatar(o, "xs"), h("span", { class: "owner-name" }, o.name), o.more ? h("span", { class: "muted" }, `+${o.more}`) : null);
    }
    if (p.status !== "open") return null;
    return h("button", { class: "owner none", title: "Link an agent or a task", onclick: () => openLinkPicker(p) }, icon("plus"), "Assign");
  }

  function prioPill(p) {
    if (p.status === "done") return pill("green", "Done");
    if (p.status === "pushed") return pill("grey", `→ ${p.pushedLabel}`);
    if (p.status === "dropped") return pill("grey", "Dropped");
    if (p.status === "blocked") return pill("red", "Can't do");
    return p.live ? statusPill(p.live.status) : null;
  }

  function suggestionChips(p) {
    if (!p.suggestions?.length) return null;
    const by = p.suggestions.some((s) => s.source === "atlas" || s.source === "curator") ? `Suggested by ${atlasName()}` : "Suggested by the hub, from names that match";
    return h("div", { class: "suggs" },
      h("span", { class: "suggs-l", title: by }, icon("sparkle"), "Suggested"),
      p.suggestions.map((s) => h("span", { class: "sugg", title: s.reason || null },
        s.type === "agent" || s.type === "task" ? avatar({ icon: s.icon, color: s.color }, "xs") : h("span", { class: "sugg-ic" }, icon(s.type === "only_you" ? "user" : "plus")),
        h("span", { class: "sugg-name" }, s.type === "task" ? cut(s.name, 46) : s.name),
        s.reason ? h("span", { class: "sugg-why" }, oneLine(s.reason, 70)) : null,
        h("button", {
          class: "sugg-yes",
          title: s.type === "start_agent" ? "Give it to an agent" : s.type === "only_you" ? "Yes, it's mine" : "Link it",
          "aria-label": `Accept: ${s.name}`,
          onclick: (e) => acceptSuggestion(e.currentTarget, p, s),
        }, icon("check")),
        h("button", { class: "sugg-no", title: "Not this", "aria-label": `Dismiss: ${s.name}`, onclick: (e) => prioPost(e.currentTarget, p.id, "suggestion", { key: s.key, accept: false }) }, icon("close")))));
  }

  function acceptSuggestion(btn, p, s) {
    if (s.type === "start_agent") {
      // Starting an agent is a new task; sending it links the priority, and then the suggestion has done its job.
      return openNewTask(null, { text: p.text, priorityId: p.id, onSent: () => api("POST", prioUrl(p.id, "suggestion"), { key: s.key, accept: true }).catch(() => {}) });
    }
    return prioPost(btn, p.id, "suggestion", { key: s.key, accept: true }, s.type === "only_you" ? "Marked as yours" : `Linked to ${cut(s.name, 40)}`);
  }

  /** Opens the inline editor; Enter or Esc puts focus back where it started: the text, or the ⋯ menu ("more"). */
  function editPrio(p, from = "text") {
    ui.editing = p.id;
    ui.editFrom = from;
    drafts.set(`prio:${p.id}`, p.text);
    rerender();
    app.querySelector(`[data-k="${CSS.escape(`prio:${p.id}`)}"]`)?.focus();
  }
  function prioEditor(p) {
    const k = `prio:${p.id}`;
    const input = draftInput("input", k, { class: "input prio-input", maxlength: "200", "aria-label": "Priority" });
    // `back`: closed from the keyboard, so focus returns; a click elsewhere (blur) leaves it there.
    const stop = (back = false) => {
      ui.editing = null;
      drafts.delete(k);
      rerender();
      if (!back) return;
      // Keyed, so focus stays put when the push with the new words renames them.
      app.querySelector(`[data-key="${CSS.escape(`${ui.editFrom === "more" ? "prio-more" : "prio-t"}:${p.id}`)}"]`)?.focus({ preventScroll: true });
    };
    const save = async (back = false) => {
      const text = input.value.trim();
      if (!text || text === p.text) return stop(back);
      if (await act(null, () => api("PATCH", prioUrl(p.id), { text }))) stop(back);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        save(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        stop(true);
      }
    });
    // A re-render swaps the input for a fresh one and refocuses that, so only a real blur saves.
    input.addEventListener("blur", () => setTimeout(() => {
      if (ui.editing === p.id && document.activeElement?.dataset?.k !== k) save();
    }, 0));
    return input;
  }

  function prioMenu(p, P, rows) {
    const i = rows.findIndex((r) => r.id === p.id);
    const moves = [
      i > 0 ? { ic: "arrowUp", label: "Move up", run: () => moveBy(rows, i, -1) } : null,
      i < rows.length - 1 ? { ic: "arrowDown", label: "Move down", run: () => moveBy(rows, i, 1) } : null,
    ];
    const del = { ic: "trash", label: "Delete", danger: true, run: () => act(null, () => api("DELETE", prioUrl(p.id), {}), "Deleted") };
    if (p.status !== "open") return [{ ic: "undo", label: "Back to open", run: () => prioPost(null, p.id, "reopen") }, "-", ...moves, "-", del];
    const tomorrow = inSentence(P.push.tomorrow.label);
    const sameDay = P.push.tomorrow.date === P.push.next_week.date;
    return [
      { ic: "edit", label: "Edit", run: () => editPrio(p, "more") },
      "-",
      { ic: "link", label: "Link an agent or task…", run: () => openLinkPicker(p) },
      { ic: "send", label: "Give it to an agent…", run: () => openNewTask(p.owner.kind === "agent" ? p.owner.agentKey : null, { text: p.text, priorityId: p.id }) },
      { ic: "user", label: p.mine ? "Not mine after all" : "I'll do it myself", run: () => act(null, () => api("PATCH", prioUrl(p.id), { mine: !p.mine })) },
      "-",
      { ic: "forward", label: `Push to ${tomorrow}`, run: () => prioPost(null, p.id, "push", { to: "tomorrow" }, `Moved to ${tomorrow}`) },
      sameDay ? null : { ic: "calendar", label: "Push to next week", run: () => prioPost(null, p.id, "push", { to: "next_week" }, "Moved to next week") },
      { ic: "ban", label: "Can't do it…", run: () => openCantDo(p, P) },
      { ic: "close", label: "Drop it", run: () => prioPost(null, p.id, "drop", {}, "Dropped") },
      "-",
      ...moves,
      del,
    ];
  }

  // ---------- reordering ----------

  const reorder = (ids) => act(null, () => api("POST", "/api/planner/reorder", { ids }));
  function moveBy(rows, i, delta) {
    const ids = rows.map((r) => r.id);
    [ids[i], ids[i + delta]] = [ids[i + delta], ids[i]];
    reorder(ids);
  }
  function dragStart(e, id) {
    drag.id = id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", id);
    const row = e.currentTarget.closest(".prio");
    if (row) {
      e.dataTransfer.setDragImage(row, 24, 20);
      setTimeout(() => row.classList.add("dragging"), 0);
    }
  }
  function dragEnd() {
    drag.id = null;
    for (const el of app.querySelectorAll(".prio.dragging, .prio.drop-before, .prio.drop-after")) el.classList.remove("dragging", "drop-before", "drop-after");
    scheduleRender();
  }
  function dragOver(e, id) {
    if (!drag.id || drag.id === id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const r = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    e.currentTarget.classList.toggle("drop-after", after);
    e.currentTarget.classList.toggle("drop-before", !after);
  }
  function dropOn(e, id, rows) {
    e.preventDefault();
    const from = drag.id;
    const after = e.currentTarget.classList.contains("drop-after");
    dragEnd();
    if (!from || from === id) return;
    const ids = rows.map((r) => r.id).filter((x) => x !== from);
    ids.splice(ids.indexOf(id) + (after ? 1 : 0), 0, from);
    reorder(ids);
  }

  function addBox(P) {
    const k = "prio:new";
    const input = draftInput("input", k, {
      class: "addbox-input",
      maxlength: "200",
      placeholder: P.priorities.length ? "Add another priority" : "Type your first priority and press Enter",
      "aria-label": "Add a priority",
    });
    let adding = false;
    const add = async () => {
      const text = input.value.trim();
      if (!text || adding) return;
      adding = true;
      const r = await act(null, () => api("POST", "/api/planner/priorities", { text }));
      adding = false;
      if (!r) return;
      drafts.delete(k);
      input.value = "";
      if (r.curator === "soon") toast(`Added. ${atlasName()} matches it to an agent in a moment.`);
    };
    input.addEventListener("keydown", onEnter(add));
    return h("label", { class: "addbox" }, icon("plus"), input, h("kbd", {}, "Enter"));
  }

  // Leftovers from earlier days, newest first: a checklist of the newest five (Show all for the rest), Keep selected to
  // bring the ticked ones into today, Drop for one. What nobody touches for 3 workdays folds into the Backlog.
  function carryBox(P) {
    const all = P.carryovers;
    const sel = ui.carrySel;
    for (const id of [...sel]) if (!all.some((c) => c.id === id)) sel.delete(id);
    const list = ui.carryAll ? all : all.slice(0, 5);
    const keepSelected = async (btn) => {
      const ids = all.filter((c) => sel.has(c.id)).map((c) => c.id);
      if (!ids.length) return;
      btn.disabled = true;
      let kept = 0;
      for (const id of ids) {
        try {
          await api("POST", prioUrl(id, "keep"), {});
          kept += 1;
          sel.delete(id);
        } catch (err) {
          toast(err.message, "error");
          break;
        }
      }
      btn.disabled = false;
      if (kept) toast(`${plural(kept, "item")} added to today`);
      rerender();
    };
    const why = (c) => {
      const when = onDay(c.fromLabel);
      const base = c.reason === "pushed" ? `${c.cant ? `Couldn't do it (${c.cant.toLowerCase()}), pushed` : "Pushed"} ${when}`
        : c.reason === "blocked" ? `Couldn't do it ${when} (${(c.cant || "blocked").toLowerCase()})`
        : `Left open ${when}`;
      const slips = c.slips ? ` · carried over ${plural(c.slips, "time")} before` : "";
      return `${base}${slips}${c.idle === 2 ? " · to the Backlog after today if nobody touches it" : ""}`;
    };
    return h("div", { class: "carry" },
      h("div", { class: "carry-head" }, icon("inbox"), h("b", { class: "grow" }, `Waiting from earlier · ${all.length}`),
        all.length > 5 ? h("button", {
          class: "link-btn",
          "aria-expanded": ui.carryAll ? "true" : "false",
          onclick: () => {
            ui.carryAll = !ui.carryAll;
            rerender();
          },
        }, ui.carryAll ? "Show the newest 5" : `Show all ${all.length}`) : null),
      list.map((c) => h("div", { class: `carry-row${sel.has(c.id) ? " on" : ""}` },
        h("label", { class: "carry-pick grow" },
          h("input", {
            type: "checkbox",
            checked: sel.has(c.id),
            onchange: (e) => {
              if (e.target.checked) sel.add(c.id);
              else sel.delete(c.id);
              rerender();
            },
          }),
          h("span", { class: "grow" }, h("span", { class: "carry-text" }, c.text), h("span", { class: "sub" }, why(c)))),
        h("button", { class: "btn sm ghost", onclick: (e) => prioPost(e.currentTarget, c.id, "discard", {}, "Dropped") }, "Drop"))),
      h("div", { class: "carry-foot" },
        h("span", { class: "muted small grow" }, sel.size ? `${plural(sel.size, "item")} ticked` : "Tick what to bring into today."),
        h("button", { class: "btn sm soft", disabled: !sel.size, onclick: (e) => keepSelected(e.currentTarget) }, icon("plus"), "Keep selected")));
  }

  function diaryCard(P) {
    const d = P.diary;
    const late = P.phase === "wrapup" || P.phase === "finished" || !!P.evening;
    const k = `diary:${P.date}`;
    const src = d.source === "you" ? `Your edit · ${clockOnly(d.editedAt)}`
      : d.source === "curator" ? `Drafted by ${atlasName()} · ${clockOnly(d.draftedAt)}`
      : late ? "Drafted by the hub from today's activity" : `Fills in as the day goes; ${atlasName()} drafts it before your ${hhmm(P.settings.wrapup_at)} wrap-up`;
    const useDraft = (btn) => act(btn, () => api("PUT", "/api/planner/diary", { markdown: null }), "Back to the draft");
    const editing = ui.diaryEdit === P.date;
    let body;
    if (editing) {
      const ta = draftInput("textarea", k, { class: "input diary-input", rows: "14", "aria-label": "Diary" });
      const stop = () => {
        ui.diaryEdit = false;
        drafts.delete(k);
        rerender();
      };
      body = h("div", {}, ta, h("div", { class: "row gap mt" },
        h("span", { class: "muted small grow" }, "Markdown works: ### headings, - lists, **bold**."),
        h("button", { class: "btn ghost", onclick: stop }, "Cancel"),
        h("button", {
          class: "btn primary",
          onclick: async (e) => {
            if (await act(e.currentTarget, () => api("PUT", "/api/planner/diary", { markdown: ta.value }), "Diary saved")) stop();
          },
        }, "Save")));
    } else {
      body = md(d.markdown, "md diary-md");
    }
    return h("section", { class: "card pad diary" },
      h("div", { class: "panel-head" },
        h("div", {}, h("h2", { class: "panel-title" }, late ? "Work diary" : "Today so far"), h("div", { class: "sub" }, src)),
        editing ? null : h("div", { class: "row gap-s" },
          d.source === "you" ? h("button", { class: "btn sm ghost", title: "Drop your edit and show the draft again", onclick: (e) => useDraft(e.currentTarget) }, icon("undo"), "Use the draft") : null,
          h("button", {
            class: "btn sm soft",
            onclick: () => {
              ui.diaryEdit = P.date;
              drafts.set(k, d.markdown);
              rerender();
            },
          }, icon("edit"), "Edit"))),
      d.curatorNewer && !editing ? h("div", { class: "callout t-blue" }, icon("sparkle"),
        h("div", { class: "grow" }, `${atlasName()} drafted a newer diary after your edit.`),
        h("button", { class: "btn sm soft", onclick: (e) => useDraft(e.currentTarget) }, "Use it")) : null,
      body);
  }

  function teamCard() {
    const c = S.model.counts;
    const busyAgents = S.model.agents.filter((a) => a.visible && (a.status === "needs" || a.status === "working"));
    const cell = (n, label, tone, href) => h("a", { class: `tstat t-${tone}`, href }, h("b", {}, n), h("span", {}, label));
    return h("section", { class: "card pad team-card" },
      h("div", { class: "panel-head" }, h("h2", { class: "panel-title" }, "Your AI team"), h("a", { class: "btn sm soft", href: "#/team" }, "Open", icon("forward"))),
      h("div", { class: "tstats" },
        cell(c.working, "working", "blue", "#/team"),
        cell(c.needs, c.needs === 1 ? "needs you" : "need you", "purple", "#/review"),
        cell(c.review, "to review", "orange", "#/review")),
      busyAgents.length ? h("div", { class: "team-avs" }, busyAgents.slice(0, 9).map((a) => h("a", { href: agentHref(a.key), "data-session": agentSession(a), title: `Open ${a.name} in Copilot (${STATUS_LABEL[a.status]})`, onclick: (e) => openAgent(e, a) }, avatar(a, "sm")))) : null);
  }

  function weekStrip(w) {
    return h("div", { class: "wstrip" }, w.days.map((d) => h("div", { class: `wday${d.today ? " today" : ""}`, title: d.planned ? `${d.done} of ${d.planned} done` : "Nothing planned" },
      h("div", { class: "wday-l" }, d.label),
      h("div", { class: "wday-dots" }, d.planned ? Array.from({ length: Math.min(d.planned, 6) }, (_, i) => h("i", { class: i < d.done ? "on" : null })) : h("i", { class: "none" })),
      h("div", { class: "wday-n" }, d.planned ? `${d.done}/${d.planned}` : "–"))));
  }

  function weekCard(P) {
    const w = P.week;
    const r = w.review;
    const when = `${WEEKDAY_NAMES[dateOf(w.reviewDay).getDay()]} at ${hhmm(P.settings.weekly_at)}`;
    return h("section", { class: "card pad week-card" },
      h("div", { class: "panel-head" },
        h("div", {}, h("h2", { class: "panel-title" }, "This week"), h("div", { class: "sub" }, w.stats.planned ? `${w.stats.done} of ${w.stats.planned} priorities done${w.stats.likely ? ` · ${w.stats.likely} more look done` : ""}${w.stats.shipped ? ` · ${w.stats.shipped} PR${w.stats.shipped === 1 ? "" : "s"} shipped` : ""}` : w.stats.shipped ? `${w.stats.shipped} PR${w.stats.shipped === 1 ? "" : "s"} shipped` : "Nothing planned yet")),
        h("a", { class: "btn sm soft", href: "#/week" }, w.ready && !r.acceptedAt ? "Review" : "Open")),
      weekStrip(w),
      r.acceptedAt ? h("div", { class: "callout t-green" }, icon("check"), h("div", { class: "grow" }, "Weekly review done. Next week's focus is set."))
        : w.ready ? h("a", { class: "callout t-green callout-link", href: "#/week" }, icon("calendar"),
          h("div", { class: "grow" }, h("b", {}, "Your weekly review is ready. "), "Look back, then set next week's focus."), icon("forward"))
        : h("div", { class: "muted small mt" }, `Weekly review: ${when}`),
      mondayBlock(P.monday));
  }

  // P7: on Monday, last week's review in three lines and the goals it suggests. One tap keeps them (D9: goals are only
  // ever set by your tap); "Change them first" opens the review.
  function mondayBlock(m, cls = "") {
    if (!m) return null;
    const who = m.goalsSource === "you" ? "Your goals" : m.goalsSource === "curator" ? `${atlasName()}'s suggested goals` : "Suggested goals";
    return h("div", { class: `monday${cls ? ` ${cls}` : ""}` },
      h("div", { class: "monday-head" }, icon("calendar"), h("b", { class: "grow" }, "Last week"),
        h("a", { class: "link-btn", href: `#/week/${m.week}` }, "Open the review", icon("forward"))),
      h("ul", { class: "monday-lines" }, m.lines.map((l) => h("li", {}, l))),
      m.goals.length ? [h("div", { class: "monday-label" }, `${who} for this week`), h("ol", { class: "monday-goals" }, m.goals.map((g) => h("li", {}, g)))] : null,
      h("div", { class: "row gap" },
        h("button", {
          class: "btn primary sm",
          onclick: (e) => act(e.currentTarget, () => api("POST", "/api/planner/review/accept", { week: m.week, focus_goals: m.goals }),
            m.goals.length ? "Kept. This week's focus is set." : "Last week's review is done"),
        }, icon("check"), m.goals.length ? "Keep these goals" : "Mark it reviewed"),
        h("a", { class: "btn sm ghost", href: `#/week/${m.week}` }, "Change them first")));
  }

  function nudgeItem(n) {
    const [ic, tone] = NUDGE_ICON[n.kind] || ["bell", "slate"];
    return h("a", { class: `nudge${n.read ? "" : " unread"}`, href: n.link || "#/" },
      h("span", { class: `fic t-${tone}` }, icon(ic)),
      h("div", { class: "rq-body" }, h("div", { class: "nudge-title" }, n.title), h("div", { class: "nudge-body" }, n.body)),
      h("span", { class: "rq-age" }, clockOnly(n.at)));
  }

  function nudgeCard(P) {
    const n = P.nudges;
    const s = P.settings;
    const next = P.muted ? "Muted for the rest of today"
      : n.next ? `Next: ${n.next.label.toLowerCase()} at ${hhmm(n.next.time)}`
      : P.weekend ? "No daily nudges on weekends" : "No more scheduled today";
    return h("section", { class: "card pad nudge-card" },
      h("div", { class: "panel-head" },
        h("div", {}, h("h2", { class: "panel-title" }, "Nudges"), h("div", { class: "sub" }, next)),
        h("button", {
          class: `btn sm ${P.muted ? "primary" : "soft"}`,
          onclick: (e) => act(e.currentTarget, () => api("POST", "/api/planner/mute", { muted: !P.muted }), P.muted ? "Nudges are back on" : "Muted for today"),
        }, icon(P.muted ? "bell" : "bellOff"), P.muted ? "Unmute" : "Mute today")),
      n.recent.length ? h("div", { class: "nudges" }, n.recent.slice(0, 4).map(nudgeItem))
        : h("p", { class: "muted small" }, `Plan at ${hhmm(s.plan_at)}, check-in at ${hhmm(s.checkin_at)}, wrap-up at ${hhmm(s.wrapup_at)}, a nudge whenever a linked agent needs you, and one notification for anything new that needs you. Mute today silences them all.`),
      h("div", { class: "muted small mt" }, s.notifications ? "As Windows notifications and in the bell. " : "Windows notifications are off, so they show in the bell. ",
        h("a", { href: "#/settings" }, "Change times")));
  }

  // ---------- priority dialogs ----------

  function openLinkPicker(p) {
    const linked = new Set(p.links.map((l) => l.key));
    let q = "";
    const list = h("div", { class: "pick-list" });
    const search = h("input", {
      class: "input",
      placeholder: "Search agents and tasks",
      "aria-label": "Search agents and tasks",
      oninput: () => {
        q = search.value.trim().toLowerCase();
        paint();
      },
    });
    const row = (key, av, title, sub, status, body) => {
      const on = linked.has(key);
      return h("button", {
        class: `pick-row${on ? " on" : ""}`,
        onclick: async (e) => {
          const r = await act(e.currentTarget, () => api("POST", prioUrl(p.id, on ? "unlink" : "link"), body), on ? "Unlinked" : `Linked to ${cut(title, 40)}`);
          if (!r) return;
          if (on) linked.delete(key);
          else linked.add(key);
          paint();
        },
      }, av, h("div", { class: "rq-body" }, h("div", { class: "rq-title" }, title), sub ? h("div", { class: "rq-sub" }, oneLine(sub, 90)) : null),
      on ? pill("green", "Linked") : status ? statusPill(status) : null);
    };
    const paint = () => {
      const match = (...xs) => !q || xs.some((x) => String(x || "").toLowerCase().includes(q));
      const agents = S.model.agents.filter((a) => a.visible && a.kind !== "other" && match(a.name, a.description));
      const cards = S.model.tasks
        .filter((t) => t.cardId === t.id && !t.hidden && (t.kind === "session" || t.kind === "project") && D.agents.get(t.agentKey)?.visible && match(t.title, D.agents.get(t.agentKey)?.name))
        .sort((a, b) => COLUMN_ORDER[a.column] - COLUMN_ORDER[b.column] || ms(b.lastEventAt) - ms(a.lastEventAt))
        .slice(0, 40);
      list.replaceChildren(
        h("div", { class: "pal-group" }, "Agents"),
        ...(agents.length ? agents.map((a) => row(`agent:${a.key}`, avatar(a, "sm"), a.name, a.nowLine || a.description, a.status, { agent_key: a.key }))
          : [h("div", { class: "pal-empty" }, "No agent matches.")]),
        h("div", { class: "pal-group" }, "Tasks on the pipeline"),
        ...(cards.length ? cards.map((t) => row(`task:${t.id}`, avatar(D.agents.get(t.agentKey), "sm"), t.title, D.agents.get(t.agentKey)?.name, t.column, { task_id: t.id }))
          : [h("div", { class: "pal-empty" }, "No task matches.")]));
    };
    const close = modal(`Link “${cut(p.text, 44)}”`, h("div", { class: "form" }, search, list),
      [h("span", { class: "muted small grow" }, "The priority then shows its agent's live status."), h("button", { class: "btn primary", onclick: () => close() }, "Done")]);
    paint();
    search.focus();
  }

  function openCantDo(p, P) {
    let reason = "blocked";
    let then = "tomorrow";
    const sameDay = P.push.tomorrow.date === P.push.next_week.date;
    const reasons = h("div", { class: "choices" });
    const whens = h("div", { class: "choices" });
    const choice = (on, label, pick) => h("button", { class: `choice${on ? " on" : ""}`, onclick: pick }, label);
    const paint = () => {
      reasons.replaceChildren(...CANT.map(([id, label]) => choice(reason === id, label, () => {
        reason = id;
        paint();
      })));
      const opts = [["tomorrow", `Push to ${inSentence(P.push.tomorrow.label)}`], ...(sameDay ? [] : [["next_week", "Push to next week"]]), ["flag", "Keep it here, flagged"]];
      whens.replaceChildren(...opts.map(([id, label]) => choice(then === id, label, () => {
        then = id;
        paint();
      })));
    };
    const note = h("input", { class: "input", maxlength: "200", placeholder: "Optional: what's in the way, or who it needs" });
    const save = async (btn) => {
      const ok = await prioPost(btn, p.id, "cant", { reason, note: note.value.trim() || null, then }, then === "flag" ? "Flagged as can't do" : "Flagged and moved on");
      if (ok) close();
    };
    note.addEventListener("keydown", onEnter(() => save(null)));
    const close = modal("Can't do it today", h("div", { class: "form" },
      h("div", { class: "cant-text" }, p.text),
      h("div", { class: "ffield" }, h("span", { class: "flabel" }, "What's stopping it?"), reasons),
      h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Note"), note),
      h("div", { class: "ffield" }, h("span", { class: "flabel" }, "Then"), whens),
      h("p", { class: "muted small" }, "The reason goes into today's diary and the weekly review.")),
    [h("span", { class: "grow" }), h("button", { class: "btn ghost", onclick: () => close() }, "Cancel"),
      h("button", { class: "btn primary", onclick: (e) => save(e.currentTarget) }, icon("ban"), "Flag it")]);
    paint();
    note.focus();
  }

  function openFinishDay(P) {
    const items = P.priorities.filter((p) => p.status === "open" || p.status === "blocked").sort((a, b) => a.position - b.position);
    const choice = new Map(items.map((p) => [p.id, "tomorrow"]));
    const sameDay = P.push.tomorrow.date === P.push.next_week.date;
    const opts = [["tomorrow", P.push.tomorrow.label], ...(sameDay ? [] : [["next_week", "Next week"]]), ["drop", "Drop"]];
    const list = h("div", { class: "finish-list" });
    const paint = () => list.replaceChildren(...items.map((p) => h("div", { class: "finish-row" },
      h("div", { class: "grow" }, h("div", { class: "finish-text" }, p.text),
        p.status === "blocked" ? h("div", { class: "sub" }, `Can't do: ${p.cant?.label || "blocked"}`) : p.live ? h("div", { class: "sub" }, `${p.owner.name}: ${STATUS_LABEL[p.live.status] || p.live.status}`) : null),
      h("div", { class: "seg mini", role: "group", "aria-label": `Where “${cut(p.text, 30)}” goes` }, opts.map(([id, label]) => h("button", {
        class: choice.get(p.id) === id ? "on" : null,
        "aria-pressed": choice.get(p.id) === id ? "true" : "false",
        onclick: () => {
          choice.set(p.id, id);
          paint();
        },
      }, label))))));
    paint();
    const done = P.priorities.filter((p) => p.status === "done").length;
    const finish = async (btn) => {
      const r = await act(btn, () => api("POST", "/api/planner/finish", { decisions: [...choice].map(([id, to]) => ({ id, to })) }));
      if (!r) return;
      close();
      const m = r.moved || {};
      const parts = [m.tomorrow ? `${m.tomorrow} to ${inSentence(P.push.tomorrow.label)}` : null, m.next_week ? `${m.next_week} to next week` : null, m.drop ? `${m.drop} dropped` : null].filter(Boolean);
      toast(parts.length ? `Day finished: ${parts.join(", ")}.` : "Day finished. Everything's done.");
    };
    const close = modal("Finish your day", h("div", { class: "form" },
      h("p", { class: "muted" }, `${done} of ${P.priorities.length} done today.${items.length ? " Where should the rest go?" : " Nothing is left open."}`),
      items.length ? list : null,
      h("p", { class: "muted small" }, "Moved items wait as carry-overs in that day's plan. You can still edit the diary.")),
    [h("span", { class: "grow" }), h("button", { class: "btn ghost", onclick: () => close() }, "Cancel"),
      h("button", { class: "btn primary", onclick: (e) => finish(e.currentTarget) }, icon("moon"), "Finish day")]);
  }

  /** A small menu under `anchor`. Items are { ic, label, run, danger } or "-" for a separator. */
  function openMenu(anchor, items) {
    const list = [];
    for (const it of items) {
      if (!it) continue;
      if (it === "-" && (!list.length || list[list.length - 1] === "-")) continue;
      list.push(it);
    }
    while (list[list.length - 1] === "-") list.pop();
    const close = () => {
      layer.remove();
      popOverlay(close);
      anchor.focus?.();
    };
    const menu = h("div", { class: "menu", role: "menu" }, list.map((it) => (it === "-" ? h("div", { class: "menu-sep", role: "separator" }) : h("button", {
      class: `menu-item${it.danger ? " danger" : ""}`,
      role: "menuitem",
      onclick: () => {
        close();
        it.run();
      },
    }, icon(it.ic), it.label))));
    menu.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const btns = [...menu.querySelectorAll(".menu-item")];
      const i = btns.indexOf(document.activeElement);
      btns[(i + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length]?.focus();
    });
    const layer = h("div", {
      class: "layer",
      onmousedown: (e) => {
        if (e.target === layer) close();
      },
    }, menu);
    document.body.append(layer);
    pushOverlay(close);
    const r = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    const left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8));
    const top = r.bottom + 6 + mh > window.innerHeight - 8 ? Math.max(8, r.top - mh - 6) : r.bottom + 6;
    menu.style.setProperty("left", `${left}px`);
    menu.style.setProperty("top", `${top}px`);
    menu.querySelector(".menu-item")?.focus();
  }

  // ---------- page: weekly review ----------

  /**
   * This week's review, from Atlas as your session manager (0.15): its jury's report card, read-only (turn a kind on in
   * Settings), and finished sessions you could archive in Copilot: the newest 20, and how many more.
   */
  function weekAtlasCards(w) {
    if (!w.current) return null;
    const c = ensure(cache.week, "atlas:week", "/api/atlas/week", 15_000);
    const d = c.data;
    if (!d) return null;
    const name = atlasName();
    const cl = d.cleanup;
    return [
      d.jury ? h("section", { class: "card pad", "data-key": "week-jury" },
        h("h2", { class: "panel-title" }, `${name}'s jury`),
        h("p", { class: "sub" }, `How a unanimous jury did against your own choices this far. A kind it earned can go ahead without a click once you turn it on in Settings.`),
        juryReportView(d.jury)) : null,
      cl ? h("section", { class: "card pad", "data-key": "week-cleanup" },
        h("h2", { class: "panel-title" }, "Could be archived"),
        h("p", { class: "sub" }, `Sessions idle for ${cl.idleDays} days or more, with no open PR, nothing waiting on you, no schedule, and (for a Project) no member at work. Archive them in Copilot; ${name} can't.`),
        cl.items.length ? h("div", { class: "list" },
          cl.items.map((x) => h("div", { class: "slip-row" }, icon("inbox"), h("span", { class: "grow" }, x.title), h("span", { class: "tag" }, `${x.idleDays} days`),
            openInCopilot(x.id, "btn sm soft", "Open in Copilot"))),
          cl.total > cl.items.length ? h("p", { class: "muted small" }, `And ${plural(cl.total - cl.items.length, "more session")}.`) : null)
          : h("p", { class: "muted small" }, "Nothing to archive.")) : null,
    ];
  }

  function pageWeek() {
    const P = S.planner;
    if (!P) return emptyCard("Weekly reviews need a newer hub", "Restart the hub to get Agent Hub 0.5.");
    const key = ui.route.key && ui.route.key !== P.week.start ? ui.route.key : null;
    const c = key ? ensure(cache.week, key, `/api/planner/week?week=${enc(key)}`, 5000) : null;
    const w = key ? c.data : P.week;
    if (!w) {
      return c?.error ? emptyCard("Couldn't load that week", c.error.message, h("a", { class: "btn soft", href: "#/week" }, "This week"))
        : emptyCard("Loading the week…", "");
    }
    const r = w.review;
    const k = `review:${w.start}`;
    const editing = ui.reviewEdit === w.start;
    const ta = editing ? draftInput("textarea", k, { class: "input diary-input", rows: "10", "aria-label": "Review" }) : null;
    const goals = [0, 1, 2].map((i) => draftInput("input", `goal:${w.start}:${i}`, { class: "input", maxlength: "160", value: r.goals[i] || "", placeholder: `Focus goal ${i + 1}`, "aria-label": `Focus goal ${i + 1}` }));
    const clear = () => {
      ui.reviewEdit = null;
      drafts.delete(k);
      for (let i = 0; i < 3; i++) drafts.delete(`goal:${w.start}:${i}`);
      if (key) cache.week.delete(key);
      rerender();
    };
    const body = () => {
      const b = { week: w.start, focus_goals: goals.map((g) => g.value.trim()).filter(Boolean) };
      if (editing) b.markdown = ta.value;
      return b;
    };
    const save = async (btn) => {
      if (await act(btn, () => api("PUT", "/api/planner/review", body()), "Review saved")) clear();
    };
    const accept = async (btn) => {
      if (await act(btn, () => api("POST", "/api/planner/review/accept", body()), "Review accepted. Next week's focus is set.")) clear();
    };
    const reopen = async (btn) => {
      if (await act(btn, () => api("POST", "/api/planner/review/reopen", { week: w.start }), "Review reopened")) clear();
    };
    const src = r.source === "you" ? `Your edit · ${timeLabel(r.editedAt)}` : r.source === "curator" ? `Drafted by ${atlasName()} · ${timeLabel(r.draftedAt)}` : "Drafted by the hub from this week's data";
    const tile = (n, label, tone) => h("div", { class: "rtile" }, h("div", { class: "rnum" }, n), h("div", { class: "rlabel" }, h("i", { class: `pdot t-${tone}` }), label));
    const nextHref = w.next ? (w.next === P.week.start ? "#/week" : `#/week/${w.next}`) : null;
    const status = r.acceptedAt ? pill("green", "Accepted") : w.ready || !w.current ? pill("orange", "To review") : pill("grey", "In progress");
    return h("div", { class: "narrow week-page" },
      h("section", { class: "card pad" },
        h("div", { class: "wk-head" },
          h("a", { class: "round-btn", href: `#/week/${w.previous}`, title: "Previous week", "aria-label": "Previous week" }, icon("back")),
          h("div", { class: "grow" },
            h("h2", { class: "col-title" }, `Week of ${shortDate(w.start)}`),
            h("div", { class: "sub" }, `${shortDate(w.start)} to ${shortDate(w.end)} · ${w.current
              ? (w.ready ? "the review is ready" : `review ${WEEKDAY_NAMES[dateOf(w.reviewDay).getDay()]} at ${hhmm(P.settings.weekly_at)}`)
              : "an earlier week"}`)),
          status,
          nextHref ? h("a", { class: "round-btn", href: nextHref, title: "Next week", "aria-label": "Next week" }, icon("forward"))
            : h("span", { class: "round-btn disabled", "aria-hidden": "true" }, icon("forward"))),
        h("div", { class: "rtiles mt" },
          tile(w.stats.shipped ?? 0, w.stats.merged ? `PRs shipped · ${w.stats.merged} merged` : "PRs shipped", "blue"),
          tile(`${w.stats.done}/${w.stats.planned}`, `Done · ${w.stats.pct}%${w.stats.likely ? ` · ${w.stats.likely} more look done` : ""}`, "green"),
          tile(w.stats.slipped, "Slipped twice or more", "orange"),
          tile(w.stats.blocked, "Couldn't do", "red")),
        h("div", { class: "wk-days" }, w.days.map((d) => h("div", {
          class: `wk-day${d.today ? " today" : ""}`,
          title: d.closedBy === "night" ? "Closed by itself at night" : d.closedBy === "you" ? "You finished this day" : null,
        },
          h("div", { class: "wk-day-l" }, d.label, d.closedBy === "night" ? h("span", { class: "wk-closed", "aria-label": "closed by itself at night" }, icon("moon")) : null),
          h("div", { class: "wk-day-n" }, d.planned ? `${d.done}/${d.planned}` : "–"),
          bar(d.planned ? (d.done / d.planned) * 100 : 0, "green"))))),
      shippedCard(w),
      waitingCard(w),
      weekAtlasCards(w),
      h("section", { class: "card pad" },
        h("div", { class: "panel-head" },
          h("div", {}, h("h2", { class: "panel-title" }, "Looking back"), h("div", { class: "sub" }, src)),
          editing ? null : h("button", {
            class: "btn sm soft",
            onclick: () => {
              ui.reviewEdit = w.start;
              drafts.set(k, r.markdown);
              rerender();
            },
          }, icon("edit"), "Edit")),
        r.curatorNewer && !editing ? h("div", { class: "callout t-blue" }, icon("sparkle"), h("div", { class: "grow" }, `${atlasName()} drafted a newer review after your edit.`)) : null,
        editing ? ta : md(r.markdown, "md diary-md"),
        w.likely?.length ? h("div", { class: "list" }, h("div", { class: "label" }, `Look done, not confirmed · ${w.likely.length}`),
          w.likely.map((x) => h("div", { class: "slip-row" }, icon("check"), h("span", { class: "grow" }, x.text),
            h("button", { class: "btn sm soft", title: "Its linked sessions show it's done: confirm it", onclick: (e) => act(e.currentTarget, () => api("PATCH", prioUrl(x.id), { done: true }), "Marked done") }, "Mark done")))) : null,
        w.slipped.length ? h("div", { class: "list" }, h("div", { class: "label" }, "Slipped twice or more"),
          w.slipped.map((s) => h("div", { class: "slip-row" }, icon("repeat"), h("span", { class: "grow" }, s.text), h("span", { class: "tag" }, `${plural(s.slips, "slip")}`), s.status === "done" ? pill("green", "Done") : null))) : null,
        w.blocked.length ? h("div", { class: "list" }, h("div", { class: "label" }, "Couldn't do"),
          w.blocked.map((b) => h("div", { class: "slip-row" }, icon("ban"), h("span", { class: "grow" }, b.text, b.note ? h("span", { class: "muted" }, ` · ${b.note}`) : null),
            b.days > 1 ? h("span", { class: "tag" }, `${b.days} days`) : null, h("span", { class: "tag" }, b.reason)))) : null),
      backlogCard(w, r),
      h("section", { class: "card pad" },
        h("h2", { class: "panel-title" }, w.current ? "Focus for next week" : "Focus for the week after"),
        h("p", { class: "sub" }, `${r.goalsSource === "you" ? "Your goals." : r.goalsSource === "curator" ? `Proposed by ${atlasName()}; edit them freely.` : "Proposed from what's still open; edit them freely."} Accepted goals show on each morning's plan and steer the matching.`),
        h("div", { class: "goals" }, goals.map((g, i) => h("div", { class: "goal-row" }, h("span", { class: "goal-n" }, i + 1), g))),
        h("div", { class: "row gap" },
          r.acceptedAt
            ? [h("span", { class: "muted small grow" }, `Accepted ${timeLabel(r.acceptedAt)}.`),
              h("button", { class: "btn soft", onclick: (e) => save(e.currentTarget) }, "Save changes"),
              h("button", { class: "btn ghost", onclick: (e) => reopen(e.currentTarget) }, icon("undo"), "Reopen")]
            : [h("span", { class: "grow" }),
              editing ? h("button", { class: "btn ghost", onclick: clear }, "Cancel") : null,
              h("button", { class: "btn soft", onclick: (e) => save(e.currentTarget) }, "Save draft"),
              h("button", { class: "btn primary", onclick: (e) => accept(e.currentTarget) }, icon("check"), "Accept and set the focus")])),
      h("section", { class: "card pad" },
        h("h2", { class: "panel-title" }, "Where agent effort went"),
        h("p", { class: "sub" }, "By what shipped: the pull requests each agent's sessions opened, then tasks with activity this week. Tokens measure context more than work. The hub keeps about 7 days of this."),
        w.effort.length ? h("div", { class: "list" },
          h("div", { class: "effort-row head" }, h("span", {}, "Agent"), h("span", {}, "PRs"), h("span", {}, "Tasks"), h("span", {}, "Tokens")),
          w.effort.map((e) => h("div", agentRowProps(D.agents.get(e.agentKey) || null, "effort-row", null, `effort:${e.agentKey}`),
            h("span", { class: "effort-name" }, avatar(e, "xs"), h("span", { class: "effort-agent" }, e.name), detailsLink(agentHref(e.agentKey))),
            h("span", {}, e.prs || "–"), h("span", {}, e.tasks), h("span", {}, e.tokens ? fmtNum(e.tokens) : "–"))))
          : infoLine("No agent activity recorded for this week.", { ic: "people", tone: "grey" })));
  }

  // PLAN-5: the week leads with what shipped: the PRs the agents' sessions opened that were merged this week, and the
  // ones opened this week that are still open. A PR an agent only reviewed isn't one of them (REV-5).
  function shippedCard(w) {
    const sh = w.shipped || { merged: [], opened: [] };
    const row = (p) => h("div", { class: "ship-row" }, avatar(D.agents.get(p.agentKey), "xs"), h("span", { class: "grow ship-name" }, p.name), prLink(p),
      h("span", { class: "muted small" }, timeLabel(p.at)));
    return h("section", { class: "card pad" },
      h("h2", { class: "panel-title" }, "What shipped"),
      sh.merged.length || sh.opened.length
        ? [sh.merged.length ? h("div", { class: "list" }, h("div", { class: "label" }, `Merged · ${sh.merged.length}`), sh.merged.map(row)) : null,
          sh.opened.length ? h("div", { class: "list" }, h("div", { class: "label" }, `Opened, still open · ${sh.opened.length}`), sh.opened.map(row)) : null]
        : infoLine("No pull requests were merged or opened this week.", { ic: "pr", tone: "grey" }));
  }

  // Then what has waited on you for over 2 days (this week only): requests, and results that ask you something.
  function waitingCard(w) {
    if (!w.waiting?.length) return null;
    return h("section", { class: "card pad" },
      h("h2", { class: "panel-title" }, `Waiting on you for over 2 days · ${w.waiting.length}`),
      w.waiting.map((x) => itemRow({
        agent: D.agents.get(x.agentKey),
        name: x.name,
        text: x.ask ? `“${x.text}”` : x.text,
        meta: h("span", { title: timeLabel(x.since) }, ago(x.since)),
        sessionId: x.sessionId,
        key: `wait:${x.sessionId}:${x.since}`,
      })));
  }

  // The Backlog (P1): leftovers nobody touched for 3 workdays. Accepting this week's review clears what's still in it;
  // nothing is deleted, and anything cleared can be brought back to today.
  function backlogCard(w, r) {
    const backlog = w.backlog || [];
    const cleared = w.cleared || [];
    if (!backlog.length && !cleared.length) return null;
    const row = (c, isCleared) => h("div", { class: "slip-row backlog-row" }, icon(isCleared ? "check" : "inbox"),
      h("span", { class: "grow" }, c.text, h("span", { class: "muted" }, ` · from ${shortDate(c.fromDate)}${c.slips ? `, carried ${plural(c.slips, "time")}` : ""}`)),
      h("button", { class: "btn sm soft", title: "Put it on today's list", onclick: (e) => prioPost(e.currentTarget, c.id, "keep", {}, "Back on today's list") }, icon("plus"), "Bring back"),
      isCleared ? null : h("button", { class: "btn sm ghost", onclick: (e) => prioPost(e.currentTarget, c.id, "discard", {}, "Dropped") }, "Drop"));
    return h("section", { class: "card pad" },
      h("h2", { class: "panel-title" }, w.current ? `Backlog · ${backlog.length}` : "Cleared from the Backlog"),
      h("p", { class: "sub" }, w.current
        ? `Leftovers nobody touched for 3 workdays.${r.acceptedAt ? "" : " Accepting the review clears what's still here; nothing is deleted, and you can bring any back."}`
        : "What this week's review cleared from the Backlog."),
      backlog.length ? h("div", { class: "list" }, backlog.map((c) => row(c, false))) : null,
      cleared.length ? h("div", { class: "list" }, h("div", { class: "label" }, `Cleared by this review · ${cleared.length}`), cleared.map((c) => row(c, true))) : null);
  }

  // ---------- page: the one-page home ----------
  // What needs you, what's to review, who's working and what got done today, under Atlas's morning note: an extra page
  // next to the full dashboard. Every row opens the agent in the Copilot app, where you do the talking; the hub sends
  // nothing from here. The model is hub/home.mjs; its section counts are the totals every page shows.

  const RESULTS_SHOWN = 5;

  function homeHeader() {
    const P = S.planner;
    return h("header", { class: "head" },
      h("div", { class: "head-l" },
        h("div", { class: "crumbs" }, h("span", {}, "Agent Hub"), h("span", { class: "sep", "aria-hidden": "true" }, "›"), h("span", {}, P ? longDate(P.date) : "Today")),
        h("h1", { class: "title" }, greeting())),
      h("div", { class: "head-r" },
        h("button", {
          class: "ask",
          "data-key": "ask",
          "aria-label": `Ask ${atlasName()} (${IS_MAC ? "⌘K" : "Ctrl+K"})`,
          title: `Ask ${atlasName()} (${IS_MAC ? "⌘K" : "Ctrl+K"})`,
          "aria-keyshortcuts": IS_MAC ? "Meta+K" : "Control+K",
          "aria-haspopup": "dialog",
          onclick: () => openPalette(),
        }, icon("sparkle", "spark"), h("span", { class: "ask-text", "aria-hidden": "true" }, `Ask ${atlasName()}…`), h("kbd", { "aria-hidden": "true" }, IS_MAC ? "⌘K" : "Ctrl K")),
        h("a", { class: "icon-btn", href: "#/settings", title: "Settings", "aria-label": "Settings" }, icon("settings")),
        h("a", { class: "btn soft", href: "#/", title: "Back to the full dashboard" }, "Full dashboard")));
  }

  function pageHome() {
    const H = S.home;
    if (!H) return emptyCard("The new home needs a newer hub", "Restart the hub to get it.");
    return h("div", { class: "home" },
      alwaysOnStrip(),
      homeNote(H.note),
      H.overdue.length ? homeOverdue(H.overdue) : null,
      homeNeeds(H.needs, H.totals?.needs ?? 0),
      homeToReview(H.toReview || [], H.totals?.review ?? 0, H.olderResults || 0, H.totals?.asks ?? 0, H.routine || []),
      homeWorking(H.working, H.workingEarlier),
      homeDone(H.done),
      homeDiary(H.note?.diary),
      homeList(H.list));
  }

  function homeSection(title, count, empty, ...body) {
    return h("section", { class: "card pad home-sec" },
      h("div", { class: "home-sec-head" }, h("h2", { class: "panel-title" }, title), count ? h("span", { class: "kcount" }, count) : null),
      empty ? infoLine(empty, { cls: "home-empty" }) : null,
      body);
  }
  // A <details> that stays open or closed across re-renders.
  function homeFold(cls, key, summary, ...body) {
    return h("details", {
      class: cls,
      open: !!ui[key],
      ontoggle: (e) => {
        ui[key] = e.currentTarget.open;
      },
    }, h("summary", {}, summary, icon("forward", "chev")), body);
  }

  function homeNote(n) {
    if (!n) return null;
    const who = atlasName();
    // Past the plan time with no plan: say what happened to Atlas's job, not what it will do.
    const job = S.atlas?.triggers?.find((x) => x.kind === "plan" && x.day === S.planner?.date);
    const late = !n.source && !n.weekend && Date.now() >= Date.parse(`${S.planner?.date}T${n.planAt || "08:00"}`);
    const sub = n.source === "atlas" ? `${who}'s top 3${n.at ? ` · ${clockOnly(n.at)}` : ""}`
      : n.source === "hub" ? `The hub's plan${n.at ? ` · ${clockOnly(n.at)}` : ""}: ${who} hasn't drafted today's yet`
      : n.weekend ? "The weekend: no plan today"
      : late && job?.status === "missed" ? `${missedText(job, who, "its draft")}${S.atlas?.live ? "; it's running now" : ""}. The hub plans at ${hhmm(n.fallbackAt || "09:00")} if there's still none. Until then, the top of your list.`
      : late && job?.status === "sent" ? `${who} is drafting your plan. Until then, the top of your list.`
      : `${who} writes it at ${hhmm(n.planAt || "08:00")} on weekdays, or the hub at ${hhmm(n.fallbackAt || "09:00")} if ${who} hasn't. Until then, the top of your list.`;
    const meetings = n.meetings.length
      ? h("div", { class: "note-meet", title: n.meetings.map((m) => `${hhmm(m.start)}${m.end ? `–${hhmm(m.end)}` : ""} ${m.title}`).join("\n") },
        icon("calendar"), h("span", { class: "note-meet-list" }, n.meetings.map((m, i) => [i ? h("span", { class: "dotsep" }, "·") : null, h("b", {}, hhmm(m.start)), " ", m.title])))
      : n.meetingsKnown ? h("div", { class: "note-meet muted" }, icon("calendar"), "No meetings today") : null;
    const asks = n.asks?.length ? h("div", { class: "note-asks" }, n.asks.map((r) => requestRow(r, { compact: true })),
      n.asksMore ? h("a", { class: "link-btn note-asks-more", href: "#/" }, `${n.asksMore} more on Today`) : null) : null;
    const note = h("section", { class: "card pad home-note" },
      h("div", { class: "home-note-head" }, h("span", { class: "av av-sm c-purple" }, icon("sparkle")),
        h("div", { class: "grow" }, h("h2", { class: "panel-title" }, "Morning note"), h("div", { class: "sub" }, sub)),
        n.diary ? h("button", {
          class: "link-btn",
          onclick: () => app.querySelector(".home-diary")?.scrollIntoView({ behavior: "smooth", block: "start" }),
        }, "Read tonight's diary", icon("arrowDown")) : null),
      n.top.length ? h("ol", { class: "note-top" }, n.top.map((p) => h("li", { title: p.why ? `${p.text}\n\nWhy: ${p.why}` : p.text },
        h("span", { class: "ntop-text" }, p.text), removeFromList(p)))) : h("p", { class: "muted small" }, "Your list is empty."),
      meetings,
      asks,
      mondayBlock(S.planner?.monday, "note-monday"));
    return note;
  }

  // The evening diary, from the diary job on: read-only, below the lists so what needs you stays on top.
  function homeDiary(d) {
    if (!d) return null;
    const src = d.source === "curator" ? `By ${atlasName()}${d.at ? ` · ${clockOnly(d.at)}` : ""}`
      : d.source === "you" ? "Your edit" : "Drafted by the hub from today's activity";
    return h("section", { class: "card pad home-diary" },
      h("div", { class: "home-sec-head" }, h("h2", { class: "panel-title" }, "Evening diary"), h("span", { class: "sub" }, src)),
      md(d.markdown, "md diary-md"));
  }

  function homeOverdue(list) {
    return homeFold("home-warn", "homeOverdue",
      [icon("alert"), h("span", { class: "grow" }, `${plural(list.length, "automation")} ${list.length === 1 ? "is" : "are"} overdue`)],
      h("div", { class: "home-warn-body" }, list.map(overdueRow)));
  }

  // Needs you: questions, plans, forms and permissions from any day, one row per card (a Project is one row).
  function homeNeeds(rows, total) {
    return homeSection("Needs you", total, rows.length ? null : "Nothing needs you.",
      rows.map((r) => itemRow({
        agent: r.agent,
        name: r.name,
        pill: itemPill(r),
        via: r.via ? `in ${r.via}` : null,
        text: `${r.stopped ? "Not running · " : ""}${r.text}`,
        meta: [h("span", { title: timeLabel(r.since) }, ago(r.since)),
          r.more ? h("span", { class: "hrow-more", title: `${plural(r.more, "more request")} waiting here` }, `+${r.more}`) : null],
        sessionId: r.sessionId,
        fallback: reviewHref(r.itemId),
        key: `needs:${r.id}`,
        cls: "blocking",
      })));
  }

  // To review: results and PRs from the last 48 hours, the ones that ask you something first, then newest first. The
  // older ones are counted and stay in the queue; clean scheduled runs fold into one line per agent below.
  function homeToReview(rows, total, older, asks = 0, routine = []) {
    const shown = ui.homeMore ? rows : rows.slice(0, RESULTS_SHOWN);
    const more = rows.length - shown.length;
    const toggle = (on) => () => {
      ui.homeMore = on;
      rerender();
    };
    return homeSection(asks ? `To review · ${asks} ${asks === 1 ? "asks" : "ask"} you` : "To review", total, total ? null : "Nothing to review.",
      shown.map((r) => itemRow({
        agent: r.agent,
        name: r.name,
        pill: itemPill(r),
        text: itemLine(r),
        extra: r.prs?.length ? h("div", { class: "hrow-prs" }, r.prs.slice(0, 3).map(prLink)) : null,
        meta: h("span", { title: timeLabel(r.since) }, ago(r.since)),
        sessionId: r.sessionId,
        key: `review:${r.id}`,
        cls: r.ask ? "is-ask" : "",
      })),
      more > 0 ? h("button", { class: "home-more", onclick: toggle(true) }, `Show ${plural(more, "more result")}`)
        : ui.homeMore && rows.length > RESULTS_SHOWN ? h("button", { class: "home-more", onclick: toggle(false) }, "Show fewer") : null,
      older ? infoLine(`${plural(older, "result")} older than 48 hours ${older === 1 ? "is" : "are"} in the Review queue`, {
        ic: "inbox",
        tone: "grey",
        cls: "home-older",
        action: h("a", { class: "link-btn", href: "#/review" }, "Open", icon("forward")),
      }) : null,
      routineFold(routine, "home-routine"));
  }

  function homeWorking(rows, earlier = []) {
    const toggle = () => {
      ui.homeEarlier = !ui.homeEarlier;
      rerender();
    };
    return homeSection("Working", rows.length, rows.length ? null : "No agent you prompted today is working right now.",
      rows.map(workRow),
      earlier.length && ui.homeEarlier ? [h("div", { class: "home-sub" }, "Prompted before today"), earlier.map(workRow)] : null,
      earlier.length ? h("button", { class: "home-more", onclick: toggle },
        ui.homeEarlier ? "Hide the ones from before today" : `Show ${earlier.length} more working from before today`) : null);
  }
  function workRow(r) {
    const when = r.stopped ? h("span", { class: "hrow-quiet", title: "The Copilot app says it isn't running" }, "Not running")
      : r.quiet ? h("span", { class: "hrow-quiet", title: "No activity for a while: it may be stuck, or running a long command" }, `Quiet · ${ago(r.lastAt)}`)
      : h("span", { title: timeLabel(r.lastAt) }, agoText(r.lastAt) || "just now");
    return itemRow({ agent: r.agent, name: r.name, text: r.line, meta: when, sessionId: r.sessionId, key: `work:${r.id}`, cls: r.quiet || r.stopped ? "quiet" : "" });
  }

  function homeDone(rows) {
    const prs = rows.reduce((n, r) => n + r.prs.length, 0);
    return homeFold("card pad home-sec home-done", "homeDone",
      h("div", { class: "home-sec-head" }, h("h2", { class: "panel-title" }, "Done today"), rows.length ? h("span", { class: "kcount" }, rows.length) : null,
        prs ? h("span", { class: "sub" }, plural(prs, "PR")) : null),
      rows.length ? rows.map((r) => itemRow({
        agent: r.agent,
        name: r.name,
        via: r.title && r.title !== r.name ? r.title : null,
        pill: r.failed ? pill("red", "Failed") : null,
        text: r.text,
        extra: r.prs.length ? h("div", { class: "hrow-prs" }, r.prs.map(prLink)) : null,
        meta: clockOnly(r.at),
        sessionId: r.sessionId,
        key: `done:${r.id}`,
      }))
        : infoLine("Nothing you prompted today has finished yet. A result moves here once you've opened it or replied.", { cls: "home-empty" }));
  }

  function homeList(items) {
    if (!items.length) return null;
    return homeSection("The rest of your list", items.length, null, h("ul", { class: "plist" }, items.map((p) => h("li", {
      class: "pline",
      title: [p.text, p.why ? `Why: ${p.why}` : null, p.carried ? `Still open from ${(p.from || "an earlier day").replace(/^(Yesterday|Today)$/, (d) => d.toLowerCase())}` : null].filter(Boolean).join("\n\n"),
    }, h("span", { class: "pline-text" }, p.text), removeFromList(p)))));
  }
  function removeFromList(p) {
    return h("button", {
      class: "pline-x",
      title: "Remove from your list",
      "aria-label": `Remove from your list: ${cut(p.text, 60)}`,
      onclick: (e) => {
        e.stopPropagation();
        act(e.currentTarget, () => (p.carried
          ? api("POST", `/api/planner/priorities/${enc(p.id)}/discard`, { date: S.planner?.date })
          : api("DELETE", `/api/planner/priorities/${enc(p.id)}`, {})), "Removed from your list");
      },
    }, icon("close"));
  }

  const PAGES = { home: pageHome, today: pageToday, week: pageWeek, overview: pageOverview, agent: pageAgent, review: pageReview, schedule: pageSchedule, usage: pageUsage, settings: pageSettings };

  // ---------- overlays ----------

  function pushOverlay(close) {
    overlays.push(close);
  }
  function popOverlay(close) {
    const i = overlays.lastIndexOf(close);
    if (i >= 0) overlays.splice(i, 1);
  }

  // A11Y-4: a dialog, the palette or the bell takes focus when it opens and gives it back when it closes. The page
  // behind is inert meanwhile, so Tab stays inside the open one.
  const traps = [];
  function trapFocus(container, first = null) {
    const active = document.activeElement;
    const opener = active && active !== document.body && !container.contains(active) ? active : null;
    // A render may replace the opener while the dialog is open: then it's found again by its name.
    const openerName = opener && app.contains(opener) ? focusName(opener) : null;
    traps.push(container);
    app.inert = true;
    (first || container.querySelector(FOCUSABLE))?.focus();
    return {
      release() {
        const i = traps.indexOf(container);
        if (i < 0) return;
        traps.splice(i, 1);
        if (!traps.length) app.inert = false;
        let back = opener?.isConnected ? opener : null;
        if (!back && openerName) back = [...app.querySelectorAll(FOCUSABLE)].find((x) => focusName(x) === openerName) || null;
        // Over another open one (Ask Atlas over a dialog), focus goes back into that one.
        const top = traps[traps.length - 1];
        if (top && !(back && top.contains(back))) back = top.querySelector(FOCUSABLE);
        back?.focus({ preventScroll: true });
      },
    };
  }
  // Tab and Shift+Tab wrap around inside the open one instead of leaving it.
  function keepTabIn(container, e) {
    const items = [...container.querySelectorAll(FOCUSABLE)].filter((x) => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length);
    if (!items.length) return e.preventDefault();
    const first = items[0];
    const last = items[items.length - 1];
    const inside = container.contains(document.activeElement);
    if (e.shiftKey ? !inside || document.activeElement === first : !inside || document.activeElement === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  }

  function modal(title, body, foot, cls = "") {
    const close = () => {
      overlay.remove();
      popOverlay(close);
      trap.release();
    };
    const overlay = h("div", {
      class: "overlay",
      onmousedown: (e) => {
        if (e.target === overlay) close();
      },
    }, h("div", { class: `modal ${cls}`, role: "dialog", "aria-modal": "true", "aria-label": title },
      h("div", { class: "modal-head" }, h("h2", { class: "panel-title" }, title), h("button", { class: "round-btn", "aria-label": "Close", onclick: () => close() }, icon("close"))),
      h("div", { class: "modal-body" }, body),
      foot ? h("div", { class: "modal-foot" }, foot) : null));
    document.body.append(overlay);
    pushOverlay(close);
    const trap = trapFocus(overlay);
    return close;
  }

  function openNewTask(presetKey, opts = {}) {
    const orch = S.orchestrator?.sessionId;
    const agents = S.model.agents.filter((a) => a.targetSessionId && (a.visible || a.key === presetKey));
    let key = presetKey && agents.some((a) => a.key === presetKey) ? presetKey : orch ? "orchestrator" : agents[0]?.key || "orchestrator";
    const text = h("textarea", { class: "input", rows: "4", value: opts.text || "", placeholder: "What should be done? For example: “Check yesterday's Kusto errors and open an issue for the top one.”" });
    const select = h("select", {
      class: "input",
      onchange: () => {
        key = select.value;
        paint();
      },
    },
    h("option", { value: "orchestrator", disabled: !orch, selected: key === "orchestrator" }, `✦ Let ${orchName()} decide${orch ? "" : ` (choose ${orchName()}'s session in Settings)`}`),
    agents.map((a) => h("option", { value: a.key, selected: key === a.key }, `${a.name}${a.targetLive ? "" : " · not running"}`)));
    const repos = [...new Set(S.model.agents.flatMap((a) => a.tools.filter((x) => x.kind === "repo").map((x) => x.name)))];
    const repo = h("input", { class: "input", placeholder: "Optional, for example agent-hub or owner/repo", list: "repo-options" });
    const warn = h("div");
    const paint = () => {
      const a = key === "orchestrator" ? null : D.agents.get(key);
      warn.replaceChildren(a && !a.targetLive ? h("div", { class: "callout t-orange" }, icon("clock"),
        h("div", { class: "grow" }, `${a.name} isn't running right now, so the task starts when its session next runs.`,
          h("div", { class: "row gap-s mt" }, openInCopilot(a.targetSessionId, "btn sm soft", "Open in Copilot"),
            orch ? h("button", {
              class: "btn sm soft",
              onclick: () => {
                key = "orchestrator";
                select.value = key;
                paint();
              },
            }, `Send to ${orchName()} instead`) : null))) : "");
    };
    const submit = async (btn) => {
      const body = { text: text.value.trim(), agent_key: key, repo: repo.value.trim() || null };
      // Given from a priority: the hub links the priority to whoever takes the task.
      if (opts.priorityId) body.priority_id = opts.priorityId;
      if (!body.text) return toast("Describe the task first.", "error");
      const res = await act(btn, () => api("POST", "/api/tasks", body));
      if (!res) return;
      close();
      const linked = res.linked_agent_key ? D.agents.get(res.linked_agent_key)?.name : null;
      toast(`${res.target?.live ? `Task sent to ${res.target.title}.` : `Queued for ${res.target?.title || "the agent"}. It starts when that session next runs.`}${linked ? ` Your priority now follows ${linked}.` : ""}`);
      opts.onSent?.(res);
    };
    text.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit(null);
    });
    const close = modal(opts.priorityId ? "Give it to an agent" : "New task",
      h("div", { class: "form" },
        h("label", { class: "ffield" }, h("span", { class: "flabel" }, "What should be done?"), text),
        h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Who should do it?"), select),
        warn,
        h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Repository (optional)"), repo, h("datalist", { id: "repo-options" }, repos.map((r) => h("option", { value: r }))))),
      [h("span", { class: "muted small grow" }, "It's sent to the session as a message from you."),
        h("button", { class: "btn ghost", onclick: () => close() }, "Cancel"),
        h("button", { class: "btn primary", onclick: (e) => submit(e.currentTarget) }, icon("send"), "Give task")]);
    paint();
    text.focus();
  }

  function openEdit(a) {
    const o = a.overrides || {};
    const picked = { icon: null, color: null };
    const name = h("input", { class: "input", value: o.name || "", placeholder: a.autoName || a.name, maxlength: "80" });
    const desc = h("textarea", { class: "input", rows: "2", value: o.description || "", placeholder: a.description, maxlength: "300" });
    const flagged = h("input", { type: "checkbox", checked: !!a.flagged });
    const hidden = h("input", { type: "checkbox", checked: !!a.hidden });
    const icons = h("div", { class: "icon-grid" });
    const colors = h("div", { class: "color-row" });
    const paint = () => {
      const ic = picked.icon || a.icon;
      const col = picked.color || a.color;
      icons.replaceChildren(...AGENT_ICONS.map((x) => h("button", {
        class: `pick${x === ic ? " on" : ""}`,
        title: x,
        "aria-label": x,
        onclick: () => {
          picked.icon = x;
          paint();
        },
      }, avatar({ icon: x, color: col }, "sm"))));
      colors.replaceChildren(...AGENT_COLORS.map((x) => h("button", {
        class: `swatch c-${x}${x === col ? " on" : ""}`,
        title: x,
        "aria-label": x,
        onclick: () => {
          picked.color = x;
          paint();
        },
      })));
    };
    const save = async (btn) => {
      const body = { name: name.value.trim() || null, description: desc.value.trim() || null, flagged: flagged.checked, hidden: hidden.checked };
      if (picked.icon) body.icon = picked.icon;
      if (picked.color) body.color = picked.color;
      if (await act(btn, () => api("POST", `/api/agents/${enc(a.key)}/override`, body), "Saved")) close();
    };
    const reset = async (btn) => {
      if (await act(btn, () => api("POST", `/api/agents/${enc(a.key)}/override`, { reset: true }), "Back to the automatic name, icon and description")) close();
    };
    const close = modal(`Edit ${a.name}`,
      h("div", { class: "form" },
        h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Name"), name),
        h("label", { class: "ffield" }, h("span", { class: "flabel" }, "Description"), desc),
        h("div", { class: "ffield" }, h("span", { class: "flabel" }, "Icon"), icons),
        h("div", { class: "ffield" }, h("span", { class: "flabel" }, "Colour"), colors),
        h("label", { class: "check" }, flagged, h("span", {}, "Flag it: it stays in view and shows under Flagged")),
        h("label", { class: "check" }, hidden, h("span", {}, "Hide this agent (it comes back if it needs you)")),
        h("p", { class: "muted small" }, `Edits are stored in the hub only and win over ${atlasName()}'s suggestions.`)),
      [h("button", { class: "btn ghost", onclick: (e) => reset(e.currentTarget) }, icon("undo"), "Reset"), h("span", { class: "grow" }),
        h("button", { class: "btn ghost", onclick: () => close() }, "Cancel"),
        h("button", { class: "btn primary", onclick: (e) => save(e.currentTarget) }, "Save")]);
    paint();
    name.focus();
  }

  // ---------- "Ask anything" palette (Ctrl/⌘+K) ----------

  const pal = { open: false, q: "", sel: 0, items: [], nodes: [], overlay: null, input: null, list: null, convo: null, trap: null };

  function openPalette() {
    if (pal.open) return pal.input.focus();
    pal.open = true;
    pal.q = drafts.get("palette") || "";
    pal.sel = 0;
    // A11Y-5: a combobox over a listbox, the selected option named by aria-activedescendant.
    pal.input = h("input", {
      class: "pal-input",
      value: pal.q,
      placeholder: `Ask ${orchName()} anything, or jump to an agent or task…`,
      "aria-label": `Ask ${orchName()} or search agents and tasks`,
      role: "combobox",
      "aria-expanded": "true",
      "aria-controls": "pal-list",
      "aria-autocomplete": "list",
    });
    pal.list = h("div", { class: "pal-list", id: "pal-list", role: "listbox", "aria-label": "Results" });
    pal.convo = h("div", { class: "pal-convo", "aria-live": "polite" });
    pal.overlay = h("div", {
      class: "overlay pal-overlay",
      onmousedown: (e) => {
        if (e.target === pal.overlay) closePalette();
      },
    }, h("div", { class: "pal", role: "dialog", "aria-modal": "true", "aria-label": `Ask ${orchName()} or search` },
      h("div", { class: "pal-top" }, icon("sparkle", "spark"), pal.input, h("kbd", {}, "Esc")), pal.list, pal.convo));
    pal.input.addEventListener("input", () => {
      pal.q = pal.input.value;
      drafts.set("palette", pal.q);
      pal.sel = 0;
      paintPalette();
    });
    pal.input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        pal.sel = Math.max(0, Math.min(pal.items.length - 1, pal.sel + (e.key === "ArrowDown" ? 1 : -1)));
        paintSelection();
      } else if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        // UX-6: Enter opens an agent or task in Copilot; Shift+Enter opens its Details page in the hub.
        const it = pal.items[pal.sel];
        (e.shiftKey && it?.details ? it.details : it?.run)?.();
      }
    });
    document.body.append(pal.overlay);
    pushOverlay(closePalette);
    pal.trap = trapFocus(pal.overlay, pal.input);
    paintPalette();
    pal.input.select();
  }

  function closePalette() {
    if (!pal.open) return;
    pal.open = false;
    pal.overlay.remove();
    popOverlay(closePalette);
    pal.trap?.release();
    pal.trap = null;
  }

  function paintSelection() {
    pal.nodes.forEach((n, j) => {
      n.classList.toggle("on", j === pal.sel);
      n.setAttribute("aria-selected", j === pal.sel ? "true" : "false");
    });
    const on = pal.nodes[pal.sel];
    if (on) pal.input.setAttribute("aria-activedescendant", on.id);
    else pal.input.removeAttribute("aria-activedescendant");
    on?.scrollIntoView({ block: "nearest" });
  }

  function paintPalette() {
    if (!pal.open || !S) return;
    const q = pal.q.trim().toLowerCase();
    const has = (s) => String(s || "").toLowerCase().includes(q);
    const items = [];
    if (q) items.push({ group: "Ask", ic: "sparkle", label: `Ask ${orchName()}`, sub: `“${cut(pal.q.trim(), 100)}”`, run: () => askOrchestrator(pal.q.trim()) });
    const agents = S.model.agents.filter((a) => (q ? has(a.name) || has(a.description) : a.visible)).slice(0, q ? 6 : 5);
    for (const a of agents) {
      items.push({ group: "Agents", agent: a, label: a.name, sub: a.nowLine, run: () => {
        closePalette();
        openSession(null, agentSession(a), agentHref(a.key));
      }, details: () => {
        closePalette();
        go(agentHref(a.key));
      } });
    }
    const tasks = S.model.tasks.filter((t) => !t.hidden && (q ? has(t.title) || has(t.oneLiner) : t.cardId === t.id && (t.column === "needs" || t.column === "working"))).slice(0, q ? 8 : 6);
    for (const t of tasks) {
      items.push({ group: "Tasks", agent: D.agents.get(t.agentKey), label: t.title, sub: `${COLUMN_LABEL[t.column]} · ${D.agents.get(t.agentKey)?.name || ""}`, run: () => {
        closePalette();
        openSession(null, taskSession(t), hubTaskHref(t));
      }, details: () => {
        closePalette();
        openTask(t);
      } });
    }
    pal.items = items;
    pal.sel = Math.min(pal.sel, Math.max(0, items.length - 1));
    pal.nodes = [];
    const out = [];
    let group = null;
    items.forEach((it, idx) => {
      if (it.group !== group) {
        group = it.group;
        out.push(h("div", { class: "pal-group", role: "presentation" }, group));
      }
      const node = h("div", {
        class: `pal-item${idx === pal.sel ? " on" : ""}`,
        id: `pal-opt-${idx}`,
        role: "option",
        "aria-selected": idx === pal.sel ? "true" : "false",
        title: it.details ? "Enter opens it in Copilot · Shift+Enter opens its Details" : null,
        onmouseenter: () => {
          pal.sel = idx;
          paintSelection();
        },
        onclick: (e) => (e.shiftKey && it.details ? it.details() : it.run()),
      }, it.agent ? avatar(it.agent, "sm") : h("span", { class: "pal-ic" }, icon(it.ic)),
      h("div", { class: "pal-body" }, h("div", { class: "pal-label" }, it.label), it.sub ? h("div", { class: "pal-sub" }, it.sub) : null),
      h("kbd", { class: "pal-enter", "aria-hidden": "true" }, "↵"));
      pal.nodes.push(node);
      out.push(node);
    });
    if (!items.length) out.push(h("div", { class: "pal-empty", role: "presentation" }, q ? "No matches" : "Type to search agents and tasks, or to ask a question."));
    else if (items.some((it) => it.details)) out.push(h("div", { class: "pal-hint", role: "presentation" }, "Enter opens in Copilot · Shift+Enter opens Details"));
    pal.list.replaceChildren(...out);
    paintSelection();
    paintConvo();
  }

  function paintConvo() {
    const o = S.orchestrator;
    const name = orchName();
    let kids;
    if (!o?.sessionId) {
      kids = [h("div", { class: "muted small" }, `No session is set for ${name}, so there's no one to ask yet. Choose it in `,
        h("a", { href: "#/settings", onclick: () => closePalette() }, "Settings"), ".")];
    } else if (!o.ask) {
      kids = [h("div", { class: "muted small" }, `Enter sends your text to ${name} (${cut(o.title || name, 50)}), the same session that plans your day, as a message from you. The reply shows up here.`)];
    } else {
      const a = o.ask;
      const status = a.status === "failed" ? `Couldn't deliver: ${a.error || "the session rejected it"}`
        : a.status === "pending" ? (o.live ? "Delivering…" : `Queued. ${name}'s session isn't running, so it's delivered when it next runs.`)
        : a.status === "cancelled" || a.status === "expired" ? `Not delivered (${a.status}).`
        : a.reply ? null : a.working ? `${name} is working on it…` : "Delivered. Waiting for a reply…";
      kids = [
        h("div", { class: "bubble me" }, h("div", { class: "bubble-meta" }, `You · ${clockOnly(a.at)}`), a.text),
        status ? h("div", { class: "convo-status" }, a.status === "failed" ? icon("alert") : h("i", { class: "spinner" }), status) : null,
        a.reply ? h("div", { class: "bubble them" }, h("div", { class: "bubble-meta" }, `${name} · ${clockOnly(a.reply.at)}`, openInCopilot(o.sessionId, "link-btn", "Open in Copilot")), md(a.reply.text)) : null,
      ];
    }
    pal.convo.replaceChildren(...kids.filter(Boolean));
  }

  async function askOrchestrator(text) {
    if (!text) return;
    if (!S.orchestrator?.sessionId) {
      closePalette();
      go("#/settings");
      toast(`Choose ${orchName()}'s session first.`, "error");
      return;
    }
    if (await act(null, () => api("POST", "/api/orchestrator/ask", { text }), `Asked ${orchName()}`)) {
      pal.q = "";
      drafts.delete("palette");
      pal.input.value = "";
      paintPalette();
    }
  }

  // ---------- bell ----------

  const bell = { close: null, pop: null, trap: null };
  const bellButton = () => app.querySelector('[data-key="bell"]');
  function toggleBell() {
    if (bell.close) return closeBell();
    const layer = h("div", {
      class: "layer",
      onmousedown: (e) => {
        if (e.target === layer) closeBell();
      },
    });
    bell.pop = h("div", { class: "pop", role: "dialog", "aria-label": "Needs you" });
    layer.append(bell.pop);
    bell.close = () => {
      layer.remove();
      popOverlay(bell.close);
      bell.close = null;
      bellButton()?.setAttribute("aria-expanded", "false");
      bell.trap?.release();
      bell.trap = null;
    };
    pushOverlay(bell.close);
    document.body.append(layer);
    paintBell();
    bellButton()?.setAttribute("aria-expanded", "true");
    bell.trap = trapFocus(layer);
    if (S?.planner?.nudges?.unread) api("POST", "/api/planner/nudges/read", {}).catch(() => {});
  }
  function closeBell() {
    bell.close?.();
  }
  function paintBell() {
    if (!bell.close || !S) return;
    const { needs, review } = S.model.counts;
    const items = S.model.review.items;
    const asks = items.filter(isBlocking);
    const results = items.filter((i) => !isBlocking(i)).slice(0, 5);
    const nudges = S.planner?.nudges?.recent || [];
    const row = (i) => itemRow({
      agent: D.agents.get(i.agentKey),
      name: i.title,
      pill: itemPill(i),
      via: i.sub ? "in a sub-session" : null,
      text: `${i.stopped ? "Not running · " : ""}${cut(isBlocking(i) ? i.text : itemLine(i) || "", 140)}`,
      meta: ago(i.since),
      sessionId: i.sessionId,
      fallback: reviewHref(i.id),
      key: `bell:${i.id}`,
      before: closeBell,
    });
    const more = (n, what) => (n > 0 ? h("a", { class: "pop-more", href: "#/review", onclick: () => closeBell() }, `${n} more ${what} in the review queue`) : null);
    const askCount = S.model.counts.asks || 0;
    // A push repaints the bell while it's open: focus stays on the same row or link.
    const focused = bell.pop.contains(document.activeElement) ? focusName(document.activeElement) : null;
    bell.pop.replaceChildren(
      // Only Needs you lights the bell. Results to review (those that ask you something first) and nudges follow, quietly.
      h("div", { class: "pop-head" }, h("b", {}, "Needs you"), h("span", { class: "muted small" }, needs ? needsText(needs) : "")),
      asks.length ? h("div", { class: "pop-list" }, asks.slice(0, 8).map(row), more(asks.length - 8, "requests"))
        : infoLine("Nothing needs you right now.", { cls: "pop-empty" }),
      results.length ? h("div", { class: "pop-sec" },
        h("div", { class: "pop-head" }, h("b", {}, "To review"), h("span", { class: "muted small" }, `${review} in all${askCount ? ` · ${askCount} ${askCount === 1 ? "asks" : "ask"} you` : ""}`)),
        h("div", { class: "pop-list" }, results.map(row), more(review - results.length, "results"))) : null,
      nudges.length ? h("div", { class: "pop-sec" },
        h("div", { class: "pop-head" }, h("b", {}, "Nudges today"), S.planner.muted ? h("span", { class: "muted small" }, "muted") : null),
        h("div", { class: "pop-list" }, nudges.slice(0, 4).map((n) => {
          const [ic, tone] = NUDGE_ICON[n.kind] || ["bell", "slate"];
          return h("a", { class: `pop-item${n.read ? "" : " unread"}`, href: n.link || "#/", onclick: () => closeBell() },
            h("span", { class: `fic t-${tone}` }, icon(ic)),
            h("div", { class: "rq-body" }, h("div", { class: "rq-title" }, n.title), h("div", { class: "pop-text" }, n.body)),
            h("span", { class: "rq-age" }, clockOnly(n.at)));
        }))) : null,
      h("a", { class: "pop-foot", href: "#/review", onclick: () => closeBell() }, "Open the review queue", icon("forward")));
    if (focused) {
      const again = [...bell.pop.querySelectorAll(FOCUSABLE)].find((x) => focusName(x) === focused) || bell.pop.querySelector(FOCUSABLE);
      again?.focus({ preventScroll: true });
    }
  }

  // ---------- start ----------

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (pal.open) closePalette();
      else openPalette();
    } else if (e.key === "Escape" && overlays.length) {
      e.preventDefault();
      overlays[overlays.length - 1]();
    } else if (e.key === "Tab" && traps.length) {
      keepTabIn(traps[traps.length - 1], e);
    }
  });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => rerender());
  setInterval(scheduleRender, 30_000); // keeps "5 min ago" labels fresh
  setInterval(() => {
    if (conn.online === false || !stream || stream.readyState === EventSource.CLOSED) probe();
    else if (beat.heardAt && Date.now() - Math.max(beat.heardAt, beat.retryAt) > 45_000) {
      // The stream looks open but has gone quiet (a laptop waking from sleep, a stalled connection): start it again.
      beat.retryAt = Date.now();
      stream.close();
      stream = null;
      probe();
    }
    paintFresh();
  }, 5000);
  applyTheme();
  render(true);
  probe().then(() => {
    if (conn.auth && (!stream || stream.readyState === EventSource.CLOSED)) connect();
  });
})();
