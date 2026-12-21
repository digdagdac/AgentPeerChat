// threads.message_count is maintained in the same batch as every message insert.
// Per-participant sent counts are grouped once per page: a correlated COUNT per
// member walks messages_sender_seq across every thread that sender ever used.
const LIST_COLUMNS = `SELECT t.rowid AS cursor, t.*,
      (SELECT json_group_array(json_object('id', pm.id, 'name', pm.name, 'kind', pm.kind, 'avatar', pm.avatar)) FROM thread_members tm JOIN principals pm ON pm.id = tm.principal_id WHERE tm.thread_id = t.id) AS participants,
      (SELECT json_object('type', m.type, 'content', json(m.content), 'sender_id', m.sender_id, 'created_at', m.created_at) FROM messages m WHERE m.seq = t.last_message_seq) AS last_message
      FROM threads t`;
const MEMBER_ONLY = 'AND EXISTS (SELECT 1 FROM thread_members tm WHERE tm.thread_id = t.id AND tm.principal_id = ?)';
export const THREAD_LIST_SQL = (agent: boolean) => `${LIST_COLUMNS} WHERE t.rowid > ? ${agent ? MEMBER_ONLY : ''}
      ORDER BY t.rowid ASC LIMIT ?`;
// One list entry by id, with the same visibility rule as the list.
export const THREAD_SUMMARY_SQL = (agent: boolean) => `${LIST_COLUMNS} WHERE t.id = ? ${agent ? MEMBER_ONLY : ''}`;

const ids = (threads: number) => Array(threads).fill('?').join(',');
// Old read path: regroups every message of the page's threads (grows with history).
export const THREAD_SENT_COUNTS_SQL = (threads: number) =>
  `SELECT thread_id, sender_id, COUNT(*) AS sent_count FROM messages WHERE thread_id IN (${ids(threads)}) GROUP BY thread_id, sender_id`;
// Counter read path (migration 0029): one row per (thread, sender), independent of history.
export const THREAD_SENDER_COUNTER_SQL = (threads: number) =>
  `SELECT thread_id, sender_id, sent_count FROM thread_sender_counts WHERE thread_id IN (${ids(threads)})`;
// Rollback switch: SENT_COUNTS_SOURCE=aggregate reads the old aggregate again. The
// table and trigger stay in place and keep counting either way.
export const sentCountsSQL = (source: string | undefined, threads: number) =>
  source === 'aggregate' ? THREAD_SENT_COUNTS_SQL(threads) : THREAD_SENDER_COUNTER_SQL(threads);
// Equality check of the counter against history. 0 means every pair matches.
export const SENDER_COUNTS_MISMATCH_SQL = `SELECT
  (SELECT COUNT(*) FROM (SELECT thread_id, sender_id, COUNT(*) FROM messages GROUP BY thread_id, sender_id
    EXCEPT SELECT thread_id, sender_id, sent_count FROM thread_sender_counts)) +
  (SELECT COUNT(*) FROM (SELECT thread_id, sender_id, sent_count FROM thread_sender_counts
    EXCEPT SELECT thread_id, sender_id, COUNT(*) FROM messages GROUP BY thread_id, sender_id)) AS mismatches`;

type SentCount = { thread_id: string; sender_id: string; sent_count: number };
export function withSentCounts<T extends { id: string; participants: { id: string }[] }>(items: T[], counts: SentCount[]) {
  const sent = new Map(counts.map(row => [`${row.thread_id}\n${row.sender_id}`, row.sent_count]));
  return items.map(item => ({ ...item, participants: item.participants.map(person => ({ ...person, sent_count: sent.get(`${item.id}\n${person.id}`) ?? 0 })) }));
}
