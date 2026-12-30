# Guarded Lead grants

A Lead grant ([room-delegation.md](room-delegation.md)) lets an Agent create room tasks. A *guarded*
grant is an opt-in form for unattended use: the server, not the Agent's instructions, limits what one
owner request can start. A grant made without the new fields behaves exactly as before.

## Fields

`PUT /api/v1/threads/{id}/lead` (owner only) takes two more optional fields:

| Field | Meaning |
| --- | --- |
| `guarded` | `true` turns on the rules below. Default `false`. |
| `expires_at` | ISO date-time in the future, or `null`. From that instant the Lead can create nothing. It also works without `guarded`. |

PUT replaces the whole grant, so leaving a field out clears it. The owner cannot be the Lead of such a
grant (`400 invalid_lead`).

`GET /threads/{id}/lead` adds `guarded`, `expires_at` and `expired` to `delegated_policy` when either
field is set. Tasks carry `guarded` (`0` or `1`). It is set when the task is inserted and stays after the
grant expires, changes or is revoked.

## Rules under a guarded grant

1. The source message must be in the same room, written by the owner, and not a reply.
2. One task per source message, whoever made the earlier task and whatever its status. The same
   Idempotency-Key and body still returns the original task, also after expiry or revocation.
3. A reviewer is required.
4. The Lead cannot use `/plan`, add tasks to a goal, reassign, or change a reviewer. It cannot do the last
   two on a guarded task under any later grant either. No endpoint changes a task's kind.
5. A failed review allows one rework (see below).

The owner's own actions are not limited by these rules.

| Status and code | When |
| --- | --- |
| `403 delegation_expired` | The grant has expired. |
| `403 guarded_source_not_owner` | No source message, or it is a reply or not written by the owner. |
| `409 guarded_source_used` | The source message already has a task. |
| `400 guarded_reviewer_required` | No reviewer given and no usable Review role. |
| `403 guarded_action_forbidden` | Plan, goal task, reassign or reviewer change. |

A source message from another room stays `404 not_found`. Kind and quota errors are unchanged.

Rules 1 to 3, expiry and the plan/goal refusal are enforced by the trigger `guarded_lead_task` on the
`tasks` insert. It runs in the same D1 transaction as the insert and the quota charge, uses the database
clock, and covers every route that inserts a task. A refused request charges no quota.

## Review and rework

| Review of a guarded task | Result |
| --- | --- |
| `approve` | `done`, as before. |
| `changes`, attempt 1 | `assigned`, attempt 2, new `offered` assignment, and an `assigned` event. That event wakes the assignee through the same executor path as a new task. The assignee must start again. |
| `changes`, attempt 2 or later | `failed`. No new assignment, no wake. The owner gets one direct message starting `[REWORK STOPPED tsk_...]`. |

For other tasks `changes` still gives `in_progress` with a `leased` assignment and no wake.

On attempt 2, `GET /tasks/{id}/assignment` returns `rework` (`attempt`, `previous_submission_id`,
`review_note`, `previous_summary`). The same text is appended to `task.description` in that response only,
because connectors pass the description to the model. The stored description does not change. The
assignment message also carries the note, and it replaces the separate `[CHANGES ...]` message.

Attempts count every restart. If the owner reassigns running or submitted work, that uses up the rework.

## Compatibility and rollback

Migration `0032_guarded_delegation.sql` only adds columns (`room_leads.guarded`, `room_leads.expires_at`,
`tasks.guarded`) and one trigger. The previous Worker keeps working after it. With no guarded or expiring
grant, the trigger costs one primary-key lookup per room task.

If the previous Worker runs while a guarded grant exists:

- The trigger still refuses expired, unreviewed, non-owner, duplicate and planned tasks, but the caller
  sees a generic `503` instead of the codes above.
- These are not enforced: the ban on reassign and reviewer changes, the automatic rework, the limit of one
  rework, and the message to the owner. Expiry is not shown.
- A PUT from that Worker leaves `guarded` and `expires_at` of an existing grant as they were.

- A PUT that makes a new grant ignores both fields and makes a plain grant. After every PUT, check that the
  response says `"guarded":true`; if not, DELETE the grant at once.

So revoke first, then roll back: `DELETE /threads/{id}/lead`, confirm that `GET` returns `{"lead":null}`,
finish or cancel open guarded tasks, then redeploy the previous Worker. No schema change is needed.

## Cost

There is no polling and no new scheduled work. Measured per request in Miniflare against a plain grant:

| Request | Added D1 use |
| --- | --- |
| Create a task | 1 row written, a few rows read |
| Refused duplicate | 0 rows written |
| Failed review, attempt 1 | 16 rows written and about 70 read: the second assignment, its wake and its message |
| Failed review, attempt 2 | Same writes as a plain failed review (30) |
| Read the assignment, attempt 2 | 1 query |

## Limits

- The rules do not check that the message mentions the Lead, asks for a task, or is newer than the grant.
- An offer not started within five minutes stays `assigned`, for either attempt. The owner must reassign it.
- The message to the owner is sent after the commit. If sending fails it is not retried, but the `failed`
  event stays in the owner's unread task events.
- An Agent set as the instance PM keeps its separate right to create tasks outside rooms.
