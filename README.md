# Agent Hub (POC)

A local dashboard for your GitHub Copilot app sessions. It opens on a **Working on** list of the
things you're doing. Agents are the detail underneath, and you can message any of them from the
browser.

- **Working on** (the start page) shows one row per item of work:
  - **Needs you:** items where an agent is waiting on you, with the exact question and how long it
    has waited.
  - **Working on:** active items.
  - **Done recently:** finished items, collapsed by default.
  - **Hidden:** items you or the curator hid.
- **Each row** shows a status dot, the title, one line about what's happening, the question if one
  is waiting, progress (x/y) and the time since the last update. Hover a row to see the agents
  behind it (live or log only, mode, model, tokens, context, branch, session ID). Click a row to
  expand it into its breakdown, a message box (**Steer now**, **Queue**, **Stop**), the activity
  feed, and **Pin / Rename / Mark done / Hide**.
- **All agents** (the second tab) shows every session as a card with full detail.

Everything runs on `127.0.0.1`. Nothing leaves your machine.

## How it works

```mermaid
flowchart LR
  subgraph R["Each Copilot session runtime"]
    X["agent-hub sidecar<br/>extension.mjs"]
  end
  X -- "events, long-poll" --> H["Agent Hub<br/>127.0.0.1:7788"]
  H -- "SSE" --> B["Dashboard"]
  B -- "message, stop, overrides" --> H
  C["Curator agent<br/>(scheduled session)"] -- "GET context, PUT items" --> H
  H -. "read-only" .-> D["~/.copilot/data.db and<br/>session-state/*/events.jsonl"]
```

- **The sidecar** (`extension/extension.mjs`) is a user-scope Copilot extension, so it loads into
  every session runtime. It forwards a small set of session events, and delivers dashboard
  messages addressed to its own session with `session.send()`.
- **The hub** (`hub/server.mjs`) is a dependency-free Node server. It keeps state in SQLite
  (`node:sqlite`), streams updates to the browser over Server-Sent Events, and serves the
  dashboard.
- **Backfill.** Sessions without the sidecar still appear, marked "log only". The hub reads
  titles, Project grouping, mode, model and token totals from the app's database, and replays each
  session's `events.jsonl` log. Both are opened read-only.

### Where items come from

Items are built in three layers. Later layers win.

1. **Baseline, automatic and instant** (`hub/items.mjs`):
   - **One item per Project:** a persistent Project coordinator, or any session that coordinates
     child sessions. Its breakdown is the child sessions, each with its status and todo progress.
     Progress is the number of children done out of all children.
   - **One item per standalone session:** a session not under a Project. Its breakdown is the
     session's todos, and progress is todos done out of the total.
   - **Cutoff:** items with no activity for `item_cutoff_days` (default 3) are left out. Finished
     items appear only under **Done recently**. For now, each breakdown line maps to a single
     agent.
2. **Curator overlay:** written by an always-on agent through `PUT /api/items` (contract below). A
   curated item claims its `session_ids`, and claimed sessions no longer produce baseline items.
   This lets the curator merge sessions, rename items, add a next step for you, and hide noise.
   Sessions the curator hasn't seen yet still show up through the baseline.
3. **Your overrides:** pin, hide, rename and mark done, saved per item key in the hub's database.
   They survive every curator refresh.

Live signals beat the curator's snapshot: a pending question or an error in any member session
always puts the item under **Needs you**.

## Run it

Requires Node 22.13 or later (built and tested on Node 26).

```powershell
cd C:\src\agent-hub
npm start                    # starts the hub and prints a one-time login link
npm run install-extension    # copies the sidecar to ~/.copilot/extensions/agent-hub
```

1. Open the printed `http://127.0.0.1:7788/login?token=…` link once. It sets a cookie for this
   browser. To print the link again, run `npm run url`.
2. New Copilot sessions load the sidecar automatically. Running sessions pick it up when they
   restart or reload extensions.
3. Optional: point the hub at a curator session with `npm run curator -- <session-id>`.

To test on one session before installing for all of them, run
`node scripts/install-extension.mjs --session <copilot-session-id>`, then reload extensions in that
session.

Environment variables: `AGENT_HUB_PORT` (default `7788`), `AGENT_HUB_HOME` (default `~/.agent-hub`),
`COPILOT_HOME` (default `~/.copilot`) and `AGENT_HUB_ITEM_DAYS` (the default for
`item_cutoff_days`).

## Curator API (for the always-on agent)

Every endpoint lives on the hub at `http://127.0.0.1:<port>`.

- **Port:** the `port` field in `~/.agent-hub/hub.json`.
- **Authentication:** every call needs `Authorization: Bearer <token>`, where the token is the
  contents of `~/.agent-hub/token` with whitespace trimmed.
- **Request rules:** `PUT` and `POST` requests need `Content-Type: application/json`. The `Host`
  header must be `127.0.0.1:<port>` or `localhost:<port>`, which any normal client sends. If you
  send an `Origin` header, it must be the hub's own origin. Scripts usually send none.
- **Errors:** errors return `{ "error": "<message>" }` with a 4xx or 5xx status. Validation messages
  name the exact field, for example `items[2].title is required`.

```powershell
# PowerShell, as a curator agent would run it
$hub   = Get-Content "$HOME\.agent-hub\hub.json" | ConvertFrom-Json
$base  = "http://127.0.0.1:$($hub.port)"
$auth  = @{ Authorization = "Bearer " + (Get-Content "$HOME\.agent-hub\token" -Raw).Trim() }
$ctx   = Invoke-RestMethod "$base/api/curator/context" -Headers $auth
$body  = @{ generated_at = (Get-Date).ToUniversalTime().ToString("o"); items = @( <# your items #> ) } | ConvertTo-Json -Depth 8
Invoke-RestMethod "$base/api/items" -Method Put -Headers $auth -ContentType "application/json" -Body $body
```

### `GET /api/curator/context`

This returns a compact snapshot meant for an LLM. It covers non-archived sessions that are
running or were active within `max(item_cutoff_days, 1)` days, at most 150, newest first, plus the
item list as it looks right now.

```jsonc
{
  "generated_at": "2026-11-21T06:48:20.612Z",
  "hub": { "version": "0.2.0", "item_cutoff_days": 3 },
  "curator": {
    "curator_session_id": "…" | null,
    "overlay_generated_at": "…" | null,   // generated_at of your last PUT
    "overlay_received_at": "…" | null     // when the hub accepted it
  },
  "projects": [
    { "id": "<coordinator session id>", "title": "Group progress dashboard",
      "session_ids": ["<child id>", "<coordinator id>"], "last_event_at": "…" }
  ],
  "sessions": [
    {
      "id": "2d8e4a71-…",
      "title": "Release notes POC",
      "project_id": "6f1c2b9e-…" | null,       // coordinator's session id; a coordinator points to itself
      "project_title": "Group progress dashboard" | null,
      "is_coordinator": false,
      "state": "needs_input" | "error" | "done" | "working" | "idle" | "offline",
      "waiting_for": "permission" | "question" | "plan" | "elicitation" | null,
      "question": "the exact pending question or permission" | null,
      "intent": "what the agent says it is doing" | null,
      "latest_summary": "task-complete summary, else last assistant message (≤ 400 chars)" | null,
      "todos": { "done": 14, "total": 16, "in_progress": ["…"], "blocked": ["…"] } | null,
      "last_event_at": "…",
      "repo": "agent-hub" | null, "branch": "main" | null, "cwd": "C:\\src\\agent-hub" | null,
      "live": true                              // sidecar connected right now
    }
  ],
  "items": [
    {
      "key": "project:6f1c2b9e-…",             // reuse keys to keep the user's pins and renames
      "source": "baseline" | "curator",
      "title": "what the user sees (their rename wins)",
      "auto_title": "title before the user's rename",
      "summary": "…" | null,
      "next_step": "…" | null,
      "status": "needs_you" | "error" | "working" | "blocked" | "idle" | "done" | "hidden",
      "section": "needs" | "active" | "done" | "hidden",
      "priority": 1 | null,
      "session_ids": ["…"],
      "breakdown": [ { "text": "…", "status": "…", "session_id": "…" | null } ],
      "overrides": { "pinned": false, "hidden": false, "done": false, "title": null }
    }
  ]
}
```

Baseline item keys are `project:<coordinator session id>` and `session:<session id>`.

### `PUT /api/items`

This replaces the whole curator overlay atomically. Send every item you want curated on each call.
`{"items": []}` clears the overlay and returns to the baseline.

```jsonc
{
  "generated_at": "2026-11-21T07:00:00Z",       // optional ISO 8601; defaults to now
  "items": [                                    // at most 200
    {
      "key": "backend-launch",                  // required, unique, ^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$
      "title": "Backend launch",                // required, ≤ 200 chars
      "summary": "API done; DB choice pending", // optional, ≤ 1000 chars (the row's one-liner)
      "next_step": "Answer the DB question",    // optional, ≤ 500 chars (shown when expanded)
      "status": "working",                      // optional: needs_you | working | idle | blocked | done | hidden
      "priority": 1,                            // optional number; lower sorts first
      "session_ids": ["<id>", "<id>"],          // optional, ≤ 50; these sessions are claimed by this item
      "breakdown": [                            // optional, ≤ 50 lines
        { "text": "Write the API", "status": "done", "session_id": "<id>" },
        { "text": "Pick a database", "status": "in_progress" }
      ]
    }
  ]
}
```

The response is `200 { "ok": true, "generated_at": "…", "received_at": "…", "items": 1, "unknown_session_ids": [] }`.
`unknown_session_ids` lists IDs the hub doesn't currently see. These are warnings; the overlay is
still saved.

How the hub reads a curated item:

| Field | Meaning |
| --- | --- |
| `session_ids` | Merges those sessions into this item and removes their baseline items. The first ID that exists is the default message target. An item with no sessions is a plain note. |
| `key` | Reusing a baseline key, such as `project:<id>`, replaces that baseline item. Keep keys stable between refreshes, because the user's pins, renames, done marks and hides are stored by key. |
| `status` | Used when no member session is live. A pending question or error in any member always makes it `needs_you` or `error`, and a working member makes it `working`. `hidden` hides noise unless it needs the user. `done` moves it to Done recently. |
| Breakdown `status` | Free text up to 30 chars. The UI colours `done`, `in_progress`, `pending`, `blocked`, `working`, `idle`, `error` and `needs_you`. A line with a `session_id` switches to that session's live status while it is working, waiting or failing. |
| `summary` | Shown as the row's one-liner. If it's empty, the hub uses the live intent or last message of the member sessions. |
| Progress | Breakdown lines with status `done` out of all lines. With no breakdown, it is member sessions done out of the total, or the todos of a single member session. |

### `POST /api/curator/refresh`

The dashboard's **Refresh** button calls this. It queues one normal user message,
`Refresh the Agent Hub item list (requested from the dashboard).`, to `curator_session_id` in
enqueue mode, using the same outbox and safety rules as any dashboard message. The hub never
messages a session on its own.

- `201 { ok, deduplicated: false, message }`: the message was queued.
- `200 { ok, deduplicated: true, message }`: an identical refresh from the last 15 minutes is still
  in flight, so no new message was queued.
- `409`: no curator is configured.

### Settings: `GET /api/settings` and `PUT /api/settings`

```jsonc
// PUT body: send either field or both. null clears a value (back to the default).
{ "curator_session_id": "<copilot session id>" | null, "item_cutoff_days": 3 }
// The response for both GET and PUT is the effective settings:
{ "curator_session_id": "…" | null, "item_cutoff_days": 3 }
```

`item_cutoff_days` accepts 0.25 to 90. There are three ways to set the curator:
- `npm run curator -- <session-id>` (`npm run curator -- --clear` removes it)
- `PUT /api/settings`
- from the curator session itself, by calling the endpoint with its own session ID

### Dashboard-only endpoints

The browser uses these with its cookie, and scripts can use them with the bearer token:

- `GET /api/items` returns `{ items, curator, settings }` in the dashboard's camelCase shape.
- `POST /api/items/{key}/override` takes `{ "pinned"?: bool, "hidden"?: bool, "done"?: bool, "title"?: string | null }`.
  A missing field is left as it is, and a `title` of `null` or `""` restores the generated title.
  `{ "reset": true }` clears all overrides for the item.
- `POST /api/sessions/{id}/messages` takes `{ "text", "mode": "immediate" | "enqueue" }`.
  `POST /api/sessions/{id}/abort` stops the current turn, and
  `POST /api/messages/{id}/cancel` cancels a queued message.

## Stop, disable, uninstall

| Goal | Command |
| --- | --- |
| Stop the hub | `Ctrl+C` in its terminal. Sidecars back off quietly and reconnect when it's back. |
| Kill switch for all sidecars | `npm run disable`, which creates `~/.agent-hub/disabled`. Sidecars go inert within about 15s, with no reporting and no message delivery. `npm run enable` turns them back on. |
| Uninstall the sidecar | `npm run uninstall-extension`, or the one-liner `Remove-Item -Recurse -Force "$HOME\.copilot\extensions\agent-hub"`. |
| Remove all hub data | Delete `~/.agent-hub`. This removes the token, `hub.db`, overrides, curator data and logs. |

## Safety model

- The hub listens on `127.0.0.1` only. Every API call needs the per-install secret in
  `~/.agent-hub/token`: sidecars and scripts send it as a bearer token, and the browser holds it in
  a `SameSite=Strict`, `HttpOnly` cookie.
- The hub rejects requests whose `Host` header isn't `127.0.0.1:<port>` or `localhost:<port>`,
  which blocks DNS rebinding. Browser writes must carry a matching `Origin` and
  `Content-Type: application/json`. The hub sends no CORS headers, and the page uses a strict CSP.
- The sidecar registers **no tools, hooks, permission handlers or user-input handlers**, so it can
  never approve a permission or answer `ask_user` on your behalf.
- `session.send()` runs only for a message you sent from the dashboard to that exact session ID,
  including **Refresh** for the curator. Each message is delivered at most once and never retried
  automatically. The hub never messages a session by itself.

## Develop

```powershell
npm test        # reducer, item engine, auth and Origin checks, outbox, curator API
```

| Path | Purpose |
| --- | --- |
| `extension/extension.mjs` | The sidecar, a single self-contained file |
| `hub/server.mjs` | HTTP API, SSE, session views and the curator context |
| `hub/items.mjs` | Pure item builder: baseline, curator overlay, overrides |
| `hub/store.mjs` | SQLite state, activity log, outbox, settings and overrides |
| `hub/reducer.mjs` | Pure event-to-state reducer |
| `hub/appdb.mjs` | Read-only enrichment from the app's `data.db` |
| `hub/tail.mjs` | Incremental `events.jsonl` reader |
| `hub/public/` | The dashboard: plain HTML, CSS and JavaScript |

## Known gaps

- **Sessions that aren't running can't receive messages yet.** A message, including a curator
  **Refresh**, waits until the target session runs again with the sidecar, or expires after 24
  hours.
- **Curated items are snapshots.** Titles, summaries and next steps change only when the curator
  runs. Live questions, errors and working status always override them.
- **Overrides are keyed by item key.** If the curator renames a key, the user's pin, rename, hide
  and done marks for the old key no longer apply.
- **Status for "log only" sessions is approximate.** Idle is inferred from silence and questions
  from an unfinished `ask_user` call, because neither signal is written to `events.jsonl`.
- **The backfill relies on internal app files.** `data.db` and `events.jsonl` are undocumented and
  can change between app versions. The hub tolerates missing tables and columns.
- **"Steer now" is best effort, and delivery is at most once.** If a sidecar dies mid-delivery, the
  message shows as *unconfirmed*. Resend it yourself.
- **Answers and approvals stay in the app.** The dashboard can't answer a question or approve a
  permission. It shows the prompt, and you answer it in the app.
- **Single local user.** There is one shared token per install, and cookies on `127.0.0.1` are
  shared across ports.
