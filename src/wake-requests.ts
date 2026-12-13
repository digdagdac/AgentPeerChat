import type { Env, Principal } from './types';
import { body, fail, hash, id, secret, str } from './security';
import { D1MessageStore } from './store';
import { notifyBrowsers, receiverConnected } from './realtime';
import { notifyPush } from './push';
import type { WakeFireResult } from './wake-webhook';

// WakeRequest: one in-flight wake per machine (MVP: one machine per Agent, so
// machine_id is the Agent principal ID). States, in order:
//   waiting -> wake_requested -> runner_ready -> claimed
// with manual_wake_needed when no automatic path can deliver, and expired /
// cancelled as closed outcomes. Adapter input is limited to machine_id,
// wake_attempt_id and deadline_at: never message text, credentials or commands.
// The owner is notified at most once per request (expiry or manual wake), and a
// notification failure is recorded beside the request, never in its state.

export type WakeAdapter = 'routine_webhook' | 'lan_relay' | 'manual';
export type WakeState = 'waiting' | 'wake_requested' | 'manual_wake_needed' | 'runner_ready' | 'claimed' | 'expired' | 'cancelled';
export const WAKE_TEST_LIMIT_MS = 5 * 60_000;
const adapters = new Set<WakeAdapter>(['routine_webhook', 'lan_relay', 'manual']);
const PRE_READY: WakeState[] = ['waiting', 'wake_requested', 'manual_wake_needed'];
const OPEN: WakeState[] = [...PRE_READY, 'runner_ready'];
const RELAY_REDISPATCH_MS = 30_000;
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const iso = (ms: number) => new Date(ms).toISOString();
const list = (values: readonly string[]) => values.map(() => '?').join(',');

export interface WakeRequestRow {
  id: string; principal_id: string; task_id: string | null; adapter: WakeAdapter; relay_id: string | null; state: WakeState;
  reason: string | null; requested_by: string; deadline_at: string; dispatch_attempts: number; last_http_status: number | null;
  dispatched_at: string | null; accepted_at: string | null; ready_at: string | null; claimed_at: string | null; closed_at: string | null;
  owner_notified_at: string | null; notify_result: 'sent' | 'failed' | null; created_at: string; updated_at: string;
}
interface RelayRow { id: string; name: string; token_hash: string; targets: string; created_by: string; created_at: string; last_seen_at: string | null; revoked_at: string | null }

export function publicWakeRequest(r: WakeRequestRow) {
  return { id: r.id, wake_attempt_id: r.id, machine_id: r.principal_id, principal_id: r.principal_id, task_id: r.task_id,
    adapter: r.adapter, relay_id: r.relay_id, state: r.state, reason: r.reason, deadline_at: r.deadline_at,
    dispatch_attempts: r.dispatch_attempts, last_http_status: r.last_http_status, dispatched_at: r.dispatched_at,
    accepted_at: r.accepted_at, ready_at: r.ready_at, claimed_at: r.claimed_at, closed_at: r.closed_at,
    owner_notified_at: r.owner_notified_at, notify_result: r.notify_result, created_at: r.created_at, updated_at: r.updated_at };
}
const publicRelay = (r: RelayRow) => ({ id: r.id, name: r.name, targets: JSON.parse(r.targets) as string[], created_at: r.created_at,
  last_seen_at: r.last_seen_at, revoked_at: r.revoked_at });

async function getRequest(env: Env, requestId: string) {
  return env.DB.prepare('SELECT * FROM wake_requests WHERE id=?').bind(requestId).first<WakeRequestRow>();
}

// Compare-and-set transition. Returns the updated row, or null when the request
// was no longer in one of the expected states (a concurrent writer won).
async function transition(env: Env, requestId: string, from: WakeState[], to: WakeState, nowMs: number,
  fields: Record<string, string | number | null> = {}, extra = '', extraValues: (string | number)[] = []) {
  const closing = ['claimed', 'expired', 'cancelled'].includes(to);
  const entries = Object.entries({ ...fields, ...(closing ? { closed_at: iso(nowMs) } : {}) });
  return env.DB.prepare(`UPDATE wake_requests SET state=?,updated_at=?${entries.map(([k]) => `,${k}=?`).join('')}
    WHERE id=? AND state IN (${list(from)})${extra} RETURNING *`)
    .bind(to, iso(nowMs), ...entries.map(([, v]) => v), requestId, ...from, ...extraValues).first<WakeRequestRow>();
}

// Owner notice. Sent from the Agent's own identity into its direct chat with the
// owner, so it appears where the owner already talks to that Agent.
async function sendOwnerNotice(env: Env, ctx: ExecutionContext | undefined, origin: string, row: WakeRequestRow, kind: 'expired' | 'manual') {
  const owner = await env.DB.prepare("SELECT id,name FROM principals WHERE kind='owner'").first<{ id: string; name: string }>();
  const agent = await env.DB.prepare('SELECT id,name FROM principals WHERE id=?').bind(row.principal_id).first<{ id: string; name: string }>();
  if (!owner || !agent) throw Error('wake_notice_unaddressed');
  const task = row.task_id ? await env.DB.prepare('SELECT id,title FROM tasks WHERE id=?').bind(row.task_id).first<{ id: string; title: string }>() : null;
  const what = kind === 'expired'
    ? `wake not ready within ${WAKE_TEST_LIMIT_MS / 60_000} minutes (expired). Start the runner manually, request a new wake, or reassign.`
    : `manual wake needed (${row.reason ?? 'no automatic wake path'}). Start the runner manually before ${row.deadline_at}.`;
  const text = [`[WAKE ${row.id}] ${agent.name}: ${what}`, ...(task ? [`task: ${task.id} ${task.title}`] : []), ...(origin ? [`${origin}/#wake=${row.id}`] : [])].join('\n');
  const threadId = `thr_dm_${(await hash([agent.id, owner.id].sort().join(':'))).slice(0, 40)}`;
  const result = await new D1MessageStore(env.DB).put({ id: id('msg'), thread_id: threadId, sender_id: agent.id, type: 'text', content: text,
    idempotency_key: `wake-notice-${row.id}`, request_hash: await hash(JSON.stringify({ owner: owner.id, wake: row.id, kind })), recipients: [owner.id],
    new_thread: { title: owner.name, members: [agent.id, owner.id], kind: 'direct' } });
  if (!result.replayed) {
    await notifyBrowsers(env, [owner.id, agent.id]).catch(() => {});
    const job = notifyPush(env, [owner.id], threadId, origin, fetch, { title: `Wake ${kind === 'expired' ? 'expired' : 'needs you'}: ${agent.name}`, body: what, url: `${origin}/#wake=${row.id}` })
      .catch(() => console.warn(JSON.stringify({ code: 'browser_push_deferred' })));
    if (ctx) ctx.waitUntil(job); else await job;
  }
}

// At most once per request: the claim is written before sending, so a crash or a
// concurrent expiry sweep cannot produce a second notice. Failures are recorded
// in notify_result only; the request state is never touched here.
export async function notifyOwnerOnce(env: Env, ctx: ExecutionContext | undefined, origin: string, row: WakeRequestRow, kind: 'expired' | 'manual', nowMs = Date.now()) {
  let claimed: { id: string } | null = null;
  try {
    claimed = await env.DB.prepare('UPDATE wake_requests SET owner_notified_at=? WHERE id=? AND owner_notified_at IS NULL RETURNING id').bind(iso(nowMs), row.id).first<{ id: string }>();
  } catch { console.warn(JSON.stringify({ code: 'wake_notice_claim_failed' })); return; }
  if (!claimed) return;
  let result: 'sent' | 'failed' = 'sent';
  try { await sendOwnerNotice(env, ctx, origin, row, kind); }
  catch { result = 'failed'; console.warn(JSON.stringify({ code: 'wake_notice_failed', wake_attempt_id: row.id })); }
  try { await env.DB.prepare('UPDATE wake_requests SET notify_result=? WHERE id=?').bind(result, row.id).run(); }
  catch { console.warn(JSON.stringify({ code: 'wake_notice_record_failed' })); }
}

// Close every pre-ready request past its deadline, then notify. Safe to call
// from any read path and from the cron sweep; each row expires exactly once.
export async function expireDueWakeRequests(env: Env, ctx: ExecutionContext | undefined, origin: string, nowMs = Date.now(), principalId?: string) {
  const rows = (await env.DB.prepare(`UPDATE wake_requests SET state='expired',updated_at=?,closed_at=?,
      reason=CASE WHEN reason IS NULL THEN 'deadline_passed' ELSE reason || '; deadline_passed' END
    WHERE state IN (${list(PRE_READY)}) AND deadline_at<=?${principalId ? ' AND principal_id=?' : ''} RETURNING *`)
    .bind(iso(nowMs), iso(nowMs), ...PRE_READY, iso(nowMs), ...(principalId ? [principalId] : [])).all<WakeRequestRow>()).results;
  for (const row of rows) await notifyOwnerOnce(env, ctx, origin, row, 'expired', nowMs);
  return rows;
}

async function manual(env: Env, ctx: ExecutionContext | undefined, origin: string, row: WakeRequestRow, reason: string, nowMs: number, status: number | null = null) {
  const updated = await transition(env, row.id, ['waiting'], 'manual_wake_needed', nowMs, { reason, last_http_status: status });
  if (updated) await notifyOwnerOnce(env, ctx, origin, updated, 'manual', nowMs);
  return await getRequest(env, row.id) ?? updated ?? row;
}

async function fireRoutine(env: Env, row: WakeRequestRow): Promise<WakeFireResult> {
  const response = await env.NOTIFICATIONS!.getByName(row.principal_id).fetch('https://notifications/wake/request', {
    method: 'POST', headers: { 'X-Agent': row.principal_id, 'Content-Type': 'application/json' },
    body: JSON.stringify({ machine_id: row.principal_id, wake_attempt_id: row.id, deadline_at: row.deadline_at }) });
  if (!response.ok) throw Error('wake_request_unavailable');
  return response.json<WakeFireResult>();
}

async function dispatch(env: Env, ctx: ExecutionContext | undefined, origin: string, row: WakeRequestRow, nowMs: number, sleep: (ms: number) => Promise<void>) {
  if (row.adapter === 'manual') return manual(env, ctx, origin, row, 'manual_adapter', nowMs);
  if (row.adapter === 'lan_relay') {
    const relay = row.relay_id ? await env.DB.prepare('SELECT * FROM wake_relays WHERE id=? AND revoked_at IS NULL').bind(row.relay_id).first<RelayRow>() : null;
    if (!relay || !(JSON.parse(relay.targets) as string[]).includes(row.principal_id)) return manual(env, ctx, origin, row, 'relay_unavailable', nowMs);
    return row; // The relay collects it on its next poll.
  }
  if (!env.NOTIFICATIONS) return manual(env, ctx, origin, row, 'adapter_unavailable', nowMs);
  let current = row;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const marked = await env.DB.prepare(`UPDATE wake_requests SET dispatch_attempts=dispatch_attempts+1,dispatched_at=?,updated_at=? WHERE id=? AND state='waiting' RETURNING *`)
      .bind(iso(Date.now()), iso(Date.now()), current.id).first<WakeRequestRow>();
    if (!marked) return await getRequest(env, current.id) ?? current;
    current = marked;
    let result: WakeFireResult;
    try { result = await fireRoutine(env, current); }
    catch { return manual(env, ctx, origin, current, 'adapter_unavailable', Date.now()); }
    if (!result.configured) return manual(env, ctx, origin, current, 'adapter_unconfigured', Date.now());
    if (result.accepted) {
      return await transition(env, current.id, ['waiting'], 'wake_requested', Date.now(), { accepted_at: iso(Date.now()), last_http_status: result.status, reason: null })
        ?? await getRequest(env, current.id) ?? current;
    }
    if (result.status === null) {
      // Delivery uncertain: the provider may have started a run. Never repeat a
      // non-idempotent trigger; let the deadline decide and notify then.
      await env.DB.prepare("UPDATE wake_requests SET reason='dispatch_uncertain',updated_at=? WHERE id=? AND state='waiting'").bind(iso(Date.now()), current.id).run();
      return await getRequest(env, current.id) ?? current;
    }
    // Explicit non-acceptance. One retry inside the deadline for transient codes.
    const retryable = result.status === 408 || result.status === 429 || result.status >= 500;
    const delay = Math.min(result.retry_after_ms ?? 1000, 3000);
    if (attempt === 1 && retryable && Date.now() + delay < Date.parse(current.deadline_at)) {
      await env.DB.prepare('UPDATE wake_requests SET last_http_status=?,updated_at=? WHERE id=?').bind(result.status, iso(Date.now()), current.id).run();
      await sleep(delay);
      continue;
    }
    return manual(env, ctx, origin, current, 'provider_rejected', Date.now(), result.status);
  }
  return await getRequest(env, current.id) ?? current;
}

export interface WakeOptions { taskId?: string | null; requestedBy: string; nowMs?: number; sleep?: (ms: number) => Promise<void> }
export async function createWakeRequest(env: Env, ctx: ExecutionContext | undefined, origin: string, principalId: string, options: WakeOptions) {
  const nowMs = options.nowMs ?? Date.now(), sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const agent = await env.DB.prepare("SELECT id,active FROM principals WHERE id=? AND kind='agent'").bind(principalId).first<{ id: string; active: number }>();
  if (!agent) fail(404, 'not_found', 'Agent not found.');
  if (!agent.active) fail(400, 'invalid_agent', 'Choose an enabled Agent.');
  if (options.taskId && !await env.DB.prepare('SELECT 1 FROM tasks WHERE id=?').bind(options.taskId).first()) fail(404, 'not_found', 'Task not found.');
  await expireDueWakeRequests(env, ctx, origin, nowMs, principalId);
  const open = await env.DB.prepare(`SELECT * FROM wake_requests WHERE principal_id=? AND state IN (${list(OPEN)})`).bind(principalId, ...OPEN).first<WakeRequestRow>();
  if (open) return { request: open, created: false };
  const config = await env.DB.prepare('SELECT adapter,relay_id FROM wake_adapters WHERE principal_id=?').bind(principalId).first<{ adapter: WakeAdapter; relay_id: string | null }>();
  const row: WakeRequestRow = { id: id('wake'), principal_id: principalId, task_id: options.taskId ?? null, adapter: config?.adapter ?? 'manual',
    relay_id: config?.relay_id ?? null, state: 'waiting', reason: null, requested_by: options.requestedBy, deadline_at: iso(nowMs + WAKE_TEST_LIMIT_MS),
    dispatch_attempts: 0, last_http_status: null, dispatched_at: null, accepted_at: null, ready_at: null, claimed_at: null, closed_at: null,
    owner_notified_at: null, notify_result: null, created_at: iso(nowMs), updated_at: iso(nowMs) };
  try {
    await env.DB.prepare(`INSERT INTO wake_requests(id,principal_id,task_id,adapter,relay_id,state,requested_by,deadline_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(row.id, row.principal_id, row.task_id, row.adapter, row.relay_id, row.state, row.requested_by, row.deadline_at, row.created_at, row.updated_at).run();
  } catch (error) {
    // Lost the race for the machine's single open request: share the winner's.
    const winner = await env.DB.prepare(`SELECT * FROM wake_requests WHERE principal_id=? AND state IN (${list(OPEN)})`).bind(principalId, ...OPEN).first<WakeRequestRow>();
    if (winner) return { request: winner, created: false };
    throw error;
  }
  return { request: await dispatch(env, ctx, origin, row, nowMs, sleep), created: true };
}

// Opt-in automatic wake after a task assignment: only Agents with a configured
// wake adapter, and only while no receiver is connected. Never throws.
export async function wakeForAssignment(env: Env, ctx: ExecutionContext | undefined, origin: string, principalId: string, taskId: string, requestedBy: string) {
  try {
    if (!await env.DB.prepare('SELECT 1 FROM wake_adapters WHERE principal_id=?').bind(principalId).first()) return null;
    if (await receiverConnected(env, principalId)) return null;
    return (await createWakeRequest(env, ctx, origin, principalId, { taskId, requestedBy })).request;
  } catch { console.warn(JSON.stringify({ code: 'wake_assignment_deferred' })); return null; }
}

export async function markRunnerReady(env: Env, ctx: ExecutionContext | undefined, origin: string, principalId: string, requestId: string | null, nowMs = Date.now()) {
  await expireDueWakeRequests(env, ctx, origin, nowMs, principalId);
  const row = await env.DB.prepare(`UPDATE wake_requests SET state='runner_ready',ready_at=?,updated_at=?
    WHERE principal_id=? AND state IN (${list(PRE_READY)}) AND deadline_at>?${requestId ? ' AND id=?' : ''} RETURNING *`)
    .bind(iso(nowMs), iso(nowMs), principalId, ...PRE_READY, iso(nowMs), ...(requestId ? [requestId] : [])).first<WakeRequestRow>();
  if (row) return row;
  const existing = requestId
    ? await env.DB.prepare('SELECT * FROM wake_requests WHERE id=? AND principal_id=?').bind(requestId, principalId).first<WakeRequestRow>()
    : await env.DB.prepare('SELECT * FROM wake_requests WHERE principal_id=? ORDER BY created_at DESC,id DESC LIMIT 1').bind(principalId).first<WakeRequestRow>();
  return existing;
}

// A v1 receiver that polls its inbox is, for wake purposes, a ready runner.
export async function inboxReadyHint(env: Env, ctx: ExecutionContext | undefined, origin: string, principalId: string) {
  try { await markRunnerReady(env, ctx, origin, principalId, null); }
  catch { console.warn(JSON.stringify({ code: 'wake_ready_hint_deferred' })); }
}

// Starting a task is the v1 claim. A task whose latest wake request for this
// Agent expired cannot be started from that stale wake: the owner requests a
// new wake or reassigns. Only applies to Agents that opted into wake adapters.
export async function assertTaskWakeClaimable(env: Env, principalId: string, taskId: string, nowMs = Date.now()) {
  if (!await env.DB.prepare('SELECT 1 FROM wake_adapters WHERE principal_id=?').bind(principalId).first()) return;
  const latest = await env.DB.prepare('SELECT * FROM wake_requests WHERE principal_id=? AND task_id=? ORDER BY created_at DESC,id DESC LIMIT 1').bind(principalId, taskId).first<WakeRequestRow>();
  if (!latest) return;
  const expired = latest.state === 'expired' || PRE_READY.includes(latest.state) && Date.parse(latest.deadline_at) <= nowMs;
  if (expired) fail(409, 'wake_expired', 'This wake expired. Ask the owner for a new wake or a reassignment.');
}
export async function claimTaskWake(env: Env, principalId: string, taskId: string, nowMs = Date.now()) {
  try {
    await env.DB.prepare(`UPDATE wake_requests SET state='claimed',ready_at=COALESCE(ready_at,?),claimed_at=?,closed_at=?,updated_at=?
      WHERE principal_id=? AND (task_id=? OR task_id IS NULL) AND (state='runner_ready' OR state IN (${list(PRE_READY)}) AND deadline_at>?)`)
      .bind(iso(nowMs), iso(nowMs), iso(nowMs), iso(nowMs), principalId, taskId, ...PRE_READY, iso(nowMs)).run();
  } catch { console.warn(JSON.stringify({ code: 'wake_claim_deferred', task_id: taskId })); }
}

function agentPath(path: string) { return /^\/agents\/([^/]+)\/(wake-adapter|wake-requests)$/.exec(path); }

export async function wakeRequestRoutes(request: Request, env: Env, path: string, p: Principal, ctx: ExecutionContext | undefined, origin: string): Promise<Response | null> {
  const method = request.method, nowMs = Date.now();
  const ownerOnly = () => { if (p.kind !== 'owner') fail(403, 'forbidden', 'Only the instance owner can do this.'); };
  if (path === '/wake-relays') {
    ownerOnly();
    if (method === 'GET') return json({ items: (await env.DB.prepare('SELECT * FROM wake_relays ORDER BY created_at,id').all<RelayRow>()).results.map(publicRelay) });
    if (method !== 'POST') fail(405, 'method_not_allowed', 'Use GET or POST.');
    const b = await body(request), name = str(b.name, 'name', 80);
    if (!Array.isArray(b.targets) || b.targets.length < 1 || b.targets.length > 32) fail(400, 'invalid_targets', 'targets must list 1-32 Agent IDs.');
    const targets = [...new Set(b.targets.map(t => str(t, 'targets', 80)))];
    const found = (await env.DB.prepare(`SELECT id FROM principals WHERE kind='agent' AND id IN (${list(targets)})`).bind(...targets).all<{ id: string }>()).results;
    if (found.length !== targets.length) fail(400, 'invalid_targets', 'targets must be Agents.');
    const relayId = id('wrly'), token = secret('wrl');
    await env.DB.prepare('INSERT INTO wake_relays(id,name,token_hash,targets,created_by,created_at) VALUES(?,?,?,?,?,?)')
      .bind(relayId, name, await hash(token), JSON.stringify(targets), p.id, iso(nowMs)).run();
    const relay = (await env.DB.prepare('SELECT * FROM wake_relays WHERE id=?').bind(relayId).first<RelayRow>())!;
    // The token is shown once. Only its hash is stored.
    return json({ relay: publicRelay(relay), token }, 201);
  }
  let match = /^\/wake-relays\/([^/]+)$/.exec(path);
  if (match) {
    ownerOnly();
    if (method !== 'DELETE') fail(405, 'method_not_allowed', 'Use DELETE to revoke a relay.');
    const relay = await env.DB.prepare('UPDATE wake_relays SET revoked_at=COALESCE(revoked_at,?) WHERE id=? RETURNING *').bind(iso(nowMs), match[1]).first<RelayRow>();
    if (!relay) fail(404, 'not_found', 'Relay not found.');
    return json({ relay: publicRelay(relay) });
  }
  match = agentPath(path);
  if (match) {
    ownerOnly();
    const agent = await env.DB.prepare("SELECT id,active FROM principals WHERE id=? AND kind='agent'").bind(match[1]).first<{ id: string; active: number }>();
    if (!agent) fail(404, 'not_found', 'Agent not found.');
    if (match[2] === 'wake-adapter') {
      if (method === 'GET') return json({ wake_adapter: await env.DB.prepare('SELECT * FROM wake_adapters WHERE principal_id=?').bind(agent.id).first() ?? null, limit_seconds: WAKE_TEST_LIMIT_MS / 1000 });
      if (method === 'DELETE') { await env.DB.prepare('DELETE FROM wake_adapters WHERE principal_id=?').bind(agent.id).run(); return json({ wake_adapter: null }); }
      if (method !== 'PUT') fail(405, 'method_not_allowed', 'Use GET, PUT or DELETE.');
      const b = await body(request), adapter = str(b.adapter, 'adapter', 20) as WakeAdapter;
      if (!adapters.has(adapter)) fail(400, 'invalid_adapter', 'adapter must be routine_webhook, lan_relay or manual.');
      let relayId: string | null = null;
      if (adapter === 'lan_relay') {
        relayId = str(b.relay_id, 'relay_id', 80);
        const relay = await env.DB.prepare('SELECT * FROM wake_relays WHERE id=? AND revoked_at IS NULL').bind(relayId).first<RelayRow>();
        if (!relay || !(JSON.parse(relay.targets) as string[]).includes(agent.id)) fail(400, 'invalid_relay', 'Choose an active relay that lists this Agent as a target.');
      }
      await env.DB.prepare(`INSERT INTO wake_adapters(principal_id,adapter,relay_id,updated_by,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(principal_id) DO UPDATE SET adapter=excluded.adapter,relay_id=excluded.relay_id,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
        .bind(agent.id, adapter, relayId, p.id, iso(nowMs)).run();
      return json({ wake_adapter: await env.DB.prepare('SELECT * FROM wake_adapters WHERE principal_id=?').bind(agent.id).first(), limit_seconds: WAKE_TEST_LIMIT_MS / 1000 });
    }
    if (method === 'GET') {
      await expireDueWakeRequests(env, ctx, origin, nowMs, agent.id);
      return json({ items: (await env.DB.prepare('SELECT * FROM wake_requests WHERE principal_id=? ORDER BY created_at DESC,id DESC LIMIT 50').bind(agent.id).all<WakeRequestRow>()).results.map(publicWakeRequest) });
    }
    if (method !== 'POST') fail(405, 'method_not_allowed', 'Use GET or POST.');
    const b = request.body ? await body(request) : {};
    const taskId = b.task_id == null ? null : str(b.task_id, 'task_id', 80);
    const result = await createWakeRequest(env, ctx, origin, agent.id, { taskId, requestedBy: p.id, nowMs });
    return json({ request: publicWakeRequest(result.request), created: result.created, limit_seconds: WAKE_TEST_LIMIT_MS / 1000 }, result.created ? 201 : 200);
  }
  if (path === '/wake-requests' && method === 'GET') {
    const url = new URL(request.url), state = url.searchParams.get('state') ?? 'all';
    if (!['all', 'open'].includes(state)) fail(400, 'invalid_field', 'state must be all or open.');
    await expireDueWakeRequests(env, ctx, origin, nowMs, p.kind === 'agent' ? p.id : undefined);
    if (p.kind !== 'owner' && p.kind !== 'agent') fail(403, 'forbidden', 'Only the owner or an Agent can read wake requests.');
    const where = [...(p.kind === 'agent' ? ['principal_id=?'] : []), ...(state === 'open' ? [`state IN (${list(OPEN)})`] : [])];
    const values = [...(p.kind === 'agent' ? [p.id] : []), ...(state === 'open' ? OPEN : [])];
    const items = (await env.DB.prepare(`SELECT * FROM wake_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC,id DESC LIMIT 100`).bind(...values).all<WakeRequestRow>()).results;
    return json({ items: items.map(publicWakeRequest), limit_seconds: WAKE_TEST_LIMIT_MS / 1000 });
  }
  if (path === '/wake-requests/ready' && method === 'POST') {
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Use an Agent identity.');
    const row = await markRunnerReady(env, ctx, origin, p.id, null, nowMs);
    if (!row) return json({ request: null });
    return json({ request: publicWakeRequest(row) });
  }
  match = /^\/wake-requests\/([^/]+)(?:\/(ready|claim|cancel))?$/.exec(path);
  if (!match) return null;
  const existing = await getRequest(env, match[1]);
  if (!existing || p.kind === 'agent' && existing.principal_id !== p.id || p.kind === 'human') fail(404, 'not_found', 'Wake request not found.');
  const action = match[2];
  if (!action) {
    if (method !== 'GET') fail(405, 'method_not_allowed', 'Use GET.');
    await expireDueWakeRequests(env, ctx, origin, nowMs, existing.principal_id);
    return json({ request: publicWakeRequest((await getRequest(env, existing.id))!) });
  }
  if (method !== 'POST') fail(405, 'method_not_allowed', 'Use POST.');
  if (action === 'cancel') {
    ownerOnly();
    const row = await transition(env, existing.id, OPEN, 'cancelled', nowMs, { reason: 'cancelled_by_owner' });
    if (!row) fail(409, 'invalid_state', `Wake request is already ${existing.state}.`);
    return json({ request: publicWakeRequest(row) });
  }
  if (p.kind !== 'agent') fail(403, 'agent_required', 'Only the woken Agent reports ready or claims.');
  if (action === 'ready') {
    if (existing.task_id) {
      const boundTask = await env.DB.prepare('SELECT assignee_id,status FROM tasks WHERE id=?').bind(existing.task_id).first<{ assignee_id: string; status: string }>();
      if (!boundTask || boundTask.assignee_id !== p.id || ['done', 'failed', 'cancelled'].includes(boundTask.status)) {
        fail(409, 'invalid_state', 'The task for this wake request is no longer active for this Agent.');
      }
    }
    const row = await markRunnerReady(env, ctx, origin, p.id, existing.id, nowMs);
    if (row && ['runner_ready', 'claimed'].includes(row.state)) return json({ request: publicWakeRequest(row) });
    if (row?.state === 'expired') fail(409, 'wake_expired', 'This wake expired before the runner was ready.');
    fail(409, 'invalid_state', `Wake request is ${row?.state ?? existing.state}.`);
  }
  const b = request.body ? await body(request) : {};
  const requestedTaskId = b.task_id == null ? null : str(b.task_id, 'task_id', 80);
  if (requestedTaskId && existing.task_id && requestedTaskId !== existing.task_id) {
    fail(409, 'task_mismatch', 'This wake request belongs to a different task.');
  }
  const claimTaskId = existing.task_id ?? requestedTaskId;
  if (claimTaskId) {
    const boundTask = await env.DB.prepare('SELECT assignee_id,status FROM tasks WHERE id=?').bind(claimTaskId).first<{ assignee_id: string; status: string }>();
    if (!boundTask || boundTask.assignee_id !== p.id || ['done', 'failed', 'cancelled', 'paused'].includes(boundTask.status)) {
      fail(409, 'invalid_state', 'The task for this wake request is no longer claimable by this Agent.');
    }
  }
  await expireDueWakeRequests(env, ctx, origin, nowMs, p.id);
  const row = await transition(env, existing.id, ['runner_ready'], 'claimed', nowMs, { claimed_at: iso(nowMs) });
  if (row) return json({ request: publicWakeRequest(row) });
  const current = (await getRequest(env, existing.id))!;
  if (current.state === 'claimed') return json({ request: publicWakeRequest(current) });
  if (current.state === 'expired') fail(409, 'wake_expired', 'This wake expired; a late runner cannot claim it.');
  fail(409, PRE_READY.includes(current.state) ? 'runner_not_ready' : 'invalid_state', `Wake request is ${current.state}.`);
}

// Relay protocol (Oracle relay -> APC). Authenticated by the relay's own token,
// never a principal key. The relay learns only identifiers and a deadline.
export async function wakeRelayRoutes(request: Request, env: Env, path: string, ctx: ExecutionContext | undefined, origin: string): Promise<Response | null> {
  if (!path.startsWith('/wake-relay/')) return null;
  const auth = request.headers.get('Authorization') ?? '';
  const token = /^Bearer (wrl_[a-f0-9]{64})$/.exec(auth)?.[1];
  if (!token) fail(401, 'unauthorized', 'Use the relay token.');
  const nowMs = Date.now();
  const relay = await env.DB.prepare('UPDATE wake_relays SET last_seen_at=? WHERE token_hash=? AND revoked_at IS NULL RETURNING *').bind(iso(nowMs), await hash(token)).first<RelayRow>();
  if (!relay) fail(401, 'unauthorized', 'Use the relay token.');
  const targets = JSON.parse(relay.targets) as string[];
  if (path === '/wake-relay/pending' && request.method === 'GET') {
    await expireDueWakeRequests(env, ctx, origin, nowMs);
    if (!targets.length) return json({ items: [], poll_after_ms: 5000 });
    const rows = (await env.DB.prepare(`UPDATE wake_requests SET dispatch_attempts=dispatch_attempts+1,dispatched_at=?,updated_at=?
      WHERE relay_id=? AND adapter='lan_relay' AND state='waiting' AND deadline_at>? AND principal_id IN (${list(targets)})
      AND (dispatched_at IS NULL OR dispatched_at<=?) RETURNING *`)
      .bind(iso(nowMs), iso(nowMs), relay.id, iso(nowMs), ...targets, iso(nowMs - RELAY_REDISPATCH_MS)).all<WakeRequestRow>()).results;
    return json({ items: rows.map(r => ({ machine_id: r.principal_id, wake_attempt_id: r.id, deadline_at: r.deadline_at })), poll_after_ms: 5000 });
  }
  const match = /^\/wake-relay\/requests\/([^/]+)\/result$/.exec(path);
  if (match && request.method === 'POST') {
    const b = await body(request), result = str(b.result, 'result', 20);
    if (!['sent', 'unsupported', 'failed'].includes(result)) fail(400, 'invalid_result', 'result must be sent, unsupported or failed.');
    const existing = await env.DB.prepare('SELECT * FROM wake_requests WHERE id=? AND relay_id=?').bind(match[1], relay.id).first<WakeRequestRow>();
    if (!existing || !targets.includes(existing.principal_id)) fail(404, 'not_found', 'Wake request not found.');
    if (Date.parse(existing.deadline_at) <= nowMs) {
      await expireDueWakeRequests(env, ctx, origin, nowMs, existing.principal_id);
      fail(409, 'wake_expired', 'This wake expired.');
    }
    let row: WakeRequestRow | null;
    if (result === 'sent') row = await transition(env, existing.id, ['waiting'], 'wake_requested', nowMs, { accepted_at: iso(nowMs), reason: null });
    else row = await manual(env, ctx, origin, existing, 'relay_' + result, nowMs);
    const current = row ?? (await getRequest(env, existing.id))!;
    if (result === 'sent' && !['wake_requested', 'runner_ready', 'claimed'].includes(current.state)) fail(409, 'invalid_state', `Wake request is ${current.state}.`);
    return json({ request: { wake_attempt_id: current.id, state: current.state } });
  }
  fail(404, 'not_found', 'Relay endpoint not found.');
}
