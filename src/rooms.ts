import type { Env, Principal } from './types';
import { body, fail, str } from './security';
import { Mutation, createTasks, decodeTask, optionalText, redactResponse, redactTaskSources, scope, taskJSON, taskResult, type TaskRow } from './tasks';

// Room work (item 70 batch 2). A room is a conversation (thread).
// - The owner delegates a limited Lead per room: allowed task kinds and an
//   assignment quota that is charged atomically with the task insert.
// - Build and Review roles are per room; the reviewer must be a different
//   principal, and a different model is recommended.
// - Tasks made from a message keep source_message_id, linked both ways.

export const FORBIDDEN_LEAD_ACTIONS = ['change_roles', 'change_delegation', 'register_machine', 'change_subscription', 'approve_external_effect', 'manual_proxy_submit'] as const;
const periods = new Set(['none', 'day', 'week']);
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
interface LeadRow { thread_id: string; principal_id: string; allowed_task_kinds: string; assignment_limit: number; assignment_used: number; reset_period: 'none' | 'day' | 'week'; period_started_at: string; updated_by: string; updated_at: string }
interface RoleRow { thread_id: string; role: 'build' | 'review'; principal_id: string; model: string | null; updated_by: string; updated_at: string }

function resetsAt(lead: LeadRow): string | null {
  if (lead.reset_period === 'none') return null;
  const start = Date.parse(lead.period_started_at);
  return new Date(start + (lead.reset_period === 'day' ? 1 : 7) * 86_400_000).toISOString();
}
const due = (lead: LeadRow, nowMs: number) => { const at = resetsAt(lead); return at !== null && Date.parse(at) <= nowMs; };

// The server computes the summary at read time; commands re-check everything.
export function delegatedPolicy(lead: LeadRow, nowMs = Date.now()) {
  const used = due(lead, nowMs) ? 0 : lead.assignment_used;
  const nextReset = due(lead, nowMs) ? new Date(nowMs + (lead.reset_period === 'day' ? 1 : 7) * 86_400_000).toISOString() : resetsAt(lead);
  return { allowed_task_kinds: JSON.parse(lead.allowed_task_kinds) as string[],
    assignment_quota: { limit: lead.assignment_limit, remaining: Math.max(0, lead.assignment_limit - used), resets_at: nextReset },
    forbidden_actions: [...FORBIDDEN_LEAD_ACTIONS] };
}

async function room(env: Env, p: Principal, threadId: string) {
  const thread = await env.DB.prepare('SELECT id,kind FROM threads WHERE id=?').bind(threadId).first<{ id: string; kind: string }>();
  if (!thread) fail(404, 'not_found', 'Thread not found.');
  if (p.kind === 'agent' && !await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?').bind(threadId, p.id).first()) fail(404, 'not_found', 'Thread not found.');
  return thread;
}
async function members(env: Env, threadId: string) {
  return new Set((await env.DB.prepare('SELECT tm.principal_id FROM thread_members tm JOIN principals p ON p.id=tm.principal_id WHERE tm.thread_id=? AND p.active=1').bind(threadId).all<{ principal_id: string }>()).results.map(r => r.principal_id));
}
async function lead(env: Env, threadId: string) { return env.DB.prepare('SELECT * FROM room_leads WHERE thread_id=?').bind(threadId).first<LeadRow>(); }
async function roles(env: Env, threadId: string) {
  const rows = (await env.DB.prepare('SELECT * FROM room_roles WHERE thread_id=?').bind(threadId).all<RoleRow>()).results;
  const build = rows.find(r => r.role === 'build') ?? null, review = rows.find(r => r.role === 'review') ?? null;
  const sameModel = build?.model && review?.model ? build.model.toLowerCase() === review.model.toLowerCase() : null;
  return { build: build && { principal_id: build.principal_id, model: build.model }, review: review && { principal_id: review.principal_id, model: review.model },
    review_recommendation: { different_agent: true, different_model: sameModel === null ? null : !sameModel,
      warning: sameModel ? 'review_same_model' : null } };
}
function taskKinds(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) fail(400, 'invalid_field', 'allowed_task_kinds must list 1-20 kinds.');
  return [...new Set(value.map(v => { const kind = str(v, 'allowed_task_kinds', 40); if (!/^[a-z0-9][a-z0-9_-]*$/.test(kind)) fail(400, 'invalid_field', 'Task kinds use lowercase letters, digits, - and _.'); return kind; }))];
}

export async function roomRoutes(request: Request, env: Env, path: string, p: Principal, ctx?: ExecutionContext): Promise<Response | null> {
  const match = /^\/threads\/([^/]+)\/(lead|roles|tasks)$/.exec(path);
  if (!match) return null;
  const threadId = match[1], kind = match[2], method = request.method, nowMs = Date.now(), url = new URL(request.url);
  const thread = await room(env, p, threadId);
  const ownerOnly = () => { if (p.kind !== 'owner') fail(403, 'owner_only', 'Only the owner can change room delegation or roles.'); };

  if (kind === 'lead') {
    const current = await lead(env, threadId);
    if (method === 'GET') {
      // Only the Lead itself and the owner see the delegation summary.
      if (p.kind !== 'owner' && current?.principal_id !== p.id) fail(404, 'not_found', 'Delegation not found.');
      return json({ lead: current ? { principal_id: current.principal_id, delegated_policy: delegatedPolicy(current, nowMs), updated_at: current.updated_at } : null });
    }
    ownerOnly();
    if (method === 'DELETE') { await env.DB.prepare('DELETE FROM room_leads WHERE thread_id=?').bind(threadId).run(); return json({ lead: null }); }
    if (method !== 'PUT') fail(405, 'method_not_allowed', 'Use GET, PUT or DELETE.');
    if (thread.kind === 'direct') fail(400, 'direct_room', 'Create a group to delegate a Lead.');
    const b = await body(request), principalId = str(b.principal_id, 'principal_id', 80);
    if (!(await members(env, threadId)).has(principalId)) fail(400, 'invalid_lead', 'The Lead must be an active member of this room.');
    const kinds = taskKinds(b.allowed_task_kinds);
    const limit = b.assignment_limit;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0 || limit > 10000) fail(400, 'invalid_field', 'assignment_limit must be an integer from 0 to 10000.');
    const period = b.reset_period === undefined ? 'none' : str(b.reset_period, 'reset_period', 10);
    if (!periods.has(period)) fail(400, 'invalid_field', 'reset_period must be none, day or week.');
    const sameLead = current?.principal_id === principalId && current.reset_period === period;
    const used = sameLead ? Math.min(current!.assignment_used, limit) : 0, started = sameLead ? current!.period_started_at : new Date(nowMs).toISOString();
    await env.DB.prepare(`INSERT INTO room_leads(thread_id,principal_id,allowed_task_kinds,assignment_limit,assignment_used,reset_period,period_started_at,updated_by,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET principal_id=excluded.principal_id,allowed_task_kinds=excluded.allowed_task_kinds,
      assignment_limit=excluded.assignment_limit,assignment_used=excluded.assignment_used,reset_period=excluded.reset_period,period_started_at=excluded.period_started_at,
      updated_by=excluded.updated_by,updated_at=excluded.updated_at`).bind(threadId, principalId, JSON.stringify(kinds), limit, used, period, started, p.id, new Date(nowMs).toISOString()).run();
    const saved = (await lead(env, threadId))!;
    return json({ lead: { principal_id: saved.principal_id, delegated_policy: delegatedPolicy(saved, nowMs), updated_at: saved.updated_at } });
  }

  if (kind === 'roles') {
    if (method === 'GET') return json({ lead_id: (await lead(env, threadId))?.principal_id ?? null, ...await roles(env, threadId) });
    ownerOnly();
    if (method !== 'PUT') fail(405, 'method_not_allowed', 'Use GET or PUT.');
    const b = await body(request), roomMembers = await members(env, threadId);
    const parse = (value: unknown, role: string) => {
      if (value === undefined) return undefined;
      if (value === null) return null;
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_field', `${role} must be an object or null.`);
      const v = value as Record<string, unknown>, principalId = str(v.principal_id, `${role}.principal_id`, 80);
      if (!roomMembers.has(principalId)) fail(400, 'invalid_role', `${role} must be an active member of this room.`);
      return { principal_id: principalId, model: optionalText(v.model, `${role}.model`, 80) || null };
    };
    const existing = await roles(env, threadId);
    const build = parse(b.build, 'build'), review = parse(b.review, 'review');
    const nextBuild = build === undefined ? existing.build : build, nextReview = review === undefined ? existing.review : review;
    if (nextBuild && nextReview && nextBuild.principal_id === nextReview.principal_id) fail(400, 'reviewer_conflict', 'Review must be a different agent from Build.');
    const at = new Date(nowMs).toISOString(), statements: D1PreparedStatement[] = [];
    for (const [role, value] of [['build', build], ['review', review]] as const) {
      if (value === undefined) continue;
      statements.push(value === null ? env.DB.prepare('DELETE FROM room_roles WHERE thread_id=? AND role=?').bind(threadId, role)
        : env.DB.prepare(`INSERT INTO room_roles(thread_id,role,principal_id,model,updated_by,updated_at) VALUES(?,?,?,?,?,?)
          ON CONFLICT(thread_id,role) DO UPDATE SET principal_id=excluded.principal_id,model=excluded.model,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
          .bind(threadId, role, value.principal_id, value.model, p.id, at));
    }
    if (statements.length) await env.DB.batch(statements);
    return json({ lead_id: (await lead(env, threadId))?.principal_id ?? null, ...await roles(env, threadId) });
  }

  // kind === 'tasks'
  if (method === 'GET') {
    const s = scope(p);
    // Room members see the room's tasks; the usual task scope still applies to everything else.
    const rows = (await env.DB.prepare(`SELECT t.* FROM tasks t WHERE t.room_id=? ${p.kind === 'agent' ? `AND (${s.sql} OR EXISTS(SELECT 1 FROM thread_members tm WHERE tm.thread_id=t.room_id AND tm.principal_id=?))` : ''} ORDER BY t.seq DESC LIMIT 200`)
      .bind(threadId, ...(p.kind === 'agent' ? [...s.values, p.id] : [])).all<TaskRow>()).results.map(decodeTask);
    return json({ items: await redactTaskSources(env, p, rows) });
  }
  if (method !== 'POST') fail(405, 'method_not_allowed', 'Use GET or POST.');
  const b = await body(request);
  const { mutation: m, replay } = await Mutation.begin(request, env, p, b);
  if (replay) return redactResponse(env, p, replay);   // Same key, same request: exact original receipt, quota charged once.
  const mutationNowMs = Date.parse(m.timestamp);
  const currentLead = await lead(env, threadId);
  const isLead = p.kind !== 'owner' && currentLead?.principal_id === p.id;
  if (p.kind !== 'owner' && !isLead) fail(403, 'forbidden', 'Only the owner or this room\'s Lead can create room tasks.');
  const roomMembers = await members(env, threadId), roomRoles = await roles(env, threadId);
  if (isLead && !roomMembers.has(p.id)) fail(403, 'forbidden', 'The Lead must be an active member of this room.');
  const sourceId = b.source_message_id == null ? null : str(b.source_message_id, 'source_message_id', 80);
  if (sourceId) {
    // Same room and readable by the requester (room() already checked membership).
    if (!await env.DB.prepare('SELECT 1 FROM messages WHERE id=? AND thread_id=?').bind(sourceId, threadId).first()) fail(404, 'not_found', 'Message not found.');
  }
  const assigneeId = b.assignee_id == null ? roomRoles.build?.principal_id : str(b.assignee_id, 'assignee_id', 80);
  if (!assigneeId) fail(400, 'invalid_assignee', 'Choose an assignee or set the room\'s Build role.');
  let reviewerId: string | null = b.reviewer_id === undefined ? roomRoles.review?.principal_id ?? null : b.reviewer_id === null ? null : str(b.reviewer_id, 'reviewer_id', 80);
  if (b.reviewer_id === undefined && reviewerId === assigneeId) reviewerId = null;
  for (const id of [assigneeId, reviewerId]) if (id && !roomMembers.has(id)) fail(400, 'invalid_assignee', 'Assignee and reviewer must be active members of this room.');
  if (reviewerId && reviewerId === assigneeId) fail(400, 'reviewer_conflict', 'Review must be a different agent from Build.');
  const taskKind = b.kind == null ? null : str(b.kind, 'kind', 40);
  let nextReset: string | null = null;
  if (isLead) {
    const policy = delegatedPolicy(currentLead!, mutationNowMs);
    if (!taskKind || !policy.allowed_task_kinds.includes(taskKind)) fail(403, 'kind_not_delegated', 'This task kind is outside the Lead\'s delegation.');
    nextReset = policy.assignment_quota.resets_at;
    // Charge the quota inside the same D1 batch as the insert. The named CHECK
    // (delegation_quota) aborts the whole batch when the quota is exhausted.
    if (due(currentLead!, mutationNowMs)) m.add('UPDATE room_leads SET assignment_used=0,period_started_at=? WHERE thread_id=? AND period_started_at=?', m.timestamp, threadId, currentLead!.period_started_at);
    m.guard("EXISTS(SELECT 1 FROM room_leads WHERE thread_id=? AND principal_id=? AND EXISTS(SELECT 1 FROM json_each(allowed_task_kinds) WHERE value=?))", threadId, p.id, taskKind);
    m.add('UPDATE room_leads SET assignment_used=assignment_used+1 WHERE thread_id=? AND principal_id=?', threadId, p.id);
  }
  const [task] = await createTasks(m, [{ title: b.title, description: b.description, workspace: b.workspace, role: b.role, kind: taskKind, assignee_id: assigneeId, reviewer_id: reviewerId }], null, false, { room_id: threadId, source_message_id: sourceId });
  m.settle();
  const resultSQL = isLead
    ? `json_object('task',json((SELECT ${taskJSON} FROM tasks t WHERE t.id=?)),'assignment_quota',json((SELECT json_object('limit',rl.assignment_limit,'remaining',MAX(0,rl.assignment_limit-rl.assignment_used),'resets_at',?) FROM room_leads rl WHERE rl.thread_id=?)))`
    : taskResult(task.id);
  const resultValues: (string | number | null)[] = isLead ? [task.id, nextReset, threadId] : [];
  try {
    const response = await m.commit(resultSQL, 201, url.origin, ctx, resultValues);
    return redactResponse(env, p, response);
  } catch (error) {
    if (error instanceof Error && error.message.includes('delegation_quota')) fail(429, 'delegation_quota_exhausted', 'The Lead\'s assignment quota is used up.');
    throw error;
  }
}

// Tasks made from a message, visible to the requester.
export async function linkedTasks(env: Env, p: Principal, messageId: string) {
  const s = scope(p);
  const rows = (await env.DB.prepare(`SELECT t.id,t.title,t.status,t.assignee_id,t.reviewer_id,t.kind FROM tasks t WHERE t.source_message_id=?
    AND (${s.sql}${p.kind === 'agent' ? ' OR EXISTS(SELECT 1 FROM thread_members tm WHERE tm.thread_id=t.room_id AND tm.principal_id=?)' : ''}) ORDER BY t.seq`)
    .bind(messageId, ...s.values, ...(p.kind === 'agent' ? [p.id] : [])).all()).results;
  return rows;
}
