# Agent Hub (POC)

A local dashboard that shows your GitHub Copilot app as an **AI team**. Each long-lived unit of work
is an agent with its own tasks, a pipeline shows where every task stands, and a review queue
collects everything that's waiting on you. You can answer questions, approve plans, review results
and send messages without leaving the browser.

Everything runs on `127.0.0.1`. Nothing leaves your machine.

## Pages

- **Your AI team** (the start page) has three parts:
  - A **scope** control: **Today** (agents you prompted today, the default), **This week** (in the
    last 7 days), **Flagged** and **All** (everything active within the cutoff, plus flags). It
    applies to the agent row, the pipeline and the counts. Anything that needs you but falls
    outside the scope shows as a link, such as **1 more needs you**, that opens the review queue.
  - A row of agent cards. Each card shows the agent's icon, a status pill (Working, Needs you,
    Review or Idle), one line on what it's doing now, its tasks today, and a progress bar. For a
    working agent, the line is its active task's title (the curator's title when there is one).
    Hover the line to see the latest raw message.
  - The **task pipeline**, with columns **Queued, Working, Review, Needs you and Done**. A Project
    is one card that sums up its coordinator and sub-sessions. You can filter the pipeline by agent.
    **+ New task** gives a task to an agent or to the orchestrator.
- **Flags:** the flag button on an agent card, a pipeline card, the agent page or a review item
  flags it with one click. Flagged agents and cards show under **Flagged** and stay in view past
  the cutoff. Flags replaced pins in 0.4, and existing pins became flags.
- **Agent page** (click an agent) has three columns:
  - **Profile:** the agent's stats, the MCP servers and repositories it actually used, its limits
    (mode, schedule, auto-approve), the curator's note, and **Stop**, **Edit** and **Open in
    Copilot**.
  - **Current task:** a step timeline with times, "Results so far" tiles (files, PRs, tool calls,
    tokens), the latest message, and a message box with **Steer now** and **Queue**. For a Project,
    the task switcher lists its coordinator (**Project conversation**) and each sub-session.
  - **Activity:** a live feed. **Highlights** hides routine tool calls, and **All** shows them.
- **Review queue** lists everything waiting for you, oldest first for blocking items. It isn't
  scoped. You can filter it to Questions, Plans, Results or PRs. The detail pane depends on the
  item type:
  - **Questions:** pick a choice or type an answer.
  - **Plans:** read the plan, then approve it with one of its actions or send it back with feedback.
  - **Results and PRs:** read the rendered result, then **Mark reviewed**, or **Send back** with
    feedback.
  - **Permission requests:** shown with **Open in Copilot** only.
- **Schedule** lists the runs due in the next 24 hours, later runs, **stalled** automations
  (overdue but not started), and paused ones.
- **Usage** shows tokens per agent per day for the last 7 days.
- **Settings** sets the orchestrator, the curator, the cutoff and the theme, lists hidden and
  flagged items, and shows hub status.
- **Ask anything** (`Ctrl+K` or `⌘K`) searches agents and tasks. **Enter** sends your text to the
  orchestrator ("Atlas") as a message, and shows its reply inline.
- **The bell** lists everything that needs you. A red **Hub offline** banner appears if the hub
  stops.

## How it works

```mermaid
flowchart LR
  subgraph R["Each Copilot session runtime"]
    X["agent-hub sidecar<br/>extension.mjs"]
  end
  X -- "events, pending prompts,<br/>long-poll" --> H["Agent Hub<br/>127.0.0.1:7788"]
  X -. "starts it if down" .-> H
  H -- "SSE" --> B["Dashboard"]
  B -- "messages, answers,<br/>reviews, edits" --> H
  C["Curator agent"] -- "GET context,<br/>PUT overlay" --> H
  H -. "read-only" .-> D["~/.copilot/data.db,<br/>events.jsonl"]
```

- **The sidecar** (`extension/extension.mjs`) is a user-scope Copilot extension, so it loads into
  every session runtime. It does four things:
  - Forwards a small set of session events.
  - Reports the session's open questions, forms and plans from the runtime's UI snapshot.
  - Delivers dashboard messages and answers addressed to its own session.
  - Starts the hub if the hub isn't running.

  From 0.3.1, it also tells the hub which runtime process it belongs to, and exits within about
  10 seconds if that process is gone. From 0.4, it forwards each message's `source` and
  `agentMode`, so the hub can tell your prompts from everything else.
- **The hub** (`hub/server.mjs`) is a dependency-free Node server. It keeps state in SQLite
  (`node:sqlite`), builds the agent and task model (`hub/model.mjs`), streams it to the browser
  over Server-Sent Events, and serves the dashboard.
- **The app's data** fills in what sidecars don't see. The hub reads it read-only from
  `~/.copilot/data.db`: Projects and their child sessions, session automations, workflows and their
  runs, child handoffs, PRs, modes and titles. It also replays each session's `events.jsonl`, and
  reads each log in full once, in the background, to find who prompted the session before the hub
  knew about it (see [Who prompted it](#who-prompted-it)).

## Agents and tasks

An **agent** is a long-lived unit of work:

| Agent | Key | Its tasks |
| --- | --- | --- |
| A Project (or any session that coordinates child sessions) | `project:<coordinator session id>` | its coordinator and child sessions, shown as one card |
| A recurring session automation (unpaused) | `automation:<automation id>` | the runs of its session |
| An app workflow that is enabled or has runs | `workflow:<workflow id>` | the sessions its runs start |
| Everything else | `other` ("Other sessions") | standalone sessions |
| A curated agent | any key the curator picks | the sessions the curator assigns to it |

If an automation's session belongs to a Project, the schedule is attached to the Project instead
of creating a separate agent. The curator's session and general chats are never agents.

Each **task** is one session, one scheduled run, or one dashboard request that hasn't been picked up
yet. Tasks sit in one column, checked in this order:

1. **Needs you:** the session has a pending question, plan approval, form or permission request.
2. **Working:** the session is busy. Progress is its todo list as done out of total.
3. **Review:** it produced a result you haven't reviewed and haven't replied to, within the cutoff.
   A result is a child handoff, a `task_complete` summary, a final message, an error or a failed
   workflow run. A newer run of the same workflow supersedes an older run's result.
4. **Done:** you reviewed it, replied in Copilot, or it finished with nothing to review. Done
   tasks stay for 7 days.
5. **Queued:** scheduled runs due in the next 24 hours from unpaused automations and enabled
   workflows, plus dashboard requests waiting for their session. Stalled schedules aren't queued;
   they show under **Schedule**.

An agent is visible if it's flagged, has anything in Needs you, Working, Review or Queued, or has
had activity within the cutoff (`item_cutoff_days`, default 3). You can hide an agent, but it comes
back if it needs you.

**Precedence:** your overrides win over the curator overlay, which wins over the automatic
baseline. Live signals always win over a curated snapshot. A pending question still puts the task
in **Needs you**, whatever the curator wrote.

### A Project is one card

A Project's coordinator and its sub-sessions show as one pipeline card, `project:<coordinator id>`.
Their own tasks stay in the model (each with `cardId` set to the Project's card) for the agent
page, answers and the review queue.

- **Column:** **Needs you** if the coordinator or any sub-session needs you ("Sub-session needs
  you: …" when it's a sub-session). Otherwise **Working** if any of them is busy, then **Review**
  if the coordinator has a result you haven't reviewed, else **Done**.
- **Line:** what it's doing now: the active sub-session's title, or the coordinator's intent.
- **Progress:** the active session's todos, or sub-sessions finished out of total.
- **Review queue:** sub-session results (handoffs) aren't separate items, because they go to the
  coordinator. Sub-session questions, plans and permissions still are, attributed to the Project.
  The coordinator's own result is the Project's result.

Automations, workflow runs and "Other sessions" keep one card per run or session.

### Scope: Today, This week, Flagged, All

The overview shows one scope at a time. Each one picks agents and pipeline cards:

| Scope | Agents | Cards |
| --- | --- | --- |
| **Today** (default) | you prompted one of their sessions today, in local time | you prompted that card's session today |
| **This week** | the same, over the last 7 days | the same, over the last 7 days |
| **Flagged** | flagged, or with a flagged card | flagged, or belonging to a flagged agent |
| **All** | every visible agent | everything active within the cutoff, plus flagged cards |

For a Project, prompting its coordinator or any of its sessions counts. A dashboard request counts
from the moment you send it. The review queue and the bell aren't scoped. Needs-you items that the
scope leaves out are counted (`moreNeeds`), and the overview links them to the queue.

### Who prompted it

A **prompt** is a `user.message` that you wrote: typed in Copilot, or sent from the dashboard
(Steer, Queue, New task, Send back, Ask anything, a note action or Refresh). These don't count:

- **Messages with a `source`:**
  - `system`: session automations.
  - `autopilot`.
  - `agent-<session id>`: another session, such as a coordinator's kickoff or forward.
  - `agent-coordinator-results`: child results delivered to a coordinator.
  - `agent-workspace-<id>`.
- **Messages the app or autopilot generate:** autopilot continuations, empty messages, and the
  app's automatic resume message, "Continue from where you left off."
- **A launcher's first message:** the first message of a workflow run's session (session type
  `workflow_workspace`), and of a headless CLI run (`client_name: github/cli` in `workspace.yaml`,
  first message in autopilot mode). Later messages in those sessions count.

The live feed and the tail only see recent events. So the hub reads each session's whole
`events.jsonl` once, in the background, to learn its first message and earlier prompts. After that,
new prompts arrive with the session's events. Prompt times are kept in `hub.db`, so the scope
survives restarts.

### Live sessions

A session is **live** only while both of these hold:

- **Its sidecar is in touch.** It has polled or reported within the last 90 seconds, or has a
  long-poll open. Sidecars poll about every 30 seconds.
- **Its runtime is still running.** The hub checks the runtime's process, read-only, and caches
  the result for 5 seconds. It learns the pid from the sidecar (0.3.1 and later) and from the
  runtime's `inuse.<pid>.lock` files in `~/.copilot/session-state/<id>/`. Windows reuses pids, so
  a pid once seen dead stays dead for that session, unless a newer lock file names it again.

The app can unload a session without a shutdown event, and sidecars before 0.3.1 keep running
after their runtime is gone. A session is **not running** when the hub finds its runtime gone, or
when its sidecar went quiet without a shutdown and there's no runtime pid to check. Then:

- A task that was **Working** leaves the Working column, and its agent card stops saying Working.
- A **Needs you** item stays, marked **not running**, and offers only **Open in Copilot**. Prompts
  older than the cutoff are dropped.
- **Review** and **Done** tasks don't change.
- Answers and **Stop** are refused. Messages wait for the session's next run. A sidecar whose
  runtime is gone can't take them, and while a 0.3.1 sidecar serves the session, older sidecars
  can't either.

The app's `is_running` flag in `data.db` doesn't decide liveness, because it's 0 for sessions that
are loaded but idle.

## Run it

Requires Node 22.13 or later (built and tested on Node 26).

```powershell
cd C:\src\agent-hub
npm run install-extension    # copies the sidecar to ~/.copilot/extensions/agent-hub and turns on auto-start
npm start                    # or let a sidecar start it; prints a one-time login link
```

1. Open the `http://127.0.0.1:7788/login?token=…` link once. It sets a cookie for this browser.
   To print the link again, run `npm run url`.
2. New Copilot sessions load the sidecar automatically. Running sessions pick it up when they
   restart or reload extensions.
3. Choose the orchestrator ("Atlas") and the curator in **Settings**, or from the command line:
   ```powershell
   npm run orchestrator -- <session-id>    # answers "Ask anything" and "Let Atlas decide" tasks
   npm run curator -- <session-id>         # receives "Refresh" requests
   node scripts/settings.mjs               # shows the current settings
   ```

To try the sidecar in one session first, run
`node scripts/install-extension.mjs --session <copilot-session-id>`, then reload extensions in that
session.

Environment variables:

| Variable | Default |
| --- | --- |
| `AGENT_HUB_PORT` | `7788` |
| `AGENT_HUB_HOME` | `~/.agent-hub` |
| `COPILOT_HOME` | `~/.copilot` |
| `AGENT_HUB_ITEM_DAYS` | default for `item_cutoff_days` |

### Auto-start

The hub comes back by itself whenever any Copilot session with the sidecar is running.

- **Setup:** `npm run install-extension` writes `~/.agent-hub/launch.json` with the Node path, the
  absolute path of `hub/server.mjs` and the port.
- **Trigger:** when a sidecar can't reach the hub, it starts `node hub/server.mjs` as a hidden
  background process. Output goes to `~/.agent-hub/hub.log`, or `hub.autostart.log` if
  `hub.log` is locked.
- **Who starts it:** only sidecars that have been running for at least 20 seconds start the hub,
  so short-lived helper sessions don't host it.
- **Single instance:** while the hub starts, a lock file (`~/.agent-hub/autostart.lock`) holds the
  starting sidecar's pid. Other sidecars treat it as stale after 10s, or as soon as that process
  exits. The hub also binds its port before it opens its database, so a rare duplicate start exits
  at once without touching `hub.db`.
- **Throttling:** each sidecar starts the hub at most every 20 seconds, and retries 5 seconds after
  an attempt that started nothing.
- **Lifetime:** the Copilot runtime runs each extension in its own Windows job, and stopping the
  extension also stops everything it started. A hub started by a sidecar therefore stops when that
  session's extensions stop (the session ends, `/clear`, or reloading extensions). Another running
  session restarts it within a few seconds.
- **Always-on hub:** run `npm start` in a terminal you keep open. A hub started that way doesn't
  belong to any session.
- **Opting out:** autostart never happens while the kill switch is on. To turn it off, run
  `npm run install-extension -- --no-autostart`. There are no Windows services or scheduled tasks.

The dashboard shows a red **Hub offline** banner while it can't reach the hub, and recovers by
itself.

## Answering from the dashboard

Questions (`ask_user`), plain forms and plan approvals can be answered from the review queue. The
sidecar resolves them through the SDK's `session.rpc.ui.handlePendingUserInput`,
`handlePendingElicitation` and `handlePendingExitPlanMode`.

- **One answer per click:** an answer is sent only when you click for that exact request, and the
  hub accepts one answer per request. Answers expire if they aren't delivered within 10 minutes.
- **Live sessions only:** the session's runtime must be running and its sidecar connected (see
  [Live sessions](#live-sessions)), and the request must still be pending.
- **No faked authority:** answers carry no `decisionContext`, so the runtime decides how much
  authority they have.
- **Some prompts stay in the app.** **Permission requests** and repository trust are the last
  safety gate, so the dashboard never answers them; it only offers **Open in Copilot**
  (`ghapp://sessions/<id>`). The same applies to URL-mode or MCP-server forms.
- **No auto-answer handlers:** the sidecar registers no permission or user-input handlers, so
  nothing answers on your behalf automatically.

## Curator API (for the always-on agent)

The curator is a scheduled Copilot session that improves the automatic view. It names and describes
agents, picks icons and colours, groups sessions, writes a short note with a suggested next step,
renames tasks and hides noise. It reads one endpoint and writes one. It never messages other
sessions.

Every endpoint lives on the hub at `http://127.0.0.1:<port>`.

- **Port:** the `port` field in `~/.agent-hub/hub.json` (default 7788).
- **Authentication:** send `Authorization: Bearer <token>`, where the token is
  `~/.agent-hub/token` with whitespace trimmed.
- **Request format:** `PUT` and `POST` need `Content-Type: application/json`. The `Host` header
  must be `127.0.0.1:<port>` or `localhost:<port>`, which normal clients send. If you send an
  `Origin` header, it must be the hub's own origin. Scripts usually send none.
- **Errors:** responses look like `{ "error": "<message>" }`. Validation messages name the exact
  field, for example `agents[0].icon must be one of …`.

```powershell
# PowerShell, as the curator would run it
$hub  = Get-Content "$HOME\.agent-hub\hub.json" | ConvertFrom-Json
$base = "http://127.0.0.1:$($hub.port)"
$auth = @{ Authorization = "Bearer " + (Get-Content "$HOME\.agent-hub\token" -Raw).Trim() }
$ctx  = Invoke-RestMethod "$base/api/curator/context" -Headers $auth
$body = @{ generated_at = (Get-Date).ToUniversalTime().ToString("o"); agents = @(); tasks = @() } | ConvertTo-Json -Depth 10
Invoke-RestMethod "$base/api/curator/overlay" -Method Put -Headers $auth -ContentType "application/json" -Body $body
```

### `GET /api/curator/context`

Returns a compact snapshot for an LLM. Fields are snake_case, and timestamps are ISO 8601 UTC.

```jsonc
{
  "generated_at": "2026-11-24T00:10:00.000Z",
  "hub": { "version": "0.4.0", "item_cutoff_days": 3 },
  "curator": { "curator_session_id": "…", "overlay_generated_at": "…" | null, "overlay_received_at": "…" | null },
  "orchestrator_session_id": "…" | null,
  "allowed": {
    "icons": ["briefcase", "chart", "megaphone", "building", "people", "scale", "code", "bug", "sparkle", "robot", "book",
              "shield", "calendar", "mail", "search", "rocket", "flask", "database", "clock", "repeat", "chat", "globe"],
    "colors": ["green", "purple", "orange", "slate", "blue", "yellow", "pink", "teal", "red", "indigo"],
    "note_action_types": ["message", "open_task", "open_url", "dismiss"]
  },
  "agents": [{
    "key": "project:6f1c2b9e-…",            // stable id; reuse it to overlay this agent
    "kind": "project" | "automation" | "workflow" | "other" | "curated",
    "source": "baseline" | "curator",
    "name": "Group progress dashboard",      // what the page shows now (after overrides)
    "auto_name": "…",                        // the name before the user's override
    "description": "…", "icon": "briefcase", "color": "indigo",
    "status": "needs" | "working" | "review" | "idle",
    "now_line": "Drafting the release notes",
    "visible": true, "hidden": false, "flagged": false,      // "flagged" replaced "pinned" in 0.4
    "prompted_at": "…" | null,               // when the user last prompted one of its sessions (see Who prompted it)
    "session_ids": ["…"], "target_session_id": "…" | null,   // target = the session that takes new tasks
    "tasks_today": 1, "tasks_week": 4, "done_pct": 75 | null,
    "counts": { "queued": 0, "working": 1, "review": 0, "needs": 0, "done": 2 },
    "schedules": [{ "name": "…", "text": "Daily at 9:00 AM", "next_run_at": "…" | null, "last_run_at": "…" | null, "stalled": false }],
    "tools": [{ "name": "kusto", "kind": "mcp" | "repo", "count": 12 }],
    "note": { "text": "…", "actions": [ … ] } | null,          // the note currently shown (null once dismissed)
    "user_overrides": { "name": null, "description": null, "icon": null, "color": null }   // user's edits always win
  }],
  "tasks": [{                                 // session tasks only (a Project's coordinator and sub-sessions too), newest first, at most 200
    "id": "<session id>", "agent_key": "…", "title": "…", "one_liner": "…",
    "column": "needs" | "working" | "review" | "done",
    "state": "working" | "needs_input" | "idle" | "done" | "error" | "offline",
    "needs": [{ "kind": "question" | "plan" | "elicitation" | "permission", "text": "…" }],
    "result": { "kind": "handoff" | "task_complete" | "message" | "error", "preview": "…", "prs": ["https://…"] } | null,
    "last_event_at": "…", "prompted_at": "…" | null, "hidden": false, "flagged": false
  }],
  "sessions": [{                              // newest first, at most 150
    "id": "…", "title": "…", "agent_key": "…" | null, "type": "<the app's session type, e.g. project, agent, workflow, cli_session>" | null,
    "state": "…", "waiting_for": "question" | "plan" | "elicitation" | "permission" | null, "question": "…" | null,
    "intent": "…" | null, "latest_summary": "…" | null,
    "todos": { "done": 3, "total": 5, "in_progress": ["…"], "blocked": [] } | null,
    "last_event_at": "…", "prompted_at": "…" | null, "repo": "…" | null, "branch": "…" | null, "cwd": "…" | null,
    "live": true,                             // sidecar in touch and runtime running
    "running": true | false | null            // false once its runtime is gone (see Live sessions); null when unknown
  }]
}
```

### `PUT /api/curator/overlay`

This replaces the whole overlay; anything you leave out is dropped. Send the full picture each run.
The body limit is 1 MB.

```jsonc
{
  "generated_at": "2026-11-24T00:10:00Z",   // optional ISO 8601; defaults to now
  "agents": [{                              // optional, at most 50
    "key": "project:6f1c2b9e-…",            // required, unique; matches ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$
    "name": "Agent Hub",                    // optional, ≤ 80 chars
    "description": "Builds the local AI-team dashboard",  // optional, ≤ 300 chars: the one-line role
    "icon": "rocket",                       // optional, one of allowed.icons
    "color": "blue",                        // optional, one of allowed.colors
    "note": {                               // optional; null or omitted = no note
      "text": "v0.3 is ready to review. Approve the screenshots?",   // required, ≤ 600 chars
      "actions": [                          // optional, at most 3; the first is the black primary button
        { "label": "Review it", "type": "open_task", "task_id": "<task id>" },
        { "label": "Ask for a demo", "type": "message", "text": "Walk me through v0.3", "session_id": "<optional>" },
        { "label": "Docs", "type": "open_url", "url": "https://… or ghapp://…" },
        { "label": "Not now", "type": "dismiss" }
      ]
    },
    "session_ids": ["…"],                   // optional, ≤ 100: assign these sessions to this agent
    "target_session_id": "…",               // optional: the session that receives New task requests for this agent
    "hidden": false,                        // optional: hide noise (agents still reappear if they need the user)
    "priority": 1                           // optional number: lower sorts first, before status ordering
  }],
  "tasks": [{                               // optional, at most 300
    "id": "<session id>",                   // required; task ids are session ids (see context.tasks[].id)
    "title": "Error-code PR (A1+A4)",       // optional, ≤ 120 chars
    "one_liner": "Stacked on the A3 PR; retarget to master after A3 merges",   // optional, ≤ 300 chars
    "hidden": false                         // optional
  }]
}
```

The response is
`{ "ok": true, "generated_at", "received_at", "agents": <count>, "tasks": <count>, "unknown_session_ids": [], "unknown_task_ids": [] }`.
The two `unknown_*` lists name ids the hub doesn't currently know. They're kept, but have no effect
until those ids appear.

**How each field takes effect:**

- **Agent keys:**
  - **A baseline key** (`project:…`, `automation:…`, `workflow:…` or `other`) restyles that agent.
    `session_ids` adds more sessions to it.
  - **Any other key** creates a curated agent. It claims the listed sessions, which leave their
    baseline agent. Give it a `target_session_id` so **New task** has somewhere to go.
- **Notes:** a note shows on the agent page until the user acts on it or dismisses it. A dismissed
  note stays hidden while you keep sending the same `text`, so only change the text when you have
  something new to say.
  - `message` actions send their `text` as the user, after the user confirms it in the browser. It
    goes to `session_id`, else the agent's target session, else the orchestrator.
  - `open_task` and `open_url` only navigate.
- **User edits:** the user's name, description, icon and colour edits, flags and hides always win
  (see `user_overrides`).
- **Live state:** live state always wins. A curated `hidden` can't hide an agent that needs the
  user.

### `POST /api/curator/refresh`

The dashboard's **Refresh** button calls this. It queues one ordinary user message,
`Refresh the Agent Hub agents and tasks (requested from the dashboard).`, to `curator_session_id`.
The message is deduplicated for 15 minutes. The response is
`{ "ok": true, "deduplicated": bool, "message": {…} }`, or `409` when no curator is set. The hub
never sends this by itself.

### Settings: `GET /api/settings` and `PUT /api/settings`

```jsonc
{ "curator_session_id": "…" | null, "orchestrator_session_id": "…" | null, "orchestrator_name": "Atlas", "item_cutoff_days": 3 }
```

- **Partial updates:** `PUT` accepts any subset of these fields.
- **Clearing values:** `null` clears a session id, or resets the name or cutoff to its default.
- **Cutoff range:** `item_cutoff_days` must be from 0.25 to 90.
- **Command line:** `npm run curator -- <id>` and `npm run orchestrator -- <id>` do the same.
- **Removed endpoint:** `PUT /api/items` (0.2) returns `410 Gone`.

## Dashboard API

The browser uses these with its cookie. Scripts can use the bearer token instead.

**State and sessions**

| Endpoint | What it does |
| --- | --- |
| `GET /api/state`, `GET /api/stream` (SSE `state` event) | The whole page model: `{ hub, settings, orchestrator, curator, sessions, model: { agents, tasks, review, scopes, schedule, usage, counts } }`. `scopes.today`, `week`, `flagged` and `all` each list `agents` (keys), `tasks` (card ids) and `moreNeeds`. |
| `POST /api/sessions/{id}/messages` `{ text, mode: "immediate" \| "enqueue" }` | **Steer now** or **Queue** |
| `POST /api/sessions/{id}/abort` | **Stop** the current turn (live sessions only) |
| `POST /api/open-in-copilot` `{ session_id }` | **Open in Copilot**: the hub opens `ghapp://sessions/<id>` with the OS handler for the scheme. `400` unless `session_id` is a UUID, `404` unless the hub knows the session, `502` if the handler couldn't be started. |
| `POST /api/messages/{id}/cancel` | Cancel a queued message |

**Agents**

| Endpoint | What it does |
| --- | --- |
| `GET /api/agents/{key}`, `GET /api/agents/{key}/activity` | Agent detail and its activity feed |
| `POST /api/agents/{key}/override` `{ name?, description?, icon?, color?, flagged?, hidden?, reset? }` | Your edits. `null` or `""` clears a field, and `reset: true` clears all of them. `pinned` is still accepted as the old name of `flagged`. |
| `POST /api/agents/{key}/note` `{ action: <index> \| "dismiss" }` | Run a note's `message` action, or dismiss the note |

**Tasks and review**

| Endpoint | What it does |
| --- | --- |
| `POST /api/tasks` `{ text, agent_key: <key> \| "orchestrator" \| null, repo? }` | **New task**. It goes to the agent's target session, or to the orchestrator. |
| `GET /api/tasks/{id}` | Task detail: steps, results, pending prompts and activity |
| `POST /api/tasks/{id}/review` `{ action: "reviewed" \| "reopen" \| "hide" \| "unhide" \| "rename", title? }` | Review actions |
| `POST /api/tasks/{id}/flag` `{ flagged }` | Flag or unflag a pipeline card (a Project's card is `project:<coordinator id>`) |
| `POST /api/tasks/{id}/send-back` `{ feedback }` | Queues "Changes requested…" with your feedback, and marks the task reviewed |
| `POST /api/review/mark-all` `{ types? }` | Marks results and PRs reviewed (never questions or plans) |

**Answers and the orchestrator**

| Endpoint | What it does |
| --- | --- |
| `POST /api/answers` `{ session_id, request_id, kind, response }` | Answers a pending prompt (shapes below). Permissions get `403`, and sessions that aren't running get `409`. |
| `POST /api/orchestrator/ask` `{ text }` | **Ask anything**. The reply appears in `state.orchestrator.ask.reply`. |

The `response` shape depends on `kind`:

| `kind` | `response` |
| --- | --- |
| `question` | `{ answer }` |
| `plan` | `{ approved, selectedAction?, feedback? }`. `feedback` is required when `approved` is false. |
| `elicitation` | `{ action: "accept" \| "decline" \| "cancel", content? }` |

## Stop, disable, uninstall

| Goal | Command |
| --- | --- |
| Stop the hub | `Ctrl+C`, or stop the process in `~/.agent-hub/hub.json`. With auto-start on, a sidecar restarts it within about a minute. |
| Kill switch for all sidecars | `npm run disable` creates `~/.agent-hub/disabled`. Within about 15s, sidecars stop reporting, delivering and auto-starting. `npm run enable` turns them back on. |
| Turn off auto-start only | `npm run install-extension -- --no-autostart` |
| Uninstall the sidecar | `npm run uninstall-extension` (also removes `launch.json`), or `Remove-Item -Recurse -Force "$HOME\.copilot\extensions\agent-hub"` |
| Remove all hub data | Delete `~/.agent-hub`. This removes the token, `hub.db`, overrides, curator data and logs. |

## Safety model

- **Local only:** the hub listens on `127.0.0.1`. Every API call needs the per-install secret in
  `~/.agent-hub/token`. Sidecars and scripts send it as a bearer token. The browser holds it in a
  `SameSite=Strict`, `HttpOnly` cookie.
- **Request checks:**
  - The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>`, which blocks DNS rebinding.
  - Browser writes must carry a matching `Origin` and `Content-Type: application/json`.
  - The hub sends no CORS headers, and the page has a strict CSP: no inline script or style, and no
    external origins.
- **No automatic answers:** the sidecar registers no permission or user-input handlers and no
  tools. Dashboard answers are explicit, one per request, for live sessions only, with no
  `decisionContext`. Permission requests and repository trust are never answered from the
  dashboard.
- **Messages only on your request:** `session.send()` runs only for a message you sent from the
  dashboard to that exact session. That covers **Steer now**, **Queue**, **New task**, **Send
  back**, **Ask anything**, a confirmed note action, and **Refresh** for the curator. Each message
  is delivered at most once and never retried automatically. The hub never messages a session by
  itself.
- **Read-only app data:** the hub opens the app's `data.db` and session logs read-only, and never
  reads account credentials.
- **Contained auto-start:** auto-start only runs the `server.mjs` recorded at install time (an
  absolute path that must end in `server.mjs`). It respects the kill switch, uses a lock, and is
  throttled.
- **Contained app links:** **Open in Copilot** only ever launches `ghapp://sessions/<id>`, which
  the hub builds itself from a session id it knows. On Windows it runs
  `rundll32.exe url.dll,FileProtocolHandler <link>` without a shell, like `Start-Process` would.

## Develop

```powershell
npm test        # reducer, model, prompts and scopes, Project cards, auth/Origin/Host checks, outbox, liveness, flags, answers, review, curator API
```

| Path | Purpose |
| --- | --- |
| `extension/extension.mjs` | The sidecar, a single self-contained file |
| `hub/server.mjs` | HTTP API, SSE, session views, answers and the curator API |
| `hub/model.mjs` | Pure agent, task, review, schedule and usage builder |
| `hub/reducer.mjs` | Pure event-to-session-state reducer |
| `hub/store.mjs` | SQLite state, activity, outbox, reviews, settings and overrides |
| `hub/appdb.mjs` | Read-only enrichment from the app's `data.db` |
| `hub/tail.mjs` | Incremental `events.jsonl` reader |
| `hub/public/` | The dashboard: plain HTML, CSS and JavaScript, no build step |

## Known gaps

- **An auto-started hub restarts when its host session's extensions stop.** The dashboard shows
  **Hub offline** for a few seconds until another session's sidecar starts it again. Nothing is
  lost: state lives in `hub.db`, and the page reconnects by itself. To avoid this, run `npm start`
  in a terminal you keep open.
- **Delivery needs a running session.** A message, task or curator **Refresh** to a session that
  isn't running waits until it runs again with the sidecar, or expires after 24 hours.
- **The orchestrator and curator are just sessions.** "Ask anything" replies come from whatever
  session you set as orchestrator. The curator only updates when its schedule runs, or when you
  press **Refresh**.
- **Usage and step times start with 0.3.** Tokens per day and todo timestamps are recorded as
  events arrive, so history from before the upgrade is sparse.
- **Status for "log only" sessions is approximate.** Idle is inferred from silence and questions
  from an unfinished `ask_user` call, because neither is written to `events.jsonl`. Sessions
  without a live sidecar can't be answered from the dashboard.
- **"Not running" is detected, not reported.** The app doesn't always send a shutdown event, so
  the hub notices a stopped session from its runtime process within seconds. A session with neither
  a lock file nor a 0.3.1 sidecar is judged by its sidecar's 90-second heartbeat alone.
- **Old sidecars outlive their sessions.** Sidecars before 0.3.1 keep running and polling after
  their session is unloaded, until the app restarts. The hub ignores them once their runtime is
  gone.
- **The backfill relies on internal app files.** `data.db` and `events.jsonl` are undocumented and
  can change between app versions. The hub tolerates missing tables and columns.
- **"Who prompted it" is inferred from message metadata.** It relies on the runtime's `source`
  field and a few known patterns (see [Who prompted it](#who-prompted-it)). Answering a question or
  approving a plan isn't a prompt. A typed first message in an interactive CLI session started in
  autopilot mode looks like a headless run's kickoff, so it doesn't count. General chats still
  aren't agents, so they never show in a scope.
- **Right after an upgrade, the scopes fill in over a minute or so.** The one-time scan reads every
  session log in view, and a very large log (hundreds of MB) takes a few seconds.
- **"Steer now" is best effort.** It lands after any running tool call, and joins the queue if the
  turn ends first. If a sidecar dies mid-delivery, the message shows as *unconfirmed*; resend it
  yourself.
- **"Open in Copilot" relies on the app's link.** The app's browser canvas doesn't pass
  `ghapp://` links to Windows, so the button asks the hub to open the app's
  `ghapp://sessions/<id>` deep link with the OS handler. That works only where the Copilot app
  registered the `ghapp` scheme. If the hub can't open it, the page falls back to following the
  link itself.
- **Single local user.** There's one shared token per install, and cookies on `127.0.0.1` are
  shared across ports.
