INSERT OR IGNORE INTO wake_request_tasks(
  wake_request_id, task_id, principal_id, assignment_id, attempt, state, reason,
  deadline_at, ready_at, claimed_at, closed_at, created_at, updated_at
)
SELECT w.id, w.task_id, w.principal_id, t.active_assignment_id, t.attempt,
  CASE w.state
    WHEN 'runner_ready' THEN 'ready'
    WHEN 'claimed' THEN 'claimed'
    WHEN 'expired' THEN 'expired'
    WHEN 'cancelled' THEN 'cancelled'
    ELSE 'waiting'
  END,
  w.reason, w.deadline_at, w.ready_at, w.claimed_at, w.closed_at, w.created_at, w.updated_at
FROM wake_requests w
JOIN tasks t ON t.id = w.task_id
WHERE w.task_id IS NOT NULL;

INSERT OR IGNORE INTO task_submissions(
  id, task_id, assignment_id, attempt, task_version, submission_seq,
  author_id, recorded_by, summary, urls, evidence_hash, content_digest, review_status, created_at
)
SELECT
  'sub_seq_' || e.seq,
  e.task_id,
  NULL,
  CAST(json_extract(e.data, '$.attempt') AS INTEGER),
  COALESCE(CAST(json_extract(e.data, '$.version') AS INTEGER), 1),
  e.seq,
  COALESCE(json_extract(e.data, '$.author'), t.assignee_id),
  COALESCE(json_extract(e.data, '$.recorded_by'), json_extract(e.data, '$.proxy_by')),
  COALESCE(e.body, ''),
  COALESCE(CASE WHEN json_type(e.data, '$.urls') = 'array' THEN json_extract(e.data, '$.urls') ELSE '[]' END, '[]'),
  json_extract(e.data, '$.evidence_hash'),
  json_extract(e.data, '$.content_digest'),
  CASE
    WHEN t.status = 'done' AND CAST(json_extract(e.data, '$.attempt') AS INTEGER) = t.attempt THEN 'approved'
    WHEN CAST(json_extract(e.data, '$.attempt') AS INTEGER) < t.attempt THEN 'changes_requested'
    ELSE 'pending'
  END,
  e.created_at
FROM task_events e
JOIN tasks t ON t.id = e.task_id
WHERE e.kind = 'submitted'
  AND e.task_id IS NOT NULL
  AND json_type(e.data, '$.evidence_hash') = 'text'
  AND length(json_extract(e.data, '$.evidence_hash')) > 0
  AND json_type(e.data, '$.attempt') = 'integer'
  AND NOT EXISTS (
    SELECT 1 FROM task_submissions s
    WHERE s.task_id = e.task_id
      AND (
        (json_type(e.data, '$.submission_id') = 'text' AND s.id = json_extract(e.data, '$.submission_id'))
        OR s.submission_seq = e.seq
        OR (s.attempt = CAST(json_extract(e.data, '$.attempt') AS INTEGER) AND s.evidence_hash = json_extract(e.data, '$.evidence_hash'))
      )
  );

UPDATE tasks
SET active_submission_id = (
  SELECT s.id FROM task_submissions s
  WHERE s.task_id = tasks.id AND s.attempt = tasks.attempt
  ORDER BY s.created_at DESC, s.id DESC LIMIT 1
)
WHERE status = 'in_review'
  AND active_submission_id IS NULL
  AND EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = tasks.id AND s.attempt = tasks.attempt);

INSERT OR IGNORE INTO task_assignments(
  id, task_id, assignee_id, generation, attempt, state, payload_revision, receipt_confirmed_at, created_at, updated_at
)
SELECT
  'asg_bf_' || t.id || '_' || t.attempt,
  t.id,
  t.assignee_id,
  CASE WHEN t.attempt < 1 THEN 1 ELSE t.attempt END,
  CASE WHEN t.attempt < 1 THEN 1 ELSE t.attempt END,
  CASE
    WHEN t.status IN ('in_progress', 'awaiting_approval') THEN 'leased'
    WHEN t.status = 'in_review' THEN 'submitted'
    ELSE 'offered'
  END,
  1,
  CASE WHEN t.status IN ('in_progress', 'awaiting_approval') THEN COALESCE(t.started_at, t.updated_at) ELSE NULL END,
  t.created_at,
  t.updated_at
FROM tasks t
WHERE t.status IN ('waiting', 'assigned', 'in_progress', 'in_review', 'awaiting_approval')
  AND t.active_assignment_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM task_assignments a WHERE a.task_id = t.id);

UPDATE tasks
SET active_assignment_id = (
  SELECT a.id FROM task_assignments a
  WHERE a.task_id = tasks.id
  ORDER BY a.generation DESC, a.created_at DESC LIMIT 1
)
WHERE status IN ('waiting', 'assigned', 'in_progress', 'in_review', 'awaiting_approval')
  AND active_assignment_id IS NULL
  AND EXISTS (SELECT 1 FROM task_assignments a WHERE a.task_id = tasks.id);

UPDATE tasks
SET inspection_status = 'needs_inspection'
WHERE inspection_status IS NULL
  AND EXISTS (
    SELECT 1 FROM approvals a
    WHERE a.task_id = tasks.id AND a.effect_status = 'unknown' AND a.superseded_by IS NULL
  );
