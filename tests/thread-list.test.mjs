import test from 'node:test';
import assert from 'node:assert/strict';
import { sentCountsSQL, THREAD_SENT_COUNTS_SQL, THREAD_SENDER_COUNTER_SQL } from '../src/thread-list.ts';
test('sent counts read the counter by default and the old aggregate on rollback', () => {
  assert.equal(sentCountsSQL(undefined, 3), THREAD_SENDER_COUNTER_SQL(3));
  assert.equal(sentCountsSQL('counter', 3), THREAD_SENDER_COUNTER_SQL(3));
  assert.equal(sentCountsSQL('aggregate', 3), THREAD_SENT_COUNTS_SQL(3));
  assert.match(THREAD_SENDER_COUNTER_SQL(2), /FROM thread_sender_counts WHERE thread_id IN \(\?,\?\)$/);
});
