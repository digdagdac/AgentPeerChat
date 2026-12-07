CREATE TABLE agent_availability (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  state TEXT NOT NULL CHECK(state IN ('available','limited','offline')),
  until TEXT,
  reason TEXT,
  set_by TEXT NOT NULL REFERENCES principals(id),
  updated_at TEXT NOT NULL
);
ALTER TABLE task_settings ADD COLUMN fallbacks TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(fallbacks));
ALTER TABLE task_settings ADD COLUMN handoff_minutes INTEGER NOT NULL DEFAULT 60 CHECK(handoff_minutes >= 0);
ALTER TABLE task_settings ADD COLUMN proxy_agents TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(proxy_agents));
CREATE TABLE task_events_v2 (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT REFERENCES tasks(id), goal_id TEXT REFERENCES goals(id),
  kind TEXT NOT NULL CHECK(kind IN ('created','assigned','started','progress','submitted','review_approved','changes_requested','done','failed','blocked','approved','rejected','cancelled','paused','resumed','reassigned','goal_created','goal_planned','goal_done','goal_cancelled','reviewer_changed','stalled','availability_changed')),
  actor_id TEXT NOT NULL REFERENCES principals(id), body TEXT NOT NULL DEFAULT '' CHECK(length(body)<=4000),
  data TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(data)), created_at TEXT NOT NULL, owner_read_at TEXT
);
INSERT INTO task_events_v2(seq,task_id,goal_id,kind,actor_id,body,data,created_at,owner_read_at) SELECT seq,task_id,goal_id,kind,actor_id,body,data,created_at,owner_read_at FROM task_events;
DROP TABLE task_events;
ALTER TABLE task_events_v2 RENAME TO task_events;
CREATE INDEX task_events_task ON task_events(task_id,seq);
CREATE INDEX task_events_unread ON task_events(owner_read_at,seq);
