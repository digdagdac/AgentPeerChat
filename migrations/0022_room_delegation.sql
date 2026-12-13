CREATE TABLE room_leads (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  allowed_task_kinds TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(allowed_task_kinds)),
  assignment_limit INTEGER NOT NULL CHECK(assignment_limit BETWEEN 0 AND 10000),
  assignment_used INTEGER NOT NULL DEFAULT 0 CHECK(assignment_used >= 0),
  reset_period TEXT NOT NULL DEFAULT 'none' CHECK(reset_period IN ('none','day','week')),
  period_started_at TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES principals(id), updated_at TEXT NOT NULL,
  CONSTRAINT delegation_quota CHECK(assignment_used <= assignment_limit)
);
CREATE TABLE room_roles (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  role TEXT NOT NULL CHECK(role IN ('build','review')),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  model TEXT CHECK(model IS NULL OR length(model) BETWEEN 1 AND 80),
  updated_by TEXT NOT NULL REFERENCES principals(id), updated_at TEXT NOT NULL,
  PRIMARY KEY(thread_id, role)
);
ALTER TABLE tasks ADD COLUMN room_id TEXT REFERENCES threads(id);
ALTER TABLE tasks ADD COLUMN source_message_id TEXT;
ALTER TABLE tasks ADD COLUMN kind TEXT;
CREATE INDEX tasks_room ON tasks(room_id, seq);
CREATE INDEX tasks_source_message ON tasks(source_message_id);
