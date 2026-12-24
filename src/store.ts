import type { Message, MessageStore, NewMessage, Page } from './types';

export type MessageRow = Omit<Message, 'content' | 'mentions'> & { content: string; mentions?: string; request_hash?: string };
// Bound serialized item content as well as item count. The API envelope and thread
// metadata are additional; a single oversized legacy item still makes progress.
const PAGE_ITEM_BYTES = 256 * 1024;
const encoder = new TextEncoder();
export const decodeMessage = (row: MessageRow): Message => {
  const { request_hash: _hash, reply_to, mentions, ...message } = row;
  const targets: string[] = JSON.parse(mentions || '[]');
  return { ...message, ...(reply_to ? { reply_to } : {}), ...(targets.length ? { mentions: targets } : {}), content: JSON.parse(row.content) };
};
function page(rows: MessageRow[], cursor: number, limit: number): Page<Message> {
  const items: Message[] = [];
  let bytes = 2; // JSON array brackets.
  for (const row of rows.slice(0, limit)) {
    const item = decodeMessage(row), itemBytes = encoder.encode(JSON.stringify(item)).byteLength + (items.length ? 1 : 0);
    if (items.length && bytes + itemBytes > PAGE_ITEM_BYTES) break;
    items.push(item);
    bytes += itemBytes;
  }
  return { items, next_cursor: String(items.at(-1)?.seq ?? cursor), has_more: rows.length > items.length };
}

export class IdempotencyConflict extends Error {}
export class ReplyLimitExceeded extends Error {}
export class ExecutorReplyExists extends Error {}

export class D1MessageStore implements MessageStore {
  constructor(private db: D1Database) {}

  async put(m: NewMessage, guards: D1PreparedStatement[] = []): Promise<{ message: Message; replayed: boolean }> {
    const existing = await this.db.prepare('SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?')
      .bind(m.sender_id, m.idempotency_key).first<MessageRow>();
    if (existing) return this.replay(existing, m);
    const statements: D1PreparedStatement[] = [...guards];
    if (m.assignmentEventSeq !== undefined) {
      statements.push(this.db.prepare(`SELECT CASE WHEN EXISTS(
        SELECT 1 FROM executor_assignment_offers o JOIN task_assignments a ON a.id=o.assignment_id
        JOIN tasks t ON t.id=a.task_id WHERE o.event_seq=? AND t.active_assignment_id IS NOT a.id
      ) THEN json_extract('stale_assignment_notice','$') ELSE 1 END`).bind(m.assignmentEventSeq));
    }
    if (m.new_thread) {
      statements.push(this.db.prepare(`INSERT ${m.new_thread.kind === 'direct' ? 'OR IGNORE ' : ''}INTO threads(id, title, created_by, kind) VALUES (?, ?, ?, ?)` )
        .bind(m.thread_id, m.new_thread.title, m.sender_id, m.new_thread.kind ?? 'group'));
      statements.push(this.db.prepare(`INSERT ${m.new_thread.kind === 'direct' ? 'OR IGNORE ' : ''}INTO thread_members(thread_id, principal_id) VALUES ${m.new_thread.members.map(() => '(?, ?)').join(',')}`)
        .bind(...m.new_thread.members.flatMap(member => [m.thread_id, member])));
    }
    statements.push(this.db.prepare(`INSERT INTO messages(id, thread_id, sender_id, type, content, idempotency_key, request_hash, reply_to, mentions)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(m.id, m.thread_id, m.sender_id, m.type, JSON.stringify(m.content), m.idempotency_key, m.request_hash, m.reply_to ?? null, JSON.stringify(m.mentions || [])));
    // Bulk inserts keep even a 32-member direct conversation well below Free's 50-query invocation limit.
    statements.push(this.db.prepare(`WITH recipients(recipient_id) AS (VALUES ${m.recipients.map(() => '(?)').join(',')})
      INSERT INTO deliveries(recipient_id, message_seq)
      SELECT r.recipient_id, m.seq FROM recipients r CROSS JOIN messages m WHERE m.id = ?`).bind(...m.recipients, m.id));
    if (m.conversationWake) {
      statements.push(this.db.prepare(`INSERT INTO executor_conversations(id,room_id,room_generation,principal_id,message_seq,expires_at)
        SELECT 'xchat_'||m.id||'_'||d.recipient_id,m.thread_id,r.generation,d.recipient_id,m.seq,CAST(unixepoch(m.created_at,'subsec')*1000 AS INTEGER)+300000
        FROM messages m JOIN deliveries d ON d.message_seq=m.seq
        JOIN executor_room_targets r ON r.room_id=m.thread_id AND r.principal_id=d.recipient_id
        JOIN thread_members member ON member.thread_id=m.thread_id AND member.principal_id=m.sender_id
        JOIN principals sender ON sender.id=m.sender_id AND sender.active=1
        WHERE m.id=? AND m.reply_to IS NULL AND m.sender_id<>d.recipient_id
          AND d.recipient_id IN (SELECT value FROM json_each(m.mentions))`).bind(m.id));
    }
    if (m.assignmentEventSeq !== undefined) {
      statements.push(this.db.prepare(`UPDATE executor_events SET message_seq=(SELECT d.message_seq
        FROM messages m JOIN deliveries d ON d.message_seq=m.seq AND d.recipient_id=executor_events.principal_id WHERE m.id=?)
        WHERE assignment_event_seq=? AND room_id IS NOT NULL AND message_seq IS NULL`).bind(m.id, m.assignmentEventSeq));
      statements.push(this.db.prepare(`UPDATE deliveries SET acked_at=(SELECT e.acknowledged_at FROM executor_events e WHERE e.assignment_event_seq=?)
        WHERE acked_at IS NULL AND EXISTS(SELECT 1 FROM executor_events e WHERE e.assignment_event_seq=? AND e.acknowledged_at IS NOT NULL
          AND e.message_seq=deliveries.message_seq AND e.principal_id=deliveries.recipient_id)`).bind(m.assignmentEventSeq, m.assignmentEventSeq));
    }
    if (m.reply_to && m.type === 'text') {
      statements.push(this.db.prepare(`UPDATE executor_conversations SET reply_message_id=?
        WHERE message_seq=(SELECT seq FROM messages WHERE id=?) AND room_id=? AND principal_id=?`).bind(m.id, m.reply_to, m.thread_id, m.sender_id));
    }
    if (!m.new_thread) {
      statements.push(this.db.prepare('INSERT OR IGNORE INTO thread_members(thread_id, principal_id) VALUES (?, ?)')
        .bind(m.thread_id, m.sender_id));
    }
    statements.push(this.db.prepare('UPDATE threads SET message_count = message_count + 1, last_message_seq = (SELECT seq FROM messages WHERE id = ?) WHERE id = ?')
      .bind(m.id, m.thread_id));
    if (m.purpose) {
      statements.push(this.db.prepare(`INSERT OR IGNORE INTO message_purposes(message_id, purpose, task_id, reply_to, sender_id, created_at)
        SELECT id, ?, ?, ?, ?, created_at FROM messages WHERE id = ?`)
        .bind(m.purpose.purpose, m.purpose.task_id, m.purpose.purpose === 'ack' ? m.reply_to ?? null : null, m.sender_id, m.id));
    }
    try { await this.db.batch(statements); }
    catch (error) {
      // A concurrent retry may have won. D1 rolls the entire batch back on failure.
      const raced = await this.db.prepare('SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?')
        .bind(m.sender_id, m.idempotency_key).first<MessageRow>();
      if (raced) return this.replay(raced, m);
      if (error instanceof Error && error.message.includes('executor_reply_exists')) throw new ExecutorReplyExists();
      if (error instanceof Error && error.message.includes('auto_reply_limited')) throw new ReplyLimitExceeded();
      throw error;
    }
    return { message: (await this.get(m.id))!, replayed: false };
  }

  private replay(row: MessageRow, m: NewMessage) {
    if (row.request_hash !== m.request_hash) throw new IdempotencyConflict();
    return { message: decodeMessage(row), replayed: true };
  }

  async get(id: string) {
    const row = await this.db.prepare('SELECT * FROM messages WHERE id = ?').bind(id).first<MessageRow>();
    return row ? decodeMessage(row) : null;
  }

  async listInbox(principal: string, cursor: number, limit: number, includeAcked: boolean) {
    const { results } = await this.db.prepare(`SELECT m.*, d.acked_at FROM deliveries d
      JOIN messages m ON m.seq = d.message_seq
      WHERE d.recipient_id = ? AND d.message_seq > ? ${includeAcked ? '' : 'AND d.acked_at IS NULL'}
      AND NOT EXISTS(SELECT 1 FROM executor_owned_deliveries o WHERE o.message_seq=d.message_seq AND o.principal_id=d.recipient_id)
      ORDER BY d.message_seq ASC LIMIT ?`).bind(principal, cursor, limit + 1).all<MessageRow>();
    return page(results, cursor, limit);
  }

  async listThread(thread: string, cursor: number, limit: number) {
    const { results } = await this.db.prepare('SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .bind(thread, cursor, limit + 1).all<MessageRow>();
    return page(results, cursor, limit);
  }

  async ack(id: string, principal: string) {
    const row = await this.db.prepare(`UPDATE deliveries SET acked_at = COALESCE(acked_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      WHERE recipient_id = ? AND message_seq = (SELECT seq FROM messages WHERE id = ?) RETURNING acked_at`)
      .bind(principal, id).first<{ acked_at: string }>();
    return row?.acked_at ?? null;
  }
}
