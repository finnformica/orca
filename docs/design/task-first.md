# Task-first Orca

Date: 2026-12-13. Status: phase 1 (data layer and verbs) is merged. Tasks from user messages
(§13, part of phase 4) is in its own PR.

Finn's words: "Orca should be task first and the agents are secondary, although I should still be
able to navigate to an agent chat that we currently have. A PR can belong to multiple agents and
agents can have multiple PRs." Before that, he asked for a list of actions (research, deployment,
code, review), each given to the most relevant agent or to a new agent.

Research: `~/research/chorca-2026-12-13/deep-dive.md` (sections 1 and 6, R3 and R4). Chorca made
the task the unit of work. This design copies its model, but keeps it in Orca's one Postgres.

## 1. The problem

Today the unit of work is the **workstream**: one branch, one worktree, one conversation, at most
one open PR. There is no task entity. `docs/design/named-agents-and-memory.md` says "A task is a
memory". The Chief of Staff keeps its real task list by hand in `REQUESTS.md`, and no code reads it.

Real work does not fit one branch:

- One request needs several PRs (a fix, then a follow-up fix).
- One PR closes several requests.
- Some work has no repo and no PR: research, a deploy check, a review.

## 2. The nouns

| Noun | What it is | Where it lives |
|---|---|---|
| **Task** | Something somebody wants done. The unit of work. | `task` |
| **Agent session** | One conversation of one agent: a worker on a branch, or a named agent (the Chief of Staff, the Assistant, Research). | `workstream` (one row each) |
| **Workstream** | The place where an agent session changes code: a branch, its worktree, its checks. | `workstream` + git |
| **PR** | A GitHub pull request, as Orca knows it. | `pr_state` |

An agent session and a workstream are the same row today. A named agent's session is a row under
the reserved repo `@orca`. A worker's session is the row of its branch. This design does not split
them. "Agent" in a link means that row.

A task exists before any agent works on it. A task stays after every agent that worked on it stops.

## 3. The links (many to many)

```
TASK  }o--o{ AGENT SESSION : "is worked on by"      (task_agent)
TASK  }o--o{ PR            : "is delivered by"      (task_pr)
AGENT SESSION }o--o{ PR    : "worked on"            (agent_pr, plus the session's own branch)
AGENT SESSION |o--o| WORKSTREAM : "works in"        (the same row)
```

- `task_agent (task_id, workstream_id)`: the agent sessions that work on a task. One task has
  many agents. One agent works on many tasks.
- `task_pr (task_id, repo, number)`: the PRs that deliver a task. One task has many PRs. One PR
  delivers many tasks.
- `agent_pr (workstream_id, repo, number)`: the PRs that an agent worked on, other than the PR of
  its own branch. One PR has many agents. One agent has many PRs.

An agent's PRs are the `agent_pr` rows plus the `pr_state` rows of its own branch.

A task's PRs are the `task_pr` rows plus the PRs of the branches of its linked agents. A branch PR
counts only when it is open, or when it merged or closed after the task was made. This copies
chorca's `taskBranchPrUrls`: an old PR on a reused branch does not deliver a new task.

### One PR per task, one agent per task (rules in code)

The tables stay many to many. The rules below are in code (`server/tasks.ts`, `shared/tasks.ts`),
not in the schema. Old tasks with many PRs keep them and show them all. No old row changes.

- A task has one PR. A task "has a PR" when a linked PR is open or merged. A closed PR does not
  count, so a replacement PR links.
- A second PR on a worker's branch gets a new task (`placePr`). Orca opens the PR (autoPr), the
  PR sync sees it first, or the startup sweep finds it. The new task gets the PR's title. It
  copies the kind, the source and the owner of the first task. Its text links back to the first
  task. The worker report says "It has its own task tN".
- A branch PR that another task links explicitly is that task's. The first task does not show
  it through its agent's branch.
- `orca task link --pr` refuses a second PR, and two new PRs in one call. The refusal names the
  new-task path. `--force` links it anyway (a takeover). `POST /api/tasks/<id>/link` takes
  `force: true`.
- A task has one agent, as an aim only. `spawn --task`, `send --task` and `task link --agent` link
  a second live agent. The answer adds a note: "tN now has 2 agents …".

Every table has `user_id`, as every other Orca table does.

## 4. The task record

| Column | Meaning |
|---|---|
| `id` | The task number. Verbs show it as `t<id>` and accept `12` or `t12`. |
| `title` | Two to eight words. |
| `text` | The request in full. |
| `kind` | `code`, `research`, `review`, `deploy` or `ops`. |
| `repo` | The repo of the task, or empty when it has none. |
| `status` | `pending`, `in_progress` or `done`. Nothing else. |
| `owner_agent` | The named agent that is responsible (for example `chief`). Empty = the user. |
| `origin` | `user`, `agent` or `backfill`. |
| `note` | The last progress note. |
| `report` | A report that delivers the task without a PR (research, review, ops). |
| `origin_workstream_id` | The workstream the backfill made the task from. |
| `created_at`, `updated_at`, `done_at` | Times in ms. |

Out of phase 1: chorca's actions, decisions, task-to-task links, pause and archive. Add them only
when a phase needs them.

## 5. Status and the shown state

Agents and the user set the stored `status`. The UI and the board show a **shown state**. A pure
function (`taskShownState`, `shared/tasks.ts`) makes it from the stored status, the report and the
states of the task's PRs in `pr_state`:

1. At least one PR is open: the stored status, or **awaiting delivery** when it is done. This wins
   even over an attached report: an open PR means the task is not delivered yet.
2. A report is attached: **done**.
3. No PR: the stored status.
4. A PR is not in `pr_state` yet: the stored status, or **checking delivery** when it is done.
5. No PR is open and at least one merged: **done**.
6. Every PR closed without a merge: the stored status, or **closed without delivery** when it is done.

`orca task done` needs a delivery record: a linked PR, a `--report`, or `--no-pr` (the task needs
no merge). Without one, Orca refuses it. This copies chorca's rule "completion requires a
delivery record".

## 6. Kinds, and tasks with no repo or PR

| Kind | Typical delivery | Repo | PR |
|---|---|---|---|
| `code` | One or more merged PRs | Yes | Yes |
| `research` | A report | Optional | No |
| `review` | A report, or review comments on a PR | Optional | Linked, not delivered |
| `deploy` | A report after the deploy is checked | Optional | Optional |
| `ops` | A report | No | No |

A task with no repo has no workstream of its own. A named agent works on it in its own session, or
an errand session does (phase 3, below). The link is `task_agent` to that agent's session row. So a
research task is visible and has a chat, but makes no branch.

### Errands (phase 3, built)

An errand is an agent session for ONE task with no repo, branch or PR. Code: `shared/errands.ts`
(pure), `server/errands.ts` (start, follow up, queued launch).

- **The row.** A `workstream` row under the reserved repo `@errand`, branch `t<id>`. This copies the
  named agents' rows under `@orca`, so there is no schema change. One errand per task.
- **The directory.** `<state dir>/errands/t<id>` (default `~/.orca/errands/t<id>`). It is not a git
  repo. It is out of every worktree.
- **The launch.** `agent.runAgent`, as for a worker: the same MCP lockdown (`--strict-mcp-config`),
  yield hook, cgroup scope and secret masking. The permission mode is the orchestrator's access
  (`orchestratorShell`), or `scoped` for an errand that an outside grant started or steered. There is
  no check gate, because an errand makes no commit.
- **The report.** The run-finished hook reports it to the chief like a worker report
  (`[worker finished] @errand/t<id> …`). It does not open a PR and does not read unpushed commits.
- **Not touched.** The merge queue, upkeep, cleanup, autoPr and the PR sync read only configured
  repos. `@errand` is never one of them.
- **Where it runs.** On the instance that started it (`errandInstance` on its enrichment), which is
  the orchestrator's instance. Its chat routes forward there (`orchestratorOn`).

Verbs:

| Verb | Does |
|---|---|
| `orca spawn --task <id> --title … --model <id> --objective … --output … --boundaries …` (no `--repo`) | Start the task's errand. |
| `orca spawn --kind research\|review\|deploy\|ops …` (no `--repo`, no `--task`) | Make the task (owner: the caller), then start its errand. |
| `orca spawn --errand …` | The same, with `--repo` ignored. |
| `orca send --task <id> "<message>"` (no `--repo`) | Resume the errand's conversation, or queue behind its run. |
| `orca queue --task <id>` | The errand's undispatched messages. |
| `orca task assign <id> --new [--model <id>] [--to <agent>]` | Start an errand with a brief made from the task's text. |

A code task gets no errand: its work needs a repo. A done task gets no errand. With no `--repo`,
no `--task` and no `--kind`, `spawn` refuses as before. An outside grant may not start an errand
(`spawn` and `send` with no repo are outside every repo grant).

The task API gives each agent link a `chat` path (`/api/turns?repo=…&branch=…`). `orca board` lists
live errands as `@errand/t<id>`.

## 7. The owner agent and the routing rule

The **owner** is the named agent that answers for the task (it delegates, checks and closes). The
**agents** of the task are the sessions that do the work. The owner can be an agent of the task too.

Routing rule, for the owner when it hands out a task (phase 2 makes Orca suggest it):

1. Reuse an agent session that already has the context. In this order:
   - an agent already linked to the task;
   - an agent linked to a linked task (phase 2 adds task links);
   - an agent with an open workstream in the same repo that touches the same files;
   - an agent with an open workstream in the same repo.
2. Else start a new agent session (`orca spawn --task <id>`).
3. Do not give one agent a second, unrelated task in the same branch: the PR becomes tangled.
4. Do not put two agents in the same files at the same time without a stated split.

## 8. What stays

- Worktrees, branches and one conversation per agent session.
- The merge queue, the CI check (`checkCommand` and the GitHub CI gate), automatic PR upkeep,
  screenshots and `prSync`. Phase 1 only reads their data. It changes none of them.
- Every agent chat is reachable as today: the Agents list, the agent page, the card's modal and the
  orchestrator's panel. A task shows links to its agents' chats.
- Every `orca` verb works as before. `spawn` and `send` take `--task` in addition.
- `REQUESTS.md` stays until phase 4.

## 9. Migration of existing workstreams

The named step `20261213-task` makes the tables and backfills them, in one transaction:

1. Each workstream outside `@orca` with no task yet gets one task: title from its card (else the
   branch), text from its first prompt, kind `code`, its repo, owner `chief` when the orchestrator
   started it, origin `backfill`. A live workstream is `in_progress`; an archived one is `done`.
2. A `task_agent` row links the task to its workstream.
3. Each `pr_state` row links to the task and the agent of its branch. When several workstreams had
   the branch, the live one wins, else the newest archived one.

The step is idempotent. A second run adds nothing: it skips a workstream that has a task link.

The named agents (`@orca`) get no task. They are agents, not work.

## 10. Phase 1: data layer and verbs (this PR)

Tables `task`, `task_agent`, `task_pr`, `agent_pr`, the backfill, the store `server/tasks.ts`, the
pure rules `shared/tasks.ts`, the API and the verbs.

API (Postgres only; any instance answers; never forwarded):

| Route | Does |
|---|---|
| `GET /api/tasks?status=&kind=&repo=&owner=&all=1` | List tasks with agents, PRs and the shown state. Open tasks unless `all`. |
| `GET /api/tasks/<id>` | One task. |
| `POST /api/tasks` | Make a task (`title`, `text`, `kind`, `repo`, `owner`, `status`). |
| `POST /api/tasks/<id>` | Change `title`, `text`, `kind`, `repo`, `owner`, `status`, `note`, `report`. |
| `POST /api/tasks/<id>/link` | Link (or with `remove`, unlink) `agents` and `prs`. |
| `GET /api/tasks/agent?repo=&branch=` | An agent session's tasks and PRs. |

Verbs:

| Verb | Does |
|---|---|
| `orca task add --title "…" [--text "…"] [--kind k] [--repo r] [--owner a] [--source <id>\|none]` | Make a pending task. In a user wake, it links to the user's message (§13). |
| `orca task list [--all] [--status s] [--kind k] [--repo r] [--owner a]` | List tasks. |
| `orca task show <id>` | One task: text, note, report, agents (with chat), PRs. |
| `orca task status <id> pending\|in_progress [--note "…"]` | Set the status and note. |
| `orca task done <id> [--report "…"] [--no-pr]` | Mark it done, with a delivery record. |
| `orca task link <id> [--agent a]… [--pr r#n] [--force] [--remove]` | Link agents and a PR. With both, the agents link to the PR too. A second PR is refused unless `--force` (§3). |
| `orca task assign <id> --to <agent>` | Set the owner agent. |
| `orca spawn … [--task <id>]… [--source <id>\|none]` | Link the new worker to the tasks. No `--task`: Orca makes a task. In a user wake, the new task links to the user's message and the brief gets the user's words (§13). |
| `orca send … [--task <id>]…` | Link the workstream to the tasks. |

An agent is a named agent (`chief`) or a workstream (`<repo>/<branch>`).

`task list` and `task show` are read verbs (the "ask" grant). The other subcommands need "work".

## 11. Phases

1. **Data layer and verbs** (this PR). Finn merges it: it adds a migration in `server/db.ts`.
2. **Tasks page and routing suggestion.** Done: the Tasks page is the home page at `/` (a task at
   `/tasks/<id>`, the Overview at `/overview`). Still to do: the board text, the wake prompt and the
   routing suggestion. The plan was: a `/tasks` page (the task list, the shown state, links
   to each agent chat and PR). The board text and the wake prompt list open tasks. Orca suggests an
   agent for a task by the rule in section 7. Every new workstream from the board gets a task.
3. **Errands** (built, see §6). A session with no repo and no PR (`orca spawn` with no `--repo`,
   `orca task assign <id> --new`), for research, review, deploy and ops tasks. Its report goes to the
   chief like a worker report. Left: the report is not yet stored on the task by itself (the chief
   runs `orca task done --report`), the browser's chat composer cannot send to an errand, and `orca
   archive` does not close one.
4. **Chief dispatch-only.** The Chief of Staff reads tasks, hands them out and ends its turn.
   `REQUESTS.md` moves into tasks. Task-to-task links (`depends-on`, `related`, `supersedes`).
   Tasks from user messages (§13) is the first part.
5. **A task summary worker** (chorca's R6): a cheap model keeps the record true and tells the owner
   when it drifts.

## 12. Change to the memory design

`named-agents-and-memory.md` said "No task board ... A task is a memory". That is no longer true.
A task lives only in the `task` table. A memory can still hold a lesson or a decision about a task,
and name it as `t<id>`.

## 13. Tasks from user messages (phase 4, first part)

Finn's words (2026-12-13): "when I talk to the orchestrator it should be able to spawn new tasks from
what i've said (ideally using my message as a reference / context)".

**The source.** A task can keep a reference to the user message that asked for it: the
`queued_message` row ids, the wake's run id and the agent whose chat holds it. Rules:
`shared/taskSource.ts`. Resolver: `server/taskSource.ts`.

- **Automatic.** `orca spawn` (the task it makes) and `orca task add` in a wake take the wake's own
  user messages as the source. Only the user's own chat counts. A worker report, an Orca event, a
  scheduled wake, another agent's `[from <agent>]` message and an outside sender's message do not.
  A wake with none of the user's messages gives no source. Outside a wake there is no source.
- **`--source <id>[,<id>]`** names other messages (`12`, `#12` or `m12`). Orca checks that each row
  exists and is the user's own words. The wake's run id is kept only when the messages are this
  wake's.
- **`--source none`** or **`--no-source`** turns it off.
- `spawn --task <id>` links existing tasks and does not change their source.
- An errand spawn (`orca spawn` with no `--repo`, phase 3) follows the same rules. `orca task assign
  <id> --new` gives the errand the user's words of the task's source.

**Storage: no schema change.** The reference is one hidden marker line at the end of `task.text`:
`<!-- orca:source {"m":[12],"run":"<run id>","agent":"chief"} -->`. The store strips it on read
(`splitSource`) and writes it back on every update (`withSource`), so `text` in the API and the
verbs never shows it. No text is copied: like a turn's origin (`turn.origin`), readers join the
rows (`db.originRows`) in one query for a whole list. A gone row reads as missing. A later named
step can move the marker into a column without a change to the API.

**The API and `orca task show`.** A task has `source`:

```
{ messageIds: [12], wakeRunId: "<run id>", agent: "chief",
  messages: [{ id: 12, at: <ms>, text: "<the user's words>" }],
  link: "/orchestrator?agent=chief&turn=<run id>&message=12" }
```

`messages` drops the attachment list and a `[new draft]` header. `link` points at the message in
the orchestrator chat. The Tasks page shows "From your message" with that link in a follow-up (after
the Tasks page PR merges); the chat reads `turn` and `message` then. `orca task show` prints the
link and the words as a quote block.

**The worker brief.** A spawn with a source appends `## The user's words` after the orchestrator's
brief: the user's messages, word for word, as a quote. The brief still decides the scope (one
message can ask for several tasks). Only the user's own chat is quoted, so no outside text reaches a
worker this way. This is new: before, the origin of a worker's turn never reached the worker.

**The prompt.** Every wake of an agent that may spawn gets a `## Tasks` rule (`TASKS_FROM_USER`): make
one task for each new ask in `## From the user`, by `orca spawn` or `orca task add`; name the right
message with `--source <id>` when the wake holds several; a change to work that has a task is
`orca send --task <id>`. The ids of the user's messages follow `## From the user`. The Chief of
Staff's role text is a database row (Settings > Agents), so the rule rides each wake instead.

## 14. Tasks and agents views (phase 2, second part)

Finn's words (2026-12-13): "the agent view now needs updating to accomodate the list of tasks, it
would be great to see an expand of the tasks that its working on, vice-versa, the UI of the agents
likely needs to be pulled across to tasks since its customised around it, but also made a little
more generic (i.e i like the preview link and CI status and other related things)".

**One set of parts.** `web/src/views/AgentParts.tsx` holds the parts of an agent that both views
draw. Each part takes a board row (store `Row`):

- `StatusLabel`: the live agent state (a spinner while it runs, else a dot), with the status card.
- `StatePill`: the PR state (`prPill`), "Auto-merge" for GitHub auto-merge or the merge queue.
- `PrNumberLink`: the PR number, to GitHub.
- `MergeMarkBadge`: "Merge when green" when the state pill does not show the mark (a red PR).
- `PrSignals`: state, number, merge mark, the condition badges (CI, conflicts) and the preview link.
- `ReportLine`: the last report as one line (`agentReportLine`: an error first, else the live run's
  outcome, else the newest finished turn's, so a restarted bridge still shows it).
- `AgentSignals`: `StatusLabel`, `PrSignals` and `ReportLine` as one block.
- `TasksToggle` and `TaskLinks`: an agent's tasks, as id, title and shown state, each a link.

The Agents rows use `StatusLabel`, `StatePill` and `PrNumberLink` from there. No view keeps a copy.

**Agents to tasks.** One tasks query (`lib/useTasks.ts`, the Tasks page's own) feeds the Agents list
and the agent page. `tasksByAgent` (`lib/taskView.ts`) groups the tasks by session (`agentKey`), in
page order. An Agents row with a task shows a toggle (the count and a chevron) beside its title. A
click opens a panel under the row with `TaskLinks`. The toggle never opens the agent page. A row with
no task has no toggle. The agent page's Details card has a Tasks field with the same list.

**Tasks to agents.** A task row draws each linked worker with a board row as one `AgentSignals`
line, led by the agent's chat link. A named agent or an errand has no board row: it stays a link in
the meta line. A PR that a worker's line already shows is not listed again (`prsBesideAgents`). Any
other PR with a board row gets `PrSignals`; with none, it keeps pr_state's word and the CI chip. A
task's page draws `AgentSignals` under each worker in the Agents card, and `PrSignals` in the PRs card.

No new endpoint and no schema change: the views read `/api/tasks` and the board's rows.

## 15. One task entry: the Ask box

Finn, 2026-12-13: the Ask box goes through the task form, and the task form is only the chat box with
attachments. The agent decides the repo and the kind, or asks.

- **One entry.** The Ask box (`components/QuickAsk.tsx`) is the task entry. These open it: the Ask
  pill, the `A` key, the palette's "New task (Ask Orca)" and the Tasks page's New task. It is the
  shared `ChatComposer` with attachments, the `@` picker and the model controls. It has no title,
  kind or repo field. The old field dialog on the Tasks page is gone.
- **The phone.** The pill stays hidden below md. New task on the Tasks page opens the box, fixed
  above the bottom bar.
- **The flag.** A send goes to the orchestrator (or to the agents of its recipient chips) as a user
  message that opens with the marker line `[new task]` (`NEW_TASK_MARKER`, `newTaskMessage` in
  `workstream.ts`). The flag is text in the queued message, as `[new draft]` is. There is no schema
  change. It is still the user's own message, so §13 makes it the task's source. `ownWords` drops
  the marker line from the quote in a worker brief and on the Tasks page.
- **The rule.** `TASKS_FROM_USER` tells each agent that may spawn: a `[new task]` message is ALWAYS
  a new task. Make exactly one, by `orca task add` or `orca spawn`. Decide the repo, the kind and the
  owner from the words and the board. When the repo or the work is not clear, ask one short
  question first. Make the task when the user answers, with both message ids in `--source`. An
  answer that also opens with `[new task]` belongs to that ask and makes no second task.
- **What stays.** The top bar's "Ask Orca" button still opens the conversation panel. A message
  there is a plain message, and §13's rule applies to it. `orca task add` stays for agents, and
  `POST /api/tasks` stays for scripts.
