import type { ApprovalEffectLease, Env, StaleAttemptAudit, Task, TaskAssignment, TaskHandoff, TaskSubmission } from './types';
import { hash, id } from './security';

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

export async function readTaskRecoveryDetails(env: Env, taskId: string) {
  const [assignmentRow, subRows, leaseRows, auditRows, handoffRows, counterRows] = await Promise.all([
    env.DB.prepare("SELECT * FROM task_assignments WHERE task_id=? ORDER BY generation DESC, created_at DESC LIMIT 1").bind(taskId).first<Omit<TaskAssignment, 'input_handoffs'> & { input_handoffs: string }>(),
    env.DB.prepare('SELECT * FROM task_submissions WHERE task_id=? ORDER BY created_at ASC, id ASC').bind(taskId).all<Omit<TaskSubmission, 'urls'> & { urls: string }>(),
    env.DB.prepare('SELECT * FROM approval_effect_leases WHERE task_id=? ORDER BY started_at ASC').bind(taskId).all<ApprovalEffectLease>(),
    env.DB.prepare('SELECT * FROM stale_attempt_audits WHERE task_id=? ORDER BY last_seen_at DESC LIMIT 50').bind(taskId).all<StaleAttemptAudit>(),
    env.DB.prepare('SELECT * FROM task_handoffs WHERE to_task_id=? OR from_task_id=? ORDER BY created_at ASC').bind(taskId, taskId).all<Omit<TaskHandoff, 'urls'> & { urls: string }>(),
    env.DB.prepare('SELECT * FROM task_wake_counters WHERE task_id=? ORDER BY updated_at DESC').bind(taskId).all()
  ]);
  return {
    active_assignment: assignmentRow ? decodeAssignment(assignmentRow) : null,
    submissions: subRows.results.map(decodeSubmission),
    effect_leases: leaseRows.results,
    stale_audits: auditRows.results,
    handoffs: handoffRows.results.map(decodeHandoff),
    wake_counters: counterRows.results
  };
}
