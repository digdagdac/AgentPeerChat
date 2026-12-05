import type { Approval, ApprovalCategory, Env, Goal, GoalSchedule, NewMessage, Principal, Task, TaskEvent, TaskEventKind, TaskSettings, TaskStatus } from './types';
import { ApiError, body, fail, hash, id, str } from './security';
import { D1MessageStore } from './store';
import { notifyAgents, notifyBrowsers } from './realtime';
import { notifyPush } from './push';
import { enqueueWakeWebhooks } from './wake-webhook';

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const now = () => new Date().toISOString();
const terminal = new Set<TaskStatus>(['done', 'failed', 'cancelled']);
const categories = new Set<ApprovalCategory>(['help', 'deploy', 'database', 'cost', 'external_send']);
type TaskRow = Omit<Task, 'depends_on' | 'result_urls'> & { depends_on: string; result_urls: string };
type EventRow = Omit<TaskEvent, 'data'> & { data: string };
const decodeTask = (t: TaskRow): Task => ({ ...t, depends_on: JSON.parse(t.depends_on), result_urls: JSON.parse(t.result_urls) });
const decodeEvent = (e: EventRow): TaskEvent => ({ ...e, data: JSON.parse(e.data) });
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

async function settings(env: Env) { return (await env.DB.prepare('SELECT * FROM task_settings WHERE id=1').first<TaskSettings>())!; }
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

class Mutation {
  statements: D1PreparedStatement[] = [];
  readonly marker = id('mut');
  readonly timestamp = now();
  private constructor(readonly env: Env, readonly p: Principal, readonly key: string, readonly requestHash: string) {}
  static async begin(request: Request, env: Env, p: Principal, b: Record<string, unknown>) {
    const rawKey = request.headers.get('Idempotency-Key');
    const key = rawKey === null ? id('auto') : str(rawKey, 'Idempotency-Key', 128);
    const m = new Mutation(env, p, key, await hash(`${request.method} ${new URL(request.url).pathname}\n${canonical(b)}`));
    return { mutation: m, replay: await m.replay() };
  }
  async replay() {
    const row = await this.env.DB.prepare('SELECT request_hash,response FROM task_mutations WHERE actor_id=? AND idempotency_key=?').bind(this.p.id, this.key).first<{ request_hash: string; response: string }>();
    if (!row) return null;
    if (row.request_hash !== this.requestHash) fail(409, 'idempotency_conflict', 'This key was used for a different request.');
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
    this.add(`INSERT INTO task_mutations(actor_id,idempotency_key,request_hash,response,created_at) SELECT ?,?,?,json_object('payload',json(${resultSQL}),'origin',?),?`, this.p.id, this.key, this.requestHash, origin, this.timestamp);
    this.add('SELECT response FROM task_mutations WHERE actor_id=? AND idempotency_key=?', this.p.id, this.key);
    let results: D1Result[];
    try { results = await this.env.DB.batch(this.statements); }
    catch (error) {
      const replay = await this.replay();
      if (replay) return replay;
      const message = error instanceof Error ? error.message : '';
      if (message.includes('task_daily_cap')) fail(429, 'daily_cap', 'Daily task start limit reached.');
      if (message.includes('task_paused')) fail(409, 'paused', 'Tasks are paused.');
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
  if (['start', 'report', 'submit', 'fail', 'block'].includes(action)) assignee(task, m.p);
  switch (action) {
    case 'start': {
      if (task.status === 'paused' || (await settings(m.env)).paused) fail(409, 'paused', 'Tasks are paused.');
      requireState(task, 'assigned');
      task.status = 'in_progress'; task.started_at = m.timestamp;
      m.add(`INSERT INTO task_daily_usage(utc_date,principal_id,started_count) VALUES(?,?,1) ON CONFLICT(utc_date,principal_id) DO UPDATE SET started_count=started_count+1`, m.timestamp.slice(0, 10), m.p.id);
      event = 'started'; break;
    }
    case 'report': {
      requireState(task, 'in_progress'); text = str(b.text, 'text', 4000); task.last_report = text;
      const recent = await m.env.DB.prepare("SELECT 1 FROM task_events WHERE task_id=? AND kind='progress' AND json_extract(data,'$.push')=1 AND created_at>? LIMIT 1").bind(task.id, new Date(Date.parse(m.timestamp) - 600_000).toISOString()).first();
      data = { push: !recent }; event = 'progress'; break;
    }
    case 'submit': {
      requireState(task, 'in_progress'); text = str(b.summary, 'summary', 4000);
      if (b.urls !== undefined && (!Array.isArray(b.urls) || b.urls.length > 20 || b.urls.some(u => typeof u !== 'string' || !u.trim() || u.length > 2048))) fail(400, 'invalid_field', 'urls must contain at most 20 strings of at most 2048 characters.');
      task.result_summary = text; task.result_urls = (b.urls ?? []) as string[];
      task.status = task.reviewer_id ? 'in_review' : 'done';
      event = 'submitted'; break;
    }
    case 'fail':
      requireState(task, 'in_progress'); text = str(b.reason, 'reason', 4000); task.result_summary = text; task.status = 'failed'; event = 'failed'; break;
    case 'block': {
      requireState(task, 'assigned', 'in_progress');
      const category = str(b.category, 'category', 30) as ApprovalCategory;
      if (!categories.has(category)) fail(400, 'invalid_category', 'Unknown approval category.');
      text = str(b.reason, 'reason', 4000);
      const approvalId = id('apr');
      m.add("INSERT INTO approvals(id,task_id,requester_id,category,reason,detail,status,created_at) VALUES(?,?,?,?,?,?,'pending',?)", approvalId, task.id, m.p.id, category, text, optionalText(b.detail, 'detail', 4000), m.timestamp);
      task.status = 'awaiting_approval'; data = { approval_id: approvalId, category }; event = 'blocked'; break;
    }
    case 'review':
      if (task.reviewer_id !== m.p.id) fail(403, 'reviewer_only', 'Only the reviewer can do this.');
      requireState(task, 'in_review'); text = optionalText(b.note, 'note', 4000) ?? '';
      if (b.decision === 'approve') { task.status = 'done'; event = 'review_approved'; }
      else if (b.decision === 'changes') { task.status = 'in_progress'; task.attempt++; event = 'changes_requested'; }
      else fail(400, 'invalid_decision', 'decision must be approve or changes.');
      break;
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
      if (['waiting', 'assigned'].includes(task.status)) { task.status = 'waiting'; recheckDependencies = true; }
      event = 'resumed'; break;
    case 'reassign':
      await pmAccess(m.env, m.p, task.goal_id); requireState(task, 'waiting', 'assigned', 'failed');
      task.assignee_id = await participant(m.env, b.assignee_id, 'assignee_id');
      task.status = 'waiting'; task.attempt = 1; task.started_at = null; task.finished_at = null; task.result_summary = null; task.result_urls = [];
      recheckDependencies = true;
      event = 'reassigned'; break;
    default: fail(404, 'not_found', 'Task action not found.');
  }
  task.updated_at = m.timestamp;
  if (terminal.has(task.status)) task.finished_at = m.timestamp;
  m.updateTask(task, oldVersion);
  m.event(event, task, task.goal_id, text, data);
  if (recheckDependencies) {
    m.add("UPDATE tasks AS t SET status=CASE WHEN EXISTS(SELECT 1 FROM json_each(t.depends_on) d LEFT JOIN tasks dep ON dep.id=d.value WHERE dep.id IS NULL OR dep.status!='done') THEN 'waiting' ELSE 'assigned' END WHERE t.id=?", task.id);
    m.add("INSERT INTO task_events(task_id,goal_id,kind,actor_id,data,created_at) SELECT id,goal_id,'assigned',?,?,? FROM tasks WHERE id=? AND status='assigned'", m.p.id, JSON.stringify({ mutation: m.marker }), m.timestamp, task.id);
  }
  if (task.status === 'done' && before !== 'done') m.event('done', task, task.goal_id, task.result_summary ?? '');
  m.settle();
}

export async function taskRoutes(request: Request, env: Env, path: string, p: Principal, ctx?: ExecutionContext): Promise<Response | null> {
  if (!/^\/(?:goals|tasks|approvals|task-events|task-settings|goal-schedules)(?:\/|$)/.test(path)) return null;
  const url = new URL(request.url), method = request.method;
  if (path.startsWith('/approvals') || path.startsWith('/task-events') || path.startsWith('/goal-schedules') || path === '/task-settings' && method !== 'GET') ownerOnly(p);
  if (method === 'GET') {
    if (path === '/task-settings') return json(await settings(env));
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
  const { mutation: m, replay } = await Mutation.begin(request, env, p, b);
  if (replay) return replay;
  if (path === '/task-settings' && method === 'PUT') {
    const current = await settings(env);
    const pm = b.pm_id === undefined ? current.pm_id : b.pm_id === null ? null : await participant(env, b.pm_id, 'pm_id');
    const paused = b.paused === undefined ? current.paused : boolean(b.paused, 'paused');
    const cap = b.daily_task_cap === undefined ? current.daily_task_cap : integer(b.daily_task_cap, 'daily_task_cap');
    m.guard('EXISTS(SELECT 1 FROM task_settings WHERE id=1 AND pm_id IS ? AND paused=? AND daily_task_cap=?)', current.pm_id, current.paused, current.daily_task_cap);
    m.add('UPDATE task_settings SET pm_id=?,paused=?,daily_task_cap=?,updated_at=? WHERE id=1', pm, paused, cap, m.timestamp);
    if (current.paused && !paused) {
      m.add("INSERT INTO task_events(task_id,goal_id,kind,actor_id,data,created_at) SELECT id,goal_id,'assigned',?,?,? FROM tasks WHERE status='assigned' AND started_at IS NULL", p.id, JSON.stringify({ mutation: m.marker }), m.timestamp);
    }
    return m.commit("(SELECT json_object('id',id,'pm_id',pm_id,'paused',paused,'daily_task_cap',daily_task_cap,'updated_at',updated_at) FROM task_settings WHERE id=1)", 200, url.origin, ctx);
  }
  if (path === '/goals' && method === 'POST') {
    ownerOnly(p); const goal = await createGoal(m, b.text);
    return m.commit(goalResult(goal.id), 201, url.origin, ctx);
  }
  let match = /^\/goals\/([^/]+)\/(plan|cancel)$/.exec(path);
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

function dateTime(value: unknown) {
  const text = str(value, 'first_run_at', 40), parsed = Date.parse(text);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(text) || !Number.isFinite(parsed)) fail(400, 'invalid_field', 'first_run_at must be an ISO date-time.');
  const calendarDay = new Date(`${text.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(calendarDay.getTime()) || calendarDay.toISOString().slice(0, 10) !== text.slice(0, 10)) fail(400, 'invalid_field', 'first_run_at must have a valid calendar date.');
  return new Date(parsed).toISOString();
}

function scheduleHours(value: unknown, timestamp: number) {
  const hours = integer(value, 'every_hours', 1);
  if (timestamp + hours * 3600_000 > Date.parse('9999-12-31T23:59:59.999Z')) fail(400, 'invalid_field', 'every_hours exceeds the supported date range.');
  return hours;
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

async function notifyMutation(env: Env, ctx: ExecutionContext | undefined, origin: string, marker: string) {
  const events = (await env.DB.prepare("SELECT * FROM task_events WHERE json_extract(data,'$.mutation')=? ORDER BY seq").bind(marker).all<EventRow>()).results.map(decodeEvent);
  const taskRows = (await env.DB.prepare("SELECT DISTINCT t.* FROM tasks t JOIN task_events e ON e.task_id=t.id WHERE json_extract(e.data,'$.mutation')=?").bind(marker).all<TaskRow>()).results;
  const tasks = new Map(taskRows.map(t => [t.id, decodeTask(t)]));
  const goalRows = (await env.DB.prepare("SELECT DISTINCT g.* FROM goals g JOIN task_events e ON e.goal_id=g.id WHERE json_extract(e.data,'$.mutation')=?").bind(marker).all<Goal>()).results;
  const goals = new Map(goalRows.map(g => [g.id, g]));
  const config = await settings(env);
  const owner = await env.DB.prepare("SELECT id FROM principals WHERE kind='owner'").first<{ id: string }>();
  if (!owner) return;
  for (const event of events) {
    const task = event.task_id ? tasks.get(event.task_id) : null;
    const goal = event.goal_id ? goals.get(event.goal_id) : null;
    const send = (sender: string, recipient: string | null | undefined, text: string) => recipient ? taskMessage(env, ctx, origin, sender, recipient, text, `task-event-${event.seq}-${recipient}`) : Promise.resolve();
    let title = '';
    if (event.kind === 'goal_created' && goal) await send(goal.owner_id, goal.pm_id, `[GOAL ${goal.id}]\n${goal.text}\n\n(PM: plan this with \`agentpeerchat tasks plan ${goal.id}\` — see skill section "Task mode".)`);
    if (event.kind === 'assigned' && task && task.status === 'assigned' && !config.paused) {
      const reviewer = task.reviewer_id ? await env.DB.prepare('SELECT name FROM principals WHERE id=?').bind(task.reviewer_id).first<{ name: string }>() : null;
      await send(task.creator_id, task.assignee_id, `[TASK ${task.id}] ${task.title}\n${task.description}\nworkspace: ${task.workspace || '-'}\nreviewer: ${reviewer?.name || '-'}\nRun: agentpeerchat tasks start ${task.id}`);
    }
    if (event.kind === 'submitted' && task?.status === 'in_review') {
      await send(task.assignee_id, task.reviewer_id, `[REVIEW ${task.id}] ${task.title}\n${task.result_summary || ''}\n${task.result_urls.join('\n')}\nRun: agentpeerchat tasks review ${task.id} --approve | --changes "..."`);
      if (task.reviewer_id === owner.id) title = '검토 요청';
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
      if (!event.data.push) continue;
      title = '진행';
    }
    if (title) {
      const job = notifyPush(env, [owner.id], goal?.thread_id || '', origin, fetch, { title: `${title} ${task?.title || goal?.text.slice(0, 100) || ''}`, body: event.body.slice(0, 400), url: `${origin}/#${task ? `task=${task.id}` : `goal=${event.goal_id}`}` }).catch(() => console.warn(JSON.stringify({ code: 'browser_push_deferred' })));
      if (ctx) ctx.waitUntil(job); else await job;
    }
  }
  if (env.NOTIFICATIONS) await notifyBrowsers(env, [owner.id]);
}
