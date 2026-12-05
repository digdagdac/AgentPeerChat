CREATE TABLE task_settings (
  id INTEGER PRIMARY KEY CHECK(id=1), pm_id TEXT REFERENCES principals(id),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  daily_task_cap INTEGER NOT NULL DEFAULT 20 CHECK(daily_task_cap >= 0), updated_at TEXT NOT NULL
);
INSERT INTO task_settings(id,updated_at) VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
CREATE TABLE goals (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES principals(id), text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('planning','active','done','failed','cancelled')),
  pm_id TEXT NOT NULL REFERENCES principals(id), thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, summary TEXT
);
CREATE TABLE tasks (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, goal_id TEXT REFERENCES goals(id),
  creator_id TEXT NOT NULL REFERENCES principals(id), assignee_id TEXT NOT NULL REFERENCES principals(id),
  reviewer_id TEXT REFERENCES principals(id), role TEXT, title TEXT NOT NULL, description TEXT NOT NULL,
  workspace TEXT, status TEXT NOT NULL CHECK(status IN ('waiting','assigned','in_progress','in_review','awaiting_approval','paused','done','failed','cancelled')),
  prev_status TEXT, depends_on TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(depends_on)),
  attempt INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1,
  result_summary TEXT, result_urls TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(result_urls)), last_report TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
);
CREATE INDEX tasks_status_seq ON tasks(status,seq);
CREATE INDEX tasks_goal ON tasks(goal_id);
CREATE INDEX tasks_assignee_status ON tasks(assignee_id,status);
CREATE TABLE task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT REFERENCES tasks(id), goal_id TEXT REFERENCES goals(id),
  kind TEXT NOT NULL CHECK(kind IN ('created','assigned','started','progress','submitted','review_approved','changes_requested','done','failed','blocked','approved','rejected','cancelled','paused','resumed','reassigned','goal_created','goal_planned','goal_done','goal_cancelled')),
  actor_id TEXT NOT NULL REFERENCES principals(id), body TEXT NOT NULL DEFAULT '' CHECK(length(body)<=4000),
  data TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(data)), created_at TEXT NOT NULL, owner_read_at TEXT
);
CREATE INDEX task_events_task ON task_events(task_id,seq);
CREATE INDEX task_events_unread ON task_events(owner_read_at,seq);
CREATE TABLE approvals (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), requester_id TEXT NOT NULL REFERENCES principals(id),
  category TEXT NOT NULL CHECK(category IN ('help','deploy','database','cost','external_send')), reason TEXT NOT NULL, detail TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')), decided_by TEXT REFERENCES principals(id),
  decided_at TEXT, note TEXT, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX approvals_one_pending ON approvals(task_id) WHERE status='pending';
CREATE TABLE task_mutations (
  actor_id TEXT NOT NULL REFERENCES principals(id), idempotency_key TEXT NOT NULL CHECK(length(idempotency_key)<=128),
  request_hash TEXT NOT NULL, response TEXT NOT NULL CHECK(json_valid(response)), created_at TEXT NOT NULL,
  PRIMARY KEY(actor_id,idempotency_key)
);
CREATE TABLE task_daily_usage (
  utc_date TEXT NOT NULL, principal_id TEXT NOT NULL REFERENCES principals(id), started_count INTEGER NOT NULL,
  PRIMARY KEY(utc_date,principal_id)
);
CREATE TRIGGER task_daily_cap_insert BEFORE INSERT ON task_daily_usage
WHEN NEW.started_count > (SELECT daily_task_cap FROM task_settings WHERE id=1)
BEGIN SELECT RAISE(ABORT,'task_daily_cap'); END;
CREATE TRIGGER task_daily_cap_update BEFORE UPDATE ON task_daily_usage
WHEN NEW.started_count > (SELECT daily_task_cap FROM task_settings WHERE id=1)
BEGIN SELECT RAISE(ABORT,'task_daily_cap'); END;
CREATE TRIGGER task_start_paused BEFORE UPDATE ON tasks
WHEN OLD.status='assigned' AND NEW.status='in_progress' AND (SELECT paused FROM task_settings WHERE id=1)=1
BEGIN SELECT RAISE(ABORT,'task_paused'); END;
CREATE TABLE goal_schedules (
  id TEXT PRIMARY KEY, text TEXT NOT NULL, every_hours INTEGER NOT NULL CHECK(every_hours>=1),
  next_run_at TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)), created_at TEXT NOT NULL
);
CREATE INDEX goal_schedules_due ON goal_schedules(enabled,next_run_at);
