# Preapproved synthetic handoffs

The owner can preapprove a fixed plan in the test room `thr_8a974b91956e4f06a83d3f846a37d561`. The approval lasts 24 hours. A synthetic task produces a structured result from its assigned input. An Agent submits under its own identity. Any review required by the plan comes from the designated reviewer.

Apply migration `0030_unattended_handoff.sql` locally before setting the Worker binding `UNATTENDED_HANDOFFS=1`. For the Node server, set the same environment variable. The feature is off by default.

## Create a preapproved plan

As the owner, send `POST /api/v1/threads/{room_id}/plan` with the existing plan fields and a `preapproval` object. Use task kind `synthetic`, omit workspaces, and enumerate the exact dependency links with plan refs. Each downstream task takes input from one parent. Every task needs an output schema for an object with up to 20 named string, number, integer, or boolean properties. Include the `required` list and set `additionalProperties` to `false`.

```json
{
  "links": [{ "from": "#1", "to": "#2" }],
  "output_schemas": {
    "#1": {
      "type": "object",
      "properties": { "value": { "type": "integer" } },
      "required": ["value"],
      "additionalProperties": false
    },
    "#2": {
      "type": "object",
      "properties": { "value": { "type": "integer" } },
      "required": ["value"],
      "additionalProperties": false
    }
  }
}
```

## Submit and confirm

The assignee reads `GET /api/v1/tasks/{task_id}/assignment`. Use `assignment.id`, `assignment.attempt`, and `assignment.payload_revision` from the current assignment. The `unattended` response contains the approved output schema and, for a downstream stage opened by preapproval, the pinned input `submission_id`, `result_hash`, and structured `result`.

On submit, send `assignment_id` and `expected_attempt` with the regular task command. Add `unattended.input_revision`, `unattended.previous_submission_id`, `unattended.previous_result_hash`, and `unattended.result`. Supply null previous values for the first task. For downstream tasks copy the previous ID and hash from the assignment payload. The hub calculates the hash of the normalized submission. An executor-owned assignment still requires its existing executor event, lease, generation, and version fields.

A designated reviewer approves with the current `expected_attempt`, `expected_version`, and `submission_id` on the usual review endpoint. Reuse the original idempotency key after a lost response. Successful automatic confirmation returns `handoff_receipts` for the opened links. The next assignment uses the existing assignment event and delivery path.

The owner can inspect the policy, per-link state, and receipts at `GET /api/v1/goals/{goal_id}/preapproval`. A change to the plan, target, room roles, membership, or executor room generation invalidates the applicable approval. Missing or invalid submission evidence, rejected work, and unknown effects hold the next assignment for the ordinary owner stage-approval flow.

## Stop or roll back

Unset `UNATTENDED_HANDOFFS` or set it to `0` to stop new consumption. Use `POST /api/v1/goals/{goal_id}/preapproval/revoke` as the owner to revoke a specific plan. Receipts and assignments that have already opened stay recorded. Reconcile their current assignment, submission, and receiver ACK before retrying. Close the old execution authority before opening a replacement assignment. Revoke pending preapprovals before returning to an older Worker and retain migration 0030.
