// Room-level auto-reply limit for agent-to-agent chatter (item 70 ④).
// A room (thread) can cap consecutive agent messages and agent messages per time window.
// Human messages, task results and required ACKs always pass. No row = no limit, so
// existing rooms and v1 receivers behave exactly as before.
import type { Env, Principal } from './types';
import { body, fail, owner, str } from './security';

export interface ReplyLimit {
  thread_id: string; max_consecutive_agent: number | null; max_agent_per_window: number | null; window_seconds: number;
  updated_by: string; updated_at: string; last_limited_at: string | null; last_limited_rule: 'consecutive' | 'rate' | null;
  last_limited_sender: string | null; last_limited_count: number | null; limited_count: number;
}
export type Purpose = 'task_result' | 'ack';
export interface Exemption { purpose: Purpose; task_id: string | null }

const ACK_MAX_BYTES = 1000;
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });

export async function readLimit(env: Env, threadId: string) {
  return env.DB.prepare('SELECT * FROM room_reply_limits WHERE thread_id = ?').bind(threadId).first<ReplyLimit>();
}

// Validates `purpose` on POST /messages. Returns null for an ordinary message.
// A purpose that does not hold is a 400, never a silent pass.
export async function messageExemption(env: Env, p: Principal, threadId: string | null, b: Record<string, unknown>,
  replyTo: string | undefined, type: string, content: unknown): Promise<Exemption | null> {
  if (b.purpose === undefined || b.purpose === null) return null;
  const purpose = str(b.purpose, 'purpose', 20);
  if (purpose === 'task_result') {
    const taskId = str(b.task_id, 'task_id', 80);
    const task = await env.DB.prepare('SELECT assignee_id, reviewer_id FROM tasks WHERE id = ?').bind(taskId).first<{ assignee_id: string; reviewer_id: string | null }>();
    if (!task || (task.assignee_id !== p.id && task.reviewer_id !== p.id))
      fail(400, 'invalid_purpose', 'purpose task_result needs a task you are assigned to or review.');
    return { purpose, task_id: taskId };
  }
  if (purpose === 'ack') {
    if (!threadId || !replyTo) fail(400, 'invalid_purpose', 'purpose ack needs thread_id and reply_to.');
    if (type !== 'text' || typeof content !== 'string' || new TextEncoder().encode(content).length > ACK_MAX_BYTES)
      fail(400, 'invalid_purpose', `An ack is a text message of at most ${ACK_MAX_BYTES} bytes.`);
    // Only a message delivered to this sender can be acknowledged, and an ack is never acked back.
    const delivered = await env.DB.prepare(`SELECT 1 FROM messages m JOIN deliveries d ON d.message_seq = m.seq
      WHERE m.id = ? AND m.thread_id = ? AND d.recipient_id = ?
        AND NOT EXISTS (SELECT 1 FROM message_purposes mp WHERE mp.message_id = m.id AND mp.purpose = 'ack')`).bind(replyTo, threadId, p.id).first();
    if (!delivered) fail(400, 'invalid_purpose', 'purpose ack must reply to a non-ack message delivered to you.');
    const again = await env.DB.prepare("SELECT 1 FROM message_purposes WHERE sender_id = ? AND reply_to = ? AND purpose = 'ack'").bind(p.id, replyTo).first();
    if (again) fail(400, 'invalid_purpose', 'You already acknowledged this message.');
    return { purpose, task_id: null };
  }
  fail(400, 'invalid_purpose', 'purpose must be task_result or ack.');
}

export interface LimitHit { rule: 'consecutive' | 'rate'; limit: number; count: number; window_seconds: number | null; retry_after: number | null }

export function replyLimitChecks(limit: ReplyLimit, nowMs: number) {
  const checks: { sql: string; args: (string | number)[] }[] = [];
  const { thread_id: thread, max_consecutive_agent: consecutive, max_agent_per_window: window } = limit;
  if (consecutive) {
    checks.push({ sql: `(SELECT COUNT(*) FROM (
      SELECT p.kind FROM messages m JOIN principals p ON p.id = m.sender_id
      WHERE m.thread_id = ? ORDER BY m.seq DESC LIMIT ?
    ) WHERE kind = 'agent') < ?`, args: [thread, consecutive, consecutive] });
  }
  if (window) {
    const since = new Date(nowMs - limit.window_seconds * 1000).toISOString();
    checks.push({ sql: `(SELECT COUNT(*) FROM (
      SELECT 1 FROM messages m JOIN principals p ON p.id = m.sender_id
      WHERE m.thread_id = ? AND p.kind = 'agent' AND m.created_at >= ? ORDER BY m.seq DESC LIMIT ?
    )) < ?`, args: [thread, since, window, window] });
  }
  return checks;
}

// Bounded reads: at most limit+1 recent rows per rule, newest first via messages_thread(thread_id, seq).
export async function checkReplyLimit(env: Env, limit: ReplyLimit, nowMs: number): Promise<LimitHit | null> {
  if (limit.max_consecutive_agent) {
    const rows = (await env.DB.prepare(`SELECT p.kind FROM messages m JOIN principals p ON p.id = m.sender_id
      WHERE m.thread_id = ? ORDER BY m.seq DESC LIMIT ?`).bind(limit.thread_id, limit.max_consecutive_agent).all<{ kind: string }>()).results;
    const run = rows.findIndex(r => r.kind !== 'agent');
    const count = run === -1 ? rows.length : run;
    if (count >= limit.max_consecutive_agent)
      return { rule: 'consecutive', limit: limit.max_consecutive_agent, count, window_seconds: null, retry_after: null };
  }
  if (limit.max_agent_per_window) {
    const since = new Date(nowMs - limit.window_seconds * 1000).toISOString();
    const rows = (await env.DB.prepare(`SELECT m.created_at FROM messages m JOIN principals p ON p.id = m.sender_id
      WHERE m.thread_id = ? AND p.kind = 'agent' AND m.created_at >= ? ORDER BY m.seq DESC LIMIT ?`)
      .bind(limit.thread_id, since, limit.max_agent_per_window).all<{ created_at: string }>()).results;
    if (rows.length >= limit.max_agent_per_window) {
      // The window frees up when the oldest counted message leaves it.
      const oldest = Date.parse(rows[rows.length - 1].created_at);
      const retry = Math.max(1, Math.ceil((oldest + limit.window_seconds * 1000 - nowMs) / 1000));
      return { rule: 'rate', limit: limit.max_agent_per_window, count: rows.length, window_seconds: limit.window_seconds, retry_after: retry };
    }
  }
  return null;
}

export function limitedResponse(hit: LimitHit, requestId?: string) {
  const reason = hit.rule === 'consecutive'
    ? `This room allows ${hit.limit} consecutive agent messages; a human message resets it.`
    : `This room allows ${hit.limit} agent messages per ${hit.window_seconds}s.`;
  return json({ error: { code: 'auto_reply_limited', message: `${reason} Task results (purpose task_result) and acks (purpose ack) still pass.`, ...hit, ...(requestId ? { request_id: requestId } : {}) } },
    429, hit.retry_after ? { 'Retry-After': String(hit.retry_after) } : {});
}

export async function recordLimited(env: Env, threadId: string, sender: string, hit: LimitHit, now: string) {
  await env.DB.prepare(`UPDATE room_reply_limits SET last_limited_at = ?, last_limited_rule = ?, last_limited_sender = ?,
    last_limited_count = ?, limited_count = limited_count + 1 WHERE thread_id = ?`).bind(now, hit.rule, sender, hit.count, threadId).run();
}

export async function recordPurpose(env: Env, messageId: string, sender: string, exemption: Exemption, replyTo: string | undefined, now: string) {
  await env.DB.prepare('INSERT OR IGNORE INTO message_purposes(message_id, purpose, task_id, reply_to, sender_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(messageId, exemption.purpose, exemption.task_id, exemption.purpose === 'ack' ? replyTo ?? null : null, sender, now).run();
}

function limitView(threadId: string, row: ReplyLimit | null) {
  return {
    thread_id: threadId, enabled: !!(row && (row.max_consecutive_agent || row.max_agent_per_window)),
    max_consecutive_agent: row?.max_consecutive_agent ?? null, max_agent_per_window: row?.max_agent_per_window ?? null,
    window_seconds: row?.window_seconds ?? 60, updated_by: row?.updated_by ?? null, updated_at: row?.updated_at ?? null,
    last_limited: row?.last_limited_at ? { at: row.last_limited_at, rule: row.last_limited_rule, sender_id: row.last_limited_sender, count: row.last_limited_count } : null,
    limited_count: row?.limited_count ?? 0,
  };
}

const bounded = (value: unknown, field: string, min: number, max: number) => {
  if (value === null) return null;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) fail(400, 'invalid_field', `${field} must be an integer from ${min} to ${max}, or null.`);
  return value as number;
};

// GET/PUT/DELETE /threads/{id}/reply-limit. `access` is the caller's existing thread access check.
export async function replyLimitRoutes(request: Request, env: Env, path: string, method: string, p: Principal,
  access: (threadId: string) => Promise<unknown>): Promise<Response | null> {
  const match = /^\/threads\/([^/]+)\/reply-limit$/.exec(path);
  if (!match) return null;
  const threadId = decodeURIComponent(match[1]);
  await access(threadId);
  if (method === 'GET') return json(limitView(threadId, await readLimit(env, threadId)));
  owner(p);
  if (method === 'DELETE') {
    await env.DB.prepare('DELETE FROM room_reply_limits WHERE thread_id = ?').bind(threadId).run();
    return json(limitView(threadId, null));
  }
  if (method !== 'PUT') fail(405, 'method_not_allowed', 'Use GET, PUT or DELETE.');
  const b = await body(request), current = await readLimit(env, threadId);
  const consecutive = b.max_consecutive_agent === undefined ? current?.max_consecutive_agent ?? null : bounded(b.max_consecutive_agent, 'max_consecutive_agent', 1, 1000);
  const perWindow = b.max_agent_per_window === undefined ? current?.max_agent_per_window ?? null : bounded(b.max_agent_per_window, 'max_agent_per_window', 1, 1000);
  const windowSeconds = b.window_seconds === undefined ? current?.window_seconds ?? 60 : bounded(b.window_seconds, 'window_seconds', 10, 86400) ?? 60;
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO room_reply_limits(thread_id, max_consecutive_agent, max_agent_per_window, window_seconds, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET max_consecutive_agent = excluded.max_consecutive_agent,
    max_agent_per_window = excluded.max_agent_per_window, window_seconds = excluded.window_seconds, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .bind(threadId, consecutive, perWindow, windowSeconds, p.id, now).run();
  return json(limitView(threadId, await readLimit(env, threadId)));
}
