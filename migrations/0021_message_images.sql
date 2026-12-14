CREATE TABLE message_images (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg')),
  base64 TEXT NOT NULL CHECK (length(base64) BETWEEN 1 AND 917504)
);
