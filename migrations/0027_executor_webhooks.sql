CREATE TABLE executor_settings (
  id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
);
INSERT INTO executor_settings VALUES (1,0);

CREATE TABLE executor_targets (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  runtime TEXT NOT NULL CHECK(runtime IN ('dots','grokbot','muse','duet')),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  configuration_revision INTEGER NOT NULL DEFAULT 1,
  credential_rejected INTEGER NOT NULL DEFAULT 0 CHECK(credential_rejected IN (0,1))
);

CREATE TABLE executor_events (
  id TEXT PRIMARY KEY,
  assignment_event_seq INTEGER NOT NULL REFERENCES task_events(seq),
  assignment_id TEXT NOT NULL UNIQUE REFERENCES task_assignments(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  expires_at INTEGER NOT NULL,
  wake_state TEXT NOT NULL DEFAULT 'pending' CHECK(wake_state IN ('pending','sending','accepted','failed','uncertain')),
  wake_attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  execution_holder TEXT,
  observed_hash TEXT,
  acknowledged_at TEXT
);
CREATE INDEX executor_events_dispatch ON executor_events(principal_id,wake_state,retry_at);

CREATE TRIGGER executor_assignment_event AFTER INSERT ON task_events WHEN NEW.kind='assigned'
BEGIN
  INSERT OR IGNORE INTO executor_events(id,assignment_event_seq,assignment_id,principal_id,task_id,expires_at)
    SELECT 'xev_'||a.id,NEW.seq,a.id,a.assignee_id,t.id,CAST(unixepoch(NEW.created_at,'subsec')*1000 AS INTEGER)+300000
    FROM tasks t JOIN task_assignments a ON a.id=t.active_assignment_id
    JOIN executor_targets x ON x.principal_id=a.assignee_id AND x.enabled=1
    JOIN executor_settings s ON s.id=1 AND s.enabled=1
    JOIN principals p ON p.id=a.assignee_id AND p.kind='agent' AND p.active=1
    WHERE t.id=NEW.task_id AND a.state='offered' AND t.creator_id<>a.assignee_id
      AND t.room_id IS NOT NULL AND EXISTS(SELECT 1 FROM thread_members WHERE thread_id=t.room_id AND principal_id=a.assignee_id)
      AND NOT EXISTS(SELECT 1 FROM json_each(t.depends_on) d WHERE NOT EXISTS(
        SELECT 1 FROM task_handoffs h WHERE h.from_task_id=d.value AND h.to_task_id=t.id
          AND h.to_assignment_id=a.id AND h.stage_approved_at IS NOT NULL))
      AND NOT EXISTS(WITH RECURSIVE ancestry(depth,room_id,depends_on,seen,repeated) AS (
        SELECT 0,t.room_id,t.depends_on,'|'||a.assignee_id||'|',0
        UNION ALL
        SELECT g.depth+1,k.room_id,k.depends_on,g.seen||k.assignee_id||'|',instr(g.seen,'|'||k.assignee_id||'|')>0
        FROM ancestry g JOIN json_each(g.depends_on) d JOIN tasks k ON k.id=d.value WHERE g.depth<4 AND g.repeated=0
      ) SELECT 1 FROM ancestry WHERE depth>3 OR room_id IS NOT t.room_id OR repeated=1);
END;
