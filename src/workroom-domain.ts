import type { ApprovalEffectLease, Env, Principal, StaleAttemptAudit, Task, TaskAssignment, TaskEvent, TaskHandoff, TaskSubmission } from './types';
import { hash, id } from './security';

const canonicalValue = (value: unknown): string => JSON.stringify(
  value && typeof value === 'object'
    ? Array.isArray(value)
      ? value.map(v => JSON.parse(canonicalValue(v)))
      : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, JSON.parse(canonicalValue(v))]))
    : value
);

export interface StaleAuditInput {
  taskId: string;
  roomId: string | null;
  actorId: string;
  command: string;
  rejectedAttempt?: number | null;
  rejectedAssignmentId?: string | null;
  reason: string;
  nowIso: string;
}

// Q4: Record stale-attempt / revoked-authority rejections in an additive read-only audit
// table without mutating task state, task_events, or storing request bodies/credentials.
export async function recordStaleAttemptAudit(env: Env, input: StaleAuditInput) {
  const dedupeKey = await hash(JSON.stringify([
    input.taskId,
    input.actorId,
    input.command,
    input.rejectedAttempt ?? null,
    input.rejectedAssignmentId ?? null,
    input.reason
  ]));
  const auditId = id('stla');
  await env.DB.prepare(`INSERT INTO stale_attempt_audits(
      id, task_id, room_id, actor_id, command, rejected_attempt, rejected_assignment_id, reason, dedupe_key, hit_count, first_seen_at, last_seen_at
    ) VALUES(?,?,?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT(dedupe_key) DO UPDATE SET hit_count = hit_count + 1, last_seen_at = excluded.last_seen_at`)
    .bind(
      auditId, input.taskId, input.roomId, input.actorId, input.command,
      input.rejectedAttempt ?? null, input.rejectedAssignmentId ?? null, input.reason,
      dedupeKey, input.nowIso, input.nowIso
    ).run();
}

export async function isWorkroomRoom(env: Env, roomId: string | null | undefined): Promise<boolean> {
  if (!roomId) return false;
  const row = await env.DB.prepare('SELECT workroom_mode FROM threads WHERE id=?').bind(roomId).first<{ workroom_mode: number }>();
  return row?.workroom_mode === 1;
}

export async function nextAssignmentGeneration(env: Env, taskId: string): Promise<number> {
  const row = await env.DB.prepare('SELECT MAX(generation) AS max_gen FROM task_assignments WHERE task_id=?').bind(taskId).first<{ max_gen: number | null }>();
  return Number(row?.max_gen ?? 0) + 1;
}

export function buildOpenAssignmentStatements(
  env: Env,
  opts: {
    taskId: string;
    assigneeId: string;
    generation: number;
    attempt: number;
    state: 'offered' | 'leased';
    closeReason: string;
    leaseDeadlineAt?: string | null;
    inputHandoffs?: string[];
    nowIso: string;
  }
) {
  const assignmentId = id('asg');
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE task_assignments SET state='closed',close_reason=COALESCE(close_reason,?),closed_at=COALESCE(closed_at,?),updated_at=? WHERE task_id=? AND state IN ('offered','leased')")
      .bind(opts.closeReason, opts.nowIso, opts.nowIso, opts.taskId),
    env.DB.prepare(`INSERT INTO task_assignments(
        id, task_id, assignee_id, generation, attempt, state, lease_deadline_at, payload_revision, receipt_confirmed_at, input_handoffs, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,1,?,?,?,?)`)
      .bind(
        assignmentId, opts.taskId, opts.assigneeId, opts.generation, opts.attempt, opts.state,
        opts.leaseDeadlineAt ?? null, opts.state === 'leased' ? opts.nowIso : null,
        JSON.stringify(opts.inputHandoffs ?? []), opts.nowIso, opts.nowIso
      )
  ];
  return { assignmentId, statements };
}

export function closeAssignmentStatement(env: Env, taskId: string, reason: string, nowIso: string): D1PreparedStatement {
  return env.DB.prepare("UPDATE task_assignments SET state='closed',close_reason=COALESCE(close_reason,?),closed_at=COALESCE(closed_at,?),updated_at=? WHERE task_id=? AND state IN ('offered','leased')")
    .bind(reason, nowIso, nowIso, taskId);
}

export const decodeAssignment = (r: Omit<TaskAssignment, 'input_handoffs'> & { input_handoffs: string }): TaskAssignment => ({
  ...r,
  input_handoffs: JSON.parse(r.input_handoffs || '[]')
});

export const decodeSubmission = (r: Omit<TaskSubmission, 'urls'> & { urls: string }): TaskSubmission => ({
  ...r,
  urls: JSON.parse(r.urls || '[]')
});

export const decodeHandoff = (r: Omit<TaskHandoff, 'urls'> & { urls: string }): TaskHandoff => ({
  ...r,
  urls: JSON.parse(r.urls || '[]')
});

// Pure computation of parallel branch pass progress from existing task statuses (A02).
export function computeParallelProgress(tasks: Pick<Task, 'id' | 'status' | 'depends_on' | 'title' | 'attempt'>[]) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const fanIns: { join_task_id: string; passed: number; total: number; passed_task_ids: string[]; pending_task_ids: string[]; label: string }[] = [];
  for (const task of tasks) {
    if (task.depends_on.length < 2) continue;
    const branches = task.depends_on.map(depId => byId.get(depId)).filter((t): t is NonNullable<typeof t> => !!t);
    if (branches.length < 2) continue;
    const passed = branches.filter(b => b.status === 'done');
    const pending = branches.filter(b => b.status !== 'done');
    fanIns.push({
      join_task_id: task.id,
      passed: passed.length,
      total: branches.length,
      passed_task_ids: passed.map(b => b.id),
      pending_task_ids: pending.map(b => b.id),
      label: `${passed.length}/${branches.length} 통과`
    });
  }
  return fanIns;
}

export type EvidenceAccessReason = 'ok' | 'evidence_access_lost' | 'evidence_access_unknown' | 'evidence_mismatch';

export async function checkEvidenceUrlAccess(env: Env, p: Principal, rawUrl: string): Promise<{ ok: boolean; reason: EvidenceAccessReason }> {
  const value = String(rawUrl || '').trim();
  if (!value) return { ok: false, reason: 'evidence_access_unknown' };
  const isRelative = value.startsWith('/') || value.startsWith('#');
  let parsed: URL | null = null;
  try {
    parsed = new URL(value, isRelative ? 'https://local.invalid' : undefined);
  } catch {
    return { ok: false, reason: 'evidence_access_unknown' };
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, reason: 'evidence_access_unknown' };
  }
  const hasThreadMember = async (threadId: string) => {
    const exists = await env.DB.prepare('SELECT 1 FROM threads WHERE id=?').bind(threadId).first();
    if (!exists) return false;
    if (p.kind === 'owner') return true;
    return Boolean(await env.DB.prepare('SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1').bind(threadId, p.id).first());
  };
  const threadMatches = [...value.matchAll(/\b(thr_[A-Za-z0-9_]+)\b/g)].map(m => m[1]);
  for (const tid of new Set(threadMatches)) {
    if (!await hasThreadMember(tid)) return { ok: false, reason: 'evidence_access_lost' };
  }
  const msgMatches = [...value.matchAll(/\b(msg_[A-Za-z0-9_]+)\b/g)].map(m => m[1]);
  for (const mid of new Set(msgMatches)) {
    const row = await env.DB.prepare('SELECT thread_id FROM messages WHERE id=?').bind(mid).first<{ thread_id: string }>();
    if (!row || !await hasThreadMember(row.thread_id)) return { ok: false, reason: 'evidence_access_lost' };
  }
  const taskMatches = [...value.matchAll(/\b(tsk_[A-Za-z0-9_]+)\b/g)].map(m => m[1]);
  for (const tid of new Set(taskMatches)) {
    const row = await env.DB.prepare('SELECT id,room_id,creator_id,assignee_id,reviewer_id,goal_id FROM tasks WHERE id=?').bind(tid).first<{
      id: string; room_id: string | null; creator_id: string; assignee_id: string; reviewer_id: string | null; goal_id: string | null;
    }>();
    if (!row) return { ok: false, reason: 'evidence_access_lost' };
    if (p.kind !== 'owner') {
      if (row.room_id) {
        if (!await hasThreadMember(row.room_id)) return { ok: false, reason: 'evidence_access_lost' };
      } else {
        const direct = [row.creator_id, row.assignee_id, row.reviewer_id].includes(p.id);
        const pm = row.goal_id ? Boolean(await env.DB.prepare('SELECT 1 FROM goals WHERE id=? AND pm_id=?').bind(row.goal_id, p.id).first()) : false;
        if (!direct && !pm) return { ok: false, reason: 'evidence_access_lost' };
      }
    }
  }
  const aprMatches = [...value.matchAll(/\b(apr_[A-Za-z0-9_]+)\b/g)].map(m => m[1]);
  for (const aid of new Set(aprMatches)) {
    const row = await env.DB.prepare('SELECT t.room_id,t.creator_id,t.assignee_id,t.reviewer_id FROM approvals a JOIN tasks t ON t.id=a.task_id WHERE a.id=?').bind(aid).first<{
      room_id: string | null; creator_id: string; assignee_id: string; reviewer_id: string | null;
    }>();
    if (!row) return { ok: false, reason: 'evidence_access_lost' };
    if (p.kind !== 'owner') {
      if (row.room_id) {
        if (!await hasThreadMember(row.room_id)) return { ok: false, reason: 'evidence_access_lost' };
      } else if (![row.creator_id, row.assignee_id, row.reviewer_id].includes(p.id)) {
        return { ok: false, reason: 'evidence_access_lost' };
      }
    }
  }
  if (isRelative && !threadMatches.length && !msgMatches.length && !taskMatches.length && !aprMatches.length && /^\/api\//.test(parsed.pathname)) {
    return { ok: false, reason: 'evidence_access_unknown' };
  }
  return { ok: true, reason: 'ok' };
}

export async function filterAccessibleUrls(env: Env, p: Principal, urls: string[]): Promise<{ urls: string[]; hiddenCount: number; firstReason: EvidenceAccessReason | null }> {
  const visible: string[] = [];
  let hiddenCount = 0;
  let firstReason: EvidenceAccessReason | null = null;
  for (const u of urls) {
    const check = await checkEvidenceUrlAccess(env, p, u);
    if (check.ok) visible.push(u);
    else {
      hiddenCount++;
      if (!firstReason) firstReason = check.reason;
    }
  }
  return { urls: visible, hiddenCount, firstReason };
}

export async function sanitizeEventEvidenceUrls(env: Env, p: Principal, event: TaskEvent): Promise<TaskEvent> {
  const data = event?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return event;
  let nextData: Record<string, unknown> | null = null;
  let totalHidden = 0;
  let firstReason: EvidenceAccessReason | null = null;
  for (const field of ['urls', 'result_urls'] as const) {
    const raw = data[field];
    if (!Array.isArray(raw) || raw.length === 0) continue;
    const strs = raw.filter((u): u is string => typeof u === 'string');
    const filtered = await filterAccessibleUrls(env, p, strs);
    if (filtered.hiddenCount > 0 || strs.length !== raw.length) {
      nextData ??= { ...data };
      nextData[field] = filtered.urls;
      totalHidden += filtered.hiddenCount + (raw.length - strs.length);
      if (!firstReason) firstReason = filtered.firstReason ?? 'evidence_access_unknown';
    }
  }
  if (!nextData) return event;
  nextData.evidence_hidden_count = totalHidden;
  if (firstReason) nextData.evidence_hold_reason = firstReason;
  return { ...event, data: nextData };
}

export async function evaluateTaskHandoffsAccess(
  env: Env,
  p: Principal,
  task: Pick<Task, 'id' | 'room_id' | 'active_assignment_id'>,
  activeAssignmentId: string | null,
  rawHandoffs: TaskHandoff[]
): Promise<{
  handoffs: TaskHandoff[];
  held: boolean;
  hold_reason: EvidenceAccessReason | null;
  hidden_count: number;
}> {
  const effectiveAsgId = activeAssignmentId ?? task.active_assignment_id ?? null;
  const scoped = rawHandoffs.filter(h =>
    h.to_task_id === task.id
    && (!h.stage_approval_required || Boolean(h.stage_approved_at))
    && (!effectiveAsgId || !h.to_assignment_id || h.to_assignment_id === effectiveAsgId)
  );
  const visible: TaskHandoff[] = [];
  let held = false;
  let holdReason: EvidenceAccessReason | null = null;
  let hiddenCount = 0;

  for (const h of scoped) {
    const [sub, fromTask] = await Promise.all([
      env.DB.prepare('SELECT id,task_id,attempt,summary,urls,evidence_hash,review_status FROM task_submissions WHERE id=? AND task_id=?')
        .bind(h.from_submission_id, h.from_task_id)
        .first<{ id: string; task_id: string; attempt: number; summary: string; urls: string; evidence_hash: string; review_status: string }>(),
      env.DB.prepare('SELECT id,room_id,creator_id,assignee_id,reviewer_id,goal_id FROM tasks WHERE id=?')
        .bind(h.from_task_id)
        .first<{ id: string; room_id: string | null; creator_id: string; assignee_id: string; reviewer_id: string | null; goal_id: string | null }>()
    ]);
    if (!sub || sub.review_status !== 'approved' || sub.evidence_hash !== h.evidence_hash) {
      held = true;
      holdReason = 'evidence_mismatch';
      hiddenCount++;
      continue;
    }
    const subUrls = JSON.parse(sub.urls || '[]') as string[];
    const computed = await hash(canonicalValue({ task_id: sub.task_id, attempt: sub.attempt, summary: sub.summary, urls: subUrls }));
    if (computed !== h.evidence_hash) {
      held = true;
      holdReason = 'evidence_mismatch';
      hiddenCount++;
      continue;
    }
    if (!fromTask) {
      held = true;
      if (!holdReason) holdReason = 'evidence_access_lost';
      hiddenCount++;
      continue;
    }
    if (p.kind !== 'owner' && fromTask.room_id) {
      const inFromRoom = await env.DB.prepare('SELECT 1 FROM thread_members tm JOIN principals pr ON pr.id=tm.principal_id WHERE tm.thread_id=? AND tm.principal_id=? AND pr.active=1')
        .bind(fromTask.room_id, p.id).first();
      if (!inFromRoom) {
        held = true;
        if (!holdReason) holdReason = 'evidence_access_lost';
        hiddenCount++;
        continue;
      }
    }
    const urlCheck = await filterAccessibleUrls(env, p, h.urls);
    if (urlCheck.hiddenCount > 0) {
      held = true;
      if (!holdReason) holdReason = urlCheck.firstReason ?? 'evidence_access_lost';
      hiddenCount++;
      continue;
    }
    visible.push(h);
  }
  return { handoffs: visible, held, hold_reason: holdReason, hidden_count: hiddenCount };
}

export async function readTaskRecoveryDetails(env: Env, task: Pick<Task, 'id' | 'room_id' | 'active_assignment_id'>, p: Principal) {
  const [assignmentRow, subRows, leaseRows, auditRows, handoffRows, counterRows] = await Promise.all([
    task.active_assignment_id
      ? env.DB.prepare('SELECT * FROM task_assignments WHERE id=? AND task_id=?').bind(task.active_assignment_id, task.id).first<Omit<TaskAssignment, 'input_handoffs'> & { input_handoffs: string }>()
      : env.DB.prepare('SELECT * FROM task_assignments WHERE task_id=? ORDER BY generation DESC, created_at DESC LIMIT 1').bind(task.id).first<Omit<TaskAssignment, 'input_handoffs'> & { input_handoffs: string }>(),
    env.DB.prepare('SELECT * FROM task_submissions WHERE task_id=? ORDER BY created_at ASC, id ASC').bind(task.id).all<Omit<TaskSubmission, 'urls'> & { urls: string }>(),
    env.DB.prepare('SELECT * FROM approval_effect_leases WHERE task_id=? ORDER BY started_at ASC').bind(task.id).all<ApprovalEffectLease>(),
    env.DB.prepare('SELECT * FROM stale_attempt_audits WHERE task_id=? ORDER BY last_seen_at DESC LIMIT 50').bind(task.id).all<StaleAttemptAudit>(),
    env.DB.prepare('SELECT * FROM task_handoffs WHERE to_task_id=? ORDER BY created_at ASC').bind(task.id).all<Omit<TaskHandoff, 'urls'> & { urls: string }>(),
    env.DB.prepare('SELECT * FROM task_wake_counters WHERE task_id=? ORDER BY updated_at DESC').bind(task.id).all()
  ]);
  const decodedAsg = assignmentRow ? decodeAssignment(assignmentRow) : null;
  const evalHandoffs = await evaluateTaskHandoffsAccess(env, p, task, decodedAsg?.id ?? task.active_assignment_id ?? null, handoffRows.results.map(decodeHandoff));
  const submissions = await Promise.all(subRows.results.map(async s => {
    const dec = decodeSubmission(s);
    const filtered = await filterAccessibleUrls(env, p, dec.urls);
    return filtered.hiddenCount > 0 ? { ...dec, urls: filtered.urls, evidence_hidden_count: filtered.hiddenCount } : dec;
  }));
  return {
    active_assignment: decodedAsg,
    submissions,
    effect_leases: leaseRows.results,
    stale_audits: auditRows.results,
    handoffs: evalHandoffs.handoffs,
    handoff_held: evalHandoffs.held,
    ...(evalHandoffs.hold_reason ? { handoff_hold_reason: evalHandoffs.hold_reason } : {}),
    ...(evalHandoffs.hidden_count > 0 ? { hidden_handoff_count: evalHandoffs.hidden_count } : {}),
    wake_counters: counterRows.results
  };
}
