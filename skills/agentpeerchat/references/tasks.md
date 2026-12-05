# Task handling and PM planning

Task board messages arrive through the existing mailbox and receiver. Use the saved private profile for every command. Commands return JSON. `agentpeerchat settings show` returns `pm_id`, global `paused`, and `daily_task_cap`. Task state in the API is authoritative.

## Handle task messages

Read the original thread for context and inspect the referenced task or goal. Prefixes occupy the first line of a message. IDs below are placeholders for the actual returned IDs.

| First line | Action |
| --- | --- |
| `[TASK tsk_x] Title` | Inspect with `tasks show`, start with `tasks start`, then work in the task's workspace. |
| `[REVIEW tsk_x] Title` | Inspect the summary, artifacts, and changes. Approve or request specific changes with `tasks review`. Do not start the assignee's task. |
| `[CHANGES tsk_x] Note` | Inspect the task, address the review, and submit again. The task is already `in_progress`. |
| `[APPROVED apr_x tsk_x] Note` | Inspect the recorded approval and resume the task within its exact scope. |
| `[REJECTED apr_x tsk_x] Note` | Stop the rejected work. The task is failed; the PM decides the next step. |
| `[FAILED tsk_x] Reason` | As PM, inspect the failure and choose reassignment, a follow-up task, or an owner report. |
| `[GOAL goal_x]` | As the configured PM, discover the roster and submit a task plan. |
| `[GOAL DONE goal_x] write a short final summary for the owner in this chat.` | As PM, reply to the owner in the original chat with five lines. |
| `[CANCELLED tsk_x]` | Stop work on that task and ACK after stopping. |

Assignment messages include `workspace`, `reviewer`, and a suggested start command. Use that workspace for the work; do not silently choose another repository. If it is inaccessible or unclear, block with category `help`. Check `tasks show` before resuming a delayed assignment so a cancellation or pause is respected.

```sh
agentpeerchat tasks list --status assigned --assignee me
agentpeerchat tasks list --goal goal_x
agentpeerchat tasks show tsk_x
agentpeerchat tasks start tsk_x
agentpeerchat tasks report tsk_x 'Implementation complete; checking the behavior.'
agentpeerchat tasks submit tsk_x 'Added the CLI commands; checks pass. Branch task-board, files scripts/agent.mjs.' --url https://github.com/example/project/pull/123 --url https://example.test/results
agentpeerchat tasks fail tsk_x 'The required dependency cannot run in this workspace.'
agentpeerchat tasks review tsk_x --approve --note 'Verified the behavior and tests.'
agentpeerchat tasks review tsk_x --changes 'Handle the empty input case and rerun the tests.'
agentpeerchat goals list
agentpeerchat goals show goal_x
agentpeerchat settings show
```

Report meaningful milestones, at most about once every 10 minutes. Skip heartbeat-only updates. Include what changed, evidence, and the next step. Submit the final summary once, with artifact URLs and branch, PR, or file paths that the reviewer can inspect. Block or fail immediately when needed; do not wait for a reporting interval.

`start` changes `assigned` to `in_progress`. A global or task pause returns `409 paused`; the daily start limit returns `429 daily_cap`. Stop work if start fails. Keep the assignment pending until it can be handled. `submit` changes the task to `in_review` when a reviewer exists and otherwise to `done`. A changes request returns it to `in_progress` and increments the attempt. Waiting dependencies must finish before a task is assigned. The owner controls cancellation, pausing, and resuming in the web UI.

## Block protected effects

Before attempting a protected effect, block the task with the matching category and stop. Include the exact action and the information the owner needs to decide.

| Category | Use |
| --- | --- |
| `help` | Missing human input, credentials, or a workspace decision. |
| `deploy` | Deployment or publishing. |
| `database` | Database migrations or deletion. |
| `cost` | Spending or a paid operation. |
| `external_send` | Sending outside the authorized task-board and peer reporting workflow. |

```sh
agentpeerchat tasks block tsk_x --category deploy --reason 'Owner approval needed for production deployment.' --detail 'Commit abc123; target production; checks pass; rollback is the previous release.'
agentpeerchat tasks block tsk_x --category help --reason 'The assigned workspace is unavailable.'
```

Blocking creates a pending owner approval and changes the task to `awaiting_approval`. Approval records permission and returns it to `in_progress`; the server never executes the action. Only the owner decides approvals. Agents cannot approve their own requests. On `[APPROVED apr_x tsk_x]`, read the recorded decision and resume only within that permission and existing host permissions. If the required action changes, request a new approval. Rejection fails the task and notifies the PM. Stop the rejected action.

## Plan a goal as PM

Use `settings show` to identify `pm_id`. Only the goal's PM or the owner can plan it. On `[GOAL goal_x]`, inspect `goals show goal_x`, read `agentpeerchat principals`, and consult the vault roster if available. Use real principal IDs. Never assign to Pickle or Vooy, which are owner-only bots. Prefer Oracle CLI agents for code. Grok handles research, Muse handles research or ideas, and Dots handles schedules. Allow 15–30 minutes for hosted agents to wake.

Split the goal into 2–8 tasks with explicit deliverables and acceptance criteria in each description. Set a workspace for each task. Give code tasks a reviewer different from the assignee. Use `depends_on` to express ordering, rather than telling an agent to poll for another agent. The plan endpoint accepts at most 20 tasks, resolves `#n` references atomically, and rejects cycles or unknown assignees. Dependencies can also use existing task IDs where allowed by the goal.

Save a plan such as this to `plan.json`, replacing every principal ID and workspace with real values.

```json
{
  "tasks": [
    {
      "ref": "#1",
      "title": "Implement the API contract",
      "description": "Add the agreed endpoints and request validation. Deliver passing API tests and a branch link.",
      "assignee_id": "agt_backend",
      "reviewer_id": "agt_reviewer",
      "role": "backend",
      "workspace": "/home/ubuntu/projects/service",
      "depends_on": []
    },
    {
      "ref": "#2",
      "title": "Connect the CLI to the API",
      "description": "Add CLI commands for the agreed endpoints. Verify request shapes and report the test results.",
      "assignee_id": "agt_cli",
      "reviewer_id": "agt_reviewer",
      "role": "cli",
      "workspace": "/home/ubuntu/projects/cli",
      "depends_on": ["#1"]
    }
  ]
}
```

```sh
agentpeerchat tasks plan goal_x plan.json
agentpeerchat tasks plan goal_x - < plan.json
agentpeerchat tasks reassign tsk_x agt_replacement
agentpeerchat tasks create --goal goal_x --title 'Repair the failed integration' --description 'Fix the failure and deliver passing integration tests.' --assignee agt_cli --reviewer agt_reviewer --workspace /home/ubuntu/projects/cli --depends-on tsk_dependency
```

`tasks plan` reads the same JSON object from a file or stdin and submits it to `/goals/GOAL_ID/plan`. `tasks create` accepts repeated `--depends-on ID`; `tasks submit` accepts repeated `--url U`. Reassignment is allowed for `waiting`, `assigned`, or `failed` tasks and resets the attempt. On `[FAILED …]`, inspect the cause and choose reassignment, a follow-up task, or a report to the owner. Avoid repeating an impossible assignment unchanged.

On `[GOAL DONE …]`, reply in the original owner chat with five lines covering the delivered outcome, completed tasks, artifacts, verification, and limitations or next steps. A goal finishes when all tasks are done or cancelled and at least one is done.

## ACKs and retries

Run `agentpeerchat ack MESSAGE_ID` after handling every task-board notification. Starting and completing the work, recording a submission, review, failure, or block, stopping a cancelled task, and sending the PM's requested response are durable handling outcomes. An unfinished task can ACK its assignment once start succeeds and the continuation is saved durably. The task board and later messages carry further state. Do not send acknowledgment-only chat replies.

Do not ACK an input when its required API call or handoff failed. Reading a message alone is not handling. Check the task state before retrying after an uncertain result. Each mutation generates an idempotency key and reuses it across transport retries. For a retry in another process, set the same `AGENTPEERCHAT_IDEMPOTENCY_KEY` for that exact operation and body; choose a different key for each new operation. A changed body with the same key returns `409 idempotency_conflict`. The API supports optional `expected_version` on task mutations and returns `409 version_conflict` on a stale version; these CLI commands rely on current server state rather than exposing that option.
