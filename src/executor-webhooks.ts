import { body, fail, hash, owner, str } from './security';
import type { Env, Principal, Task } from './types';
import { restoreExecutorAssignmentMessages, type Mutation } from './tasks';

const runtimes = new Set(['dots', 'grokbot', 'muse', 'duet']);
const encoder = new TextEncoder();
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
// A result is still owed only while the event's assignment is the task's live assignment for that Agent.
// Cancelled, reassigned, closed, lease-expired or never-started expired offers release the ACK hold.
export const awaitingExecutorResult = (e: string) => `(EXISTS(SELECT 1 FROM tasks rt JOIN task_assignments ra ON ra.id=rt.active_assignment_id
  WHERE rt.id=${e}.task_id AND ra.id=${e}.assignment_id AND ra.assignee_id=${e}.principal_id AND rt.status IN ('assigned','in_progress')
  AND (ra.state='leased' AND (ra.lease_deadline_at IS NULL OR ra.lease_deadline_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    OR ra.state='offered' AND ${e}.expires_at>unixepoch('now','subsec')*1000))
  AND NOT EXISTS(SELECT 1 FROM task_submissions rs WHERE rs.assignment_id=${e}.assignment_id AND rs.author_id=${e}.principal_id))`;

const activeEvent = `FROM executor_events e
  JOIN executor_room_targets x ON x.room_id=e.room_id AND x.principal_id=e.principal_id AND x.generation=e.room_generation
  JOIN task_assignments a ON a.id=e.assignment_id AND a.assignee_id=e.principal_id
  JOIN tasks t ON t.id=e.task_id AND t.active_assignment_id=a.id AND t.assignee_id=e.principal_id AND t.room_id=e.room_id`;
const activeConversation = `FROM executor_conversations e
  JOIN executor_room_targets x ON x.room_id=e.room_id AND x.principal_id=e.principal_id AND x.generation=e.room_generation
  JOIN deliveries d ON d.message_seq=e.message_seq AND d.recipient_id=e.principal_id
  JOIN messages m ON m.seq=e.message_seq`;

interface ExecutorEvent {
  id: string; principal_id: string; task_id: string; assignment_id: string; expires_at: number;
}

export interface ExecutorHint {
  event_id: string; principal_id: string; assignment_id: string; expires_at: number;
}
interface ConversationHint { message_id: string; thread_id: string }
export type WebhookHint = ExecutorHint | ConversationHint;

type Delivery = { status: number | null; retryAfter: string | null };
const hint = (e: ExecutorEvent): ExecutorHint => ({
  event_id: e.id, principal_id: e.principal_id, assignment_id: e.assignment_id, expires_at: e.expires_at
});

function signedDestination(env: Env, principal: string) {
  try {
    const entry = JSON.parse(env.AGENTPEERCHAT_EXECUTOR_WEBHOOKS ?? '{}')[principal];
    if (!entry || typeof entry.url !== 'string' || !/^[a-f0-9]{64}$/.test(entry.signing_key)) return null;
    const url = new URL(entry.url);
    if (url.protocol !== 'https:' || url.href !== entry.url || url.username || url.password || url.port || url.search || url.hash
      || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname) || /\.(?:local|localhost|internal)$/i.test(url.hostname)) return null;
    return { url: url.href, signingKey: entry.signing_key as string };
  } catch { return null; }
}

export async function sendExecutorHint(url: string, headers: Record<string, string>, encoded: string, fetcher = fetch): Promise<Delivery> {
  try {
    const response = await fetcher(url, { method: 'POST', headers, body: encoded, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const outcome = { status: response.status, retryAfter: response.headers.get('Retry-After') };
    await response.body?.cancel().catch(() => {});
    return outcome;
  } catch { return { status: null, retryAfter: null }; }
}

async function deliver(env: Env, runtime: string, principal: string, event: string, payload: WebhookHint): Promise<Delivery> {
  const encoded = JSON.stringify(payload);
  if (runtime === 'grokbot' && env.NOTIFICATIONS) {
    const stub = env.NOTIFICATIONS.getByName(principal);
    const response = await stub.fetch('https://mailbox.internal/executor/grok', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent': principal }, body: encoded
    });
    if (response.ok) return response.json<Delivery>();
    if (response.status !== 404) return { status: null, retryAfter: null };
  }
  const target = signedDestination(env, principal);
  if (!target) return { status: 422, retryAfter: null };
  const timestamp = String(Date.now());
  const key = await crypto.subtle.importKey('raw', encoder.encode(target.signingKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${event}.${encoded}`));
  return sendExecutorHint(target.url, {
    'Content-Type': 'application/json', 'X-AgentPeerChat-Timestamp': timestamp, 'X-AgentPeerChat-Event': event,
    'X-AgentPeerChat-Signature': Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('')
  }, encoded);
}

const dispatchable = `e.disposition='live' AND e.wake_state='pending' AND e.expires_at>unixepoch('now','subsec')*1000 AND x.credential_rejected=0`;
const eligibleAssignment = `${dispatchable}
  AND a.state='offered' AND t.status='assigned' AND t.inspection_status IS NOT 'needs_inspection'
  AND EXISTS(SELECT 1 FROM task_settings WHERE id=1 AND paused=0)`;
const eligibleConversation = `${dispatchable} AND d.acked_at IS NULL AND e.reply_message_id IS NULL AND e.observed_at IS NULL`;
const wakeQueue = `
  SELECT e.id,e.principal_id,e.retry_at,e.expires_at,e.wake_attempts,x.runtime,x.configuration_revision,
    e.assignment_id,NULL AS message_id,e.room_id AS thread_id ${activeEvent} WHERE ${eligibleAssignment}
  UNION ALL
  SELECT e.id,e.principal_id,e.retry_at,e.expires_at,e.wake_attempts,x.runtime,x.configuration_revision,
    NULL,m.id,e.room_id ${activeConversation} WHERE ${eligibleConversation}`;
type WakeRow = Pick<ExecutorEvent, 'id' | 'principal_id' | 'expires_at'> & {
  assignment_id: string | null; message_id: string | null; thread_id: string;
  runtime: string; wake_attempts: number; retry_at: number; configuration_revision: number;
};

export async function nextExecutorWake(env: Env, principal: string) {
  const now = Date.now();
  const event = await env.DB.prepare(`SELECT * FROM (${wakeQueue}) WHERE principal_id=? ORDER BY retry_at,expires_at LIMIT 1`).bind(principal).first<WakeRow>();
  if (!event || event.retry_at > now) return event?.retry_at ?? null;
  const table = event.assignment_id ? 'executor_events' : 'executor_conversations';
  const reserved = await env.DB.prepare(`UPDATE ${table} SET wake_state='sending',wake_attempts=wake_attempts+1,retry_at=?
    WHERE id IN (SELECT id FROM (${wakeQueue}) WHERE id=? AND retry_at<=? AND configuration_revision=?) RETURNING id`)
    .bind(now + 30_000, event.id, now, event.configuration_revision).first();
  if (!reserved) return now + 100;
  const payload: WebhookHint = event.assignment_id
    ? { event_id: event.id, principal_id: principal, assignment_id: event.assignment_id, expires_at: event.expires_at }
    : { message_id: event.message_id!, thread_id: event.thread_id };
  const { status, retryAfter } = await deliver(env, event.runtime, principal, event.id, payload).catch(() => ({ status: null, retryAfter: null }));
  const after = Date.now();
  const requested = retryAfter && /^\d+$/.test(retryAfter) ? after + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '');
  const retryAt = Math.max(after + 1000 * 2 ** event.wake_attempts, Number.isFinite(requested) ? requested : 0);
  const retry = status === 429 && event.wake_attempts < 2 && retryAt < event.expires_at;
  const state = status === null || status === 408 || status >= 500 ? 'uncertain' : status >= 200 && status < 300 ? 'accepted' : 'failed';
  const statements = [env.DB.prepare(`UPDATE ${table} SET
    wake_state=CASE WHEN disposition='live' AND ? THEN 'pending' ELSE ? END,
    retry_at=CASE WHEN disposition='live' AND ? THEN ? ELSE 0 END WHERE id=? AND wake_state='sending'`)
    .bind(Number(retry), state, Number(retry), retryAt, event.id)];
  if (status === 401 || status === 403) statements.push(env.DB.prepare('UPDATE executor_targets SET credential_rejected=1 WHERE principal_id=? AND configuration_revision=?').bind(principal, event.configuration_revision));
  await env.DB.batch(statements);
  return after + 100;
}

export async function recoverExecutorWakes(env: Env, reconcile = false) {
  if (reconcile) {
    await env.DB.batch(['executor_events', 'executor_conversations'].map(table => env.DB.prepare(
      `UPDATE ${table} SET wake_state='uncertain' WHERE room_id IS NOT NULL AND wake_state='sending' AND retry_at<=?`).bind(Date.now())));
    await restoreExecutorAssignmentMessages(env);
  }
  if (!env.NOTIFICATIONS) return;
  if (reconcile) await restoreLegacyWakes(env);
  const rows = await env.DB.prepare(`SELECT principal_id FROM (${wakeQueue}) WHERE retry_at<=?
    GROUP BY principal_id ORDER BY MIN(expires_at) LIMIT 12`).bind(Date.now()).all<{ principal_id: string }>();
  await Promise.all(rows.results.map(({ principal_id }) => queueExecutor(env, principal_id)));
}

async function queueExecutor(env: Env, principal: string) {
  const response = await env.NOTIFICATIONS!.getByName(`executor:${principal}`).fetch('https://mailbox.internal/executor/queue', {
    method: 'POST', headers: { 'X-Agent': principal }
  });
  if (!response.ok) throw Error('Executor queue unavailable');
}

export async function armExecutorRecovery(env: Env) {
  if (!env.NOTIFICATIONS) return;
  const response = await env.NOTIFICATIONS.getByName('executor:recovery').fetch('https://mailbox.internal/executor/recovery', { method: 'POST' });
  if (!response.ok) fail(503, 'executor_recovery_unavailable', 'The executor recovery alarm could not be armed.');
}

async function restoreLegacyWakes(env: Env) {
  const tables = ['executor_events', 'executor_conversations'];
  const rows = await env.DB.prepare(`SELECT e.principal_id,MAX(e.message_seq) AS seq FROM (
    ${tables.map(table => `SELECT principal_id,message_seq FROM ${table} WHERE disposition='legacy' AND legacy_notified=0 AND message_seq IS NOT NULL`).join(' UNION ALL ')}
  ) e JOIN deliveries d ON d.message_seq=e.message_seq AND d.recipient_id=e.principal_id AND d.acked_at IS NULL
  GROUP BY e.principal_id ORDER BY MIN(e.message_seq) LIMIT 6`).all<{ principal_id: string; seq: number }>();
  await Promise.all(rows.results.map(async ({ principal_id, seq }) => {
    const response = await env.NOTIFICATIONS!.getByName(principal_id).fetch('https://mailbox.internal/executor/restore', {
      method: 'POST', headers: { 'X-Agent': principal_id }
    });
    if (!response.ok) return;
    await env.DB.batch(tables.map(table => env.DB.prepare(`UPDATE ${table} SET legacy_notified=1
      WHERE disposition='legacy' AND legacy_notified=0 AND principal_id=? AND message_seq<=?`).bind(principal_id, seq)));
  }));
}

export async function ownsExecutorAssignment(env: Env, assignmentId: string | null | undefined, principal?: string) {
  if (!assignmentId) return false;
  return Boolean(await env.DB.prepare(`SELECT 1 FROM executor_assignment_ownership
    WHERE assignment_id=? AND (? IS NULL OR principal_id=?)`).bind(assignmentId, principal ?? null, principal ?? null).first());
}

export async function executorReservationHeld(env: Env, assignment: string, fence: string | null) {
  return Boolean(await env.DB.prepare(`SELECT 1 FROM executor_assignment_ownership e WHERE e.assignment_id=? AND (
    e.room_id IS NULL OR e.disposition='reconcile' OR e.execution_holder IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM executor_room_targets x JOIN receiver_leases l ON l.principal_id=x.principal_id
      WHERE x.room_id=e.room_id AND x.principal_id=e.principal_id AND x.generation=e.room_generation
        AND l.holder=e.execution_holder AND l.fence=? AND l.expires_at>unixepoch('now','subsec')*1000
    ))`).bind(assignment, fence).first());
}

export async function guardExecutorAction(m: Mutation, task: Task, action: string, input: Record<string, unknown>) {
  const event = await m.env.DB.prepare(`SELECT e.id,e.expires_at,e.disposition,x.room_id IS NOT NULL AS enabled
    FROM executor_assignment_ownership e LEFT JOIN executor_room_targets x ON x.room_id=e.room_id AND x.principal_id=e.principal_id AND x.generation=e.room_generation
    WHERE e.assignment_id=?`).bind(task.active_assignment_id ?? null)
    .first<{ id: string; expires_at: number; disposition: string; enabled: number }>();
  if (!event && input.executor_event_id === undefined) return false;
  if (!event || !event.enabled || event.disposition !== 'live') fail(409, 'executor_stopped', 'Executor processing is stopped. Reassign to revoke its previous reservation.');
  if (event.expires_at <= Date.now()) fail(409, 'execution_expired', 'This assignment notification expired. Request a new assignment.');
  if (m.p.id !== task.assignee_id || input.executor_event_id !== event.id || input.assignment_id !== task.active_assignment_id
    || input.expected_attempt !== task.attempt || !Number.isSafeInteger(input.generation) || !Number.isSafeInteger(input.payload_revision)
    || !m.receiverFence || !m.explicitKey) fail(409, 'execution_binding_required', 'Use the current execution, generation, attempt, revision, lease and idempotency key.');
  const bind = [event.id, m.p.id, input.generation as number, input.payload_revision as number, m.receiverFence];
  const authorization = `SELECT 1 ${activeEvent} JOIN receiver_leases l ON l.principal_id=e.principal_id
    WHERE e.id=? AND e.principal_id=? AND e.disposition='live' AND a.generation=? AND a.payload_revision=? AND a.payload_fetched_at IS NOT NULL
    AND e.expires_at>unixepoch('now','subsec')*1000 AND l.fence=? AND l.expires_at>unixepoch('now','subsec')*1000`;
  if (action === 'start') {
    m.guard(`EXISTS(${authorization} AND e.execution_holder IS NULL AND a.state='offered')`, ...bind);
    m.add(`UPDATE executor_events SET execution_holder=(SELECT holder FROM receiver_leases WHERE principal_id=?) WHERE id=?`, m.p.id, event.id);
  } else {
    m.guard(`EXISTS(${authorization} AND e.execution_holder=l.holder AND a.state='leased')`, ...bind);
  }
  return true;
}

export async function validateExecutorPlan(m: Mutation, roomId: string, tasks: Task[], existing: Task[]) {
  const targets = await m.env.DB.prepare('SELECT principal_id,generation FROM executor_room_targets WHERE room_id=?').bind(roomId)
    .all<{ principal_id: string; generation: number }>();
  const managed = new Map(targets.results.map(row => [row.principal_id, row.generation]));
  const planned = [...new Set(tasks.map(task => task.assignee_id))].map(principal => [principal, managed.get(principal) ?? 0]);
  m.guard(`NOT EXISTS(SELECT 1 FROM json_each(?) p WHERE json_extract(p.value,'$[1]')<>COALESCE(
    (SELECT generation FROM executor_room_targets WHERE room_id=? AND principal_id=json_extract(p.value,'$[0]')),0))`, JSON.stringify(planned), roomId);
  const graph = new Map([...existing, ...tasks].map(task => [task.id, task]));
  const editable = new Set(tasks.map(task => task.id));
  for (const task of tasks) {
    if (!task.room_id || !managed.has(task.assignee_id)) continue;
    if (task.assignee_id === task.creator_id || task.assignee_id === m.p.id)
      fail(409, 'executor_self_assignment', 'An executor cannot assign work to itself.');
    const upstream = (node: Task, seen: Set<string>, hops: number) => {
      for (const dependency of node.depends_on) {
        const parent = graph.get(dependency)!;
        if (!parent || hops === 3 || seen.has(parent.assignee_id) || parent.room_id !== task.room_id) {
          fail(409, 'executor_handoff_chain', 'Executor handoffs must stay in the room, avoid repeated agents, and stop after three hops.');
        }
        if (editable.has(parent.id)) parent.stage_approval_mode = 'owner_gate';
        else if (parent.stage_approval_mode !== 'owner_gate') fail(409, 'executor_stage_approval_required', 'Upstream work must have an owner approval gate.');
        upstream(parent, new Set([...seen, parent.assignee_id]), hops + 1);
      }
    };
    upstream(task, new Set([task.assignee_id]), 0);
  }
  return managed;
}

export async function executorRoutes(request: Request, env: Env, path: string, p: Principal) {
  if (path === '/executors' || path.startsWith('/executors/')) {
    owner(p);
    if (path === '/executors/reconcile' && request.method === 'POST') {
      await recoverExecutorWakes(env, true);
      return json({ reconciled: true });
    }
    const deliveries = /^\/executors\/([^/]+)\/deliveries$/.exec(path);
    if (deliveries && request.method === 'GET') {
      const items = await env.DB.prepare(`SELECT e.id,e.task_id,e.assignment_id,e.room_id,e.room_generation,
        CASE WHEN e.room_id IS NULL THEN 'historical' ELSE e.disposition END AS disposition,
        e.expires_at,e.wake_state,e.wake_attempts,e.acknowledged_at,
        e.observed_hash IS NOT NULL AS receiver_observed FROM executor_events e WHERE e.principal_id=? ORDER BY e.expires_at DESC LIMIT 50`)
        .bind(deliveries[1]).all();
      const conversations = await env.DB.prepare(`SELECT e.id,e.room_id,e.room_generation,m.id AS message_id,e.disposition,
        e.expires_at,e.wake_state,e.wake_attempts,e.observed_at,e.reply_message_id,d.acked_at
        FROM executor_conversations e JOIN messages m ON m.seq=e.message_seq
        JOIN deliveries d ON d.message_seq=e.message_seq AND d.recipient_id=e.principal_id
        WHERE e.principal_id=? ORDER BY e.expires_at DESC LIMIT 50`).bind(deliveries[1]).all();
      return json({ items: items.results, conversations: conversations.results });
    }
    if (path === '/executors' && request.method === 'GET') {
      const settings = await env.DB.prepare('SELECT enabled FROM executor_settings WHERE id=1').first();
      const targets = await env.DB.prepare('SELECT principal_id,runtime,enabled,credential_rejected FROM executor_targets ORDER BY runtime,principal_id').all();
      const rooms = await env.DB.prepare('SELECT room_id,principal_id,enabled,generation FROM executor_rooms ORDER BY room_id,principal_id').all();
      return json({ ...settings, targets: targets.results, rooms: rooms.results });
    }
    if (request.method !== 'PUT') fail(405, 'method_not_allowed', 'Use PUT to change executor settings.');
    const b = await body(request);
    if (typeof b.enabled !== 'boolean') fail(400, 'invalid_field', 'enabled must be a boolean.');
    if (path === '/executors') {
      if (b.enabled) await armExecutorRecovery(env);
      await env.DB.prepare('UPDATE executor_settings SET enabled=? WHERE id=1').bind(Number(b.enabled)).run();
      return json({ enabled: b.enabled });
    }
    const room = /^\/executors\/rooms\/([^/]+)\/([^/]+)$/.exec(path);
    if (room) {
      if (b.enabled) await armExecutorRecovery(env);
      const setting = b.enabled ? await env.DB.prepare(`INSERT INTO executor_rooms(room_id,principal_id,enabled)
        SELECT t.id,p.id,1 FROM threads t JOIN thread_members m ON m.thread_id=t.id
        JOIN principals p ON p.id=m.principal_id WHERE t.id=? AND t.kind='group' AND p.id=? AND p.active=1 AND p.kind='agent'
        ON CONFLICT(room_id,principal_id) DO UPDATE SET enabled=1 RETURNING room_id,principal_id,enabled,generation`).bind(room[1], room[2]).first()
        : await env.DB.prepare(`UPDATE executor_rooms SET enabled=0,generation=generation+enabled WHERE room_id=? AND principal_id=?
          RETURNING room_id,principal_id,enabled,generation`).bind(room[1], room[2]).first();
      if (!setting) fail(404, 'not_found', 'Room executor setting or active Agent membership not found.');
      return json(setting);
    }
    const principal = path.slice('/executors/'.length);
    const runtime = str(b.runtime, 'runtime', 12);
    if (!runtimes.has(runtime)) fail(400, 'invalid_runtime', 'Choose dots, grokbot, muse, or duet.');
    if (!await env.DB.prepare("SELECT 1 FROM principals WHERE id=? AND kind='agent' AND active=1").bind(principal).first()) fail(404, 'not_found', 'Active agent not found.');
    if (b.enabled) await armExecutorRecovery(env);
    await env.DB.prepare(`INSERT INTO executor_targets(principal_id,runtime,enabled) VALUES(?,?,?)
      ON CONFLICT(principal_id) DO UPDATE SET runtime=excluded.runtime,enabled=excluded.enabled,credential_rejected=0,
      configuration_revision=executor_targets.configuration_revision+1`)
      .bind(principal, runtime, Number(b.enabled)).run();
    return json({ principal_id: principal, runtime, enabled: b.enabled });
  }
  if (path === '/receiver/conversations' || path.startsWith('/receiver/conversations/')) return conversationRoutes(request, env, path, p);
  if (!path.startsWith('/receiver/executions')) return null;
  if (p.kind !== 'agent') fail(403, 'agent_required', 'Use the target Agent identity.');
  if (path === '/receiver/executions' && request.method === 'GET') {
    const items = await env.DB.prepare(`SELECT e.*,a.generation,a.attempt,a.payload_revision,a.state ${activeEvent}
      WHERE e.principal_id=? AND e.disposition='live' AND e.expires_at>? AND t.status IN ('assigned','in_progress') AND a.state IN ('offered','leased')
      ORDER BY e.expires_at LIMIT 50`).bind(p.id, Date.now()).all<ExecutorEvent & { generation: number; attempt: number; payload_revision: number; state: string }>();
    return json({ items: items.results.map(e => ({ ...hint(e), task_id: e.task_id, generation: e.generation, attempt: e.attempt, payload_revision: e.payload_revision, state: e.state })) });
  }
  const match = /^\/receiver\/executions\/(xev_[A-Za-z0-9_]+)\/(observe|ack)$/.exec(path);
  if (!match || request.method !== 'POST') fail(404, 'not_found', 'Execution endpoint not found.');
  const event = await env.DB.prepare('SELECT * FROM executor_events WHERE id=? AND principal_id=?').bind(match[1], p.id).first<ExecutorEvent>();
  if (!event) fail(404, 'not_found', 'Execution not found for this agent.');
  if (match[2] === 'observe') {
    const input = await body(request);
    if (Object.keys(input).length !== 4 || !Object.entries(hint(event)).every(([key, value]) => input[key] === value)) fail(409, 'event_conflict', 'The hint differs from the recorded event.');
    const digest = await hash(JSON.stringify(hint(event)));
    const saved = await env.DB.prepare(`UPDATE executor_events SET observed_hash=? WHERE observed_hash IS NULL AND id IN
      (SELECT e.id ${activeEvent} WHERE e.id=? AND e.disposition='live' AND e.expires_at>? AND t.status='assigned' AND a.state='offered') RETURNING id`)
      .bind(digest, event.id, Date.now()).first();
    return json({ event_id: event.id, observed: Boolean(saved) }, saved ? 201 : 200);
  }
  const eligibleAck = `NOT ${awaitingExecutorResult('executor_events')}`;
  const ack = await env.DB.prepare(`UPDATE executor_events SET acknowledged_at=COALESCE(acknowledged_at,datetime('now'))
    WHERE id=? AND ${eligibleAck} RETURNING acknowledged_at`).bind(event.id).first();
  if (!ack) fail(409, 'result_required', 'Store the assignment result before acknowledging it.');
  await env.DB.prepare(`UPDATE deliveries SET acked_at=COALESCE(acked_at,datetime('now')) WHERE recipient_id=? AND message_seq IN
    (SELECT COALESCE(e.message_seq,(SELECT m.seq FROM messages m JOIN deliveries d ON d.message_seq=m.seq AND d.recipient_id=e.principal_id
      WHERE m.idempotency_key='task-event-'||e.assignment_event_seq||'-'||e.principal_id AND e.room_id IS NULL LIMIT 1))
      FROM executor_events e WHERE e.id=?)`)
    .bind(p.id, event.id).run();
  return json({ event_id: event.id, ...ack });
}

async function conversationRoutes(request: Request, env: Env, path: string, p: Principal) {
  if (p.kind !== 'agent') fail(403, 'agent_required', 'Use the target Agent identity.');
  const open = `e.principal_id=? AND e.disposition='live' AND e.expires_at>unixepoch('now','subsec')*1000
    AND d.acked_at IS NULL AND e.reply_message_id IS NULL`;
  if (path === '/receiver/conversations' && request.method === 'GET') {
    const items = await env.DB.prepare(`SELECT m.id AS message_id,e.room_id AS thread_id,e.observed_at ${activeConversation}
      WHERE ${open} ORDER BY e.message_seq LIMIT 50`).bind(p.id).all();
    return json({ items: items.results });
  }
  const match = /^\/receiver\/conversations\/(msg_[a-f0-9]{32})\/observe$/.exec(path);
  if (!match || request.method !== 'POST') fail(404, 'not_found', 'Conversation endpoint not found.');
  const input = await body(request);
  const roomId = str(input.thread_id, 'thread_id', 80);
  if (Object.keys(input).length !== 2 || input.message_id !== match[1]) fail(409, 'event_conflict', 'The hint differs from the recorded conversation.');
  const saved = await env.DB.prepare(`UPDATE executor_conversations SET observed_at=datetime('now') WHERE id IN
    (SELECT e.id ${activeConversation} WHERE ${open} AND m.id=? AND e.room_id=? AND e.observed_at IS NULL) RETURNING id`)
    .bind(p.id, match[1], roomId).first();
  if (saved) return json({ observed: true }, 201);
  const previous = await env.DB.prepare(`SELECT 1 FROM executor_conversations e JOIN messages m ON m.seq=e.message_seq
    WHERE e.principal_id=? AND m.id=? AND e.room_id=? AND e.observed_at IS NOT NULL`).bind(p.id, match[1], roomId).first();
  if (!previous) fail(404, 'not_found', 'Conversation notification not found for this agent.');
  return json({ observed: false });
}
