// tools/check-ui.mjs: `npm run check:ui`, the dashboard's look and keyboard checks (B6). Not part of `npm test`.
//
// It starts a fixture hub (a temporary home, port 0, no Copilot app data, no notifications, fake sessions), signs a
// headless Microsoft Edge in with a temporary profile, and drives it over the DevTools protocol with Node's built-ins.
// Each page is checked at 1440, 1280×720, 760 and 560 px wide:
//   - no sideways scroll;
//   - Team's pipeline shows all five columns whole at 1280×720, and at 760 and 560 px stacks its lanes, Needs you
//     first, three cards each, in the page's one scroll area;
//   - cards never cut agent names, text is at least 12 px, pills reach 4.5:1, and every control has a name.
// Team's always-on agents are pinned, never on the pipeline or in its filter; the one waiting on you shows its question
// on its card with a way to answer, and still counts in Needs you and "N more need you". Team's toolbar is one row at
// 1,213 px (Copilot's canvas), 1280 and 1440, with New task still named.
// Today's Needs you from people (0.17) shows the fixture's Secretary feed: five open rows by priority, waiting, FYI and
// done folded with counts, a muted line of what the feed checked, and nothing added to the bell or the title. Each row
// that isn't done has a named Mark done check (0.18) that folds it into Done at once, with Undo; Reopen brings it back.
// A priority's text is its Edit button (0.18.1), reached by Tab with a pencil on focus or hover, and Edit leads its ⋯
// menu; Enter and Esc in the editor give focus back.
// Then the palette, a dialog and the bell must take focus, keep Tab inside and give focus back, and "Skip to content"
// must lead to the page. Screenshots go to tools/check-ui-shots/ (git-ignored). Without Edge it says so and passes.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startHub } from "../hub/server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = path.join(root, "tools", "check-ui-shots");
const SIZES = [[1440, 900], [1280, 720], [760, 800], [560, 800]];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findEdge() {
  const candidates = [
    process.env.EDGE_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/opt/microsoft/msedge/msedge",
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

// ---------- the fixture hub: fake agents in every column but Queued ----------

const SID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function fixtureHub(home) {
  const hub = await startHub({
    home, copilotHome: home, appDbPath: null, tail: false, port: 0, writeHubInfo: false, notify: null, promptScan: false, log: () => {},
  });
  const call = async (method, p, body) => {
    const res = await fetch(`${hub.url}${p}`, { method, headers: { Authorization: `Bearer ${hub.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${await res.text()}`);
  };
  const at = (min) => new Date(Date.now() + min * 60_000).toISOString();
  let n = 0;
  const ev = (type, data, min) => ({ id: `fixture-${++n}`, type, data, timestamp: at(min) });
  const usage = (tokens, min) => ev("assistant.usage", { apiCallId: `call-${n}`, inputTokens: tokens, outputTokens: Math.round(tokens / 12) }, min);
  const session = (id, title, events) => call("POST", "/api/ingest", { sessionId: id, sidecar: { pid: 4242, version: "0.7.0" }, events: [ev("agenthub.meta", { title }, -400), ...events] });
  const result = (id, title, asked, summary, min) => session(id, title, [ev("user.message", { content: asked }, min - 30), ev("assistant.turn_start", {}, min - 29),
    usage(20_000 + id.length * 100 + min * -50, min - 20), ev("session.task_complete", { summary, success: true }, min)]);

  await session(SID(1), "Numbat release checklist", [
    ev("user.message", { content: "Get the numbat build ready" }, -40), ev("assistant.turn_start", {}, -39),
    ev("user_input.requested", { requestId: "q1", question: "Ship the numbat build to the beta ring now?", choices: ["Ship it now (Recommended)", "Wait for tomorrow"] }, -20),
  ]);
  await session(SID(2), "Wombat export", [
    ev("user.message", { content: "Build the wombat exporter" }, -25), ev("assistant.turn_start", {}, -24), usage(48_000, -20),
    ev("agenthub.todos", { rows: [["Read the spec", "done"], ["Write the exporter", "done"], ["Add tests", "in_progress"], ["Open the PR", "pending"], ["Update the docs", "pending"]].map(([title, status], i) => ({ id: `t${i}`, title, status })) }, -10),
    ev("assistant.intent", { intent: "Adding tests" }, -5),
  ]);
  await session(SID(3), "Platypus migration", [ev("user.message", { content: "Start the platypus migration" }, -15), ev("assistant.turn_start", {}, -14),
    ev("agenthub.todos", { rows: [["Read the old schema", "done"], ["Write the migration", "in_progress"], ["Run it on staging", "pending"]].map(([title, status], i) => ({ id: `p${i}`, title, status })) }, -6),
    ev("assistant.intent", { intent: "Reading the old schema" }, -3)]);
  await result(SID(4), "Quokka index rebuild", "Rebuild the quokka index", "Rebuilt the quokka index.\n\nAll four shards are green.", -60);
  await result(SID(5), "Bilby report", "Draft the bilby report", "Drafted the bilby report.\n\nShould I send it to the team?", -50);
  await result(SID(6), "Echidna notes", "Tidy the echidna notes", "Tidied the echidna notes and moved them to the wiki.", -45);
  await result(SID(7), "Dingo backlog sweep", "Sweep the dingo backlog", "Closed 12 stale dingo issues and labelled 5.", -40);
  await result(SID(8), "Kookaburra docs", "Fix the kookaburra docs", "Fixed the broken links in the kookaburra docs.", -35);
  // Read: you replied to its result, and it went quiet.
  await session(SID(9), "Potoroo cleanup", [
    ev("user.message", { content: "Clean up the potoroo folder" }, -300), ev("assistant.turn_start", {}, -299), usage(9_000, -295),
    ev("session.task_complete", { summary: "Cleaned up the potoroo folder.", success: true }, -290), ev("user.message", { content: "Thanks" }, -200),
    ev("assistant.turn_start", {}, -199), ev("assistant.message", { content: "You're welcome." }, -199), ev("assistant.turn_end", {}, -199), ev("session.idle", {}, -199),
  ]);
  // An always-on desk whose chat the app closed after its turn: its real work is a loop that writes a file per pass.
  await session(SID(10), "Kiwi review desk", [
    ev("user.message", { content: "Watch the kiwi channel for reviews" }, -90), ev("assistant.turn_start", {}, -89),
    ev("session.task_complete", { summary: "Reviewed two kiwi pull requests and posted notes.", success: true }, -80),
    ev("assistant.turn_end", {}, -80), ev("session.shutdown", {}, -70),
  ]);
  // An always-on agent whose last turn failed.
  await session(SID(11), "Emu nightly build", [
    ev("user.message", { content: "Run the emu nightly build" }, -30), ev("assistant.turn_start", {}, -29),
    ev("session.error", { message: "The model call failed" }, -25),
  ]);
  // An agent that isn't always on and waits on you: its card is in the pipeline's Needs you.
  await session(SID(12), "Bandicoot access request", [
    ev("user.message", { content: "Set up the bandicoot staging access" }, -35), ev("assistant.turn_start", {}, -34),
    ev("user_input.requested", { requestId: "q2", question: "Grant the bandicoot service read access to the staging bucket?", choices: ["Grant read access", "Ask the bucket's owner first (Recommended)"] }, -12),
  ]);
  // Atlas, your session manager (0.15): pinned first among the always-on agents.
  await call("POST", "/api/ingest", { sessionId: SID(20), sidecar: { pid: 4242, version: "0.7.0" }, events: [ev("agenthub.meta", { title: "Atlas" }, -400), ev("session.start", {}, -300), usage(180_000, -100)] });
  hub.store.setSetting("curator_session_id", SID(20));
  // People's requests (0.17): the Secretary's feed, in a session folder of its own, which the hub finds by itself.
  // Six open (one more than Today shows), one delegated, three FYI and two done; email not checked, mentions stale.
  const feed = path.join(home, "session-state", SID(30), "files", "secretary", "messages.json");
  fs.mkdirSync(path.dirname(feed), { recursive: true });
  const req = (id, source, from, next, min, over = {}) => ({ id, source, from, text: next, next, at: at(min), link: `https://chat.example.test/m/${id}`, priority: "week", why: "Asked you directly", status: "open", ...over });
  const day = (d) => new Date(Date.now() + d * 86_400_000).toLocaleDateString("en-CA");
  fs.writeFileSync(feed, JSON.stringify({
    updatedAt: at(-10),
    summary: "Six requests wait on you",
    coverage: [{ source: "dm", checkedAt: at(-10), ok: true }, { source: "group", checkedAt: at(-10), ok: true }, { source: "mention", checkedAt: at(-250), ok: true }, { source: "email", checkedAt: null, ok: false }],
    items: [
      req("r1", "dm", "Juniper Sorrel", "Approve the numbat beta rollout before the 3 PM cut", -50, { priority: "urgent", due: day(0) }),
      req("r2", "group", "Robin Sample", "Reply with the wombat export date", -130, { priority: "today", where: "Wombat crew" }),
      req("r3", "mention", "Rowan Fixture", "Confirm the platypus staging window", -200, { priority: "today", where: "Platypus channel" }),
      req("r4", "email", "Juniper Sorrel", "Sign off the quokka budget", -1500, { due: day(3) }),
      req("r5", "dm", "Robin Sample", "Review the bilby report draft", -2900),
      req("r6", "group", "Rowan Fixture", "Pick a reviewer for the kiwi notes", -3000, { where: "Kiwi reviewers" }),
      req("r7", "dm", "Robin Sample", "Rowan sends the echidna numbers", -240, { status: "delegated", owner: "Rowan Fixture" }),
      req("r8", "group", "Juniper Sorrel", "The wombat build moved to Thursday", -90, { priority: "fyi", where: "Wombat crew" }),
      req("r9", "mention", "Robin Sample", "Shared the dingo retro notes", -300, { priority: "fyi", where: "Dingo channel" }),
      req("r10", "dm", "Rowan Fixture", "Out on Friday", -400, { priority: "fyi" }),
      req("r11", "dm", "Juniper Sorrel", "Send the numbat beta notes", -600, { status: "answered" }),
      req("r12", "email", "Robin Sample", "Book the kookaburra review", -700, { status: "resolved" }),
    ],
  }));
  const kiwiRuns = path.join(home, "kiwi-runs", "runs.jsonl");
  fs.mkdirSync(path.dirname(kiwiRuns), { recursive: true });
  fs.writeFileSync(kiwiRuns, [-65, -45, -25, -5].map((min) => JSON.stringify({ runId: `k${-min}`, startedUtc: at(min), completedUtc: at(min + 4), outcome: "completed", exitCode: 0 })).join("\n") + "\n");
  // Its last pass ended a minute ago: the file and its folder say so.
  for (const p of [kiwiRuns, path.dirname(kiwiRuns)]) fs.utimesSync(p, new Date(at(-1)), new Date(at(-1)));
  // Agents with long names, so the cards have to wrap them.
  await call("PUT", "/api/curator/overlay", {
    agents: [
      { key: "fx-numbat", name: "Numbat release coordinator for the beta and stable rings", icon: "rocket", color: "purple", session_ids: [SID(1)], target_session_id: SID(1) },
      { key: "fx-wombat", name: "Wombat exporter", icon: "code", color: "blue", session_ids: [SID(2)], target_session_id: SID(2) },
      { key: "fx-platypus", name: "Platypus migration agent", icon: "database", color: "indigo", session_ids: [SID(3)], target_session_id: SID(3) },
      { key: "fx-bandicoot", name: "Bandicoot access and permissions helper", icon: "shield", color: "pink", session_ids: [SID(12)], target_session_id: SID(12) },
      { key: "fx-quokka", name: "Quokka index and search maintenance agent", icon: "search", color: "green", session_ids: [SID(4), SID(6), SID(9)], target_session_id: SID(4) },
      { key: "fx-bilby", name: "Bilby reporter", icon: "chart", color: "orange", session_ids: [SID(5), SID(7), SID(8)], target_session_id: SID(5) },
      { key: "fx-kiwi", name: "Kiwi review desk", icon: "search", color: "teal", session_ids: [SID(10)], target_session_id: SID(10) },
      { key: "fx-emu", name: "Emu nightly build", icon: "rocket", color: "orange", session_ids: [SID(11)], target_session_id: SID(11) },
    ],
  });
  for (const text of ["Review the wombat exporter PR", "Prepare the numbat beta notes", "Reply to the bilby report"]) await call("POST", "/api/planner/priorities", { text });
  // Always on (0.13): one working with Atlas's bubble, one waiting on you, one idle with its loop running and one whose
  // last turn failed. Marks are the user's (a signed-in browser's), so the fixture sets them in the store.
  [["fx-wombat", "🦉", SID(2)], ["fx-numbat", "🦊", SID(1)], ["fx-kiwi", "🐨", SID(10), { path: kiwiRuns, minutes: 60 }], ["fx-emu", "🐧", SID(11)]].forEach(([key, emoji, sid, loop], i) => {
    hub.store.setOverride(`agent:${key}`, { alwaysOn: { at: at(-120 + i), emoji, message: null, quietMinutes: null, loop: loop || null, sessionId: sid, name: key } });
  });
  await call("PUT", "/api/curator/bubbles", { bubbles: [{ agent_key: "fx-wombat", text: "I'm adding tests to the wombat exporter, then I open the PR." }] });
  await fetch(`${hub.url}/api/curator/context`, { headers: { Authorization: `Bearer ${hub.token}` } });
  hub.tickAlwaysOn();
  // Atlas's jury (0.15) on the two questions: unanimous on one, split on the other.
  hub.tickJury();
  const jury = [["claude-haiku-5.5", "c2", "c2"], ["gpt-5.6-luna", "c2", "c2"], ["gemini-4-neon", "c2", "leave"]];
  await call("PUT", "/api/jury/votes", {
    reviewers: jury.map(([reviewer, numbat, bandicoot]) => ({
      reviewer,
      votes: [
        { item_id: `${SID(1)}#q1`, option: numbat, kind: "routine-choice", reason: "The beta ring takes builds on Wednesdays." },
        { item_id: `${SID(12)}#q2`, option: bandicoot, kind: "routine-choice", reason: "Its owner decides who reads the staging bucket." },
      ],
    })),
  });
  hub.tickJury();
  hub.tickRequests();
  return hub;
}

// ---------- Edge over the DevTools protocol ----------

async function launchEdge(edge, profile) {
  const proc = spawn(edge, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  let port = 0;
  for (let i = 0; i < 150 && !port; i++) {
    await sleep(100);
    try {
      port = Number(fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0]) || 0;
    } catch {}
  }
  if (!port) throw new Error("Edge didn't open its DevTools port");
  const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const p = m.id ? pending.get(m.id) : null;
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message));
    else p.resolve(m.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (fn, ...args) => {
    const expression = typeof fn === "function" ? `(${fn.toString()})(...${JSON.stringify(args)})` : fn;
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  const KEYS = { Tab: 9, Escape: 27, Enter: 13, k: 75 };
  const press = async (key, { shift = false, ctrl = false } = {}) => {
    const code = key.length === 1 ? `Key${key.toUpperCase()}` : key;
    const base = { key, code, windowsVirtualKeyCode: KEYS[key], nativeVirtualKeyCode: KEYS[key], modifiers: (shift ? 8 : 0) | (ctrl ? 2 : 0) };
    await send("Input.dispatchKeyEvent", key === "Enter" ? { type: "keyDown", text: "\r", ...base } : { type: "rawKeyDown", ...base });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await sleep(60);
  };
  return {
    send, evaluate, press,
    close() {
      try {
        ws.close();
      } catch {}
      proc.kill();
    },
  };
}

// ---------- what each page is checked for (runs in the page) ----------

function pageChecks(expect) {
  const out = { sideways: [], smallText: [], unnamed: [], lowPills: [], cutNames: [], pipeline: [], lowText: [] };
  const describe = (el) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}` : ""}`;
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  const decorative = (el) => !!el.closest('[aria-hidden="true"]');
  const rgba = (s) => {
    const m = /rgba?\(([^)]+)\)/.exec(s || "");
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [r, g, b, a];
  };
  const lum = ([r, g, b]) => {
    const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  // The colour behind an element: its own background and its ancestors', blended down to the page.
  const backdrop = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (Number(cs.opacity) < 1) return null;
      const c = rgba(cs.backgroundColor);
      if (c && c[3] > 0) {
        layers.push(c);
        if (c[3] >= 1) break;
      }
    }
    let bg = [255, 255, 255, 1];
    for (const c of layers.reverse()) bg = over(c, bg);
    return bg;
  };
  const ratio = (el) => {
    const fg = rgba(getComputedStyle(el).color);
    const bg = backdrop(el);
    if (!fg || !bg) return null;
    const [a, b] = [lum(over(fg, bg)), lum(bg)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  };

  const doc = document.scrollingElement;
  if (doc.scrollWidth > doc.clientWidth + 1) out.sideways.push(`the page is ${doc.scrollWidth}px wide in ${doc.clientWidth}px`);
  const main = document.querySelector("main");
  if (main && main.scrollWidth > main.clientWidth + 1) out.sideways.push(`main is ${main.scrollWidth}px wide in ${main.clientWidth}px`);

  const walker = document.createTreeWalker(document.getElementById("app"), NodeFilter.SHOW_TEXT);
  const seen = new Set();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement;
    if (!n.nodeValue.trim() || !el || seen.has(el) || decorative(el) || !shown(el)) continue;
    seen.add(el);
    const cs = getComputedStyle(el);
    if (parseFloat(cs.fontSize) < 11.95) out.smallText.push(`${describe(el)} at ${cs.fontSize}: “${n.nodeValue.trim().slice(0, 30)}”`);
    const r = ratio(el);
    const large = parseFloat(cs.fontSize) >= 24 || (parseFloat(cs.fontSize) >= 18.66 && Number(cs.fontWeight) >= 700);
    if (r && r < (large ? 3 : 4.5) && !el.closest(":disabled, [aria-disabled='true'], .skip-link")) out.lowText.push(`${describe(el)} ${r.toFixed(2)}:1 “${n.nodeValue.trim().slice(0, 24)}”`);
  }
  for (const el of document.querySelectorAll("#app .pill, #app .badge")) {
    if (!shown(el) || decorative(el)) continue;
    const r = ratio(el);
    if (r && r < 4.5) out.lowPills.push(`${describe(el)} “${el.textContent.trim().slice(0, 24)}” ${r.toFixed(2)}:1`);
  }
  for (const el of document.querySelectorAll("#app a[href], #app button, #app input, #app select, #app textarea, #app [role=button], #app [role=option]")) {
    if (!shown(el) || decorative(el)) continue;
    const labelled = el.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
    const name = (el.getAttribute("aria-label") || labelled || (el.labels ? [...el.labels].map((l) => l.textContent).join(" ") : "") || el.textContent || el.getAttribute("title") || el.getAttribute("placeholder") || "").trim();
    if (!name) out.unnamed.push(`${describe(el)}${el.type ? `[${el.type}]` : ""} in “${(el.closest(".card, .panel, section")?.querySelector("h2, h3, .flabel")?.textContent || "").trim().slice(0, 40)}”`);
  }
  for (const el of document.querySelectorAll("#app .rcard-name, #app .tc-agent-name, #app .tc-title.whole, #app .acard-name, #app .hrow-name, #app .aon-name")) {
    if (!shown(el)) continue;
    if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) out.cutNames.push(`“${el.textContent.trim().slice(0, 40)}”`);
  }

  const kanban = document.querySelector(".kanban");
  const cols = [...document.querySelectorAll(".kcol")];
  if (expect && kanban && cols.length) {
    const k = kanban.getBoundingClientRect();
    if (expect === "columns") {
      if (kanban.scrollWidth > kanban.clientWidth + 1) out.pipeline.push(`the pipeline scrolls sideways (${kanban.scrollWidth} in ${kanban.clientWidth})`);
      for (const c of cols) {
        const r = c.getBoundingClientRect();
        if (r.left < k.left - 1 || r.right > k.right + 1) out.pipeline.push(`${c.className} isn't whole`);
      }
      if (new Set(cols.map((c) => Math.round(c.getBoundingClientRect().left))).size !== cols.length) out.pipeline.push("the columns aren't side by side");
    } else {
      const lefts = new Set(cols.map((c) => Math.round(c.getBoundingClientRect().left)));
      if (lefts.size !== 1) out.pipeline.push("the lanes aren't stacked");
      const order = [...cols].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((c) => c.className.match(/k-(\w+)/)[1]);
      if (order.join() !== "needs,review,working,queued,done") out.pipeline.push(`lanes in the order ${order.join(", ")}`);
      for (const body of document.querySelectorAll(".kcol-body")) {
        if (body.scrollHeight > body.clientHeight + 1) out.pipeline.push("a lane scrolls on its own");
      }
      const review = document.querySelector(".k-review");
      const cards = [...review.querySelectorAll(".tcard")].filter(shown).length;
      if (cards > 3) out.pipeline.push(`To review shows ${cards} cards before "Show more"`);
      const more = review.querySelector(".kshow");
      if (review.querySelectorAll(".tcard").length > 3 && (!more || !shown(more))) out.pipeline.push(`To review has no "Show N more"`);
    }
  }
  return out;
}

// ---------- the run ----------

async function main() {
  const edge = findEdge();
  if (!edge) {
    console.log("check:ui skipped: Microsoft Edge isn't installed here (set EDGE_PATH to point at it).");
    return 0;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-ui-home-"));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-ui-edge-"));
  fs.mkdirSync(SHOTS, { recursive: true });
  const failures = [];
  const fail = (where, what) => failures.push(`${where}: ${what}`);
  let hub = null;
  let browser = null;
  try {
    hub = await fixtureHub(home);
    browser = await launchEdge(edge, profile);
    const { send, evaluate, press } = browser;
    await send("Page.enable");
    const size = (w, hgt) => send("Emulation.setDeviceMetricsOverride", { width: w, height: hgt, deviceScaleFactor: 1, mobile: false });
    await size(1440, 900);
    await send("Page.navigate", { url: hub.signInUrl() });
    for (let i = 0; i < 60 && !(await evaluate("!!document.querySelector('main')").catch(() => false)); i++) await sleep(250);
    // Team in its "All" scope, so every fixture card is on the board whatever the time of day.
    await evaluate("localStorage.setItem('agenthub.scope', 'all'); localStorage.setItem('agenthub.teamView', 'roster'); location.reload(); true");
    for (let i = 0; i < 60 && !(await evaluate("!!document.querySelector('main')").catch(() => false)); i++) await sleep(250);
    const go = async (hash) => {
      await evaluate(`location.hash = ${JSON.stringify(hash)}`);
      await sleep(700);
    };
    const pages = [["today", "#/"], ["week", "#/week"], ["team", "#/team"], ["review", "#/review"], ["schedule", "#/schedule"], ["usage", "#/usage"],
      ["settings", "#/settings"], ["home", "#/home"], ["agent", "#/agent/fx-quokka"], ["agent-always-on", "#/agent/fx-wombat"]];
    // Team in its two looks: the roster (the default), then the big cards.
    for (const [w, hgt] of SIZES) {
      await size(w, hgt);
      for (const [name, hash] of pages) {
        await go(hash);
        const where = `${name} at ${w}×${hgt}`;
        const expect = name === "team" ? (w >= 1280 ? "columns" : "stacked") : null;
        const r = await evaluate(pageChecks, w === 1280 || w < 1000 ? expect : null);
        for (const [key, label] of [["sideways", "sideways scroll"], ["smallText", "text under 12 px"], ["unnamed", "controls without a name"], ["lowPills", "pills under 4.5:1"],
          ["cutNames", "agent names cut"], ["pipeline", "pipeline"], ["lowText", "text under 4.5:1"]]) {
          if (r[key].length) fail(where, `${label}: ${[...new Set(r[key])].slice(0, 4).join("; ")}${r[key].length > 4 ? ` (+${r[key].length - 4} more)` : ""}`);
        }
        const { data } = await send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(SHOTS, `${name}-${w}x${hgt}.png`), Buffer.from(data, "base64"));
      }
      // P5: the big cards, behind Team's toggle.
      await go("#/team");
      await evaluate("[...document.querySelectorAll('.seg.view button')].find((b) => b.textContent.trim() === 'Big cards').click(), true");
      await sleep(500);
      const r = await evaluate(pageChecks, null);
      for (const key of ["sideways", "smallText", "unnamed", "lowPills", "cutNames", "lowText"]) {
        if (r[key].length) fail(`team big cards at ${w}×${hgt}`, `${key}: ${[...new Set(r[key])].slice(0, 4).join("; ")}`);
      }
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(SHOTS, `team-cards-${w}x${hgt}.png`), Buffer.from(data, "base64"));
      await evaluate("[...document.querySelectorAll('.seg.view button')].find((b) => b.textContent.trim() === 'Roster').click(), true");
      await sleep(300);
    }

    // 0.14.1: Team's toolbar is one row from Copilot's canvas (about 1,213 px wide) up, and New task keeps its name.
    for (const [w, hgt] of [[1213, 800], [1280, 720], [1440, 900]]) {
      await size(w, hgt);
      await go("#/team");
      const bar = await evaluate(() => {
        const items = [...document.querySelectorAll(".tbar-l > *, .tbar .head-r")].filter((el) => el.getClientRects().length);
        const mid = (el) => {
          const r = el.getBoundingClientRect();
          return r.top + r.height / 2;
        };
        const nt = document.querySelector('[data-key="new-task"]');
        return {
          off: items.filter((el) => Math.abs(mid(el) - mid(items[0])) > 4).map((el) => el.className || el.tagName.toLowerCase()),
          name: nt?.getAttribute("aria-label") || nt?.textContent.trim() || "",
        };
      });
      if (bar.off.length) fail(`team toolbar at ${w}×${hgt}`, `not one row: ${bar.off.join(", ")} sits on another row`);
      if (bar.name !== "New task") fail(`team toolbar at ${w}×${hgt}`, `New task is named “${bar.name}”`);
      if (w === 1213) {
        const { data } = await send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(SHOTS, `team-${w}x${hgt}.png`), Buffer.from(data, "base64"));
      }
    }

    // Always on (0.14): pinned at the top, never on the board, and left out of the agent filter. The one that waits on
    // you shows its question on its card with a way to answer it, and still counts in Needs you (the bell) and in
    // "N more need you". Its line opens with a click.
    // The fixture's sidecars count as live for 90 seconds after they last reported, and a busy machine can take longer
    // than that to get here: they report again first.
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 20]) hub.store.touchSidecar(SID(n), { pid: 4242, version: "0.7.0" });
    await size(1440, 900);
    await go("#/team");
    await sleep(1200);
    const ao = await evaluate((pinnedIds, otherId) => {
      const pin = document.querySelector('[data-key="ao:fx-numbat"]');
      const onBoard = [...document.querySelectorAll(".pipeline .tcard")].map((c) => c.dataset.session);
      return {
        pins: document.querySelectorAll(".aon-pin").length,
        first: document.querySelector(".aon-pin")?.dataset.key || "",
        atlasLine: document.querySelector('[data-key="ao:atlas"] .aon-line')?.textContent || "",
        jury: pin?.querySelector(".jury-line")?.textContent || "",
        juryDo: !!pin?.querySelector('.jury-line button[aria-label^="Do it"]'),
        juryOther: [...document.querySelectorAll(".pipeline .tcard")].find((c) => c.dataset.session === otherId)?.querySelector(".jury-line")?.textContent || "",
        question: pin?.querySelector(".aon-line")?.textContent || "",
        pill: pin?.querySelector(".aon-top .pill")?.textContent || "",
        buttons: [...(pin?.querySelectorAll(".tc-actions a, .tc-actions button") || [])].map((b) => b.textContent.trim()),
        onBoard: pinnedIds.filter((id) => onBoard.includes(id)),
        bell: document.querySelector('[data-key="bell"]')?.getAttribute("aria-label") || "",
        more: document.querySelector(".more-needs")?.textContent || "",
        filter: [...document.querySelectorAll('select[aria-label="Filter by agent"] option')].map((o) => o.value),
        other: [...document.querySelectorAll(".k-needs .tcard")].some((c) => c.dataset.session === otherId),
      };
    }, [SID(1), SID(2), SID(10), SID(11)], SID(12));
    if (ao.pins !== 5) fail("always on", `${ao.pins} pinned cards, not 5 (Atlas and 4 always-on agents)`);
    if (ao.first !== "ao:atlas") fail("always on", `the first pinned card is ${ao.first || "missing"}, not Atlas`);
    if (!/^2 wait on you \d+ min$/.test(ao.atlasLine)) fail("always on", `Atlas's line is “${ao.atlasLine}”, not its day`);
    if (!/^Jury 3\/3: Wait for tomorrow/.test(ao.jury) || !ao.juryDo) fail("jury", `the always-on question's jury line is “${ao.jury}”${ao.juryDo ? "" : ", with no Do it"}`);
    if (!/^Jury 2\/3: Ask the bucket's owner first \(Recommended\) · 1 leaves it to you$/.test(ao.juryOther)) fail("jury", `the pipeline card's jury line is “${ao.juryOther}”`);
    if (!/Ship the numbat build/.test(ao.question)) fail("always on", `the card that waits on you shows “${ao.question}”, not its question`);
    if (!/Needs you/.test(ao.pill)) fail("always on", `the card that waits on you says “${ao.pill}”`);
    if (!ao.buttons.some((b) => /^(Answer|Approve|Open|Open in Copilot|Review)$/.test(b))) fail("always on", `the card that waits on you has no way to answer (${ao.buttons.join(", ") || "no buttons"})`);
    if (ao.onBoard.length) fail("always on", `always-on sessions on the pipeline: ${ao.onBoard.join(", ")}`);
    if (!/^2 need you/.test(ao.bell)) fail("always on", `the bell says “${ao.bell}”, not 2 need you`);
    if (!/1 more needs you/.test(ao.more)) fail("always on", `the toolbar says “${ao.more || "nothing"}”, not 1 more needs you`);
    if (ao.filter.some((k) => ["fx-wombat", "fx-numbat", "fx-kiwi", "fx-emu"].includes(k))) fail("always on", "the agent filter lists an always-on agent");
    if (!ao.other) fail("always on", "the agent that isn't always on has no card in Needs you");
    await evaluate("document.querySelector('[data-key=\"ao:fx-wombat\"] .aon-line').click(), true");
    await sleep(400);
    const opened = await evaluate("(() => { const p = document.querySelector('[data-key=\"ao:fx-wombat\"]'); return { exp: p?.querySelector('.aon-line')?.getAttribute('aria-expanded'), more: !!p?.querySelector('.aon-more') }; })()");
    if (opened.exp !== "true" || !opened.more) fail("always on", "a click on an always-on card's line doesn't open it");
    {
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(SHOTS, "team-line-open-1440x900.png"), Buffer.from(data, "base64"));
    }
    await evaluate("document.querySelector('[data-key=\"ao:fx-wombat\"] .aon-line').click(), true");
    await sleep(400);
    if (await evaluate("!!document.querySelector('[data-key=\"ao:fx-wombat\"] .aon-more')")) fail("always on", "a second click doesn't close the line");

    // People's requests (0.17): Today's Needs you from people, in place of "Asks for you". Open ones by priority, five
    // shown; waiting, FYI and done folded with their counts; a muted line of what the feed checked. No count, badge or
    // bell from them: the bell and the title still count only what agents wait on you for.
    await size(1440, 900);
    await go("#/");
    const reqs = () => evaluate(() => {
      const box = document.querySelector(".reqs");
      const cov = box?.querySelector(".reqs-cov");
      return {
        rows: [...(box?.querySelectorAll(".reqs-list:not(.reqs-folded) .req-row") || [])].map((r) => r.querySelector(".req-text")?.textContent.trim() || ""),
        opens: [...(box?.querySelectorAll(".reqs-list:not(.reqs-folded) .req-open") || [])].map((a) => a.getAttribute("href")),
        more: box?.querySelector(".reqs-more")?.textContent.trim() || "",
        toggles: [...(box?.querySelectorAll(".reqs-toggle") || [])].map((b) => `${b.textContent.trim()} ${b.getAttribute("aria-expanded")}`),
        folded: [...(box?.querySelectorAll(".reqs-folded .req-row") || [])].length,
        cov: cov?.textContent.trim() || "",
        covSize: cov ? parseFloat(getComputedStyle(cov).fontSize) : 0,
        bell: document.querySelector('[data-key="bell"]')?.getAttribute("aria-label") || "",
        title: document.title,
        oldBlock: !!document.querySelector(".asks"),
      };
    });
    const rq = await reqs();
    if (rq.rows.length !== 5) fail("requests", `${rq.rows.length} open rows on Today, not 5 before “Show more”`);
    if (!/^Urgent Approve the numbat/.test(rq.rows[0] || "") || !/^Today Confirm the platypus/.test(rq.rows[1] || "")) fail("requests", `open rows out of order: ${rq.rows.slice(0, 3).join(" | ")}`);
    if (!rq.opens.every((href) => /^https:\/\/chat\.example\.test\//.test(href || ""))) fail("requests", "a row has no link to its message");
    if (rq.more !== "Show 1 more") fail("requests", `the more button says “${rq.more}”`);
    if (rq.toggles.join(", ") !== "Waiting · 1 false, FYI · 3 false, Done · 2 false") fail("requests", `folded groups: ${rq.toggles.join(", ") || "none"}`);
    if (rq.folded) fail("requests", "a folded group is open by default");
    if (!/^Teams DMs .+ · group chats .+ · mentions .+\(stale\) · email not checked$/.test(rq.cov)) fail("requests", `the coverage line says “${rq.cov}”`);
    if (rq.covSize > 12.5) fail("requests", "the coverage line isn't muted small text");
    if (!/^2 need you/.test(rq.bell) || rq.title !== "(2) Agent Hub") fail("requests", `people's requests reached the bell or the title (“${rq.bell}”, “${rq.title}”)`);
    if (rq.oldBlock) fail("requests", "the old Asks for you block is still there");
    // Screenshots of each part, in a tall window so nothing is cut.
    const shotOf = async (selector, name) => {
      const clip = await evaluate((sel) => {
        const el = typeof sel === "string" ? document.querySelector(sel) : null;
        if (!el) return null;
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return { x: Math.max(0, r.left - 8), y: Math.max(0, r.top - 8), width: r.width + 16, height: r.height + 16, scale: 1 };
      }, selector);
      if (!clip) return fail("screenshots", `nothing matches ${selector}`);
      await sleep(300);
      const { data } = await send("Page.captureScreenshot", { format: "png", clip });
      fs.writeFileSync(path.join(SHOTS, name), Buffer.from(data, "base64"));
    };
    await size(1440, 1600);
    await go("#/");
    await shotOf(".reqs", "today-requests-1440.png");
    await evaluate("[...document.querySelectorAll('.reqs-toggle')].find((b) => b.textContent.startsWith('FYI')).click(), true");
    await sleep(300);
    const fyi = await reqs();
    if (fyi.folded !== 3 || !fyi.toggles.includes("FYI · 3 true")) fail("requests", `opening FYI shows ${fyi.folded} rows (${fyi.toggles.join(", ")})`);
    await shotOf(".reqs", "today-requests-fyi-1440.png");
    await evaluate("[...document.querySelectorAll('.reqs-toggle')].find((b) => b.textContent.startsWith('FYI')).click(), true");
    await sleep(300);

    // Mark done (0.18): a small check on each row that isn't done, named for the request and reachable by Tab. Enter
    // folds the row into Done at once, with Undo, and focus goes on to the next row's check; a row you marked shows
    // Reopen in Done, which brings it back.
    const checks = await evaluate(() => [...document.querySelectorAll(".reqs-list:not(.reqs-folded) .req-row")].map((r) => {
      const b = r.querySelector(".req-done");
      return b ? `${b.tagName} ${b.tabIndex} ${b.title} | ${b.getAttribute("aria-label")}` : "none";
    }));
    if (checks.length !== 5 || !checks.every((c) => /^BUTTON 0 Mark done \| Mark done: the .+ from .+$/.test(c))) fail("mark done", `the open rows' checks: ${checks.join("; ")}`);
    await evaluate("document.querySelector('.reqs-list:not(.reqs-folded) .req-done').focus(), true");
    await press("Enter");
    await sleep(600);
    const marked = await reqs();
    const after = await evaluate(() => ({
      focus: document.activeElement?.closest(".req-row")?.querySelector(".req-text")?.textContent.trim() || document.activeElement?.className || "body",
      onCheck: document.activeElement?.classList.contains("req-done") || false,
      toast: [...document.querySelectorAll(".toast")].map((t) => t.textContent.trim()).join(" | "),
    }));
    if (!/^Today Confirm the platypus/.test(marked.rows[0] || "") || marked.rows.length !== 5 || marked.more) fail("mark done", `after Enter the open rows are ${marked.rows.slice(0, 2).join(" | ")} (${marked.rows.length}, “${marked.more}”)`);
    if (marked.toggles.join(", ") !== "Waiting · 1 false, FYI · 3 false, Done · 3 false") fail("mark done", `folded groups after marking: ${marked.toggles.join(", ")}`);
    if (!after.onCheck || !/^Today Confirm the platypus/.test(after.focus)) fail("mark done", `focus went to “${after.focus}”, not the next row's check`);
    if (!/Marked done\s*Undo/.test(after.toast)) fail("mark done", `the toast says “${after.toast}”`);
    await evaluate("[...document.querySelectorAll('.reqs-toggle')].find((b) => b.textContent.startsWith('Done')).click(), true");
    await sleep(300);
    const done = await evaluate(() => [...document.querySelectorAll(".reqs-folded .req-row")].map((r) => `${r.querySelector(".req-text")?.textContent.trim()} [${r.querySelector(".req-reopen")?.textContent.trim() || ""}]`));
    if (done.length !== 3 || !/^Approve the numbat.*\[Reopen\]$/.test(done[0]) || done.slice(1).some((d) => /\[Reopen\]$/.test(d))) fail("mark done", `Done shows ${done.join("; ")}`);
    await shotOf(".reqs", "today-requests-marked-1440.png");
    await evaluate("document.querySelector('.reqs-folded .req-reopen').click(), true");
    await sleep(600);
    const reopened = await reqs();
    if (!/^Urgent Approve the numbat/.test(reopened.rows[0] || "") || reopened.more !== "Show 1 more" || !reopened.toggles.includes("Done · 2 true")) {
      fail("mark done", `after Reopen: ${reopened.rows[0]} (“${reopened.more}”, ${reopened.toggles.join(", ")})`);
    }
    // Undo, from the toast, puts it back too, with focus on its check again.
    await evaluate("[...document.querySelectorAll('.reqs-toggle')].find((b) => b.textContent.startsWith('Done')).click(), true");
    await evaluate("document.querySelector('.reqs-list:not(.reqs-folded) .req-done').click(), true");
    await sleep(600);
    await evaluate("[...document.querySelectorAll('.toast-act')].pop()?.click(), true");
    await sleep(600);
    const undone = await reqs();
    const undoFocus = await evaluate("document.activeElement?.closest('.req-row')?.querySelector('.req-text')?.textContent.trim() || 'body'");
    if (!/^Urgent Approve the numbat/.test(undone.rows[0] || "") || !undone.toggles.includes("Done · 2 false")) fail("mark done", `after Undo: ${undone.rows[0]} (${undone.toggles.join(", ")})`);
    if (!/^Urgent Approve the numbat/.test(undoFocus)) fail("mark done", `after Undo focus is on “${undoFocus}”`);
    await go("#/settings");
    await shotOf("section.card:has(.req-path)", "settings-requests-1440.png");
    await go("#/usage");
    if (!(await evaluate("!!document.querySelector('[data-key=\"usage:atlas\"]')"))) fail("usage", "Atlas has no row of its own");
    await shotOf(".usage", "usage-atlas-1440.png");
    await size(1440, 900);
    await go("#/home");
    // After the Undo above, the hub's push (within about a second) puts the request back in the note.
    let note = null;
    for (let i = 0; i < 6; i++) {
      note = await evaluate(() => ({ rows: document.querySelectorAll(".note-asks .req-row").length, more: document.querySelector(".note-asks-more")?.textContent.trim() || "" }));
      if (note.rows === 3 && note.more === "3 more on Today") break;
      await sleep(500);
    }
    if (note.rows !== 3 || note.more !== "3 more on Today") fail("requests", `the morning note shows ${note.rows} requests and “${note.more}”`);

    // Rewording a priority (0.18.1): its text is a button named “Edit …” that Tab reaches right after its check, with a
    // pencil only on hover or focus. Enter opens the editor; Esc cancels and Enter saves, each with focus back on the
    // text. Edit leads its ⋯ menu, and Esc after it gives focus back to ⋯.
    await size(1440, 1200);
    await go("#/");
    const prio = await evaluate(() => {
      const r = document.querySelector(".prios .prio.s-open");
      const t = r?.querySelector(".prio-t");
      if (!r || !t) return null;
      r.scrollIntoView({ block: "center" });
      return { id: r.dataset.id, tag: t.tagName, tab: t.tabIndex, label: t.getAttribute("aria-label"), title: t.title, text: t.textContent.trim(), pen: getComputedStyle(t.querySelector(".prio-pen")).opacity };
    });
    if (!prio) fail("priorities", "no open priority on Today");
    else {
      const rowSel = `.prio[data-id="${prio.id}"]`;
      const focusOn = (sel) => evaluate(`(() => { const a = document.activeElement; return { on: !!a?.matches?.(${JSON.stringify(sel)}), what: a?.getAttribute?.("aria-label") || a?.className || "body", value: a?.value ?? null, text: document.querySelector(${JSON.stringify(`${rowSel} .prio-t`)})?.textContent.trim() || "" }; })()`);
      if (prio.tag !== "BUTTON" || prio.tab !== 0 || prio.label !== `Edit “${prio.text}”` || prio.title !== "Edit") fail("priorities", `its text isn't an Edit button: ${JSON.stringify(prio)}`);
      if (prio.pen !== "0") fail("priorities", `the pencil shows before hover or focus (opacity ${prio.pen})`);
      await evaluate(`document.querySelector(${JSON.stringify(`${rowSel} .pcheck`)}).focus(), true`);
      await press("Tab");
      await sleep(300);
      const onText = await focusOn(`${rowSel} .prio-t:focus-visible`);
      const pen = await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(`${rowSel} .prio-pen`)})).opacity`);
      if (!onText.on || pen !== "1") fail("priorities", `Tab from its check goes to “${onText.what}”, pencil at ${pen}`);
      await press("Enter");
      await sleep(400);
      let s = await focusOn(".prio-input");
      if (!s.on || s.value !== prio.text) fail("priorities", `Enter on the text doesn't open its editor (focus on “${s.what}”)`);
      await press("Escape");
      await sleep(400);
      s = await focusOn(`${rowSel} .prio-t`);
      if (!s.on || s.text !== prio.text) fail("priorities", `Esc leaves focus on “${s.what}” and the text “${s.text}”`);
      const reworded = `${prio.text}, then its notes`;
      await press("Enter");
      await sleep(400);
      await evaluate("document.activeElement.select(), true");
      await send("Input.insertText", { text: reworded });
      await press("Enter");
      for (let i = 0; i < 8; i++) {
        await sleep(400);
        s = await focusOn(`${rowSel} .prio-t`);
        if (s.on && s.text === reworded) break;
      }
      if (!s.on || s.text !== reworded) fail("priorities", `Enter doesn't save the new words with focus on them (focus on “${s.what}”, text “${s.text}”)`);

      // The pencil on hover, as a mouse user sees it, then the menu.
      const clipOf = (sels) => evaluate((list) => {
        const rects = list.map((sel) => document.querySelector(sel)?.getBoundingClientRect()).filter(Boolean);
        if (!rects.length) return null;
        const x = Math.max(0, Math.min(...rects.map((r) => r.left)) - 8);
        const y = Math.max(0, Math.min(...rects.map((r) => r.top)) - 8);
        return { x, y, width: Math.max(...rects.map((r) => r.right)) + 8 - x, height: Math.max(...rects.map((r) => r.bottom)) + 8 - y, scale: 1 };
      }, sels);
      const capture = async (sels, name) => {
        const clip = await clipOf(sels);
        if (!clip) return fail("screenshots", `nothing matches ${sels.join(", ")}`);
        const { data } = await send("Page.captureScreenshot", { format: "png", clip });
        fs.writeFileSync(path.join(SHOTS, name), Buffer.from(data, "base64"));
      };
      await evaluate("document.activeElement?.blur(), true");
      const spot = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(`${rowSel} .prio-t`)}).getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()`);
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y });
      await sleep(400);
      const hoverPen = await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(`${rowSel} .prio-pen`)})).opacity`);
      if (hoverPen !== "1") fail("priorities", `the pencil doesn't show on hover (opacity ${hoverPen})`);
      await capture([".prio-head", ".prios"], "today-priority-edit-1440.png");
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });

      await evaluate(`(() => { const b = document.querySelector(${JSON.stringify(`${rowSel} .more-btn`)}); b.focus(); b.click(); return true; })()`);
      await sleep(400);
      const menu = await evaluate("({ items: [...document.querySelectorAll('.menu .menu-item')].map((b) => b.textContent.trim()), focus: document.activeElement?.textContent.trim() || '' })");
      if (menu.items[0] !== "Edit" || menu.focus !== "Edit") fail("priorities", `its ⋯ menu starts with “${menu.items[0]}”, focus on “${menu.focus}”`);
      await capture([".prio-head", rowSel, ".menu"], "today-priority-menu-1440.png");
      await press("Enter");
      await sleep(400);
      s = await focusOn(".prio-input");
      if (!s.on || s.value !== reworded) fail("priorities", `Edit in its menu doesn't open the editor (focus on “${s.what}”)`);
      await press("Escape");
      await sleep(400);
      s = await focusOn(`${rowSel} .more-btn`);
      if (!s.on) fail("priorities", `Esc after Edit from the menu leaves focus on “${s.what}”, not ⋯`);
      // Saving from there keeps focus on ⋯ through the push that renames it.
      await press("Enter");
      await sleep(400);
      await press("Enter");
      await sleep(400);
      await evaluate("document.activeElement.select(), true");
      const again = `${reworded} today`;
      await send("Input.insertText", { text: again });
      await press("Enter");
      for (let i = 0; i < 8; i++) {
        await sleep(400);
        s = await focusOn(`${rowSel} .more-btn`);
        if (s.on && s.text === again) break;
      }
      if (!s.on || s.text !== again) fail("priorities", `after saving from the menu, focus is on “${s.what}” (text “${s.text}”), not ⋯`);
      // And stays there once the hub's next pushes have come.
      await sleep(1500);
      s = await focusOn(`${rowSel} .more-btn`);
      if (!s.on) fail("priorities", `a push after saving from the menu moved focus to “${s.what}”`);
    }

    // Keyboard: skip link, palette, a dialog and the bell.
    await size(1440, 900);
    await go("#/team");
    const focused = (sel) => evaluate(`!!document.activeElement?.closest(${JSON.stringify(sel)})`);
    const focusName = () => evaluate("document.activeElement === document.body ? 'body' : (document.activeElement.getAttribute('data-key') || document.activeElement.textContent.trim().slice(0, 30))");
    await evaluate("document.activeElement?.blur(), true");
    await press("Tab");
    if (!(await focused(".skip-link"))) fail("keyboard", `the first Tab stop isn't "Skip to content" (it's ${await focusName()})`);
    await press("Enter");
    if (!(await evaluate("document.activeElement?.id === 'main'"))) fail("keyboard", `"Skip to content" doesn't lead to the page (focus is on ${await focusName()})`);

    const trapped = async (label, opener, inside, layer) => {
      await evaluate(`(() => { const b = document.querySelector(${JSON.stringify(opener)}); b.focus(); b.click(); return true; })()`);
      await sleep(400);
      if (!(await focused(inside))) return fail("keyboard", `${label} doesn't take focus (it's on ${await focusName()})`);
      for (let i = 0; i < 8; i++) {
        await press("Tab", { shift: i % 3 === 2 });
        if (!(await focused(layer))) return fail("keyboard", `Tab leaves ${label} (focus went to ${await focusName()})`);
      }
      await press("Escape");
      await sleep(200);
      if (!(await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(opener)})`))) fail("keyboard", `closing ${label} doesn't give focus back (it's on ${await focusName()})`);
    };
    await trapped("the palette", '[data-key="ask"]', ".pal", ".pal-overlay");
    await trapped("the New task dialog", '[data-key="new-task"]', ".modal", ".overlay");
    await trapped("the always-on dialog", ".aon-edit", ".modal", ".overlay");
    await trapped("the bell", '[data-key="bell"]', ".pop", ".layer");
    if (!(await evaluate("document.querySelector('[data-key=\"bell\"]').getAttribute('aria-expanded') === 'false'"))) fail("keyboard", "the bell doesn't say it's closed (aria-expanded)");
    const askName = await evaluate("document.querySelector('[data-key=\"ask\"]').getAttribute('aria-label') || ''");
    if (!/Ask .+ anything .+K/.test(askName)) fail("names", `the Ask button's name is “${askName}”`);

    // Ask Atlas over a dialog: closing it gives focus back inside the dialog.
    await evaluate("(() => { const b = document.querySelector('[data-key=\"new-task\"]'); b.focus(); b.click(); return true; })()");
    await sleep(300);
    await evaluate("document.querySelector('.modal textarea').focus(), true");
    await press("k", { ctrl: true });
    await sleep(300);
    if (!(await focused(".pal"))) fail("keyboard", "Ask Atlas doesn't open over a dialog");
    await press("Escape");
    await sleep(200);
    if (!(await evaluate("document.activeElement === document.querySelector('.modal textarea')"))) fail("keyboard", `closing Ask Atlas over a dialog loses focus (it's on ${await focusName()})`);
    await press("Escape");
    await sleep(200);

    // Always on: marking an agent from its page keeps focus there, on its new row; taking it off brings the button back.
    const until = async (expr) => {
      for (let i = 0; i < 40 && !(await evaluate(expr)); i++) await sleep(150);
      return evaluate(expr);
    };
    await go("#/agent/fx-quokka");
    await evaluate("document.querySelector('.ao-make').focus(), true");
    await press("Enter");
    await until("!!document.querySelector('.ao-row')");
    await sleep(300);
    if (!(await evaluate("!!document.activeElement?.closest('.ao-row')"))) fail("keyboard", `marking an agent always-on loses focus (it's on ${await focusName()})`);
    await evaluate("(() => { const b = document.querySelector('.ao-row .btn'); b.focus(); b.click(); return true; })()");
    await sleep(400);
    await evaluate("[...document.querySelectorAll('.modal .btn')].find((b) => /Take off/.test(b.textContent)).click(), true");
    await until("!!document.querySelector('.ao-make')");
    await sleep(300);
    if (!(await evaluate("!!document.activeElement?.matches('.ao-make')"))) fail("keyboard", `taking an agent off always-on loses focus (it's on ${await focusName()})`);

    // The side panel: Tab reaches the lanes in the order they're shown, Needs you first, and "Show N more" keeps focus.
    // It starts from the last stop before the pipeline (the always-on row sits between the toolbar and the board).
    await size(560, 800);
    await go("#/team");
    await evaluate(`(() => {
      const k = document.querySelector('.kanban');
      const stops = [...document.querySelectorAll('#app a[href], #app button, #app select, #app [tabindex="0"]')]
        .filter((el) => !k.contains(el) && el.getClientRects().length && (el.compareDocumentPosition(k) & Node.DOCUMENT_POSITION_FOLLOWING));
      stops.at(-1).focus();
      return true;
    })()`);
    await press("Tab");
    const lane = await evaluate("document.activeElement?.closest('.kcol')?.className || document.activeElement?.className || ''");
    if (!/k-needs/.test(lane)) fail("keyboard", `in the side panel, Tab into the pipeline goes to “${lane}”, not Needs you`);
    await evaluate("document.querySelector('.k-review .kshow').focus(), true");
    await press("Enter");
    await sleep(300);
    if (!(await evaluate("!!document.activeElement?.matches('.k-review .kshow')"))) fail("keyboard", `"Show N more" loses focus (it's on ${await focusName()})`);
  } finally {
    browser?.close();
    await hub?.close?.();
    await sleep(500);
    for (const dir of [home, profile]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
  console.log(`check:ui: ${SIZES.length} sizes, screenshots in ${path.relative(root, SHOTS)}`);
  if (!failures.length) {
    console.log("check:ui passed");
    return 0;
  }
  console.log(`check:ui found ${failures.length} problem${failures.length === 1 ? "" : "s"}:`);
  for (const f of failures) console.log(`  - ${f}`);
  return 1;
}

process.exitCode = await main();
