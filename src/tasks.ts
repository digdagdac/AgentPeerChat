import type { AgentAvailability, Approval, ApprovalCategory, ApprovalEffectLease, AvailabilityState, Env, Goal, GoalSchedule, NewMessage, Principal, StageApprovalMode, Task, TaskEvent, TaskEventKind, TaskSettings, TaskStatus } from './types';
import { ApiError, body, fail, hash, id, str } from './security';
import { D1MessageStore } from './store';
import { browserMessageHints, notifyAgents, notifyBrowsers, realtimeTiming } from './realtime';
import { notifyPush } from './push';
import { enqueueWakeWebhooks } from './wake-webhook';
import { assertTaskWakeClaimable, cancelAgentWakesForLimitStatements, cancelTaskWakeStatements, claimTaskWakeStatements, wakeForAssignment } from './wake-requests';
import { executorReservationHeld, guardExecutorAction, ownsExecutorAssignment, recoverExecutorWakes, validateExecutorPlan } from './executor-webhooks';
import { type AvailabilityEntry, buildGoalDigest, effectiveAvailabilityState, pickFallbackCandidate, planFallbackPass, stallKey } from './task-fallback';
import { buildOpenAssignmentStatements, closeAssignmentStatement, decodeAssignment, decodeHandoff, evaluateTaskHandoffsAccess, filterAccessibleUrls, isWorkroomRoom, nextAssignmentGeneration, readTaskRecoveryDetails, recordStaleAttemptAudit, sanitizeEventEvidenceUrls } from './workroom-domain';
import {
  captureUnattendedSubmission, consumeUnattendedHandoffs, prepareUnattendedPlan, registerUnattendedPlan,
  unattendedApproval, unattendedAssignment, unattendedResult, unattendedPlanStatus, unattendedDependencyReady, UNATTENDED_ROOM
} from './unattended-handoff';

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const now = () => new Date().toISOString();
const terminal = new Set<TaskStatus>(['done', 'failed', 'cancelled']);
const categories = new Set<ApprovalCategory>(['help', 'deploy', 'database', 'cost', 'external_send']);
const availabilityStates = new Set<AvailabilityState>(['available', 'limited', 'offline']);
export type TaskRow = Omit<Task, 'depends_on' | 'result_urls'> & { depends_on: string; result_urls: string };
type EventRow = Omit<TaskEvent, 'data'> & { data: string };
type SettingsRow = Omit<TaskSettings, 'fallbacks' | 'proxy_agents'> & { fallbacks: string; proxy_agents: string };
export const decodeTask = (t: TaskRow): Task => ({ ...t, depends_on: JSON.parse(t.depends_on), result_urls: JSON.parse(t.result_urls) });
const decodeEvent = (e: EventRow): TaskEvent => ({ ...e, data: JSON.parse(e.data) });
const decodeSettings = (s: SettingsRow): TaskSettings => ({ ...s, fallbacks: JSON.parse(s.fallbacks || '{}'), proxy_agents: JSON.parse(s.proxy_agents || '[]') });
const taskColumns = ['id', 'seq', 'goal_id', 'creator_id', 'assignee_id', 'reviewer_id', 'role', 'title', 'description', 'workspace', 'status', 'prev_status', 'depends_on', 'attempt', 'version', 'result_summary', 'result_urls', 'last_report', 'created_at', 'updated_at', 'started_at', 'finished_at', 'room_id', 'source_message_id', 'kind', 'stage_approval_mode', 'active_assignment_id', 'active_submission_id', 'inspection_status'];
export const goalColumns = ['id', 'owner_id', 'text', 'status', 'pm_id', 'thread_id', 'created_at', 'updated_at', 'summary', 'room_id', 'source_message_id'];
const approvalColumns = ['id', 'task_id', 'requester_id', 'category', 'reason', 'detail', 'status', 'decided_by', 'decided_at', 'note', 'created_at',
  'attempt', 'target', 'effect', 'expires_at', 'request_hash', 'superseded_by', 'effect_status', 'effect_detail', 'effect_reported_at', 'effect_reported_by'];
const effectResults = new Set(['succeeded', 'failed', 'unknown']);
// Approval cards (item 70 batch 3): an approval is bound to task, attempt, target,
// effect and expiry. The decision (approve/reject) and the actual effect result
// are separate fields; a changed request needs a new approval.
async function approvalHash(taskId: string, attempt: number, category: string, target: string | null, effect: string | null) {
  return hash(canonical({ task_id: taskId, attempt, category, target, effect }));
}
// Approval responses carry the same card view as reads (card_state, effect_state), replays included.
async function withCard(response: Response) {
  if (!response.ok) return response;
  const data = await response.json() as { approval?: Approval };
  if (data.approval) data.approval = approvalCard(data.approval) as Approval;
  const headers = new Headers(response.headers); headers.delete('content-length');
  return new Response(JSON.stringify(data), { status: response.status, headers });
}
export function approvalCard(a: Approval, nowMs = Date.now()) {
  const expired = !!a.expires_at && Date.parse(a.expires_at) <= nowMs;
  const decision = a.superseded_by ? 'superseded' : a.status === 'pending' ? (expired ? 'expired' : 'pending') : a.status;
  return { ...a, card_state: decision, effect_state: a.effect_status ?? (a.status === 'approved' && !a.superseded_by ? 'not_reported' : null) };
}
// Why an approved effect may not run (or be reported) now. null = allowed.
async function effectBlock(a: Approval, task: Task, target: string | null, effect: string | null, nowMs: number, reporting: boolean) {
  if (a.superseded_by) return 'superseded';
  if (a.status !== 'approved') return a.status === 'pending' ? 'not_approved' : 'rejected';
  if (a.request_hash == null) return reporting || task.status === 'in_progress' ? null : 'task_not_running';   // legacy approval
  if (!reporting && a.expires_at && Date.parse(a.expires_at) <= nowMs) return 'expired';
  if (a.attempt !== task.attempt) return 'attempt_changed';
  if (await approvalHash(task.id, task.attempt, a.category, target, effect) !== a.request_hash) return 'request_changed';
  if (!reporting && task.status !== 'in_progress') return 'task_not_running';
  return null;
}
function expiry(value: unknown, timestamp: string) {
  const minutes = value === undefined ? 1440 : integer(value, 'expires_in_minutes', 1, 10080);
  return new Date(Date.parse(timestamp) + minutes * 60_000).toISOString();
}
const scheduleColumns = ['id', 'text', 'every_hours', 'next_run_at', 'enabled', 'created_at'];
const sqlJSON = (columns: string[], alias: string, arrays: string[] = []) => `json_object(${columns.map(c => `'${c}',${arrays.includes(c) ? `json(${alias}.${c})` : `${alias}.${c}`}`).join(',')})`;
export const taskJSON = sqlJSON([...taskColumns, 'guarded'], 't', ['depends_on', 'result_urls']);
const goalJSON = sqlJSON(goalColumns, 'g');
const approvalJSON = sqlJSON(approvalColumns, 'a');
const scheduleJSON = sqlJSON(scheduleColumns, 's');
export const taskResult = (taskId: string) => `json_object('task',json((SELECT ${taskJSON} FROM tasks t WHERE t.id='${taskId}')))`;
export const goalResult = (goalId: string, includeTasks = false) => `json_object('goal',json((SELECT ${goalJSON} FROM goals g WHERE g.id='${goalId}'))${includeTasks ? `,'tasks',json((SELECT json_group_array(json(item)) FROM (SELECT ${taskJSON} AS item FROM tasks t WHERE t.goal_id='${goalId}' ORDER BY t.seq)))` : ''})`;
// SQL fragments interpolate only server-generated or strictly parsed identifiers.
function identifier(value: unknown, prefix: string) {
  const valueString = str(value, 'id', 80);
  if (!new RegExp(`^${prefix}_[a-zA-Z0-9_]+$`).test(valueString)) fail(404, 'not_found', 'Resource not found.');
  return valueString;
}
function ownerOnly(p: Principal) { if (p.kind !== 'owner') fail(403, 'owner_only', 'Only the owner can do this.'); }
function pKindIsOwner(p: Principal) { return p.kind === 'owner'; }
// Guarded Lead grants (docs/guarded-delegation.md). The database trigger guarded_lead_task raises these names.
const guardedErrors: Record<string, [number, string]> = {
  delegation_expired: [403, 'The Lead\'s delegation has expired.'],
  guarded_source_not_owner: [403, 'A guarded Lead can only make a task from an owner message in this room that is not a reply.'],
  guarded_source_used: [409, 'This source message already has a task.'],
  guarded_reviewer_required: [400, 'A guarded Lead must give every task a reviewer.'],
  guarded_action_forbidden: [403, 'A guarded Lead can only create single tasks; it cannot plan, reassign or change a reviewer.']
};
function guardedFail(code: string): never { const [status, message] = guardedErrors[code]; fail(status, code, message); }
const leadMayEdit = "rl.guarded=0 AND (rl.expires_at IS NULL OR rl.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
function assertLeadMayEdit(m: Mutation, task: Task, lead: { guarded: number; expires_at: string | null }) {
  if (lead.expires_at && Date.parse(lead.expires_at) <= Date.parse(m.timestamp)) guardedFail('delegation_expired');
  if (lead.guarded || task.guarded) guardedFail('guarded_action_forbidden');
}
const GUARDED_MAX_ATTEMPTS = 2;   // The first run and one rework.
const ASSIGNMENT_TEXT_LIMIT = 8000;   // Connectors cut the description here.
async function guardedRework(env: Env, task: Task) {
  if (!task.guarded || task.attempt < 2) return null;
  const last = await env.DB.prepare("SELECT id,summary,review_note FROM task_submissions WHERE task_id=? AND review_status='changes_requested' ORDER BY created_at DESC,id DESC LIMIT 1")
    .bind(task.id).first<{ id: string; summary: string; review_note: string | null }>();
  return last && { attempt: task.attempt, previous_submission_id: last.id, review_note: last.review_note ?? '', previous_summary: last.summary };
}
export function optionalText(value: unknown, field: string, max: number): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > max) fail(400, 'invalid_field', `${field} must be a string of at most ${max} characters.`);
  return value.trim();
}
function integer(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) fail(400, 'invalid_field', `${field} must be an integer between ${min} and ${max}.`);
  return value;
}
function boolean(value: unknown, field: string) {
  if (typeof value !== 'boolean') fail(400, 'invalid_field', `${field} must be a boolean.`);
  return value ? 1 : 0;
}
const canonical = (value: unknown): string => JSON.stringify(value && typeof value === 'object' ? Array.isArray(value) ? value.map(v => JSON.parse(canonical(v))) : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, JSON.parse(canonical(v))])) : value);

export async function directTaskThread(sender: string, recipient: string) {
  return `thr_dm_${(await hash([sender, recipient].sort().join(':'))).slice(0, 40)}`;
}
export async function putMessage(env: Env, ctx: ExecutionContext | undefined, origin: string, message: NewMessage, guards: D1PreparedStatement[] = []) {
  const result = await new D1MessageStore(env.DB).put(message, guards);
  if (result.replayed) await enqueueWakeWebhooks(env, message.recipients);
  else {
    const committedAt = Date.now();
    // Browsers start right after commit; a slow Agent hub must not delay web tabs.
    const browsers = env.NOTIFICATIONS ? (async () => {
      const members = (await env.DB.prepare('SELECT principal_id FROM thread_members WHERE thread_id=?').bind(message.thread_id).all<{ principal_id: string }>()).results;
      const hint: import('./realtime').BrowserHint | undefined = browserMessageHints(env) ? {
        thread_id: message.thread_id, seq: result.message.seq,
        ...(realtimeTiming(env) ? { commit_at: committedAt } : {}),
        ...(message.taskChanged ? { task_changed: true } : {})
      } : undefined;
      if (hint && realtimeTiming(env)) console.log(JSON.stringify({ code: 'rt_timing', stage: 'commit', seq: hint.seq, at: committedAt }));
      await notifyBrowsers(env, members.map(m => m.principal_id), hint);
    })().catch(() => console.warn(JSON.stringify({ code: 'browser_notification_deferred' }))) : null;
    const owned = message.conversationWake || message.assignmentEventSeq !== undefined
      ? new Set((await env.DB.prepare('SELECT principal_id FROM executor_owned_deliveries WHERE message_seq=?')
        .bind(result.message.seq).all<{ principal_id: string }>()).results.map(row => row.principal_id))
      : null;
    await notifyAgents(env, owned ? message.recipients.filter(recipient => !owned.has(recipient)) : message.recipients);
    await browsers;
    const job = notifyPush(env, message.recipients, message.thread_id, origin).catch(() => console.warn(JSON.stringify({ code: 'browser_push_deferred' })));
    if (ctx) ctx.waitUntil(job); else await job;
    if (message.conversationWake && owned?.size) {
      const wake = recoverExecutorWakes(env).catch(() => console.warn(JSON.stringify({ code: 'executor_wake_deferred' })));
      if (ctx) ctx.waitUntil(wake); else await wake;
    }
  }
  return result;
}
export async function taskMessage(env: Env, ctx: ExecutionContext | undefined, origin: string, senderId: string, recipientId: string, text: string, key = id('taskmsg'), assignmentEventSeq?: number) {
  if (senderId === recipientId) return;
  const recipient = await env.DB.prepare('SELECT name FROM principals WHERE id=? AND active=1').bind(recipientId).first<{ name: string }>();
  if (!recipient) return;
  return putMessage(env, ctx, origin, {
    id: id('msg'), thread_id: await directTaskThread(senderId, recipientId), sender_id: senderId, type: 'text', content: text,
    idempotency_key: key, request_hash: await hash(JSON.stringify({ recipientId, text })), recipients: [recipientId], assignmentEventSeq, taskChanged: true,
    new_thread: { title: recipient.name, members: [senderId, recipientId], kind: 'direct' }
  });
}

async function settings(env: Env): Promise<TaskSettings> {
  return decodeSettings((await env.DB.prepare('SELECT * FROM task_settings WHERE id=1').first<SettingsRow>())!);
}
async function getTask(env: Env, taskId: string) {
  const row = await env.DB.prepare('SELECT * FROM tasks WHERE id=?').bind(taskId).first<TaskRow>();
  if (!row) fail(404, 'not_found', 'Task not found.');
  return decodeTask(row);
}
async function getGoal(env: Env, goalId: string) {
  const g = await env.DB.prepare('SELECT * FROM goals WHERE id=?').bind(goalId).first<Goal>();
  if (!g) fail(404, 'not_found', 'Goal not found.');
  return g;
}
// A task's source message is shown only to principals who can still read it:
// humans read every conversation; Agents only those they are members of. A
// deleted or no-longer-readable source keeps the task but hides the link.
export async function redactTaskSources<T extends Pick<Task, 'source_message_id'>>(env: Env, p: Principal, tasks: T[]): Promise<T[]> {
  const ids = [...new Set(tasks.map(t => t.source_message_id).filter((v): v is string => !!v))];
  if (!ids.length) return tasks;
  const readable = new Set((await env.DB.prepare(`SELECT m.id FROM messages m WHERE m.id IN (${ids.map(() => '?').join(',')})
    ${p.kind === 'agent' ? 'AND EXISTS(SELECT 1 FROM thread_members tm WHERE tm.thread_id=m.thread_id AND tm.principal_id=?)' : ''}`)
    .bind(...ids, ...(p.kind === 'agent' ? [p.id] : [])).all<{ id: string }>()).results.map(r => r.id));
  return tasks.map(t => t.source_message_id && !readable.has(t.source_message_id) ? { ...t, source_message_id: null } : t);
}
export async function redactResponse(env: Env, p: Principal, response: Response) {
  const payload = await response.clone().json<Record<string, unknown>>();
  let changed = false;
  for (const key of ['task']) {
    const task = payload[key] as Task | undefined;
    if (task?.source_message_id) { const [safe] = await redactTaskSources(env, p, [task]); if (safe !== task) { payload[key] = safe; changed = true; } }
  }
  if (Array.isArray(payload.tasks)) { const safe = await redactTaskSources(env, p, payload.tasks as Task[]); changed ||= safe.some((t, i) => t !== (payload.tasks as Task[])[i]); payload.tasks = safe; }
  return changed ? json(payload, response.status) : response;
}
export function scope(p: Principal, alias = 't') {
  return p.kind === 'owner' ? { sql: '1', values: [] } : { sql: `(${alias}.creator_id=? OR ${alias}.assignee_id=? OR ${alias}.reviewer_id=? OR EXISTS(SELECT 1 FROM goals g WHERE g.id=${alias}.goal_id AND g.pm_id=?))`, values: [p.id, p.id, p.id, p.id] };
}
async function taskAccess(env: Env, p: Principal, taskId: string) {
  const s = scope(p);
  const row = await env.DB.prepare(`SELECT t.* FROM tasks t WHERE t.id=? AND ${s.sql}`).bind(taskId, ...s.values).first<TaskRow>();
  if (!row) fail(404, 'not_found', 'Task not found.');
  return decodeTask(row);
}
async function goalAccess(env: Env, p: Principal, goalId: string) {
  const g = await getGoal(env, goalId);
  if (p.kind !== 'owner' && g.pm_id !== p.id) {
    const s = scope(p);
    if (!await env.DB.prepare(`SELECT 1 FROM tasks t WHERE t.goal_id=? AND ${s.sql}`).bind(goalId, ...s.values).first()) fail(404, 'not_found', 'Goal not found.');
  }
  return g;
}
async function pmAccess(env: Env, p: Principal, goalId: string | null) {
  const g = goalId ? await getGoal(env, goalId) : null;
  if (p.kind !== 'owner') {
    if (g?.room_id) {
      const member = await env.DB.prepare('SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1').bind(g.room_id, p.id).first();
      if (!member) fail(403, 'forbidden', 'Only an active member of this room can manage room work.');
      const roomLead = await env.DB.prepare('SELECT principal_id FROM room_leads WHERE thread_id=?').bind(g.room_id).first<{ principal_id: string }>();
      if (!roomLead || roomLead.principal_id !== p.id) fail(403, 'forbidden', 'Only the owner or this room\'s Lead can manage room work.');
    } else if (g ? g.pm_id !== p.id : (await settings(env)).pm_id !== p.id) {
      fail(403, 'forbidden', 'Only the owner or PM can plan tasks.');
    }
  }
  if (g && !['planning', 'active', 'failed'].includes(g.status)) fail(409, 'invalid_state', 'This goal is closed.');
  return g;
}
async function participant(env: Env, value: unknown, field: string) {
  const principalId = str(value, field, 80);
  if (!await env.DB.prepare('SELECT 1 FROM principals WHERE id=? AND active=1').bind(principalId).first()) fail(400, 'invalid_assignee', `${field} must identify an active principal.`);
  return principalId;
}
async function activeAgentSet(env: Env) {
  return new Set((await env.DB.prepare("SELECT id FROM principals WHERE kind='agent' AND active=1").all<{ id: string }>()).results.map(r => r.id));
}
async function availabilityMap(env: Env): Promise<Map<string, AvailabilityEntry>> {
  const rows = (await env.DB.prepare('SELECT principal_id,state,until,reason,set_by,updated_at FROM agent_availability').all<AvailabilityEntry>()).results;
  return new Map(rows.map(r => [r.principal_id, r]));
}
async function lastTaskSubmitters(env: Env, taskId: string): Promise<string[]> {
  const row = await env.DB.prepare("SELECT actor_id,data FROM task_events WHERE task_id=? AND kind='submitted' ORDER BY seq DESC LIMIT 1").bind(taskId).first<{ actor_id: string; data: string }>();
  if (!row) return [];
  const data = JSON.parse(row.data || '{}') as Record<string, unknown>;
  const list = [row.actor_id];
  for (const key of ['proxy_by', 'recorded_by'] as const) {
    if (typeof data[key] === 'string' && !list.includes(data[key] as string)) list.push(data[key] as string);
  }
  return list;
}

export class Mutation {
  statements: D1PreparedStatement[] = [];
  readonly marker = id('mut');
  readonly timestamp = now();
  replayed = false;
  private constructor(readonly env: Env, readonly p: Principal, readonly key: string, readonly requestHash: string,
    readonly receiverFence: string | null, readonly explicitKey: boolean) {}
  static async begin(request: Request, env: Env, p: Principal, b: Record<string, unknown>) {
    const rawKey = request.headers.get('Idempotency-Key');
    const key = rawKey === null ? id('auto') : str(rawKey, 'Idempotency-Key', 128);
    const m = new Mutation(env, p, key, await hash(`${request.method} ${new URL(request.url).pathname}\n${canonical(b)}`),
      request.headers.get('X-AgentPeerChat-Receiver'), rawKey !== null);
    return { mutation: m, replay: await m.replay() };
  }
  async replay() {
    const row = await this.env.DB.prepare('SELECT request_hash,response FROM task_mutations WHERE actor_id=? AND idempotency_key=?').bind(this.p.id, this.key).first<{ request_hash: string; response: string }>();
    if (!row) return null;
    if (row.request_hash !== this.requestHash) fail(409, 'idempotency_conflict', 'This key was used for a different request.');
    this.replayed = true;
    return json(JSON.parse(row.response).payload);
  }
  add(sql: string, ...values: (string | number | null)[]) { this.statements.push(this.env.DB.prepare(sql).bind(...values)); }
  guard(condition: string, ...values: (string | number | null)[]) {
    // A failed assertion aborts the whole D1 batch, including its events and usage charge.
    this.add(`SELECT CASE WHEN (${condition}) THEN 1 ELSE json_extract('task_version_conflict','$') END`, ...values);
  }
  event(kind: TaskEventKind, task: Pick<Task, 'id' | 'goal_id'> | null, goalId: string | null, text = '', data: Record<string, unknown> = {}) {
    this.add('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)', task?.id ?? null, task?.goal_id ?? goalId, kind, this.p.id, text.slice(0, 4000), JSON.stringify({ ...data, mutation: this.marker }), this.timestamp);
  }
  updateTask(task: Task, previousVersion: number) {
    const columns = taskColumns.filter(c => !['id', 'seq', 'version'].includes(c));
    const values = columns.map(c => {
      const v = task[c as keyof Task];
      return Array.isArray(v) ? JSON.stringify(v) : (v ?? null);
    });
    this.add(`UPDATE tasks SET ${columns.map(c => `${c}=?`).join(',')},version=CASE WHEN version=? THEN version+1 ELSE NULL END WHERE id=?`, ...values, previousVersion, task.id);
  }
  settle() {
    const ready = `t.status='waiting' AND ${unattendedDependencyReady} AND NOT EXISTS(SELECT 1 FROM json_each(t.depends_on) d LEFT JOIN tasks dep ON dep.id=d.value WHERE dep.id IS NULL OR dep.status!='done' OR (dep.stage_approval_mode='owner_gate' AND NOT EXISTS(SELECT 1 FROM task_handoffs h WHERE h.from_task_id=dep.id AND h.to_task_id=t.id AND h.stage_approved_at IS NOT NULL)))`;
    this.add(`INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) SELECT t.id,t.goal_id,'assigned',?,'',?,? FROM tasks t WHERE ${ready}`, this.p.id, JSON.stringify({ mutation: this.marker }), this.timestamp);
    this.add(`UPDATE tasks AS t SET status='assigned',version=version+1,updated_at=? WHERE ${ready}`, this.timestamp);
    const complete = `g.status='active' AND EXISTS(SELECT 1 FROM tasks t WHERE t.goal_id=g.id AND t.status='done') AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.goal_id=g.id AND t.status NOT IN ('done','cancelled'))`;
    this.add(`INSERT INTO task_events(goal_id,kind,actor_id,body,data,created_at) SELECT g.id,'goal_done',?,'',?,? FROM goals g WHERE ${complete}`, this.p.id, JSON.stringify({ mutation: this.marker }), this.timestamp);
    this.add(`UPDATE goals AS g SET status='done',updated_at=? WHERE ${complete}`, this.timestamp);
  }
  async commit(resultSQL: string, status: number, origin: string, ctx?: ExecutionContext, resultValues: (string | number | null)[] = []) {
    this.add(`INSERT INTO task_mutations(actor_id,idempotency_key,request_hash,response,created_at) SELECT ?,?,?,json_object('payload',json(${resultSQL}),'origin',?),?`, this.p.id, this.key, this.requestHash, ...resultValues, origin, this.timestamp);
    this.add('SELECT response FROM task_mutations WHERE actor_id=? AND idempotency_key=?', this.p.id, this.key);
    let results: D1Result[];
    try { results = await this.env.DB.batch(this.statements); }
    catch (error) {
      const replay = await this.replay();
      if (replay) return replay;
      const message = error instanceof Error ? error.message : '';
      if (message.includes('task_daily_cap')) fail(429, 'daily_cap', 'Daily task start limit reached.');
      if (message.includes('delegation_quota')) fail(429, 'delegation_quota_exhausted', 'The Lead’s assignment quota is used up.');
      const guarded = Object.keys(guardedErrors).find(code => message.includes(code));
      if (guarded) guardedFail(guarded);
      if (message.includes('task_paused')) fail(409, 'paused', 'Tasks are paused.');
      if (message.includes('approval_effect_leases')) fail(409, 'effect_already_started', 'An execution start lease was already granted for this approval.');
      if (message.includes('tasks.version') || message.includes('malformed JSON')) fail(409, 'version_conflict', 'The resource changed. Read it again before retrying.');
      throw error;
    }
    const response = JSON.parse((results.at(-1)!.results[0] as { response: string }).response).payload;
    // Mail and push are hints after durable state. A delivery failure cannot undo a committed command.
    try { await notifyMutation(this.env, ctx, origin, this.marker); }
    catch { console.warn(JSON.stringify({ code: 'task_notification_deferred' })); }
    return json(response, status);
  }
}

function version(task: Task, b: Record<string, unknown>) {
  if (b.expected_version !== undefined && integer(b.expected_version, 'expected_version', 1) !== task.version) fail(409, 'version_conflict', 'The task changed. Read it again before retrying.');
}
function attemptGuard(task: Task, b: Record<string, unknown>) {
  if (b.expected_attempt !== undefined && integer(b.expected_attempt, 'expected_attempt', 1) !== task.attempt) fail(409, 'attempt_conflict', 'The task attempt changed. Read it again before retrying.');
}
function requireState(task: Task, ...allowed: TaskStatus[]) {
  if (!allowed.includes(task.status)) fail(409, 'invalid_state', `Cannot perform this action while task is ${task.status}.`);
}
function assignee(task: Task, p: Principal) { if (task.assignee_id !== p.id) fail(403, 'assignee_only', 'Only the assignee can do this.'); }

async function createGoal(m: Mutation, text: unknown) {
  const config = await settings(m.env);
  if (!config.pm_id) fail(409, 'no_pm', 'Configure a PM before creating a goal.');
  await participant(m.env, config.pm_id, 'pm_id');
  const goal: Goal = { id: id('goal'), owner_id: m.p.id, text: str(text, 'text', 4000), status: 'planning', pm_id: config.pm_id, thread_id: await directTaskThread(m.p.id, config.pm_id), created_at: m.timestamp, updated_at: m.timestamp, summary: null };
  m.guard('EXISTS(SELECT 1 FROM task_settings WHERE id=1 AND pm_id=?)', config.pm_id);
  m.add(`INSERT INTO goals(${goalColumns.join(',')}) VALUES(${goalColumns.map(() => '?').join(',')})`, ...goalColumns.map(c => goal[c as keyof Goal] ?? null));
  m.event('goal_created', null, goal.id, goal.text);
  return goal;
}

export async function createTasks(m: Mutation, inputs: unknown[], goal: Goal | null, plan = false, room: { room_id: string; source_message_id: string | null; preapproval?: unknown } | null = null) {
  const existing = (await m.env.DB.prepare('SELECT * FROM tasks WHERE goal_id IS ? ORDER BY seq').bind(goal?.id ?? null).all<TaskRow>()).results.map(decodeTask);
  const principals = new Set((await m.env.DB.prepare('SELECT id FROM principals WHERE active=1').all<{ id: string }>()).results.map(p => p.id));
  const refs = new Map<string, string>();
  if (!plan) existing.forEach((task, i) => refs.set(`#${i + 1}`, task.id));
  const raw = inputs.map((value, i) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_task', 'Each task must be an object.');
    const b = value as Record<string, unknown>, taskId = id('tsk'), ref = b.ref === undefined ? `#${i + 1}` : str(b.ref, 'ref', 40);
    if (plan) {
      if (!/^#[1-9][0-9]*$/.test(ref) || refs.has(ref)) fail(400, 'invalid_ref', 'Task refs must be unique #n values.');
      refs.set(ref, taskId);
    }
    return { b, taskId };
  });
  const tasks = raw.map(({ b, taskId }): Task => {
    const assigneeId = str(b.assignee_id, 'assignee_id', 80), reviewerId = b.reviewer_id == null ? null : str(b.reviewer_id, 'reviewer_id', 80);
    if (!principals.has(assigneeId) || reviewerId && !principals.has(reviewerId)) fail(400, 'invalid_assignee', 'Assignees and reviewers must be active principals.');
    if (reviewerId && reviewerId === assigneeId) fail(400, 'reviewer_conflict', 'Reviewer must differ from assignee.');
    const dependencies = b.depends_on ?? [];
    if (!Array.isArray(dependencies) || dependencies.length > 200) fail(400, 'invalid_dependencies', 'depends_on must be an array of at most 200 task IDs or refs.');
    const dependsOn = [...new Set(dependencies.map(v => {
      const value = str(v, 'depends_on', 80);
      const resolved = value.startsWith('#') ? refs.get(value) : value;
      if (!resolved || ![...refs.values()].includes(resolved) && !existing.some(t => t.id === resolved)) fail(400, 'invalid_dependencies', 'Dependencies must exist in the same goal, or both tasks must have no goal.');
      return resolved;
    }))];
    const stageMode = b.stage_approval_mode === undefined || b.stage_approval_mode === null ? 'auto' : str(b.stage_approval_mode, 'stage_approval_mode', 20) as StageApprovalMode;
    if (!['auto', 'owner_gate'].includes(stageMode)) fail(400, 'invalid_field', 'stage_approval_mode must be auto or owner_gate.');
    if (stageMode === 'owner_gate' && m.p.kind !== 'owner') fail(403, 'owner_only', 'Only the owner can enable optional internal stage approval.');
    const initialAssignmentId = id('asg');
    return { id: taskId, seq: 0, goal_id: goal?.id ?? null, creator_id: m.p.id, assignee_id: assigneeId, reviewer_id: reviewerId,
      role: optionalText(b.role, 'role', 120), title: str(b.title, 'title', 200), description: optionalText(b.description, 'description', 4000) ?? '', workspace: optionalText(b.workspace, 'workspace', 2048),
      status: dependsOn.some(dep => existing.find(t => t.id === dep)?.status !== 'done') ? 'waiting' : 'assigned', prev_status: null, depends_on: dependsOn, attempt: 1, version: 1,
      result_summary: null, result_urls: [], last_report: null, created_at: m.timestamp, updated_at: m.timestamp, started_at: null, finished_at: null,
      room_id: room?.room_id ?? null, source_message_id: room?.source_message_id ?? null, kind: optionalText(b.kind, 'kind', 40),
      stage_approval_mode: stageMode, active_assignment_id: initialAssignmentId, active_submission_id: null, inspection_status: null };
  });
  const graph = new Map([...existing, ...tasks].map(t => [t.id, t.depends_on]));
  const visited = new Set<string>(), visiting = new Set<string>();
  function visit(taskId: string) {
    if (visiting.has(taskId)) fail(400, 'dependency_cycle', 'Task dependencies contain a cycle.');
    if (visited.has(taskId)) return;
    visiting.add(taskId);
    for (const dep of graph.get(taskId) ?? []) visit(dep);
    visiting.delete(taskId); visited.add(taskId);
  }
  for (const task of tasks) visit(task.id);
  if (room) await validateExecutorPlan(m, room.room_id, tasks, existing);
  const approved = room?.preapproval !== undefined && goal
    ? prepareUnattendedPlan(m, room.room_id, tasks, refs, room.preapproval) : null;
  if (goal) m.guard("EXISTS(SELECT 1 FROM goals WHERE id=? AND status IN ('planning','active','failed'))", goal.id);
  const columns = taskColumns.filter(c => c !== 'seq');
  const tasksPerInsert = Math.floor(100 / columns.length);
  for (let offset = 0; offset < tasks.length; offset += tasksPerInsert) {
    const chunk = tasks.slice(offset, offset + tasksPerInsert);
    m.add(`INSERT INTO tasks(${columns.join(',')}) VALUES ${chunk.map(() => `(${columns.map(() => '?').join(',')})`).join(',')}`, ...chunk.flatMap(t => columns.map(c => {
      const value = t[c as keyof Task]; return Array.isArray(value) ? JSON.stringify(value) : (value ?? null);
    })));
  }
  if (approved && goal && room) registerUnattendedPlan(m, room.room_id, goal.id, approved);
  for (const t of tasks) {
    m.add(`INSERT INTO task_assignments(id,task_id,assignee_id,generation,attempt,state,payload_revision,input_handoffs,created_at,updated_at) VALUES(?,?,?,1,1,'offered',1,'[]',?,?)`,
      t.active_assignment_id!, t.id, t.assignee_id, m.timestamp, m.timestamp);
  }
  const eventValues = tasks.flatMap(t => [
    [t.id, t.goal_id, 'created', m.p.id, t.title, JSON.stringify({ mutation: m.marker }), m.timestamp],
    ...(t.status === 'assigned' ? [[t.id, t.goal_id, 'assigned', m.p.id, '', JSON.stringify({ mutation: m.marker }), m.timestamp]] : [])
  ]);
  for (let offset = 0; offset < eventValues.length; offset += 14) {
    const chunk = eventValues.slice(offset, offset + 14);
    m.add(`INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES ${chunk.map(() => '(?,?,?,?,?,?,?)').join(',')}`, ...chunk.flat());
  }
  if (goal) {
    m.add("UPDATE goals SET status='active',updated_at=? WHERE id=?", m.timestamp, goal.id);
    m.event('goal_planned', null, goal.id, `${tasks.length} task(s) planned.`);
  }
  return tasks;
}

async function queueConfirmedHandoffs(m: Mutation, task: Task, submissionId: string, evidenceHash: string, urls: string[], summary: string) {
  const downstream = (await m.env.DB.prepare("SELECT id,active_assignment_id FROM tasks WHERE status='waiting' AND EXISTS(SELECT 1 FROM json_each(depends_on) d WHERE d.value=?)").bind(task.id).all<{ id: string; active_assignment_id: string | null }>()).results;
  const stageReq = task.stage_approval_mode === 'owner_gate' ? 1 : 0;
  for (const down of downstream) {
    m.add(`INSERT OR IGNORE INTO task_handoffs(id,from_task_id,from_submission_id,to_task_id,to_assignment_id,evidence_hash,urls,summary,stage_approval_required,delivered_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      id('hnd'), task.id, submissionId, down.id, down.active_assignment_id ?? null, evidenceHash, JSON.stringify(urls), summary, stageReq, stageReq ? null : m.timestamp, m.timestamp);
    if (!stageReq && down.active_assignment_id) {
      m.add(`UPDATE task_assignments SET input_handoffs=json_insert(input_handoffs,'$[#]',?),payload_revision=payload_revision+1,payload_fetched_at=NULL,updated_at=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM json_each(input_handoffs) WHERE value=?)`,
        submissionId, m.timestamp, down.active_assignment_id, submissionId);
    }
  }
}

async function taskAction(m: Mutation, task: Task, action: string, b: Record<string, unknown>) {
  const workroomMode = await isWorkroomRoom(m.env, task.room_id);
  const executionActions = ['start', 'report', 'submit', 'fail', 'block'];
  const executor = executionActions.includes(action) && await guardExecutorAction(m, task, action, b);
  const requestedAttempt = typeof b.expected_attempt === 'number' && Number.isSafeInteger(b.expected_attempt) ? b.expected_attempt : null;
  const requestedAssignmentId = typeof b.assignment_id === 'string' && b.assignment_id.trim() ? b.assignment_id.trim() : null;
  if (b.expected_version !== undefined && integer(b.expected_version, 'expected_version', 1) !== task.version) {
    if (executionActions.includes(action) || action === 'review') {
      await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: action, rejectedAttempt: requestedAttempt, rejectedAssignmentId: requestedAssignmentId, reason: 'version_conflict', nowIso: m.timestamp });
    }
    fail(409, 'version_conflict', 'The task changed. Read it again before retrying.');
  }
  if (b.expected_attempt !== undefined && integer(b.expected_attempt, 'expected_attempt', 1) !== task.attempt) {
    await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: action, rejectedAttempt: requestedAttempt, rejectedAssignmentId: requestedAssignmentId, reason: 'attempt_conflict', nowIso: m.timestamp });
    fail(409, 'attempt_conflict', 'The task attempt changed. Read it again before retrying.');
  }
  const oldVersion = task.version;
  const before = task.status;
  let event: TaskEventKind;
  let text = '';
  let data: Record<string, unknown> = {};
  let recheckDependencies = false;
  let assignedData: Record<string, unknown> = {};
  let reworkData: Record<string, unknown> | null = null;
  let extraEvents: { kind: TaskEventKind; text: string; data: Record<string, unknown> }[] = [];
  let proxyBy: string | null = null;
  let effectiveActorId = m.p.id;
  let confirmed: { id: string; version: number } | null = null;
  const proxyable = ['start', 'report', 'submit', 'fail'].includes(action);
  if (proxyable && b.on_behalf_of !== undefined && b.on_behalf_of !== null) {
    ownerOnly(m.p);
    const onBehalf = str(b.on_behalf_of, 'on_behalf_of', 80);
    if (onBehalf !== task.assignee_id) fail(400, 'invalid_field', 'on_behalf_of must match the task assignee.');
    const config = await settings(m.env);
    if (!config.proxy_agents.includes(onBehalf)) fail(409, 'proxy_agent_required', 'Manual proxy actions are allowed only for unlinked proxy agents.');
    proxyBy = m.p.id;
    effectiveActorId = onBehalf;
  } else {
    if (action !== 'review' && m.p.kind !== 'owner' && task.reviewer_id === m.p.id) {
      fail(403, 'reviewer_readonly', 'Reviewers have read-only access and can only submit a review decision.');
    }
    if (executionActions.includes(action)) {
      if (task.assignee_id !== m.p.id) {
        await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: action, rejectedAttempt: requestedAttempt, rejectedAssignmentId: requestedAssignmentId, reason: 'assignee_changed', nowIso: m.timestamp });
        fail(403, 'assignee_only', 'Only the assignee can do this.');
      }
      if (workroomMode && m.p.kind === 'agent') {
        const availRow = await m.env.DB.prepare('SELECT principal_id,state,until,reason,set_by,updated_at FROM agent_availability WHERE principal_id=?').bind(m.p.id).first<AvailabilityEntry>();
        if (effectiveAvailabilityState(availRow ?? null, Date.parse(m.timestamp)) === 'limited') {
          await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: action, rejectedAttempt: requestedAttempt, rejectedAssignmentId: requestedAssignmentId, reason: 'agent_limited', nowIso: m.timestamp });
          fail(409, 'agent_limited', 'Execution authority is paused while this Agent is provider-limited.');
        }
      }
      if (b.assignment_id !== undefined && b.assignment_id !== null) {
        const asgId = str(b.assignment_id, 'assignment_id', 80);
        if (task.active_assignment_id && asgId !== task.active_assignment_id) {
          await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: action, rejectedAttempt: requestedAttempt, rejectedAssignmentId: asgId, reason: 'assignment_conflict', nowIso: m.timestamp });
          fail(409, 'assignment_conflict', 'This execution authority is no longer active.');
        }
      } else if (workroomMode && m.p.kind === 'agent' && task.active_assignment_id) {
        await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: action, rejectedAttempt: requestedAttempt, rejectedAssignmentId: null, reason: 'missing_assignment_id', nowIso: m.timestamp });
        fail(400, 'missing_execution_authority', 'Workroom execution commands require the current assignment_id.');
      }
      if (task.active_assignment_id) {
        const activeAsg = await m.env.DB.prepare('SELECT id,state,lease_deadline_at FROM task_assignments WHERE id=? AND task_id=?').bind(task.active_assignment_id, task.id).first<{ id: string; state: string; lease_deadline_at: string | null }>();
        if (activeAsg && !['offered', 'leased'].includes(activeAsg.state)) {
          await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: action, rejectedAttempt: requestedAttempt, rejectedAssignmentId: requestedAssignmentId ?? activeAsg.id, reason: `assignment_${activeAsg.state}`, nowIso: m.timestamp });
          fail(409, 'assignment_conflict', 'This execution authority is no longer active.');
        }
        if (action !== 'start' && activeAsg?.lease_deadline_at && Date.parse(activeAsg.lease_deadline_at) <= Date.parse(m.timestamp)) {
          await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: action, rejectedAttempt: requestedAttempt, rejectedAssignmentId: requestedAssignmentId ?? activeAsg.id, reason: 'lease_expired', nowIso: m.timestamp });
          fail(409, 'lease_expired', 'Execution lease expired. Renew or request a new assignment before continuing.');
        }
      }
    }
  }
  const hasUnresolvedLease = Boolean(await m.env.DB.prepare("SELECT 1 FROM approval_effect_leases WHERE task_id=? AND state IN ('started','unknown') LIMIT 1").bind(task.id).first());
  if ((task.inspection_status === 'needs_inspection' || hasUnresolvedLease) && ['start', 'submit', 'block', 'reassign'].includes(action)) {
    fail(409, 'needs_inspection', 'This task has an unconfirmed external effect and requires inspection or effect resolution first.');
  }
  const sourceMessageId = proxyable ? optionalText(b.source_message_id, 'source_message_id', 80) : null;
  const proxyData: Record<string, unknown> = proxyBy
    ? { recorded_by: proxyBy, proxy_by: proxyBy, author: task.assignee_id, ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}) }
    : (sourceMessageId ? { source_message_id: sourceMessageId } : {});
  switch (action) {
    case 'start': {
      if (task.status === 'paused' || (await settings(m.env)).paused) fail(409, 'paused', 'Tasks are paused.');
      requireState(task, 'assigned');
      await assertTaskWakeClaimable(m.env, task.assignee_id, task.id);
      task.status = 'in_progress'; task.started_at = m.timestamp;
      if (task.active_assignment_id) {
        m.add("UPDATE task_assignments SET state='leased',receipt_confirmed_at=COALESCE(receipt_confirmed_at,?),lease_deadline_at=COALESCE(lease_deadline_at,?),updated_at=? WHERE id=? AND state='offered'",
          m.timestamp, new Date(Date.parse(m.timestamp) + 300_000).toISOString(), m.timestamp, task.active_assignment_id);
      }
      for (const stmt of claimTaskWakeStatements(m.env, task.assignee_id, task.id, m.timestamp)) m.statements.push(stmt);
      m.add(`INSERT INTO task_daily_usage(utc_date,principal_id,started_count) VALUES(?,?,1) ON CONFLICT(utc_date,principal_id) DO UPDATE SET started_count=started_count+1`, m.timestamp.slice(0, 10), effectiveActorId);
      data = { ...proxyData, ...(task.active_assignment_id ? { assignment_id: task.active_assignment_id } : {}) };
      event = 'started'; break;
    }
    case 'report': {
      requireState(task, 'in_progress'); text = str(b.text, 'text', 4000); task.last_report = text;
      const recent = await m.env.DB.prepare("SELECT 1 FROM task_events WHERE task_id=? AND kind='progress' AND json_extract(data,'$.push')=1 AND created_at>? LIMIT 1").bind(task.id, new Date(Date.parse(m.timestamp) - 600_000).toISOString()).first();
      data = { push: !recent, ...proxyData }; event = 'progress'; break;
    }
    case 'submit': {
      requireState(task, 'in_progress'); text = str(b.summary, 'summary', 4000);
      if (b.urls !== undefined && (!Array.isArray(b.urls) || b.urls.length > 20 || b.urls.some(u => typeof u !== 'string' || !u.trim() || u.length > 2048))) fail(400, 'invalid_field', 'urls must contain at most 20 strings of at most 2048 characters.');
      const submitterId = proxyBy ?? m.p.id;
      if (task.reviewer_id && (task.reviewer_id === submitterId || task.reviewer_id === task.assignee_id)) {
        const config = await settings(m.env);
        const [activeAgents, avail] = await Promise.all([activeAgentSet(m.env), availabilityMap(m.env)]);
        const replacement = pickFallbackCandidate(task.reviewer_id, {
          fallbacks: config.fallbacks,
          availability: avail,
          activeAgentIds: activeAgents,
          nowMs: Date.parse(m.timestamp),
          exclude: [task.assignee_id, submitterId]
        });
        if (!replacement) fail(409, 'reviewer_conflict', 'Reviewer cannot review their own or proxied submission and no fallback reviewer is available.');
        const previousReviewer = task.reviewer_id;
        task.reviewer_id = replacement;
        extraEvents.push({ kind: 'reviewer_changed', text: '', data: { from: previousReviewer, to: replacement, auto: true, reason: 'self_review' } });
      }
      const urls = (b.urls ?? []) as string[];
      const submissionVersion = oldVersion + 1;
      const submissionId = id('sub');
      const contentDigest = optionalText(b.content_digest, 'content_digest', 128) || null;
      const evidenceHash = await hash(canonical({ task_id: task.id, attempt: task.attempt, summary: text, urls }));
      task.result_summary = text; task.result_urls = urls;
      task.active_submission_id = submissionId;
      task.status = task.reviewer_id ? 'in_review' : 'done';
      m.add(`INSERT INTO task_submissions(id,task_id,assignment_id,attempt,task_version,author_id,recorded_by,summary,urls,evidence_hash,content_digest,review_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        submissionId, task.id, task.active_assignment_id ?? null, task.attempt, submissionVersion, task.assignee_id, proxyBy, text, JSON.stringify(urls), evidenceHash, contentDigest, task.reviewer_id ? 'pending' : 'approved', m.timestamp);
      await captureUnattendedSubmission(m, task, submissionId, b);
      if (task.active_assignment_id) {
        m.add("UPDATE task_assignments SET state='submitted',updated_at=? WHERE id=? AND state IN ('offered','leased')", m.timestamp, task.active_assignment_id);
      }
      if (!task.reviewer_id) {
        await queueConfirmedHandoffs(m, task, submissionId, evidenceHash, urls, text);
        confirmed = { id: submissionId, version: submissionVersion };
      }
      data = { ...proxyData, submission_id: submissionId, attempt: task.attempt, version: submissionVersion, urls, evidence_hash: evidenceHash, ...(contentDigest ? { content_digest: contentDigest } : {}) };
      event = 'submitted'; break;
    }
    case 'fail':
      requireState(task, 'in_progress'); text = str(b.reason, 'reason', 4000); task.result_summary = text; task.status = 'failed';
      m.statements.push(closeAssignmentStatement(m.env, task.id, 'failed', m.timestamp));
      data = { ...proxyData }; event = 'failed'; break;
    case 'block': {
      requireState(task, 'assigned', 'in_progress');
      const category = str(b.category, 'category', 30) as ApprovalCategory;
      if (!categories.has(category)) fail(400, 'invalid_category', 'Unknown approval category.');
      text = str(b.reason, 'reason', 4000);
      const approvalId = id('apr');
      const target = optionalText(b.target, 'target', 500) || null, effect = optionalText(b.effect, 'effect', 2000) || null;
      m.add("INSERT INTO approvals(id,task_id,requester_id,category,reason,detail,status,created_at,attempt,target,effect,expires_at,request_hash) VALUES(?,?,?,?,?,?,'pending',?,?,?,?,?,?)",
        approvalId, task.id, m.p.id, category, text, optionalText(b.detail, 'detail', 4000), m.timestamp,
        task.attempt, target, effect, expiry(b.expires_in_minutes, m.timestamp), await approvalHash(task.id, task.attempt, category, target, effect));
      task.status = 'awaiting_approval'; data = { approval_id: approvalId, category }; event = 'blocked'; break;
    }
    case 'review': {
      if (task.reviewer_id !== m.p.id) fail(403, 'reviewer_only', 'Only the reviewer can do this.');
      requireState(task, 'in_review');
      if (workroomMode && (b.expected_attempt === undefined || b.expected_version === undefined || b.submission_id === undefined || b.submission_id === null)) {
        fail(400, 'missing_review_binding', 'Workroom reviews require expected_attempt, expected_version, and submission_id.');
      }
      const requestedSubId = b.submission_id == null ? null : str(b.submission_id, 'submission_id', 80);
      const activeSubRow = task.active_submission_id
        ? await m.env.DB.prepare('SELECT * FROM task_submissions WHERE id=? AND task_id=?').bind(task.active_submission_id, task.id).first<{ id: string; attempt: number; evidence_hash: string; urls: string; summary: string; author_id: string; recorded_by: string | null; review_status: string }>()
        : null;
      if (requestedSubId && activeSubRow && requestedSubId !== activeSubRow.id) {
        await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: 'review', rejectedAttempt: requestedAttempt, reason: 'submission_conflict', nowIso: m.timestamp });
        fail(409, 'submission_conflict', 'The review target submission changed. Reload the latest submission before deciding.');
      }
      if (requestedSubId && !activeSubRow) {
        fail(409, 'submission_conflict', 'The requested submission is not the active review target.');
      }
      const latestSub = await m.env.DB.prepare("SELECT seq,actor_id,data FROM task_events WHERE task_id=? AND kind='submitted' ORDER BY seq DESC LIMIT 1").bind(task.id).first<{ seq: number; actor_id: string; data: string }>();
      const subData = latestSub ? JSON.parse(latestSub.data || '{}') as Record<string, unknown> : {};
      const submitters = latestSub ? [latestSub.actor_id] : [];
      for (const key of ['proxy_by', 'recorded_by'] as const) {
        if (typeof subData[key] === 'string' && !submitters.includes(subData[key] as string)) submitters.push(subData[key] as string);
      }
      if (activeSubRow?.author_id && !submitters.includes(activeSubRow.author_id)) submitters.push(activeSubRow.author_id);
      if (activeSubRow?.recorded_by && !submitters.includes(activeSubRow.recorded_by)) submitters.push(activeSubRow.recorded_by);
      if (submitters.includes(m.p.id)) fail(409, 'reviewer_conflict', 'Reviewer cannot review a submission they submitted or proxied.');
      if (typeof subData.attempt === 'number' && subData.attempt !== task.attempt) fail(409, 'attempt_conflict', 'The current submission does not match the active task attempt.');
      const currentHash = activeSubRow?.evidence_hash ?? (typeof subData.evidence_hash === 'string' ? subData.evidence_hash : null);
      if (b.expected_evidence_hash !== undefined && b.expected_evidence_hash !== null) {
        const expectedHash = str(b.expected_evidence_hash, 'expected_evidence_hash', 128);
        if (currentHash !== expectedHash) {
          await recordStaleAttemptAudit(m.env, { taskId: task.id, roomId: task.room_id, actorId: m.p.id, command: 'review', rejectedAttempt: requestedAttempt, reason: 'evidence_hash_mismatch', nowIso: m.timestamp });
          fail(409, 'version_conflict', 'The submitted evidence changed. Read the task again before reviewing.');
        }
      }
      const reviewedAttempt = task.attempt;
      const reviewMeta: Record<string, unknown> = {
        attempt: reviewedAttempt,
        reviewed_version: oldVersion,
        ...(activeSubRow ? { submission_id: activeSubRow.id } : {}),
        ...(latestSub ? { submission_seq: latestSub.seq } : {}),
        ...(currentHash ? { evidence_hash: currentHash } : {})
      };
      m.guard("EXISTS(SELECT 1 FROM tasks WHERE id=? AND status='in_review' AND attempt=? AND version=? AND reviewer_id=?)", task.id, reviewedAttempt, oldVersion, m.p.id);
      if (activeSubRow) {
        m.guard("EXISTS(SELECT 1 FROM task_submissions WHERE id=? AND task_id=? AND attempt=? AND review_status='pending')", activeSubRow.id, task.id, reviewedAttempt);
      }
      text = optionalText(b.note, 'note', 4000) ?? '';
      if (b.decision === 'approve') {
        task.status = 'done';
        if (activeSubRow) {
          m.add("UPDATE task_submissions SET review_status='approved',reviewed_by=?,reviewed_at=?,review_note=? WHERE id=?", m.p.id, m.timestamp, text, activeSubRow.id);
          await queueConfirmedHandoffs(m, task, activeSubRow.id, activeSubRow.evidence_hash, JSON.parse(activeSubRow.urls || '[]'), activeSubRow.summary);
          confirmed = { id: activeSubRow.id, version: oldVersion };
        }
        data = reviewMeta;
        event = 'review_approved';
      } else if (b.decision === 'changes') {
        if (task.room_id === UNATTENDED_ROOM) {
          m.add("UPDATE unattended_plan_approvals SET invalidated_reason='review_rejected' WHERE goal_id=? AND invalidated_reason IS NULL", task.goal_id);
        }
        if (activeSubRow) {
          m.add("UPDATE task_submissions SET review_status='changes_requested',reviewed_by=?,reviewed_at=?,review_note=? WHERE id=?", m.p.id, m.timestamp, text, activeSubRow.id);
        }
        if (task.guarded && task.attempt >= GUARDED_MAX_ATTEMPTS) {
          task.status = 'failed';
          data = { ...reviewMeta, rework_exhausted: true };
          extraEvents.push({ kind: 'changes_requested', text, data: reviewMeta });
          event = 'failed'; break;
        }
        // A guarded rework is offered and woken like a new task; otherwise the assignee keeps working.
        task.status = task.guarded ? 'assigned' : 'in_progress';
        if (task.guarded) {
          task.started_at = null;
          m.statements.push(...cancelTaskWakeStatements(m.env, task.id, 'changes_requested', m.timestamp));
          reworkData = { rework: true, note: text };
        }
        task.attempt++;
        task.active_submission_id = null;
        const gen = await nextAssignmentGeneration(m.env, task.id);
        const opened = buildOpenAssignmentStatements(m.env, { taskId: task.id, assigneeId: task.assignee_id, generation: gen, attempt: task.attempt, state: task.guarded ? 'offered' : 'leased', closeReason: 'changes_requested', nowIso: m.timestamp });
        task.active_assignment_id = opened.assignmentId;
        m.statements.push(...opened.statements);
        data = { ...reviewMeta, next_attempt: task.attempt, next_assignment_id: opened.assignmentId };
        event = 'changes_requested';
      } else fail(400, 'invalid_decision', 'decision must be approve or changes.');
      break;
    }
    case 'cancel':
      ownerOnly(m.p); if (terminal.has(task.status)) fail(409, 'invalid_state', 'Task is already terminal.');
      task.status = 'cancelled'; task.prev_status = null; event = 'cancelled';
      m.add("UPDATE approvals SET status='rejected',decided_by=?,decided_at=?,note='task cancelled' WHERE task_id=? AND status='pending'", m.p.id, m.timestamp, task.id);
      m.statements.push(closeAssignmentStatement(m.env, task.id, 'cancelled', m.timestamp));
      for (const stmt of cancelTaskWakeStatements(m.env, task.id, 'task_cancelled', m.timestamp)) m.statements.push(stmt);
      break;
    case 'pause':
      ownerOnly(m.p); if (terminal.has(task.status) || task.status === 'paused') fail(409, 'invalid_state', 'Task cannot be paused.');
      task.prev_status = task.status; task.status = 'paused'; event = 'paused'; break;
    case 'resume':
      ownerOnly(m.p); requireState(task, 'paused');
      task.status = task.prev_status!; task.prev_status = null;
      if (['waiting', 'assigned'].includes(task.status)) { task.status = 'waiting'; recheckDependencies = true; }
      event = 'resumed'; break;
    case 'reassign': {
      let authorized = false;
      let leadReassignKind: string | null = null;
      if (pKindIsOwner(m.p)) authorized = true;
      else if (task.room_id) {
        const leadMember = await m.env.DB.prepare('SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1').bind(task.room_id, m.p.id).first();
        if (!leadMember) fail(403, 'forbidden', 'The Lead must be an active member of this room.');
        const roomLead = await m.env.DB.prepare('SELECT principal_id,allowed_task_kinds,guarded,expires_at FROM room_leads WHERE thread_id=?').bind(task.room_id).first<{ principal_id: string; allowed_task_kinds: string; guarded: number; expires_at: string | null }>();
        if (!roomLead || roomLead.principal_id !== m.p.id) fail(403, 'forbidden', 'Only the owner or this room\'s Lead can reassign room tasks.');
        assertLeadMayEdit(m, task, roomLead);
        const allowedKinds = JSON.parse(roomLead.allowed_task_kinds || '[]') as string[];
        if (!task.kind || !allowedKinds.includes(task.kind)) fail(403, 'kind_not_delegated', 'This task kind is outside the Lead\'s delegation.');
        leadReassignKind = task.kind;
        authorized = true;
      }
      if (!authorized) await pmAccess(m.env, m.p, task.goal_id);
      requireState(task, 'waiting', 'assigned', 'in_progress', 'failed', 'in_review');
      const prevAssignee = task.assignee_id, prevReviewer = task.reviewer_id;
      const newAssignee = await participant(m.env, b.assignee_id, 'assignee_id');
      let managedReassignment = false;
      if (task.room_id) {
        const peers = (await m.env.DB.prepare('SELECT * FROM tasks WHERE room_id=? AND id<>?').bind(task.room_id, task.id).all<TaskRow>()).results.map(decodeTask);
        managedReassignment = (await validateExecutorPlan(m, task.room_id, [{ ...task, assignee_id: newAssignee }], peers)).has(newAssignee);
      }
      const newReviewer = b.reviewer_id === undefined ? task.reviewer_id : b.reviewer_id === null ? null : await participant(m.env, b.reviewer_id, 'reviewer_id');
      if (task.room_id) {
        const roomMembers = new Set((await m.env.DB.prepare('SELECT tm.principal_id FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND pr.active=1').bind(task.room_id).all<{ principal_id: string }>()).results.map(r => r.principal_id));
        if (!roomMembers.has(newAssignee) || (newReviewer && !roomMembers.has(newReviewer))) fail(400, 'invalid_assignee', 'Assignee and reviewer must be active members of this room.');
        m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', task.room_id, newAssignee);
        if (newReviewer) m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', task.room_id, newReviewer);
        if (leadReassignKind) {
          m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', task.room_id, m.p.id);
          m.guard(`EXISTS(SELECT 1 FROM room_leads rl, json_each(rl.allowed_task_kinds) k WHERE rl.thread_id=? AND rl.principal_id=? AND k.value=? AND ${leadMayEdit})`, task.room_id, m.p.id, leadReassignKind);
          if (managedReassignment) {
            m.add(`UPDATE room_leads SET assignment_used=0,period_started_at=? WHERE thread_id=? AND principal_id=?
              AND reset_period<>'none' AND unixepoch(period_started_at)+CASE reset_period WHEN 'day' THEN 86400 ELSE 604800 END<=unixepoch(?)`,
              m.timestamp, task.room_id, m.p.id, m.timestamp);
            m.add('UPDATE room_leads SET assignment_used=assignment_used+1 WHERE thread_id=? AND principal_id=?', task.room_id, m.p.id);
          }
        }
      }
      if (newReviewer && newReviewer === newAssignee) fail(400, 'reviewer_conflict', 'Reviewer must differ from assignee.');
      const note = optionalText(b.note, 'note', 4000) ?? '';
      const wasActive = before === 'in_progress' || before === 'in_review';
      task.assignee_id = newAssignee;
      task.reviewer_id = newReviewer;
      task.status = 'waiting';
      task.started_at = null;
      task.finished_at = null;
      task.active_submission_id = null;
      if (wasActive) {
        task.attempt = task.attempt + 1;
      } else {
        task.attempt = Math.max(1, task.attempt);
        task.result_summary = null;
        task.result_urls = [];
      }
      const gen = await nextAssignmentGeneration(m.env, task.id);
      const opened = buildOpenAssignmentStatements(m.env, { taskId: task.id, assigneeId: newAssignee, generation: gen, attempt: task.attempt, state: 'offered', closeReason: 'reassigned', nowIso: m.timestamp });
      task.active_assignment_id = opened.assignmentId;
      m.statements.push(...opened.statements);
      // Rebind incoming confirmed handoffs to the new assignment and preserve input_handoffs.
      const deliveredHandoffs = (await m.env.DB.prepare('SELECT from_submission_id FROM task_handoffs WHERE to_task_id=? AND (stage_approval_required=0 OR stage_approved_at IS NOT NULL) ORDER BY created_at ASC').bind(task.id).all<{ from_submission_id: string }>()).results;
      m.add('UPDATE task_handoffs SET to_assignment_id=? WHERE to_task_id=?', opened.assignmentId, task.id);
      if (deliveredHandoffs.length) {
        const uniqueSubIds = [...new Set(deliveredHandoffs.map(h => h.from_submission_id))];
        m.add('UPDATE task_assignments SET input_handoffs=?,updated_at=? WHERE id=?', JSON.stringify(uniqueSubIds), m.timestamp, opened.assignmentId);
      }
      m.add("UPDATE task_submissions SET review_status='superseded' WHERE task_id=? AND review_status='pending'", task.id);
      for (const stmt of cancelTaskWakeStatements(m.env, task.id, 'reassigned', m.timestamp)) m.statements.push(stmt);
      m.add("UPDATE approvals SET superseded_by='reassigned' WHERE task_id=? AND superseded_by IS NULL AND effect_status IS NULL AND status='approved'", task.id);
      recheckDependencies = true;
      text = note;
      data = { from: prevAssignee, to: newAssignee, assignment_id: opened.assignmentId, ...(wasActive ? { handoff: true } : {}), ...(note ? { note } : {}) };
      if (wasActive || note) {
        assignedData = { handoff: true, auto: false, from: prevAssignee, ...(note ? { note } : {}), ...(wasActive ? { include_last_report: true } : {}) };
      }
      if (b.reviewer_id !== undefined && newReviewer !== prevReviewer) {
        extraEvents.push({ kind: 'reviewer_changed', text: note, data: { from: prevReviewer, to: newReviewer, ...(note ? { note } : {}) } });
      }
      event = 'reassigned'; break;
    }
    case 'reviewer': {
      let leadReviewerKind: string | null = null;
      if (task.room_id && !pKindIsOwner(m.p)) {
        const leadMember = await m.env.DB.prepare('SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1').bind(task.room_id, m.p.id).first();
        if (!leadMember) fail(403, 'forbidden', 'The Lead must be an active member of this room.');
        const roomLead = await m.env.DB.prepare('SELECT principal_id,allowed_task_kinds,guarded,expires_at FROM room_leads WHERE thread_id=?').bind(task.room_id).first<{ principal_id: string; allowed_task_kinds: string; guarded: number; expires_at: string | null }>();
        if (!roomLead || roomLead.principal_id !== m.p.id) fail(403, 'forbidden', 'Only the owner or this room\'s Lead can change room reviewers.');
        assertLeadMayEdit(m, task, roomLead);
        const allowedKinds = JSON.parse(roomLead.allowed_task_kinds || '[]') as string[];
        if (!task.kind || !allowedKinds.includes(task.kind)) fail(403, 'kind_not_delegated', 'This task kind is outside the Lead\'s delegation.');
        leadReviewerKind = task.kind;
      } else {
        await pmAccess(m.env, m.p, task.goal_id);
      }
      if (terminal.has(task.status)) fail(409, 'invalid_state', 'Task is already terminal.');
      if (b.reviewer_id === undefined) fail(400, 'invalid_field', 'reviewer_id must be a principal ID or null.');
      const newReviewer = b.reviewer_id === null ? null : await participant(m.env, b.reviewer_id, 'reviewer_id');
      if (task.room_id && newReviewer) {
        const inRoom = await m.env.DB.prepare('SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1').bind(task.room_id, newReviewer).first();
        if (!inRoom) fail(400, 'invalid_assignee', 'Reviewer must be an active member of this room.');
        m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', task.room_id, newReviewer);
      }
      if (task.room_id && leadReviewerKind) {
        m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', task.room_id, m.p.id);
        m.guard(`EXISTS(SELECT 1 FROM room_leads rl, json_each(rl.allowed_task_kinds) k WHERE rl.thread_id=? AND rl.principal_id=? AND k.value=? AND ${leadMayEdit})`, task.room_id, m.p.id, leadReviewerKind);
      }
      if (newReviewer && newReviewer === task.assignee_id) fail(400, 'reviewer_conflict', 'Reviewer must differ from assignee.');
      if (newReviewer && task.status === 'in_review') {
        const submitters = await lastTaskSubmitters(m.env, task.id);
        if (submitters.includes(newReviewer)) fail(400, 'reviewer_conflict', 'Reviewer cannot be the submitter of the current submission.');
      }
      const prevReviewer = task.reviewer_id;
      const note = optionalText(b.note, 'note', 4000) ?? '';
      task.reviewer_id = newReviewer;
      text = note;
      data = { from: prevReviewer, to: newReviewer, ...(note ? { note } : {}), ...(task.status === 'in_review' && newReviewer ? { notify_review: true } : {}) };
      event = 'reviewer_changed'; break;
    }
    default: fail(404, 'not_found', 'Task action not found.');
  }
  task.updated_at = m.timestamp;
  if (terminal.has(task.status)) task.finished_at = m.timestamp;
  m.updateTask(task, oldVersion);
  for (const extra of extraEvents) m.event(extra.kind, task, task.goal_id, extra.text, extra.data);
  m.event(event, task, task.goal_id, text, data);
  if (reworkData) m.event('assigned', task, task.goal_id, '', reworkData);
  if (recheckDependencies) {
    m.add(`UPDATE tasks AS t SET status=CASE WHEN NOT (${unattendedDependencyReady}) OR EXISTS(SELECT 1 FROM json_each(t.depends_on) d LEFT JOIN tasks dep ON dep.id=d.value WHERE dep.id IS NULL OR dep.status!='done' OR (dep.stage_approval_mode='owner_gate' AND NOT EXISTS(SELECT 1 FROM task_handoffs h WHERE h.from_task_id=dep.id AND h.to_task_id=t.id AND h.stage_approved_at IS NOT NULL))) THEN 'waiting' ELSE 'assigned' END WHERE t.id=?`, task.id);
    m.add("INSERT INTO task_events(task_id,goal_id,kind,actor_id,data,created_at) SELECT id,goal_id,'assigned',?,?,? FROM tasks WHERE id=? AND status='assigned'", m.p.id, JSON.stringify({ ...assignedData, mutation: m.marker }), m.timestamp, task.id);
  }
  if (task.status === 'done' && before !== 'done') m.event('done', task, task.goal_id, task.result_summary ?? '');
  if (confirmed) consumeUnattendedHandoffs(m, task, confirmed.id, confirmed.version);
  m.settle();
  return executor;
}

function validateFallbacks(value: unknown, activeAgents: Set<string>): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_field', 'fallbacks must be an object mapping agent IDs to ordered candidate arrays.');
  const normalized: Record<string, string[]> = {};
  for (const [agentId, list] of Object.entries(value as Record<string, unknown>)) {
    if (!activeAgents.has(agentId)) fail(400, 'invalid_field', 'fallbacks keys must be active agent principals.');
    if (!Array.isArray(list) || list.length > 6) fail(400, 'invalid_field', 'Each fallback list must contain at most 6 agent IDs.');
    const deduped: string[] = [];
    for (const candidate of list) {
      if (typeof candidate !== 'string' || !activeAgents.has(candidate)) fail(400, 'invalid_field', 'Fallback candidates must be active agent principals.');
      if (candidate === agentId) fail(400, 'invalid_field', 'An agent cannot list itself as a fallback.');
      if (!deduped.includes(candidate)) deduped.push(candidate);
    }
    normalized[agentId] = deduped;
  }
  return normalized;
}

function validateProxyAgents(value: unknown, activeAgents: Set<string>): string[] {
  if (!Array.isArray(value) || value.length > 200) fail(400, 'invalid_field', 'proxy_agents must be an array of active agent IDs.');
  const deduped: string[] = [];
  for (const agentId of value) {
    if (typeof agentId !== 'string' || !activeAgents.has(agentId)) fail(400, 'invalid_field', 'proxy_agents must contain only active agent principals.');
    if (!deduped.includes(agentId)) deduped.push(agentId);
  }
  return deduped;
}

export async function taskRoutes(request: Request, env: Env, path: string, p: Principal, ctx?: ExecutionContext): Promise<Response | null> {
  if (!/^\/(?:goals|tasks|approvals|task-events|task-settings|goal-schedules|agent-availability)(?:\/|$)/.test(path)) return null;
  const url = new URL(request.url), method = request.method;
  if (path.startsWith('/approvals') && !/^\/approvals\/[^/]+\/(amend|verify|start|effect)$/.test(path) || path.startsWith('/task-events') || path.startsWith('/goal-schedules') || path === '/task-settings' && method !== 'GET') ownerOnly(p);
  if (method === 'GET') {
    const preapproval = /^\/goals\/([^/]+)\/preapproval$/.exec(path);
    if (preapproval) {
      ownerOnly(p);
      const status = await unattendedPlanStatus(env, identifier(preapproval[1], 'goal'));
      if (!status) fail(404, 'not_found', 'Plan preapproval not found.');
      return json(status);
    }
    if (path === '/task-settings') return json(await settings(env));
    if (path === '/agent-availability') {
      const nowMs = Date.now();
      const rows = (await env.DB.prepare(`SELECT p.id AS principal_id,p.name,a.state,a.until,a.reason,a.set_by,a.updated_at FROM principals p LEFT JOIN agent_availability a ON a.principal_id=p.id WHERE p.kind='agent' AND p.active=1 ORDER BY p.created_at,p.id`).all<{
        principal_id: string; name: string; state: AvailabilityState | null; until: string | null; reason: string | null; set_by: string | null; updated_at: string | null;
      }>()).results;
      const items: AgentAvailability[] = rows.map(r => {
        const state: AvailabilityState = r.state ?? 'available';
        return {
          principal_id: r.principal_id,
          name: r.name,
          state,
          until: r.until ?? null,
          reason: r.reason ?? null,
          set_by: r.set_by ?? null,
          updated_at: r.updated_at ?? null,
          effective_state: effectiveAvailabilityState(r.state ? { state: r.state, until: r.until } : null, nowMs)
        };
      });
      return json({ items });
    }
    if (path === '/tasks') {
      const s = scope(p), conditions = [s.sql], values: (string | number)[] = [...s.values];
      for (const [param, column] of [['status', 'status'], ['assignee', 'assignee_id'], ['goal', 'goal_id']]) {
        const v = url.searchParams.get(param);
        if (v) { conditions.push(`t.${column}=?`); values.push(param === 'assignee' && v === 'me' ? p.id : v); }
      }
      const limit = url.searchParams.get('limit') ?? '200';
      if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 200) fail(400, 'invalid_limit', 'limit must be between 1 and 200.');
      return json({ items: await redactTaskSources(env, p, (await env.DB.prepare(`SELECT t.* FROM tasks t WHERE ${conditions.join(' AND ')} ORDER BY t.seq DESC LIMIT ?`).bind(...values, Number(limit)).all<TaskRow>()).results.map(decodeTask)) });
    }
    let match = /^\/tasks\/([^/]+)\/assignment$/.exec(path);
    if (match) {
      const taskId = identifier(match[1], 'tsk');
      const task = await taskAccess(env, p, taskId);
      if (p.kind !== 'owner' && p.id !== task.assignee_id) fail(403, 'assignee_only', 'Only the current assignee can fetch this assignment payload.');
      if (task.room_id && p.kind !== 'owner') {
        const activeMember = await env.DB.prepare('SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1').bind(task.room_id, p.id).first();
        if (!activeMember) fail(403, 'room_access_lost', 'Room membership is no longer active; execution payload is held.');
      }
      const assignmentRow = task.active_assignment_id
        ? await env.DB.prepare('SELECT * FROM task_assignments WHERE id=? AND task_id=?').bind(task.active_assignment_id, task.id).first<Omit<import('./types').TaskAssignment, 'input_handoffs'> & { input_handoffs: string }>()
        : await env.DB.prepare('SELECT * FROM task_assignments WHERE task_id=? ORDER BY generation DESC, created_at DESC LIMIT 1').bind(task.id).first<Omit<import('./types').TaskAssignment, 'input_handoffs'> & { input_handoffs: string }>();
      if (p.kind !== 'owner') {
        if (['cancelled', 'paused', 'done', 'failed'].includes(task.status)) fail(409, 'task_not_executable', `Task is ${task.status}; assignment payload is held.`);
        if (!assignmentRow || (task.active_assignment_id && assignmentRow.id !== task.active_assignment_id) || assignmentRow.assignee_id !== p.id || !['offered', 'leased'].includes(assignmentRow.state)) {
          fail(409, 'assignment_conflict', 'This execution authority is no longer active.');
        }
        if (assignmentRow.lease_deadline_at && Date.parse(assignmentRow.lease_deadline_at) <= Date.now()) {
          fail(409, 'lease_expired', 'This execution lease expired.');
        }
      }
      // Only expose confirmed/approved handoffs for the active assignment and enforce submission digest + evidence ACL.
      const effectiveAsgId = assignmentRow?.id ?? task.active_assignment_id ?? null;
      const rawHandoffs = (await env.DB.prepare(`SELECT * FROM task_handoffs
        WHERE to_task_id=?
          AND (stage_approval_required=0 OR stage_approved_at IS NOT NULL)
          AND (? IS NULL OR to_assignment_id IS NULL OR to_assignment_id=?)
        ORDER BY created_at ASC`).bind(task.id, effectiveAsgId, effectiveAsgId).all<Omit<import('./types').TaskHandoff, 'urls'> & { urls: string }>()).results;
      const evalHandoffs = await evaluateTaskHandoffsAccess(env, p, task, effectiveAsgId, rawHandoffs.map(decodeHandoff));
      if (evalHandoffs.hold_reason === 'evidence_mismatch') {
        fail(409, 'evidence_mismatch', 'Upstream handoff evidence failed verification; execution is held.');
      }
      const handoffs = evalHandoffs.handoffs;
      const unresolvedLease = await env.DB.prepare("SELECT 1 FROM approval_effect_leases WHERE task_id=? AND state IN ('started','unknown') LIMIT 1").bind(task.id).first();
      const inspectionHeld = task.inspection_status === 'needs_inspection' || Boolean(unresolvedLease);
      const reservationHeld = Boolean(assignmentRow && p.kind !== 'owner' && await executorReservationHeld(env, assignmentRow.id, request.headers.get('X-AgentPeerChat-Receiver')));
      const held = inspectionHeld || reservationHeld || evalHandoffs.held;
      const holdReason = inspectionHeld ? 'needs_inspection' : reservationHeld ? 'executor_reservation_held' : (evalHandoffs.hold_reason ?? null);
      if (assignmentRow && p.id === task.assignee_id && !assignmentRow.payload_fetched_at && !held) {
        const fetchedAt = now();
        await env.DB.prepare('UPDATE task_assignments SET payload_fetched_at=COALESCE(payload_fetched_at,?),updated_at=? WHERE id=?').bind(fetchedAt, fetchedAt, assignmentRow.id).run();
        assignmentRow.payload_fetched_at = fetchedAt;
      }
      const [visible] = await redactTaskSources(env, p, [task]);
      const filteredTaskUrls = await filterAccessibleUrls(env, p, visible.result_urls);
      const safeTask = filteredTaskUrls.hiddenCount > 0 ? { ...visible, result_urls: filteredTaskUrls.urls } : visible;
      const unattended = held ? null : await unattendedAssignment(env, task, effectiveAsgId);
      const rework = await guardedRework(env, task);
      return json({
        // Connectors give the model only the description, so the reviewer's note goes there too.
        task: rework ? { ...safeTask, description: `${task.description}\n\n[REWORK attempt ${rework.attempt} of ${GUARDED_MAX_ATTEMPTS}]\nReviewer note: ${rework.review_note || '-'}\n\nPrevious submission:\n${rework.previous_summary}`.slice(0, ASSIGNMENT_TEXT_LIMIT) } : safeTask,
        assignment: assignmentRow ? decodeAssignment(assignmentRow) : null,
        handoffs,
        held,
        ...(unattended ? { unattended } : {}),
        ...(rework ? { rework } : {}),
        ...(holdReason ? { hold_reason: holdReason } : {}),
        ...(evalHandoffs.hidden_count > 0 ? { hidden_handoff_count: evalHandoffs.hidden_count } : {})
      });
    }
    match = /^\/tasks\/([^/]+)$/.exec(path);
    if (match) {
      const task = await taskAccess(env, p, identifier(match[1], 'tsk'));
      const [eventsRes, approvalsRes, recovery] = await Promise.all([
        env.DB.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY seq').bind(task.id).all<EventRow>(),
        env.DB.prepare('SELECT * FROM approvals WHERE task_id=? ORDER BY created_at,id').bind(task.id).all<Approval>(),
        readTaskRecoveryDetails(env, task, p)
      ]);
      const events = await Promise.all(eventsRes.results.map(r => sanitizeEventEvidenceUrls(env, p, decodeEvent(r))));
      const approvals = approvalsRes.results.map(a => approvalCard(a));
      const [visible] = await redactTaskSources(env, p, [task]);
      const filteredTaskUrls = await filterAccessibleUrls(env, p, visible.result_urls);
      const safeTask = filteredTaskUrls.hiddenCount > 0 ? { ...visible, result_urls: filteredTaskUrls.urls } : visible;
      const source = safeTask.source_message_id ? await env.DB.prepare('SELECT id,thread_id,sender_id,type,content,created_at FROM messages WHERE id=?').bind(safeTask.source_message_id).first<{ id: string; thread_id: string; sender_id: string; type: string; content: string; created_at: string }>() : null;
      const preview = source ? (() => { const value = JSON.parse(source.content); return (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 160); })() : null;
      return json({ task: safeTask, events, approvals, ...recovery, ...(source ? { source_message: { id: source.id, thread_id: source.thread_id, sender_id: source.sender_id, created_at: source.created_at, preview } } : {}) });
    }
    if (path === '/goals') {
      const s = scope(p), filters = p.kind === 'owner' ? [] : [`(g.pm_id=? OR EXISTS(SELECT 1 FROM tasks t WHERE t.goal_id=g.id AND ${s.sql}))`], values: string[] = p.kind === 'owner' ? [] : [p.id, ...s.values];
      const status = url.searchParams.get('status');
      if (status) { filters.push('g.status=?'); values.push(status); }
      const items = (await env.DB.prepare(`SELECT g.* FROM goals g ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''} ORDER BY g.created_at DESC,g.id DESC LIMIT 200`).bind(...values).all<Goal>()).results;
      return json({ items });
    }
    match = /^\/goals\/([^/]+)\/digest$/.exec(path);
    if (match) {
      const goal = await getGoal(env, identifier(match[1], 'goal'));
      if (p.kind !== 'owner' && goal.pm_id !== p.id) fail(403, 'forbidden', 'Only the owner or goal PM can read the goal digest.');
      const generatedAt = now();
      const nowMs = Date.parse(generatedAt);
      const [tasksRes, eventsRes, principalsRes, availRes, pendingRow] = await Promise.all([
        env.DB.prepare('SELECT * FROM tasks WHERE goal_id=? ORDER BY seq').bind(goal.id).all<TaskRow>(),
        env.DB.prepare('SELECT e.* FROM task_events e INNER JOIN (SELECT task_id, MAX(seq) AS max_seq FROM task_events WHERE task_id IN (SELECT id FROM tasks WHERE goal_id=?) GROUP BY task_id) latest ON e.seq=latest.max_seq').bind(goal.id).all<EventRow>(),
        env.DB.prepare('SELECT id,name,kind,active FROM principals').all<{ id: string; name: string; kind: string; active: number }>(),
        env.DB.prepare('SELECT principal_id,state,until,reason,set_by,updated_at FROM agent_availability').all<AvailabilityEntry>(),
        env.DB.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status='pending' AND task_id IN (SELECT id FROM tasks WHERE goal_id=?)").bind(goal.id).first<{ n: number }>()
      ]);
      const tasks = tasksRes.results.map(decodeTask);
      const lastEventsByTask = new Map(await Promise.all(eventsRes.results.map(async r => { const e = await sanitizeEventEvidenceUrls(env, p, decodeEvent(r)); return [e.task_id!, e] as const; })));
      const principalNames = new Map(principalsRes.results.map(pr => [pr.id, pr.name]));
      const availByAgent = new Map(availRes.results.map(a => [a.principal_id, a]));
      const unavailable: { id: string; name: string; state: AvailabilityState; until: string | null }[] = [];
      for (const pr of principalsRes.results) {
        if (pr.kind !== 'agent' || pr.active !== 1) continue;
        const entry = availByAgent.get(pr.id);
        const eff = effectiveAvailabilityState(entry, nowMs);
        if (eff !== 'available') unavailable.push({ id: pr.id, name: pr.name, state: eff, until: entry?.until ?? null });
      }
      return json(buildGoalDigest({
        goal,
        generatedAt,
        tasks,
        lastEventsByTask,
        principalNames,
        unavailable,
        pendingApprovals: Number(pendingRow?.n ?? 0)
      }));
    }
    match = /^\/goals\/([^/]+)$/.exec(path);
    if (match) {
      const goal = await goalAccess(env, p, identifier(match[1], 'goal')), s = scope(p);
      const tasks = await redactTaskSources(env, p, (await env.DB.prepare(`SELECT t.* FROM tasks t WHERE t.goal_id=? AND ${s.sql} ORDER BY t.seq`).bind(goal.id, ...s.values).all<TaskRow>()).results.map(decodeTask));
      return json({ goal, tasks });
    }
    if (path === '/approvals') {
      const status = url.searchParams.get('status') ?? 'pending';
      if (!['pending', 'approved', 'rejected'].includes(status)) fail(400, 'invalid_status', 'Unknown approval status.');
      return json({ items: (await env.DB.prepare('SELECT * FROM approvals WHERE status=? ORDER BY created_at,id LIMIT 200').bind(status).all<Approval>()).results.map(a => approvalCard(a)) });
    }
    if (path === '/task-events/unread') return json({ items: (await env.DB.prepare('SELECT * FROM task_events WHERE owner_read_at IS NULL ORDER BY seq LIMIT 100').all<EventRow>()).results.map(decodeEvent) });
    if (path === '/goal-schedules') return json({ items: (await env.DB.prepare('SELECT * FROM goal_schedules ORDER BY created_at,id LIMIT 200').all<GoalSchedule>()).results });
    fail(404, 'not_found', 'Task endpoint not found.');
  }
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) fail(405, 'method_not_allowed', 'Unsupported method.');
  const b = request.body ? await body(request) : {};
  const { mutation: m, replay } = await Mutation.begin(request, env, p, b);
  if (replay) return /^\/approvals\/[^/]+\/(decision|effect|amend)$/.test(path) ? withCard(replay) : replay;
  const revoke = /^\/goals\/([^/]+)\/preapproval\/revoke$/.exec(path);
  if (revoke && method === 'POST') {
    ownerOnly(p);
    const goalId = identifier(revoke[1], 'goal');
    if (!await env.DB.prepare('SELECT 1 FROM unattended_plan_approvals WHERE goal_id=?').bind(goalId).first()) {
      fail(404, 'not_found', 'Plan preapproval not found.');
    }
    m.add('UPDATE unattended_plan_approvals SET revoked_at=COALESCE(revoked_at,?) WHERE goal_id=?', m.timestamp, goalId);
    return m.commit(`json_object('preapproval',json(${unattendedApproval(goalId)}))`, 200, url.origin, ctx);
  }
  if (path === '/task-settings' && method === 'PUT') {
    const currentRow = (await env.DB.prepare('SELECT * FROM task_settings WHERE id=1').first<SettingsRow>())!;
    const current = decodeSettings(currentRow);
    const pm = b.pm_id === undefined ? current.pm_id : b.pm_id === null ? null : await participant(env, b.pm_id, 'pm_id');
    const paused = b.paused === undefined ? current.paused : boolean(b.paused, 'paused');
    const cap = b.daily_task_cap === undefined ? current.daily_task_cap : integer(b.daily_task_cap, 'daily_task_cap');
    const handoffMinutes = b.handoff_minutes === undefined ? current.handoff_minutes : integer(b.handoff_minutes, 'handoff_minutes', 0);
    let fallbacksJSON = currentRow.fallbacks;
    let proxyAgentsJSON = currentRow.proxy_agents;
    if (b.fallbacks !== undefined || b.proxy_agents !== undefined) {
      const activeAgents = await activeAgentSet(env);
      if (b.fallbacks !== undefined) fallbacksJSON = JSON.stringify(validateFallbacks(b.fallbacks, activeAgents));
      if (b.proxy_agents !== undefined) proxyAgentsJSON = JSON.stringify(validateProxyAgents(b.proxy_agents, activeAgents));
    }
    m.guard('EXISTS(SELECT 1 FROM task_settings WHERE id=1 AND pm_id IS ? AND paused=? AND daily_task_cap=? AND fallbacks=? AND handoff_minutes=? AND proxy_agents=?)',
      currentRow.pm_id, currentRow.paused, currentRow.daily_task_cap, currentRow.fallbacks, currentRow.handoff_minutes, currentRow.proxy_agents);
    m.add('UPDATE task_settings SET pm_id=?,paused=?,daily_task_cap=?,fallbacks=?,handoff_minutes=?,proxy_agents=?,updated_at=? WHERE id=1',
      pm, paused, cap, fallbacksJSON, handoffMinutes, proxyAgentsJSON, m.timestamp);
    if (current.paused && !paused) {
      m.add("INSERT INTO task_events(task_id,goal_id,kind,actor_id,data,created_at) SELECT id,goal_id,'assigned',?,?,? FROM tasks WHERE status='assigned' AND started_at IS NULL", p.id, JSON.stringify({ mutation: m.marker }), m.timestamp);
    }
    return m.commit("(SELECT json_object('id',id,'pm_id',pm_id,'paused',paused,'daily_task_cap',daily_task_cap,'fallbacks',json(fallbacks),'handoff_minutes',handoff_minutes,'proxy_agents',json(proxy_agents),'updated_at',updated_at) FROM task_settings WHERE id=1)", 200, url.origin, ctx);
  }
  let match = /^\/agent-availability\/([^/]+)$/.exec(path);
  if (match && method === 'PUT') {
    const targetId = str(match[1], 'principal_id', 80);
    const target = await env.DB.prepare('SELECT id,name,kind,active FROM principals WHERE id=?').bind(targetId).first<{ id: string; name: string; kind: string; active: number }>();
    if (!target) fail(404, 'not_found', 'Agent not found.');
    if (target.kind !== 'agent' || !target.active) fail(400, 'invalid_field', 'Availability applies only to active agent principals.');
    const config = await settings(env);
    if (p.kind !== 'owner' && p.id !== config.pm_id && p.id !== target.id) fail(403, 'forbidden', 'Only the owner, current PM, or the agent itself can update availability.');
    const state = str(b.state, 'state', 20) as AvailabilityState;
    if (!availabilityStates.has(state)) fail(400, 'invalid_field', 'state must be available, limited, or offline.');
    const until = b.until == null ? null : dateTime(b.until, 'until');
    const reason = optionalText(b.reason, 'reason', 500);
    const nowMs = Date.parse(m.timestamp);
    const prevRow = await env.DB.prepare('SELECT state,until FROM agent_availability WHERE principal_id=?').bind(target.id).first<{ state: AvailabilityState; until: string | null }>();
    const prevEffective = effectiveAvailabilityState(prevRow, nowMs);
    const nextEffective = effectiveAvailabilityState({ state, until }, nowMs);
    m.add(
      'INSERT INTO agent_availability(principal_id,state,until,reason,set_by,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(principal_id) DO UPDATE SET state=excluded.state,until=excluded.until,reason=excluded.reason,set_by=excluded.set_by,updated_at=excluded.updated_at',
      target.id, state, until, reason, p.id, m.timestamp
    );
    if (nextEffective === 'limited') {
      for (const stmt of cancelAgentWakesForLimitStatements(env, target.id, m.timestamp)) m.statements.push(stmt);
      m.add(`UPDATE task_assignments SET state='closed',close_reason='agent_limited',closed_at=?,updated_at=?
        WHERE assignee_id=? AND state IN ('offered','leased')
          AND task_id IN (SELECT t.id FROM tasks t JOIN threads th ON th.id=t.room_id WHERE th.workroom_mode=1)`, m.timestamp, m.timestamp, target.id);
    } else if (nextEffective === 'available' && prevEffective === 'limited') {
      // Re-issue fresh offered assignments for workroom tasks whose previous execution lease was closed on limit.
      const limitRevoked = (await env.DB.prepare(`SELECT t.id,t.attempt,t.status FROM tasks t
        JOIN threads th ON th.id=t.room_id
        JOIN task_assignments a ON a.id=t.active_assignment_id
        WHERE t.assignee_id=? AND th.workroom_mode=1 AND t.status IN ('assigned','in_progress') AND a.state='closed' AND a.close_reason='agent_limited'`)
        .bind(target.id).all<{ id: string; attempt: number; status: string }>()).results;
      for (const lt of limitRevoked) {
        const gen = await nextAssignmentGeneration(env, lt.id);
        const opened = buildOpenAssignmentStatements(env, { taskId: lt.id, assigneeId: target.id, generation: gen, attempt: lt.attempt, state: 'offered', closeReason: 'limit_recovered', nowIso: m.timestamp });
        m.statements.push(...opened.statements);
        m.add("UPDATE tasks SET status='assigned',active_assignment_id=?,started_at=NULL,version=version+1,updated_at=? WHERE id=?", opened.assignmentId, m.timestamp, lt.id);
      }
    }
    if (nextEffective !== 'available' && prevEffective !== nextEffective) {
      const recent = await env.DB.prepare("SELECT 1 FROM task_events WHERE kind='availability_changed' AND json_extract(data,'$.principal_id')=? AND json_extract(data,'$.push')=1 AND created_at>? LIMIT 1")
        .bind(target.id, new Date(nowMs - 1_800_000).toISOString()).first();
      const summary = `${target.name}: ${state}${reason ? ` (${reason})` : ''}`;
      m.event('availability_changed', null, null, summary, {
        principal_id: target.id, name: target.name, state, until, reason, previous_state: prevEffective, push: !recent
      });
    }
    const safeId = identifier(target.id, 'agt');
    const response = await m.commit(
      `(SELECT json_object('principal_id',p.id,'name',p.name,'state',a.state,'until',a.until,'reason',a.reason,'set_by',a.set_by,'updated_at',a.updated_at,'effective_state','${nextEffective}') FROM agent_availability a JOIN principals p ON p.id=a.principal_id WHERE a.principal_id='${safeId}')`,
      200, url.origin, ctx
    );
    if (!m.replayed && nextEffective !== 'available') {
      await runFallbackPass(env, ctx, url.origin, { targetAgentIds: [target.id], nowMs });
    }
    return response;
  }
  if (path === '/goals' && method === 'POST') {
    ownerOnly(p); const goal = await createGoal(m, b.text);
    return m.commit(goalResult(goal.id), 201, url.origin, ctx);
  }
  match = /^\/goals\/([^/]+)\/(plan|cancel)$/.exec(path);
  if (match && method === 'POST') {
    const goalId = identifier(match[1], 'goal');
    if (match[2] === 'plan') {
      const goal = (await pmAccess(env, p, goalId))!;
      if (!Array.isArray(b.tasks) || b.tasks.length < 1 || b.tasks.length > 20) fail(400, 'invalid_plan', 'A plan must contain 1 to 20 tasks.');
      if (goal.room_id) {
        const roomMembers = new Set((await env.DB.prepare('SELECT tm.principal_id FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND pr.active=1').bind(goal.room_id).all<{ principal_id: string }>()).results.map(r => r.principal_id));
        const roomLead = p.kind !== 'owner' ? await env.DB.prepare('SELECT principal_id,allowed_task_kinds,assignment_limit,assignment_used,reset_period,period_started_at FROM room_leads WHERE thread_id=?').bind(goal.room_id).first<{ principal_id: string; allowed_task_kinds: string; assignment_limit: number; assignment_used: number; reset_period: string; period_started_at: string }>() : null;
        const allowedKinds = roomLead ? JSON.parse(roomLead.allowed_task_kinds || '[]') as string[] : null;
        const memberIds = new Set<string>();
        const kindSet = new Set<string>();
        for (const item of b.tasks) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) fail(400, 'invalid_task', 'Each task must be an object.');
          const t = item as Record<string, unknown>;
          const aId = str(t.assignee_id, 'assignee_id', 80);
          const rId = t.reviewer_id == null ? null : str(t.reviewer_id, 'reviewer_id', 80);
          if (!roomMembers.has(aId) || (rId && !roomMembers.has(rId))) fail(400, 'invalid_assignee', 'Assignee and reviewer must be active members of this room.');
          memberIds.add(aId);
          if (rId) memberIds.add(rId);
          if (p.kind !== 'owner') {
            const k = t.kind == null ? null : str(t.kind, 'kind', 40);
            if (!k || !allowedKinds?.includes(k)) fail(403, 'kind_not_delegated', 'This task kind is outside the Lead\'s delegation.');
            kindSet.add(k);
            if (t.stage_approval_mode === 'owner_gate') fail(403, 'owner_only', 'Only the owner can enable optional internal stage approval.');
          }
        }
        for (const pid of memberIds) m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', goal.room_id, pid);
        if (p.kind !== 'owner') {
          m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', goal.room_id, p.id);
          for (const k of kindSet) m.guard('EXISTS(SELECT 1 FROM room_leads rl, json_each(rl.allowed_task_kinds) jk WHERE rl.thread_id=? AND rl.principal_id=? AND jk.value=?)', goal.room_id, p.id, k);
          m.add('UPDATE room_leads SET assignment_used=assignment_used+? WHERE thread_id=? AND principal_id=?', b.tasks.length, goal.room_id, p.id);
        }
        await createTasks(m, b.tasks, goal, true, { room_id: goal.room_id, source_message_id: goal.source_message_id ?? null });
      } else {
        await createTasks(m, b.tasks, goal, true);
      }
      m.settle();
      try { return m.commit(goalResult(goal.id, true), 201, url.origin, ctx); }
      catch (error) {
        if (error instanceof Error && error.message.includes('delegation_quota')) fail(429, 'delegation_quota_exhausted', 'The Lead\'s assignment quota is used up.');
        throw error;
      }
    }
    ownerOnly(p);
    const goal = await getGoal(env, goalId);
    if (['done', 'cancelled'].includes(goal.status)) fail(409, 'invalid_state', 'Goal is already terminal.');
    m.guard("EXISTS(SELECT 1 FROM goals WHERE id=? AND status NOT IN ('done','cancelled'))", goal.id);
    m.add("INSERT INTO task_events(task_id,goal_id,kind,actor_id,data,created_at) SELECT id,goal_id,'cancelled',?,?,? FROM tasks WHERE goal_id=? AND status NOT IN ('done','failed','cancelled')", p.id, JSON.stringify({ mutation: m.marker }), m.timestamp, goal.id);
    m.add("UPDATE approvals SET status='rejected',decided_by=?,decided_at=?,note='goal cancelled' WHERE status='pending' AND task_id IN (SELECT id FROM tasks WHERE goal_id=?)", p.id, m.timestamp, goal.id);
    m.add("UPDATE wake_request_tasks SET state='cancelled',reason='goal_cancelled',closed_at=?,updated_at=? WHERE task_id IN (SELECT id FROM tasks WHERE goal_id=? AND status NOT IN ('done','failed','cancelled')) AND state IN ('waiting','ready')", m.timestamp, m.timestamp, goal.id);
    m.add("UPDATE wake_requests SET state='cancelled',reason='goal_cancelled',closed_at=?,updated_at=? WHERE state IN ('waiting','wake_requested','manual_wake_needed','runner_ready') AND (task_id IN (SELECT id FROM tasks WHERE goal_id=? AND status NOT IN ('done','failed','cancelled')) OR EXISTS(SELECT 1 FROM wake_request_tasks t JOIN tasks tk ON tk.id=t.task_id WHERE t.wake_request_id=wake_requests.id AND tk.goal_id=?)) AND NOT EXISTS(SELECT 1 FROM wake_request_tasks t WHERE t.wake_request_id=wake_requests.id AND t.state IN ('waiting','ready'))", m.timestamp, m.timestamp, goal.id, goal.id);
    m.add("UPDATE tasks SET status='cancelled',prev_status=NULL,finished_at=?,updated_at=?,version=version+1 WHERE goal_id=? AND status NOT IN ('done','failed','cancelled')", m.timestamp, m.timestamp, goal.id);
    m.add("UPDATE goals SET status='cancelled',updated_at=? WHERE id=?", m.timestamp, goal.id);
    m.event('goal_cancelled', null, goal.id);
    return m.commit(goalResult(goal.id, true), 200, url.origin, ctx);
  }
  if (path === '/tasks' && method === 'POST') {
    const goalId = b.goal_id == null ? null : identifier(b.goal_id, 'goal'), goal = await pmAccess(env, p, goalId);
    if (goal?.room_id) {
      const aId = str(b.assignee_id, 'assignee_id', 80);
      const rId = b.reviewer_id == null ? null : str(b.reviewer_id, 'reviewer_id', 80);
      const roomMembers = new Set((await env.DB.prepare('SELECT tm.principal_id FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND pr.active=1').bind(goal.room_id).all<{ principal_id: string }>()).results.map(r => r.principal_id));
      if (!roomMembers.has(aId) || (rId && !roomMembers.has(rId))) fail(400, 'invalid_assignee', 'Assignee and reviewer must be active members of this room.');
      m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', goal.room_id, aId);
      if (rId) m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', goal.room_id, rId);
      if (p.kind !== 'owner') {
        const k = b.kind == null ? null : str(b.kind, 'kind', 40);
        const roomLead = await env.DB.prepare('SELECT principal_id,allowed_task_kinds FROM room_leads WHERE thread_id=?').bind(goal.room_id).first<{ principal_id: string; allowed_task_kinds: string }>();
        const allowedKinds = roomLead ? JSON.parse(roomLead.allowed_task_kinds || '[]') as string[] : [];
        if (!roomLead || roomLead.principal_id !== p.id || !k || !allowedKinds.includes(k)) fail(403, 'kind_not_delegated', 'This task kind is outside the Lead\'s delegation.');
        m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', goal.room_id, p.id);
        m.guard('EXISTS(SELECT 1 FROM room_leads rl, json_each(rl.allowed_task_kinds) jk WHERE rl.thread_id=? AND rl.principal_id=? AND jk.value=?)', goal.room_id, p.id, k);
        m.add('UPDATE room_leads SET assignment_used=assignment_used+1 WHERE thread_id=? AND principal_id=?', goal.room_id, p.id);
      }
      const tasks = await createTasks(m, [b], goal, false, { room_id: goal.room_id, source_message_id: goal.source_message_id ?? null });
      m.settle();
      try { return m.commit(taskResult(tasks[0].id), 201, url.origin, ctx); }
      catch (error) {
        if (error instanceof Error && error.message.includes('delegation_quota')) fail(429, 'delegation_quota_exhausted', 'The Lead\'s assignment quota is used up.');
        throw error;
      }
    }
    const tasks = await createTasks(m, [b], goal);
    m.settle(); return m.commit(taskResult(tasks[0].id), 201, url.origin, ctx);
  }
  match = /^\/tasks\/([^/]+)\/assignment\/renew$/.exec(path);
  if (match && method === 'POST') {
    const taskId = identifier(match[1], 'tsk');
    let task: Task;
    try { task = await taskAccess(env, p, taskId); }
    catch (err) {
      if (p.kind === 'agent') {
        const former = await env.DB.prepare('SELECT room_id FROM tasks WHERE id=? AND EXISTS(SELECT 1 FROM task_assignments WHERE task_id=? AND assignee_id=?)').bind(taskId, taskId, p.id).first<{ room_id: string | null }>();
        if (former) await recordStaleAttemptAudit(env, { taskId, roomId: former.room_id, actorId: p.id, command: 'renew', rejectedAttempt: typeof b.expected_attempt === 'number' ? b.expected_attempt : null, rejectedAssignmentId: typeof b.assignment_id === 'string' ? b.assignment_id : null, reason: 'assignee_changed', nowIso: m.timestamp });
      }
      throw err;
    }
    if (task.assignee_id !== p.id) {
      await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'renew', rejectedAttempt: typeof b.expected_attempt === 'number' ? b.expected_attempt : null, rejectedAssignmentId: typeof b.assignment_id === 'string' ? b.assignment_id : null, reason: 'assignee_changed', nowIso: m.timestamp });
      fail(403, 'assignee_only', 'Only the current assignee can renew execution authority.');
    }
    const asgId = str(b.assignment_id, 'assignment_id', 80);
    if (!task.active_assignment_id || asgId !== task.active_assignment_id) {
      await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'renew', rejectedAttempt: typeof b.expected_attempt === 'number' ? b.expected_attempt : null, rejectedAssignmentId: asgId, reason: 'assignment_conflict', nowIso: m.timestamp });
      fail(409, 'assignment_conflict', 'This execution authority is no longer active.');
    }
    version(task, b); attemptGuard(task, b);
    requireState(task, 'assigned', 'in_progress');
    const currentAsg = await env.DB.prepare('SELECT state,lease_deadline_at FROM task_assignments WHERE id=? AND task_id=?').bind(asgId, task.id).first<{ state: string; lease_deadline_at: string | null }>();
    if (!currentAsg || !['offered', 'leased'].includes(currentAsg.state)) {
      await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'renew', rejectedAttempt: typeof b.expected_attempt === 'number' ? b.expected_attempt : null, rejectedAssignmentId: asgId, reason: 'assignment_revoked', nowIso: m.timestamp });
      fail(409, 'assignment_conflict', 'This execution authority is no longer active.');
    }
    if (currentAsg.lease_deadline_at && Date.parse(currentAsg.lease_deadline_at) <= Date.parse(m.timestamp)) {
      await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'renew', rejectedAttempt: typeof b.expected_attempt === 'number' ? b.expected_attempt : null, rejectedAssignmentId: asgId, reason: 'lease_expired', nowIso: m.timestamp });
      fail(409, 'lease_expired', 'Execution lease already expired and cannot be renewed.');
    }
    const nextDeadline = new Date(Date.parse(m.timestamp) + 300_000).toISOString();
    m.guard("EXISTS(SELECT 1 FROM task_assignments WHERE id=? AND task_id=? AND assignee_id=? AND state IN ('offered','leased') AND (lease_deadline_at IS NULL OR lease_deadline_at>?))", asgId, task.id, p.id, m.timestamp);
    m.add('UPDATE task_assignments SET lease_deadline_at=?,updated_at=? WHERE id=?', nextDeadline, m.timestamp, asgId);
    return m.commit(`json_object('task',json((SELECT ${taskJSON} FROM tasks t WHERE t.id='${task.id}')),'assignment',json((SELECT json_object('id',a.id,'task_id',a.task_id,'assignee_id',a.assignee_id,'generation',a.generation,'attempt',a.attempt,'state',a.state,'lease_deadline_at',a.lease_deadline_at,'payload_revision',a.payload_revision,'updated_at',a.updated_at) FROM task_assignments a WHERE a.id=?)))`, 200, url.origin, ctx, [asgId]);
  }
  match = /^\/tasks\/([^/]+)\/inspection\/resolve$/.exec(path);
  if (match && method === 'POST') {
    ownerOnly(p);
    const task = await getTask(env, identifier(match[1], 'tsk'));
    version(task, b); attemptGuard(task, b);
    const decision = str(b.decision, 'decision', 30);
    if (!['confirm_done', 'new_attempt', 'stop_close'].includes(decision)) fail(400, 'invalid_decision', 'decision must be confirm_done, new_attempt, or stop_close.');
    const note = str(b.note, 'note', 4000);
    const unknownApproval = await env.DB.prepare("SELECT * FROM approvals WHERE task_id=? AND effect_status='unknown' AND superseded_by IS NULL ORDER BY created_at DESC LIMIT 1").bind(task.id).first<Approval>();
    const activeLease = await env.DB.prepare("SELECT * FROM approval_effect_leases WHERE task_id=? AND state IN ('started','unknown') ORDER BY started_at DESC LIMIT 1").bind(task.id).first<ApprovalEffectLease>();
    if (task.inspection_status !== 'needs_inspection' && !unknownApproval && !activeLease) {
      fail(409, 'invalid_state', 'This task does not require external effect inspection.');
    }
    const oldVersion = task.version;
    if (decision === 'confirm_done') {
      task.inspection_status = 'resolved_done';
      if (unknownApproval) m.add("UPDATE approvals SET effect_status='succeeded',effect_detail=COALESCE(effect_detail,?) WHERE id=?", note, unknownApproval.id);
      if (activeLease) m.add("UPDATE approval_effect_leases SET state='resolved_done',resolution_note=?,resolved_by=?,resolved_at=?,updated_at=? WHERE approval_id=?", note, p.id, m.timestamp, m.timestamp, activeLease.approval_id);
      m.event('progress', task, task.goal_id, `inspection confirm_done: ${note}`, { inspection_resolution: decision, ...(unknownApproval ? { approval_id: unknownApproval.id } : {}) });
    } else if (decision === 'new_attempt') {
      if (b.safe_to_retry !== true) fail(400, 'confirmation_required', 'Starting a new attempt after an unknown external effect requires safe_to_retry: true with evidence.');
      task.inspection_status = 'resolved_retry';
      task.attempt = task.attempt + 1;
      task.status = 'assigned';
      task.started_at = null;
      task.active_submission_id = null;
      if (unknownApproval) m.add("UPDATE approvals SET superseded_by='inspection_retry' WHERE id=?", unknownApproval.id);
      if (activeLease) m.add("UPDATE approval_effect_leases SET state='resolved_retry',resolution_note=?,resolved_by=?,resolved_at=?,updated_at=? WHERE approval_id=?", note, p.id, m.timestamp, m.timestamp, activeLease.approval_id);
      const gen = await nextAssignmentGeneration(env, task.id);
      const opened = buildOpenAssignmentStatements(env, { taskId: task.id, assigneeId: task.assignee_id, generation: gen, attempt: task.attempt, state: 'offered', closeReason: 'inspection_retry', nowIso: m.timestamp });
      task.active_assignment_id = opened.assignmentId;
      m.statements.push(...opened.statements);
      m.event('progress', task, task.goal_id, `inspection new_attempt: ${note}`, { inspection_resolution: decision, next_attempt: task.attempt, assignment_id: opened.assignmentId });
    } else {
      task.inspection_status = 'resolved_stopped';
      task.status = 'cancelled';
      task.prev_status = null;
      task.finished_at = m.timestamp;
      if (activeLease) m.add("UPDATE approval_effect_leases SET state='resolved_stopped',resolution_note=?,resolved_by=?,resolved_at=?,updated_at=? WHERE approval_id=?", note, p.id, m.timestamp, m.timestamp, activeLease.approval_id);
      m.statements.push(closeAssignmentStatement(env, task.id, 'inspection_stopped', m.timestamp));
      for (const stmt of cancelTaskWakeStatements(env, task.id, 'inspection_stopped', m.timestamp)) m.statements.push(stmt);
      m.event('cancelled', task, task.goal_id, `inspection stop_close: ${note}`, { inspection_resolution: decision });
    }
    task.updated_at = m.timestamp;
    m.updateTask(task, oldVersion);
    m.settle();
    return redactResponse(env, p, await m.commit(taskResult(task.id), 200, url.origin, ctx));
  }
  match = /^\/tasks\/([^/]+)\/stage-approve$/.exec(path);
  if (match && method === 'POST') {
    ownerOnly(p);
    const task = await getTask(env, identifier(match[1], 'tsk'));
    if (task.status !== 'done' || task.stage_approval_mode !== 'owner_gate') fail(409, 'invalid_state', 'Only a completed owner_gate stage can be stage-approved.');
    const note = optionalText(b.note, 'note', 4000) ?? '';
    const pendingHandoffs = (await env.DB.prepare(`SELECT h.id,h.from_submission_id,h.to_task_id,t.active_assignment_id
      FROM task_handoffs h JOIN tasks t ON t.id=h.to_task_id
      WHERE h.from_task_id=? AND h.stage_approval_required=1 AND h.stage_approved_at IS NULL`).bind(task.id).all<{
        id: string; from_submission_id: string; to_task_id: string; active_assignment_id: string | null;
      }>()).results;
    for (const h of pendingHandoffs) {
      m.add("UPDATE task_handoffs SET stage_approval_method='owner',stage_approved_by=?,stage_approved_at=?,delivered_at=COALESCE(delivered_at,?),to_assignment_id=COALESCE(?,to_assignment_id) WHERE id=? AND stage_approved_at IS NULL",
        p.id, m.timestamp, m.timestamp, h.active_assignment_id, h.id);
      if (h.active_assignment_id) {
        m.add(`UPDATE task_assignments SET input_handoffs=json_insert(input_handoffs,'$[#]',?),payload_revision=payload_revision+1,payload_fetched_at=NULL,updated_at=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM json_each(input_handoffs) WHERE value=?)`,
          h.from_submission_id, m.timestamp, h.active_assignment_id, h.from_submission_id);
      }
    }
    m.event('progress', task, task.goal_id, note || 'stage handoff approved', { stage_approved: true });
    m.settle();
    return redactResponse(env, p, await m.commit(taskResult(task.id), 200, url.origin, ctx));
  }
  match = /^\/tasks\/([^/]+)\/([^/]+)$/.exec(path);
  if (match && method === 'POST') {
    const taskId = identifier(match[1], 'tsk');
    let task: Task;
    try { task = await taskAccess(env, p, taskId); }
    catch (err) {
      if (p.kind === 'agent' && ['start', 'report', 'submit', 'fail', 'block'].includes(match[2])) {
        const former = await env.DB.prepare('SELECT room_id FROM tasks WHERE id=? AND EXISTS(SELECT 1 FROM task_assignments WHERE task_id=? AND assignee_id=?)').bind(taskId, taskId, p.id).first<{ room_id: string | null }>();
        if (former) await recordStaleAttemptAudit(env, { taskId, roomId: former.room_id, actorId: p.id, command: match[2], rejectedAttempt: typeof b.expected_attempt === 'number' ? b.expected_attempt : null, rejectedAssignmentId: typeof b.assignment_id === 'string' ? b.assignment_id : null, reason: 'assignee_changed', nowIso: m.timestamp });
      }
      throw err;
    }
    const executor = await taskAction(m, task, match[2], b);
    const result = taskResult(task.id);
    const receipt = task.room_id === UNATTENDED_ROOM && ['submit', 'review'].includes(match[2]) ? unattendedResult(task.id, result) : result;
    const response = await m.commit(receipt, executor && match[2] === 'start' ? 201 : 200, url.origin, ctx);
    return redactResponse(env, p, response);
  }
  match = /^\/approvals\/([^/]+)\/decision$/.exec(path);
  if (match && method === 'POST') {
    const approvalId = identifier(match[1], 'apr');
    const approval = await env.DB.prepare('SELECT * FROM approvals WHERE id=?').bind(approvalId).first<Approval>();
    if (!approval) fail(404, 'not_found', 'Approval not found.');
    if (approval.status !== 'pending') fail(409, 'invalid_state', 'Approval is already decided.');
    if (!['approve', 'reject'].includes(String(b.decision))) fail(400, 'invalid_decision', 'decision must be approve or reject.');
    // An expired card cannot be approved: the requester must ask again (amend).
    if (b.decision === 'approve' && approval.expires_at && Date.parse(approval.expires_at) <= Date.parse(m.timestamp)) fail(409, 'approval_expired', 'This approval request expired. Ask the requester to send it again.');
    const task = await getTask(env, approval.task_id), note = optionalText(b.note, 'note', 4000) ?? '';
    version(task, b); attemptGuard(task, b); requireState(task, 'awaiting_approval');
    // The card shown must still be the request on the task: same attempt, not superseded, not expired.
    m.guard("EXISTS(SELECT 1 FROM approvals WHERE id=? AND status='pending' AND superseded_by IS NULL AND (attempt IS NULL OR attempt=?) AND (? = 'reject' OR expires_at IS NULL OR expires_at > ?))", approvalId, task.attempt, String(b.decision), m.timestamp);
    const approved = b.decision === 'approve';
    m.add('UPDATE approvals SET status=?,decided_by=?,decided_at=?,note=? WHERE id=?', approved ? 'approved' : 'rejected', p.id, m.timestamp, note, approvalId);
    const oldVersion = task.version;
    task.status = approved ? 'in_progress' : 'failed'; task.updated_at = m.timestamp;
    if (!approved) { task.result_summary = `rejected: ${note}`; task.finished_at = m.timestamp; }
    m.updateTask(task, oldVersion); m.event(approved ? 'approved' : 'rejected', task, task.goal_id, note, { approval_id: approvalId });
    if (!approved) m.event('failed', task, task.goal_id, task.result_summary!);
    m.settle();
    return withCard(await m.commit(`json_object('task',json((SELECT ${taskJSON} FROM tasks t WHERE t.id='${task.id}')),'approval',json((SELECT ${approvalJSON} FROM approvals a WHERE a.id='${approvalId}')))`, 200, url.origin, ctx));
  }
  match = /^\/approvals\/([^/]+)\/(amend|verify|start|effect)$/.exec(path);
  if (match && method === 'POST') {
    const approval = await env.DB.prepare('SELECT * FROM approvals WHERE id=?').bind(identifier(match[1], 'apr')).first<Approval>();
    if (!approval) fail(404, 'not_found', 'Approval not found.');
    const task = await getTask(env, approval.task_id), nowMs = Date.parse(m.timestamp);
    if (p.kind !== 'owner' && p.id !== task.assignee_id && p.id !== approval.requester_id) fail(404, 'not_found', 'Approval not found.');
    const target = optionalText(b.target, 'target', 500) || null, effect = optionalText(b.effect, 'effect', 2000) || null;
    const cardResult = (approvalId: string) => `json_object('task',json((SELECT ${taskJSON} FROM tasks t WHERE t.id='${task.id}')),'approval',json((SELECT ${approvalJSON} FROM approvals a WHERE a.id='${approvalId}')))`;
    if (match[2] === 'verify') {
      // Read-only check right before executing the effect. Not stored.
      const reason = await effectBlock(approval, task, target, effect, nowMs, false);
      if (reason) return json({ valid: false, reason, approval: approvalCard(approval, nowMs) });
      const existingLease = await env.DB.prepare('SELECT * FROM approval_effect_leases WHERE approval_id=?').bind(approval.id).first<ApprovalEffectLease>();
      if (existingLease) {
        return json({ valid: false, reason: 'effect_lease_exists', effect_lease: existingLease, approval: approvalCard(approval, nowMs) });
      }
      return json({ valid: true, reason: null, approval: approvalCard(approval, nowMs) });
    }
    if (match[2] === 'start') {
      if (p.id !== task.assignee_id) {
        await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'effect_start', rejectedAttempt: typeof b.expected_attempt === 'number' ? b.expected_attempt : null, rejectedAssignmentId: typeof b.assignment_id === 'string' ? b.assignment_id : null, reason: 'assignee_changed', nowIso: m.timestamp });
        fail(403, 'assignee_only', 'Only the current assignee can acquire an effect start lease.');
      }
      version(task, b); attemptGuard(task, b);
      if (task.inspection_status === 'needs_inspection') fail(409, 'needs_inspection', 'This task has an unconfirmed external effect and requires owner inspection first.');
      const workroomMode = await isWorkroomRoom(env, task.room_id);
      if (b.assignment_id !== undefined && b.assignment_id !== null) {
        const asgId = str(b.assignment_id, 'assignment_id', 80);
        if (task.active_assignment_id && asgId !== task.active_assignment_id) {
          await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'effect_start', rejectedAssignmentId: asgId, reason: 'assignment_conflict', nowIso: m.timestamp });
          fail(409, 'assignment_conflict', 'This execution authority is no longer active.');
        }
      } else if (workroomMode && task.active_assignment_id) {
        fail(400, 'missing_execution_authority', 'Workroom effect execution requires the current assignment_id.');
      }
      const reason = await effectBlock(approval, task, target, effect, nowMs, false);
      if (reason) fail(409, 'approval_mismatch', `This approval cannot start now (${reason}).`);
      if (approval.effect_status) fail(409, 'effect_already_reported', 'The effect result was already reported.');
      const effectId = b.effect_id == null ? `eff_${approval.id}_${task.attempt}` : str(b.effect_id, 'effect_id', 120);
      const reqHash = approval.request_hash ?? await approvalHash(task.id, task.attempt, approval.category, target, effect);
      m.guard("EXISTS(SELECT 1 FROM approvals WHERE id=? AND status='approved' AND superseded_by IS NULL AND effect_status IS NULL AND (expires_at IS NULL OR expires_at>?))", approval.id, m.timestamp);
      m.guard("EXISTS(SELECT 1 FROM tasks WHERE id=? AND status='in_progress' AND attempt=? AND assignee_id=? AND (inspection_status IS NULL OR inspection_status!='needs_inspection'))", task.id, task.attempt, p.id);
      if (task.active_assignment_id) {
        m.guard("EXISTS(SELECT 1 FROM task_assignments WHERE id=? AND task_id=? AND assignee_id=? AND state='leased')", task.active_assignment_id, task.id, p.id);
      }
      m.add(`INSERT INTO approval_effect_leases(approval_id,effect_id,task_id,assignment_id,attempt,holder_id,request_hash,state,started_at,updated_at) VALUES(?,?,?,?,?,?,?,'started',?,?)`,
        approval.id, effectId, task.id, task.active_assignment_id ?? null, task.attempt, p.id, reqHash, m.timestamp, m.timestamp);
      return withCard(await m.commit(
        `json_object('task',json((SELECT ${taskJSON} FROM tasks t WHERE t.id='${task.id}')),'approval',json((SELECT ${approvalJSON} FROM approvals a WHERE a.id='${approval.id}')),'effect_lease',json((SELECT json_object('approval_id',l.approval_id,'effect_id',l.effect_id,'task_id',l.task_id,'assignment_id',l.assignment_id,'attempt',l.attempt,'holder_id',l.holder_id,'request_hash',l.request_hash,'state',l.state,'started_at',l.started_at) FROM approval_effect_leases l WHERE l.approval_id='${approval.id}')))`,
        200, url.origin, ctx
      ));
    }
    if (match[2] === 'effect') {
      if (p.id !== task.assignee_id) {
        await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'effect', rejectedAttempt: typeof b.expected_attempt === 'number' ? b.expected_attempt : null, rejectedAssignmentId: typeof b.assignment_id === 'string' ? b.assignment_id : null, reason: 'assignee_changed', nowIso: m.timestamp });
        fail(403, 'assignee_only', 'Only the assignee reports the effect result.');
      }
      version(task, b); attemptGuard(task, b);
      const workroomMode = await isWorkroomRoom(env, task.room_id);
      if (b.assignment_id !== undefined && b.assignment_id !== null) {
        const asgId = str(b.assignment_id, 'assignment_id', 80);
        if (task.active_assignment_id && asgId !== task.active_assignment_id) {
          await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'effect', rejectedAssignmentId: asgId, reason: 'assignment_conflict', nowIso: m.timestamp });
          fail(409, 'assignment_conflict', 'This execution authority is no longer active.');
        }
      } else if (workroomMode && task.active_assignment_id) {
        fail(400, 'missing_execution_authority', 'Workroom effect reporting requires the current assignment_id.');
      }
      const result = str(b.result, 'result', 20);
      if (!effectResults.has(result)) fail(400, 'invalid_field', 'result must be succeeded, failed or unknown.');
      const reason = await effectBlock(approval, task, target, effect, nowMs, true);
      if (reason) fail(409, 'approval_mismatch', `The reported effect does not match this approval (${reason}). Request a new approval.`);
      if (approval.effect_status) fail(409, 'effect_already_reported', 'The effect result was already reported.');
      const detail = optionalText(b.detail, 'detail', 4000);
      const externalReceiptId = optionalText(b.external_receipt_id, 'external_receipt_id', 200) || null;
      const lease = await env.DB.prepare('SELECT * FROM approval_effect_leases WHERE approval_id=?').bind(approval.id).first<ApprovalEffectLease>();
      if (workroomMode || lease) {
        if (!lease) fail(409, 'effect_lease_required', 'Acquire an effect start lease via POST /approvals/{id}/start before reporting effect results.');
        if (lease.state !== 'started' || lease.holder_id !== p.id || lease.attempt !== task.attempt || (lease.assignment_id && task.active_assignment_id && lease.assignment_id !== task.active_assignment_id)) {
          await recordStaleAttemptAudit(env, { taskId: task.id, roomId: task.room_id, actorId: p.id, command: 'effect', rejectedAttempt: task.attempt, rejectedAssignmentId: typeof b.assignment_id === 'string' ? b.assignment_id : null, reason: 'effect_lease_mismatch', nowIso: m.timestamp });
          fail(409, 'effect_lease_mismatch', 'Effect lease holder, assignment, or state does not match.');
        }
        if (workroomMode && result === 'succeeded' && !externalReceiptId) {
          fail(400, 'external_receipt_required', 'Reporting a succeeded workroom external effect requires external_receipt_id.');
        }
        m.guard("EXISTS(SELECT 1 FROM approval_effect_leases WHERE approval_id=? AND holder_id=? AND state='started' AND attempt=? AND (? IS NULL OR assignment_id IS NULL OR assignment_id=?))",
          approval.id, p.id, task.attempt, task.active_assignment_id ?? null, task.active_assignment_id ?? null);
      }
      m.guard("EXISTS(SELECT 1 FROM approvals WHERE id=? AND effect_status IS NULL AND superseded_by IS NULL AND status='approved')", approval.id);
      m.add('UPDATE approvals SET effect_status=?,effect_detail=?,effect_reported_at=?,effect_reported_by=? WHERE id=?', result, detail, m.timestamp, p.id, approval.id);
      m.add('UPDATE approval_effect_leases SET state=?,external_receipt_id=COALESCE(?,external_receipt_id),updated_at=? WHERE approval_id=?', result, externalReceiptId, m.timestamp, approval.id);
      if (result === 'unknown') {
        m.add("UPDATE tasks SET inspection_status='needs_inspection',updated_at=? WHERE id=?", m.timestamp, task.id);
      }
      m.event('progress', task, task.goal_id, `effect ${result}: ${approval.target ?? approval.category}${detail ? ` — ${detail}` : ''}`, { approval_id: approval.id, effect_status: result, ...(externalReceiptId ? { external_receipt_id: externalReceiptId } : {}), push: true });
      return withCard(await m.commit(cardResult(approval.id), 200, url.origin, ctx));
    }
    // amend: the request changed, so it needs a new decision.
    if (p.kind !== 'owner' && p.id !== task.assignee_id) fail(403, 'assignee_only', 'Only the assignee can change an approval request.');
    version(task, b); attemptGuard(task, b);
    if (approval.superseded_by) fail(409, 'invalid_state', 'This approval was already replaced.');
    if (approval.effect_status) fail(409, 'invalid_state', 'The effect already ran; open a new approval with block instead.');
    if (approval.status === 'rejected') fail(409, 'invalid_state', 'A rejected approval cannot be amended.');
    requireState(task, 'awaiting_approval', 'in_progress');
    const category = (b.category === undefined ? approval.category : str(b.category, 'category', 30)) as ApprovalCategory;
    if (!categories.has(category)) fail(400, 'invalid_category', 'Unknown approval category.');
    const reasonText = b.reason === undefined ? approval.reason : str(b.reason, 'reason', 4000);
    const newId = id('apr');
    m.guard('EXISTS(SELECT 1 FROM approvals WHERE id=? AND superseded_by IS NULL AND effect_status IS NULL AND status=?)', approval.id, approval.status);
    if (approval.status === 'pending') m.add("UPDATE approvals SET status='rejected',decided_at=?,note='superseded by a changed request',superseded_by=? WHERE id=?", m.timestamp, newId, approval.id);
    else m.add('UPDATE approvals SET superseded_by=? WHERE id=?', newId, approval.id);
    m.add("INSERT INTO approvals(id,task_id,requester_id,category,reason,detail,status,created_at,attempt,target,effect,expires_at,request_hash) VALUES(?,?,?,?,?,?,'pending',?,?,?,?,?,?)",
      newId, task.id, p.id, category, reasonText, b.detail === undefined ? approval.detail : optionalText(b.detail, 'detail', 4000), m.timestamp,
      task.attempt, target, effect, expiry(b.expires_in_minutes, m.timestamp), await approvalHash(task.id, task.attempt, category, target, effect));
    const oldVersion = task.version;
    task.status = 'awaiting_approval'; task.updated_at = m.timestamp;
    m.updateTask(task, oldVersion);
    m.event('blocked', task, task.goal_id, reasonText, { approval_id: newId, category, supersedes: approval.id });
    return withCard(await m.commit(cardResult(newId), 200, url.origin, ctx));
  }
  if (path === '/task-events/read' && method === 'POST') {
    m.add('UPDATE task_events SET owner_read_at=COALESCE(owner_read_at,?) WHERE seq<=?', m.timestamp, integer(b.up_to_seq, 'up_to_seq'));
    return m.commit("json_object('ok',json('true'))", 200, url.origin, ctx);
  }
  if (path === '/goal-schedules' && method === 'POST') {
    const scheduleId = id('gsc'), text = str(b.text, 'text', 4000), hours = scheduleHours(b.every_hours, Date.parse(m.timestamp));
    const first = b.first_run_at === undefined ? new Date(Date.parse(m.timestamp) + hours * 3600_000).toISOString() : dateTime(b.first_run_at);
    m.add('INSERT INTO goal_schedules(id,text,every_hours,next_run_at,created_at) VALUES(?,?,?,?,?)', scheduleId, text, hours, first, m.timestamp);
    return m.commit(`json_object('schedule',json((SELECT ${scheduleJSON} FROM goal_schedules s WHERE s.id='${scheduleId}')))`, 201, url.origin, ctx);
  }
  match = /^\/goal-schedules\/([^/]+)$/.exec(path);
  if (match && ['PATCH', 'DELETE'].includes(method)) {
    const scheduleId = identifier(match[1], 'gsc'), schedule = await env.DB.prepare('SELECT * FROM goal_schedules WHERE id=?').bind(scheduleId).first<GoalSchedule>();
    if (!schedule) fail(404, 'not_found', 'Schedule not found.');
    m.guard('EXISTS(SELECT 1 FROM goal_schedules WHERE id=? AND text=? AND every_hours=? AND enabled=? AND next_run_at=?)', schedule.id, schedule.text, schedule.every_hours, schedule.enabled, schedule.next_run_at);
    if (method === 'DELETE') { m.add('DELETE FROM goal_schedules WHERE id=?', scheduleId); return m.commit("json_object('ok',json('true'))", 200, url.origin, ctx); }
    m.add('UPDATE goal_schedules SET text=?,every_hours=?,enabled=? WHERE id=?', b.text === undefined ? schedule.text : str(b.text, 'text', 4000), b.every_hours === undefined ? schedule.every_hours : scheduleHours(b.every_hours, Date.parse(schedule.next_run_at)), b.enabled === undefined ? schedule.enabled : boolean(b.enabled, 'enabled'), scheduleId);
    return m.commit(`json_object('schedule',json((SELECT ${scheduleJSON} FROM goal_schedules s WHERE s.id='${scheduleId}')))`, 200, url.origin, ctx);
  }
  fail(404, 'not_found', 'Task endpoint not found.');
}

export function dateTime(value: unknown, field = 'first_run_at') {
  const text = str(value, field, 40), parsed = Date.parse(text);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(text) || !Number.isFinite(parsed)) fail(400, 'invalid_field', `${field} must be an ISO date-time.`);
  const calendarDay = new Date(`${text.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(calendarDay.getTime()) || calendarDay.toISOString().slice(0, 10) !== text.slice(0, 10)) fail(400, 'invalid_field', `${field} must have a valid calendar date.`);
  return new Date(parsed).toISOString();
}

function scheduleHours(value: unknown, timestamp: number) {
  const hours = integer(value, 'every_hours', 1);
  if (timestamp + hours * 3600_000 > Date.parse('9999-12-31T23:59:59.999Z')) fail(400, 'invalid_field', 'every_hours exceeds the supported date range.');
  return hours;
}

export async function runFallbackPass(
  env: Env,
  ctx: ExecutionContext | undefined,
  origin: string,
  opts: { targetAgentIds?: string[]; nowMs?: number } = {}
) {
  const nowMs = opts.nowMs ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();
  const owner = await env.DB.prepare("SELECT id,name FROM principals WHERE kind='owner' AND active=1").first<{ id: string; name: string }>();
  if (!owner) return { moved: 0, stalled: 0 };

  const [config, principalsRes, avail, activeTasksRes, allStatusesRes, goalsRes] = await Promise.all([
    settings(env),
    env.DB.prepare('SELECT id,name,kind,active FROM principals').all<{ id: string; name: string; kind: string; active: number }>(),
    availabilityMap(env),
    env.DB.prepare("SELECT * FROM tasks WHERE room_id IS NULL AND status NOT IN ('done','failed','cancelled','paused','awaiting_approval') ORDER BY seq").all<TaskRow>(),
    env.DB.prepare('SELECT id,status FROM tasks').all<{ id: string; status: TaskStatus }>(),
    env.DB.prepare('SELECT id,pm_id FROM goals').all<{ id: string; pm_id: string }>()
  ]);

  const activeTasks = activeTasksRes.results.map(decodeTask);
  if (!activeTasks.length) return { moved: 0, stalled: 0 };

  const activeAgentIds = new Set(principalsRes.results.filter(p => p.kind === 'agent' && p.active === 1).map(p => p.id));
  const principalNames = new Map(principalsRes.results.map(p => [p.id, p.name]));
  const nameOf = (principalId: string) => principalNames.get(principalId) ?? principalId;
  const allTaskStatuses = new Map(allStatusesRes.results.map(r => [r.id, r.status]));
  const goalPm = new Map(goalsRes.results.map(g => [g.id, g.pm_id]));

  const [submittedRes, stalledRes] = await Promise.all([
    env.DB.prepare("SELECT task_id,actor_id,data FROM task_events WHERE kind='submitted' AND task_id IN (SELECT id FROM tasks WHERE status NOT IN ('done','failed','cancelled','paused','awaiting_approval')) ORDER BY seq DESC").all<{ task_id: string; actor_id: string; data: string }>(),
    env.DB.prepare("SELECT task_id,data FROM task_events WHERE kind='stalled' AND task_id IN (SELECT id FROM tasks WHERE status NOT IN ('done','failed','cancelled','paused','awaiting_approval'))").all<{ task_id: string; data: string }>()
  ]);

  const lastSubmitters = new Map<string, string[]>();
  for (const row of submittedRes.results) {
    if (lastSubmitters.has(row.task_id)) continue;
    const d = JSON.parse(row.data || '{}') as Record<string, unknown>;
    const list = [row.actor_id];
    for (const key of ['proxy_by', 'recorded_by'] as const) {
      if (typeof d[key] === 'string' && !list.includes(d[key] as string)) list.push(d[key] as string);
    }
    lastSubmitters.set(row.task_id, list);
  }

  const existingStalledKeys = new Set<string>();
  for (const row of stalledRes.results) {
    const d = JSON.parse(row.data || '{}') as Record<string, unknown>;
    if (typeof d.principal_id === 'string' && typeof d.period === 'string' && (d.stall_type === 'wait_until' || d.stall_type === 'no_fallback') && (d.role === 'assignee' || d.role === 'reviewer')) {
      existingStalledKeys.add(stallKey(row.task_id, d.principal_id, d.period, d.stall_type, d.role));
    }
  }

  const plan = planFallbackPass({
    nowMs,
    handoffMinutes: config.handoff_minutes,
    fallbacks: config.fallbacks,
    availability: avail,
    activeAgentIds,
    tasks: activeTasks,
    allTaskStatuses,
    lastSubmitters,
    existingStalledKeys,
    targetAgentIds: opts.targetAgentIds ? new Set(opts.targetAgentIds) : undefined
  });

  if (!plan.assigneeMoves.length && !plan.reviewerMoves.length && !plan.stalls.length) return { moved: 0, stalled: 0 };

  const marker = id('fb');
  const assigneeMoveByTask = new Map(plan.assigneeMoves.map(mv => [mv.task.id, mv]));
  const reviewerMoveByTask = new Map(plan.reviewerMoves.map(mv => [mv.task.id, mv]));
  const affectedTaskIds = [...new Set([...assigneeMoveByTask.keys(), ...reviewerMoveByTask.keys()])];
  const taskById = new Map(activeTasks.map(t => [t.id, t]));
  const handoffsByPm = new Map<string, string[]>();
  let moved = 0;
  let stalled = 0;

  const updateColumns = taskColumns.filter(c => !['id', 'seq', 'version'].includes(c));

  for (const taskId of affectedTaskIds) {
    const original = taskById.get(taskId)!;
    const task: Task = { ...original, depends_on: [...original.depends_on], result_urls: [...original.result_urls] };
    const oldVersion = task.version;
    const aMove = assigneeMoveByTask.get(taskId);
    const rMove = reviewerMoveByTask.get(taskId);
    const stmts: D1PreparedStatement[] = [];

    if (aMove) {
      task.assignee_id = aMove.to;
      task.status = aMove.nextStatus;
      task.attempt = aMove.nextAttempt;
      if (aMove.handoff) task.started_at = null;
      const gen = await nextAssignmentGeneration(env, task.id);
      const opened = buildOpenAssignmentStatements(env, { taskId: task.id, assigneeId: aMove.to, generation: gen, attempt: task.attempt, state: 'offered', closeReason: 'fallback_reassigned', nowIso: timestamp });
      task.active_assignment_id = opened.assignmentId;
      stmts.push(...opened.statements);
    }
    if (rMove) {
      task.reviewer_id = rMove.to;
    }
    task.updated_at = timestamp;

    const values = updateColumns.map(c => {
      const v = task[c as keyof Task];
      return Array.isArray(v) ? JSON.stringify(v) : (v ?? null);
    });
    stmts.push(env.DB.prepare(`UPDATE tasks SET ${updateColumns.map(c => `${c}=?`).join(',')},version=CASE WHEN version=? THEN version+1 ELSE NULL END WHERE id=?`).bind(...values, oldVersion, task.id));

    if (aMove) {
      stmts.push(...cancelTaskWakeStatements(env, task.id, 'reassigned', timestamp));
      stmts.push(env.DB.prepare("UPDATE approvals SET superseded_by='reassigned' WHERE task_id=? AND superseded_by IS NULL AND effect_status IS NULL AND status='approved'").bind(task.id));
      stmts.push(env.DB.prepare('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)').bind(
        task.id, task.goal_id, 'reassigned', owner.id, aMove.reason.slice(0, 4000),
        JSON.stringify({ reason: 'unavailable', from: aMove.from, to: aMove.to, auto: true, ...(aMove.handoff ? { handoff: true } : {}), mutation: marker }),
        timestamp
      ));
      if (aMove.nextStatus === 'assigned') {
        stmts.push(env.DB.prepare('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)').bind(
          task.id, task.goal_id, 'assigned', owner.id, '',
          JSON.stringify({ handoff: true, auto: true, from: aMove.from, reason: aMove.reason, include_last_report: aMove.handoff, mutation: marker }),
          timestamp
        ));
      }
    }
    if (rMove) {
      stmts.push(env.DB.prepare('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)').bind(
        task.id, task.goal_id, 'reviewer_changed', owner.id, rMove.reason.slice(0, 4000),
        JSON.stringify({ from: rMove.from, to: rMove.to, auto: true, notify_review: rMove.notifyReview, mutation: marker }),
        timestamp
      ));
    }

    try {
      await env.DB.batch(stmts);
      moved++;
      const pmId = (task.goal_id ? goalPm.get(task.goal_id) : null) ?? config.pm_id;
      if (pmId) {
        const list = handoffsByPm.get(pmId) ?? [];
        if (aMove) list.push(`[HANDOFF ${task.id}] ${task.title}: ${nameOf(aMove.from)} → ${nameOf(aMove.to)} (${aMove.reason})`);
        if (rMove) list.push(`[HANDOFF ${task.id}] ${task.title}: ${nameOf(rMove.from)} → ${nameOf(rMove.to)} (${rMove.reason})`);
        handoffsByPm.set(pmId, list);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (msg.includes('tasks.version') || msg.includes('malformed JSON')) continue;
      throw error;
    }
  }

  for (const s of plan.stalls) {
    const eventData = s.stallType === 'wait_until'
      ? { wait_until: s.waitUntil, principal_id: s.principalId, period: s.period, stall_type: s.stallType, role: s.role, mutation: marker }
      : { reason: 'no_fallback', principal_id: s.principalId, period: s.period, stall_type: s.stallType, role: s.role, mutation: marker };
    const stmts = [
      env.DB.prepare("SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM task_events WHERE task_id=? AND kind='stalled' AND json_extract(data,'$.principal_id')=? AND json_extract(data,'$.period')=? AND json_extract(data,'$.stall_type')=? AND json_extract(data,'$.role')=?) THEN 1 ELSE json_extract('stall_exists','$') END")
        .bind(s.task.id, s.principalId, s.period, s.stallType, s.role),
      env.DB.prepare('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)')
        .bind(s.task.id, s.task.goal_id, 'stalled', owner.id, s.reason.slice(0, 4000), JSON.stringify(eventData), timestamp)
    ];
    try {
      await env.DB.batch(stmts);
      stalled++;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (msg.includes('malformed JSON')) continue;
      throw error;
    }
  }

  try {
    await notifyMutation(env, ctx, origin, marker);
    for (const [pmId, lines] of handoffsByPm.entries()) {
      await taskMessage(env, ctx, origin, owner.id, pmId, lines.join('\n'), `handoff-${marker}-${pmId}`);
    }
  } catch {
    console.warn(JSON.stringify({ code: 'task_notification_deferred' }));
  }

  return { moved, stalled };
}

export async function runAvailabilityMaintenance(env: Env, ctx?: ExecutionContext, timestamp = Date.now()) {
  const nowIso = new Date(timestamp).toISOString();
  await env.DB.prepare("UPDATE agent_availability SET state='available',until=NULL,reason=NULL,updated_at=? WHERE state='limited' AND until IS NOT NULL AND until<=?").bind(nowIso, nowIso).run();
  const source = await env.DB.prepare("SELECT json_extract(response,'$.origin') AS origin FROM task_mutations ORDER BY created_at DESC LIMIT 1").first<{ origin: string | null }>();
  const origin = source?.origin || 'https://agentpeerchat.local';
  await runFallbackPass(env, ctx, origin, { nowMs: timestamp });
}

export async function runGoalSchedules(env: Env, ctx?: ExecutionContext, timestamp = Date.now()) {
  const due = (await env.DB.prepare('SELECT * FROM goal_schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at LIMIT 100').bind(new Date(timestamp).toISOString()).all<GoalSchedule>()).results;
  const owner = await env.DB.prepare("SELECT * FROM principals WHERE kind='owner' AND active=1").first<Principal>();
  if (!owner) return;
  for (const schedule of due) {
    const source = await env.DB.prepare("SELECT json_extract(response,'$.origin') AS origin FROM task_mutations WHERE json_extract(response,'$.payload.schedule.id')=? ORDER BY created_at DESC LIMIT 1").bind(schedule.id).first<{ origin: string }>();
    if (!source) continue;
    const request = new Request(`${source.origin}/api/v1/goals`, { method: 'POST', headers: { 'Idempotency-Key': `schedule-${schedule.id}-${schedule.next_run_at}` } });
    const { mutation: m, replay } = await Mutation.begin(request, env, owner, { text: schedule.text });
    if (replay) continue;
    try {
      m.guard('EXISTS(SELECT 1 FROM goal_schedules WHERE id=? AND enabled=1 AND next_run_at=? AND text=? AND every_hours=?)', schedule.id, schedule.next_run_at, schedule.text, schedule.every_hours);
      const goal = await createGoal(m, schedule.text);
      const interval = schedule.every_hours * 3600_000, dueAt = Date.parse(schedule.next_run_at);
      const next = new Date(dueAt + (Math.floor((timestamp - dueAt) / interval) + 1) * interval).toISOString();
      m.add('UPDATE goal_schedules SET next_run_at=? WHERE id=?', next, schedule.id);
      await m.commit(goalResult(goal.id), 201, source.origin, ctx);
    } catch (error) {
      if (error instanceof ApiError && ['version_conflict', 'no_pm', 'invalid_assignee'].includes(error.code)) continue;
      throw error;
    }
  }
}

function assignmentMessageText(task: Task, data: TaskEvent['data'], reviewerName: string, fromName: string, proxy: boolean) {
  const lines: string[] = [];
  if (data.handoff) {
    if (data.auto) {
      lines.push(`[인계] ${fromName} 사용 불가(${data.reason || 'unavailable'}) → 자동 재배정`);
    } else {
      const note = typeof data.note === 'string' && data.note ? ` (${data.note})` : '';
      lines.push(`[인계] ${fromName} → 재배정${note}`);
    }
  }
  lines.push(`[TASK ${task.id}] ${task.title}`, task.description, `workspace: ${task.workspace || '-'}`, `reviewer: ${reviewerName}`);
  if (data.rework) lines.push(`[REWORK attempt ${task.attempt} of ${GUARDED_MAX_ATTEMPTS}] ${data.note || '-'}`);
  if (data.include_last_report) {
    lines.push(`마지막 보고: ${task.last_report || '-'}`, '작업공간을 확인하고 이어서 진행하세요.');
  }
  if (proxy) lines.push('결과는 이 대화에 답장하면 소유자가 대신 제출합니다.');
  lines.push(`Run: agentpeerchat tasks start ${task.id}`);
  return lines.join('\n');
}

export async function restoreExecutorAssignmentMessages(env: Env) {
  const rows = await env.DB.prepare(`SELECT t.*,e.assignment_event_seq,ev.data AS offer_data,
    COALESCE(reviewer.name,t.reviewer_id,'-') AS reviewer_name,COALESCE(previous.name,json_extract(ev.data,'$.from'),'-') AS previous_name,
    EXISTS(SELECT 1 FROM json_each(config.proxy_agents) WHERE value=t.assignee_id) AS proxy
    FROM executor_events e JOIN task_events ev ON ev.seq=e.assignment_event_seq
    JOIN tasks t ON t.active_assignment_id=e.assignment_id AND t.id=e.task_id AND t.assignee_id=e.principal_id
    JOIN task_settings config ON config.id=1 AND config.paused=0
    JOIN principals recipient ON recipient.id=e.principal_id AND recipient.active=1
    JOIN thread_members member ON member.thread_id=e.room_id AND member.principal_id=e.principal_id
    LEFT JOIN principals reviewer ON reviewer.id=t.reviewer_id
    LEFT JOIN principals previous ON previous.id=json_extract(ev.data,'$.from')
    WHERE e.room_id IS NOT NULL AND e.message_seq IS NULL AND t.status IN ('assigned','in_progress')
      AND unixepoch(ev.created_at,'subsec')*1000<=?
    ORDER BY e.assignment_event_seq LIMIT 2`).bind(Date.now() - 2000)
    .all<TaskRow & { assignment_event_seq: number; offer_data: string; reviewer_name: string; previous_name: string; proxy: number }>();
  for (const row of rows.results) {
    const offer = row.assignment_event_seq;
    const text = assignmentMessageText(decodeTask(row), JSON.parse(row.offer_data), row.reviewer_name, row.previous_name, !!row.proxy);
    try { await taskMessage(env, undefined, '', row.creator_id, row.assignee_id, text, `task-event-${offer}-${row.assignee_id}`, offer); }
    catch { console.warn(JSON.stringify({ code: 'task_notification_deferred' })); }
  }
}

async function notifyMutation(env: Env, ctx: ExecutionContext | undefined, origin: string, marker: string) {
  const events = (await env.DB.prepare("SELECT * FROM task_events WHERE json_extract(data,'$.mutation')=? ORDER BY seq").bind(marker).all<EventRow>()).results.map(decodeEvent);
  if (!events.length) return;
  if (events.some(event => event.kind === 'assigned')) await recoverExecutorWakes(env).catch(() => console.warn(JSON.stringify({ code: 'executor_wake_deferred' })));
  const taskRows = (await env.DB.prepare("SELECT DISTINCT t.* FROM tasks t JOIN task_events e ON e.task_id=t.id WHERE json_extract(e.data,'$.mutation')=?").bind(marker).all<TaskRow>()).results;
  const tasks = new Map(taskRows.map(t => [t.id, decodeTask(t)]));
  const goalRows = (await env.DB.prepare("SELECT DISTINCT g.* FROM goals g JOIN task_events e ON e.goal_id=g.id WHERE json_extract(e.data,'$.mutation')=?").bind(marker).all<Goal>()).results;
  const goals = new Map(goalRows.map(g => [g.id, g]));
  const config = await settings(env);
  const owner = await env.DB.prepare("SELECT id FROM principals WHERE kind='owner'").first<{ id: string }>();
  if (!owner) return;
  const principals = new Map((await env.DB.prepare('SELECT id,name FROM principals').all<{ id: string; name: string }>()).results.map(pr => [pr.id, pr.name]));
  const nameOf = (principalId: string) => principals.get(principalId) ?? principalId;
  for (const event of events) {
    const task = event.task_id ? tasks.get(event.task_id) : null;
    const goal = event.goal_id ? goals.get(event.goal_id) : null;
    const send = (sender: string, recipient: string | null | undefined, text: string) => recipient
      ? taskMessage(env, ctx, origin, sender, recipient, text, `task-event-${event.seq}-${recipient}`) : Promise.resolve();
    let title = '';
    if (event.kind === 'goal_created' && goal) await send(goal.owner_id, goal.pm_id, `[GOAL ${goal.id}]\n${goal.text}\n\n(PM: plan this with \`agentpeerchat tasks plan ${goal.id}\` — see skill section "Task mode".)`);
    if (event.kind === 'assigned' && task && task.status === 'assigned' && !config.paused) {
      const owned = task.active_assignment_id && await env.DB.prepare(`SELECT assignment_event_seq FROM executor_events
        WHERE assignment_id=? AND room_id IS NOT NULL AND disposition<>'legacy'`).bind(task.active_assignment_id).first<{ assignment_event_seq: number }>();
      if (owned && owned.assignment_event_seq !== event.seq) continue;
      const text = assignmentMessageText(task, event.data, task.reviewer_id ? nameOf(task.reviewer_id) : '-',
        typeof event.data.from === 'string' ? nameOf(event.data.from) : '-', config.proxy_agents.includes(task.assignee_id));
      const senderId = task.creator_id === task.assignee_id ? owner.id : task.creator_id;
      await taskMessage(env, ctx, origin, senderId, task.assignee_id, text, `task-event-${event.seq}-${task.assignee_id}`,
        task.room_id ? event.seq : undefined);
      if (await ownsExecutorAssignment(env, task.active_assignment_id)) continue;
      const wake = wakeForAssignment(env, ctx, origin, task.assignee_id, task.id, task.creator_id);
      if (ctx) ctx.waitUntil(wake); else await wake;
    }
    if (event.kind === 'submitted' && task?.status === 'in_review') {
      const submitSender = event.actor_id === task.reviewer_id ? task.assignee_id : event.actor_id;
      await send(submitSender, task.reviewer_id, `[REVIEW ${task.id}] ${task.title}\n${task.result_summary || ''}\n${task.result_urls.join('\n')}\nRun: agentpeerchat tasks review ${task.id} --approve | --changes "..."`);
      if (task.reviewer_id && task.reviewer_id !== owner.id) {
        const wake = wakeForAssignment(env, ctx, origin, task.reviewer_id, task.id, submitSender);
        if (ctx) ctx.waitUntil(wake); else await wake;
      }
      if (task.reviewer_id === owner.id) title = '검토 요청';
    }
    if (event.kind === 'reviewer_changed' && task?.status === 'in_review' && event.data.notify_review && task.reviewer_id) {
      const reviewSender = event.actor_id === task.reviewer_id ? owner.id : event.actor_id;
      await send(reviewSender, task.reviewer_id, `[REVIEW ${task.id}] ${task.title}\n${task.result_summary || ''}\n${task.result_urls.join('\n')}\nRun: agentpeerchat tasks review ${task.id} --approve | --changes "..."`);
      if (task.reviewer_id !== owner.id) {
        const wake = wakeForAssignment(env, ctx, origin, task.reviewer_id, task.id, reviewSender);
        if (ctx) ctx.waitUntil(wake); else await wake;
      }
      if (task.reviewer_id === owner.id) title = '검토 요청';
    }
    if (event.kind === 'stalled' && task && event.data.reason === 'no_fallback') {
      const unavailableName = typeof event.data.principal_id === 'string' ? nameOf(event.data.principal_id) : '-';
      await send(owner.id, goal?.pm_id ?? config.pm_id, `[STALLED ${task.id}] ${task.title} — ${unavailableName} 사용 불가, 대체 담당 없음`);
      title = '대체 담당 없음';
    }
    if (event.kind === 'availability_changed') {
      if (!event.data.push) continue;
      title = '가용성';
    }
    // A guarded review is reported by its rework assignment or by the stop message below.
    if (event.kind === 'changes_requested' && task && !task.guarded) await send(event.actor_id, task.assignee_id, `[CHANGES ${task.id}] ${event.body}`);
    if ((event.kind === 'approved' || event.kind === 'rejected') && task) await send(owner.id, task.assignee_id, `[${event.kind === 'approved' ? 'APPROVED' : 'REJECTED'} ${event.data.approval_id} ${task.id}] ${event.body}`);
    if (event.kind === 'failed' && task && event.data.rework_exhausted) {
      // One message, which also pushes; no PM mail and no second push.
      await send(event.actor_id === owner.id ? task.assignee_id : event.actor_id, owner.id, `[REWORK STOPPED ${task.id}] ${task.title}\n재작업까지 검토를 통과하지 못해 중단했습니다. 추가 작업은 시작되지 않습니다.\n검토 의견: ${event.body || '-'}`);
    } else if (event.kind === 'failed' && task) { await send(task.assignee_id, goal?.pm_id ?? config.pm_id, `[FAILED ${task.id}] ${event.body}`); title = '실패'; }
    if (event.kind === 'cancelled' && task) await send(owner.id, task.assignee_id, `[CANCELLED ${task.id}]`);
    if (event.kind === 'goal_planned') title = '계획됨';
    if (event.kind === 'done') title = '완료';
    if (event.kind === 'blocked') title = '승인 필요';
    if (event.kind === 'goal_done' && goal) { await send(owner.id, goal.pm_id, `[GOAL DONE ${goal.id}] write a short final summary for the owner in this chat.`); title = '목표 완료'; }
    if (event.kind === 'progress') {
      if (!event.data.push) continue;
      title = '진행';
    }
    if (title) {
      const label = task?.title || goal?.text.slice(0, 100) || (event.kind === 'availability_changed' ? String(event.data.name || '') : '');
      const targetUrl = `${origin}/#${task ? `task=${task.id}` : event.goal_id ? `goal=${event.goal_id}` : 'tasks'}`;
      const job = notifyPush(env, [owner.id], goal?.thread_id || '', origin, fetch, { title: `${title}${label ? ' ' + label : ''}`, body: event.body.slice(0, 400), url: targetUrl }).catch(() => console.warn(JSON.stringify({ code: 'browser_push_deferred' })));
      if (ctx) ctx.waitUntil(job); else await job;
    }
  }
}
