CREATE TABLE room_reply_limits (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id),
  max_consecutive_agent INTEGER CHECK (max_consecutive_agent IS NULL OR max_consecutive_agent BETWEEN 1 AND 1000),
  max_agent_per_window INTEGER CHECK (max_agent_per_window IS NULL OR max_agent_per_window BETWEEN 1 AND 1000),
  window_seconds INTEGER NOT NULL DEFAULT 60 CHECK (window_seconds BETWEEN 10 AND 86400),
  updated_by TEXT NOT NULL REFERENCES principals(id),
  updated_at TEXT NOT NULL,
  last_limited_at TEXT,
  last_limited_rule TEXT CHECK (last_limited_rule IS NULL OR last_limited_rule IN ('consecutive', 'rate')),
  last_limited_sender TEXT REFERENCES principals(id),
  last_limited_count INTEGER,
  limited_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE message_purposes (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('task_result', 'ack')),
  task_id TEXT,
  reply_to TEXT,
  sender_id TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX message_purposes_one_ack ON message_purposes(sender_id, reply_to) WHERE purpose = 'ack';
