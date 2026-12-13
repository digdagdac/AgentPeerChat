import { createHash } from 'node:crypto';

const canonical = value => JSON.stringify(
  value && typeof value === 'object'
    ? Array.isArray(value)
      ? value.map(v => JSON.parse(canonical(v)))
      : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, JSON.parse(canonical(v))]))
    : value
);

export function computeSubmissionEvidenceHash({ task_id, attempt, summary, urls }) {
  return createHash('sha256').update(canonical({ task_id, attempt, summary, urls: urls ?? [] })).digest('hex');
}

// Reconciles a wiped or stale local runner against the authoritative server workroom
// snapshot. Passed parallel branches are skipped, paused/cancelled tasks stay stopped,
// evidence mismatches or unknown external effects hold only that path, and ready
// unfinished stages for principalId are returned once to resume.
export function reconcileWorkroomCheckpoint({ snapshot, principalId, localHints = {}, verifyEvidence = null }) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const byId = new Map(tasks.map(t => [t.id, t]));
  const decisions = [];
  const resume = [];
  const held = [];
  const skipped = [];

  for (const task of tasks) {
    if (task.status === 'cancelled' || task.status === 'paused') {
      const ignoredLate = Boolean(localHints?.receipts?.[task.id]);
      const item = { action: 'keep_stopped', task_id: task.id, status: task.status, ignored_late_receipt: ignoredLate };
      decisions.push(item);
      skipped.push(item);
      continue;
    }
    if (task.status === 'done') {
      const passedSub = (task.submissions || []).findLast(s => s.review_status === 'approved') || null;
      const item = { action: 'skip_passed', task_id: task.id, submission_id: passedSub?.id ?? task.active_submission_id ?? null };
      decisions.push(item);
      skipped.push(item);
      continue;
    }
    if (task.inspection_status === 'needs_inspection'
      || (task.approvals || []).some(a => a.effect_status === 'unknown' && !a.superseded_by)
      || (task.effect_leases || []).some(l => l.state === 'started' || l.state === 'unknown')) {
      const item = { action: 'hold_inspection', task_id: task.id, reason: 'external_effect_unknown' };
      decisions.push(item);
      held.push(item);
      continue;
    }
    if (task.status === 'failed' || task.status === 'awaiting_approval' || task.status === 'in_review') {
      const item = { action: 'wait_external', task_id: task.id, status: task.status };
      decisions.push(item);
      continue;
    }

    if (task.handoff_held || task.held) {
      const item = { action: 'hold_mismatch', task_id: task.id, reason: task.handoff_hold_reason || task.hold_reason || 'evidence_held' };
      decisions.push(item);
      held.push(item);
      continue;
    }

    // Check upstream dependencies and confirmed handoff evidence hashes.
    let blockedByDep = false;
    let hashMismatch = null;
    for (const depId of task.depends_on || []) {
      const dep = byId.get(depId);
      if (!dep || dep.status !== 'done') { blockedByDep = true; break; }
      const handoff = (task.handoffs || []).find(h => h.from_task_id === depId);
      if (dep.stage_approval_mode === 'owner_gate' && (!handoff || !handoff.stage_approved_at)) {
        blockedByDep = true;
        break;
      }
      if (!handoff && ((dep.submissions || []).length > 0 || dep.active_submission_id)) {
        hashMismatch = { from_task_id: depId, handoff_id: null, reason: 'missing_confirmed_handoff' };
        break;
      }
      if (handoff) {
        const depSub = (dep.submissions || []).find(s => s.id === handoff.from_submission_id);
        if (!depSub) {
          hashMismatch = { from_task_id: depId, handoff_id: handoff.id, reason: 'missing_upstream_submission' };
          break;
        }
        if (depSub.review_status && depSub.review_status !== 'approved') {
          hashMismatch = { from_task_id: depId, handoff_id: handoff.id, reason: 'unapproved_upstream_submission' };
          break;
        }
        if (depSub.evidence_hash !== handoff.evidence_hash) {
          hashMismatch = { from_task_id: depId, handoff_id: handoff.id, reason: 'handoff_hash_mismatch' };
          break;
        }
        const expected = computeSubmissionEvidenceHash({ task_id: dep.id, attempt: depSub.attempt, summary: depSub.summary, urls: depSub.urls });
        if (expected !== handoff.evidence_hash) {
          hashMismatch = { from_task_id: depId, handoff_id: handoff.id, reason: 'submission_digest_mismatch' };
          break;
        }
        if (typeof verifyEvidence === 'function') {
          const check = verifyEvidence({ task, dep, handoff, submission: depSub });
          if (check === false || (check && check.ok === false)) {
            hashMismatch = { from_task_id: depId, handoff_id: handoff.id, reason: check?.reason || 'evidence_hash_mismatch' };
            break;
          }
        }
      }
    }
    if (hashMismatch) {
      const item = { action: 'hold_mismatch', task_id: task.id, ...hashMismatch };
      decisions.push(item);
      held.push(item);
      continue;
    }
    if (blockedByDep) {
      decisions.push({ action: 'wait_dependencies', task_id: task.id });
      continue;
    }

    if ((task.status === 'assigned' || task.status === 'in_progress') && (!principalId || task.assignee_id === principalId)) {
      const item = {
        action: 'resume',
        task_id: task.id,
        status: task.status,
        assignment_id: task.active_assignment_id ?? task.active_assignment?.id ?? null,
        attempt: task.attempt,
        version: task.version,
        handoffs: task.handoffs || []
      };
      decisions.push(item);
      resume.push(item);
    }
  }

  return {
    full_snapshot: Boolean(snapshot?.full_snapshot),
    activity_cursor: snapshot?.activity_cursor ?? 0,
    resume,
    held,
    skipped,
    decisions
  };
}
