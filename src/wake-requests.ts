import type { Env, Principal } from './types';
import { body, fail, hash, id, secret, str } from './security';
import { D1MessageStore } from './store';
import { notifyBrowsers, receiverConnected } from './realtime';
import { notifyPush } from './push';
import type { WakeFireResult } from './wake-webhook';
import { effectiveAvailabilityState, type AvailabilityEntry } from './task-fallback';
import { ownsExecutorAssignment } from './executor-webhooks';

// WakeRequest: one physical in-flight wake per machine, linked to 0..N tasks via
// wake_request_tasks (migration 0025). Physical states:
//   waiting -> wake_requested -> runner_ready -> claimed
// with manual_wake_needed when no automatic path can deliver, and expired /
// cancelled as closed outcomes. Per-task links track waiting -> ready -> claimed
// (or expired / cancelled) independently so cancelling or claiming one task never
// disrupts another task sharing the same machine wake.

export type WakeAdapter = 'routine_webhook' | 'lan_relay' | 'manual';
export type WakeState = 'waiting' | 'wake_requested' | 'manual_wake_needed' | 'runner_ready' | 'claimed' | 'expired' | 'cancelled';
export type WakeTaskState = 'waiting' | 'ready' | 'claimed' | 'expired' | 'cancelled';
export const WAKE_TEST_LIMIT_MS = 5 * 60_000;
const adapters = new Set<WakeAdapter>(['routine_webhook', 'lan_relay', 'manual']);
const PRE_READY: WakeState[] = ['waiting', 'wake_requested', 'manual_wake_needed'];
const OPEN: WakeState[] = [...PRE_READY, 'runner_ready'];
const OPEN_TASK_STATES: WakeTaskState[] = ['waiting', 'ready'];
const RELAY_REDISPATCH_MS = 30_000;
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const iso = (ms: number) => new Date(ms).toISOString();
const list = (values: readonly string[]) => values.map(() => '?').join(',');
const canonical = (value: unknown): string => JSON.stringify(
  value && typeof value === 'object'
    ? Array.isArray(value)
      ? value.map(v => JSON.parse(canonical(v)))
      : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, JSON.parse(canonical(v))]))
    : value
);

export interface WakeRequestRow {
  id: string; principal_id: string; task_id: string | null; adapter: WakeAdapter; relay_id: string | null; state: WakeState;
  reason: string | null; requested_by: string; deadline_at: string; dispatch_attempts: number; last_http_status: number | null;
  dispatched_at: string | null; accepted_at: string | null; ready_at: string | null; claimed_at: string | null; closed_at: string | null;
  owner_notified_at: string | null; notify_result: 'sent' | 'failed' | null; created_at: string; updated_at: string;
  machine_id?: string | null; machine_generation?: number | null;
}
export interface WakeRequestTaskRow {
  wake_request_id: string; task_id: string; principal_id: string; assignment_id: string | null; attempt: number;
  state: WakeTaskState; reason: string | null; deadline_at: string; ready_at: string | null; claimed_at: string | null;
  closed_at: string | null; created_at: string; updated_at: string;
  machine_id?: string | null; machine_generation?: number | null;
}
export interface TaskWakeCounterRow {
  task_id: string; machine_id: string; machine_generation: number; consecutive_expired_count: number;
  last_wake_id: string | null; last_event_at: string | null; last_ready_at: string | null; last_ready_wake_id: string | null; updated_at: string;
}
export interface AgentMachineRow {
  principal_id: string; machine_id: string; generation: number; multi_task_wake: number; updated_at: string;
}
interface RelayRow { id: string; name: string; token_hash: string; targets: string; created_by: string; created_at: string; last_seen_at: string | null; revoked_at: string | null }
interface DispatchClaimRow { wake_request_id: string; dispatch_id: string; holder: string; state: 'claimed' | 'accepted' | 'uncertain' | 'rejected'; http_status: number | null; claimed_at: string; updated_at: string }

export function publicWakeRequest(r: WakeRequestRow, links?: WakeRequestTaskRow[]) {
  return {
    id: r.id, wake_attempt_id: r.id, machine_id: r.principal_id, principal_id: r.principal_id, task_id: r.task_id,
    adapter: r.adapter, relay_id: r.relay_id, state: r.state, reason: r.reason, deadline_at: r.deadline_at,
    dispatch_attempts: r.dispatch_attempts, last_http_status: r.last_http_status, dispatched_at: r.dispatched_at,
    accepted_at: r.accepted_at, ready_at: r.ready_at, claimed_at: r.claimed_at, closed_at: r.closed_at,
    owner_notified_at: r.owner_notified_at, notify_result: r.notify_result, created_at: r.created_at, updated_at: r.updated_at,
    ...(links ? { task_links: links } : {})
  };
}
const publicRelay = (r: RelayRow) => ({ id: r.id, name: r.name, targets: JSON.parse(r.targets) as string[], created_at: r.created_at,
  last_seen_at: r.last_seen_at, revoked_at: r.revoked_at });

export async function getAgentMachine(env: Env, principalId: string): Promise<AgentMachineRow> {
  const row = await env.DB.prepare('SELECT * FROM agent_machines WHERE principal_id=?').bind(principalId).first<AgentMachineRow>();
  if (row) return row;
  return { principal_id: principalId, machine_id: principalId, generation: 1, multi_task_wake: 0, updated_at: '' };
}

async function getRequest(env: Env, requestId: string) {
  return env.DB.prepare('SELECT * FROM wake_requests WHERE id=?').bind(requestId).first<WakeRequestRow>();
}
export async function getWakeTaskLinks(env: Env, requestId: string) {
  return (await env.DB.prepare('SELECT * FROM wake_request_tasks WHERE wake_request_id=? ORDER BY created_at,task_id').bind(requestId).all<WakeRequestTaskRow>()).results;
}

// Shared task_mutations idempotency for wake endpoints (Q3). Caller permissions are
// always checked before calling wakeIdemBegin, so unauthorized callers never read old receipts.
async function wakeIdemBegin(request: Request, env: Env, p: Principal, path: string, b: Record<string, unknown>) {
  const rawKey = request.headers.get('Idempotency-Key');
  if (rawKey === null) return { key: null as string | null, requestHash: null as string | null, replay: null as Response | null };
  const key = str(rawKey, 'Idempotency-Key', 128);
  const requestHash = await hash(`${request.method} ${path}\n${canonical(b)}`);
  const row = await env.DB.prepare('SELECT request_hash,response FROM task_mutations WHERE actor_id=? AND idempotency_key=?').bind(p.id, key).first<{ request_hash: string; response: string }>();
  if (!row) return { key, requestHash, replay: null };
  if (row.request_hash !== requestHash) fail(409, 'idempotency_conflict', 'This key was used for a different request.');
  return { key, requestHash, replay: json(JSON.parse(row.response).payload, 200) };
}
function wakeGuardStmt(env: Env, condition: string, ...values: (string | number | null)[]): D1PreparedStatement {
  return env.DB.prepare(`SELECT CASE WHEN (${condition}) THEN 1 ELSE json_extract('wake_cas_conflict','$') END`).bind(...values);
}
function isWakeGuardError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return msg.includes('malformed JSON') || msg.includes('wake_cas_conflict');
}
function wakeIdemStatement(env: Env, p: Principal, key: string | null, requestHash: string | null, payload: unknown, origin: string, nowIso: string): D1PreparedStatement | null {
  if (!key || !requestHash) return null;
  return env.DB.prepare('INSERT OR IGNORE INTO task_mutations(actor_id,idempotency_key,request_hash,response,created_at) VALUES(?,?,?,?,?)')
    .bind(p.id, key, requestHash, JSON.stringify({ payload, origin }), nowIso);
}

async function readAgentAvailability(env: Env, principalId: string, nowMs: number) {
  const row = await env.DB.prepare('SELECT principal_id,state,until,reason,set_by,updated_at FROM agent_availability WHERE principal_id=?').bind(principalId).first<AvailabilityEntry>();
  return effectiveAvailabilityState(row ?? null, nowMs);
}

export function cancelAgentWakesForLimitStatements(env: Env, principalId: string, timestamp: string): D1PreparedStatement[] {
  return [
    env.DB.prepare(`UPDATE wake_request_tasks SET state='cancelled',reason='agent_limited',closed_at=?,updated_at=?
      WHERE principal_id=? AND state IN (${list(OPEN_TASK_STATES)})`).bind(timestamp, timestamp, principalId, ...OPEN_TASK_STATES),
    env.DB.prepare(`UPDATE wake_requests SET state='cancelled',reason='agent_limited',closed_at=?,updated_at=?
      WHERE principal_id=? AND state IN (${list(OPEN)})`).bind(timestamp, timestamp, principalId, ...OPEN)
  ];
}

export function claimTaskWakeStatements(env: Env, principalId: string, taskId: string, nowIso: string): D1PreparedStatement[] {
  return [
    env.DB.prepare(`UPDATE wake_request_tasks SET state='claimed',ready_at=COALESCE(ready_at,?),claimed_at=?,closed_at=?,updated_at=?
      WHERE principal_id=? AND task_id=? AND state IN ('ready','waiting') AND deadline_at>?`)
      .bind(nowIso, nowIso, nowIso, nowIso, principalId, taskId, nowIso),
    env.DB.prepare(`UPDATE wake_requests SET state='claimed',ready_at=COALESCE(ready_at,?),claimed_at=?,closed_at=?,updated_at=?
      WHERE principal_id=? AND state IN ('runner_ready',${list(PRE_READY)}) AND deadline_at>?
        AND (task_id=? OR task_id IS NULL OR EXISTS(SELECT 1 FROM wake_request_tasks t WHERE t.wake_request_id=wake_requests.id AND t.task_id=?))
        AND NOT EXISTS(SELECT 1 FROM wake_request_tasks t WHERE t.wake_request_id=wake_requests.id AND t.state IN (${list(OPEN_TASK_STATES)}))`)
      .bind(nowIso, nowIso, nowIso, nowIso, principalId, ...PRE_READY, nowIso, taskId, taskId, ...OPEN_TASK_STATES)
  ];
}

// Compare-and-set transition on the physical wake request.
async function transition(env: Env, requestId: string, from: WakeState[], to: WakeState, nowMs: number,
  fields: Record<string, string | number | null> = {}, extra = '', extraValues: (string | number)[] = []) {
  const closing = ['claimed', 'expired', 'cancelled'].includes(to);
  const entries = Object.entries({ ...fields, ...(closing ? { closed_at: iso(nowMs) } : {}) });
  return env.DB.prepare(`UPDATE wake_requests SET state=?,updated_at=?${entries.map(([k]) => `,${k}=?`).join('')}
    WHERE id=? AND state IN (${list(from)})${extra} RETURNING *`)
    .bind(to, iso(nowMs), ...entries.map(([, v]) => v), requestId, ...from, ...extraValues).first<WakeRequestRow>();
}

// Statements to cancel a single task's wake link inside an existing D1 batch (reassign/cancel).
// Closes the parent physical wake ONLY when no other open task links remain on it.
export function cancelTaskWakeStatements(env: Env, taskId: string, reason: string, timestamp: string): D1PreparedStatement[] {
  return [
    env.DB.prepare(`UPDATE wake_request_tasks SET state='cancelled',reason=?,closed_at=?,updated_at=?
      WHERE task_id=? AND state IN (${list(OPEN_TASK_STATES)})`).bind(reason, timestamp, timestamp, taskId, ...OPEN_TASK_STATES),
    env.DB.prepare(`UPDATE wake_requests SET state='cancelled',reason=?,closed_at=?,updated_at=?
      WHERE state IN (${list(OPEN)})
        AND (task_id=? OR EXISTS(SELECT 1 FROM wake_request_tasks t WHERE t.wake_request_id=wake_requests.id AND t.task_id=?))
        AND NOT EXISTS(SELECT 1 FROM wake_request_tasks t WHERE t.wake_request_id=wake_requests.id AND t.state IN (${list(OPEN_TASK_STATES)}))`)
      .bind(reason, timestamp, timestamp, ...OPEN, taskId, taskId, ...OPEN_TASK_STATES)
  ];
}

// Record one consecutive expiry for (task_id, machine_id) per distinct wake_request_id.
// Skips internal retries, user cancellations, limit stops, and out-of-order expiries older
// than the latest valid ready observation on the current machine generation.
async function recordTaskWakeExpiry(
  env: Env,
  wakeId: string,
  wakeCreatedAt: string,
  principalId: string,
  taskId: string,
  nowIso: string,
  wakeMachineId?: string | null,
  wakeMachineGen?: number | null
) {
  const machine = await getAgentMachine(env, principalId);
  if (wakeMachineId && wakeMachineId !== machine.machine_id) return;
  if (typeof wakeMachineGen === 'number' && wakeMachineGen !== machine.generation) return;
  if (!wakeMachineId && !wakeMachineGen && machine.updated_at && wakeCreatedAt < machine.updated_at) return;
  const counted = await env.DB.prepare('INSERT OR IGNORE INTO task_wake_expiry_counted(wake_request_id,task_id,machine_id,counted_at) VALUES(?,?,?,?) RETURNING wake_request_id')
    .bind(wakeId, taskId, machine.machine_id, nowIso).first<{ wake_request_id: string }>();
  if (!counted) return;
  const existing = await env.DB.prepare('SELECT * FROM task_wake_counters WHERE task_id=? AND machine_id=?').bind(taskId, machine.machine_id).first<TaskWakeCounterRow>();
  if (existing) {
    if (existing.machine_generation > machine.generation) return;
    if (existing.machine_generation === machine.generation && existing.last_ready_at && existing.last_ready_at >= wakeCreatedAt) return;
    const nextCount = existing.machine_generation === machine.generation ? existing.consecutive_expired_count + 1 : 1;
    await env.DB.prepare(`UPDATE task_wake_counters SET machine_generation=?,consecutive_expired_count=?,last_wake_id=?,last_event_at=?,updated_at=?
      WHERE task_id=? AND machine_id=? AND (last_ready_at IS NULL OR last_ready_at < ?)`)
      .bind(machine.generation, nextCount, wakeId, nowIso, nowIso, taskId, machine.machine_id, wakeCreatedAt).run();
  } else {
    await env.DB.prepare(`INSERT OR IGNORE INTO task_wake_counters(task_id,machine_id,machine_generation,consecutive_expired_count,last_wake_id,last_event_at,updated_at)
      VALUES(?,?,?,1,?,?,?)`).bind(taskId, machine.machine_id, machine.generation, wakeId, nowIso, nowIso).run();
  }
}

function resetTaskWakeCounterStatement(env: Env, wakeId: string, machine: AgentMachineRow, taskId: string, nowIso: string): D1PreparedStatement {
  return env.DB.prepare(`INSERT INTO task_wake_counters(task_id,machine_id,machine_generation,consecutive_expired_count,last_wake_id,last_event_at,last_ready_at,last_ready_wake_id,updated_at)
    VALUES(?,?,?,0,?,?,?,?,?)
    ON CONFLICT(task_id,machine_id) DO UPDATE SET
      machine_generation=excluded.machine_generation,
      consecutive_expired_count=0,
      last_wake_id=excluded.last_wake_id,
      last_event_at=excluded.last_event_at,
      last_ready_at=excluded.last_ready_at,
      last_ready_wake_id=excluded.last_ready_wake_id,
      updated_at=excluded.updated_at
    WHERE task_wake_counters.machine_generation <= excluded.machine_generation
      AND (task_wake_counters.last_ready_at IS NULL OR task_wake_counters.last_ready_at <= excluded.last_ready_at)`)
    .bind(taskId, machine.machine_id, machine.generation, wakeId, nowIso, nowIso, wakeId, nowIso);
}

async function resetTaskWakeCounterOnReady(env: Env, wakeId: string, principalId: string, taskId: string, nowIso: string) {
  const machine = await getAgentMachine(env, principalId);
  await resetTaskWakeCounterStatement(env, wakeId, machine, taskId, nowIso).run();
}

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

// Close every pre-ready task link and physical wake request past its deadline,
// updating per-(task, machine) consecutive expiry counters exactly once per wake.
export async function expireDueWakeRequests(env: Env, ctx: ExecutionContext | undefined, origin: string, nowMs = Date.now(), principalId?: string) {
  const nowIso = iso(nowMs);
  const expiredLinks = (await env.DB.prepare(`UPDATE wake_request_tasks SET state='expired',updated_at=?,closed_at=?,
      reason=CASE WHEN reason IS NULL THEN 'deadline_passed' ELSE reason || '; deadline_passed' END
    WHERE state IN (${list(OPEN_TASK_STATES)}) AND deadline_at<=?${principalId ? ' AND principal_id=?' : ''} RETURNING *`)
    .bind(nowIso, nowIso, ...OPEN_TASK_STATES, nowIso, ...(principalId ? [principalId] : [])).all<WakeRequestTaskRow>()).results;
  for (const link of expiredLinks) {
    const parent = await getRequest(env, link.wake_request_id);
    await recordTaskWakeExpiry(
      env, link.wake_request_id, parent?.created_at ?? link.created_at, link.principal_id, link.task_id, nowIso,
      link.machine_id ?? parent?.machine_id ?? null, link.machine_generation ?? parent?.machine_generation ?? null
    );
  }
  const rows = (await env.DB.prepare(`UPDATE wake_requests SET state='expired',updated_at=?,closed_at=?,
      reason=CASE WHEN reason IS NULL THEN 'deadline_passed' ELSE reason || '; deadline_passed' END
    WHERE state IN (${list(OPEN)}) AND deadline_at<=?${principalId ? ' AND principal_id=?' : ''} RETURNING *`)
    .bind(nowIso, nowIso, ...OPEN, nowIso, ...(principalId ? [principalId] : [])).all<WakeRequestRow>()).results;
  for (const row of rows) {
    // Also expire any remaining open links whose parent physical deadline passed.
    const cascadeLinks = (await env.DB.prepare(`UPDATE wake_request_tasks SET state='expired',updated_at=?,closed_at=?,
        reason=CASE WHEN reason IS NULL THEN 'deadline_passed' ELSE reason || '; deadline_passed' END
      WHERE wake_request_id=? AND state IN (${list(OPEN_TASK_STATES)}) RETURNING *`).bind(nowIso, nowIso, row.id, ...OPEN_TASK_STATES).all<WakeRequestTaskRow>()).results;
    for (const link of cascadeLinks) {
      await recordTaskWakeExpiry(
        env, row.id, row.created_at, link.principal_id, link.task_id, nowIso,
        link.machine_id ?? row.machine_id ?? null, link.machine_generation ?? row.machine_generation ?? null
      );
    }
    if (row.task_id && !expiredLinks.some(l => l.wake_request_id === row.id && l.task_id === row.task_id) && !cascadeLinks.some(l => l.task_id === row.task_id)) {
      await recordTaskWakeExpiry(env, row.id, row.created_at, row.principal_id, row.task_id, nowIso, row.machine_id ?? null, row.machine_generation ?? null);
    }
    await notifyOwnerOnce(env, ctx, origin, row, 'expired', nowMs);
  }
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

// Persistent dispatch claim prevents concurrent Worker/Cron callers from firing a
// non-idempotent external wake twice. Uncertain delivery stays pending confirmation.
async function dispatch(env: Env, ctx: ExecutionContext | undefined, origin: string, row: WakeRequestRow, nowMs: number, sleep: (ms: number) => Promise<void>, holder = 'realtime') {
  if (row.adapter === 'manual') return manual(env, ctx, origin, row, 'manual_adapter', nowMs);
  if (row.adapter === 'lan_relay') {
    const relay = row.relay_id ? await env.DB.prepare('SELECT * FROM wake_relays WHERE id=? AND revoked_at IS NULL').bind(row.relay_id).first<RelayRow>() : null;
    if (!relay || !(JSON.parse(relay.targets) as string[]).includes(row.principal_id)) return manual(env, ctx, origin, row, 'relay_unavailable', nowMs);
    return row;
  }
  if (!env.NOTIFICATIONS) return manual(env, ctx, origin, row, 'adapter_unavailable', nowMs);
  let current = row;
  const dispatchId = id('wdisp');
  for (let attempt = 1; attempt <= 2; attempt++) {
    const claimNow = iso(Date.now());
    let claim: DispatchClaimRow | null;
    if (attempt === 1) {
      claim = await env.DB.prepare(`INSERT OR IGNORE INTO wake_dispatch_claims(wake_request_id,dispatch_id,holder,state,claimed_at,updated_at)
        VALUES(?,?,?,'claimed',?,?) RETURNING *`).bind(current.id, dispatchId, holder, claimNow, claimNow).first<DispatchClaimRow>();
    } else {
      claim = await env.DB.prepare(`UPDATE wake_dispatch_claims SET state='claimed',holder=?,updated_at=?
        WHERE wake_request_id=? AND state='rejected' RETURNING *`).bind(holder, claimNow, current.id).first<DispatchClaimRow>();
    }
    if (!claim) return await getRequest(env, current.id) ?? current;
    const marked = await env.DB.prepare(`UPDATE wake_requests SET dispatch_attempts=dispatch_attempts+1,dispatched_at=?,updated_at=? WHERE id=? AND state='waiting' RETURNING *`)
      .bind(iso(Date.now()), iso(Date.now()), current.id).first<WakeRequestRow>();
    if (!marked) return await getRequest(env, current.id) ?? current;
    current = marked;
    let result: WakeFireResult;
    try { result = await fireRoutine(env, current); }
    catch {
      // Transport/timeout exception: provider may already have accepted the request. Never re-fire.
      const at = iso(Date.now());
      await env.DB.batch([
        env.DB.prepare("UPDATE wake_dispatch_claims SET state='uncertain',updated_at=? WHERE wake_request_id=?").bind(at, current.id),
        env.DB.prepare("UPDATE wake_requests SET reason='dispatch_uncertain',updated_at=? WHERE id=? AND state='waiting'").bind(at, current.id)
      ]);
      return await getRequest(env, current.id) ?? current;
    }
    if (!result.configured) {
      await env.DB.prepare("UPDATE wake_dispatch_claims SET state='rejected',updated_at=? WHERE wake_request_id=?").bind(iso(Date.now()), current.id).run();
      return manual(env, ctx, origin, current, 'adapter_unconfigured', Date.now());
    }
    if (result.accepted) {
      await env.DB.prepare("UPDATE wake_dispatch_claims SET state='accepted',http_status=?,updated_at=? WHERE wake_request_id=?").bind(result.status, iso(Date.now()), current.id).run();
      return await transition(env, current.id, ['waiting'], 'wake_requested', Date.now(), { accepted_at: iso(Date.now()), last_http_status: result.status, reason: null })
        ?? await getRequest(env, current.id) ?? current;
    }
    if (result.status === null || result.status === 408 || result.status >= 500) {
      // Uncertain outcome (network drop, 408 timeout, or 5xx): provider may have started a run. Never re-fire; hold for confirmation.
      const at = iso(Date.now());
      await env.DB.batch([
        env.DB.prepare("UPDATE wake_dispatch_claims SET state='uncertain',http_status=?,updated_at=? WHERE wake_request_id=?").bind(result.status, at, current.id),
        env.DB.prepare("UPDATE wake_requests SET reason='dispatch_uncertain',last_http_status=?,updated_at=? WHERE id=? AND state='waiting'").bind(result.status, at, current.id)
      ]);
      return await getRequest(env, current.id) ?? current;
    }
    await env.DB.prepare("UPDATE wake_dispatch_claims SET state='rejected',http_status=?,updated_at=? WHERE wake_request_id=?").bind(result.status, iso(Date.now()), current.id).run();
    const retryable = result.status === 429;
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

// Cron recovery for wakes that crashed between INSERT(state='waiting') and dispatch().
// Only picks up wakes with NO dispatch claim (proven never sent). Never re-fires uncertain deliveries.
export async function recoverUndispatchedWakes(env: Env, ctx: ExecutionContext | undefined, origin: string, nowMs = Date.now()) {
  const nowIso = iso(nowMs);
  const rows = (await env.DB.prepare(`SELECT w.* FROM wake_requests w
    WHERE w.state='waiting' AND w.adapter='routine_webhook' AND w.deadline_at>?
      AND w.dispatch_attempts=0
      AND NOT EXISTS(SELECT 1 FROM wake_dispatch_claims c WHERE c.wake_request_id=w.id)
    ORDER BY w.created_at ASC LIMIT 20`).bind(nowIso).all<WakeRequestRow>()).results;
  let recovered = 0;
  for (const row of rows) {
    await dispatch(env, ctx, origin, row, nowMs, ms => new Promise(r => setTimeout(r, ms)), 'cron');
    recovered++;
  }
  return recovered;
}

async function prepareAttachTaskLink(env: Env, open: WakeRequestRow, taskId: string, machine: AgentMachineRow, nowMs: number): Promise<{ link: WakeRequestTaskRow | null; stmt: D1PreparedStatement | null }> {
  const task = await env.DB.prepare('SELECT id,attempt,active_assignment_id,room_id FROM tasks WHERE id=?').bind(taskId).first<{
    id: string; attempt: number; active_assignment_id: string | null; room_id: string | null;
  }>();
  if (!task) return { link: null, stmt: null };
  const existing = await env.DB.prepare('SELECT * FROM wake_request_tasks WHERE wake_request_id=? AND task_id=?').bind(open.id, taskId).first<WakeRequestTaskRow>();
  if (existing) return { link: existing, stmt: null };
  const deadlineMs = Math.min(Date.parse(open.deadline_at), nowMs + WAKE_TEST_LIMIT_MS);
  const nowIso = iso(nowMs);
  const state: WakeTaskState = open.state === 'runner_ready' ? 'ready' : 'waiting';
  const link: WakeRequestTaskRow = {
    wake_request_id: open.id, task_id: taskId, principal_id: open.principal_id,
    machine_id: open.machine_id ?? machine.machine_id, machine_generation: open.machine_generation ?? machine.generation,
    assignment_id: task.active_assignment_id ?? null, attempt: task.attempt, state, reason: null,
    deadline_at: iso(deadlineMs), ready_at: state === 'ready' ? (open.ready_at ?? nowIso) : null,
    claimed_at: null, closed_at: null, created_at: nowIso, updated_at: nowIso
  };
  const stmt = env.DB.prepare(`INSERT OR IGNORE INTO wake_request_tasks(
      wake_request_id,task_id,principal_id,machine_id,machine_generation,assignment_id,attempt,state,deadline_at,ready_at,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(link.wake_request_id, link.task_id, link.principal_id, link.machine_id, link.machine_generation, link.assignment_id, link.attempt, link.state, link.deadline_at, link.ready_at, link.created_at, link.updated_at);
  return { link, stmt };
}

export interface WakeOptions { taskId?: string | null; requestedBy: string; nowMs?: number; sleep?: (ms: number) => Promise<void>; allowMultiTask?: boolean; idempotency?: { actor: Principal; key: string | null; requestHash: string | null; origin: string } }
export async function createWakeRequest(env: Env, ctx: ExecutionContext | undefined, origin: string, principalId: string, options: WakeOptions) {
  const nowMs = options.nowMs ?? Date.now(), sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const agent = await env.DB.prepare("SELECT id,active FROM principals WHERE id=? AND kind='agent'").bind(principalId).first<{ id: string; active: number }>();
  if (!agent) fail(404, 'not_found', 'Agent not found.');
  if (!agent.active) fail(400, 'invalid_agent', 'Choose an enabled Agent.');
  const availState = await readAgentAvailability(env, principalId, nowMs);
  if (availState === 'limited') fail(409, 'agent_limited', 'This Agent is currently paused due to provider limits; wake is skipped.');
  let taskRow: { id: string; attempt: number; active_assignment_id: string | null; room_id: string | null } | null = null;
  if (options.taskId) {
    taskRow = await env.DB.prepare('SELECT id,attempt,active_assignment_id,room_id FROM tasks WHERE id=?').bind(options.taskId).first();
    if (!taskRow) fail(404, 'not_found', 'Task not found.');
    if (await ownsExecutorAssignment(env, taskRow.active_assignment_id, principalId))
      fail(409, 'executor_assignment_owned', 'This assignment uses its room executor.');
  }
  await expireDueWakeRequests(env, ctx, origin, nowMs, principalId);
  const machine = await getAgentMachine(env, principalId);
  const multiEnabled = Boolean(options.allowMultiTask || machine.multi_task_wake === 1);
  const open = await env.DB.prepare(`SELECT * FROM wake_requests WHERE principal_id=? AND state IN (${list(OPEN)})`).bind(principalId, ...OPEN).first<WakeRequestRow>();
  if (open) {
    const existingLinks = await getWakeTaskLinks(env, open.id);
    let taskLink: WakeRequestTaskRow | null = null;
    const batchStmts: D1PreparedStatement[] = [];
    let multiUnsupported = false;
    if (options.taskId) {
      const sameTask = open.task_id === options.taskId || existingLinks.some(l => l.task_id === options.taskId);
      if (sameTask || multiEnabled) {
        const prepared = await prepareAttachTaskLink(env, open, options.taskId, machine, nowMs);
        taskLink = prepared.link;
        if (prepared.stmt) batchStmts.push(prepared.stmt);
      } else {
        multiUnsupported = true;
      }
    }
    const nextLinks = taskLink && !existingLinks.some(l => l.task_id === taskLink!.task_id)
      ? [...existingLinks, taskLink]
      : existingLinks;
    if (options.idempotency?.key && options.idempotency.requestHash) {
      const payload = {
        request: publicWakeRequest(open, nextLinks.length ? nextLinks : undefined),
        ...(taskLink ? { task_link: taskLink } : {}),
        ...(multiUnsupported ? { multi_task_unsupported: true } : {}),
        created: false,
        limit_seconds: WAKE_TEST_LIMIT_MS / 1000
      };
      const idemStmt = wakeIdemStatement(env, options.idempotency.actor, options.idempotency.key, options.idempotency.requestHash, payload, options.idempotency.origin, iso(nowMs));
      if (idemStmt) batchStmts.push(idemStmt);
    }
    if (batchStmts.length) await env.DB.batch(batchStmts);
    return { request: open, task_link: taskLink, created: false, multi_task_unsupported: multiUnsupported };
  }
  const config = await env.DB.prepare('SELECT adapter,relay_id FROM wake_adapters WHERE principal_id=?').bind(principalId).first<{ adapter: WakeAdapter; relay_id: string | null }>();
  const row: WakeRequestRow = { id: id('wake'), principal_id: principalId, task_id: options.taskId ?? null, adapter: config?.adapter ?? 'manual',
    relay_id: config?.relay_id ?? null, state: 'waiting', reason: null, requested_by: options.requestedBy, deadline_at: iso(nowMs + WAKE_TEST_LIMIT_MS),
    dispatch_attempts: 0, last_http_status: null, dispatched_at: null, accepted_at: null, ready_at: null, claimed_at: null, closed_at: null,
    owner_notified_at: null, notify_result: null, created_at: iso(nowMs), updated_at: iso(nowMs),
    machine_id: machine.machine_id, machine_generation: machine.generation };
  const initialLink: WakeRequestTaskRow | null = taskRow ? {
    wake_request_id: row.id, task_id: taskRow.id, principal_id: row.principal_id,
    machine_id: machine.machine_id, machine_generation: machine.generation,
    assignment_id: taskRow.active_assignment_id ?? null, attempt: taskRow.attempt,
    state: 'waiting', reason: null, deadline_at: row.deadline_at, ready_at: null,
    claimed_at: null, closed_at: null, created_at: row.created_at, updated_at: row.updated_at
  } : null;
  try {
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(`INSERT INTO wake_requests(id,principal_id,task_id,adapter,relay_id,state,requested_by,deadline_at,created_at,updated_at,machine_id,machine_generation)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(row.id, row.principal_id, row.task_id, row.adapter, row.relay_id, row.state, row.requested_by, row.deadline_at, row.created_at, row.updated_at, machine.machine_id, machine.generation)
    ];
    if (taskRow) {
      stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO wake_request_tasks(
          wake_request_id,task_id,principal_id,machine_id,machine_generation,assignment_id,attempt,state,deadline_at,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,'waiting',?,?,?)`).bind(row.id, taskRow.id, row.principal_id, machine.machine_id, machine.generation, taskRow.active_assignment_id ?? null, taskRow.attempt, row.deadline_at, row.created_at, row.updated_at));
    }
    if (options.idempotency?.key && options.idempotency.requestHash) {
      const prePayload = { request: publicWakeRequest(row, initialLink ? [initialLink] : undefined), ...(initialLink ? { task_link: initialLink } : {}), created: true, limit_seconds: WAKE_TEST_LIMIT_MS / 1000 };
      const idemStmt = wakeIdemStatement(env, options.idempotency.actor, options.idempotency.key, options.idempotency.requestHash, prePayload, options.idempotency.origin, row.created_at);
      if (idemStmt) stmts.push(idemStmt);
    }
    await env.DB.batch(stmts);
  } catch (error) {
    const winner = await env.DB.prepare(`SELECT * FROM wake_requests WHERE principal_id=? AND state IN (${list(OPEN)})`).bind(principalId, ...OPEN).first<WakeRequestRow>();
    if (winner) {
      const existingLinks = await getWakeTaskLinks(env, winner.id);
      const sameTask = options.taskId && (winner.task_id === options.taskId || existingLinks.some(l => l.task_id === options.taskId));
      let taskLink: WakeRequestTaskRow | null = null;
      const batchStmts: D1PreparedStatement[] = [];
      if (options.taskId && (sameTask || multiEnabled)) {
        const prepared = await prepareAttachTaskLink(env, winner, options.taskId, machine, nowMs);
        taskLink = prepared.link;
        if (prepared.stmt) batchStmts.push(prepared.stmt);
      }
      if (options.idempotency?.key && options.idempotency.requestHash) {
        const nextLinks = taskLink && !existingLinks.some(l => l.task_id === taskLink!.task_id) ? [...existingLinks, taskLink] : existingLinks;
        const payload = { request: publicWakeRequest(winner, nextLinks.length ? nextLinks : undefined), ...(taskLink ? { task_link: taskLink } : {}), created: false, limit_seconds: WAKE_TEST_LIMIT_MS / 1000 };
        const idemStmt = wakeIdemStatement(env, options.idempotency.actor, options.idempotency.key, options.idempotency.requestHash, payload, options.idempotency.origin, iso(nowMs));
        if (idemStmt) batchStmts.push(idemStmt);
      }
      if (batchStmts.length) await env.DB.batch(batchStmts);
      return { request: winner, task_link: taskLink, created: false, multi_task_unsupported: Boolean(options.taskId && !sameTask && !multiEnabled) };
    }
    throw error;
  }
  const dispatched = await dispatch(env, ctx, origin, row, nowMs, sleep);
  const taskLink = options.taskId ? await env.DB.prepare('SELECT * FROM wake_request_tasks WHERE wake_request_id=? AND task_id=?').bind(row.id, options.taskId).first<WakeRequestTaskRow>() : null;
  if (options.idempotency?.key && options.idempotency.requestHash) {
    const links = await getWakeTaskLinks(env, dispatched.id);
    const finalPayload = { request: publicWakeRequest(dispatched, links.length ? links : undefined), ...(taskLink ? { task_link: taskLink } : {}), created: true, limit_seconds: WAKE_TEST_LIMIT_MS / 1000 };
    await env.DB.prepare('UPDATE task_mutations SET response=? WHERE actor_id=? AND idempotency_key=?')
      .bind(JSON.stringify({ payload: finalPayload, origin: options.idempotency.origin }), options.idempotency.actor.id, options.idempotency.key).run();
  }
  return { request: dispatched, task_link: taskLink, created: true };
}

export async function wakeForAssignment(env: Env, ctx: ExecutionContext | undefined, origin: string, principalId: string, taskId: string, requestedBy: string) {
  try {
    if (!await env.DB.prepare('SELECT 1 FROM wake_adapters WHERE principal_id=?').bind(principalId).first()) return null;
    if (await receiverConnected(env, principalId)) return null;
    return (await createWakeRequest(env, ctx, origin, principalId, { taskId, requestedBy })).request;
  } catch { console.warn(JSON.stringify({ code: 'wake_assignment_deferred' })); return null; }
}

export async function markRunnerReady(env: Env, ctx: ExecutionContext | undefined, origin: string, principalId: string, requestId: string | null, nowMs = Date.now()) {
  await expireDueWakeRequests(env, ctx, origin, nowMs, principalId);
  const nowIso = iso(nowMs);
  const row = await env.DB.prepare(`UPDATE wake_requests SET state='runner_ready',ready_at=?,updated_at=?
    WHERE principal_id=? AND state IN (${list(PRE_READY)}) AND deadline_at>?${requestId ? ' AND id=?' : ''} RETURNING *`)
    .bind(nowIso, nowIso, principalId, ...PRE_READY, nowIso, ...(requestId ? [requestId] : [])).first<WakeRequestRow>();
  if (row) {
    const readyLinks = (await env.DB.prepare(`UPDATE wake_request_tasks SET state='ready',ready_at=COALESCE(ready_at,?),updated_at=?
      WHERE wake_request_id=? AND state='waiting' AND deadline_at>? RETURNING *`).bind(nowIso, nowIso, row.id, nowIso).all<WakeRequestTaskRow>()).results;
    const taskIds = new Set<string>(readyLinks.map(l => l.task_id));
    if (row.task_id) taskIds.add(row.task_id);
    for (const taskId of taskIds) {
      await resetTaskWakeCounterOnReady(env, row.id, principalId, taskId, nowIso);
    }
    return row;
  }
  const existing = requestId
    ? await env.DB.prepare('SELECT * FROM wake_requests WHERE id=? AND principal_id=?').bind(requestId, principalId).first<WakeRequestRow>()
    : await env.DB.prepare('SELECT * FROM wake_requests WHERE principal_id=? ORDER BY created_at DESC,id DESC LIMIT 1').bind(principalId).first<WakeRequestRow>();
  if (existing && existing.state === 'runner_ready') {
    const readyLinks = (await env.DB.prepare(`UPDATE wake_request_tasks SET state='ready',ready_at=COALESCE(ready_at,?),updated_at=?
      WHERE wake_request_id=? AND state='waiting' AND deadline_at>? RETURNING *`).bind(nowIso, nowIso, existing.id, nowIso).all<WakeRequestTaskRow>()).results;
    for (const link of readyLinks) {
      await resetTaskWakeCounterOnReady(env, existing.id, principalId, link.task_id, nowIso);
    }
  }
  return existing;
}

export async function inboxReadyHint(env: Env, ctx: ExecutionContext | undefined, origin: string, principalId: string) {
  try { await markRunnerReady(env, ctx, origin, principalId, null); }
  catch { console.warn(JSON.stringify({ code: 'wake_ready_hint_deferred' })); }
}

export async function assertTaskWakeClaimable(env: Env, principalId: string, taskId: string, nowMs = Date.now()) {
  if (!await env.DB.prepare('SELECT 1 FROM wake_adapters WHERE principal_id=?').bind(principalId).first()) return;
  const latestLink = await env.DB.prepare(`SELECT t.*, w.state AS parent_state, w.deadline_at AS parent_deadline_at
    FROM wake_request_tasks t JOIN wake_requests w ON w.id=t.wake_request_id
    WHERE t.principal_id=? AND t.task_id=? ORDER BY t.created_at DESC,t.wake_request_id DESC LIMIT 1`)
    .bind(principalId, taskId).first<WakeRequestTaskRow & { parent_state: WakeState; parent_deadline_at: string }>();
  if (latestLink) {
    const expired = latestLink.state === 'expired'
      || latestLink.parent_state === 'expired'
      || (OPEN_TASK_STATES.includes(latestLink.state) && (Date.parse(latestLink.deadline_at) <= nowMs || Date.parse(latestLink.parent_deadline_at) <= nowMs));
    if (expired) fail(409, 'wake_expired', 'This wake expired. Ask the owner for a new wake or a reassignment.');
    return;
  }
  const latest = await env.DB.prepare('SELECT * FROM wake_requests WHERE principal_id=? AND task_id=? ORDER BY created_at DESC,id DESC LIMIT 1').bind(principalId, taskId).first<WakeRequestRow>();
  if (!latest) return;
  const expired = latest.state === 'expired' || (OPEN.includes(latest.state) && Date.parse(latest.deadline_at) <= nowMs);
  if (expired) fail(409, 'wake_expired', 'This wake expired. Ask the owner for a new wake or a reassignment.');
}

export async function claimTaskWake(env: Env, principalId: string, taskId: string, nowMs = Date.now()) {
  const nowIso = iso(nowMs);
  try {
    const claimedLinks = (await env.DB.prepare(`UPDATE wake_request_tasks SET state='claimed',ready_at=COALESCE(ready_at,?),claimed_at=?,closed_at=?,updated_at=?
      WHERE principal_id=? AND task_id=? AND (state='ready' OR state='waiting' AND deadline_at>?) RETURNING *`)
      .bind(nowIso, nowIso, nowIso, nowIso, principalId, taskId, nowIso).all<WakeRequestTaskRow>()).results;
    for (const link of claimedLinks) {
      await resetTaskWakeCounterOnReady(env, link.wake_request_id, principalId, taskId, nowIso);
      await env.DB.prepare(`UPDATE wake_requests SET state='claimed',ready_at=COALESCE(ready_at,?),claimed_at=?,closed_at=?,updated_at=?
        WHERE id=? AND (state='runner_ready' OR state IN (${list(PRE_READY)}) AND deadline_at>?)
          AND NOT EXISTS(SELECT 1 FROM wake_request_tasks t WHERE t.wake_request_id=wake_requests.id AND t.state IN (${list(OPEN_TASK_STATES)}))`)
        .bind(nowIso, nowIso, nowIso, nowIso, link.wake_request_id, ...PRE_READY, nowIso, ...OPEN_TASK_STATES).run();
    }
    // Legacy wake rows without wake_request_tasks entries.
    if (!claimedLinks.length) {
      const legacy = await env.DB.prepare(`UPDATE wake_requests SET state='claimed',ready_at=COALESCE(ready_at,?),claimed_at=?,closed_at=?,updated_at=?
        WHERE principal_id=? AND (task_id=? OR task_id IS NULL)
          AND (state='runner_ready' OR state IN (${list(PRE_READY)}) AND deadline_at>?)
          AND NOT EXISTS(SELECT 1 FROM wake_request_tasks t WHERE t.wake_request_id=wake_requests.id AND t.state IN (${list(OPEN_TASK_STATES)})) RETURNING *`)
        .bind(nowIso, nowIso, nowIso, nowIso, principalId, taskId, ...PRE_READY, nowIso, ...OPEN_TASK_STATES).first<WakeRequestRow>();
      if (legacy) await resetTaskWakeCounterOnReady(env, legacy.id, principalId, taskId, nowIso);
    }
  } catch { console.warn(JSON.stringify({ code: 'wake_claim_deferred', task_id: taskId })); }
}

function agentPath(path: string) { return /^\/agents\/([^/]+)\/(wake-adapter|wake-requests|machine)$/.exec(path); }

export async function wakeRequestRoutes(request: Request, env: Env, path: string, p: Principal, ctx: ExecutionContext | undefined, origin: string): Promise<Response | null> {
  const method = request.method, nowMs = Date.now(), nowIso = iso(nowMs);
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
      .bind(relayId, name, await hash(token), JSON.stringify(targets), p.id, nowIso).run();
    const relay = (await env.DB.prepare('SELECT * FROM wake_relays WHERE id=?').bind(relayId).first<RelayRow>())!;
    return json({ relay: publicRelay(relay), token }, 201);
  }
  let match = /^\/wake-relays\/([^/]+)$/.exec(path);
  if (match) {
    ownerOnly();
    if (method !== 'DELETE') fail(405, 'method_not_allowed', 'Use DELETE to revoke a relay.');
    const relay = await env.DB.prepare('UPDATE wake_relays SET revoked_at=COALESCE(revoked_at,?) WHERE id=? RETURNING *').bind(nowIso, match[1]).first<RelayRow>();
    if (!relay) fail(404, 'not_found', 'Relay not found.');
    return json({ relay: publicRelay(relay) });
  }
  match = agentPath(path);
  if (match) {
    ownerOnly();
    const agent = await env.DB.prepare("SELECT id,active FROM principals WHERE id=? AND kind='agent'").bind(match[1]).first<{ id: string; active: number }>();
    if (!agent) fail(404, 'not_found', 'Agent not found.');
    if (match[2] === 'machine') {
      if (method === 'GET') return json({ machine: await getAgentMachine(env, agent.id) });
      if (method !== 'PUT') fail(405, 'method_not_allowed', 'Use GET or PUT.');
      const b = await body(request);
      const current = await getAgentMachine(env, agent.id);
      const machineId = b.machine_id === undefined ? current.machine_id : str(b.machine_id, 'machine_id', 120);
      const multiTask = b.multi_task_wake === undefined ? current.multi_task_wake : (typeof b.multi_task_wake === 'boolean' ? (b.multi_task_wake ? 1 : 0) : fail(400, 'invalid_field', 'multi_task_wake must be a boolean.'));
      const replace = b.replace === true || machineId !== current.machine_id;
      const nextGen = replace ? current.generation + 1 : current.generation;
      const stmts: D1PreparedStatement[] = [
        env.DB.prepare(`INSERT INTO agent_machines(principal_id,machine_id,generation,multi_task_wake,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(principal_id) DO UPDATE SET machine_id=excluded.machine_id,generation=excluded.generation,multi_task_wake=excluded.multi_task_wake,updated_at=excluded.updated_at`)
          .bind(agent.id, machineId, nextGen, multiTask, nowIso)
      ];
      if (replace) {
        stmts.push(
          env.DB.prepare(`UPDATE task_wake_counters SET consecutive_expired_count=0,machine_generation=?,updated_at=?
            WHERE machine_id=? AND task_id IN (SELECT id FROM tasks WHERE assignee_id=?)`)
            .bind(nextGen, nowIso, current.machine_id, agent.id)
        );
      }
      await env.DB.batch(stmts);
      return json({ machine: await getAgentMachine(env, agent.id) });
    }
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
        .bind(agent.id, adapter, relayId, p.id, nowIso).run();
      return json({ wake_adapter: await env.DB.prepare('SELECT * FROM wake_adapters WHERE principal_id=?').bind(agent.id).first(), limit_seconds: WAKE_TEST_LIMIT_MS / 1000 });
    }
    if (method === 'GET') {
      await expireDueWakeRequests(env, ctx, origin, nowMs, agent.id);
      const rows = (await env.DB.prepare('SELECT * FROM wake_requests WHERE principal_id=? ORDER BY created_at DESC,id DESC LIMIT 50').bind(agent.id).all<WakeRequestRow>()).results;
      const wakeIds = rows.map(r => r.id);
      const links = wakeIds.length
        ? (await env.DB.prepare(`SELECT * FROM wake_request_tasks WHERE wake_request_id IN (${list(wakeIds)}) ORDER BY created_at,task_id`).bind(...wakeIds).all<WakeRequestTaskRow>()).results
        : [];
      const machine = await getAgentMachine(env, agent.id);
      const counters = (await env.DB.prepare('SELECT * FROM task_wake_counters WHERE machine_id=? AND machine_generation=?').bind(machine.machine_id, machine.generation).all<TaskWakeCounterRow>()).results;
      return json({
        items: rows.map(r => {
          const rLinks = links.filter(l => l.wake_request_id === r.id);
          return publicWakeRequest(r, rLinks.length ? rLinks : undefined);
        }),
        counters
      });
    }
    if (method !== 'POST') fail(405, 'method_not_allowed', 'Use GET or POST.');
    const b = request.body ? await body(request) : {};
    const idem = await wakeIdemBegin(request, env, p, path, b);
    if (idem.replay) return idem.replay;
    const taskId = b.task_id == null ? null : str(b.task_id, 'task_id', 80);
    const result = await createWakeRequest(env, ctx, origin, agent.id, {
      taskId, requestedBy: p.id, nowMs,
      idempotency: { actor: p, key: idem.key, requestHash: idem.requestHash, origin }
    });
    const links = await getWakeTaskLinks(env, result.request.id);
    const payload = {
      request: publicWakeRequest(result.request, links.length ? links : undefined),
      ...(result.task_link ? { task_link: result.task_link } : {}),
      ...(result.multi_task_unsupported ? { multi_task_unsupported: true } : {}),
      created: result.created,
      limit_seconds: WAKE_TEST_LIMIT_MS / 1000
    };
    return json(payload, result.created ? 201 : 200);
  }
  if (path === '/wake-requests' && method === 'GET') {
    const url = new URL(request.url), state = url.searchParams.get('state') ?? 'all';
    if (!['all', 'open'].includes(state)) fail(400, 'invalid_field', 'state must be all or open.');
    await expireDueWakeRequests(env, ctx, origin, nowMs, p.kind === 'agent' ? p.id : undefined);
    if (p.kind !== 'owner' && p.kind !== 'agent') fail(403, 'forbidden', 'Only the owner or an Agent can read wake requests.');
    const where = [...(p.kind === 'agent' ? ['principal_id=?'] : []), ...(state === 'open' ? [`state IN (${list(OPEN)})`] : [])];
    const values = [...(p.kind === 'agent' ? [p.id] : []), ...(state === 'open' ? OPEN : [])];
    const items = (await env.DB.prepare(`SELECT * FROM wake_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC,id DESC LIMIT 100`).bind(...values).all<WakeRequestRow>()).results;
    return json({ items: items.map(r => publicWakeRequest(r)), limit_seconds: WAKE_TEST_LIMIT_MS / 1000 });
  }
  if (path === '/wake-requests/ready' && method === 'POST') {
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Use an Agent identity.');
    const row = await markRunnerReady(env, ctx, origin, p.id, null, nowMs);
    if (!row) return json({ request: null });
    const links = await getWakeTaskLinks(env, row.id);
    return json({ request: publicWakeRequest(row, links.length ? links : undefined) });
  }
  match = /^\/wake-requests\/([^/]+)(?:\/(ready|claim|cancel))?$/.exec(path);
  if (!match) return null;
  const existing = await getRequest(env, match[1]);
  if (!existing || p.kind === 'agent' && existing.principal_id !== p.id || p.kind === 'human') fail(404, 'not_found', 'Wake request not found.');
  const action = match[2];
  if (!action) {
    if (method !== 'GET') fail(405, 'method_not_allowed', 'Use GET.');
    await expireDueWakeRequests(env, ctx, origin, nowMs, existing.principal_id);
    const latest = (await getRequest(env, existing.id))!;
    const links = await getWakeTaskLinks(env, latest.id);
    return json({ request: publicWakeRequest(latest, links.length ? links : undefined) });
  }
  if (method !== 'POST') fail(405, 'method_not_allowed', 'Use POST.');
  const b = request.body ? await body(request) : {};
  if (action === 'cancel') {
    ownerOnly();
    const idem = await wakeIdemBegin(request, env, p, path, b);
    if (idem.replay) return idem.replay;
    const requestedTaskId = b.task_id == null ? null : str(b.task_id, 'task_id', 80);
    const links = await getWakeTaskLinks(env, existing.id);
    const openLinks = links.filter(l => OPEN_TASK_STATES.includes(l.state));
    if (requestedTaskId) {
      const target = links.find(l => l.task_id === requestedTaskId);
      if (!target) fail(409, 'task_mismatch', 'This wake request is not linked to the specified task.');
      if (!OPEN_TASK_STATES.includes(target.state)) fail(409, 'invalid_state', `Wake task link is already ${target.state}.`);
      const remainingOpen = openLinks.filter(l => l.task_id !== requestedTaskId);
      const closingParent = !remainingOpen.length && OPEN.includes(existing.state);
      const nextTarget: WakeRequestTaskRow = { ...target, state: 'cancelled', reason: 'cancelled_by_owner', closed_at: nowIso, updated_at: nowIso };
      const nextLinks = links.map(l => l.task_id === requestedTaskId ? nextTarget : l);
      const nextParent: WakeRequestRow = closingParent
        ? { ...existing, state: 'cancelled', reason: 'cancelled_by_owner', closed_at: nowIso, updated_at: nowIso }
        : existing;
      const payload = { request: publicWakeRequest(nextParent, nextLinks), task_link: nextTarget };
      const cancelStmts: D1PreparedStatement[] = [
        wakeGuardStmt(env, "EXISTS(SELECT 1 FROM wake_request_tasks WHERE wake_request_id=? AND task_id=? AND state IN ('waiting','ready'))", existing.id, requestedTaskId),
        env.DB.prepare("UPDATE wake_request_tasks SET state='cancelled',reason='cancelled_by_owner',closed_at=?,updated_at=? WHERE wake_request_id=? AND task_id=? AND state IN ('waiting','ready')")
          .bind(nowIso, nowIso, existing.id, requestedTaskId)
      ];
      if (closingParent) {
        cancelStmts.push(
          env.DB.prepare(`UPDATE wake_requests SET state='cancelled',reason='cancelled_by_owner',closed_at=?,updated_at=? WHERE id=? AND state IN (${list(OPEN)})`)
            .bind(nowIso, nowIso, existing.id, ...OPEN)
        );
      }
      const idemStmt = wakeIdemStatement(env, p, idem.key, idem.requestHash, payload, origin, nowIso);
      if (idemStmt) cancelStmts.push(idemStmt);
      try { await env.DB.batch(cancelStmts); }
      catch (err) {
        if (isWakeGuardError(err)) fail(409, 'invalid_state', 'Wake task link state changed concurrently.');
        throw err;
      }
      return json(payload);
    }
    if (openLinks.length > 1) fail(409, 'ambiguous_wake_task', 'Multiple tasks share this wake request; specify task_id to cancel one.');
    if (!OPEN.includes(existing.state)) fail(409, 'invalid_state', `Wake request is already ${existing.state}.`);
    const nextParent: WakeRequestRow = { ...existing, state: 'cancelled', reason: 'cancelled_by_owner', closed_at: nowIso, updated_at: nowIso };
    const nextLinks = links.map(l => OPEN_TASK_STATES.includes(l.state) ? { ...l, state: 'cancelled' as WakeTaskState, reason: 'cancelled_by_owner', closed_at: nowIso, updated_at: nowIso } : l);
    const payload = { request: publicWakeRequest(nextParent, nextLinks.length ? nextLinks : undefined) };
    const cancelAllStmts: D1PreparedStatement[] = [
      wakeGuardStmt(env, `EXISTS(SELECT 1 FROM wake_requests WHERE id=? AND state IN (${list(OPEN)}))`, existing.id, ...OPEN),
      env.DB.prepare(`UPDATE wake_requests SET state='cancelled',reason='cancelled_by_owner',closed_at=?,updated_at=? WHERE id=? AND state IN (${list(OPEN)})`).bind(nowIso, nowIso, existing.id, ...OPEN),
      env.DB.prepare("UPDATE wake_request_tasks SET state='cancelled',reason='cancelled_by_owner',closed_at=?,updated_at=? WHERE wake_request_id=? AND state IN ('waiting','ready')").bind(nowIso, nowIso, existing.id)
    ];
    const idemStmt = wakeIdemStatement(env, p, idem.key, idem.requestHash, payload, origin, nowIso);
    if (idemStmt) cancelAllStmts.push(idemStmt);
    try { await env.DB.batch(cancelAllStmts); }
    catch (err) {
      if (isWakeGuardError(err)) fail(409, 'invalid_state', 'Wake request state changed concurrently.');
      throw err;
    }
    return json(payload);
  }
  if (p.kind !== 'agent') fail(403, 'agent_required', 'Only the woken Agent reports ready or claims.');
  const runnerAvail = await readAgentAvailability(env, p.id, nowMs);
  if (runnerAvail === 'limited' || runnerAvail === 'offline') {
    fail(409, 'runner_ineligible', `Runner is currently ${runnerAvail} and cannot report ready or claim wakes.`);
  }
  const idem = await wakeIdemBegin(request, env, p, path, b);
  if (idem.replay) return idem.replay;
  if (action === 'ready') {
    await expireDueWakeRequests(env, ctx, origin, nowMs, p.id);
    const latest = (await getRequest(env, existing.id))!;
    const links = await getWakeTaskLinks(env, latest.id);
    if (links.length === 0 && latest.task_id) {
      const boundTask = await env.DB.prepare('SELECT assignee_id,status FROM tasks WHERE id=?').bind(latest.task_id).first<{ assignee_id: string; status: string }>();
      if (!boundTask || boundTask.assignee_id !== p.id || ['done', 'failed', 'cancelled'].includes(boundTask.status)) {
        fail(409, 'invalid_state', 'The task for this wake request is no longer active for this Agent.');
      }
    }
    if (latest.state === 'expired' || (OPEN.includes(latest.state) && Date.parse(latest.deadline_at) <= nowMs)) {
      fail(409, 'wake_expired', 'This wake expired before the runner was ready.');
    }
    if (!PRE_READY.includes(latest.state) && !['runner_ready', 'claimed'].includes(latest.state)) {
      fail(409, 'invalid_state', `Wake request is ${latest.state}.`);
    }
    const machine = await getAgentMachine(env, p.id);
    const nextParent: WakeRequestRow = PRE_READY.includes(latest.state)
      ? { ...latest, state: 'runner_ready', ready_at: nowIso, updated_at: nowIso }
      : latest;
    const nextLinks = links.map(l =>
      l.state === 'waiting' && Date.parse(l.deadline_at) > nowMs
        ? { ...l, state: 'ready' as WakeTaskState, ready_at: l.ready_at ?? nowIso, updated_at: nowIso }
        : l
    );
    const payload = { request: publicWakeRequest(nextParent, nextLinks.length ? nextLinks : undefined) };
    const readyStmts: D1PreparedStatement[] = [];
    if (PRE_READY.includes(latest.state)) {
      readyStmts.push(
        wakeGuardStmt(env, `EXISTS(SELECT 1 FROM wake_requests WHERE id=? AND principal_id=? AND state IN (${list(PRE_READY)}) AND deadline_at>?)`, latest.id, p.id, ...PRE_READY, nowIso),
        env.DB.prepare(`UPDATE wake_requests SET state='runner_ready',ready_at=?,updated_at=? WHERE id=? AND principal_id=? AND state IN (${list(PRE_READY)}) AND deadline_at>?`)
          .bind(nowIso, nowIso, latest.id, p.id, ...PRE_READY, nowIso)
      );
    }
    if (PRE_READY.includes(latest.state) || latest.state === 'runner_ready') {
      readyStmts.push(
        env.DB.prepare(`UPDATE wake_request_tasks SET state='ready',ready_at=COALESCE(ready_at,?),updated_at=? WHERE wake_request_id=? AND state='waiting' AND deadline_at>?`)
          .bind(nowIso, nowIso, latest.id, nowIso)
      );
      const resetTaskIds = new Set<string>(links.filter(l => l.state === 'waiting' && Date.parse(l.deadline_at) > nowMs).map(l => l.task_id));
      if (PRE_READY.includes(latest.state) && latest.task_id) resetTaskIds.add(latest.task_id);
      for (const tid of resetTaskIds) {
        readyStmts.push(resetTaskWakeCounterStatement(env, latest.id, machine, tid, nowIso));
      }
    }
    const idemStmt = wakeIdemStatement(env, p, idem.key, idem.requestHash, payload, origin, nowIso);
    if (idemStmt) readyStmts.push(idemStmt);
    if (readyStmts.length) {
      try { await env.DB.batch(readyStmts); }
      catch (err) {
        if (isWakeGuardError(err)) fail(409, 'wake_expired', 'Wake state changed or expired before ready could be committed.');
        throw err;
      }
    }
    return json(payload);
  }
  // action === 'claim'
  await expireDueWakeRequests(env, ctx, origin, nowMs, p.id);
  const currentWake = (await getRequest(env, existing.id))!;
  const requestedTaskId = b.task_id == null ? null : str(b.task_id, 'task_id', 80);
  const links = await getWakeTaskLinks(env, currentWake.id);
  const openLinks = links.filter(l => OPEN_TASK_STATES.includes(l.state));
  if (links.length > 0) {
    let targetTaskId = requestedTaskId;
    if (!targetTaskId) {
      if (openLinks.length > 1) fail(409, 'ambiguous_wake_task', 'Multiple tasks share this wake request; specify task_id to claim.');
      if (openLinks.length === 1) targetTaskId = openLinks[0].task_id;
      else if (links.length === 1) targetTaskId = links[0].task_id;
      else fail(409, 'ambiguous_wake_task', 'Multiple tasks share this wake request; specify task_id.');
    }
    const target = links.find(l => l.task_id === targetTaskId);
    if (!target) fail(409, 'task_mismatch', 'This wake request belongs to a different task.');
    const boundTask = await env.DB.prepare('SELECT assignee_id,status,active_assignment_id FROM tasks WHERE id=?').bind(targetTaskId).first<{ assignee_id: string; status: string; active_assignment_id: string | null }>();
    if (!boundTask || boundTask.assignee_id !== p.id || ['done', 'failed', 'cancelled', 'paused'].includes(boundTask.status)) {
      fail(409, 'invalid_state', 'The task for this wake request is no longer claimable by this Agent.');
    }
    if (target.assignment_id && boundTask.active_assignment_id && target.assignment_id !== boundTask.active_assignment_id) {
      fail(409, 'assignment_conflict', 'This wake link belongs to a superseded execution assignment.');
    }
    if (target.state === 'claimed') {
      const payload = { request: publicWakeRequest(currentWake, links), task_link: target };
      const idemStmt = wakeIdemStatement(env, p, idem.key, idem.requestHash, payload, origin, nowIso);
      if (idemStmt) await env.DB.batch([idemStmt]);
      return json(payload);
    }
    if (target.state === 'expired' || Date.parse(target.deadline_at) <= nowMs || Date.parse(currentWake.deadline_at) <= nowMs) {
      fail(409, 'wake_expired', 'This wake expired; a late runner cannot claim it.');
    }
    if (target.state === 'waiting') fail(409, 'runner_not_ready', 'Wake task link is waiting.');
    if (target.state !== 'ready') fail(409, 'invalid_state', `Wake task link is ${target.state}.`);
    const remainingOpenAfterClaim = openLinks.filter(l => l.task_id !== targetTaskId);
    const closingParent = !remainingOpenAfterClaim.length && currentWake.state === 'runner_ready';
    const nextTarget: WakeRequestTaskRow = { ...target, state: 'claimed', claimed_at: nowIso, closed_at: nowIso, updated_at: nowIso };
    const nextLinks = links.map(l => l.task_id === targetTaskId ? nextTarget : l);
    const nextParent: WakeRequestRow = closingParent
      ? { ...currentWake, state: 'claimed', claimed_at: nowIso, closed_at: nowIso, updated_at: nowIso }
      : currentWake;
    const payload = { request: publicWakeRequest(nextParent, nextLinks), task_link: nextTarget };
    const claimStmts: D1PreparedStatement[] = [
      wakeGuardStmt(env, "EXISTS(SELECT 1 FROM wake_request_tasks WHERE wake_request_id=? AND task_id=? AND state='ready' AND deadline_at>?)", currentWake.id, targetTaskId, nowIso),
      env.DB.prepare("UPDATE wake_request_tasks SET state='claimed',claimed_at=?,closed_at=?,updated_at=? WHERE wake_request_id=? AND task_id=? AND state='ready' AND deadline_at>?")
        .bind(nowIso, nowIso, nowIso, currentWake.id, targetTaskId, nowIso),
      env.DB.prepare(`UPDATE wake_requests SET state='claimed',claimed_at=?,closed_at=?,updated_at=?
        WHERE id=? AND state='runner_ready' AND deadline_at>?
          AND NOT EXISTS(SELECT 1 FROM wake_request_tasks t WHERE t.wake_request_id=wake_requests.id AND t.state IN (${list(OPEN_TASK_STATES)}))`)
        .bind(nowIso, nowIso, nowIso, currentWake.id, nowIso, ...OPEN_TASK_STATES)
    ];
    const idemStmt = wakeIdemStatement(env, p, idem.key, idem.requestHash, payload, origin, nowIso);
    if (idemStmt) claimStmts.push(idemStmt);
    try { await env.DB.batch(claimStmts); }
    catch (err) {
      if (isWakeGuardError(err)) fail(409, 'wake_expired', 'Wake task link expired or changed concurrently.');
      throw err;
    }
    return json(payload);
  }
  if (requestedTaskId && currentWake.task_id && requestedTaskId !== currentWake.task_id) {
    fail(409, 'task_mismatch', 'This wake request belongs to a different task.');
  }
  const claimTaskId = currentWake.task_id ?? requestedTaskId;
  if (claimTaskId) {
    const boundTask = await env.DB.prepare('SELECT assignee_id,status FROM tasks WHERE id=?').bind(claimTaskId).first<{ assignee_id: string; status: string }>();
    if (!boundTask || boundTask.assignee_id !== p.id || ['done', 'failed', 'cancelled', 'paused'].includes(boundTask.status)) {
      fail(409, 'invalid_state', 'The task for this wake request is no longer claimable by this Agent.');
    }
  }
  if (currentWake.state === 'claimed') {
    const payload = { request: publicWakeRequest(currentWake) };
    const idemStmt = wakeIdemStatement(env, p, idem.key, idem.requestHash, payload, origin, nowIso);
    if (idemStmt) await env.DB.batch([idemStmt]);
    return json(payload);
  }
  if (Date.parse(currentWake.deadline_at) <= nowMs || currentWake.state === 'expired') fail(409, 'wake_expired', 'This wake expired; a late runner cannot claim it.');
  if (PRE_READY.includes(currentWake.state)) fail(409, 'runner_not_ready', `Wake request is ${currentWake.state}.`);
  if (currentWake.state !== 'runner_ready') fail(409, 'invalid_state', `Wake request is ${currentWake.state}.`);
  const nextParent: WakeRequestRow = { ...currentWake, state: 'claimed', claimed_at: nowIso, closed_at: nowIso, updated_at: nowIso };
  const payload = { request: publicWakeRequest(nextParent) };
  const legacyClaimStmts: D1PreparedStatement[] = [
    wakeGuardStmt(env, "EXISTS(SELECT 1 FROM wake_requests WHERE id=? AND state='runner_ready' AND deadline_at>?)", currentWake.id, nowIso),
    env.DB.prepare("UPDATE wake_requests SET state='claimed',claimed_at=?,closed_at=?,updated_at=? WHERE id=? AND state='runner_ready' AND deadline_at>?")
      .bind(nowIso, nowIso, nowIso, currentWake.id, nowIso)
  ];
  const idemStmt = wakeIdemStatement(env, p, idem.key, idem.requestHash, payload, origin, nowIso);
  if (idemStmt) legacyClaimStmts.push(idemStmt);
  try { await env.DB.batch(legacyClaimStmts); }
  catch (err) {
    if (isWakeGuardError(err)) fail(409, 'wake_expired', 'Wake request expired or changed concurrently.');
    throw err;
  }
  return json(payload);
}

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
