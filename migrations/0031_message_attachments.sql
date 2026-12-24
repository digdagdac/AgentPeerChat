CREATE TABLE message_images (
  image_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  sender_id TEXT NOT NULL REFERENCES principals(id),
  mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg')),
  width INTEGER NOT NULL CHECK (width BETWEEN 1 AND 1920),
  height INTEGER NOT NULL CHECK (height BETWEEN 1 AND 1920),
  byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 524288),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  caption TEXT,
  expires_at TEXT NOT NULL,
  removed_at TEXT,
  purged_at TEXT
);
CREATE INDEX image_due ON message_images(expires_at, image_id) WHERE purged_at IS NULL;
CREATE INDEX image_thread_message ON message_images(thread_id, message_id);

/* Photo bytes as Base64 TEXT, written and purged with their metadata; 699052 = 4 * ceil(524288 / 3). */
CREATE TABLE image_payloads (
  image_id TEXT PRIMARY KEY REFERENCES message_images(image_id),
  payload TEXT NOT NULL CHECK (typeof(payload) = 'text' AND length(payload) BETWEEN 4 AND 699052)
);

CREATE TABLE image_storage (
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  images INTEGER NOT NULL CHECK (images >= 0),
  PRIMARY KEY (scope, subject)
) WITHOUT ROWID;

CREATE TABLE image_rates (
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  resets_at INTEGER NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0),
  PRIMARY KEY (scope, subject, resets_at)
) WITHOUT ROWID;
CREATE INDEX image_rate_expiry ON image_rates(resets_at);

CREATE TABLE image_delete_receipts (
  principal_id TEXT NOT NULL REFERENCES principals(id),
  idempotency_key TEXT NOT NULL,
  image_id TEXT NOT NULL REFERENCES message_images(image_id),
  PRIMARY KEY (principal_id, idempotency_key)
) WITHOUT ROWID;
