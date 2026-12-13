CREATE TABLE wake_relays (
  id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  token_hash TEXT NOT NULL UNIQUE, targets TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(targets)),
  created_by TEXT NOT NULL REFERENCES principals(id), created_at TEXT NOT NULL,
  last_seen_at TEXT, revoked_at TEXT
);
CREATE TABLE wake_adapters (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  adapter TEXT NOT NULL CHECK(adapter IN ('routine_webhook','lan_relay','manual')),
  relay_id TEXT REFERENCES wake_relays(id),
  updated_by TEXT NOT NULL REFERENCES principals(id), updated_at TEXT NOT NULL,
  CHECK((adapter = 'lan_relay') = (relay_id IS NOT NULL))
);
CREATE TABLE wake_requests (
  id TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES principals(id),
  task_id TEXT REFERENCES tasks(id),
  adapter TEXT NOT NULL CHECK(adapter IN ('routine_webhook','lan_relay','manual')), relay_id TEXT REFERENCES wake_relays(id),
  state TEXT NOT NULL CHECK(state IN ('waiting','wake_requested','manual_wake_needed','runner_ready','claimed','expired','cancelled')),
  reason TEXT, requested_by TEXT NOT NULL REFERENCES principals(id), deadline_at TEXT NOT NULL,
  dispatch_attempts INTEGER NOT NULL DEFAULT 0, last_http_status INTEGER, dispatched_at TEXT,
  accepted_at TEXT, ready_at TEXT, claimed_at TEXT, closed_at TEXT,
  owner_notified_at TEXT, notify_result TEXT CHECK(notify_result IS NULL OR notify_result IN ('sent','failed')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX wake_requests_one_open ON wake_requests(principal_id) WHERE state IN ('waiting','wake_requested','manual_wake_needed','runner_ready');
CREATE INDEX wake_requests_deadline ON wake_requests(state, deadline_at);
CREATE INDEX wake_requests_relay ON wake_requests(relay_id, state);
