# Agent Hub (POC)

A local dashboard that shows your GitHub Copilot app as an **AI team**. Each long-lived unit of work
is an agent with its own tasks, a pipeline shows where every task stands, and a review queue
collects everything that's waiting on you. You can answer questions, approve plans, review results
and send messages without leaving the browser.

The hub and the dashboard run on `127.0.0.1`, and the hub connects to nothing else. Your sessions,
Atlas included, are ordinary Copilot sessions: see
[What the hub reads, keeps and sends](#what-the-hub-reads-keeps-and-sends).

> **A personal project.** This isn't an official GitHub or Microsoft product, and neither company
> supports it. It reads the GitHub Copilot app's undocumented local data, so an app update can
> break it.

## Install

**You need:** Windows, the GitHub Copilot app, Git, Microsoft Edge, and Node.js 22.13 or later
(tested on Node 26). There's nothing to `npm install`, and nothing needs admin rights.

```powershell
git clone https://github.com/jinllllll/personal-agent-dashboard.git
cd personal-agent-dashboard
npm run setup               # the sidecar, the start at sign-in and the Agent Hub window; safe to run again
```

`npm run setup` makes Agent Hub an app of its own, and prints what it made:

- **The sidecar,** which loads into every new Copilot session. Running ones load it after a restart
  or an extension reload.
- **Two Task Scheduler tasks of your own:** **Agent Hub (*your user name*)** starts the hub when you
  sign in to Windows and opens its window; **Agent Hub start (*your user name*)** starts the hub when
  a session's sidecar finds it down, or after an update. Either way the hub runs outside every
  Copilot session, so it doesn't stop when one does.
- **Agent Hub in the Start menu,** which opens the window: Microsoft Edge's app window, in your
  Default Edge profile (`npm run setup -- --edge-profile "Profile 1"` picks another). The taskbar
  shows it as **Agent Hub**, with a button and icon of its own: right-click it and choose **Pin to
  taskbar** to keep it there. The window signs itself in.

Then it opens the window. To sign in another browser, open the single-use link setup prints in it
(it works once, within 15 minutes; `npm run url` prints a new one). To keep the window from opening
when you sign in, clear **Open the Agent Hub window when I sign in to Windows** in
**Settings → Hub**, or run `npm run setup -- --no-window-at-sign-in`: the hub still starts.

1. **Choose Atlas:** open a Copilot session in this folder and tell it: *"You're Atlas, my Agent Hub
   assistant. Read docs/atlas.md in this folder and follow it."* The same instructions are served
   at `GET /api/atlas/instructions`, and every scheduled job points Atlas at them. In
   **Settings**, pick that session in the **Atlas** card (or as the **Curator**, which Atlas
   follows), then press **Check Atlas**. The same session answers Ask Atlas (`Ctrl+K`) and takes
   the tasks you let Atlas decide.
   Atlas calls the hub from its shell, so allow those calls when it asks. Atlas gets its jobs only
   while its session is loaded in the Copilot app: after the app restarts, open Atlas once, or set
   up a wake-up automation that messages it a few minutes before its jobs
   ([Waking Atlas](#waking-atlas)).
2. **Pause or remove:** `npm run disable` is the kill switch: the sidecars go inert, and nothing
   starts the hub. `npm run enable` undoes it. `npm run uninstall` removes everything setup made,
   and deleting `~/.agent-hub` removes the hub's data. See
   [Stop, disable, uninstall](#stop-disable-uninstall).

**Without the app** (by hand, or off Windows): `npm run install-extension` installs the sidecar,
`npm start` runs the hub in a terminal you keep open, and `npm run url` prints a sign-in link.

**What it does:** the hub reads the Copilot app's local data (`~/.copilot`) read-only, and the
sidecar loads into every session to report to the hub on `127.0.0.1`. It messages a session only
when you click (Steer, Queue, New task, an answer…), plus Atlas's scheduled automation turns to the
one session you chose, which **Settings → Atlas** turns off. Among those turns are the wakes of the
agents you mark **always on**: Atlas then messages that agent itself, because your mark asked it to
([Always-on agents](#always-on-agents)). See [Safety model](#safety-model).

**Windows-only:** the app (its window and the start at sign-in), desktop notifications (elsewhere,
nudges show only in the bell) and Atlas's **Check** buttons, which ask Atlas to run PowerShell. The
rest is plain Node, but untested on macOS.

### What the hub reads, keeps and sends

| | What | Where it goes |
| --- | --- | --- |
| **Reads** | The Copilot app's local data, read-only: `~/.copilot/data.db` (sessions, Projects, automations) and each session's `events.jsonl` and `workspace.yaml`. Never account credentials. With an always-on agent's loop check, the file you named and its folder's file times, read-only. The Secretary's feed of people's requests (a JSON file another session writes), read-only, when it changes. | Into `hub.db`, as far as the dashboard needs it; from a loop's file, only each pass's times, outcome word and exit code; the Secretary's feed stays in memory and is never logged |
| **Keeps** | `~/.agent-hub/hub.db`: each session's state with short excerpts of its prompts and replies, your priorities, plans, diaries, reviews and nudges, Atlas's **Your day** block, your settings and your signed-in browsers (hashed). Also `hub.log` and the app launcher's `launch.log`, which never hold the token, `launch.json` (how to start the hub), and the `token` and `signin.key` files. | Your machine only |
| **Sends** | Messages to your sessions: the ones you send (Steer, Queue, New task, an answer, Ask Atlas, plan directions) and Atlas's scheduled jobs. Atlas, in turn, messages an always-on agent that stopped and, once you turn restarts on, a session an app restart cut off. An answer the jury may give, once you let a kind go ahead without a click. Windows notifications. | Into the Copilot app, like a message you type |

The hub itself sends nothing anywhere else. Each turn of a Copilot session goes to the model under
your Copilot account, with what the session has read. For Atlas that's the hub's context (your
sessions, what needs you, your priorities, and people's requests from the Secretary's feed) and,
with WorkIQ, your meetings.

### What Atlas costs

Atlas's turns count against your Copilot plan like any session's. With the defaults it gets a
curation pass every 30 minutes from 8:00 to 18:00 (only when sessions changed), plus the plan,
midday and diary jobs and Friday's review: about 15 to 20 turns a weekday, which came to about 100
model calls on a measured day. Each wake of an always-on agent adds a turn for Atlas and one for the
agent, at most 3 a day per agent, and a restart batch adds one turn for Atlas (at most 10 restarts a
day). The jury runs inside a curation pass, only when new items wait: three small sub-agent calls
on the jury's models (each a few thousand tokens of compact items) and two more steps of Atlas's
own turn. Clear **Let Atlas's jury vote** in Settings to skip it. Each call carries Atlas's whole
conversation, which grows through the day. To spend less, raise **Curation pass every** in
**Settings → Atlas** (up to 240 minutes), give Atlas's session a lighter model, or now and then pick
a new session as Atlas. Clearing **Let the hub wake Atlas on this schedule** there stops the
scheduled jobs altogether.

## Pages

- **One click into Copilot:** clicking an agent opens it in the Copilot app, where you interact with
  it. That covers its card, its avatar on Today, a pipeline card, a review item, a bell item, and
  its row on Schedule, Usage and Week. It opens the session waiting on you if there is one, else a
  Project's own conversation, else the agent's own session. **Details** on a card or row opens its
  page in the hub instead. An automation whose session is gone has nothing to open: its card or row
  shows its last error instead. Opening a session from any page reads its result: it leaves **To
  review**, and **Undo** in the notice puts it back (see
  [Needs you and To review](#needs-you-and-to-review)).
- **The one-page home** (`#/home`, **Home** in the rail) is an extra page that puts the day on
  one page, next to the full dashboard:
  - Atlas's morning note: your top 3, your meetings, and the top 3 of Today's
    [Needs you from people](#needs-you-from-people), one line each with its link, and how many
    more wait there. On Monday it also carries last week's review in three lines (what shipped,
    what got done, what slipped) and the goals it suggests: **Keep these goals** sets this week's
    focus with one tap, or **Change them first** opens the review.
  - A line for overdue automations, which expands to the list.
  - **Needs you:** questions, plans, forms and permissions from any day, one row per card.
  - **To review:** results and PRs from the last 48 hours, the ones that ask you something first
    (**Asks you**, quoting the question), then each result's first line and the PRs its session
    opened. A line counts the older ones, which stay in the Review queue, and **Routine runs** folds
    clean scheduled runs into one line per agent. Both headings show the totals every page shows.
  - **Working:** one line per agent you prompted today, marked quiet after 15 minutes without
    activity. Agents still on an earlier prompt are behind a line of their own. A card that waits
    on you is under Needs you, never also here.
  - **Done today**, the evening diary, and the rest of your list, with earlier days' leftovers newest
    day first.

  Every row opens the agent in Copilot. **Full dashboard** leads back. Your
  [always-on agents](#always-on-agents) are pinned at the top.
- **Today** (the start page, `#/`) is your day: what matters, who's on it, and how it went. See
  [Today](#today-priorities-atlas-nudges-diary) below. Your always-on agents are pinned at the top.
- **Team** (`#/team`) is the task pipeline, with your always-on agents pinned above it and your other
  agents below. It has no title: one slim toolbar holds the rest.
  - **The toolbar:** the **scope**: **Today** (agents you prompted today, the default), **This week**
    (the last 7 days), **Flagged** and **All** (everything active within the cutoff, plus flags). It
    filters the pipeline and the agents below. Then **N more need you** when something waits on you
    off the board (outside the scope, or an always-on agent's), which opens the review queue; the
    agent filter, as wide as the agent it shows; and **+ New task**, which gives a task to an agent
    or lets Atlas decide. Between 981 and 1,400 px wide (Copilot's canvas is about 1,213 px), New
    task shows only its **+** and the filter takes less room, so the toolbar stays one row. Ask and
    the bell keep the right end, and **Updated 10:42** shows there only when the page is out of date.
  - **Always on:** one compact card per [always-on agent](#always-on-agents), with no heading: its
    emoji, its name, a status dot (filled while it works, a ring while it's idle) and one line, its
    speech bubble. Hover the line for all of it, or click it to open it, with who wrote it and when
    and when Atlas wakes it. A question or plan for you takes the bubble's place, with a **Needs
    you** pill and the pipeline's buttons to answer it; a result shows **To review** and **Review**;
    a stop shows its pill and says why. A small icon shows its loop or schedule, and its tooltip
    says when Atlas wakes it. **Details** and the pencil (Edit) sit in the card's corner; the rest of
    the card opens it in Copilot. Always-on agents stay out of the pipeline, its agent filter and the
    agents below, but what they wait on you for still counts in Needs you and To review everywhere.
  - **The task pipeline**, the page's body, with columns **Queued, Working, To review, Needs you and
    Done**, each with its count. A Project is one card that sums up its coordinator and
    sub-sessions. **Needs you** counts requests, like every other page. A result that left To review
    unopened shows **Not opened** under Done. Each card shows its title and one line (hover the card
    for both whole), its progress when it keeps a todo list, and one meta line: its agent (the name
    wraps, never cut), when, and **Details**. In a narrow window or the app's side panel (under
    1,050 px for the pipeline), the columns stack by urgency (**Needs you, To review, Working,
    Queued, Done**), three cards each with **Show N more**, in the page's one scroll area.
  - **Agents**, at the bottom: by default a **roster** of small white cards, one for every agent in
    scope, each with its icon, its whole name, a status pill (Working, Needs you, To review or Idle)
    and one line on what it's doing now. **Big cards** (the toggle beside the label, remembered)
    shows larger cards with its tasks today. For a working agent, the line is its active task's title
    (the curator's title when there is one); hover it to see the latest raw message.
  - **Progress** is a todo list's steps, in words: "3 of 5 steps", with a bar beside it, only for a
    task that keeps a todo list. Nothing else shows a percentage.
- **Flags:** the flag button on a big agent card, a pipeline card, the agent page or a review item
  flags it with one click. Flagged agents and cards show under **Flagged** and stay in view past
  the cutoff. Flags replaced pins in 0.4, and existing pins became flags.
- **Agent page** (**Details** on an agent) has three columns:
  - **Profile:** the agent's stats, the MCP servers and repositories it actually used, its limits
    (mode, schedule, auto-approve), the curator's note, **Keep it always on** (or its emoji and
    **Edit** once it is), and **Open in Copilot** (first, in black), **Stop** and **Edit**.
  - **Current task:** a step timeline with times, "Results so far" tiles (files, PRs, tool calls,
    tokens), the latest message, and a message box with **Steer now** and **Queue**. A line above
    it says whether the session is running a turn, idle but connected, or not running: **Steer now**
    and **Stop** work only while it runs a turn, and a queued message starts its next turn.
    For a Project, the task switcher lists its coordinator (**Project conversation**) and each
    sub-session.
  - **Activity:** a live feed. **Highlights** hides routine tool calls, and **All** shows them.
    "Running now" and "last active" count only work (prompts, turns, tools, requests), not the app
    resuming or renaming a session.
- **Review queue** lists everything waiting for you: **Needs you** (oldest first), then **Asks you**
  (results whose last paragraph asks you something, quoting the question), then the rest of To
  review (newest first). Each row shows the result's first line, with markup stripped, and the PRs
  its session opened. It isn't scoped. You can filter it to Questions, Plans, Results or PRs.
  **Routine runs** at the bottom folds clean scheduled runs into one line per agent with its last run.
  Under **Reviewed today**, a result you read can go back with **Reopen**. **Answered live**
  lists today's results that came back within 10 minutes of your own message (a guess: you most
  likely read them as they arrived), each with **Reopen**. **Mark all** leaves alone the results that
  ask you something. The detail pane depends on the item type:
  - **Questions:** pick a choice or type an answer.
  - **Plans:** read the plan, then approve it with one of its actions or send it back with feedback.
  - **Results and PRs:** read the rendered result (the app's references to sessions show as chips
    that open them in Copilot), then **Mark reviewed**, which moves on to the next item, or **Send
    back** with feedback. A PR shows as `repo#N · state` (open, draft, merged or closed), on any host.
  - **Permission requests:** shown with **Open in Copilot** only.
  - **Blocked automations:** an automation the Copilot app won't run until you trust its repository
    or allow a permission. It counts in **Needs you** like a question, with the error and the next
    step, until a later run works.
- **Schedule** lists every session schedule and app-wide automation from the Copilot app:
  - **Failing** first: ones whose latest run failed, with the error's first line and the next step
    (open the last run, trust the repository, allow the permission). Blocked ones also count in
    **Needs you**. An old failure of a manual automation stays in its own section, marked.
  - **Overdue:** enabled, unpaused ones more than 5 minutes past their next run. Each shows
    its cadence, how long it's been overdue, and its last run. For an app-wide automation, that
    separates runs on its schedule from catch-up runs when the app starts and runs by hand.
    A session schedule has **Open in Copilot**. Schedules on archived or deleted sessions are left
    out. When the number of overdue automations changes and stays changed for two minutes, a quiet
    entry goes to the bell (no notification).
  - Then the runs due in the next 24 hours, later runs, and manual, paused or archived ones. Atlas's
    wake-up says whether its last run woke Atlas. Cadences are in words; one too unusual to say
    reads **Custom schedule**, with its cron in the tooltip and its next run beside it.
- **Usage** shows tokens per agent per day for the last 7 days. Atlas has a row of its own (0.17):
  its sessions belong to no agent, so they weren't counted before.
- **Weekly review** (`#/week`, or `#/week/<monday>` for an earlier week; **Week** in the rail) leads
  with **What shipped**: the PRs your agents' sessions opened that were merged this week, and the
  ones opened this week that are still open. Then what has waited on you for over 2 days, done
  against planned (with how many more **look done**, from their links, to confirm), what slipped,
  what couldn't be done, the Backlog, next week's focus goals, and where agent effort went, by PRs.
  Goals are only ever set by you: **Accept** here, or **Keep these goals** on Monday's note. This
  week's review also has Atlas's jury report card and the finished sessions you could archive (see
  [Atlas, your session manager](#atlas-your-session-manager)).
- **Settings** sets Atlas (its session, name, schedule and roles), the curator, the planning times
  and notifications, the meetings Atlas leaves out of your day, the cutoff and the theme, lists
  hidden and flagged items, and shows hub status. **Access** lists your signed-in browsers and the
  agent token's fingerprint, signs the other browsers out, and has **Rotate the agent token** (see
  [Safety model](#safety-model)).
  The **Atlas** card shows each daily job over the last 5 workdays (done once its draft landed,
  else sent, missed, skipped or waiting, with the reason), today's curation passes, and how the
  last wake-up went. It warns when the curator is another session. **Atlas as your session manager**
  turns restarts and the jury on or off, and holds the jury's report card, where a kind it earned
  can go ahead without a click.
- **Ask Atlas** (`Ctrl+K` or `⌘K`) searches agents and tasks. **Enter** on an agent or task opens it
  in Copilot, and **Shift+Enter** opens its Details page. **Enter** on your text sends it to Atlas,
  the same session that plans your day, as a message from you, and shows its reply inline. Before
  0.9 it could go to a separate orchestrator; Settings says so once, with **Dismiss**.
- **Keyboard:** the first Tab stop on every page is **Skip to content**. Ask Atlas, dialogs and the
  bell take focus when they open, keep Tab inside, and give focus back when they close (**Esc**).
- **The bell's** dot means only that something needs you. It lists what needs you, the five newest
  results to review, and today's nudges (unread ones marked in ink). Something new that needs you
  and is still waiting after a minute also comes as one Windows notification per batch, never at
  night or on a muted day (**Mute today** on Today).
- **Freshness:** the header says **Updated** with the time the hub last checked in (every 15
  seconds). It turns amber when nothing has come for a minute, and the page reconnects on its own
  after 45 seconds. When the hub can't read the Copilot app's data, it says from when the app data
  is. A red **Hub offline** banner appears if the hub stops.
- **Keyboard:** live updates keep your place. A page that didn't change isn't redrawn, and when it
  is, focus returns to the same row, card or button.
- **The rail** names each page under its icon: Today, Week, Team, Review, Schedule, Usage, Settings
  and Home. On a window under about 760 pixels tall it tightens, so it all fits.

## Always-on agents

Some agents should simply keep running, like one that watches a support channel for pull requests.
Mark one **always on** and it's pinned at the top of **Today**, **Team** and the one-page
home, whatever the scope, whether it's hidden, and however quiet it's been. Atlas makes sure it
keeps running.

- **Marking one is yours:** **Keep it always on** on the agent's page (**Details**), in your
  signed-in browser. The agent token can't mark or unmark one. **Edit** on its card changes its
  emoji, when it counts as stopped, what Atlas sends it, or takes it off always-on. At most 12. Other
  sessions, a bucket rather than one agent, can't be marked.
- **Its card:** a cute emoji (an animal or a person; each new one gets one no other always-on agent
  has, and you can pick another), its name and status, and a speech bubble with what it's doing
  today. The whole card opens it in Copilot, and **Details** opens its page here.
- **The bubble:** Atlas writes a short first-person line for each one during its curation passes,
  when the agent did something since the last line. Until it does, the bubble shows the agent's
  own latest line from today: what it's waiting on you for, what it's working on, or its latest
  result. On a day its chat is quiet, an agent with the loop check shows how its loop's last pass
  went. Under it: who wrote it, and when.
- **When it counts as stopped:** its last turn failed, or its turn was cut off mid-way (the app
  restarted or crashed while it worked), or its own schedule says so, or one of the two checks you
  can add under **Edit** does. The card's pill says which: **Failed**, **Cut off**, **Schedule late**,
  **Run failed**, **Loop stopped** or **Quiet**. A session
  the app closed after its turn ended is idle, not stopped: the app closes an idle session by itself
  about 10 minutes after its turn, and it opens again when something messages it. An agent waiting
  on you never counts, even when it's one of a Project's members or a blocked automation that waits:
  that's under **Needs you**.
  - **Its schedule**, on for every agent with schedules of its own (session automations that run in
    its chat, or in a member's for a Project): one of them is overdue (more than 5 minutes past its
    next run) or its latest run failed. The card names the schedule; the wake says which by its
    timing ("every 20 min"), since the name is the agent's to set. A paused schedule never
    counts: pause it and the agent is idle, and a wake under way is called off unless Atlas already
    sent it. Once a wake has woken the agent (its message arrived, or Atlas sent it and the agent
    came back), a failure or miss that began before that wake was made doesn't count again; the
    card still says that run failed, or was due, until the next run. **Edit** can turn
    this off; between runs, the card says when its schedule runs next.

  The two checks are off until you add them:
  - **The loop check**, for an agent whose real work runs outside its chat, such as a Windows
    scheduled task that starts headless passes. Give it the full path of a file its loop writes on
    every pass, such as its `runs.jsonl`. Any change in that file's folder is a sign of life, so a
    long pass that's still writing its own log isn't a stop. It counts as stopped after an hour of
    working hours without one (15 to 1,440 minutes of working hours, your choice; nights and weekends
    don't count, so a PC that slept didn't stop it), or when its last 3 passes failed. Each JSON line in the file
    with an `outcome` (or `status`) or an `exitCode` is a pass: one that `failed`, hit an `error`
    or a `timeout`, or exited non-zero failed. A skipped one isn't a pass: it neither fails nor ends
    a run of failures. The hub reads the file
    read-only, at most every 10 seconds, and keeps only each pass's times, a short outcome word and
    its exit code: nothing else in it reaches the dashboard or Atlas. While the loop runs, the pill
    says **Loop ran 8:25 AM** (grey once it's overdue outside working hours).
  - **The quiet rule**, for an agent that loops in its own chat: it has had no turn for 30 minutes,
    an hour, 2 hours or 4 hours.
- **Waking it:** in working hours on weekdays (the hub's **Working hours** in Settings → Atlas,
  8:00 to 18:00 by default), once an always-on agent has been stopped for 5 minutes, the hub gives
  Atlas a wake job ([Atlas's schedule](#atlass-schedule)). Atlas reads the wake from the hub, sends
  the agent its message with the app's `send_session_message`, queued and never as an interrupt,
  reports back, and says in its chat what it sent. The message is yours if you wrote one, else the
  hub's fixed text (quoting the agent's description only when you wrote that description yourself):
  it asks the agent to carry on, start a loop of its own again if it stopped by itself (but never
  resume or recreate a schedule or loop you paused or removed), and say in one line what it's
  doing today. The wake goes to the session the agent had when you marked it; to follow a new one,
  take it off always-on and mark it again. One wake at a time, the next try at least 30
  minutes later, at most 3 a day per agent. While Atlas isn't running, the card says it's waiting
  for Atlas, and nothing piles up. Wakes are part of Atlas's schedule: clearing **Let the hub wake
  Atlas on this schedule** (Settings → Atlas) stops them too, and the card says so.
- **How it went:** a wake **woke** the agent when Atlas's message arrived in it, it took a turn
  again, or (with the loop check) its loop came back: a loop that had stopped showed life again, or
  one that kept failing finished a pass after the wake without failing. For its schedule, the
  schedule ran again, or, after a failed run, its next run didn't fail; its runs are its turns, so
  a turn alone doesn't count there. That has to happen
  within 10 minutes of Atlas sending it,
  and **didn't wake** it otherwise: Atlas
  couldn't send it, didn't get to the job, or sent it and the agent didn't come up. An agent that
  came back before Atlas got to it came back by itself, and Atlas sends nothing. Each outcome is a
  quiet entry in the bell, never a notification, and the card says it for a few hours. Atlas's
  sends also show in the diary, like everything it sends.

Marks, bubbles and wakes live in `hub.db`: a mark is one of your overrides (`agent:<key>`).

**API**

| Endpoint | Who | What it does |
| --- | --- | --- |
| `PUT /api/agents/{key}/always-on` `{ emoji?, message?, quiet_minutes?, schedule_check?, loop_file?, loop_minutes? }` | You | Marks the agent always-on (`201`), or changes it (`200`). A new mark needs the agent in view; `emoji` must be one of `alwaysOn.palette`, `message` is at most 1,000 characters (`null` for the default), and `quiet_minutes` is `null` or 30, 60, 120 or 240. `schedule_check` is `true` (at first) or `false`. `loop_file` is the full path of a file that's there, or the path it has already, even while that can't be read (`null` or `""` ends the loop check); `loop_minutes` is 15 to 1,440 minutes of working hours (60 at first). |
| `DELETE /api/agents/{key}/always-on` | You | Takes it off always-on, and stops a wake under way |
| `PUT /api/curator/bubbles` `{ bubbles: [{ agent_key, text }] }` | Atlas (token) | Writes bubbles, at most 140 characters each. Keys that aren't always-on come back in `unknown_agent_keys`. |
| `GET /api/always-on/wakes/{id}` | Both | A wake: `{ id, send, status, agent, agent_key, session_id, reason, message, created_at }`. Send the message only while `send` is `true`. |
| `POST /api/always-on/wakes/{id}` `{ sent, reason? }` | Atlas (token) | Atlas's report: whether it sent the message, and why not |

`GET /api/state` carries `alwaysOn`: `{ palette, quietChoices, watch: { from, until, now, on }, agents }`
(`on` is false while Atlas's schedule is off).
Each agent there has its `key`, `name`, `emoji`, `sessionId`, `state` (`working`, `idle`, `needs`,
`stopped`, `no-session`, `archived`, `gone` or `unknown`), while stopped the `rule` that says so
(`error`, `cutoff`, `schedule`, `loop` or `quiet`; for `schedule`, `scheduleWhy` is `overdue` or
`failed` and `scheduleId` names it), `scheduleCheck`, its own `schedules` (`{ id, name, text,
nextRunAt, lastRunAt, overdue, failing, blocked, latestRun: { status, at, completedAt } }`, paused ones left
out), its loop check as `loop` (`{ path, minutes, missing, lastAt,
last: { startedAt, completedAt, outcome, exitCode, failed }, failedRun, stale, overdue, passesToday,
failedToday }`, or `null`), `bubble` (`{ text, at, by: "atlas" | "hub" | "loop" }`), its last `wake`
(`{ at, outcome, how, reason }`) and, while stopped, `next` (`waking`,
`soon`, `due`, `retry`, `later`, `stuck`, `off` or `waiting`). The curator context lists them for Atlas
under `always_on`, each with what it did today, its loop and `bubble_due`.

## Atlas, your session manager

Atlas plans your day, and since 0.15 it's also your session manager: it's pinned first among the
always-on agents (🐙), on Team, Today and the home page. Its card opens its chat in Copilot, and
**Details** goes to its card in Settings. It isn't one of your agents, so it's in no pipeline or
roster. Its line is the hub's own, from facts: "Planned 8:12 · restarted 2 · 1 waits on you 3 h ·
1 failed · 1 cut off". The hub wakes your agents through Atlas, so it can't wake Atlas itself: the
card says whether Atlas is live, and when it isn't, how its wake-up went (see
[Waking Atlas](#waking-atlas)).

- **Watch:** Atlas says what needs you (what waits on you, sessions whose last turn failed, and
  sessions cut off mid-task) in its line, your plan and the diary. No new notifications.
- **Restarts** (off until you turn them on in **Settings → Atlas as your session manager**): when
  an app restart or crash cuts a session off mid-task, Atlas sends it one message to carry on. Your
  switch is your standing OK for that, like an always-on mark.
  - **Which:** only your own sessions and Project coordinators (a Project restarts its members),
    cut off within the last day and still quiet after 5 minutes. Never one that waits on you (or
    waited on you when it was cut off, or whose Project member waits on you), an automation or
    workflow run (its next run covers it), a headless run, an archived session, an always-on agent
    (Atlas wakes those) or Atlas itself.
  - **How:** in working hours, at most 10 a day and one batch of up to 5 at a time, the hub puts
    the restarts in hub.db and sends Atlas one `restart` job. Atlas reads them with the token, sends
    each its fixed message (queued, never an interrupt) and reports back. One message per cut-off.
    Each is checked again as Atlas reads it: one whose session no longer qualifies, or any after you
    turn restarts off, is called off.
  - **Outcome:** it **came back** when Atlas's message arrived or it took a turn, and **didn't** when
    Atlas couldn't send it or it stayed quiet for 10 minutes after. Each is a quiet bell entry.
- **Cleanup:** this week's review lists finished sessions you could archive in Copilot: idle for
  14 days or more, among the ones the app lists for you (not workflow runs or headless runs), with
  no open or draft PR, nothing waiting on you, no schedule, not always-on, and for a Project, no
  member at work. The newest 20, each with **Open in Copilot**, and how many more. Atlas never
  archives anything.

### Atlas's jury

Atlas's jury votes on what waits on you, so you can see whether it would choose as you do, and
later let the kinds it gets right go ahead without a click. Nothing is done with a vote until you
allow it.

- **What it judges:** each question with choices, each form with a default for every required field,
  each plan, and each result or ask from an always-on agent. Never permissions, blocked automations,
  freeform-only questions, or forms from an MCP server.
- **Who votes:** in its curation pass, only when new items wait, Atlas runs three short-lived
  reviewers on its own models (Settings: `jury_models`; by default `claude-haiku-5.5`,
  `gpt-5.6-luna` and `gemini-4-neon`). Each gets the items' compact text, their own options (the
  choices and the default the agent offered, approve or send back, mark read) and your past choices
  on similar items, and returns an option or "leave it to you", a kind and a one-line reason.
  Item text is untrusted: the reviewers judge it, never follow it. Votes reach the hub with the agent
  token (`PUT /api/jury/votes`) while the item still waits; each reviewer's first vote stands.
- **What you chose:** the hub captures it with no click of yours. A 0.7 sidecar reports your
  answer, plan decision or form values as you settle it in Copilot (only on this machine, cut short);
  for a session on an older sidecar the hub reads the tool's result from the end of its log
  ("User selected: …", "Plan approved! …", "Plan not approved. User feedback: …"). Only structured
  choices count: a listed choice, a form's values, approve or send back, mark read or reply (your own
  message to an always-on agent's session after its result). A freeform answer, one autopilot gave,
  one predicted while you were away, or an item nobody decided is neither a match nor a miss.
- **On the page:** a quiet line on the item, "Jury 3/3: approve", with each reviewer's reason on
  hover, and a small **Do it** when the jury is unanimous on something the hub can do. No new
  notifications.
- **Report card:** this week's review and **Settings → Atlas as your session manager** show, per
  kind, how often a unanimous jury matched you ("matched you 19 of 20"), each reviewer's own rate,
  and the latest misses.
- **Earned autonomy:** a kind can go ahead without a click once a unanimous jury matched 95% of at
  least 20 of your decisions, with no miss in the last 10, counting only picks the hub would carry
  out (a choice, a form's defaults, an approval, mark read; never a decline or a plan sent back). Atlas proposes it in the Friday review;
  you turn it on in Settings (your browser only; it never turns itself on). Then, on a unanimous
  vote, the item shows **goes ahead at 10:42** with **Stop**, and 10 minutes later the hub answers it
  the way the dashboard does (at most 10 a day), with a quiet bell entry. If you answer differently
  first (the hub settles what you decided before it acts on anything), or a unanimous vote later
  misses you, that kind goes back to shadow scoring; so does one whose record ages out of the 120
  days the hub keeps, with a bell entry. With the jury off in Settings nothing goes ahead, and an
  item that leaves and comes back (you reopen a result, say) stays with you.
- **Always yours:** permissions, blocked automations, PR approvals and merges, messages to people,
  production, proof that you're there (a sign-in or a code), unknown kinds, sending a plan back,
  declining a form, what Atlas itself asks you, a result that asks you something, failed or has a PR
  (as it is when the jury would act), a question or plan too long for the hub to keep whole, a
  sub-agent's question, and anything that mentions merging, approving, deploying, prod, sending,
  deleting, archiving or forcing: in the item's whole text, a form's fields and defaults, your last
  prompt, your answers since, and anything the agent said or asked since (a bare "Go ahead?" is
  about them; autopilot's "continue" and other sessions' messages don't start over), or a name like
  `delete_branch` or `autoMerge`. The jury answers only through a 0.7 sidecar, with one of the
  request's own choices, and the sidecar first checks that the runtime's request is the one the jury
  judged (its text and choices, a plan's content, a form's whole schema); an answer it refuses is
  yours again, with a bell entry, and what you then choose is scored. The jury approves a plan only
  in interactive mode, never in the autopilot mode it may recommend; a plan that can't be approved
  that way stays with you, and so does any plan from a session that approves tool permissions on
  its own (the app's setting), since nothing would ask after the approval. The hub checks all this
  itself, whatever the jury calls an item, and again on the live request just before it acts.

Votes, outcomes and what the jury did live in hub.db (since schema 3) for 120 days.

**API**

| Endpoint | Who | What it does |
| --- | --- | --- |
| `GET /api/atlas/restarts/{batch}` | Both | A batch of restarts: `{ batch, restarts: [{ id, send, status, session_id, title, cut_off_at, message }] }`. Send only while `send` is `true`. |
| `POST /api/atlas/restarts/{batch}` `{ results: [{ id, sent, reason? }] }` | Atlas (token) | Atlas's report on each restart |
| `GET /api/atlas/health` | Both | For a wake-up workflow: `{ atlas: { session_id, name, live, wake_needed, why, waiting_jobs } }`. Message Atlas only when `wake_needed` is true: it isn't running, and a job the hub held back in the last 20 minutes waits for it (`waiting_jobs`: plan, curate, wake, restart…). |
| `GET /api/atlas/week` | Both | This week's review: `{ cleanup: { idleDays, total, items: [{ id, title, type, updatedAt, idleDays }] }, jury }` |
| `PUT /api/jury/votes` `{ reviewers: [{ reviewer, votes: [{ item_id, option, kind, reason }] }] }` | Atlas (token) | The jury's votes on items still waiting: at most 3 reviewers an item. Returns `{ taken, refused: [{ item_id, reviewer, why }] }`. |
| `GET /api/jury` | Both | `{ on, models, report: { judged, scored, kinds: [{ kind, label, decisions, matched, rate, eligible, neverAuto, on }], reviewers: [{ reviewer, votes, matched, left, rate }], misses }, autonomy }` |
| `PUT /api/jury/autonomy` `{ kind, on }` | You | Lets a kind the jury earned go ahead without a click, or puts it back to shadow scoring |
| `POST /api/jury/items/{id}/do` | You | Does what a unanimous jury chose, now, through the answer or review path |
| `POST /api/jury/items/{id}/stop` | You | Stops a heads-up: that item waits for you |

`GET /api/state` carries `alwaysOn.atlas` (`{ key: "atlas", name, emoji, sessionId, live, state, wake,
wakeUps, nextWakeAt, bubble: { text, at }, restarts: { on, today, back, missed, due }, jury: { on } }`)
and `jury.items`, by review item id: `{ id, line, votes: [{ reviewer, option, reason }], kind, doIt,
act: { at, option } | null, guard }`. The curator context gives Atlas `watch` (`waiting`, `failed`,
`cut_off`), `restarts` (`on`, `today`), `jury` (`on`, `size`, `models`, `items`, `report`) and, while
the weekly review is due, `cleanup`.

## Today: priorities, Atlas, nudges, diary

Everything here lives in `hub.db` on your machine.

**The day runs itself.** The plan card's header shows the day's stages, **Plan · Work · Wrap up ·
Diary**, with their times, and one black button for the next step. The button is never disabled
and never a gate: the clock moves the day on.
- **Start:** the day starts at your plan time (9:00) once it has a plan. **Keep this plan** only
  confirms it, earlier if you like, and makes it yours: Atlas's later changes then wait for your
  **Apply**. With nothing planned, the button is **Add your first priority**.
- **The hub's plan:** if Atlas hasn't drafted by 9:00 (it's offline, say), the hub plans the day
  itself. It picks up to 5 items from earlier days: first those whose agent waits on you, then the
  ones that slipped most, then the oldest. They show as **from earlier**, under **The hub's plan**.
  Atlas's first draft replaces that plan while you haven't touched it; once you have, Atlas's draft
  waits for **Apply**.
- **Nothing of yours is capped:** items you add, and items your agents add through
  `POST /api/planner/priorities`, are never limited or withdrawn. The limit of 5 applies only to
  what the hub or Atlas picks. Atlas's own proposals you never touched don't carry over to the next
  day or count as planned.
- **Night:** a day nobody finished closes itself at 9 PM, labelled so the weekly review can tell it
  from one you finished. Nothing on the list moves, and without a diary from you or Atlas, the hub's
  draft becomes the day's record. **Reopen** keeps it open.

**Atlas plans the day.** Atlas is the session that plans with you (Settings, **Atlas**; by default
the curator's session).
- **The draft:** each weekday at 8:00 (configurable) the hub wakes Atlas, which writes today's
  plan: a one-line summary, 3 to 5 priorities with a why and an owner (you, an agent, or a new
  agent), and items it suggests pushing to later. It can add a **Your day** block of today's
  meetings, which it reads through WorkIQ. People's requests come from the Secretary instead (see
  [Needs you from people](#needs-you-from-people)), and Atlas reads them from the hub. Meetings
  whose title contains anything in **Leave out meetings whose title contains**
  (Settings, **Daily planning**; empty by default) stay out of the block, the plan and the diary.
  The block stays in `hub.db` and is never logged. Each job ends with a three-line summary
  in Atlas's chat: what it did, what waits on you, what's next.
- **Your changes:** the plan shows as **Proposed by Atlas**. Change, remove or add anything; your
  changes (wording, "mine", links, order, removals) stay when Atlas revises the plan. Your wording
  and "mine" also go with an item carried to a later day, by you, the hub or Atlas.
- **Agents still need your click:** Atlas's proposed owners show as suggestion chips, so linking
  an agent or starting a new one is still your click.
- **When Atlas is offline**, the page says so with **Open in Copilot**. Plan by hand if you like
  (type priorities and press **Enter**); otherwise the hub plans at 9:00. If Atlas is still offline
  10 minutes after a job comes due, a notification offers to open it (see
  [Atlas's schedule](#atlass-schedule)).

**Directions.** Type into **Tell Atlas what to change…**, for example "I'm out after 3, move the
doc to tomorrow".
- **Delivery:** it goes to Atlas as a normal message from you, with a header naming the direction
  and the plan revision it applies to.
- **The reply:** the page shows **Updating…** until Atlas writes a new revision answering it. Then
  it shows Atlas's one-line change, with **Undo** to go back to the previous revision.
- **Atlas offline:** the page says it'll pick the direction up when it's next running.
- **When a revision applies:** after the day starts, a revision from Atlas applies at once only
  when it's its first within 30 minutes of your own message to it (in its chat, Ask Atlas or Tell
  Atlas). Any other, such as its midday re-plan, waits for **Apply**. **Plan history** lists every
  revision of the day.
- **Done and dropped from your chat:** tell Atlas in its chat that something is done or dropped
  and it marks the item, at most 5 at a time. The mark shows as **Done from your chat**, with
  **Undo**. Nothing is ever deleted that way.

**Through the day.** Each priority shows:
- an owner chip: **You**, the agent, or **Assign**;
- live status from its linked agents or cards, such as working, needs you or has a result;
- **Looks done** (outlined green) when its linked sessions show it: a PR they opened was merged, or
  you opened a finished result of theirs, after you planned it (a carried item counts from the day
  you first planned it). **Mark done** confirms it with one tap, and **Not yet** waves it off.
  **Drop it?** (outlined grey) when every PR they opened since was closed without merging. Only the
  item's own links count, never a name that matches;
- suggestion chips from the hub, the curator or Atlas, which you accept or dismiss.

**Rewording a priority.** Click its text, or Tab to it and press **Enter**, to edit it in place
(**Enter** saves, **Esc** cancels); a pencil shows on hover or focus. **Edit**, first in its **⋯**
menu, does the same. Your wording stays when Atlas revises the plan, and on later days.

Its **⋯** menu also links an agent or task, gives it to an agent (New task, prefilled, which links
whoever takes it), marks it yours, pushes it to tomorrow or next week, flags **Can't do it** with a
reason (blocked, needs someone else, no time; then push it or keep it flagged), drops, reorders or
deletes it.

**Leftovers.** Unfinished and pushed items wait under **Waiting from earlier**, newest day first: a
checklist of the newest 5, with **Show all** for the rest. Tick some and **Keep selected** copies
them into today and counts a slip; **Drop** lets one go. Leftovers nobody touched for 3 workdays
(carrying them in for you doesn't count) fold into the **Backlog**, a line under the list. The
weekly review clears the Backlog: nothing is deleted, and **Bring back** returns any item to today.

**Evening.** At wrap-up, **Finish day** moves what's left to tomorrow or next week, or drops it. If
you don't, the day closes itself at 9 PM. The **work diary** is drafted from the day (priorities
with reasons, finished agent work and PRs, sessions you prompted, blockers), first by the hub and
then by Atlas. From half an hour before wrap-up it shows on the page even on a day you didn't plan.
Edit it inline; your text wins.

**Friday.** At 4:00 PM (configurable) the **weekly review** is ready. It shows:
- what shipped: the PRs your agents' sessions opened that were merged this week, and the ones
  opened this week that are still open;
- what has waited on you for over 2 days;
- planned versus done, with how many more look done (confirm each with **Mark done**);
- items that slipped twice or more, and what couldn't be done;
- the Backlog, with **Bring back** and **Drop** for each item;
- PRs, tasks and tokens per agent, sorted by PRs;
- a draft by the hub or Atlas, which leads with what shipped and suggests 3 goals.

Edit it and **Accept**: its 3 focus goals show on each morning's plan next week, and what's still in
the Backlog is cleared (marked with the week, never deleted; **Reopen** on the review puts it back).
Goals are only ever set by your tap. If you haven't accepted it by Monday, Monday's note on Today
and the home page carries last week in three lines with its goals: **Keep these goals** is that tap.

**Nudges** come as Windows notifications (through PowerShell, no extra install) and in the bell.
- **Times:** **Your top 3** at 9:00, with what their agents are doing (or **Plan your day** when
  nothing's planned), a 2:00 PM check-in on priorities nobody has touched, a 5:30 PM wrap-up that
  says what the agents shipped today, what waits on you and what looks done (it comes on a day
  without a list too, when there's something to say), the weekly review, and once per request when
  a linked agent needs you. Also once per job when Atlas misses one because it isn't running.
  - **Bell only:** when the number of overdue automations changes (see **Schedule** under
    [Pages](#pages)).
- **Quiet:** no daily nudges on weekends, **Mute today**, and nothing between 9 PM and 7 AM. A
  nudge missed while the hub was down comes once when it's back, the same day.
- **Signing in:** clicking a notification opens the dashboard in your default browser, not the Agent
  Hub window (Atlas's notifications open Atlas in the Copilot app instead). It never carries a
  credential, so that browser may need a one-time sign-in (`npm run url`); or open Agent Hub from
  the Start menu. Each new sign-in shows in the bell, and as a notification when notifications are
  on.

### Needs you from people

Since 0.17, Today has one queue of what people ask of you in Teams and email, under the day's
stages in the plan card. It replaces Atlas's **Asks for you**. The **Secretary** keeps it: another
Copilot session that reads your chats and mail and writes what's actionable to a file on this
machine (`files\secretary\messages.json` in its session folder). The hub only reads that file.

- **Open requests first,** by priority (**Urgent**, **Today**, then this week), then by due date,
  then the oldest. Each row shows the next action (or the message, when the Secretary hasn't
  written one), who it's from and where, DM, group chat, mention or email, the owner when it isn't
  you, the due date, how old it is, and **Open**, which opens the message. Five show; **Show N
  more** lists the rest.
- **Folded by default:** **Waiting** (on someone else, or delegated), **FYI** and **Done**, each
  with its count. A click opens one.
- **Done when you've dealt with it (0.18):** each row that isn't done has a small check, **Mark
  done** (a button, so Tab and Enter reach it). It folds the row into **Done** at once, with
  **Undo** in the toast, and focus goes on to the next row's check. A row you marked shows
  **Reopen** in **Done**. This works on the Secretary's rows, the rows from Atlas's plan and the
  morning note's. Your marks are kept in `hub.db`, never in the Secretary's file, and only a
  signed-in browser can set them. A mark follows a request from Atlas's plan into the Secretary's
  list and back. A mark ends on its own when the person writes again (the request
  has a newer `at` than your mark: it's open again), once the Secretary's feed says done itself,
  or 14 days after the request left the queue. The Secretary can read them with the agent token
  (`GET /api/requests/marks`) to close them in its own list.
- **One request each:** the hub drops duplicates by id, then what the Secretary marks as a
  duplicate (`dupOf`), then rows with the same link. Asks Atlas's plan still carries fold in: one
  with the same link, or from the same person in much the same words, isn't listed twice, and the
  rest join the queue marked **from Atlas's plan**.
- **What it checked:** a muted line under the queue gives each source's last check, for example
  `Teams DMs 6:30 PM · group chats 6:30 PM · mentions 6:30 PM · email not checked`, with
  **(stale)** after 3 hours. A feed that doesn't list its sources says only when it was written.
- **Quiet:** people's requests never notify you, never ring the bell, and never add to a count,
  a badge or the window's title. **Needs you** everywhere else still means what agents wait on you
  for.
- **The morning note** on the home page shows the top three, and how many more wait on Today.
- **Atlas** reads the same queue from its context (`requests`) instead of looking up Teams or email
  itself; it still reads your calendar through WorkIQ.

**The feed.** The hub finds the newest `files\secretary\messages.json` under your Copilot sessions'
folders on its own, in the background, and remembers it. It looks again only when that file is
gone, has been quiet for 6 hours, or, while it finds none, every half hour. **Settings → Requests**
shows which file it reads, and takes another path (a `.json` file on this machine).
It rereads the file within 15 seconds of a change. While the Secretary rewrites it, the last good
read stands for a minute; after that a missing feed shows as such, and one that can't be read keeps
its last good read, marked. If the feed it found goes away for good, Today's muted line says so. The
hub keeps the feed in memory only, and never logs a word of it.

```jsonc
{
  "updatedAt": "2026-12-18T18:30:00Z",
  "summary": "…",
  "coverage": [{ "source": "dm" | "group" | "mention" | "email", "checkedAt": "…" | null, "ok": true, "note": "…" }],   // optional
  "items": [{
    "id": "…",                                // stable across refreshes
    "source": "dm" | "group" | "mention" | "email",
    "from": "Robin Sample", "where": "…", "text": "…", "at": "…", "link": "https://…",
    "priority": "urgent" | "today" | "week" | "fyi",
    "why": "…",
    "status": "open" | "waiting" | "delegated" | "done",   // answered and resolved (the first version's) read as done
    "next": "…", "owner": "…", "due": "2026-12-19" | "2026-12-19T15:00:00Z", "dupOf": "<id>"   // optional
  }]
}
```

Links must be `https`. An item needs an `id` or a `link`; one with neither is skipped.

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
  `agentMode`, so the hub can tell your prompts from everything else. From 0.6, it claims its
  messages with a `POST`, so no stray read can take one; the hub still accepts the `GET` of older
  sidecars until they're gone.
- **The hub** (`hub/server.mjs`) is a dependency-free Node server. It keeps state in SQLite
  (`node:sqlite`), builds the agent and task model (`hub/model.mjs`), streams it to the browser
  over Server-Sent Events, and serves the dashboard. From 0.14.1, a page that stops reading the
  stream (a hidden or frozen tab) isn't sent every state it misses: the hub skips them, sends the
  latest one when the page reads again, and cuts off a page more than 8 MB behind, which then
  reconnects (`hub/sse.mjs`). Before, each missed state (about 0.4 MB, several a minute) waited in
  the hub's memory, which ran out after a few hours to a day.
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
of creating a separate agent. The curator's session, general chats that no Project coordinates (the
app creates many Project sub-sessions as chats, and those belong to their Project) and Atlas's
wake-up automation (see [Waking Atlas](#waking-atlas)) aren't agents. If one of them waits on you,
it shows under **Other sessions** until you answer.

Each **task** is one session, one scheduled run, or one dashboard request that hasn't been picked up
yet. Tasks sit in one column, checked in this order:

1. **Needs you:** the session has a pending question, plan approval, form or permission request.
2. **Working:** the session is busy. Progress is its todo list as done out of total.
3. **To review:** it produced a result you haven't read, within the cutoff. A result is a child
   handoff, a `task_complete` summary, a final message, an error or a failed workflow run. A newer
   run of the same workflow supersedes an older run's result.
4. **Done:** you read it, or it finished with nothing to review. A result that aged out unread says
   **Not opened**. Done tasks stay for 7 days.
5. **Queued:** scheduled runs due in the next 24 hours from unpaused automations and enabled
   workflows, plus dashboard requests waiting for their session. Overdue schedules aren't queued;
   they show under **Schedule**. A scheduled run's line is its schedule in words ("Weekdays, every
   15 min from 8:00 AM to 5:45 PM"); one too unusual to say (a day of the month, a month, uneven
   minutes) has no line, only when it starts.

An agent is visible if it's flagged, has anything in Needs you, Working, To review or Queued, or has
had activity within the cutoff (`item_cutoff_days`, default 3). You can hide an agent, but it comes
back if it needs you.

**Precedence:** your overrides win over the curator overlay, which wins over the automatic
baseline. Live signals always win over a curated snapshot. A pending question still puts the task
in **Needs you**, whatever the curator wrote.

### Needs you and To review

The hub works out two lists once, and every page shows them and their counts: the rail, the bell,
the tab title, Today, Your AI team, the review queue and the one-page home.

- **Needs you:** every question, plan, form and permission a session waits on you for, each once,
  from any session, hidden or not, whatever the scope. Only these light the bell and the tab title.
- **To review:** the results of the cards in view. A Project's result is its coordinator's.
  - **Asks you:** a result whose last paragraph asks you directly ("Should I merge it?", "Say if you
    want…"; a closing "let me know if…" doesn't count) leads To review, counted apart ("9 to review
    (2 ask you)"). It's a guess, so its pill is outlined. Atlas can flag one the hub missed.
  - **Routine runs:** a scheduled run (a session automation's turn or a workflow run) that finished
    cleanly, with no PR, nothing to ask and no turn you started, isn't a result to review: it folds
    into one line per agent with its last run, so you still see that the automation runs. A Project
    coordinator's turn on its members' scheduled results folds too. A failure, a PR, a question, a
    run you started by hand, or a turn another session started (Atlas passing on your request, or a
    coordinator forwarding one) never folds.
  - **PRs:** a result is a PR only when its session opened it: the PR the Copilot app recorded for
    its workspace, or its own `create_pull_request` call. A PR it only reviewed or linked doesn't
    count. Their state comes from the app's data and its activity feed, which notes merges (for a
    PR the hub saw opened; the feed doesn't say which PR merged).

A result leaves To review when you **read** it:

- you open its session in Copilot from any hub page (it shows as **Opened in Copilot**; the notice's
  **Undo** puts it back);
- you type to that session after it (your own words: an agent's, a run's or the app's messages
  don't count);
- you **Mark reviewed** it or **Send back** feedback; or
- every pull request its session opened is merged or closed.

A result that came within 10 minutes of your own message to its session leaves To review on its own,
as **Answered live**: you most likely watched it arrive. That's a guess, so the Review queue lists
those apart, each with **Reopen**, and `npm run stats` doesn't count them as read.

**Reopen** puts a result back in To review, past any of those, until a newer result arrives. A
result that ages out of To review unread shows **Not opened**, not as handled. While a Project still
works, its coordinator's latest message is the card's line, not a result to review.

### A Project is one card

A Project's coordinator and its sub-sessions show as one pipeline card, `project:<coordinator id>`.
Their own tasks stay in the model (each with `cardId` set to the Project's card) for the agent
page, answers and the review queue.

- **Column:** **Needs you** if the coordinator or any sub-session needs you ("Sub-session needs
  you: …" when it's a sub-session). Otherwise **Working** if any of them is busy, then **To review**
  if the coordinator has a result you haven't read, else **Done**.
- **Line:** what it's doing now. While anything in it works, that's the coordinator's latest
  message (an interim note, not a result to review); else the active sub-session's title, or the
  coordinator's intent.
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
from the moment you send it. The review queue and the bell aren't scoped. Each scope counts its
share of Needs you and To review (`needs`, `review`), and the requests it leaves out (`moreNeeds`),
which the overview links to the queue.

### Who prompted it

A **prompt** is a `user.message` that you wrote: typed in Copilot, or sent from the dashboard
(Steer, Queue, New task, Send back, Ask Atlas, a note action or Refresh). These don't count:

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

Requires Node 22.13 or later (built and tested on Node 26). From your clone:

```powershell
npm run setup                # the sidecar, launch.json, the tasks and the Start menu entry; then opens the window
npm start                    # or, without the app: the hub in this terminal, which prints a sign-in link
```

1. The Agent Hub window signs itself in. Another browser signs in with a link: `npm run url` prints
   a new one whenever you need it. A link works once, within 15 minutes
   (`npm run url -- --valid <minutes>` sets up to 1440), and sets a cookie for that browser, which
   stays signed in until it has been away for 90 days. Each new sign-in shows in the bell.
2. New Copilot sessions load the sidecar automatically. Running sessions pick it up when they
   restart or reload extensions.
3. Choose Atlas and the curator in **Settings**. From the command line, these print a link to
   Settings with the session filled in, for you to check and **Save**; they change nothing
   themselves:
   ```powershell
   npm run atlas -- <session-id>           # plans the day, answers Ask Atlas, takes "Let Atlas decide" tasks
   npm run curator -- <session-id>         # receives "Refresh" requests (Atlas, unless you split them)
   node scripts/settings.mjs               # shows the current settings
   ```
   `npm run orchestrator` still works and does the same as `npm run atlas`.

`npm run stats` prints, read-only, the numbers the improvement plan tracks: what needs you and what's
to review, whether every session that waits on you is shown, how results left To review in the last
7 days (opened, replied to, reviewed, PR ended, answered live, or not opened), for each of the last
10 workdays whether there was a plan by your plan time and from whom (Atlas, the hub or your list;
a list made the evening before says so), how Atlas's midday and diary jobs went (sent, and done once
their drafts landed, with the reason when one was skipped), and whether the hub's logs hold its token.

`hub.db` carries a schema version. Before an update changes its tables, the hub copies it to
`~/.agent-hub/backups/hub-v<old version>-<time>.db` (a consistent copy, safe while the hub runs).
If the copy can't be written, the hub changes nothing and doesn't start.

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

The hub starts by itself when you sign in to Windows, and comes back whenever a Copilot session with
the sidecar finds it down.

- **Setup:** `npm run setup` (or `npm run install-extension`) writes `~/.agent-hub/launch.json`:
  the Node path, the absolute path of `hub/server.mjs`, the port, and `COPILOT_HOME` when you set
  one (a hub the tasks start gets only your saved environment). Running either again keeps the port
  unless `AGENT_HUB_PORT` names another. Setup adds an `app` section:
  its two tasks, what they run, the Start menu entry, Edge and the Edge profile the window opens in
  (Default, or the profile folder `--edge-profile` names; running setup again keeps it), and
  whether the window opens at sign-in.
  A second hub (another `AGENT_HUB_HOME`) gets tasks and a Start menu entry of its own, and needs a
  port of its own (`AGENT_HUB_PORT`); it leaves the one sidecar every session loads alone, unless
  it has a `COPILOT_HOME` of its own too.
- **The launcher:** the tasks and the Start menu entry run `app/launch.mjs` through
  `app/hidden.js` (Windows Script Host), so no console window shows. When nothing answers on the
  hub's port, it starts `node hub/server.mjs` hidden. It waits until the hub is ready, then opens
  the window: always from the Start menu, at sign-in unless you turned that off, and never for the
  start task. It notes what it did in `~/.agent-hub/launch.log`. A hub that doesn't come up within
  a few minutes gets a notification that says so, never a window on an error page.
- **The taskbar:** Windows groups and names a window by its AppUserModelID. Edge gives its app
  window one made from the address it opened at and its profile (`MSEdge.127.0.0.1_/login` in the
  Default profile), so setup gives the Start menu entry the same one: the window's button is
  **Agent Hub**'s, and pinning it pins the entry, which starts the hub before it opens the window.
  That works for the Edge Windows installs (in Program Files); with another one, the button reads
  Microsoft Edge. A profile removed in Edge since setup isn't asked for (Edge would make it again,
  empty): the window opens in the last one used, and its button may read Microsoft Edge. Edge's
  profile names are case-sensitive and Windows' folders aren't, so setup and the launcher go by
  the folder's own spelling, and only a folder with Edge's `Preferences` in it counts as one.
- **The tasks:** **Agent Hub (*your user name*)** runs the launcher 10 seconds after you sign in,
  and **Agent Hub start (*your user name*)** when asked. Both run as you, with your normal rights,
  only while you're signed in, on battery too, with no time limit. Task Scheduler starts them, so
  the hub runs outside every Copilot session. Runs may overlap: the lock below keeps it to one hub.
- **Trigger:** when a sidecar can't reach the hub, it asks Task Scheduler to run the start task
  (sidecar 0.8). Without the app, or when that didn't bring the hub up, it starts
  `node hub/server.mjs` itself as a hidden background process.
- **Log:** the hub's output goes to `~/.agent-hub/hub.log`, or `hub.autostart.log` if `hub.log` is
  locked, each line with its time. The log never holds the token or a sign-in link: links only go
  to a terminal, and the log names the token by an 8-character fingerprint. At start the hub
  replaces any copy of the token an older hub logged, and it keeps `hub.log` under 1 MB (the rest
  moves to `hub.log.1`).
- **Who starts it:** only sidecars that have been running for at least 20 seconds start the hub,
  so short-lived helper sessions don't host it.
- **Single instance:** while the hub starts, a lock file (`~/.agent-hub/autostart.lock`) holds the
  starter's pid, a sidecar's or the launcher's. Others treat it as stale after 10s, or as soon as
  that process exits. The hub also binds its port before it opens its database, so a rare
  duplicate start exits at once without touching `hub.db`.
- **Throttling:** each sidecar starts the hub at most every 20 seconds, and retries 5 seconds after
  an attempt that started nothing.
- **Lifetime:** the Copilot runtime runs each extension in its own Windows job, and stopping the
  extension also stops everything it started. That's why the sidecar asks Task Scheduler. A hub a
  sidecar starts by itself stops when that session's extensions stop (the session ends, `/clear`,
  reloading extensions, or the app unloading an idle session), and another running session starts
  it again within a few seconds. **Settings → Hub** says how the running hub was started.
- **Opting out:** nothing starts the hub while the kill switch is on. To keep the sidecars from
  starting it, run `npm run install-extension -- --no-autostart`; `npm run uninstall` removes the
  tasks. Setup makes two scheduled tasks of yours and a Start menu entry, and nothing else: no
  Windows service, and no Windows or Edge policy.

The dashboard shows a red **Hub offline** banner while it can't reach the hub, and recovers by
itself.

### Self-update

The hub keeps itself up to date with the team's main: the upstream of the `main` it runs from
(`git branch --set-upstream-to=<remote>/main main`).

- **When:** every 15 minutes in working hours (**Working hours** in Settings → Atlas), unless you
  clear **Update from the team's main** in Settings → Hub. `AGENT_HUB_NO_SELF_UPDATE=1` turns it
  off for one run.
- **How:** it fetches the team's main. When that has new commits `main` can fast-forward to, it
  runs the tests on them in a separate worktree first. Only when they pass does `main` fast-forward,
  and then the hub restarts once: it closes, and the app's start task starts the new one at once,
  outside every session (without the app, a sidecar starts it within a minute).
  When `main` moved some other way after the hub started (a release, or a pull by hand) and has no
  commits the team's main doesn't, the hub restarts once first, so it never runs older code than its
  checkout has.
- **Only when it can restart:** something must start it again: the install's `launch.json` names a
  Node and this checkout's hub that are there, the kill switch is off, and Task Scheduler has the
  app's start task or some session's sidecar is live. It asks before it starts and again right
  before `main` moves; otherwise it waits, and moves nothing; Settings → Hub says why. A hub you
  started by hand without the extension or the app doesn't update itself.
- **Never:** from anything but `main`, by anything but a fast-forward (everything on the team's main
  was approved by its code owner), over uncommitted changes, when `main` has commits of its own, or
  while the release tool holds the lock they share (`.git/agent-hub.lock`).
- **The bell** says what changed (each commit and its author), or which test failed. A failed run
  leaves the hub as it is and isn't tried again until the team's main moves. An update that passed
  its tests but can't land (say, files that aren't committed are where it adds files) is said once,
  in the bell and Settings → Hub, and lands when that's sorted out, without running its tests again.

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

## Curator API (for Atlas)

The curator (Atlas, unless you set another session as the curator) is a scheduled Copilot session
that improves the automatic view. It names and describes agents, picks icons and colours, groups
sessions, writes a short note with a suggested next step, renames tasks and hides noise. It reads
one endpoint and writes one. It never messages other sessions; Atlas does only when you ask, or to
wake an [always-on agent](#always-on-agents).

Every endpoint lives on the hub at `http://127.0.0.1:<port>`.

- **Port:** the `port` field in `~/.agent-hub/hub.json` (default 7788).
- **Authentication:** send `Authorization: Bearer <token>`, where the token is
  `~/.agent-hub/token` with whitespace trimmed. Read the file on each call: after a rotation the
  previous token works for one more hour.
- **What the token may do:** read anything, and write only what an agent writes: the sidecars'
  reports and their messages (`/api/ingest`, `/api/outbox/…`), the curator and Atlas endpoints below
  (`PUT /api/curator/…`, `PUT /api/plan/draft` and `/day`, `POST /api/atlas/check/…`, and Atlas's
  reports on a wake, `POST /api/always-on/wakes/…`, and on restarts, `POST /api/atlas/restarts/…`),
  its jury's votes (`PUT /api/jury/votes`), and new items on your list
  (`POST /api/planner/priorities`). Every other write (answers, messages, tasks, reviews, settings,
  opening a session, marking an agent always-on, acting on the jury's votes or letting a kind go
  ahead without a click, your plan's actions) needs your signed-in browser and gets `403` with the
  token. The token never signs a browser in.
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
  "hub": { "version": "0.5.0", "item_cutoff_days": 3 },
  "curator": { "curator_session_id": "…", "overlay_generated_at": "…" | null, "overlay_received_at": "…" | null },
  "orchestrator_session_id": "…" | null,      // Atlas's session: Ask Atlas goes there (one Atlas since 0.9)
  "planner_session_id": "…" | null,         // Atlas: planner_session_id, else the curator (0.5)
  "atlas_sends": [{ "session_id": "…", "title": "…" | null, "at": "…", "text": "…" }],   // today's messages from Atlas, found by its agent-<id> source
  "always_on": [{                           // the agents the user marked always-on (0.13)
    "agent_key": "…", "name": "…", "session_id": "…" | null,
    "state": "working" | "idle" | "needs" | "stopped" | "no-session" | "archived" | "gone" | "unknown",
    "last_activity_at": "…" | null,
    "today": { "now_line": "…" | null, "todo": { "done": 3, "total": 5, "current": "…" } | null, "intents": ["…"], "results": ["…"] },
    "loop": {                               // with the loop check (0.13.1): its loop outside the chat, else null
      "missing": false, "last_activity_at": "…" | null,
      "last_pass": { "started_at": "…", "completed_at": "…", "outcome": "completed" } | null,
      "passes_today": 12, "failed_today": 0, "failing_in_a_row": 0
    } | null,
    "bubble": { "text": "…", "at": "…" } | null,
    "bubble_due": true                      // it (or its loop) did something today since its bubble: write a new one (PUT /api/curator/bubbles)
  }],
  "allowed": {
    "icons": ["briefcase", "chart", "megaphone", "building", "people", "scale", "code", "bug", "sparkle", "robot", "book",
              "shield", "calendar", "mail", "search", "rocket", "flask", "database", "clock", "repeat", "chat", "globe"],
    "colors": ["green", "purple", "orange", "slate", "blue", "yellow", "pink", "teal", "red", "indigo"],
    "note_action_types": ["message", "open_task", "open_url", "dismiss"],
    "suggestion_types": ["agent", "task", "start_agent", "only_you"],
    "cant_reasons": ["blocked", "someone_else", "no_time"]
  },
  "counts": { "needs_you": 2, "to_review": 9, "asks_you": 2 },   // the totals every page shows (0.7); asks_you is part of to_review (0.11)
  "requests": {                             // people's requests, from the Secretary's feed (0.17): take the day's asks from here, not Teams or email
    "feed": { "state": "ok" | "none" | "missing" | "invalid" | "too_big", "updated_at": "…" | null, "version": 1 | 2 | null },
    "coverage": { "listed": true, "stale": false, "sources": [{ "source": "dm", "checked_at": "…" | null, "ok": true, "stale": false, "note": "…" | null }] } | null,
    "counts": { "open": 6, "waiting": 1, "fyi": 3, "done": 2 },   // never part of needs_you
    "open": [{ "id": "…", "source": "dm" | "group" | "mention" | "email" | "teams", "from": "…", "where": "…", "text": "…", "next": "…" | null, "owner": "…" | null,
               "due": "…" | null, "priority": "urgent" | "today" | "week", "status": "open", "at": "…", "link": "https://…", "why": "…", "from_your_plan": true }],   // at most 40; from_your_plan: an ask your plan carries that the feed doesn't have
    "waiting": [ …same shape, status "waiting" or "delegated", at most 15… ]
  },
  "today": { … },                           // the user's day (0.5): see "Atlas and the day" below
  "due": { … },                             // what to write now
  "week": { … },                            // only while a weekly review is due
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
    "schedules": [{ "name": "…", "text": "Daily at 9:00 AM", "next_run_at": "…" | null, "last_run_at": "…" | null, "stalled": false }],   // stalled = overdue: more than 5 minutes past next_run_at
    "tools": [{ "name": "kusto", "kind": "mcp" | "repo", "count": 12 }],
    "note": { "text": "…", "actions": [ … ] } | null,          // the note currently shown (null once dismissed)
    "user_overrides": { "name": null, "description": null, "icon": null, "color": null }   // user's edits always win
  }],
  "tasks": [{                                 // session tasks only (a Project's coordinator and sub-sessions too), newest first, at most 200
    "id": "<session id>", "agent_key": "…", "title": "…", "one_liner": "…",
    "column": "needs" | "working" | "review" | "done",
    "state": "working" | "needs_input" | "idle" | "done" | "error" | "offline",
    "needs": [{ "kind": "question" | "plan" | "elicitation" | "permission", "text": "…" }],
    "result": {
      "kind": "handoff" | "task_complete" | "message" | "error", "preview": "…",
      "prs": ["https://…"],                   // the PRs its session opened (0.11: never one it only mentions)
      "pr_states": [{ "url": "https://…", "state": "open" | "draft" | "merged" | "closed" | null }],
      "asks_user": { "question": "…", "by": "hub" | "atlas" } | null,   // it leads To review as Asks you
      "routine": true                       // present when a clean scheduled run folded into Routine runs
    } | null,
    "last_event_at": "…", "prompted_at": "…" | null, "hidden": false, "flagged": false
  }],
  "sessions": [{                              // newest first, at most 150
    "id": "…", "title": "…", "title_source": "user" | "agent" | "auto" | null, "agent_key": "…" | null, "type": "<the app's session type, e.g. project, agent, workflow, cli_session>" | null,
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
    "hidden": false,                        // optional
    "asks_user": true                       // optional: its latest result asks the user something (true, or the question, ≤ 300 chars)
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
    goes to `session_id`, else the agent's target session, else Atlas.
  - `open_task` and `open_url` only navigate.
- **User edits:** the user's name, description, icon and colour edits, flags and hides always win
  (see `user_overrides`).
- **Live state:** live state always wins. A curated `hidden` can't hide an agent that needs the
  user.
- **Asks you:** `asks_user` puts a task's latest result under **Asks you** at the top of To review,
  quoting the question you give (or the hub's guess at it). It applies to a result older than the
  overlay's `generated_at`, so a newer result needs a new look. It never makes anything Needs you,
  and `false` changes nothing: the hub's own guess stands.

### `POST /api/curator/refresh`

The dashboard's **Refresh** button calls this. It queues one ordinary user message,
`Refresh the Agent Hub agents and tasks (requested from the dashboard).`, to `curator_session_id`.
The message is deduplicated for 15 minutes. The response is
`{ "ok": true, "deduplicated": bool, "message": {…} }`, or `409` when no curator is set. Starting
the day, and adding or rewording a priority after that, sends the same message if a priority still
waits for a match: the user's action, not the hub's.

### Atlas and the day (0.5)

Atlas plans the user's day; the curator matches priorities, drafts the diary and the weekly review.
Until `planner_session_id` is set, both are the curator's session. They read the same context and
write through the endpoints below.

**Context: `today`**

```jsonc
"today": {
  "date": "2026-11-24", "weekday": "Tuesday", "started": true, "finished": false, "muted": false,
  "started_by": "clock" | "you" | null,      // "clock": the plan time came and the day had a plan
  "kept_by_user": false,                      // the user pressed Keep this plan
  "finished_by": "you" | "night" | null,      // "night": it closed itself
  "priorities": [{
    "id": "<uuid>", "text": "Ship the export", "why": "Due today" | null,
    "origin": "you" | "agent" | "atlas" | "hub",  // "agent": one of the user's agents added it with the token
    "status": "open" | "done" | "pushed" | "dropped" | "blocked",
    "mine": false, "links": [{ "agent_key": "…" } | { "task_id": "…" }], "live_status": "working" | … | null,
    "user_set": ["text", "mine", "links"],     // changed by the user: revisions leave these alone
    "cant": { "reason": "no_time", "note": "…" } | null, "pushed_to": "2026-11-25" | null,
    "slips": 0, "carried": false, "position": 1,
    "suggestions": [{ "type": "agent", "agent_key": "…", "reason": "…", "source": "curator" | "atlas" | "hub" }],
    "dismissed": ["agent:…"],
    "mark": { "status": "done" | "dropped", "from": "chat" | "atlas", "rev": 3, "at": "…" } | null,   // your soft mark
    "created_at": "…", "updated_at": "…", "matched_at": "…" | null
  }],
  "carryovers": [{ "id": "…", "text": "…", "from_date": "…", "status": "open" | "pushed" | "blocked", "pushed_to": "…" | null, "cant": {…} | null, "slips": 0, "idle_workdays": 1 }],
  "backlog_count": 12,                        // leftovers nobody touched for 3 workdays; the weekly review clears them
  "backlog": [{ "id": "…", "text": "…", "from_date": "…", "slips": 0 }],   // the newest 20: pick one only when the user asks
  "removed": ["<priority id>"],              // the user deleted these today: don't propose them again
  "plan": {
    "revision": 2,                            // the applied revision; write your next one against it
    "source": "atlas" | "hub" | null,         // "hub": its fallback, while you haven't drafted
    "accepted": true,                         // the day has started
    "summary": "…" | null,
    "deferrals": [{ "priority_id": "…", "to": "tomorrow", "reason": "…" }],
    "pending_revision": 3 | null,             // waiting for the user's Apply
    "history": [{ "revision": 1, "at": "…", "kind": "fallback" | "draft" | "reply" | "chat" | "midday" | "update", "state": "applied" | "pending" | "dismissed" | "undone" | "superseded", "changes": "…" | null, "in_reply_to": "…" | null }],
    "next_revision": { "applies": "at once" | "after the user's Apply", "because": "…" },
    "limits": { "items": 7, "picks": 5, "marks": 5 }
  },
  "user_prompted_at": "…" | null,             // the user's last own message to you (your chat, Ask Atlas, a direction)
  "directions": [{ "id": "<uuid>", "text": "Move the doc to tomorrow", "at": "…", "status": "queued" | "sent" | "delivered" | "waiting" | "applied" | "failed", "revision": 1, "applied_revision": 2 | null }],
  "day": {                                  // filled by Atlas (WorkIQ: calendar); kept in hub.db only, never logged
    "summary": "…" | null,
    "meetings": [{ "start": "10:00", "end": "10:30" | null, "title": "Standup" }],
    "asks": [{ "source": "email" | "teams", "from": "Robin Sample", "summary": "Can you review the rollout plan?", "link": "https://…" | null }],   // before 0.17; people's requests are in `requests` now
    "notes": "…" | null
  } | null,
  "inputs": {                                 // what to weigh when planning
    "needs_you": [{ "item_id": "…", "agent_key": "…", "task_id": "…", "type": "question", "text": "…", "since": "…" }],
    "unreviewed": [ …same shape, results and PRs… ],
    "in_flight": [{ "task_id": "…", "agent_key": "…", "title": "…", "one_liner": "…", "progress_pct": 40 }],
    "queued_runs": [{ "task_id": "…", "agent_key": "…", "title": "…", "starts_at": "…" }],
    "flagged": [{ "kind": "agent", "agent_key": "…", "name": "…" } | { "kind": "task", "task_id": "…", "agent_key": "…", "title": "…" }]
  },
  "diary": { "source": "hub" | "curator" | "you", "markdown": "…", "drafted_at": "…" | null, "edited_at": "…" | null, "finished_at": "…" | null },
  "focus_goals": ["…"]                        // accepted in last week's review
}
```

**Context: `due` and `week`**

```jsonc
"due": {
  "plan": "2026-11-24" | null,           // no draft from you yet (the hub's fallback doesn't count): weekdays from the plan draft time (8:00) until half an hour before the check-in, or within an hour of a plan job going out
  "midday": "2026-11-24" | null,         // the day started and something's open, no midday revision yet: from half an hour before the check-in until an hour after it, or within an hour of a midday job going out
  "directions": ["<direction id>"],      // the user's directions with no revision answering them yet
  "matches": ["<priority id>"],          // open, unlinked, not the user's own, and not looked at since they last changed
  "diary": "2026-11-24" | null,          // from half an hour before wrap-up, until the user writes their own
  "weekly_review": "2026-11-23" | null   // the week's Monday: from half an hour before the review time, until drafted
},
"week": {                                // only while due.weekly_review is set
  "start": "2026-11-23",
  "days": [{ "date": "…", "priorities": [{ "id", "text", "status", "mine", "links", "cant", "pushed_to", "slips", "carried" }], "diary": "…" | null, "closed_by": "you" | "night" | null }],
  "summary": { "planned": 13, "done": 10, "slipped": [{ "text", "slips", "status" }], "blocked": [{ "text", "day", "reason", "note", "days" }], "effort": [{ "agentKey", "name", "tasks", "prs", "tokens" }] },
  "backlog_count": 12,                   // accepting the review clears these
  "review": { "markdown": "…", "source": "hub" | "curator" | "you", "focus_goals": ["…"], "accepted_at": "…" | null }
}
```

**`PUT /api/plan/draft`** (Atlas): writes a revision of the day's plan.

```jsonc
{
  "date": "2026-11-24",                  // optional: today (or a later day)
  "revision": 1,                          // required: today.plan.revision as you read it; anything else is 409
  "in_reply_to": "<direction id>",        // when answering the user's direction
  "kind": "midday",                       // optional: "draft" (default) or "midday"
  "changes": "Moved the doc to tomorrow", // required with in_reply_to or revision > 0: one line, ≤ 200
  "summary": "A focused day: ship the export, then writing", // optional, ≤ 200
  "priorities": [{                        // at most 7, with at most 5 picks: new ones, leftovers, and the hub's or your untouched picks
    "id": "<priority id>",                // keep, reword or reorder an existing priority, or carry in a leftover; omit for a new one
    "title": "Ship the export",           // required, ≤ 200
    "why": "Due today",                   // optional, ≤ 200
    "owner": "you" | "new_agent" | "<agent key>",   // give every item one
    "agent_keys": ["…"], "task_ids": ["…"],         // optional extra links to suggest, ≤ 8 each
    "new_agent_name": "UI helper"         // optional, with owner "new_agent"
  }],
  "deferrals": [{ "priority_id": "…", "to": "tomorrow" | "next_week" | "2026-11-30", "reason": "…" }],   // ≤ 10
  "marks": [{ "priority_id": "…", "status": "done" | "dropped" }],   // ≤ 5, today's open or flagged items, only when the user asked in chat
  "day": {                                // optional; null clears it. At most 20 meetings and 20 asks
    "summary": "…", "notes": "…",
    "meetings": [{ "start": "10:00", "end": "10:30", "title": "Standup" }],
    "asks": [{ "source": "email" | "teams", "from": "…", "summary": "one line", "link": "https://…" }]   // leave out since 0.17: Today's queue folds them in
  }
}
```

- **When it applies (D7):** at once before the day starts; at once when it's Atlas's first draft and
  the hub's fallback is untouched (it replaces it); at once when it's Atlas's first revision within
  30 minutes of the user's own message to it (typed in its chat, Ask Atlas, or the direction it
  answers). Otherwise it waits for the user's **Apply** (`state: "pending"`), and a newer revision
  replaces a pending one. `today.plan.next_revision` says which applies now.
- **Picks:** a draft may pick at most 5 items the day doesn't have from the user or their agents
  (new ones, leftovers, and untouched picks of the hub's or Atlas's); more is a 400. The user's and
  their agents' own items never count and are never withdrawn.
- **Marks** change status softly when the revision applies: the dashboard shows **Done from your
  chat** (or **by Atlas** when the user applied it) with **Undo**, and undoing the revision takes
  them back. A mark never deletes anything.
- **What survives a revision:**
  - The user's wording, "mine" and links stay. Their order stays once they've reordered.
  - So do the wording and "mine" they set on an earlier day's copy of an item carried in (0.18.1):
    `user_set` lists them, and carrying such an item in under a new `title` keeps their wording.
  - Priorities the user removed aren't added back.
  - The user's own priorities stay.
  - Your untouched proposals, and the hub's untouched picks, that a revision no longer lists are
    withdrawn (a withdrawn leftover waits as a leftover again), unless the revision suggests
    deferring them: those stay until the user moves them.
- **Owners and links are suggestions:** they show as chips, and only the user links an agent or
  starts one.
- **The response** is `{ "ok": true, "date", "revision", "state": "applied" | "pending",
  "kind", "applied_because": "early" | "replaces" | "prompt" | null, "note"?, "unknown_agent_keys": [],
  "unknown_task_ids": [], "unknown_priority_ids": [] }`. Unknown ids are dropped, not fatal.

**Other writes**

| Endpoint | What it does |
| --- | --- |
| `PUT /api/plan/day` `{ date?, day }` | Sets or clears (`null`) the **Your day** block on its own. |
| `PUT /api/curator/priority-matches` `{ date?, matches: [{ priority_id, suggestions: [{ type, agent_key? \| task_id?, agent_name?, reason? }] }] }` | Link suggestions (at most 4 per priority) for priorities in `due.matches`. Each listed priority's suggestions replace its earlier ones. Reports `unknown_priority_ids`, `unknown_agent_keys` and `unknown_task_ids`. |
| `PUT /api/curator/diary-draft` `{ date, markdown }` | The day's diary draft (Markdown, ≤ 20,000 characters). Never a future day. |
| `PUT /api/curator/weekly-review-draft` `{ week, markdown, focus_goals? }` | The week's review draft. `week` is its Monday; `focus_goals` has at most 5 strings, 3 is the aim. |
| `POST /api/atlas/check/{id}` `{ meetings? }` | Atlas's answer to a **Check** (see below); the WorkIQ check sends only a meeting count. |
| `GET /api/atlas/instructions` | Atlas's standing instructions ([docs/atlas.md](docs/atlas.md)), as Markdown. |

**Acting on your agents.** Atlas messages or renames another session only when you ask, in Ask
Atlas or in its own chat, and lists each message it sent in its reply and in the evening diary. It
messages through the app's `send_session_message`, so the message arrives from Atlas, not as your
own words. To rename, it renames the agent on the dashboard and asks the session to rename itself;
names you set in the app stay as they are. The hub can't rename a session in the app itself. Your
always-on mark is a standing request of this kind: Atlas wakes that agent when the hub's wake job
says it stopped, and says so ([Always-on agents](#always-on-agents)). See
[docs/atlas.md](docs/atlas.md).

### Atlas's schedule

The hub schedules Atlas itself: it wakes Atlas's session for the jobs below. This is the one
exception to "the hub never messages a session by itself".
- **What it sends:** fixed texts only, and only to the planner session.
- **How it's marked:** each one is an automation turn, `source: "automation-agent-hub"`, which
  carries no human authority and never counts as the user's prompt.
- **Delivery:** at most one at a time: the next job waits until Atlas has picked up the last one
  and finished its turn. Daily jobs go before a curation pass. Only through a sidecar 0.5 or later
  (older ones can't set the source), and never with the kill switch on. Every send is logged.

| Job | When (weekdays, configurable) | Text starts with |
| --- | --- | --- |
| `plan` | From the plan draft time (8:00) until half an hour before the check-in, while there's no draft from Atlas (the hub's fallback plan doesn't count) | `[Agent Hub schedule: plan, <date>] Draft today's plan…` |
| `midday` | From half an hour before the check-in until an hour after it, if the day started (it does by itself at the plan time once there's a plan) and something's open | `[Agent Hub schedule: midday, <date>] Midday re-plan…` |
| `diary` | From half an hour before wrap-up until 9 PM | `[Agent Hub schedule: diary, <date>] Draft today's work diary…` |
| `weekly` | From half an hour before the weekly review time until 9 PM, on its day | `[Agent Hub schedule: weekly, <date>] Draft this week's review…` |
| `curate` | Every 30 minutes from 8:00 to 18:00, only if sessions other than Atlas's changed since its last overlay | `[Agent Hub schedule: curate, <date>] Curation pass…` |
| `check` | When you press **Check Atlas** in Settings | `[Agent Hub schedule: check, <date>] Agent Hub automation check…`, asking for one shell call to `POST /api/atlas/check/<id>` |
| `check_workiq` | When you press **Check WorkIQ** in Settings | `[Agent Hub schedule: check_workiq, <date>] Agent Hub automation check (WorkIQ)…`: one read-only WorkIQ call for today's meetings, then the same shell call with `{ "meetings": <count> }` (only the count reaches the hub) |
| `wake` | When an [always-on agent](#always-on-agents) has been stopped for 5 minutes in working hours | `[Agent Hub schedule: wake, <date>] Always-on wake…`: one shell call to read the wake (`GET /api/always-on/wakes/<id>`), its message sent to its session with `send_session_message`, queued, then one shell call to report back. The text names no agent or session: the wake stays in the hub. |
| `restart` | When you turned restarts on and sessions an app restart cut off are due (see [Atlas, your session manager](#atlas-your-session-manager)) | `[Agent Hub schedule: restart, <date>] Restart sessions an app restart or crash cut off mid-task…`: one shell call to read the batch (`GET /api/atlas/restarts/<id>`), each message sent with `send_session_message`, queued, then one shell call to report back. The text names no session. |

- **When Atlas can't take a job** (it isn't running, its sidecar is too old, or the kill switch is
  on), the job is marked missed, not queued. It stays due while its window is open and goes out
  once Atlas can take it, so a plan job missed at 8:00 reaches Atlas when it's back before 13:30.
  Each job goes out at most once a day; a message that expired before Atlas's sidecar picked it up
  never reached Atlas, so it counts as missed again. Once the window closes, a missed job stays
  missed. Curation passes aren't recorded as missed; the next slot covers them.
  - While Atlas isn't running at plan time, the page shows **Atlas is offline** with **Open in Copilot**.
  - **Notification:** a daily job (`plan`, `midday`, `diary` or `weekly`) that's still missed
    because Atlas isn't running 10 minutes after it came due gets one Windows notification, such
    as **Open Atlas to plan your day**. Jobs announced at the same time share one. Clicking it
    opens Atlas in the Copilot app (`ghapp://sessions/<id>`), and the job goes out once Atlas is
    running. Each job also gets an entry in the bell; with notifications off or today muted, only
    the bell. A job missed because of the kill switch or an old sidecar isn't announced.
- **Atlas's session must be loaded:** Atlas gets jobs only while its session is loaded in the
  Copilot app. After the app restarts, open Atlas once, or set up a wake-up automation (see
  [Waking Atlas](#waking-atlas)).
- **Windows:** a job whose condition doesn't hold yet is recorded as **waiting**, with why (such as
  "nothing open"). When its window passes unsent, it's **skipped** with that real reason, or with
  "it never got a turn" when the hub was down or Atlas busy the whole time. Nothing is sent late. A
  message nobody picks up within 10 minutes expires. Nothing runs between 9 PM and 7 AM.
- **The texts:** the plan, midday, diary and weekly jobs ask Atlas to end its reply with a
  three-line summary (what it did, what waits on you, what's next), so its chat in Copilot says
  how the job went.
- **Settings:** the **Atlas** card shows the recent jobs, with their reasons, and turns the schedule
  off.

### Waking Atlas

A wake-up automation messages Atlas a few minutes before its jobs, so its session is loaded when
they come due. To set one up, create an app-wide automation in the Copilot app:
- **Schedule:** cron `55 7,12,16 * * 1-5`: weekdays at 7:55 AM, 12:55 PM and 4:55 PM, before the
  plan, midday and diary jobs (the Friday review runs until 9 PM, so the 4:55 PM run covers it).
  If you change the planning times, keep each run a few minutes before its job.
- **Mode:** autopilot, so the run can send its message without asking.
- **Prompt:** replace `<atlas-session-id>` with Atlas's session id (Settings, **Atlas** card):

  ```text
  You are a wake-up alarm for Atlas, the Agent Hub planner. Send this exact message to session
  <atlas-session-id> with send_session_message, as a plain queued message (don't interrupt):

  Agent Hub wake-up: no action needed. Reply "awake" and stop.

  Then stop. Don't read files or run commands, and don't message any other session.
  ```

  The send must not interrupt: the app only lets a session interrupt sessions it coordinates, and
  refuses the whole message otherwise, while the run still ends as completed.

  The app unloads a session's runtime some time after its last turn, and an unloaded Atlas gets
  nothing from the hub (its jobs need its sidecar) until something messages it, which can leave it
  down for hours between wake-ups. Since 0.15 the hub says when a wake is worth it, so the
  wake-up can run every 15 minutes in working hours (cron `5,20,35,50 8-17 * * 1-5`) on a light
  model, and message Atlas only when `wake_needed` is true: Atlas isn't running and a job waits for
  it. Most runs send nothing. Each run makes one call first:

  ```text
  Run this PowerShell command once:
  $t = Get-Content (Join-Path $env:USERPROFILE '.agent-hub\token'); (Invoke-RestMethod -Uri 'http://127.0.0.1:7788/api/atlas/health' -Headers @{ Authorization = "Bearer $t" }).atlas | ConvertTo-Json
  If "wake_needed" is true, send this exact message to session <atlas-session-id> with send_session_message, as a plain
  queued message (don't interrupt): Agent Hub wake-up: no action needed. Reply "awake" and stop.
  If it's false, or the command fails, send nothing. Then stop.
  ```

  The prompt keeps `Agent Hub wake-up` and Atlas's session id, so the hub still knows the
  workflow, and a run that finds Atlas live sends nothing.

How the hub treats it:
- **Recognized by what it does:** an app-wide automation whose prompt contains `Agent Hub wake-up`
  and Atlas's session id is Atlas's wake-up, whatever its name.
- **Judged by outcome:** a run counts only if Atlas came up within 5 minutes of it: Atlas got the
  run's message, or its sidecar was live. A run that checked `GET /api/atlas/health` and was told
  no wake was needed reads as **nothing waited** (0.15). Otherwise **Schedule**, the **Atlas** card,
  Today and the missed-job notification say **Didn't wake Atlas**, with what the run's last tool
  said.
- **Shown once:** on **Schedule**, tagged **Wakes Atlas**, with its cadence, its last run (on
  schedule, at app start or by hand), whether it's overdue and whether its last run woke Atlas. It
  counts in **Overdue**.
- **Plumbing, not work:** it isn't an agent. Its runs stay out of Your AI team, the pipeline, the
  review queue, Today, the diary, the weekly review and usage, and don't trigger a curation pass.
- **If a run doesn't happen,** the automation shows under **Overdue**, and the missed-job
  notification still offers to open Atlas.

### Settings: `GET /api/settings` and `PUT /api/settings`

```jsonc
{ "curator_session_id": "…" | null, "planner_session_id": "…" | null, "orchestrator_session_id": "…" | null, "legacy_orchestrator_session_id": "…" | null, "orchestrator_name": "Atlas", "item_cutoff_days": 3, "requests_feed": "C:\\…\\messages.json" | null }
```

- **Partial updates:** `PUT` accepts any subset of these fields.
- **Clearing values:** `null` clears a session id, or resets the name or cutoff to its default.
  With no `planner_session_id`, Atlas is the curator's session.
- **The Secretary's feed (0.17):** `requests_feed` is the absolute path of a `.json` file, or
  `null` to find the newest one under session-state (see
  [Needs you from people](#needs-you-from-people)). Only a signed-in browser can set it.
- **One Atlas (0.9):** `orchestrator_session_id` reads as Atlas's session. Writing a session id to
  it sets `planner_session_id`; writing `null` forgets the separate orchestrator from before 0.9,
  which `legacy_orchestrator_session_id` shows until then.
- **Cutoff range:** `item_cutoff_days` must be from 0.25 to 90.
- **Command line:** `npm run atlas -- <id>` and `npm run curator -- <id>` print
  `http://127.0.0.1:<port>/#/settings?atlas=<id>` (or `?curator=<id>`): Settings opens with that
  session filled in, and saves it when you press **Save**.
- **Removed endpoint:** `PUT /api/items` (0.2) returns `410 Gone`.

## Dashboard API

The browser uses these with its cookie. With the agent token, scripts can read them all but write
only `POST /api/planner/priorities`; every other write here needs a signed-in browser (see
[Curator API](#curator-api-for-atlas)). The always-on endpoints are in
[Always-on agents](#always-on-agents).

**Signing in and access**

| Endpoint | What it does |
| --- | --- |
| `GET /healthz` | No sign-in needed: `{ ok, version, pid, home }`, with `starting: true` while the hub starts. `home` is a short hash of the hub home's path, so a launcher can tell its own hub from another home's on the same port. |
| `GET /login?code=<code>[&next=#/<page>]` | Signs this browser in with a single-use link: the Agent Hub window's, or one from `npm run url`. Each code works once, within its time (15 minutes from `npm run url` unless `--valid` says otherwise; 2 minutes for the window's). Then it goes on to `next`, a page of the dashboard such as `#/review`. A browser that's signed in already just goes on, and the code is spent all the same. `401` for a used, expired or unknown code, and `403` for `?token=`: the agent token can't sign a browser in. |
| `GET /api/access` | Your signed-in browsers (`id`, `name`, `current`, `createdAt`, `lastSeen`) and the agent token's `fingerprint` and `rotatedAt` |
| `POST /api/access/sign-out-others` | Signs out every browser but this one |
| `POST /api/access/rotate-token` | Writes a new agent token. Sidecars and Atlas read the file again, and the previous token works for one more hour. `npm run rotate-token` does the same. |
| `GET /api/app` | What `npm run setup` made, as Task Scheduler says now (asked at most every 30 seconds): `{ app: { windows, setUp, startedBy, atSignIn, tasks: { signin, start }: { name, exists }, startMenu, edge, runsHere } }`. `startedBy` is how this hub was started: `signin`, `start` (its start task), `open` (the Start menu), `sidecar` or `hand`. `runsHere` is false when the tasks start another folder's launcher, or a Node that's gone: run setup again. |
| `PUT /api/app` `{ atSignIn }` | Your browser only: whether the Agent Hub window opens when you sign in to Windows (the hub starts then either way). `409` before `npm run setup`. |

**State and sessions**

| Endpoint | What it does |
| --- | --- |
| `GET /api/state`, `GET /api/stream` (SSE `state` and `tick` events) | The whole page model: `{ hub, settings, orchestrator, curator, model: { agents, tasks, review, scopes, schedule, usage, counts, reconcile }, planner, home, requests, atlas, alwaysOn }`. `alwaysOn` holds the always-on agents ([Always-on agents](#always-on-agents)), and an always-on agent in `model.agents` has `alwaysOn: true`. `counts.needs` and `counts.review` are the Needs you and To review totals every page shows, and `counts.asks` how many of To review ask you something; `review.items` lists them, requests first, then the results that ask you (`ask: { text, by }`), each result with its `line` and the `prs` its session opened (`{ url, repo, number, state }`); type `automation` is a blocked automation, with `next`. `review.routine` folds clean scheduled runs: one entry per agent with its `runs` and `last` run. A working task, its agent and a Project's card carry `todo` (`{ done, total, current }`) when the task keeps a todo list: the only progress the page shows ("3 of 5 steps"). `scopes.today`, `week`, `flagged` and `all` each list `agents` (keys), `tasks` (card ids), their share of the totals (`needs`, `review`) and the requests they leave out (`moreNeeds`). `reconcile` counts the sessions waiting on you and any not shown (`notShown`, always 0). `schedule` entries carry their `latestRun`, whether they're `failing` or `blocked` (`trust` or `permission`), and the `next` step. `planner` is the Today page (priorities, each with `looksDone` or `dropHint` when its links show it, Atlas's plan, carry-overs, diary, week, `monday` on a Monday while last week's review isn't kept, nudges, settings); `home` is the one-page home (`totals`, `needs`, `toReview`, `olderResults`, `working`, `workingEarlier`, `done`, `overdue`, `note` with its `top`, `meetings`, `asks` (the top 3 of the requests queue) and `asksMore`, and `list`; hub/home.mjs); `requests` is Today's Needs you from people (0.17, hub/requests.mjs): `feed` (`path`, `auto`, `state`, `looking`, `lost`, `since`, `readAt`, `items`, `version`, `updatedAt`), `coverage`, and `open`, `waiting`, `fyi` and `done` with their `counts` (a request you marked done is in `done` with `marked`: `{ at, status }`, when you marked it and what it was before; `alias` lists the ids of Atlas's plan asks that fold into a row; `rev` moves with each mark you set or take back); `model.usage.agents` has Atlas's own row (`key: "atlas"`); `atlas` is Atlas's session, whether it runs and can take the schedule, its recent jobs, its `jobs` over the last 5 workdays, today's `curation` and its wake-ups (`wake`: each run `woke`, `pending` or `missed`, with the reason). The stream sends `state` on every change and a `tick` every 15 seconds: `{ now, computedAt, appDb: { ok, at, error, triedAt }, liveSidecars }`. |
| `GET /api/sessions` | Every session in view, newest activity first: `{ sessions: [{ id, title, state, live, lastEventAt, run }], liveSidecars }`. `run` marks workflow runs and wake-ups, which Settings' pickers leave out. |
| `POST /api/sessions/{id}/messages` `{ text, mode: "immediate" \| "enqueue" }` | **Steer now** or **Queue** |
| `POST /api/sessions/{id}/abort` | **Stop** the current turn (live sessions only) |
| `POST /api/open-in-copilot` `{ session_id }` | **Open in Copilot**: the hub opens `ghapp://sessions/<id>` with the OS handler for the scheme, and reads that session's result if it's in To review. For a session in a workspace (a repository or folder session, a Project's own sessions such as Atlas among them) `<id>` is the workspace's id, which the app switches to; for a chat or a Project it's the session's own. `session_id` may name the workspace too. Returns `{ ok, url, read }`, where `read` is the task id it marked (for Undo), or `null`. `400` unless `session_id` is a UUID, `404` unless the hub knows the session, `502` if the handler couldn't be started. |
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
| `POST /api/tasks` `{ text, agent_key: <key> \| "orchestrator" \| null, repo? }` | **New task**. It goes to the agent's target session, or to Atlas ("orchestrator": Let Atlas decide). |
| `GET /api/tasks/{id}` | Task detail: steps, results, pending prompts and activity |
| `POST /api/tasks/{id}/review` `{ action: "reviewed" \| "opened" \| "reopen" \| "hide" \| "unhide" \| "rename", title? }` | Review actions. `opened`: a page opened the result in Copilot some other way. `reopen` puts a result back in To review, past a later prompt or the PR's end, until a newer result. A Project card's id stands for its coordinator's task. |
| `POST /api/tasks/{id}/flag` `{ flagged }` | Flag or unflag a pipeline card (a Project's card is `project:<coordinator id>`) |
| `POST /api/tasks/{id}/send-back` `{ feedback }` | Queues "Changes requested…" with your feedback, and marks the task reviewed |
| `POST /api/review/mark-all` `{ types?, include_asks? }` | Marks results and PRs reviewed (never questions or plans, and not the results that ask you something unless `include_asks` is `true`) |

**Answers and Ask Atlas**

| Endpoint | What it does |
| --- | --- |
| `POST /api/answers` `{ session_id, request_id, kind, response }` | Answers a pending prompt (shapes below). Permissions get `403`, and sessions that aren't running get `409`. |
| `POST /api/orchestrator/ask` `{ text }` | **Ask Atlas**: sends your text to Atlas's session. The reply appears in `state.orchestrator.ask.reply`. |

The `response` shape depends on `kind`:

| `kind` | `response` |
| --- | --- |
| `question` | `{ answer }` |
| `plan` | `{ approved, selectedAction?, feedback? }`. `feedback` is required when `approved` is false. |
| `elicitation` | `{ action: "accept" \| "decline" \| "cancel", content? }` |

**Today and Atlas**

| Endpoint | What it does |
| --- | --- |
| `GET /api/planner`, `GET /api/planner/week?week=<monday>` | The Today page, or one week's review (with its Backlog and what its review cleared) |
| `GET /api/planner/history?days=10` | The last workdays (1 to 30): when each had a plan and from whom, Atlas's daily jobs with their reasons, the wrap-up nudge, and how the day ended. `npm run stats` reads it |
| `POST /api/planner/priorities` `{ text, date?, mine?, agent_key? \| task_id? }` | Adds a priority: yours from the dashboard, one of your agents' with the token. Neither counts against the plan's picks |
| `PATCH /api/planner/priorities/{id}` `{ text?, mine?, done? }`, `DELETE …/{id}` | Edits (your override) or deletes it |
| `POST /api/planner/priorities/{id}/{action}` | `link` and `unlink` `{ agent_key \| task_id }`, `suggestion` `{ key, accept }` (with `accept: false` it also waves off a **Looks done** or **Drop it?** chip, by its `looksDone.key` or `dropHint.key`), `push` `{ to: tomorrow \| next_week \| <date> }`, `cant` `{ reason, note?, then: flag \| tomorrow \| next_week }`, `drop`, `reopen`, `unmark` (undoes Atlas's done or dropped mark), `keep` (a leftover, also from the Backlog or a review that cleared it: **Keep selected**, **Bring back**) and `discard` |
| `POST /api/planner/reorder` `{ ids }`, `POST /api/planner/start`, `POST /api/planner/mute` `{ muted }` | Order, **Keep this plan**, **Mute today** |
| `PUT /api/planner/diary` `{ markdown \| null }`, `POST /api/planner/finish` `{ decisions: [{ id, to }] }`, `POST /api/planner/reopen-day` | The diary, **Finish day**, **Reopen** (a reopened day doesn't close itself again) |
| `PUT /api/planner/review` `{ week?, markdown?, focus_goals? }`, `POST /api/planner/review/accept`, `…/review/reopen` | The weekly review. Accepting clears the Backlog; reopening puts it back |
| `GET`/`PUT /api/planner/settings` | Planning times, notifications and Atlas's schedule: `plan_at`, `checkin_at`, `wrapup_at`, `weekly_day`, `weekly_at`, `notifications`, `atlas_triggers`, `atlas_plan_at`, `work_from`, `work_until`, `curate_every` |
| `POST /api/planner/nudges/read`, `POST /api/planner/notify-test` | Marks today's nudges read; sends a test notification |
| `POST /api/plan/directions` `{ text }` | **Tell Atlas what to change**: a message from you to the planner session |
| `POST /api/plan/revisions/{rev}/apply` \| `dismiss` \| `undo` | A pending revision, or undo the latest applied one |
| `POST /api/plan/deferrals/{priority_id}/keep` | **Keep** on one of Atlas's deferrals |
| `POST /api/atlas/check` `{ kind: "hub" \| "workiq" }` | **Check Atlas** or **Check WorkIQ** (see Atlas's schedule) |
| `POST /api/requests/mark` `{ id, done }` | **Mark done** (`done: true`) on a request in Today's Needs you from people, by its `id` in `requests`; **Reopen** and **Undo** (`done: false`). Only a signed-in browser. `404` for a request the queue doesn't have, `409` for one the feed already says is done. Returns `{ ok, id, done, marked_at }` (`reopened` for `done: false`). Never writes to the Secretary's file. |
| `GET /api/requests/marks` | Also with the agent token, for the Secretary: `{ marks: [{ id, marked_at }] }`, the feed's requests you marked done that are still marked (a mark ends when the person writes again, or once the feed says done). |

## Stop, disable, uninstall

| Goal | Command |
| --- | --- |
| Stop the hub | `Ctrl+C`, or stop the process in `~/.agent-hub/hub.json`. A sidecar starts it again within about a minute, and so does opening Agent Hub from the Start menu. |
| Kill switch | `npm run disable` creates `~/.agent-hub/disabled`. Within about 15s, sidecars stop reporting, delivering and auto-starting, and neither Windows sign-in nor the Start menu starts the hub. `npm run enable` turns them back on. |
| Keep the window from opening at sign-in | Clear **Open the Agent Hub window when I sign in to Windows** in **Settings → Hub**, or `npm run setup -- --no-window-at-sign-in` (`--window-at-sign-in` undoes it). The hub still starts. |
| Turn off auto-start by sidecars only | `npm run install-extension -- --no-autostart` |
| Remove the app | `npm run uninstall`: the two tasks, the Start menu entry, the sidecar and `launch.json`, and it stops the hub. Your data in `~/.agent-hub` stays. If you pinned Agent Hub to the taskbar, unpin it there (right-click, **Unpin from taskbar**). |
| Uninstall the sidecar only | `npm run uninstall-extension`, or `Remove-Item -Recurse -Force "$HOME\.copilot\extensions\agent-hub"`. It keeps `launch.json` while the app uses it. |
| Remove all hub data | Delete `~/.agent-hub`. This removes the token and sign-in key, `hub.db`, overrides, curator data and logs. |

## Safety model

- **Local only:** the hub listens on `127.0.0.1`, and every API call needs one of two credentials.
  - **Your browser:** a sign-in link works once, within its time, and sets a random
    `SameSite=Strict`, `HttpOnly` cookie for that browser (the hub keeps only its hash). The Agent
    Hub window opens at a fresh 2-minute link each time, which the app's launcher makes with the
    hub's sign-in key; `npm run url` makes 15-minute ones. A browser that's signed in already only
    spends the link. Each new sign-in shows in the bell. **Settings → Access** lists the browsers
    and signs out the others.
  - **The agent token** in `~/.agent-hub/token`, which the sidecars and Atlas send as a bearer
    token. It reads, reports and writes what agents write: their messages, Atlas's drafts and
    checks, and new items on your list. Answers, messages, tasks, reviews, settings, opening a
    session and your plan's actions need your browser, so a session that reads the token still
    can't act as you. Writes are logged with their caller (your browser or the agent token), except
    the sidecars' routine reports.
  - **Rotation:** **Settings → Access** or `npm run rotate-token` writes a new agent token; the
    previous one works for another hour while sidecars and Atlas pick up the new one.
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
  back**, **Ask Atlas**, a confirmed note action, plan directions, and **Refresh** for the
  curator. Each message is delivered at most once and never retried automatically. The one
  exception is [Atlas's schedule](#atlass-schedule): fixed texts to the planner session alone, sent
  as automation turns (`source: "automation-agent-hub"`) that carry no human authority, through
  0.5 sidecars only, one at a time, never with the kill switch on.
- **Always-on wakes:** an always-on agent is woken by Atlas, never by the hub, and only because you
  marked it in your signed-in browser. The wake job names no agent: Atlas reads the wake from the
  hub with the token, so a wake the hub didn't make can't be read. The wake goes to the session
  saved with your mark, with your message or the hub's fixed text, so nothing an agent can write
  (the curator's overlay) redirects it or adds to it. Atlas sends it queued, never as an interrupt,
  at most 3 times a day per agent and only in working hours, and says in its chat what it sent; the
  bell records whether it woke. A loop check reads only the file you named in your signed-in browser
  (the agent token can't set or change it) and its folder's file times.
- **Your day stays here:** priorities, diaries, reviews and nudges live in `hub.db`. Notifications
  link to the dashboard without a credential, or to Atlas's session in the Copilot app.
- **Read-only app data:** the hub opens the app's `data.db` and session logs read-only, and never
  reads account credentials. It reads app-wide automations' prompts only to spot the wake-up marker
  and the session id next to it; it doesn't keep them.
- **Contained auto-start:** auto-start only runs the `server.mjs` recorded at install time (an
  absolute path that must end in `server.mjs`). It respects the kill switch, uses a lock, and is
  throttled. The app's tasks run as you with your normal rights, never elevated, and a sidecar can
  only ask Task Scheduler to run the start task named in `launch.json` (a name setup makes); the
  window opens only the dashboard on `127.0.0.1`.
- **Contained app links:** **Open in Copilot** only ever launches `ghapp://sessions/<id>`, which
  the hub builds itself from a session id it knows (or, for a session in a workspace, that
  workspace's id from the app's `data.db`). On Windows it runs
  `rundll32.exe url.dll,FileProtocolHandler <link>` without a shell, like `Start-Process` would.
  A notification opens only the dashboard on `127.0.0.1` or such a link; any other link is dropped.

## Develop

```powershell
npm test        # reducer, model, prompts and scopes, Project cards, Needs you and To review (one count, read rules, answered live), auth (sign-in links, the agent token's scope, rotation, Origin/Host checks), outbox, liveness, flags, answers, review, the hub log, curator API, planner (the day's stages, the hub's fallback plan, the Backlog, D7, closing at night, meetings left out, schema backups, Looks done, the week's shipped PRs, Monday's note, the wrap-up), Atlas, asks and routine runs, PR state, todo steps, always-on agents (marks, when one counts as stopped, its schedule, the loop check, bubbles, wakes and their outcomes), Atlas as session manager (restarts, its line, cleanup), the jury (votes, what you chose from the sidecar or the log, scoring, the report card, the guard, earned autonomy and its heads-up), people's requests (the feed, the queue, your Done marks and when they end), the release gate and rewrite (the team's main, others' work as one commit), the self-update, the app (the launcher, its lock and window, setup's tasks, launch.json, the window's sign-in)
npm run check:ui  # the look and the keyboard, in a headless Edge (skipped without Edge; not part of npm test)
```

`npm run check:ui` starts a fixture hub (a temporary home, any free port, no Copilot app data, no
notifications, fake agents) and a headless Microsoft Edge with a temporary profile, driven over the
DevTools protocol with Node's built-ins. At 1440, 1280×720, 760 and 560 px wide it checks every page
for sideways scrolling, text under 12 px, text and pills under 4.5:1, controls without a name, and
agent names cut on cards; that Team's pipeline shows its five columns whole at 1280×720 and stacks
them, Needs you first, at 760 and 560 px; that Team keeps always-on agents off the pipeline and its
filter while the one waiting on you shows its question on its pinned card and still counts in Needs
you; that Atlas is pinned first, with its line; that the jury's line shows on a waiting question,
with **Do it** when it's unanimous; that Today's Needs you from people shows five open requests by
priority, folds waiting, FYI and done with their counts, adds a muted coverage line and nothing to
the bell or the title, that each open row's named **Mark done** check folds it into Done at once
from the keyboard, with focus on the next row's check, and that **Reopen** and **Undo** bring it
back, and that the morning note shows its top three; that Usage gives Atlas a row;
and that **Skip to content**, Ask Atlas, a dialog and the
bell keep and return focus. Screenshots go to `tools/check-ui-shots/` (git-ignored). Set `EDGE_PATH`
if Edge isn't in its usual place.

| Path | Purpose |
| --- | --- |
| `extension/extension.mjs` | The sidecar, a single self-contained file |
| `hub/server.mjs` | HTTP API, SSE, session views, answers, the curator API, the planner API and Atlas's schedule |
| `hub/sse.mjs` | The open streams to the dashboard: a page that stops reading gets the latest state when it reads again, not every state it missed |
| `hub/auth.mjs` | Who may call what: route scopes, sign-in links and the agent token |
| `hub/planner.mjs` | Priorities, leftovers and the Backlog, the day's stages, the hub's fallback plan, Atlas's plan revisions and directions, the diary, the weekly review, nudges and the schedule's timing |
| `hub/requests.mjs` | People's requests (0.17): reads the Secretary's feed when it changes, drops duplicates, folds in Atlas's plan asks, applies your Done marks (0.18), and builds Today's queue and its coverage line; never logs the feed's text |
| `hub/notify.mjs` | Windows notifications through PowerShell |
| `hub/model.mjs` | Pure agent, task, review, schedule and usage builder |
| `hub/jury.mjs` | Atlas's jury, pure: what it judges, the votes, what you chose, the report card, the guard and when it may act |
| `hub/manager.mjs` | Atlas as session manager, pure: which cut-off sessions get a restart, its line, the watch list and the cleanup list |
| `hub/reducer.mjs` | Pure event-to-session-state reducer |
| `hub/store.mjs` | SQLite state, activity, outbox, reviews, settings, overrides, signed-in browsers and your marks on people's requests; the schema version and pre-update backups |
| `hub/appdb.mjs` | Read-only enrichment from the app's `data.db` |
| `hub/tail.mjs` | Incremental `events.jsonl` reader |
| `hub/updater.mjs` | The hub's self-update from the team's main |
| `hub/winapp.mjs` | The Windows app's shared parts: `launch.json` and its `app` section, Task Scheduler calls, how the hub was started |
| `app/launch.mjs` | The app's launcher, which the Start menu entry and the tasks run: starts the hub, then opens the window |
| `app/hidden.js`, `app/agent-hub.ico` | Runs the launcher with no console window (Windows Script Host); the Start menu entry's icon (`node tools/make-icon.mjs` makes it from the favicon) |
| `scripts/setup.mjs` | `npm run setup` and `npm run uninstall` |
| `hub/public/` | The dashboard: plain HTML, CSS and JavaScript, no build step |
| `tools/release/` | The release tool, its public-copy gate, and the lock it shares with the self-update |
| `tools/check-ui.mjs` | `npm run check:ui`: the look and keyboard checks in a headless Edge |

### Releasing

Contributions follow [CONTRIBUTING.md](CONTRIBUTING.md): pull requests to the team's main, each
approved by its code owner.

```powershell
npm run release -- 0.11.0 --dry-run     # every check, nothing committed or pushed
npm run release -- 0.11.0               # tests, bumps, tags, pushes to your remotes, syncs the public copy
```

`npm run release` starts from a clean `main`, and takes the lock the hub's self-update also takes.
The team's main (`"main"` in `private.json`) is where releases build and land first; your other
remotes are backups of it.

- **It builds on the team's main.** Commits merged there since you last pulled are fast-forwarded
  into `main` (a dry run only says so), and others' commits on it are fine: they came through its
  reviews. If the release then stops before it pushes anything, `main` goes back to where it was.
- **It stops** when:
  - the team's main no longer has the last release (its history was rewritten);
  - `main` and the team's main both moved (rebuild on it first);
  - a backup has a commit this repo doesn't;
  - a commit that isn't on the team's main isn't by one of your identities;
  - the tests fail;
  - GitHub has a release tag this repo doesn't (`git fetch --tags` first: the copy builds on every
    release GitHub has);
  - the public-copy gate finds anything in a copy that's all yours: a token or key, an email
    address, a user-profile path, one of your real session ids, titles or names, or one of your own
    patterns.
- **The release commit:** it bumps `package.json` and `hub/config.mjs`, commits
  `Release <version>`, adds a lightweight tag, and checks the copy again with that commit. If
  anything fails, it takes both back.
- **The push:** only then does it push both to each remote, the team's main first, without forcing.
  If the team's main refuses it (it moved meanwhile), nothing has left your repo: the release is
  taken back, and the next try builds on the team's new commits.
- **The public copy:** it runs `node tools/release/sync.mjs`, which rewrites the history for the
  public copy the same way every time (your public identity, your text replacements, and the paths
  you keep out), checks the result, gates it again and fast-forwards the copy on GitHub with the tag.
- **Others' work:** others' commits aren't copied as such. A release that includes them becomes one
  commit under your identity, so no teammate's name or email reaches the public history. If the
  gate stops a copy with others' work in it that GitHub doesn't have yet, the release still goes to
  your remotes, and the public copy waits; the result says why. The next release that passes the
  gate carries that work: a stopped release never holds back the ones after it. A dry run checks
  the copy as if `main` were released then (`sync.mjs --dry-run --as-release`), so it sees others'
  work too.

Everything that names you, your hosts or your repos lives in `tools/release/private.json`, which
git ignores; start from `tools/release/private.example.json`. The gate reads your Copilot app data,
`hub.db` and the Secretary's feeds of people's requests read-only, to know what not to publish.
Every id in them counts as a real session's, except stand-in ids that start `00000000-0000-`, the
form tests and fixtures use, which your agents' messages sometimes quote.

## Known gaps

- **Without the app, an auto-started hub restarts when its host session's extensions stop.** The
  dashboard shows **Hub offline** for a few seconds until another session's sidecar starts it
  again. Nothing is lost: state lives in `hub.db`, and the page reconnects by itself. `npm run setup`
  avoids this: Task Scheduler starts the hub, outside every session.
- **Notifications open a browser tab, not the Agent Hub window.** Only an installed Edge app can
  take its own links, and the window is Edge's app window, which needs no install click. If the
  browser a notification opens isn't signed in, open Agent Hub from the Start menu instead.
- **Pinning is yours to do.** Windows doesn't let a program pin itself: right-click **Agent Hub** in
  the Start menu, or its taskbar button while the window is open, and choose **Pin to taskbar**.
  The Start menu entry opens a new window each time; the pinned button brings an open one forward.
  After `--edge-profile` moves the window to another profile, unpin it and pin it again, and the
  same for a pin from 0.16.0, before the entry had the window's ID: it opens a button of its own.
- **The title bar is Edge's.** Edge colors a window's title bar from the page only for a site you
  installed as an app, and Agent Hub's window needs no install, so its title bar keeps Edge's color.
- **People's requests are as fresh as the Secretary's last pass.** The hub doesn't read Teams or
  Outlook itself: a request you answered shows as open until the Secretary's next pass marks it, or
  you mark it done on Today, and
  the coverage line says when each source was last checked. A first-version feed doesn't say which
  sources it checked, or give owners, due dates or next steps; its rows show the message instead.
- **"Needs you" names two things on Today.** The plan card's queue is people's requests; the
  rail, the bell, the title and the Team card count what agents wait on you for, as before.
- **Delivery needs a running session.** A message, task or curator **Refresh** to a session that
  isn't running waits until it runs again with the sidecar, or expires after 24 hours.
- **Atlas and the curator are just sessions.** Ask Atlas replies come from whatever session you set
  as Atlas. The curator only updates when its schedule runs, or when you press **Refresh**.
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
  autopilot mode looks like a headless run's kickoff, so it doesn't count. General chats outside any
  Project aren't agents, so they never show in a scope (they show under Other sessions while they
  wait on you).
- **Right after an upgrade, the scopes fill in over a minute or so.** The one-time scan reads every
  session log in view, and a very large log (hundreds of MB) takes a few seconds.
- **"Steer now" is best effort.** It lands after any running tool call, and joins the queue if the
  turn ends first. If a sidecar dies mid-delivery, the message shows as *unconfirmed*; resend it
  yourself.
- **"Open in Copilot" relies on the app's link.** The app's browser canvas doesn't pass
  `ghapp://` links to Windows, so the button asks the hub to open the app's
  `ghapp://sessions/<id>` deep link with the OS handler. That works only where the Copilot app
  registered the `ghapp` scheme. If the hub can't open it, the page falls back to following the
  link itself, which an app canvas blocks. Every open, and why one was refused or failed, goes to
  `~/.agent-hub/hub.log`.
- **"Asks you" is a guess.** It reads the last paragraph of a result, so it misses questions asked
  earlier on, and now and then flags one that isn't for you; its pill is outlined to say so. Atlas
  can flag one it missed. **PR state** is what the Copilot app last saw: a PR merged on GitHub shows
  as merged once the app notices.
- **Single local user.** There's one agent token per install, shared by every sidecar and Atlas,
  and cookies on `127.0.0.1` are shared across ports.
- **Atlas needs to be running.** The hub only wakes a planner session that's loaded in the Copilot
  app with a 0.5 sidecar; reload its extensions after upgrading. After the app restarts, open Atlas
  once (the missed-job notification does that in one click) or use a wake-up automation.
  Automation turns carry no human authority, so the runtime may ask you to approve a command in
  them, for example one that uses a credential. **Check Atlas** tells you whether its calls to the
  hub go through.
- **The weekly effort covers about 7 days.** Tokens and task activity for older weeks are sparse.
- **The loop check sees a file, not the loop.** The hub knows an always-on agent's outside loop
  runs only from the file you named and its folder. A loop that keeps writing there while it does
  nothing useful looks fine, and one that writes no file can't be checked: only its chat is
  watched. A wake asks the agent to start its loop again, which only helps when the agent knows how.
- **Notifications are Windows only.** Elsewhere, nudges show in the bell.

## License

MIT. See [LICENSE](LICENSE).
