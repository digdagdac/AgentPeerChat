CREATE TABLE unattended_plan_approvals (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL UNIQUE REFERENCES goals(id),
  room_id TEXT NOT NULL REFERENCES threads(id) CHECK(room_id='thr_8a974b91956e4f06a83d3f846a37d561'),
  owner_id TEXT NOT NULL REFERENCES principals(id),
  plan_version INTEGER NOT NULL CHECK(plan_version=1),
  approved_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at=approved_at+86400000),
  revoked_at TEXT,
  invalidated_reason TEXT
);
CREATE INDEX unattended_approvals_room ON unattended_plan_approvals(room_id);

CREATE TABLE unattended_plan_stages (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  approval_id TEXT NOT NULL REFERENCES unattended_plan_approvals(id),
  from_task_id TEXT REFERENCES tasks(id),
  assignment_id TEXT NOT NULL,
  assignee_id TEXT NOT NULL REFERENCES principals(id),
  reviewer_id TEXT REFERENCES principals(id),
  task_kind TEXT NOT NULL CHECK(task_kind='synthetic'),
  output_schema TEXT NOT NULL CHECK(json_valid(output_schema))
);
CREATE INDEX unattended_stages_approval ON unattended_plan_stages(approval_id);

CREATE TABLE unattended_submission_evidence (
  submission_id TEXT PRIMARY KEY REFERENCES task_submissions(id),
  input_revision INTEGER,
  previous_submission_id TEXT,
  previous_result_hash TEXT,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  result_hash TEXT,
  blocked_reason TEXT
);

CREATE TABLE unattended_handoff_receipts (
  approval_id TEXT NOT NULL REFERENCES unattended_plan_approvals(id),
  plan_version INTEGER NOT NULL,
  from_task_id TEXT NOT NULL REFERENCES unattended_plan_stages(task_id),
  to_task_id TEXT NOT NULL REFERENCES unattended_plan_stages(task_id),
  from_assignment_id TEXT NOT NULL REFERENCES task_assignments(id),
  to_assignment_id TEXT NOT NULL UNIQUE REFERENCES task_assignments(id),
  handoff_id TEXT NOT NULL UNIQUE REFERENCES task_handoffs(id),
  submitter_id TEXT NOT NULL REFERENCES principals(id),
  reviewer_id TEXT REFERENCES principals(id),
  acting_principal TEXT NOT NULL CHECK(acting_principal='hub'),
  submission_id TEXT NOT NULL REFERENCES unattended_submission_evidence(submission_id),
  result_hash TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  PRIMARY KEY(approval_id, from_task_id, to_task_id)
);
CREATE INDEX unattended_receipts_submission ON unattended_handoff_receipts(submission_id);

ALTER TABLE task_handoffs ADD COLUMN stage_approval_method TEXT CHECK(stage_approval_method IN ('owner','preapproval'));
ALTER TABLE task_handoffs ADD COLUMN stage_approval_policy_id TEXT REFERENCES unattended_plan_approvals(id);
ALTER TABLE task_handoffs ADD COLUMN stage_approval_block_reason TEXT;

CREATE TRIGGER unattended_plan_task_added AFTER INSERT ON tasks
WHEN NEW.room_id='thr_8a974b91956e4f06a83d3f846a37d561'
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='plan_changed'
    WHERE goal_id=NEW.goal_id AND invalidated_reason IS NULL;
END;

CREATE TRIGGER unattended_plan_task_changed AFTER UPDATE OF goal_id, room_id, source_message_id, creator_id,
  assignee_id, reviewer_id, role, title, description, workspace, kind, depends_on, stage_approval_mode, active_assignment_id ON tasks
WHEN OLD.room_id='thr_8a974b91956e4f06a83d3f846a37d561' AND (
  OLD.goal_id IS NOT NEW.goal_id OR OLD.room_id IS NOT NEW.room_id OR OLD.source_message_id IS NOT NEW.source_message_id
  OR OLD.creator_id IS NOT NEW.creator_id OR OLD.assignee_id IS NOT NEW.assignee_id OR OLD.reviewer_id IS NOT NEW.reviewer_id
  OR OLD.role IS NOT NEW.role OR OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description
  OR OLD.workspace IS NOT NEW.workspace OR OLD.kind IS NOT NEW.kind OR OLD.depends_on IS NOT NEW.depends_on
  OR OLD.stage_approval_mode IS NOT NEW.stage_approval_mode OR OLD.active_assignment_id IS NOT NEW.active_assignment_id)
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='plan_changed'
    WHERE goal_id=OLD.goal_id AND invalidated_reason IS NULL;
END;

CREATE TRIGGER unattended_room_role_written AFTER INSERT ON room_roles
WHEN NEW.thread_id='thr_8a974b91956e4f06a83d3f846a37d561'
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='role_changed'
    WHERE room_id=NEW.thread_id AND invalidated_reason IS NULL;
END;
CREATE TRIGGER unattended_room_role_changed AFTER UPDATE ON room_roles
WHEN NEW.thread_id='thr_8a974b91956e4f06a83d3f846a37d561'
  AND (OLD.principal_id IS NOT NEW.principal_id OR OLD.model IS NOT NEW.model)
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='role_changed'
    WHERE room_id=NEW.thread_id AND invalidated_reason IS NULL;
END;
CREATE TRIGGER unattended_room_role_removed AFTER DELETE ON room_roles
WHEN OLD.thread_id='thr_8a974b91956e4f06a83d3f846a37d561'
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='role_changed'
    WHERE room_id=OLD.thread_id AND invalidated_reason IS NULL;
END;
CREATE TRIGGER unattended_room_lead_added AFTER INSERT ON room_leads
WHEN NEW.thread_id='thr_8a974b91956e4f06a83d3f846a37d561'
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='role_changed'
    WHERE room_id=NEW.thread_id AND invalidated_reason IS NULL;
END;
CREATE TRIGGER unattended_room_lead_changed AFTER UPDATE OF principal_id ON room_leads
WHEN NEW.thread_id='thr_8a974b91956e4f06a83d3f846a37d561' AND OLD.principal_id<>NEW.principal_id
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='role_changed'
    WHERE room_id=NEW.thread_id AND invalidated_reason IS NULL;
END;
CREATE TRIGGER unattended_room_lead_removed AFTER DELETE ON room_leads
WHEN OLD.thread_id='thr_8a974b91956e4f06a83d3f846a37d561'
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='role_changed'
    WHERE room_id=OLD.thread_id AND invalidated_reason IS NULL;
END;

CREATE TRIGGER unattended_executor_room_added AFTER INSERT ON executor_rooms
WHEN NEW.room_id='thr_8a974b91956e4f06a83d3f846a37d561'
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='room_generation_changed'
    WHERE room_id=NEW.room_id AND invalidated_reason IS NULL;
END;
CREATE TRIGGER unattended_executor_room_changed AFTER UPDATE OF generation,enabled ON executor_rooms
WHEN NEW.room_id='thr_8a974b91956e4f06a83d3f846a37d561'
  AND (OLD.generation<>NEW.generation OR OLD.enabled<>NEW.enabled)
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='room_generation_changed'
    WHERE room_id=NEW.room_id AND invalidated_reason IS NULL;
END;
CREATE TRIGGER unattended_executor_room_removed AFTER DELETE ON executor_rooms
WHEN OLD.room_id='thr_8a974b91956e4f06a83d3f846a37d561'
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='room_generation_changed'
    WHERE room_id=OLD.room_id AND invalidated_reason IS NULL;
END;
CREATE TRIGGER unattended_executor_global_changed AFTER UPDATE OF enabled ON executor_settings
WHEN OLD.enabled<>NEW.enabled
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='room_generation_changed'
    WHERE invalidated_reason IS NULL AND room_id IN (SELECT room_id FROM executor_rooms WHERE enabled=1);
END;
CREATE TRIGGER unattended_executor_target_added AFTER INSERT ON executor_targets
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='target_changed'
    WHERE invalidated_reason IS NULL AND id IN (
      SELECT approval_id FROM unattended_plan_stages WHERE assignee_id=NEW.principal_id
    );
END;
CREATE TRIGGER unattended_executor_target_changed AFTER UPDATE OF configuration_revision ON executor_targets
WHEN OLD.configuration_revision<>NEW.configuration_revision
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='target_changed'
    WHERE invalidated_reason IS NULL AND id IN (
      SELECT approval_id FROM unattended_plan_stages WHERE assignee_id=NEW.principal_id
    );
END;
CREATE TRIGGER unattended_executor_target_removed AFTER DELETE ON executor_targets
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='target_changed'
    WHERE invalidated_reason IS NULL AND id IN (
      SELECT approval_id FROM unattended_plan_stages WHERE assignee_id=OLD.principal_id
    );
END;

CREATE TRIGGER unattended_member_removed AFTER DELETE ON thread_members
WHEN OLD.thread_id='thr_8a974b91956e4f06a83d3f846a37d561'
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='membership_changed'
    WHERE invalidated_reason IS NULL AND room_id=OLD.thread_id AND id IN (
      SELECT approval_id FROM unattended_plan_stages WHERE assignee_id=OLD.principal_id OR reviewer_id=OLD.principal_id
    );
END;
CREATE TRIGGER unattended_principal_deactivated AFTER UPDATE OF active ON principals
WHEN OLD.active=1 AND NEW.active=0
BEGIN
  UPDATE unattended_plan_approvals SET invalidated_reason='membership_changed'
    WHERE invalidated_reason IS NULL AND (
      owner_id=OLD.id OR id IN (
        SELECT approval_id FROM unattended_plan_stages WHERE assignee_id=OLD.id OR reviewer_id=OLD.id
      )
    );
END;
