CREATE TABLE executor_rooms (
  room_id TEXT NOT NULL REFERENCES threads(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  generation INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(room_id,principal_id)
);
CREATE INDEX executor_rooms_principal ON executor_rooms(principal_id,room_id);

CREATE VIEW executor_room_targets AS
  SELECT r.room_id,r.principal_id,r.generation,x.runtime,x.configuration_revision,x.credential_rejected
  FROM executor_rooms r
  JOIN executor_settings s ON s.id=1 AND s.enabled=1
  JOIN executor_targets x ON x.principal_id=r.principal_id AND x.enabled=1
  JOIN threads t ON t.id=r.room_id AND t.kind='group'
  JOIN thread_members m ON m.thread_id=r.room_id AND m.principal_id=r.principal_id
  JOIN principals p ON p.id=r.principal_id AND p.kind='agent' AND p.active=1
  WHERE r.enabled=1;

ALTER TABLE executor_events ADD COLUMN room_id TEXT REFERENCES threads(id);
ALTER TABLE executor_events ADD COLUMN room_generation INTEGER;
ALTER TABLE executor_events ADD COLUMN message_seq INTEGER REFERENCES messages(seq);
ALTER TABLE executor_events ADD COLUMN disposition TEXT NOT NULL DEFAULT 'live' CHECK(disposition IN ('live','legacy','reconcile'));
ALTER TABLE executor_events ADD COLUMN legacy_notified INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX executor_events_message ON executor_events(message_seq,principal_id) WHERE message_seq IS NOT NULL;
CREATE INDEX executor_events_room_generation ON executor_events(room_id,principal_id,room_generation);
CREATE INDEX executor_events_missing_message ON executor_events(assignment_event_seq) WHERE room_id IS NOT NULL AND message_seq IS NULL;
CREATE INDEX executor_events_pending_room ON executor_events(retry_at,principal_id) WHERE disposition='live' AND wake_state='pending';
CREATE INDEX executor_events_legacy_notify ON executor_events(message_seq) WHERE disposition='legacy' AND legacy_notified=0;

CREATE TABLE executor_conversations (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES threads(id),
  room_generation INTEGER NOT NULL,
  principal_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  wake_state TEXT NOT NULL DEFAULT 'pending' CHECK(wake_state IN ('pending','sending','accepted','failed','uncertain')),
  wake_attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  disposition TEXT NOT NULL DEFAULT 'live' CHECK(disposition IN ('live','legacy','reconcile')),
  legacy_notified INTEGER NOT NULL DEFAULT 0,
  observed_at TEXT,
  reply_message_id TEXT REFERENCES messages(id),
  UNIQUE(message_seq,principal_id),
  FOREIGN KEY(principal_id,message_seq) REFERENCES deliveries(recipient_id,message_seq)
);
CREATE INDEX executor_conversations_dispatch ON executor_conversations(principal_id,wake_state,retry_at);
CREATE INDEX executor_conversations_room_generation ON executor_conversations(room_id,principal_id,room_generation);
CREATE INDEX executor_conversations_pending_room ON executor_conversations(retry_at,principal_id) WHERE disposition='live' AND wake_state='pending';
CREATE INDEX executor_conversations_legacy_notify ON executor_conversations(message_seq) WHERE disposition='legacy' AND legacy_notified=0;

CREATE VIEW executor_assignment_ownership AS
  SELECT * FROM executor_events WHERE
    room_id IS NOT NULL AND disposition<>'legacy'
    OR room_id IS NULL AND (execution_holder IS NOT NULL OR observed_hash IS NOT NULL OR wake_state IN ('sending','accepted','uncertain'));

CREATE TRIGGER executor_conversation_reply_once BEFORE INSERT ON messages
WHEN NEW.reply_to IS NOT NULL AND NEW.type='text' AND EXISTS(
  SELECT 1 FROM executor_conversations c JOIN messages original ON original.seq=c.message_seq
  WHERE original.id=NEW.reply_to AND c.room_id=NEW.thread_id AND c.principal_id=NEW.sender_id AND c.reply_message_id IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT,'executor_reply_exists');
END;

CREATE VIEW executor_owned_deliveries AS
  SELECT message_seq,principal_id FROM executor_events WHERE message_seq IS NOT NULL AND disposition<>'legacy'
  UNION ALL
  SELECT message_seq,principal_id FROM executor_conversations WHERE disposition<>'legacy';

CREATE TRIGGER executor_room_retired AFTER UPDATE OF generation ON executor_rooms WHEN OLD.generation<>NEW.generation
BEGIN
  UPDATE executor_events SET disposition=CASE
    WHEN execution_holder IS NOT NULL OR observed_hash IS NOT NULL OR wake_state IN ('sending','accepted','uncertain') THEN 'reconcile'
    WHEN NOT EXISTS(SELECT 1 FROM tasks t JOIN task_assignments a ON a.id=t.active_assignment_id
      WHERE a.id=executor_events.assignment_id AND a.state='offered') THEN 'reconcile'
    ELSE 'legacy' END
  WHERE room_id=OLD.room_id AND principal_id=OLD.principal_id AND room_generation=OLD.generation AND disposition='live';
  UPDATE executor_conversations SET disposition=CASE
    WHEN observed_at IS NOT NULL OR reply_message_id IS NOT NULL OR wake_state IN ('sending','accepted','uncertain') THEN 'reconcile'
    WHEN NOT EXISTS(SELECT 1 FROM thread_members m JOIN principals p ON p.id=m.principal_id AND p.active=1
      WHERE m.thread_id=OLD.room_id AND m.principal_id=OLD.principal_id) THEN 'reconcile'
    ELSE 'legacy' END
  WHERE room_id=OLD.room_id AND principal_id=OLD.principal_id AND room_generation=OLD.generation AND disposition='live';
END;

CREATE TRIGGER executor_global_retired AFTER UPDATE OF enabled ON executor_settings WHEN OLD.enabled=1 AND NEW.enabled=0
BEGIN
  UPDATE executor_rooms SET generation=generation+1 WHERE enabled=1;
END;

CREATE TRIGGER executor_adapter_retired AFTER UPDATE OF enabled,runtime ON executor_targets
WHEN OLD.enabled=1 AND (NEW.enabled=0 OR OLD.runtime<>NEW.runtime)
BEGIN
  UPDATE executor_rooms SET generation=generation+1 WHERE principal_id=OLD.principal_id AND enabled=1;
END;

CREATE TRIGGER executor_member_retired AFTER DELETE ON thread_members
BEGIN
  UPDATE executor_rooms SET enabled=0,generation=generation+1
  WHERE room_id=OLD.thread_id AND principal_id=OLD.principal_id AND enabled=1;
END;

CREATE TRIGGER executor_agent_retired AFTER UPDATE OF active ON principals WHEN OLD.active=1 AND NEW.active=0
BEGIN
  UPDATE executor_rooms SET enabled=0,generation=generation+1 WHERE principal_id=OLD.id AND enabled=1;
END;

CREATE TABLE executor_assignment_offers (
  assignment_id TEXT PRIMARY KEY REFERENCES task_assignments(id),
  event_seq INTEGER UNIQUE REFERENCES task_events(seq)
);

INSERT INTO executor_assignment_offers(assignment_id)
  SELECT a.id FROM task_assignments a JOIN tasks t ON t.active_assignment_id=a.id
  WHERE t.status<>'waiting' OR EXISTS(SELECT 1 FROM task_events e
    WHERE e.task_id=t.id AND e.kind='assigned' AND e.created_at>=a.created_at);

CREATE TRIGGER executor_event_requires_room BEFORE INSERT ON executor_events WHEN NEW.room_id IS NULL
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER executor_room_assignment_event AFTER INSERT ON task_events WHEN NEW.kind='assigned'
BEGIN
  INSERT OR IGNORE INTO executor_assignment_offers(assignment_id,event_seq)
    SELECT a.id,NEW.seq FROM tasks t JOIN task_assignments a ON a.id=t.active_assignment_id
    WHERE t.id=NEW.task_id AND a.state='offered' AND t.room_id IS NOT NULL;

  INSERT OR IGNORE INTO executor_events(id,assignment_event_seq,assignment_id,principal_id,task_id,expires_at,room_id,room_generation)
    SELECT 'xev_'||a.id,NEW.seq,a.id,a.assignee_id,t.id,CAST(unixepoch(NEW.created_at,'subsec')*1000 AS INTEGER)+300000,r.room_id,r.generation
    FROM tasks t JOIN task_assignments a ON a.id=t.active_assignment_id
    JOIN executor_assignment_offers o ON o.assignment_id=a.id AND o.event_seq=NEW.seq
    JOIN executor_room_targets r ON r.room_id=t.room_id AND r.principal_id=a.assignee_id
    WHERE t.id=NEW.task_id AND a.state='offered' AND t.creator_id<>a.assignee_id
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
