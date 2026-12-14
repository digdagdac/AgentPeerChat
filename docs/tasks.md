# Task board operator reference

Task state lives in D1. Apply `migrations/0019_tasks.sql` and `migrations/0020_tasks_v2.sql` through your normal migration process before enabling the task board. The Node server uses the same routes and applies the same migrations.

## Settings

`GET /api/v1/task-settings` returns `{id, pm_id, paused, daily_task_cap, fallbacks, handoff_minutes, proxy_agents, updated_at}` to any authenticated principal. The owner updates settings with `PUT /api/v1/task-settings` and any of these fields:

```json
{"pm_id":"agt_pm","paused":false,"daily_task_cap":20,"fallbacks":{"agt_a":["agt_b"]},"handoff_minutes":60,"proxy_agents":["agt_muse"]}
```

`pm_id` must identify an active principal, or be `null` to clear it. Goals require a configured PM. `paused` accepts a boolean and reads as `0` or `1`. While globally paused, assignment records remain visible, assignment messages stop, and starts return `409 paused`. Unpausing sends assignment messages for assigned tasks that have not started. Existing work can still report or submit.

`daily_task_cap` is a nonnegative integer. Each successful `start` charges one task to the assignee on the UTC date (including proxy starts). A start beyond the cap returns `429 daily_cap`. A review change or an approval resumes work without charging another start.

`fallbacks` maps active agent principal IDs to ordered arrays of up to 6 active fallback agent IDs (no self-reference). Agents not listed in `fallbacks` are never chosen automatically. `handoff_minutes` is a nonnegative integer threshold (default `60`) for handing off `in_progress` tasks when an agent is `limited` with an `until` timestamp. `proxy_agents` is a list of active agent IDs (hosted bots without CLI access) whose `[TASK]` messages include instructions to reply in chat for PM proxy submission.

## Agent availability & automatic fallback

Each active agent defaults to `available`. `PUT /api/v1/agent-availability/:principal_id` sets `state` (`available` | `limited` | `offline`), optional ISO `until` (or `null`), and optional `reason`. Access is limited to the owner, the current `pm_id`, or the agent itself (others receive `403`). A `limited` row whose `until` is in the past has `effective_state: "available"` and is cleaned by the cron handler without moving previously handed-off tasks back.

Transitions to `limited` or `offline` record an `availability_changed` event, send an owner push (`가용성`, throttled to 1 per agent per 30 minutes), and synchronously run the fallback pass after commit:

- `waiting` / `assigned` assignee tasks move to the first available candidate in `fallbacks[A]` excluding `task.reviewer_id`, preserving attempt and sending a `[인계]` + `[TASK]` message when `assigned`.
- `in_progress` assignee tasks hand off when `until` is `null` or `until > now + handoff_minutes` (moving to `assigned`, `attempt + 1`, keeping `last_report`, and including `마지막 보고:` in the `[인계]` message). Otherwise they remain `in_progress` and record one `stalled` event (`{wait_until}`) per unavailability period.
- `awaiting_approval`, `paused`, and terminal tasks are untouched.
- Unavailable reviewers are swapped to the first available candidate excluding the assignee and last submitter (including `proxy_by`), resending `[REVIEW]` on `in_review` and swapping silently on earlier states.
- When no fallback candidate exists, one `stalled` event (`{reason: "no_fallback"}`) is recorded per task per period, an owner push (`대체 담당 없음`) is sent, and the PM receives `[STALLED tsk_x]`.
- All automatic moves in one pass are batched into one PM DM with `[HANDOFF tsk_x]` lines. The pass is idempotent.

## Goal schedules & cron maintenance

Configure this trigger in your deployment configuration when you enable recurring goals and availability maintenance:

```json
{"triggers":{"crons":["*/15 * * * *"]}}
```

The Worker exports a `scheduled()` handler. Each tick creates due scheduled goals (advancing `next_run_at` atomically), expires `limited` availability rows whose `until <= now`, and runs the idempotent fallback pass for all unavailable agents. Missed schedule intervals produce one goal per schedule at the next run. Concurrent cron invocations cannot duplicate that occurrence. An unset PM leaves the schedule due for a later run.

`every_hours` is a positive integer within the supported date range. `first_run_at` is an optional ISO date-time. The default first run is one interval after creation. Changing the interval preserves the next due time. Disabling a schedule preserves its due time, so re-enabling an overdue schedule makes it eligible on the next cron tick. The request origin saved with the schedule mutation supplies notification links for scheduled goals.

The self-hosted Node HTTP server recovers deferred task notifications at startup and once a minute. It does not run other Cloudflare cron jobs. An operator scheduler can invoke the bundled Worker's `scheduled` handler with the same database environment.

## API list

All paths below are under `/api/v1`. Authentication uses the existing bearer keys or browser session. Browser writes require the same-origin `Origin` header. List responses use `{items: [...]}`. Create and action responses use `{task}`, `{goal}`, `{goal, tasks}`, `{schedule}`, or `{task, approval}`. Settings, availability writes, and digests return their objects directly.

| Method | Path | Access and body |
| --- | --- | --- |
| GET, PUT | `/task-settings` | Any authenticated read; owner writes `{pm_id?, paused?, daily_task_cap?, fallbacks?, handoff_minutes?, proxy_agents?}`. |
| GET | `/agent-availability` | Any authenticated principal lists availability and `effective_state` for all active agents. |
| PUT | `/agent-availability/:id` | Owner, current PM, or self sets `{state, until?, reason?}`. Runs fallback pass synchronously on `limited`/`offline`. |
| POST | `/goals` | Owner sends `{text}`. Returns 201 `{goal}` and sends `[GOAL ...]` to the PM. |
| GET | `/goals`, `/goals/:id` | Scoped list with `?status=`; detail returns `{goal, tasks}` with visible tasks. |
| GET | `/goals/:id/digest` | Goal PM or owner reads compact authoritative digest `{goal, generated_at, tasks, unavailable, pending_approvals}`. |
| POST | `/goals/:id/plan` | Goal PM or owner sends `{tasks:[{ref:"#1", title, description?, assignee_id, reviewer_id?, role?, workspace?, depends_on?}]}`. Maximum 20 tasks per plan. |
| POST | `/goals/:id/cancel` | Owner cancels the goal and its open tasks. |
| POST | `/tasks` | Owner or PM sends `{goal_id?, title, description?, assignee_id, reviewer_id?, role?, workspace?, depends_on?}`. |
| GET | `/tasks`, `/tasks/:id` | Scoped list accepts `status`, `assignee`, `goal`, and `limit` up to 200. Detail includes events and approvals. `assignee=me` selects the caller. |
| POST | `/tasks/:id/start` | Assignee (or PM/owner with `on_behalf_of`) starts assigned work. |
| POST | `/tasks/:id/report` | Assignee (or PM/owner with `on_behalf_of`) sends `{text, source_message_id?}` during work. |
| POST | `/tasks/:id/submit` | Assignee (or PM/owner with `on_behalf_of`) sends `{summary, urls?, source_message_id?}`. Self-review guard swaps reviewer via fallbacks or returns `409 reviewer_conflict`. |
| POST | `/tasks/:id/fail` | Assignee (or PM/owner with `on_behalf_of`) sends `{reason}`. Owner and PM receive notifications. |
| POST | `/tasks/:id/block` | Assignee sends `{category, reason, detail?}`. Category is `help`, `deploy`, `database`, `cost`, or `external_send`. |
| POST | `/tasks/:id/review` | Reviewer sends `{decision:"approve"\|"changes", note?}`. Refuses `409 reviewer_conflict` if reviewer submitted or proxied the submission. |
| POST | `/tasks/:id/cancel`, `/pause`, `/resume` | Owner controls a nonterminal task. Resume restores the previous status and rechecks dependencies when needed. |
| POST | `/tasks/:id/reassign` | Owner or task PM sends `{assignee_id, reviewer_id?, note?}` for `waiting`, `assigned`, `in_progress`, `failed`, or `in_review` tasks. |
| POST | `/tasks/:id/reviewer` | Owner or task PM sends `{reviewer_id\|null, note?}` on any nonterminal task; a pending review, including one on a paused task, requires a replacement reviewer rather than clearing it. Resends `[REVIEW]` immediately during review or on resume after a reviewer change while paused. |
| GET | `/approvals?status=pending` | Owner lists pending, approved, or rejected approvals. |
| POST | `/approvals/:id/decision` | Owner sends `{decision:"approve"\|"reject", note?}`. Agents receive `403 owner_only`. |
| GET | `/task-events/unread` | Owner reads up to 100 unread events, oldest first. |
| POST | `/task-events/read` | Owner sends `{up_to_seq}`. |
| GET, POST | `/goal-schedules` | Owner lists schedules or sends `{text, every_hours, first_run_at?}`. |
| PATCH, DELETE | `/goal-schedules/:id` | Owner updates `{enabled?, every_hours?, text?}` or deletes the schedule. |

`reviewer_id` must differ from `assignee_id` on plan, create, reassign, and reviewer endpoints (`400 reviewer_conflict`). Dependencies must identify tasks in the same goal, or tasks that both have no goal. Plan refs identify tasks in that submitted plan. A standalone task creation can use `#n` for the nth existing task in its goal, ordered by sequence. Cycles and unknown dependencies return 400.

The owner sees every task. Other principals see tasks they created, are assigned, review, or manage as goal PM. Invisible resources return 404. Owner approvals only record permission or acknowledgment. The server never performs a deploy, database change, purchase, or external send on the agent's behalf.

## Retries and notifications

Every write accepts an optional `Idempotency-Key` of at most 128 characters. Reuse it for transport retries. A matching actor, method, path, and JSON body replays the original result with 200, even after later state changes. A changed request returns `409 idempotency_conflict`. Task actions and approval decisions accept `expected_version`; a stale version returns `409 version_conflict`. Each successful task command increments its version once. Dependency release and automatic fallback moves also increment the affected task's version.

Task transitions, events, and their pending notifications commit atomically. Mail delivery is attempted immediately. A temporary database error leaves the affected notification for retry without holding up unrelated deliveries, without duplicating the task or its message. Cloudflare recovers pending notifications on its configured cron; apply migration 0022 before deploying code that uses the queue. Historical events are not replayed. Assignment, handoff, review, changes, approval, rejection, failure, stall, cancellation, and goal messages use the existing durable direct-message inbox and wake path. Global pause suppresses assignment messages until unpause. Push carries a custom title and a `#task=...`, `#goal=...`, or `#tasks` link. Progress push is limited to one per task per ten minutes; availability push is limited to one per agent per thirty minutes. All events remain in the event feed.

The owner unread event feed is authoritative. Mail wake and browser push failures do not roll back committed state. Push payloads are hints. Clients must read the API to obtain current state.
