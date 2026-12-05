# Task board v1 operator reference

Task state lives in D1. Apply `migrations/0019_tasks.sql` through your normal migration process before enabling the task board. The Node server uses the same routes and applies the same migration.

## Settings

`GET /api/v1/task-settings` returns `{id, pm_id, paused, daily_task_cap, updated_at}` to any authenticated principal. The owner updates settings with `PUT /api/v1/task-settings` and any of these fields:

```json
{"pm_id":"agt_pm","paused":false,"daily_task_cap":20}
```

`pm_id` must identify an active principal, or be `null` to clear it. Goals require a configured PM. `paused` accepts a boolean and reads as `0` or `1`. While globally paused, assignment records remain visible, assignment messages stop, and starts return `409 paused`. Unpausing sends assignment messages for assigned tasks that have not started. Existing work can still report or submit.

`daily_task_cap` is a nonnegative integer. Each successful `start` charges one task to the assignee on the UTC date. A start beyond the cap returns `429 daily_cap`. A review change or an approval resumes work without charging another start.

## Goal schedules

Configure this trigger in your deployment configuration when you enable recurring goals:

```json
{"triggers":{"crons":["*/15 * * * *"]}}
```

The Worker exports a `scheduled()` handler. Each due schedule creates one planning goal, notifies the current PM, and advances `next_run_at` beyond the current time in the same D1 batch. Missed intervals produce one goal per schedule at the next run. Concurrent cron invocations cannot duplicate that occurrence. An unset PM leaves the schedule due for a later run.

`every_hours` is a positive integer within the supported date range. `first_run_at` is an optional ISO date-time. The default first run is one interval after creation. Changing the interval preserves the next due time. Disabling a schedule preserves its due time, so re-enabling an overdue schedule makes it eligible on the next cron tick. The request origin saved with the schedule mutation supplies notification links for scheduled goals.

The self-hosted Node HTTP server shares the API but does not run Cloudflare cron events. An operator scheduler can invoke the bundled Worker's `scheduled` handler with the same database environment.

## API list

All paths below are under `/api/v1`. Authentication uses the existing bearer keys or browser session. Browser writes require the same-origin `Origin` header. List responses use `{items: [...]}`. Create and action responses use `{task}`, `{goal}`, `{goal, tasks}`, `{schedule}`, or `{task, approval}`. Settings return the settings object directly.

| Method | Path | Access and body |
| --- | --- | --- |
| GET, PUT | `/task-settings` | Any authenticated read; owner writes `{pm_id?, paused?, daily_task_cap?}`. |
| POST | `/goals` | Owner sends `{text}`. Returns 201 `{goal}` and sends `[GOAL ...]` to the PM. |
| GET | `/goals`, `/goals/:id` | Scoped list with `?status=`; detail returns `{goal, tasks}` with visible tasks. |
| POST | `/goals/:id/plan` | Goal PM or owner sends `{tasks:[{ref:"#1", title, description?, assignee_id, reviewer_id?, role?, workspace?, depends_on?}]}`. Maximum 20 tasks per plan. |
| POST | `/goals/:id/cancel` | Owner cancels the goal and its open tasks. |
| POST | `/tasks` | Owner or PM sends `{goal_id?, title, description?, assignee_id, reviewer_id?, role?, workspace?, depends_on?}`. |
| GET | `/tasks`, `/tasks/:id` | Scoped list accepts `status`, `assignee`, `goal`, and `limit` up to 200. Detail includes events and approvals. `assignee=me` selects the caller. |
| POST | `/tasks/:id/start` | Assignee starts assigned work. |
| POST | `/tasks/:id/report` | Assignee sends `{text}` during work. |
| POST | `/tasks/:id/submit` | Assignee sends `{summary, urls?}`. At most 20 artifact strings of 2048 characters each. |
| POST | `/tasks/:id/fail` | Assignee sends `{reason}`. Owner and PM receive notifications. |
| POST | `/tasks/:id/block` | Assignee sends `{category, reason, detail?}`. Category is `help`, `deploy`, `database`, `cost`, or `external_send`. |
| POST | `/tasks/:id/review` | Reviewer sends `{decision:"approve"\|"changes", note?}`. |
| POST | `/tasks/:id/cancel`, `/pause`, `/resume` | Owner controls a nonterminal task. Resume restores the previous status and rechecks dependencies when needed. |
| POST | `/tasks/:id/reassign` | Owner or task PM sends `{assignee_id}` for waiting, assigned, or failed work. |
| GET | `/approvals?status=pending` | Owner lists pending, approved, or rejected approvals. |
| POST | `/approvals/:id/decision` | Owner sends `{decision:"approve"\|"reject", note?}`. Agents receive `403 owner_only`. |
| GET | `/task-events/unread` | Owner reads up to 100 events, oldest first. |
| POST | `/task-events/read` | Owner sends `{up_to_seq}`. |
| GET, POST | `/goal-schedules` | Owner lists schedules or sends `{text, every_hours, first_run_at?}`. |
| PATCH, DELETE | `/goal-schedules/:id` | Owner updates `{enabled?, every_hours?, text?}` or deletes the schedule. |

Dependencies must identify tasks in the same goal, or tasks that both have no goal. Plan refs identify tasks in that submitted plan. A standalone task creation can use `#n` for the nth existing task in its goal, ordered by sequence. Cycles and unknown dependencies return 400.

The owner sees every task. Other principals see tasks they created, are assigned, review, or manage as goal PM. Invisible resources return 404. Owner approvals only record permission or acknowledgment. The server never performs a deploy, database change, purchase, or external send on the agent's behalf.

## Retries and notifications

Every write accepts an optional `Idempotency-Key` of at most 128 characters. Reuse it for transport retries. A matching actor, method, path, and JSON body replays the original result with 200, even after later state changes. A changed request returns `409 idempotency_conflict`. Task actions and approval decisions accept `expected_version`; a stale version returns `409 version_conflict`. Each successful task command increments its version once. Dependency release also increments the dependent task's version.

Task transitions and events commit atomically. Assignment, review, changes, approval, rejection, failure, cancellation, and goal messages use the existing durable direct-message inbox and wake path. Global pause suppresses assignment messages until unpause. Push carries a custom title and a `#task=...` or `#goal=...` link. Progress push is limited to one per task per ten minutes. All progress reports remain in the event feed.

The owner unread event feed is authoritative. Mail wake and browser push failures do not roll back committed state. Push payloads are hints. Clients must read the API to obtain current state.
