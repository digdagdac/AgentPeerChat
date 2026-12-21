/* Per-thread, per-sender message counts for the conversation list (item 105).
   Keyed by (thread, sender), not membership, so first-message auto joins, leave and
   rejoin, and non-member history keep the meaning of participants[].sent_count.
   Only an actual messages INSERT counts: replays never insert, and an aborted insert
   or failed batch rolls the counter back with it. Messages are never deleted or moved
   between threads or senders; a future path that does must decrement in the same
   transaction. */
CREATE TABLE thread_sender_counts (
  thread_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sent_count INTEGER NOT NULL CHECK (sent_count >= 0),
  PRIMARY KEY (thread_id, sender_id)
) WITHOUT ROWID;

CREATE TRIGGER messages_count_sender AFTER INSERT ON messages
BEGIN
  INSERT INTO thread_sender_counts(thread_id, sender_id, sent_count) VALUES (NEW.thread_id, NEW.sender_id, 1)
  ON CONFLICT(thread_id, sender_id) DO UPDATE SET sent_count = sent_count + 1;
END;

/* Backfill after the trigger exists. Setting (not adding) the full count is correct
   even if an insert lands between these statements: COUNT(*) already includes it.
   Production size on 2026-12-21: 597 messages, 47 sender pairs. */
INSERT INTO thread_sender_counts(thread_id, sender_id, sent_count)
  SELECT thread_id, sender_id, COUNT(*) FROM messages WHERE true GROUP BY thread_id, sender_id
  ON CONFLICT(thread_id, sender_id) DO UPDATE SET sent_count = excluded.sent_count;
