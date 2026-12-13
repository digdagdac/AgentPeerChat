CREATE TABLE IF NOT EXISTS agent_machines (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  machine_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
  multi_task_wake INTEGER NOT NULL DEFAULT 0 CHECK(multi_task_wake IN (0,1)),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wake_request_tasks (
  wake_request_id TEXT NOT NULL REFERENCES wake_requests(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  machine_id TEXT,
  machine_generation INTEGER,
  assignment_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK(attempt >= 1),
  state TEXT NOT NULL CHECK(state IN ('waiting','ready','claimed','expired','cancelled')),
  reason TEXT,
  deadline_at TEXT NOT NULL,
  ready_at TEXT,
  claimed_at TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(wake_request_id, task_id)
);
CREATE INDEX IF NOT EXISTS wake_request_tasks_task ON wake_request_tasks(task_id, state);
CREATE INDEX IF NOT EXISTS wake_request_tasks_principal ON wake_request_tasks(principal_id, state);
CREATE TABLE IF NOT EXISTS wake_dispatch_claims (
  wake_request_id TEXT PRIMARY KEY REFERENCES wake_requests(id),
  dispatch_id TEXT NOT NULL UNIQUE,
  holder TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('claimed','accepted','uncertain','rejected')),
  http_status INTEGER,
  claimed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_wake_counters (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  machine_id TEXT NOT NULL,
  machine_generation INTEGER NOT NULL DEFAULT 1 CHECK(machine_generation >= 1),
  consecutive_expired_count INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_expired_count >= 0),
  last_wake_id TEXT,
  last_event_at TEXT,
  last_ready_at TEXT,
  last_ready_wake_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(task_id, machine_id)
);
CREATE TABLE IF NOT EXISTS task_wake_expiry_counted (
  wake_request_id TEXT NOT NULL REFERENCES wake_requests(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  machine_id TEXT NOT NULL,
  counted_at TEXT NOT NULL,
  PRIMARY KEY(wake_request_id, task_id)
);
CREATE TABLE IF NOT EXISTS stale_attempt_audits (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  room_id TEXT,
  actor_id TEXT NOT NULL REFERENCES principals(id),
  command TEXT NOT NULL,
  rejected_attempt INTEGER,
  rejected_assignment_id TEXT,
  reason TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  hit_count INTEGER NOT NULL DEFAULT 1 CHECK(hit_count >= 1),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS stale_attempt_audits_task ON stale_attempt_audits(task_id, last_seen_at);
CREATE INDEX IF NOT EXISTS stale_attempt_audits_room ON stale_attempt_audits(room_id, last_seen_at);
CREATE TABLE IF NOT EXISTS task_assignments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  assignee_id TEXT NOT NULL REFERENCES principals(id),
  generation INTEGER NOT NULL CHECK(generation >= 1),
  attempt INTEGER NOT NULL CHECK(attempt >= 1),
  state TEXT NOT NULL CHECK(state IN ('offered','leased','submitted','closed')),
  close_reason TEXT,
  lease_deadline_at TEXT,
  payload_fetched_at TEXT,
  payload_revision INTEGER NOT NULL DEFAULT 1 CHECK(payload_revision >= 1),
  receipt_confirmed_at TEXT,
  input_handoffs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(input_handoffs)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS task_assignments_one_active ON task_assignments(task_id) WHERE state IN ('offered','leased');
CREATE INDEX IF NOT EXISTS task_assignments_task_gen ON task_assignments(task_id, generation);
CREATE TABLE IF NOT EXISTS task_submissions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  assignment_id TEXT,
  attempt INTEGER NOT NULL CHECK(attempt >= 1),
  task_version INTEGER NOT NULL CHECK(task_version >= 1),
  submission_seq INTEGER,
  author_id TEXT NOT NULL REFERENCES principals(id),
  recorded_by TEXT REFERENCES principals(id),
  summary TEXT NOT NULL,
  urls TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(urls)),
  evidence_hash TEXT NOT NULL,
  content_digest TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','approved','changes_requested','superseded')),
  reviewed_by TEXT REFERENCES principals(id),
  reviewed_at TEXT,
  review_note TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_submissions_event_seq ON task_submissions(task_id, submission_seq) WHERE submission_seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_submissions_task ON task_submissions(task_id, created_at, id);
CREATE TABLE IF NOT EXISTS approval_effect_leases (
  approval_id TEXT PRIMARY KEY REFERENCES approvals(id),
  effect_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  assignment_id TEXT,
  attempt INTEGER NOT NULL CHECK(attempt >= 1),
  holder_id TEXT NOT NULL REFERENCES principals(id),
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('started','succeeded','failed','unknown','resolved_done','resolved_retry','resolved_stopped')),
  external_receipt_id TEXT,
  resolution_note TEXT,
  resolved_by TEXT REFERENCES principals(id),
  resolved_at TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approval_effect_leases_task ON approval_effect_leases(task_id, state);
CREATE TABLE IF NOT EXISTS task_handoffs (
  id TEXT PRIMARY KEY,
  from_task_id TEXT NOT NULL REFERENCES tasks(id),
  from_submission_id TEXT NOT NULL REFERENCES task_submissions(id),
  to_task_id TEXT NOT NULL REFERENCES tasks(id),
  to_assignment_id TEXT,
  evidence_hash TEXT NOT NULL,
  urls TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(urls)),
  summary TEXT NOT NULL,
  stage_approval_required INTEGER NOT NULL DEFAULT 0 CHECK(stage_approval_required IN (0,1)),
  stage_approved_by TEXT REFERENCES principals(id),
  stage_approved_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(from_submission_id, to_task_id)
);
CREATE INDEX IF NOT EXISTS task_handoffs_to_task ON task_handoffs(to_task_id, created_at);
ALTER TABLE goals ADD COLUMN room_id TEXT REFERENCES threads(id);
ALTER TABLE goals ADD COLUMN source_message_id TEXT;
ALTER TABLE tasks ADD COLUMN stage_approval_mode TEXT NOT NULL DEFAULT 'auto' CHECK(stage_approval_mode IN ('auto','owner_gate'));
ALTER TABLE tasks ADD COLUMN active_assignment_id TEXT;
ALTER TABLE tasks ADD COLUMN active_submission_id TEXT;
ALTER TABLE tasks ADD COLUMN inspection_status TEXT CHECK(inspection_status IS NULL OR inspection_status IN ('needs_inspection','resolved_done','resolved_retry','resolved_stopped'));
ALTER TABLE threads ADD COLUMN workroom_mode INTEGER NOT NULL DEFAULT 0 CHECK(workroom_mode IN (0,1));
ALTER TABLE wake_requests ADD COLUMN machine_id TEXT;
ALTER TABLE wake_requests ADD COLUMN machine_generation INTEGER;
CREATE INDEX IF NOT EXISTS goals_room ON goals(room_id);
