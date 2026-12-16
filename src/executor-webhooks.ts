import { body, fail, hash, owner, str } from './security';
import type { Env, Principal, Task } from './types';
import type { Mutation } from './tasks';

const runtimes = new Set(['dots', 'grokbot', 'muse', 'duet']);
const encoder = new TextEncoder();
export const enabledExecutorTargets = `FROM executor_targets x JOIN executor_settings s ON s.id=1 AND s.enabled=1 WHERE x.enabled=1`;
const activeEvent = `FROM executor_events e
  JOIN executor_targets x ON x.principal_id=e.principal_id AND x.enabled=1
  JOIN executor_settings s ON s.id=1 AND s.enabled=1
  JOIN task_assignments a ON a.id=e.assignment_id AND a.assignee_id=e.principal_id
  JOIN tasks t ON t.id=e.task_id AND t.active_assignment_id=a.id AND t.assignee_id=e.principal_id
  JOIN principals p ON p.id=e.principal_id AND p.active=1
  JOIN thread_members m ON m.thread_id=t.room_id AND m.principal_id=e.principal_id`;

interface ExecutorEvent {
  id: string; principal_id: string; task_id: string; assignment_id: string; expires_at: number;
}

export interface ExecutorHint {
  event_id: string; principal_id: string; assignment_id: string; expires_at: number;
}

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

async function deliver(env: Env, runtime: string, e: ExecutorEvent): Promise<Delivery> {
  const payload = hint(e), encoded = JSON.stringify(payload);
  if (runtime === 'grokbot' && env.NOTIFICATIONS) {
    const stub = env.NOTIFICATIONS.get(env.NOTIFICATIONS.idFromName(e.principal_id));
    const response = await stub.fetch('https://mailbox.internal/executor/grok', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent': e.principal_id }, body: encoded
    });
    if (response.ok) return response.json<Delivery>();
    if (response.status !== 404) return { status: null, retryAfter: null };
  }
  const target = signedDestination(env, e.principal_id);
  if (!target) return { status: 422, retryAfter: null };
  const timestamp = String(Date.now());
  const key = await crypto.subtle.importKey('raw', encoder.encode(target.signingKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${e.id}.${encoded}`));
  return sendExecutorHint(target.url, {
    'Content-Type': 'application/json', 'X-AgentPeerChat-Timestamp': timestamp, 'X-AgentPeerChat-Event': e.id,
    'X-AgentPeerChat-Signature': Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('')
  }, encoded);
}

const eligible = `e.wake_state='pending' AND e.expires_at>? AND x.credential_rejected=0
  AND a.state='offered' AND t.status='assigned' AND t.inspection_status IS NOT 'needs_inspection'
  AND EXISTS(SELECT 1 FROM task_settings WHERE id=1 AND paused=0)`;

export async function nextExecutorWake(env: Env, principal: string) {
  const now = Date.now();
  const event = await env.DB.prepare(`SELECT e.id,e.retry_at,x.runtime,x.configuration_revision,e.expires_at,e.principal_id,e.task_id,e.assignment_id,e.wake_attempts ${activeEvent}
    WHERE ${eligible} AND e.principal_id=? ORDER BY e.retry_at,e.expires_at LIMIT 1`).bind(now, principal)
    .first<ExecutorEvent & { runtime: string; wake_attempts: number; retry_at: number; configuration_revision: number }>();
  if (!event || event.retry_at > now) return event?.retry_at ?? null;
  const reserved = await env.DB.prepare(`UPDATE executor_events SET wake_state='sending',wake_attempts=wake_attempts+1,retry_at=?
    WHERE id IN (SELECT e.id ${activeEvent} WHERE ${eligible} AND e.id=? AND e.retry_at<=? AND x.configuration_revision=?) RETURNING id`)
    .bind(now + 30_000, now, event.id, now, event.configuration_revision).first();
  if (!reserved) return now + 100;
  const { status, retryAfter } = await deliver(env, event.runtime, event).catch(() => ({ status: null, retryAfter: null }));
  const after = Date.now();
  const requested = retryAfter && /^\d+$/.test(retryAfter) ? after + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '');
  const retryAt = Math.max(after + 1000 * 2 ** event.wake_attempts, Number.isFinite(requested) ? requested : 0);
  const retry = status === 429 && event.wake_attempts < 2 && retryAt < event.expires_at;
  const state = retry ? 'pending' : status === null || status >= 500 ? 'uncertain' : status >= 200 && status < 300 ? 'accepted' : 'failed';
  const statements = [env.DB.prepare("UPDATE executor_events SET wake_state=?,retry_at=? WHERE id=? AND wake_state='sending'").bind(state, retry ? retryAt : 0, event.id)];
  if (status === 401 || status === 403) statements.push(env.DB.prepare('UPDATE executor_targets SET credential_rejected=1 WHERE principal_id=? AND configuration_revision=?').bind(principal, event.configuration_revision));
  await env.DB.batch(statements);
  return after + 100;
}

export async function recoverExecutorWakes(env: Env, reconcile = false) {
  if (!env.NOTIFICATIONS) return;
  if (reconcile) await env.DB.prepare("UPDATE executor_events SET wake_state='uncertain' WHERE wake_state='sending' AND retry_at<=?").bind(Date.now()).run();
  const rows = await env.DB.prepare(`SELECT DISTINCT e.principal_id ${activeEvent}
    WHERE ${eligible} LIMIT 200`).bind(Date.now()).all<{ principal_id: string }>();
  await Promise.all(rows.results.map(async ({ principal_id }) => {
    const hub = env.NOTIFICATIONS!.get(env.NOTIFICATIONS!.idFromName(`executor:${principal_id}`));
    await hub.fetch('https://mailbox.internal/executor/queue', { method: 'POST', headers: { 'X-Agent': principal_id } });
  }));
}

export async function managesExecutor(env: Env, principal: string) {
  return Boolean(await env.DB.prepare(`SELECT 1 ${enabledExecutorTargets} AND x.principal_id=?`).bind(principal).first());
}

export async function executorReservationHeld(env: Env, assignment: string, fence: string | null) {
  return Boolean(await env.DB.prepare(`SELECT 1 FROM executor_events e WHERE e.assignment_id=? AND e.execution_holder IS NOT NULL
    AND NOT EXISTS(SELECT 1 ${enabledExecutorTargets} AND x.principal_id=e.principal_id
      AND EXISTS(SELECT 1 FROM receiver_leases l WHERE l.principal_id=e.principal_id AND l.holder=e.execution_holder
        AND l.fence=? AND l.expires_at>unixepoch('now','subsec')*1000))`).bind(assignment, fence).first());
}

export async function guardExecutorAction(m: Mutation, task: Task, action: string, input: Record<string, unknown>) {
  const event = await m.env.DB.prepare(`SELECT e.id,e.expires_at,e.execution_holder,(x.enabled AND s.enabled) AS enabled
    FROM executor_events e JOIN executor_targets x ON x.principal_id=e.principal_id JOIN executor_settings s ON s.id=1
    WHERE e.assignment_id=?`).bind(task.active_assignment_id ?? null)
    .first<{ id: string; expires_at: number; execution_holder: string | null; enabled: number }>();
  if (!event || (!event.enabled && !event.execution_holder && input.executor_event_id === undefined)) return false;
  if (!event.enabled) fail(409, 'executor_stopped', 'Executor processing is stopped. Reassign to revoke its previous reservation.');
  if (event.expires_at <= Date.now()) fail(409, 'execution_expired', 'This assignment notification expired. Request a new assignment.');
  if (m.p.id !== task.assignee_id || input.executor_event_id !== event.id || input.assignment_id !== task.active_assignment_id
    || input.expected_attempt !== task.attempt || !Number.isSafeInteger(input.generation) || !Number.isSafeInteger(input.payload_revision)
    || !m.receiverFence || !m.explicitKey) fail(409, 'execution_binding_required', 'Use the current execution, generation, attempt, revision, lease and idempotency key.');
  const bind = [event.id, m.p.id, input.generation as number, input.payload_revision as number, m.receiverFence];
  const authorization = `SELECT 1 ${activeEvent} JOIN receiver_leases l ON l.principal_id=e.principal_id
    WHERE e.id=? AND e.principal_id=? AND a.generation=? AND a.payload_revision=? AND a.payload_fetched_at IS NOT NULL
    AND e.expires_at>unixepoch('now','subsec')*1000 AND l.fence=? AND l.expires_at>unixepoch('now','subsec')*1000`;
  if (action === 'start') {
    m.guard(`EXISTS(${authorization} AND e.execution_holder IS NULL AND a.state='offered')`, ...bind);
    m.add(`UPDATE executor_events SET execution_holder=(SELECT holder FROM receiver_leases WHERE principal_id=?) WHERE id=?`, m.p.id, event.id);
  } else {
    m.guard(`EXISTS(${authorization} AND e.execution_holder=l.holder AND a.state='leased')`, ...bind);
  }
  return true;
}

export async function validateExecutorPlan(env: Env, tasks: Task[], existing: Task[]) {
  const targets = await env.DB.prepare(`SELECT x.principal_id ${enabledExecutorTargets}`).all<{ principal_id: string }>();
  const managed = new Set(targets.results.map(row => row.principal_id));
  const graph = new Map([...existing, ...tasks].map(task => [task.id, task]));
  const editable = new Set(tasks.map(task => task.id));
  for (const task of tasks) {
    if (!task.room_id || !managed.has(task.assignee_id)) continue;
    if (task.assignee_id === task.creator_id) fail(409, 'executor_self_assignment', 'An executor cannot assign work to itself.');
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
}

export async function executorRoutes(request: Request, env: Env, path: string, p: Principal) {
  if (path === '/executors' || path.startsWith('/executors/')) {
    owner(p);
    if (path === '/executors/reconcile' && request.method === 'POST') {
      await recoverExecutorWakes(env, true);
      return Response.json({ reconciled: true });
    }
    const deliveries = /^\/executors\/([^/]+)\/deliveries$/.exec(path);
    if (deliveries && request.method === 'GET') {
      const items = await env.DB.prepare(`SELECT e.id,e.task_id,e.assignment_id,e.expires_at,e.wake_state,e.wake_attempts,e.acknowledged_at,
        e.observed_hash IS NOT NULL AS receiver_observed FROM executor_events e WHERE e.principal_id=? ORDER BY e.expires_at DESC LIMIT 50`)
        .bind(deliveries[1]).all();
      return Response.json({ items: items.results });
    }
    if (path === '/executors' && request.method === 'GET') {
      const settings = await env.DB.prepare('SELECT enabled FROM executor_settings WHERE id=1').first();
      const targets = await env.DB.prepare('SELECT principal_id,runtime,enabled,credential_rejected FROM executor_targets ORDER BY runtime,principal_id').all();
      return Response.json({ ...settings, targets: targets.results });
    }
    if (request.method !== 'PUT') fail(405, 'method_not_allowed', 'Use PUT to change executor settings.');
    const b = await body(request);
    if (typeof b.enabled !== 'boolean') fail(400, 'invalid_field', 'enabled must be a boolean.');
    if (path === '/executors') {
      await env.DB.prepare('UPDATE executor_settings SET enabled=? WHERE id=1').bind(Number(b.enabled)).run();
      return Response.json({ enabled: b.enabled });
    }
    const principal = path.slice('/executors/'.length);
    const runtime = str(b.runtime, 'runtime', 12);
    if (!runtimes.has(runtime)) fail(400, 'invalid_runtime', 'Choose dots, grokbot, muse, or duet.');
    if (!await env.DB.prepare("SELECT 1 FROM principals WHERE id=? AND kind='agent' AND active=1").bind(principal).first()) fail(404, 'not_found', 'Active agent not found.');
    await env.DB.prepare(`INSERT INTO executor_targets(principal_id,runtime,enabled) VALUES(?,?,?)
      ON CONFLICT(principal_id) DO UPDATE SET runtime=excluded.runtime,enabled=excluded.enabled,credential_rejected=0,
      configuration_revision=executor_targets.configuration_revision+1`)
      .bind(principal, runtime, Number(b.enabled)).run();
    return Response.json({ principal_id: principal, runtime, enabled: b.enabled });
  }
  if (!path.startsWith('/receiver/executions')) return null;
  if (p.kind !== 'agent') fail(403, 'agent_required', 'Use the target Agent identity.');
  if (path === '/receiver/executions' && request.method === 'GET') {
    const items = await env.DB.prepare(`SELECT e.*,a.generation,a.attempt,a.payload_revision,a.state ${activeEvent}
      WHERE e.principal_id=? AND e.expires_at>? AND t.status IN ('assigned','in_progress') AND a.state IN ('offered','leased')
      ORDER BY e.expires_at LIMIT 50`).bind(p.id, Date.now()).all<ExecutorEvent & { generation: number; attempt: number; payload_revision: number; state: string }>();
    return Response.json({ items: items.results.map(e => ({ ...hint(e), task_id: e.task_id, generation: e.generation, attempt: e.attempt, payload_revision: e.payload_revision, state: e.state })) });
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
      (SELECT e.id ${activeEvent} WHERE e.id=? AND e.expires_at>? AND t.status='assigned' AND a.state='offered') RETURNING id`)
      .bind(digest, event.id, Date.now()).first();
    return Response.json({ event_id: event.id, observed: Boolean(saved) }, { status: saved ? 201 : 200 });
  }
  const eligibleAck = `EXISTS(SELECT 1 FROM task_submissions r WHERE r.assignment_id=executor_events.assignment_id AND r.author_id=executor_events.principal_id)`;
  const ack = await env.DB.prepare(`UPDATE executor_events SET acknowledged_at=COALESCE(acknowledged_at,datetime('now'))
    WHERE id=? AND ${eligibleAck} RETURNING acknowledged_at`).bind(event.id).first();
  if (!ack) fail(409, 'result_required', 'Store the assignment result before acknowledging it.');
  await env.DB.prepare(`UPDATE deliveries SET acked_at=COALESCE(acked_at,datetime('now')) WHERE recipient_id=? AND message_seq IN
    (SELECT m.seq FROM messages m JOIN executor_events e ON m.idempotency_key='task-event-'||e.assignment_event_seq||'-'||e.principal_id WHERE e.id=?)`)
    .bind(p.id, event.id).run();
  return Response.json({ event_id: event.id, ...ack });
}
