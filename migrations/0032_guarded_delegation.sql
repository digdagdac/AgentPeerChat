ALTER TABLE room_leads ADD COLUMN guarded INTEGER NOT NULL DEFAULT 0 CHECK(guarded IN (0,1));
ALTER TABLE room_leads ADD COLUMN expires_at TEXT;
ALTER TABLE tasks ADD COLUMN guarded INTEGER NOT NULL DEFAULT 0 CHECK(guarded IN (0,1));

CREATE TRIGGER guarded_lead_task AFTER INSERT ON tasks
WHEN EXISTS(SELECT 1 FROM room_leads WHERE thread_id=NEW.room_id AND principal_id=NEW.creator_id AND (guarded=1 OR expires_at IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT,'delegation_expired') FROM room_leads
    WHERE thread_id=NEW.room_id AND expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now');
  SELECT CASE
    WHEN NEW.goal_id IS NOT NULL THEN RAISE(ABORT,'guarded_action_forbidden')
    WHEN NOT EXISTS(SELECT 1 FROM messages m JOIN principals p ON p.id=m.sender_id
      WHERE m.id=NEW.source_message_id AND m.thread_id=NEW.room_id AND m.reply_to IS NULL AND p.kind='owner') THEN RAISE(ABORT,'guarded_source_not_owner')
    WHEN EXISTS(SELECT 1 FROM tasks WHERE source_message_id=NEW.source_message_id AND id<>NEW.id) THEN RAISE(ABORT,'guarded_source_used')
    WHEN NEW.reviewer_id IS NULL THEN RAISE(ABORT,'guarded_reviewer_required')
    END FROM room_leads WHERE thread_id=NEW.room_id AND guarded=1;
  UPDATE tasks SET guarded=1 WHERE id=NEW.id AND EXISTS(SELECT 1 FROM room_leads WHERE thread_id=NEW.room_id AND guarded=1);
END;
