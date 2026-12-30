import type { Env, Principal } from './types';
import { body, fail, str } from './security';
import { Mutation, approvalCard, createTasks, dateTime, decodeTask, directTaskThread, goalColumns, goalResult, optionalText, redactResponse, redactTaskSources, scope, taskJSON, taskResult, type TaskRow } from './tasks';
import { computeParallelProgress, decodeAssignment, decodeHandoff, decodeSubmission, evaluateTaskHandoffsAccess, filterAccessibleUrls, sanitizeEventEvidenceUrls } from './workroom-domain';
import { effectiveAvailabilityState, type AvailabilityEntry } from './task-fallback';
import type { Approval, ApprovalEffectLease, Goal, StaleAttemptAudit, Task, TaskAssignment, TaskEvent, TaskHandoff, TaskSubmission } from './types';
import type { TaskWakeCounterRow, WakeRequestTaskRow } from './wake-requests';
import { id } from './security';
import { unattendedApproval } from './unattended-handoff';

// Room work (item 70 batch 2). A room is a conversation (thread).
// - The owner delegates a limited Lead per room: allowed task kinds and an
//   assignment quota that is charged atomically with the task insert.
// - Build and Review roles are per room; the reviewer must be a different
//   principal, and a different model is recommended.
// - Tasks made from a message keep source_message_id, linked both ways.

export const FORBIDDEN_LEAD_ACTIONS = ['change_roles', 'change_delegation', 'register_machine', 'change_subscription', 'approve_external_effect', 'manual_proxy_submit'] as const;
const periods = new Set(['none', 'day', 'week']);
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
interface LeadRow { thread_id: string; principal_id: string; allowed_task_kinds: string; assignment_limit: number; assignment_used: number; reset_period: 'none' | 'day' | 'week'; period_started_at: string; updated_by: string; updated_at: string; guarded: number; expires_at: string | null }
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
    forbidden_actions: [...FORBIDDEN_LEAD_ACTIONS],
    ...(lead.guarded || lead.expires_at ? { guarded: !!lead.guarded, expires_at: lead.expires_at, expired: !!lead.expires_at && Date.parse(lead.expires_at) <= nowMs } : {}) };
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
  const match = /^\/threads\/([^/]+)\/(lead|roles|tasks|plan|workroom)$/.exec(path);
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
    if (b.guarded !== undefined && typeof b.guarded !== 'boolean') fail(400, 'invalid_field', 'guarded must be a boolean.');
    const guarded = b.guarded ? 1 : 0, expiresAt = b.expires_at == null ? null : dateTime(b.expires_at, 'expires_at');
    if (expiresAt && Date.parse(expiresAt) <= nowMs) fail(400, 'invalid_field', 'expires_at must be in the future.');
    // The owner's own tasks are never limited, so such a grant would only look safe.
    if ((guarded || expiresAt) && principalId === p.id) fail(400, 'invalid_lead', 'A guarded or expiring grant must go to another member.');
    const sameLead = current?.principal_id === principalId && current.reset_period === period;
    const used = sameLead ? Math.min(current!.assignment_used, limit) : 0, started = sameLead ? current!.period_started_at : new Date(nowMs).toISOString();
    await env.DB.prepare(`INSERT INTO room_leads(thread_id,principal_id,allowed_task_kinds,assignment_limit,assignment_used,reset_period,period_started_at,updated_by,updated_at,guarded,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET principal_id=excluded.principal_id,allowed_task_kinds=excluded.allowed_task_kinds,
      assignment_limit=excluded.assignment_limit,assignment_used=excluded.assignment_used,reset_period=excluded.reset_period,period_started_at=excluded.period_started_at,
      updated_by=excluded.updated_by,updated_at=excluded.updated_at,guarded=excluded.guarded,expires_at=excluded.expires_at`).bind(threadId, principalId, JSON.stringify(kinds), limit, used, period, started, p.id, new Date(nowMs).toISOString(), guarded, expiresAt).run();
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

  if (kind === 'workroom') {
    if (method !== 'GET') fail(405, 'method_not_allowed', 'Use GET.');
    const threadFull = (await env.DB.prepare('SELECT id,title,kind,workroom_mode FROM threads WHERE id=?').bind(threadId).first<{ id: string; title: string; kind: string; workroom_mode: number }>())!;
    const taskAfterParam = url.searchParams.get('task_after');
    const parsedTaskAfter = taskAfterParam !== null && /^\d+$/.test(taskAfterParam) ? Number(taskAfterParam) : 0;
    const taskLimit = 200;
    const [currentLead, roomRoles, goalRow, taskRowsRes, availRes, settingsRow, roomMembersRes] = await Promise.all([
      lead(env, threadId),
      roles(env, threadId),
      env.DB.prepare('SELECT * FROM goals WHERE room_id=? ORDER BY created_at DESC, id DESC LIMIT 1').bind(threadId).first<Goal>(),
      env.DB.prepare(`SELECT * FROM tasks WHERE room_id=?${parsedTaskAfter > 0 ? ' AND seq>?' : ''} ORDER BY seq ASC LIMIT ?`)
        .bind(threadId, ...(parsedTaskAfter > 0 ? [parsedTaskAfter] : []), taskLimit + 1).all<TaskRow>(),
      env.DB.prepare('SELECT principal_id,state,until,reason,set_by,updated_at FROM agent_availability').all<AvailabilityEntry>(),
      env.DB.prepare('SELECT proxy_agents FROM task_settings WHERE id=1').first<{ proxy_agents: string }>(),
      env.DB.prepare('SELECT p.id,p.name,p.kind,p.avatar,p.active FROM thread_members tm JOIN principals p ON p.id=tm.principal_id WHERE tm.thread_id=? ORDER BY p.created_at,p.id').bind(threadId).all<{ id: string; name: string; kind: string; avatar: string | null; active: number }>()
    ]);
    const tasksHasMore = taskRowsRes.results.length > taskLimit;
    const pageTaskRows = taskRowsRes.results.slice(0, taskLimit);
    const tasksNextCursor = pageTaskRows.length ? pageTaskRows[pageTaskRows.length - 1].seq : parsedTaskAfter;
    const rawTasks = await redactTaskSources(env, p, pageTaskRows.map(decodeTask));
    const taskIds = rawTasks.map(t => t.id);
    const inList = taskIds.map(() => '?').join(',');
    const [asgRes, subRes, aprRes, leaseRes, hndRes, wakeLinkRes, wakeCounterRes, auditRes] = taskIds.length
      ? await Promise.all([
          env.DB.prepare(`SELECT * FROM task_assignments WHERE task_id IN (${inList}) ORDER BY generation DESC`).bind(...taskIds).all<Omit<TaskAssignment, 'input_handoffs'> & { input_handoffs: string }>(),
          env.DB.prepare(`SELECT * FROM task_submissions WHERE task_id IN (${inList}) ORDER BY created_at ASC, id ASC`).bind(...taskIds).all<Omit<TaskSubmission, 'urls'> & { urls: string }>(),
          env.DB.prepare(`SELECT * FROM approvals WHERE task_id IN (${inList}) ORDER BY created_at ASC, id ASC`).bind(...taskIds).all<Approval>(),
          env.DB.prepare(`SELECT * FROM approval_effect_leases WHERE task_id IN (${inList}) ORDER BY started_at ASC`).bind(...taskIds).all<ApprovalEffectLease>(),
          env.DB.prepare(`SELECT * FROM task_handoffs WHERE to_task_id IN (${inList}) ORDER BY created_at ASC`).bind(...taskIds).all<Omit<TaskHandoff, 'urls'> & { urls: string }>(),
          env.DB.prepare(`SELECT t.*, w.principal_id AS wake_principal_id, w.state AS wake_state, w.reason AS wake_reason, w.dispatch_attempts AS wake_dispatch_attempts, w.last_http_status AS wake_last_http_status, w.deadline_at AS wake_deadline_at FROM wake_request_tasks t JOIN wake_requests w ON w.id=t.wake_request_id WHERE t.task_id IN (${inList}) ORDER BY t.created_at DESC`).bind(...taskIds).all<WakeRequestTaskRow & { wake_principal_id: string; wake_state: string; wake_reason: string | null; wake_dispatch_attempts: number; wake_last_http_status: number | null; wake_deadline_at: string }>(),
          env.DB.prepare(`SELECT * FROM task_wake_counters WHERE task_id IN (${inList}) ORDER BY updated_at DESC`).bind(...taskIds).all<TaskWakeCounterRow>(),
          env.DB.prepare(`SELECT * FROM stale_attempt_audits WHERE room_id=? OR task_id IN (${inList}) ORDER BY last_seen_at DESC LIMIT 50`).bind(threadId, ...taskIds).all<StaleAttemptAudit>()
        ])
      : [{ results: [] }, { results: [] }, { results: [] }, { results: [] }, { results: [] }, { results: [] }, { results: [] }, { results: [] }];
    const availByAgent = new Map(availRes.results.map(a => [a.principal_id, a]));
    const latestSeqRow = await env.DB.prepare(`SELECT COALESCE(MAX(seq),0) AS max_seq, COALESCE(MIN(seq),0) AS min_seq FROM task_events WHERE task_id IN (SELECT id FROM tasks WHERE room_id=?)${goalRow ? ' OR goal_id=?' : ''}`)
      .bind(threadId, ...(goalRow ? [goalRow.id] : [])).first<{ max_seq: number; min_seq: number }>();
    const latestSeq = Number(latestSeqRow?.max_seq ?? 0);
    const minSeq = Number(latestSeqRow?.min_seq ?? 0);
    const afterParam = url.searchParams.get('after');
    const parsedAfter = afterParam !== null && /^\d+$/.test(afterParam) ? Number(afterParam) : null;
    const cursorExpired = afterParam === 'expired' || (parsedAfter !== null && parsedAfter > latestSeq) || (parsedAfter !== null && parsedAfter > 0 && minSeq > 0 && parsedAfter < minSeq - 1);
    const fullSnapshot = parsedAfter === null || parsedAfter === 0 || cursorExpired;
    const activityLimit = 200;
    const rawActivityRows = (await env.DB.prepare(`SELECT * FROM task_events WHERE (task_id IN (SELECT id FROM tasks WHERE room_id=?)${goalRow ? ' OR goal_id=?' : ''})${fullSnapshot ? '' : ' AND seq>?'} ORDER BY seq ASC LIMIT ?`)
      .bind(threadId, ...(goalRow ? [goalRow.id] : []), ...(fullSnapshot ? [] : [parsedAfter!]), activityLimit + 1).all<Omit<TaskEvent, 'data'> & { data: string }>()).results;
    const activityHasMore = rawActivityRows.length > activityLimit;
    const activityRows = rawActivityRows.slice(0, activityLimit);
    const returnedCursor = activityRows.length ? activityRows[activityRows.length - 1].seq : (fullSnapshot ? latestSeq : parsedAfter!);
    const tasks = await Promise.all(rawTasks.map(async (t: Task) => {
      const activeAsg = asgRes.results.find(a => a.id === t.active_assignment_id) ?? asgRes.results.find(a => a.task_id === t.id) ?? null;
      const decodedAsg = activeAsg ? decodeAssignment(activeAsg) : null;
      const subs = await Promise.all(subRes.results.filter(s => s.task_id === t.id).map(async s => {
        const dec = decodeSubmission(s);
        const filtered = await filterAccessibleUrls(env, p, dec.urls);
        return filtered.hiddenCount > 0 ? { ...dec, urls: filtered.urls, evidence_hidden_count: filtered.hiddenCount } : dec;
      }));
      const filteredTaskUrls = await filterAccessibleUrls(env, p, t.result_urls);
      const safeTask = filteredTaskUrls.hiddenCount > 0 ? { ...t, result_urls: filteredTaskUrls.urls } : t;
      const aprs = aprRes.results.filter(a => a.task_id === t.id).map(a => approvalCard(a, nowMs));
      const leases = leaseRes.results.filter(l => l.task_id === t.id);
      const rawTaskHandoffs = hndRes.results.filter(h => h.to_task_id === t.id).map(decodeHandoff);
      const evalHandoffs = await evaluateTaskHandoffsAccess(env, p, t, decodedAsg?.id ?? t.active_assignment_id ?? null, rawTaskHandoffs);
      const handoffs = evalHandoffs.handoffs;
      const wakeLinks = wakeLinkRes.results.filter(w => w.task_id === t.id);
      const currentWakeLinks = wakeLinks.filter(w =>
        w.wake_principal_id === t.assignee_id
        && (!decodedAsg?.created_at || w.created_at >= decodedAsg.created_at)
        && !(decodedAsg?.created_at && w.state === 'cancelled' && w.created_at <= decodedAsg.created_at)
      );
      const counters = wakeCounterRes.results.filter(c => c.task_id === t.id);
      const availEntry = availByAgent.get(t.assignee_id) ?? null;
      const effAvail = effectiveAvailabilityState(availEntry, nowMs);
      const latestWake = currentWakeLinks[0] ?? null;
      const payloadFetchedUnconfirmed = Boolean(decodedAsg?.payload_fetched_at && !decodedAsg?.receipt_confirmed_at && t.status === 'assigned');
      const wakeClaimedUnconfirmed = Boolean(latestWake && latestWake.state === 'claimed' && !decodedAsg?.receipt_confirmed_at && t.status === 'assigned');
      const wakeUncertain = Boolean(latestWake && latestWake.state === 'waiting' && (latestWake.wake_reason === 'dispatch_uncertain' || latestWake.wake_state === 'manual_wake_needed'));
      const wakeWaiting = Boolean(latestWake && latestWake.state === 'waiting' && !wakeUncertain && t.status === 'assigned' && Date.parse(latestWake.deadline_at) > nowMs);
      let workroomStatus: string = t.status;
      if (t.inspection_status === 'needs_inspection'
        || aprs.some(a => a.effect_status === 'unknown' && !a.superseded_by)
        || leases.some(l => l.state === 'started' || l.state === 'unknown')) workroomStatus = 'needs_inspection';
      else if (evalHandoffs.held) workroomStatus = 'evidence_held';
      else if (effAvail === 'limited' && ['assigned', 'in_progress'].includes(t.status)) workroomStatus = 'limit_paused';
      else if (wakeUncertain || payloadFetchedUnconfirmed || wakeClaimedUnconfirmed) workroomStatus = 'receipt_pending';
      else if (latestWake && latestWake.state === 'ready' && t.status === 'assigned') workroomStatus = 'runner_ready';
      else if (wakeWaiting) workroomStatus = 'wake_waiting';
      else if (latestWake && latestWake.state === 'expired' && t.status === 'assigned') workroomStatus = 'wake_expired';
      return {
        ...safeTask,
        active_assignment: decodedAsg,
        submissions: subs,
        approvals: aprs,
        effect_leases: leases,
        handoffs,
        handoff_held: evalHandoffs.held,
        ...(evalHandoffs.hold_reason ? { handoff_hold_reason: evalHandoffs.hold_reason } : {}),
        ...(evalHandoffs.hidden_count > 0 ? { hidden_handoff_count: evalHandoffs.hidden_count } : {}),
        wake_links: wakeLinks,
        wake_counters: counters,
        execution_record: {
          assignment_id: decodedAsg?.id ?? null,
          assignment_state: decodedAsg?.state ?? null,
          payload_fetched_at: decodedAsg?.payload_fetched_at ?? null,
          receipt_confirmed_at: decodedAsg?.receipt_confirmed_at ?? null,
          latest_wake_id: latestWake?.wake_request_id ?? null,
          latest_wake_state: latestWake?.wake_state ?? latestWake?.state ?? null,
          latest_wake_link_state: latestWake?.state ?? null,
          latest_wake_reason: latestWake?.wake_reason ?? latestWake?.reason ?? null,
          deadline_at: latestWake?.deadline_at ?? null,
          dispatch_attempts: latestWake?.wake_dispatch_attempts ?? 0,
          last_http_status: latestWake?.wake_last_http_status ?? null
        },
        assignee_availability: { state: availEntry?.state ?? 'available', effective_state: effAvail, until: availEntry?.until ?? null, reason: availEntry?.reason ?? null },
        workroom_status: workroomStatus
      };
    }));
    const canSeePolicy = p.kind === 'owner' || currentLead?.principal_id === p.id;
    return json({
      room: threadFull,
      members: roomMembersRes.results,
      lead: currentLead ? { principal_id: currentLead.principal_id, updated_at: currentLead.updated_at, ...(canSeePolicy ? { delegated_policy: delegatedPolicy(currentLead, nowMs) } : {}) } : null,
      roles: { lead_id: currentLead?.principal_id ?? null, ...roomRoles },
      goal: goalRow ?? null,
      tasks,
      parallel_progress: computeParallelProgress(rawTasks),
      stale_audits: auditRes.results,
      activity: await Promise.all(activityRows.map(e => sanitizeEventEvidenceUrls(env, p, { ...e, data: JSON.parse(e.data || '{}') }))),
      activity_cursor: returnedCursor,
      latest_activity_seq: latestSeq,
      activity_has_more: activityHasMore,
      tasks_has_more: tasksHasMore,
      tasks_next_cursor: tasksNextCursor,
      full_snapshot: fullSnapshot,
      cursor_expired: cursorExpired,
      proxy_agents: JSON.parse(settingsRow?.proxy_agents || '[]') as string[],
      viewer: { id: p.id, kind: p.kind, is_owner: p.kind === 'owner', is_lead: currentLead?.principal_id === p.id }
    });
  }

  if (kind === 'plan') {
    if (method !== 'POST') fail(405, 'method_not_allowed', 'Use POST.');
    if (thread.kind === 'direct') fail(400, 'direct_room', 'Create a group to plan room work.');
    const b = await body(request);
    const { mutation: m, replay } = await Mutation.begin(request, env, p, b);
    if (replay) return redactResponse(env, p, replay);
    const mutationNowMs = Date.parse(m.timestamp);
    const currentLead = await lead(env, threadId);
    const isLead = p.kind !== 'owner' && currentLead?.principal_id === p.id;
    if (p.kind !== 'owner' && !isLead) fail(403, 'forbidden', 'Only the owner or this room\'s Lead can submit a room plan.');
    const roomMembers = await members(env, threadId), roomRoles = await roles(env, threadId);
    if (isLead && !roomMembers.has(p.id)) fail(403, 'forbidden', 'The Lead must be an active member of this room.');
    if (!Array.isArray(b.tasks) || b.tasks.length < 1 || b.tasks.length > 20) fail(400, 'invalid_plan', 'A room plan must contain 1 to 20 tasks.');
    const goalText = str(b.text, 'text', 4000);
    const sourceId = b.source_message_id == null ? null : str(b.source_message_id, 'source_message_id', 80);
    if (sourceId && !await env.DB.prepare('SELECT 1 FROM messages WHERE id=? AND thread_id=?').bind(sourceId, threadId).first()) fail(404, 'not_found', 'Message not found.');
    const policy = isLead ? delegatedPolicy(currentLead!, mutationNowMs) : null;
    const normalized = b.tasks.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) fail(400, 'invalid_task', 'Each task must be an object.');
      const t = item as Record<string, unknown>;
      const assigneeId = t.assignee_id == null ? roomRoles.build?.principal_id : str(t.assignee_id, 'assignee_id', 80);
      if (!assigneeId) fail(400, 'invalid_assignee', 'Choose an assignee or set the room\'s Build role.');
      let reviewerId: string | null = t.reviewer_id === undefined ? roomRoles.review?.principal_id ?? null : t.reviewer_id === null ? null : str(t.reviewer_id, 'reviewer_id', 80);
      if (t.reviewer_id === undefined && reviewerId === assigneeId) reviewerId = null;
      for (const pid of [assigneeId, reviewerId]) if (pid && !roomMembers.has(pid)) fail(400, 'invalid_assignee', 'Assignee and reviewer must be active members of this room.');
      if (reviewerId && reviewerId === assigneeId) fail(400, 'reviewer_conflict', 'Review must be a different agent from Build.');
      const taskKind = t.kind == null ? null : str(t.kind, 'kind', 40);
      if (isLead && (!taskKind || !policy!.allowed_task_kinds.includes(taskKind))) fail(403, 'kind_not_delegated', 'This task kind is outside the Lead\'s delegation.');
      const stageMode = t.stage_approval_mode === undefined || t.stage_approval_mode === null ? 'auto' : str(t.stage_approval_mode, 'stage_approval_mode', 20);
      if (stageMode === 'owner_gate' && p.kind !== 'owner') fail(403, 'owner_only', 'Only the owner can enable optional internal stage approval.');
      return { ...t, assignee_id: assigneeId, reviewer_id: reviewerId, kind: taskKind, stage_approval_mode: stageMode };
    });
    const ownerRow = await env.DB.prepare("SELECT id FROM principals WHERE kind='owner' AND active=1").first<{ id: string }>();
    if (!ownerRow) fail(409, 'no_owner', 'Instance owner not found.');
    const pmId = isLead ? p.id : (currentLead?.principal_id ?? ownerRow.id);
    const goal: Goal = {
      id: id('goal'), owner_id: ownerRow.id, text: goalText, status: 'planning', pm_id: pmId,
      thread_id: await directTaskThread(ownerRow.id, pmId), created_at: m.timestamp, updated_at: m.timestamp,
      summary: null, room_id: threadId, source_message_id: sourceId
    };
    let nextReset: string | null = null;
    const guardedParticipants = new Set<string>();
    const guardedKinds = new Set<string>();
    for (const item of normalized) {
      guardedParticipants.add(item.assignee_id);
      if (item.reviewer_id) guardedParticipants.add(item.reviewer_id);
      if (item.kind) guardedKinds.add(item.kind);
    }
    for (const pid of guardedParticipants) {
      m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', threadId, pid);
    }
    if (isLead) {
      nextReset = policy!.assignment_quota.resets_at;
      if (due(currentLead!, mutationNowMs)) m.add('UPDATE room_leads SET assignment_used=0,period_started_at=? WHERE thread_id=? AND period_started_at=?', m.timestamp, threadId, currentLead!.period_started_at);
      m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', threadId, p.id);
      m.guard('EXISTS(SELECT 1 FROM room_leads WHERE thread_id=? AND principal_id=?)', threadId, p.id);
      for (const tk of guardedKinds) {
        m.guard('EXISTS(SELECT 1 FROM room_leads rl, json_each(rl.allowed_task_kinds) k WHERE rl.thread_id=? AND rl.principal_id=? AND k.value=?)', threadId, p.id, tk);
      }
      m.add('UPDATE room_leads SET assignment_used=assignment_used+? WHERE thread_id=? AND principal_id=?', normalized.length, threadId, p.id);
    }
    m.add(`INSERT INTO goals(${goalColumns.join(',')}) VALUES(${goalColumns.map(() => '?').join(',')})`, ...goalColumns.map(c => goal[c as keyof Goal] ?? null));
    m.event('goal_created', null, goal.id, goal.text);
    m.add('UPDATE threads SET workroom_mode=1 WHERE id=?', threadId);
    if (b.preapproval !== undefined) {
      for (const role of ['build', 'review'] as const) {
        m.guard(`(SELECT principal_id FROM room_roles WHERE thread_id=? AND role=?) IS ?
          AND (SELECT model FROM room_roles WHERE thread_id=? AND role=?) IS ?`,
        threadId, role, roomRoles[role]?.principal_id ?? null, threadId, role, roomRoles[role]?.model ?? null);
      }
    }
    await createTasks(m, normalized, goal, true, { room_id: threadId, source_message_id: sourceId, preapproval: b.preapproval });
    m.settle();
    const base = goalResult(goal.id, true);
    const baseSQL = b.preapproval === undefined ? base : `json_set(json(${base}),'$.preapproval',json(${unattendedApproval(goal.id)}))`;
    const resultSQL = isLead
      ? `json_set(json(${baseSQL}),'$.assignment_quota',json((SELECT json_object('limit',rl.assignment_limit,'remaining',MAX(0,rl.assignment_limit-rl.assignment_used),'resets_at',?) FROM room_leads rl WHERE rl.thread_id=?)))`
      : baseSQL;
    const resultValues: (string | number | null)[] = isLead ? [nextReset, threadId] : [];
    try {
      const response = await m.commit(resultSQL, 201, url.origin, ctx, resultValues);
      return redactResponse(env, p, response);
    } catch (error) {
      if (error instanceof Error && error.message.includes('delegation_quota')) fail(429, 'delegation_quota_exhausted', 'The Lead\'s assignment quota is used up.');
      throw error;
    }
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
  m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', threadId, assigneeId);
  if (reviewerId) m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', threadId, reviewerId);
  if (isLead) {
    const policy = delegatedPolicy(currentLead!, mutationNowMs);
    if (!taskKind || !policy.allowed_task_kinds.includes(taskKind)) fail(403, 'kind_not_delegated', 'This task kind is outside the Lead\'s delegation.');
    nextReset = policy.assignment_quota.resets_at;
    // Charge the quota inside the same D1 batch as the insert. The named CHECK
    // (delegation_quota) aborts the whole batch when the quota is exhausted.
    if (due(currentLead!, mutationNowMs)) m.add('UPDATE room_leads SET assignment_used=0,period_started_at=? WHERE thread_id=? AND period_started_at=?', m.timestamp, threadId, currentLead!.period_started_at);
    m.guard('EXISTS(SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1)', threadId, p.id);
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
