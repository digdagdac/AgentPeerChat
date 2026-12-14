CREATE INDEX task_events_notification_mutation ON task_events(json_extract(data,'$.mutation'));
CREATE TABLE task_notification_outbox (
  event_seq INTEGER PRIMARY KEY REFERENCES task_events(seq) ON DELETE CASCADE,
  mutation TEXT NOT NULL,
  origin TEXT NOT NULL,
  due_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX task_notification_due ON task_notification_outbox(due_at,event_seq);
CREATE INDEX task_notification_mutation ON task_notification_outbox(mutation,due_at,event_seq);
