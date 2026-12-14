import type { AgentAvailability, Approval, ApprovalCategory, AvailabilityState, Env, Goal, GoalSchedule, NewMessage, Principal, Task, TaskEvent, TaskEventKind, TaskSettings, TaskStatus } from './types';
import { ApiError, body, fail, hash, id, str } from './security';
import { D1MessageStore } from './store';
import { notifyAgents, notifyBrowsers } from './realtime';
import { notifyPush } from './push';
import { enqueueWakeWebhooks } from './wake-webhook';
import { type AvailabilityEntry, buildGoalDigest, effectiveAvailabilityState, pickFallbackCandidate, planFallbackPass, stallKey } from './task-fallback';

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const now = () => new Date().toISOString();
const terminal = new Set<TaskStatus>(['done', 'failed', 'cancelled']);
const categories = new Set<ApprovalCategory>(['help', 'deploy', 'database', 'cost', 'external_send']);
const availabilityStates = new Set<AvailabilityState>(['available', 'limited', 'offline']);
type TaskRow = Omit<Task, 'depends_on' | 'result_urls'> & { depends_on: string; result_urls: string };
type EventRow = Omit<TaskEvent, 'data'> & { data: string };
type SettingsRow = Omit<TaskSettings, 'fallbacks' | 'proxy_agents'> & { fallbacks: string; proxy_agents: string };
const decodeTask = (t: TaskRow): Task => ({ ...t, depends_on: JSON.parse(t.depends_on), result_urls: JSON.parse(t.result_urls) });
const decodeEvent = (e: EventRow): TaskEvent => ({ ...e, data: JSON.parse(e.data) });
const decodeSettings = (s: SettingsRow): TaskSettings => ({ ...s, fallbacks: JSON.parse(s.fallbacks || '{}'), proxy_agents: JSON.parse(s.proxy_agents || '[]') });
const taskColumns = ['id', 'seq', 'goal_id', 'creator_id', 'assignee_id', 'reviewer_id', 'role', 'title', 'description', 'workspace', 'status', 'prev_status', 'depends_on', 'attempt', 'version', 'result_summary', 'result_urls', 'last_report', 'created_at', 'updated_at', 'started_at', 'finished_at'];
const goalColumns = ['id', 'owner_id', 'text', 'status', 'pm_id', 'thread_id', 'created_at', 'updated_at', 'summary'];
const approvalColumns = ['id', 'task_id', 'requester_id', 'category', 'reason', 'detail', 'status', 'decided_by', 'decided_at', 'note', 'created_at'];
const scheduleColumns = ['id', 'text', 'every_hours', 'next_run_at', 'enabled', 'created_at'];
const sqlJSON = (columns: string[], alias: string, arrays: string[] = []) => `json_object(${columns.map(c => `'${c}',${arrays.includes(c) ? `json(${alias}.${c})` : `${alias}.${c}`}`).join(',')})`;
const taskJSON = sqlJSON(taskColumns, 't', ['depends_on', 'result_urls']);
const goalJSON = sqlJSON(goalColumns, 'g');
const approvalJSON = sqlJSON(approvalColumns, 'a');
const scheduleJSON = sqlJSON(scheduleColumns, 's');
const taskResult = (taskId: string) => `json_object('task',json((SELECT ${taskJSON} FROM tasks t WHERE t.id='${taskId}')))`;
const goalResult = (goalId: string, includeTasks = false) => `json_object('goal',json((SELECT ${goalJSON} FROM goals g WHERE g.id='${goalId}'))${includeTasks ? `,'tasks',json((SELECT json_group_array(json(item)) FROM (SELECT ${taskJSON} AS item FROM tasks t WHERE t.goal_id='${goalId}' ORDER BY t.seq)))` : ''})`;
// SQL fragments interpolate only server-generated or strictly parsed identifiers.
function identifier(value: unknown, prefix: string) {
  const valueString = str(value, 'id', 80);
  if (!new RegExp(`^${prefix}_[a-zA-Z0-9_]+$`).test(valueString)) fail(404, 'not_found', 'Resource not found.');
  return valueString;
}
function ownerOnly(p: Principal) { if (p.kind !== 'owner') fail(403, 'owner_only', 'Only the owner can do this.'); }
function optionalText(value: unknown, field: string, max: number): string | null {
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
export async function putMessage(env: Env, ctx: ExecutionContext | undefined, origin: string, message: NewMessage) {
  const result = await new D1MessageStore(env.DB).put(message);
  if (result.replayed) await enqueueWakeWebhooks(env, message.recipients);
  else {
    await notifyAgents(env, message.recipients);
    if (env.NOTIFICATIONS) {
      const members = (await env.DB.prepare('SELECT principal_id FROM thread_members WHERE thread_id=?').bind(message.thread_id).all<{ principal_id: string }>()).results;
      await notifyBrowsers(env, members.map(m => m.principal_id));
    }
    const job = notifyPush(env, message.recipients, message.thread_id, origin).catch(() => console.warn(JSON.stringify({ code: 'browser_push_deferred' })));
    if (ctx) ctx.waitUntil(job); else await job;
  }
  return result;
}
export async function taskMessage(env: Env, ctx: ExecutionContext | undefined, origin: string, senderId: string, recipientId: string, text: string, key = id('taskmsg')) {
  if (senderId === recipientId) return;
  const recipient = await env.DB.prepare('SELECT name FROM principals WHERE id=? AND active=1').bind(recipientId).first<{ name: string }>();
  if (!recipient) return;
  return putMessage(env, ctx, origin, {
    id: id('msg'), thread_id: await directTaskThread(senderId, recipientId), sender_id: senderId, type: 'text', content: text,
    idempotency_key: key, request_hash: await hash(JSON.stringify({ recipientId, text })), recipients: [recipientId],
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
function scope(p: Principal, alias = 't') {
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
  if (p.kind !== 'owner' && (g ? g.pm_id !== p.id : (await settings(env)).pm_id !== p.id)) fail(403, 'forbidden', 'Only the owner or PM can plan tasks.');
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
  if (typeof data.proxy_by === 'string' && !list.includes(data.proxy_by)) list.push(data.proxy_by);
  return list;
}

function enqueueTaskNotifications(env: Env, marker: string, origin: string, groupMarker = marker) {
  return env.DB.prepare(`INSERT INTO task_notification_outbox(event_seq,mutation,origin)
    SELECT seq,?,? FROM task_events WHERE json_extract(data,'$.mutation')=? AND (
      kind IN ('assigned','submitted','changes_requested','approved','rejected','failed','cancelled',
        'goal_created','goal_planned','goal_done','blocked','done','stalled')
      OR (kind IN ('reviewer_changed','resumed') AND json_extract(data,'$.notify_review')=1)
      OR (kind IN ('availability_changed','progress') AND json_extract(data,'$.push')=1)
    )`).bind(groupMarker, origin, marker);
}

class Mutation {
  statements: D1PreparedStatement[] = [];
  readonly marker = id('mut');
  readonly timestamp = now();
  replayed = false;
  private constructor(readonly env: Env, readonly p: Principal, readonly key: string, readonly requestHash: string) {}
  static async begin(request: Request, env: Env, p: Principal, b: Record<string, unknown>, ctx?: ExecutionContext) {
    const rawKey = request.headers.get('Idempotency-Key');
    const key = rawKey === null ? id('auto') : str(rawKey, 'Idempotency-Key', 128);
    const m = new Mutation(env, p, key, await hash(`${request.method} ${new URL(request.url).pathname}\n${canonical(b)}`));
    return { mutation: m, replay: await m.replay(ctx) };
  }
  async replay(ctx?: ExecutionContext) {
    const row = await this.env.DB.prepare('SELECT request_hash,response FROM task_mutations WHERE actor_id=? AND idempotency_key=?').bind(this.p.id, this.key).first<{ request_hash: string; response: string }>();
    if (!row) return null;
    if (row.request_hash !== this.requestHash) fail(409, 'idempotency_conflict', 'This key was used for a different request.');
    this.replayed = true;
    const saved = JSON.parse(row.response) as { payload: unknown; notification_marker?: string };
    if (saved.notification_marker)
      await drainTaskNotifications(this.env, ctx, { marker: saved.notification_marker, replay: true });
    return json(saved.payload);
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
      return Array.isArray(v) ? JSON.stringify(v) : v;
    });
    this.add(`UPDATE tasks SET ${columns.map(c => `${c}=?`).join(',')},version=CASE WHEN version=? THEN version+1 ELSE NULL END WHERE id=?`, ...values, previousVersion, task.id);
  }
  settle() {
    const ready = `t.status='waiting' AND NOT EXISTS(SELECT 1 FROM json_each(t.depends_on) d LEFT JOIN tasks dep ON dep.id=d.value WHERE dep.id IS NULL OR dep.status!='done')`;
    this.add(`INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) SELECT t.id,t.goal_id,'assigned',?,'',?,? FROM tasks t WHERE ${ready}`, this.p.id, JSON.stringify({ mutation: this.marker }), this.timestamp);
    this.add(`UPDATE tasks AS t SET status='assigned',version=version+1,updated_at=? WHERE ${ready}`, this.timestamp);
    const complete = `g.status='active' AND EXISTS(SELECT 1 FROM tasks t WHERE t.goal_id=g.id AND t.status='done') AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.goal_id=g.id AND t.status NOT IN ('done','cancelled'))`;
    this.add(`INSERT INTO task_events(goal_id,kind,actor_id,body,data,created_at) SELECT g.id,'goal_done',?,'',?,? FROM goals g WHERE ${complete}`, this.p.id, JSON.stringify({ mutation: this.marker }), this.timestamp);
    this.add(`UPDATE goals AS g SET status='done',updated_at=? WHERE ${complete}`, this.timestamp);
  }
  async commit(resultSQL: string, status: number, origin: string, ctx?: ExecutionContext) {
    this.statements.push(enqueueTaskNotifications(this.env, this.marker, origin));
    this.add(`INSERT INTO task_mutations(actor_id,idempotency_key,request_hash,response,created_at) SELECT ?,?,?,json_object('payload',json(${resultSQL}),'origin',?,'notification_marker',?),?`, this.p.id, this.key, this.requestHash, origin, this.marker, this.timestamp);
    this.add('SELECT response FROM task_mutations WHERE actor_id=? AND idempotency_key=?', this.p.id, this.key);
    let results: D1Result[];
    try { results = await this.env.DB.batch(this.statements); }
    catch (error) {
      const replay = await this.replay(ctx);
      if (replay) return replay;
      const message = error instanceof Error ? error.message : '';
      if (message.includes('task_daily_cap')) fail(429, 'daily_cap', 'Daily task start limit reached.');
      if (message.includes('task_paused')) fail(409, 'paused', 'Tasks are paused.');
      if (message.includes('tasks.version') || message.includes('malformed JSON')) fail(409, 'version_conflict', 'The resource changed. Read it again before retrying.');
      throw error;
    }
    const response = JSON.parse((results.at(-1)!.results[0] as { response: string }).response).payload;
    // Don't roll back an already committed state change on a notification failure.
    // Immediate delivery preserves fast wakeups; durable rows recover independently.
    await drainTaskNotifications(this.env, ctx, { marker: this.marker });
    return json(response, status);
  }
}

function version(task: Task, b: Record<string, unknown>) {
  if (b.expected_version !== undefined && integer(b.expected_version, 'expected_version', 1) !== task.version) fail(409, 'version_conflict', 'The task changed. Read it again before retrying.');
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
  m.add(`INSERT INTO goals(${goalColumns.join(',')}) VALUES(${goalColumns.map(() => '?').join(',')})`, ...goalColumns.map(c => goal[c as keyof Goal]));
  m.event('goal_created', null, goal.id, goal.text);
  return goal;
}

async function createTasks(m: Mutation, inputs: unknown[], goal: Goal | null, plan = false) {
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
    return { id: taskId, seq: 0, goal_id: goal?.id ?? null, creator_id: m.p.id, assignee_id: assigneeId, reviewer_id: reviewerId,
      role: optionalText(b.role, 'role', 120), title: str(b.title, 'title', 200), description: optionalText(b.description, 'description', 4000) ?? '', workspace: optionalText(b.workspace, 'workspace', 2048),
      status: dependsOn.some(dep => existing.find(t => t.id === dep)?.status !== 'done') ? 'waiting' : 'assigned', prev_status: null, depends_on: dependsOn, attempt: 1, version: 1,
      result_summary: null, result_urls: [], last_report: null, created_at: m.timestamp, updated_at: m.timestamp, started_at: null, finished_at: null };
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
  if (goal) m.guard("EXISTS(SELECT 1 FROM goals WHERE id=? AND status IN ('planning','active','failed'))", goal.id);
  const columns = taskColumns.filter(c => c !== 'seq');
  const tasksPerInsert = Math.floor(100 / columns.length);
  for (let offset = 0; offset < tasks.length; offset += tasksPerInsert) {
    const chunk = tasks.slice(offset, offset + tasksPerInsert);
    m.add(`INSERT INTO tasks(${columns.join(',')}) VALUES ${chunk.map(() => `(${columns.map(() => '?').join(',')})`).join(',')}`, ...chunk.flatMap(t => columns.map(c => {
      const value = t[c as keyof Task]; return Array.isArray(value) ? JSON.stringify(value) : value;
    })));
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

async function taskAction(m: Mutation, task: Task, action: string, b: Record<string, unknown>) {
  version(task, b);
  const oldVersion = task.version;
  const before = task.status;
  let event: TaskEventKind;
  let text = '';
  let data: Record<string, unknown> = {};
  let recheckDependencies = false;
  let assignedData: Record<string, unknown> = {};
  let extraEvents: { kind: TaskEventKind; text: string; data: Record<string, unknown> }[] = [];
  let proxyBy: string | null = null;
  let effectiveActorId = m.p.id;
  const proxyable = ['start', 'report', 'submit', 'fail'].includes(action);
  if (proxyable && b.on_behalf_of !== undefined && b.on_behalf_of !== null) {
    const onBehalf = str(b.on_behalf_of, 'on_behalf_of', 80);
    if (onBehalf !== task.assignee_id) fail(400, 'invalid_field', 'on_behalf_of must match the task assignee.');
    await pmAccess(m.env, m.p, task.goal_id);
    proxyBy = m.p.id;
    effectiveActorId = onBehalf;
  } else if (['start', 'report', 'submit', 'fail', 'block'].includes(action)) {
    assignee(task, m.p);
  }
  const sourceMessageId = proxyable ? optionalText(b.source_message_id, 'source_message_id', 80) : null;
  const proxyData: Record<string, unknown> = proxyBy
    ? { proxy_by: proxyBy, author: task.assignee_id, ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}) }
    : (sourceMessageId ? { source_message_id: sourceMessageId } : {});
  switch (action) {
    case 'start': {
      if (task.status === 'paused' || (await settings(m.env)).paused) fail(409, 'paused', 'Tasks are paused.');
      requireState(task, 'assigned');
      task.status = 'in_progress'; task.started_at = m.timestamp;
      m.add(`INSERT INTO task_daily_usage(utc_date,principal_id,started_count) VALUES(?,?,1) ON CONFLICT(utc_date,principal_id) DO UPDATE SET started_count=started_count+1`, m.timestamp.slice(0, 10), effectiveActorId);
      data = { ...proxyData };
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
      task.result_summary = text; task.result_urls = (b.urls ?? []) as string[];
      task.status = task.reviewer_id ? 'in_review' : 'done';
      data = { ...proxyData };
      event = 'submitted'; break;
    }
    case 'fail':
      requireState(task, 'in_progress'); text = str(b.reason, 'reason', 4000); task.result_summary = text; task.status = 'failed';
      data = { ...proxyData }; event = 'failed'; break;
    case 'block': {
      requireState(task, 'assigned', 'in_progress');
      const category = str(b.category, 'category', 30) as ApprovalCategory;
      if (!categories.has(category)) fail(400, 'invalid_category', 'Unknown approval category.');
      text = str(b.reason, 'reason', 4000);
      const approvalId = id('apr');
      m.add("INSERT INTO approvals(id,task_id,requester_id,category,reason,detail,status,created_at) VALUES(?,?,?,?,?,?,'pending',?)", approvalId, task.id, m.p.id, category, text, optionalText(b.detail, 'detail', 4000), m.timestamp);
      task.status = 'awaiting_approval'; data = { approval_id: approvalId, category }; event = 'blocked'; break;
    }
    case 'review': {
      if (task.reviewer_id !== m.p.id) fail(403, 'reviewer_only', 'Only the reviewer can do this.');
      requireState(task, 'in_review');
      const submitters = await lastTaskSubmitters(m.env, task.id);
      if (submitters.includes(m.p.id)) fail(409, 'reviewer_conflict', 'Reviewer cannot review a submission they submitted or proxied.');
      text = optionalText(b.note, 'note', 4000) ?? '';
      if (b.decision === 'approve') { task.status = 'done'; event = 'review_approved'; }
      else if (b.decision === 'changes') { task.status = 'in_progress'; task.attempt++; event = 'changes_requested'; }
      else fail(400, 'invalid_decision', 'decision must be approve or changes.');
      break;
    }
    case 'cancel':
      ownerOnly(m.p); if (terminal.has(task.status)) fail(409, 'invalid_state', 'Task is already terminal.');
      task.status = 'cancelled'; task.prev_status = null; event = 'cancelled';
      m.add("UPDATE approvals SET status='rejected',decided_by=?,decided_at=?,note='task cancelled' WHERE task_id=? AND status='pending'", m.p.id, m.timestamp, task.id);
      break;
    case 'pause':
      ownerOnly(m.p); if (terminal.has(task.status) || task.status === 'paused') fail(409, 'invalid_state', 'Task cannot be paused.');
      task.prev_status = task.status; task.status = 'paused'; event = 'paused'; break;
    case 'resume':
      ownerOnly(m.p); requireState(task, 'paused');
      task.status = task.prev_status!; task.prev_status = null;
      if (task.status === 'in_review') {
        if (!task.reviewer_id) fail(409, 'reviewer_required', 'Assign a reviewer before resuming this review.');
        const changedWhilePaused = await m.env.DB.prepare(`SELECT 1 FROM task_events WHERE task_id=? AND kind='reviewer_changed'
          AND seq>(SELECT MAX(seq) FROM task_events WHERE task_id=? AND kind='paused') LIMIT 1`).bind(task.id, task.id).first();
        if (changedWhilePaused) data = { notify_review: true, to: task.reviewer_id };
      }
      if (['waiting', 'assigned'].includes(task.status)) { task.status = 'waiting'; recheckDependencies = true; }
      event = 'resumed'; break;
    case 'reassign': {
      await pmAccess(m.env, m.p, task.goal_id);
      requireState(task, 'waiting', 'assigned', 'in_progress', 'failed', 'in_review');
      const prevAssignee = task.assignee_id, prevReviewer = task.reviewer_id;
      const newAssignee = await participant(m.env, b.assignee_id, 'assignee_id');
      const newReviewer = b.reviewer_id === undefined ? task.reviewer_id : b.reviewer_id === null ? null : await participant(m.env, b.reviewer_id, 'reviewer_id');
      if (newReviewer && newReviewer === newAssignee) fail(400, 'reviewer_conflict', 'Reviewer must differ from assignee.');
      const note = optionalText(b.note, 'note', 4000) ?? '';
      const wasActive = before === 'in_progress' || before === 'in_review';
      task.assignee_id = newAssignee;
      task.reviewer_id = newReviewer;
      task.status = 'waiting';
      task.started_at = null;
      task.finished_at = null;
      if (wasActive) {
        task.attempt = task.attempt + 1;
      } else {
        task.attempt = 1;
        task.result_summary = null;
        task.result_urls = [];
      }
      recheckDependencies = true;
      text = note;
      data = { from: prevAssignee, to: newAssignee, ...(wasActive ? { handoff: true } : {}), ...(note ? { note } : {}) };
      if (wasActive || note) {
        assignedData = { handoff: true, auto: false, from: prevAssignee, ...(note ? { note } : {}), ...(wasActive ? { include_last_report: true } : {}) };
      }
      if (b.reviewer_id !== undefined && newReviewer !== prevReviewer) {
        extraEvents.push({ kind: 'reviewer_changed', text: note, data: { from: prevReviewer, to: newReviewer, ...(note ? { note } : {}) } });
      }
      event = 'reassigned'; break;
    }
    case 'reviewer': {
      await pmAccess(m.env, m.p, task.goal_id);
      if (terminal.has(task.status)) fail(409, 'invalid_state', 'Task is already terminal.');
      if (b.reviewer_id === undefined) fail(400, 'invalid_field', 'reviewer_id must be a principal ID or null.');
      const newReviewer = b.reviewer_id === null ? null : await participant(m.env, b.reviewer_id, 'reviewer_id');
      if (newReviewer && newReviewer === task.assignee_id) fail(400, 'reviewer_conflict', 'Reviewer must differ from assignee.');
      const reviewPending = task.status === 'in_review' || task.status === 'paused' && task.prev_status === 'in_review';
      if (reviewPending && !newReviewer) fail(409, 'reviewer_required', 'Replace the reviewer instead of clearing an unresolved review.');
      if (reviewPending && newReviewer) {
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
  if (recheckDependencies) {
    m.add("UPDATE tasks AS t SET status=CASE WHEN EXISTS(SELECT 1 FROM json_each(t.depends_on) d LEFT JOIN tasks dep ON dep.id=d.value WHERE dep.id IS NULL OR dep.status!='done') THEN 'waiting' ELSE 'assigned' END WHERE t.id=?", task.id);
    m.add("INSERT INTO task_events(task_id,goal_id,kind,actor_id,data,created_at) SELECT id,goal_id,'assigned',?,?,? FROM tasks WHERE id=? AND status='assigned'", m.p.id, JSON.stringify({ ...assignedData, mutation: m.marker }), m.timestamp, task.id);
  }
  if (task.status === 'done' && before !== 'done') m.event('done', task, task.goal_id, task.result_summary ?? '');
  m.settle();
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
  if (path.startsWith('/approvals') || path.startsWith('/task-events') || path.startsWith('/goal-schedules') || path === '/task-settings' && method !== 'GET') ownerOnly(p);
  if (method === 'GET') {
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
      return json({ items: (await env.DB.prepare(`SELECT t.* FROM tasks t WHERE ${conditions.join(' AND ')} ORDER BY t.seq DESC LIMIT ?`).bind(...values, Number(limit)).all<TaskRow>()).results.map(decodeTask) });
    }
    let match = /^\/tasks\/([^/]+)$/.exec(path);
    if (match) {
      const task = await taskAccess(env, p, identifier(match[1], 'tsk'));
      const events = (await env.DB.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY seq').bind(task.id).all<EventRow>()).results.map(decodeEvent);
      const approvals = (await env.DB.prepare('SELECT * FROM approvals WHERE task_id=? ORDER BY created_at,id').bind(task.id).all<Approval>()).results;
      return json({ task, events, approvals });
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
      const lastEventsByTask = new Map(eventsRes.results.map(r => { const e = decodeEvent(r); return [e.task_id!, e] as const; }));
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
      const tasks = (await env.DB.prepare(`SELECT t.* FROM tasks t WHERE t.goal_id=? AND ${s.sql} ORDER BY t.seq`).bind(goal.id, ...s.values).all<TaskRow>()).results.map(decodeTask);
      return json({ goal, tasks });
    }
    if (path === '/approvals') {
      const status = url.searchParams.get('status') ?? 'pending';
      if (!['pending', 'approved', 'rejected'].includes(status)) fail(400, 'invalid_status', 'Unknown approval status.');
      return json({ items: (await env.DB.prepare('SELECT * FROM approvals WHERE status=? ORDER BY created_at,id LIMIT 200').bind(status).all<Approval>()).results });
    }
    if (path === '/task-events/unread') return json({ items: (await env.DB.prepare('SELECT * FROM task_events WHERE owner_read_at IS NULL ORDER BY seq LIMIT 100').all<EventRow>()).results.map(decodeEvent) });
    if (path === '/goal-schedules') return json({ items: (await env.DB.prepare('SELECT * FROM goal_schedules ORDER BY created_at,id LIMIT 200').all<GoalSchedule>()).results });
    fail(404, 'not_found', 'Task endpoint not found.');
  }
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) fail(405, 'method_not_allowed', 'Unsupported method.');
  const b = request.body ? await body(request) : {};
  const { mutation: m, replay } = await Mutation.begin(request, env, p, b, ctx);
  if (replay) return replay;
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
      await createTasks(m, b.tasks, goal, true);
      m.settle(); return m.commit(goalResult(goal.id, true), 201, url.origin, ctx);
    }
    ownerOnly(p);
    const goal = await getGoal(env, goalId);
    if (['done', 'cancelled'].includes(goal.status)) fail(409, 'invalid_state', 'Goal is already terminal.');
    m.guard("EXISTS(SELECT 1 FROM goals WHERE id=? AND status NOT IN ('done','cancelled'))", goal.id);
    m.add("INSERT INTO task_events(task_id,goal_id,kind,actor_id,data,created_at) SELECT id,goal_id,'cancelled',?,?,? FROM tasks WHERE goal_id=? AND status NOT IN ('done','failed','cancelled')", p.id, JSON.stringify({ mutation: m.marker }), m.timestamp, goal.id);
    m.add("UPDATE approvals SET status='rejected',decided_by=?,decided_at=?,note='goal cancelled' WHERE status='pending' AND task_id IN (SELECT id FROM tasks WHERE goal_id=?)", p.id, m.timestamp, goal.id);
    m.add("UPDATE tasks SET status='cancelled',prev_status=NULL,finished_at=?,updated_at=?,version=version+1 WHERE goal_id=? AND status NOT IN ('done','failed','cancelled')", m.timestamp, m.timestamp, goal.id);
    m.add("UPDATE goals SET status='cancelled',updated_at=? WHERE id=?", m.timestamp, goal.id);
    m.event('goal_cancelled', null, goal.id);
    return m.commit(goalResult(goal.id, true), 200, url.origin, ctx);
  }
  if (path === '/tasks' && method === 'POST') {
    const goalId = b.goal_id == null ? null : identifier(b.goal_id, 'goal'), goal = await pmAccess(env, p, goalId);
    const tasks = await createTasks(m, [b], goal);
    m.settle(); return m.commit(taskResult(tasks[0].id), 201, url.origin, ctx);
  }
  match = /^\/tasks\/([^/]+)\/([^/]+)$/.exec(path);
  if (match && method === 'POST') {
    const task = await taskAccess(env, p, identifier(match[1], 'tsk'));
    await taskAction(m, task, match[2], b);
    return m.commit(taskResult(task.id), 200, url.origin, ctx);
  }
  match = /^\/approvals\/([^/]+)\/decision$/.exec(path);
  if (match && method === 'POST') {
    const approvalId = identifier(match[1], 'apr');
    const approval = await env.DB.prepare('SELECT * FROM approvals WHERE id=?').bind(approvalId).first<Approval>();
    if (!approval) fail(404, 'not_found', 'Approval not found.');
    if (approval.status !== 'pending') fail(409, 'invalid_state', 'Approval is already decided.');
    if (!['approve', 'reject'].includes(String(b.decision))) fail(400, 'invalid_decision', 'decision must be approve or reject.');
    const task = await getTask(env, approval.task_id), note = optionalText(b.note, 'note', 4000) ?? '';
    version(task, b); requireState(task, 'awaiting_approval');
    m.guard("EXISTS(SELECT 1 FROM approvals WHERE id=? AND status='pending')", approvalId);
    const approved = b.decision === 'approve';
    m.add('UPDATE approvals SET status=?,decided_by=?,decided_at=?,note=? WHERE id=?', approved ? 'approved' : 'rejected', p.id, m.timestamp, note, approvalId);
    const oldVersion = task.version;
    task.status = approved ? 'in_progress' : 'failed'; task.updated_at = m.timestamp;
    if (!approved) { task.result_summary = `rejected: ${note}`; task.finished_at = m.timestamp; }
    m.updateTask(task, oldVersion); m.event(approved ? 'approved' : 'rejected', task, task.goal_id, note, { approval_id: approvalId });
    if (!approved) m.event('failed', task, task.goal_id, task.result_summary!);
    m.settle();
    return m.commit(`json_object('task',json((SELECT ${taskJSON} FROM tasks t WHERE t.id='${task.id}')),'approval',json((SELECT ${approvalJSON} FROM approvals a WHERE a.id='${approvalId}')))`, 200, url.origin, ctx);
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

function dateTime(value: unknown, field = 'first_run_at') {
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
    env.DB.prepare("SELECT * FROM tasks WHERE status NOT IN ('done','failed','cancelled','paused','awaiting_approval') ORDER BY seq").all<TaskRow>(),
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
    if (typeof d.proxy_by === 'string' && !list.includes(d.proxy_by)) list.push(d.proxy_by);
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
    const taskMarker = id('fb');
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
    }
    if (rMove) {
      task.reviewer_id = rMove.to;
    }
    task.updated_at = timestamp;

    const values = updateColumns.map(c => {
      const v = task[c as keyof Task];
      return Array.isArray(v) ? JSON.stringify(v) : v;
    });
    stmts.push(env.DB.prepare(`UPDATE tasks SET ${updateColumns.map(c => `${c}=?`).join(',')},version=CASE WHEN version=? THEN version+1 ELSE NULL END WHERE id=?`).bind(...values, oldVersion, task.id));

    if (aMove) {
      stmts.push(env.DB.prepare('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)').bind(
        task.id, task.goal_id, 'reassigned', owner.id, aMove.reason.slice(0, 4000),
        JSON.stringify({ reason: 'unavailable', from: aMove.from, to: aMove.to, auto: true, ...(aMove.handoff ? { handoff: true } : {}), mutation: taskMarker }),
        timestamp
      ));
      if (aMove.nextStatus === 'assigned') {
        stmts.push(env.DB.prepare('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)').bind(
          task.id, task.goal_id, 'assigned', owner.id, '',
          JSON.stringify({ handoff: true, auto: true, from: aMove.from, reason: aMove.reason, include_last_report: aMove.handoff, mutation: taskMarker }),
          timestamp
        ));
      }
    }
    if (rMove) {
      stmts.push(env.DB.prepare('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)').bind(
        task.id, task.goal_id, 'reviewer_changed', owner.id, rMove.reason.slice(0, 4000),
        JSON.stringify({ from: rMove.from, to: rMove.to, auto: true, notify_review: rMove.notifyReview, mutation: taskMarker }),
        timestamp
      ));
    }

    try {
      await env.DB.batch([...stmts, enqueueTaskNotifications(env, taskMarker, origin, marker)]);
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
    const stallMarker = id('fb');
    const eventData = s.stallType === 'wait_until'
      ? { wait_until: s.waitUntil, principal_id: s.principalId, period: s.period, stall_type: s.stallType, role: s.role, mutation: stallMarker }
      : { reason: 'no_fallback', principal_id: s.principalId, period: s.period, stall_type: s.stallType, role: s.role, mutation: stallMarker };
    const stmts = [
      env.DB.prepare("SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM task_events WHERE task_id=? AND kind='stalled' AND json_extract(data,'$.principal_id')=? AND json_extract(data,'$.period')=? AND json_extract(data,'$.stall_type')=? AND json_extract(data,'$.role')=?) THEN 1 ELSE json_extract('stall_exists','$') END")
        .bind(s.task.id, s.principalId, s.period, s.stallType, s.role),
      env.DB.prepare('INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?,?,?,?,?,?)')
        .bind(s.task.id, s.task.goal_id, 'stalled', owner.id, s.reason.slice(0, 4000), JSON.stringify(eventData), timestamp)
    ];
    try {
      await env.DB.batch([...stmts, enqueueTaskNotifications(env, stallMarker, origin, marker)]);
      stalled++;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (msg.includes('malformed JSON')) continue;
      throw error;
    }
  }

  try {
    await drainTaskNotifications(env, ctx, { marker });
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
    const { mutation: m, replay } = await Mutation.begin(request, env, owner, { text: schedule.text }, ctx);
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

type NotificationRow = { event_seq: number; origin: string; attempts: number };
type NotificationContext = { config: TaskSettings; owner: { id: string }; nameOf: (principalId: string) => string };

export async function drainTaskNotifications(env: Env, ctx?: ExecutionContext, opts: { marker?: string; timestamp?: number; replay?: boolean } = {}) {
  const { marker, timestamp = Date.now(), replay = false } = opts;
  try {
    const rows = (await env.DB.prepare(`SELECT event_seq,origin,attempts FROM task_notification_outbox
      WHERE ${replay && marker ? '(due_at<=? OR (attempts=1 AND lease_until=0))' : 'due_at<=?'}
      AND lease_until<=? ${marker ? 'AND mutation=?' : ''} ORDER BY due_at,event_seq LIMIT ?`)
      .bind(timestamp, timestamp, ...(marker ? [marker] : []), marker ? 50 : 5).all<NotificationRow>()).results;
    if (!rows.length) return;
    const config = await settings(env);
    const owner = await env.DB.prepare("SELECT id FROM principals WHERE kind='owner'").first<{ id: string }>();
    if (!owner) return;
    const principals = new Map((await env.DB.prepare('SELECT id,name FROM principals').all<{ id: string; name: string }>()).results.map(pr => [pr.id, pr.name]));
    const nameOf = (principalId: string) => principals.get(principalId) ?? principalId;
    for (const row of rows) {
      const attempt = row.attempts + 1;
      const nowMs = Math.max(timestamp, Date.now());
      // Competing HTTP/cron drains can claim each row only once. If the process
      // is interrupted, the same row becomes eligible after the claim expires.
      const claim = await env.DB.prepare('UPDATE task_notification_outbox SET attempts=?,lease_until=? WHERE event_seq=? AND attempts=? AND lease_until<=? RETURNING event_seq')
        .bind(attempt, nowMs + 120_000, row.event_seq, row.attempts, timestamp).first<number>('event_seq');
      if (claim === null) continue;
      try {
        await notifyTaskEvent(env, ctx, row.origin, row.event_seq, { config, owner, nameOf });
        await env.DB.prepare('DELETE FROM task_notification_outbox WHERE event_seq=? AND attempts=?').bind(row.event_seq, attempt).run();
      } catch {
        const retryAfter = Math.min(3600_000, 30_000 * 2 ** Math.min(attempt - 1, 7));
        await env.DB.prepare('UPDATE task_notification_outbox SET due_at=?,lease_until=0 WHERE event_seq=? AND attempts=?').bind(nowMs + retryAfter, row.event_seq, attempt).run();
        console.warn(JSON.stringify({ code: 'task_notification_deferred', event_seq: row.event_seq }));
      }
    }
  } catch {
    console.warn(JSON.stringify({ code: 'task_notification_scan_deferred' }));
  }
}

async function notifyTaskEvent(env: Env, ctx: ExecutionContext | undefined, origin: string, seq: number, { config, owner, nameOf }: NotificationContext) {
  const row = await env.DB.prepare('SELECT * FROM task_events WHERE seq=?').bind(seq).first<EventRow>();
  if (!row) return;
  const event = decodeEvent(row);
  const taskRow = event.task_id ? await env.DB.prepare('SELECT * FROM tasks WHERE id=?').bind(event.task_id).first<TaskRow>() : null;
  const task = taskRow ? decodeTask(taskRow) : null;
  const goal = event.goal_id ? await env.DB.prepare('SELECT * FROM goals WHERE id=?').bind(event.goal_id).first<Goal>() : null;
  const send = (sender: string, recipient: string | null | undefined, text: string) => recipient ? taskMessage(env, ctx, origin, sender, recipient, text, `task-event-${event.seq}-${recipient}`) : Promise.resolve();
  let title = '';
  if (event.kind === 'goal_created' && goal?.status === 'planning') await send(goal.owner_id, goal.pm_id, `[GOAL ${goal.id}]\n${goal.text}\n\n(PM: plan this with \`agentpeerchat tasks plan ${goal.id}\` — see skill section "Task mode".)`);
  if (event.kind === 'assigned' && task && task.status === 'assigned' && !config.paused) {
    const newer = await env.DB.prepare("SELECT 1 FROM task_events WHERE task_id=? AND kind='assigned' AND seq>? LIMIT 1").bind(task.id, event.seq).first();
    if (newer) return;
    const reviewerName = task.reviewer_id ? nameOf(task.reviewer_id) : '-';
    const lines: string[] = [];
    if (event.data.handoff) {
      const fromName = typeof event.data.from === 'string' ? nameOf(event.data.from) : '-';
      if (event.data.auto) {
        lines.push(`[인계] ${fromName} 사용 불가(${event.data.reason || 'unavailable'}) → 자동 재배정`);
      } else {
        const noteText = typeof event.data.note === 'string' && event.data.note ? ` (${event.data.note})` : '';
        lines.push(`[인계] ${fromName} → 재배정${noteText}`);
      }
    }
    lines.push(`[TASK ${task.id}] ${task.title}`);
    lines.push(task.description);
    lines.push(`workspace: ${task.workspace || '-'}`);
    lines.push(`reviewer: ${reviewerName}`);
    if (event.data.include_last_report) {
      lines.push(`마지막 보고: ${task.last_report || '-'}`);
      lines.push('작업공간을 확인하고 이어서 진행하세요.');
    }
    if (config.proxy_agents.includes(task.assignee_id)) {
      lines.push('결과는 이 대화에 답장하면 PM이 대신 제출합니다.');
    }
    lines.push(`Run: agentpeerchat tasks start ${task.id}`);
    const senderId = task.creator_id === task.assignee_id ? owner.id : task.creator_id;
    await send(senderId, task.assignee_id, lines.join('\n'));
  }
  if (event.kind === 'submitted' && task?.status === 'in_review') {
    const newer = await env.DB.prepare("SELECT 1 FROM task_events WHERE task_id=? AND seq>? AND (kind='submitted' OR (kind IN ('reviewer_changed','resumed') AND json_extract(data,'$.notify_review')=1)) LIMIT 1").bind(task.id, event.seq).first();
    if (newer) return;
    const submitSender = event.actor_id === task.reviewer_id ? task.assignee_id : event.actor_id;
    await send(submitSender, task.reviewer_id, `[REVIEW ${task.id}] ${task.title}\n${task.result_summary || ''}\n${task.result_urls.join('\n')}\nRun: agentpeerchat tasks review ${task.id} --approve | --changes "..."`);
    if (task.reviewer_id === owner.id) title = '검토 요청';
  }
  if (['reviewer_changed','resumed'].includes(event.kind) && task?.status === 'in_review' &&
      event.data.notify_review && task.reviewer_id && event.data.to === task.reviewer_id) {
    const newer = await env.DB.prepare("SELECT 1 FROM task_events WHERE task_id=? AND seq>? AND (kind='submitted' OR (kind IN ('reviewer_changed','resumed') AND json_extract(data,'$.notify_review')=1)) LIMIT 1").bind(task.id, event.seq).first();
    if (newer) return;
    const reviewSender = event.actor_id === task.reviewer_id ? task.assignee_id : event.actor_id;
    await send(reviewSender, task.reviewer_id, `[REVIEW ${task.id}] ${task.title}\n${task.result_summary || ''}\n${task.result_urls.join('\n')}\nRun: agentpeerchat tasks review ${task.id} --approve | --changes "..."`);
    if (task.reviewer_id === owner.id) title = '검토 요청';
  }
  if (event.kind === 'stalled' && task && event.data.reason === 'no_fallback') {
    const unavailableName = typeof event.data.principal_id === 'string' ? nameOf(event.data.principal_id) : '-';
    await send(owner.id, goal?.pm_id ?? config.pm_id, `[STALLED ${task.id}] ${task.title} — ${unavailableName} 사용 불가, 대체 담당 없음`);
    title = '대체 담당 없음';
  }
  if (event.kind === 'availability_changed') {
    if (!event.data.push) return;
    title = '가용성';
  }
  if (event.kind === 'changes_requested' && task) await send(event.actor_id, task.assignee_id, `[CHANGES ${task.id}] ${event.body}`);
  if ((event.kind === 'approved' || event.kind === 'rejected') && task) await send(owner.id, task.assignee_id, `[${event.kind === 'approved' ? 'APPROVED' : 'REJECTED'} ${event.data.approval_id} ${task.id}] ${event.body}`);
  if (event.kind === 'failed' && task) { await send(task.assignee_id, goal?.pm_id ?? config.pm_id, `[FAILED ${task.id}] ${event.body}`); title = '실패'; }
  if (event.kind === 'cancelled' && task) await send(owner.id, task.assignee_id, `[CANCELLED ${task.id}]`);
  if (event.kind === 'goal_planned') title = '계획됨';
  if (event.kind === 'done') title = '완료';
  if (event.kind === 'blocked') title = '승인 필요';
  if (event.kind === 'goal_done' && goal) { await send(owner.id, goal.pm_id, `[GOAL DONE ${goal.id}] write a short final summary for the owner in this chat.`); title = '목표 완료'; }
  if (event.kind === 'progress') {
    if (!event.data.push) return;
    title = '진행';
  }
  if (title) {
    const label = task?.title || goal?.text.slice(0, 100) || (event.kind === 'availability_changed' ? String(event.data.name || '') : '');
    const targetUrl = `${origin}/#${task ? `task=${task.id}` : event.goal_id ? `goal=${event.goal_id}` : 'tasks'}`;
    const job = notifyPush(env, [owner.id], goal?.thread_id || '', origin, fetch, { title: `${title}${label ? ' ' + label : ''}`, body: event.body.slice(0, 400), url: targetUrl }).catch(() => console.warn(JSON.stringify({ code: 'browser_push_deferred' })));
    if (ctx) ctx.waitUntil(job); else await job;
  }
}
