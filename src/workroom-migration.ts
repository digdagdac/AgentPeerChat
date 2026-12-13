import type { Env } from './types';

export interface BackfillSummary {
  wake_links_inserted: number;
  submissions_projected: number;
  assignments_created: number;
  pointers_repaired: number;
  unknown_approvals_flagged: number;
}

export async function backfillWorkroomData(env: Env, nowIso = new Date().toISOString()): Promise<BackfillSummary> {
  const wakeRes = await env.DB.prepare(`INSERT OR IGNORE INTO wake_request_tasks(
      wake_request_id, task_id, principal_id, assignment_id, attempt, state, reason, deadline_at, ready_at, claimed_at, closed_at, created_at, updated_at
    )
    SELECT w.id, w.task_id, w.principal_id, t.active_assignment_id, t.attempt,
      CASE w.state
        WHEN 'runner_ready' THEN 'ready'
        WHEN 'claimed' THEN 'claimed'
        WHEN 'expired' THEN 'expired'
        WHEN 'cancelled' THEN 'cancelled'
        ELSE 'waiting'
      END,
      w.reason, w.deadline_at, w.ready_at, w.claimed_at, w.closed_at, w.created_at, w.updated_at
    FROM wake_requests w
    JOIN tasks t ON t.id = w.task_id
    WHERE w.task_id IS NOT NULL`).run();

  const subEvents = (await env.DB.prepare(`SELECT e.seq, e.task_id, e.actor_id, e.body, e.data, e.created_at, t.assignee_id, t.status, t.attempt AS current_attempt
    FROM task_events e
    JOIN tasks t ON t.id = e.task_id
    WHERE e.kind = 'submitted' AND e.task_id IS NOT NULL
    ORDER BY e.seq ASC`).all<{
      seq: number; task_id: string; actor_id: string; body: string; data: string; created_at: string;
      assignee_id: string; status: string; current_attempt: number;
    }>()).results;

  let submissionsProjected = 0;
  let pointersRepaired = 0;
  for (const ev of subEvents) {
    const data = JSON.parse(ev.data || '{}') as Record<string, unknown>;
    if (typeof data.evidence_hash !== 'string' || !data.evidence_hash || typeof data.attempt !== 'number') continue;
    const eventSubId = typeof data.submission_id === 'string' && data.submission_id ? data.submission_id : null;
    const existingSub = await env.DB.prepare(`SELECT id, submission_seq FROM task_submissions
      WHERE task_id = ?
        AND (
          (? IS NOT NULL AND id = ?)
          OR submission_seq = ?
          OR (attempt = ? AND evidence_hash = ?)
        )
      ORDER BY created_at ASC, id ASC LIMIT 1`).bind(
      ev.task_id, eventSubId, eventSubId, ev.seq, data.attempt, data.evidence_hash
    ).first<{ id: string; submission_seq: number | null }>();
    if (existingSub) {
      const repairStmts: D1PreparedStatement[] = [];
      if (existingSub.submission_seq === null) {
        repairStmts.push(env.DB.prepare(`UPDATE task_submissions SET submission_seq = ?
          WHERE id = ? AND submission_seq IS NULL
            AND NOT EXISTS (SELECT 1 FROM task_submissions o WHERE o.task_id = ? AND o.submission_seq = ?)`).bind(ev.seq, existingSub.id, ev.task_id, ev.seq));
      }
      if (ev.status === 'in_review' && data.attempt === ev.current_attempt) {
        repairStmts.push(env.DB.prepare('UPDATE tasks SET active_submission_id = COALESCE(active_submission_id, ?) WHERE id = ? AND active_submission_id IS NULL').bind(existingSub.id, ev.task_id));
      }
      if (repairStmts.length) {
        const res = await env.DB.batch(repairStmts);
        const ptrIdx = existingSub.submission_seq === null ? 1 : 0;
        if (res[ptrIdx]?.meta.changes && ev.status === 'in_review' && data.attempt === ev.current_attempt) {
          pointersRepaired += Number(res[ptrIdx].meta.changes);
        }
      }
      continue;
    }
    const urls = Array.isArray(data.urls) ? data.urls.filter((u): u is string => typeof u === 'string') : [];
    const taskVersion = typeof data.version === 'number' && Number.isSafeInteger(data.version) && data.version >= 1 ? data.version : 1;
    const authorId = typeof data.author === 'string' ? data.author : ev.assignee_id;
    const recordedBy = typeof data.recorded_by === 'string' ? data.recorded_by : (typeof data.proxy_by === 'string' ? data.proxy_by : null);
    const subId = `sub_seq_${ev.seq}`;
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(`INSERT OR IGNORE INTO task_submissions(
        id, task_id, assignment_id, attempt, task_version, submission_seq, author_id, recorded_by, summary, urls, evidence_hash, content_digest, review_status, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
        subId, ev.task_id, null, data.attempt, taskVersion, ev.seq, authorId, recordedBy, ev.body || '', JSON.stringify(urls),
        data.evidence_hash, typeof data.content_digest === 'string' ? data.content_digest : null,
        ev.status === 'done' && data.attempt === ev.current_attempt ? 'approved' : (data.attempt < ev.current_attempt ? 'changes_requested' : 'pending'),
        ev.created_at
      )
    ];
    if (ev.status === 'in_review' && data.attempt === ev.current_attempt) {
      stmts.push(env.DB.prepare('UPDATE tasks SET active_submission_id = COALESCE(active_submission_id, ?) WHERE id = ? AND active_submission_id IS NULL').bind(subId, ev.task_id));
    }
    const batchRes = await env.DB.batch(stmts);
    if (batchRes[0]?.meta.changes) submissionsProjected += Number(batchRes[0].meta.changes);
    if (batchRes[1]?.meta.changes) pointersRepaired += Number(batchRes[1].meta.changes);
  }

  // Unconditional pointer repair for any in_review task whose submission row already existed before an interrupted backfill.
  const subRepair = await env.DB.prepare(`UPDATE tasks SET active_submission_id = (
      SELECT s.id FROM task_submissions s WHERE s.task_id = tasks.id AND s.attempt = tasks.attempt ORDER BY s.created_at DESC, s.id DESC LIMIT 1
    )
    WHERE status = 'in_review' AND active_submission_id IS NULL
      AND EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = tasks.id AND s.attempt = tasks.attempt)`).run();
  pointersRepaired += Number(subRepair.meta.changes ?? 0);

  // Unconditional pointer repair for any active task whose assignment row was already inserted before a crash.
  const asgRepairBefore = await env.DB.prepare(`UPDATE tasks SET active_assignment_id = (
      SELECT a.id FROM task_assignments a WHERE a.task_id = tasks.id ORDER BY a.generation DESC, a.created_at DESC LIMIT 1
    )
    WHERE status IN ('waiting','assigned','in_progress','in_review','awaiting_approval')
      AND active_assignment_id IS NULL
      AND EXISTS (SELECT 1 FROM task_assignments a WHERE a.task_id = tasks.id)`).run();
  pointersRepaired += Number(asgRepairBefore.meta.changes ?? 0);

  const activeTasks = (await env.DB.prepare(`SELECT id, assignee_id, status, attempt, created_at, updated_at, started_at
    FROM tasks
    WHERE status IN ('waiting','assigned','in_progress','in_review','awaiting_approval')
      AND active_assignment_id IS NULL`).all<{
      id: string; assignee_id: string; status: string; attempt: number; created_at: string; updated_at: string; started_at: string | null;
    }>()).results;

  let assignmentsCreated = 0;
  for (const t of activeTasks) {
    const asgId = `asg_bf_${t.id}_${t.attempt}`;
    const state = t.status === 'in_progress' || t.status === 'awaiting_approval' ? 'leased' : (t.status === 'in_review' ? 'submitted' : 'offered');
    const [insRes, updRes] = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO task_assignments(
        id, task_id, assignee_id, generation, attempt, state, payload_revision, receipt_confirmed_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,1,?,?,?)`).bind(
        asgId, t.id, t.assignee_id, Math.max(1, t.attempt), Math.max(1, t.attempt), state,
        state === 'leased' ? (t.started_at ?? t.updated_at) : null, t.created_at, nowIso
      ),
      env.DB.prepare(`UPDATE tasks SET active_assignment_id = COALESCE(active_assignment_id, (
        SELECT a.id FROM task_assignments a WHERE a.task_id = tasks.id ORDER BY a.generation DESC, a.created_at DESC LIMIT 1
      )) WHERE id = ? AND active_assignment_id IS NULL`).bind(t.id)
    ]);
    if (insRes?.meta.changes) assignmentsCreated += Number(insRes.meta.changes);
    if (updRes?.meta.changes && !insRes?.meta.changes) pointersRepaired += Number(updRes.meta.changes);
  }

  // Flag legacy unknown-effect approvals on their task for inspection without fabricating an effect start lease.
  const flagged = await env.DB.prepare(`UPDATE tasks SET inspection_status = 'needs_inspection'
    WHERE inspection_status IS NULL
      AND EXISTS (SELECT 1 FROM approvals a WHERE a.task_id = tasks.id AND a.effect_status = 'unknown' AND a.superseded_by IS NULL)`).run();

  return {
    wake_links_inserted: Number(wakeRes.meta.changes ?? 0),
    submissions_projected: submissionsProjected,
    assignments_created: assignmentsCreated,
    pointers_repaired: pointersRepaired,
    unknown_approvals_flagged: Number(flagged.meta.changes ?? 0)
  };
}
