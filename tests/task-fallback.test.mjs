import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

let mod;

before(async () => {
  const bundle = (await build({ entryPoints: ['src/task-fallback.ts'], bundle: true, format: 'esm', platform: 'node', write: false })).outputFiles[0].text;
  mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));
});

const makeTask = (patch = {}) => ({
  id: 'tsk_1', seq: 1, goal_id: 'goal_1', creator_id: 'agt_pm', assignee_id: 'agt_a', reviewer_id: null,
  role: null, title: 'Build feature', description: 'Details', workspace: '/ws', status: 'assigned',
  prev_status: null, depends_on: [], attempt: 1, version: 1, result_summary: null, result_urls: [],
  last_report: null, created_at: '2026-12-07T00:00:00.000Z', updated_at: '2026-12-07T00:00:00.000Z',
  started_at: null, finished_at: null, ...patch
});

test('effectiveAvailabilityState handles missing, available, offline, active limited, and expired limited', () => {
  const now = Date.parse('2026-12-07T12:00:00.000Z');
  assert.equal(mod.effectiveAvailabilityState(null, now), 'available');
  assert.equal(mod.effectiveAvailabilityState({ state: 'available', until: null }, now), 'available');
  assert.equal(mod.effectiveAvailabilityState({ state: 'offline', until: '2026-12-07T10:00:00.000Z' }, now), 'offline');
  assert.equal(mod.effectiveAvailabilityState({ state: 'limited', until: null }, now), 'limited');
  assert.equal(mod.effectiveAvailabilityState({ state: 'limited', until: '2026-12-07T13:00:00.000Z' }, now), 'limited');
  assert.equal(mod.effectiveAvailabilityState({ state: 'limited', until: '2026-12-07T12:00:00.000Z' }, now), 'available');
  assert.equal(mod.effectiveAvailabilityState({ state: 'limited', until: '2026-12-07T11:59:59.000Z' }, now), 'available');
});

test('fallback pass handles waiting, assigned, in_progress until vs handoff_minutes, untouched states, and idempotency', () => {
  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  const activeAgentIds = new Set(['agt_a', 'agt_b', 'agt_c', 'agt_d', 'agt_unlisted']);
  const fallbacks = { agt_a: ['agt_b', 'agt_c'], agt_d: ['agt_b'] };
  const availability = new Map([
    ['agt_a', { principal_id: 'agt_a', state: 'limited', until: null, reason: '5h quota', set_by: 'agt_a', updated_at: '2026-12-07T11:55:00.000Z' }],
    ['agt_d', { principal_id: 'agt_d', state: 'limited', until: '2026-12-07T12:30:00.000Z', reason: 'short limit', set_by: 'agt_d', updated_at: '2026-12-07T11:55:00.000Z' }]
  ]);
  const dep = makeTask({ id: 'tsk_dep', status: 'in_progress', assignee_id: 'agt_c' });
  const tasks = [
    dep,
    makeTask({ id: 'tsk_wait', status: 'waiting', assignee_id: 'agt_a', depends_on: ['tsk_dep'] }),
    makeTask({ id: 'tsk_assigned', status: 'assigned', assignee_id: 'agt_a', reviewer_id: 'agt_b' }),
    makeTask({ id: 'tsk_prog_null', status: 'in_progress', assignee_id: 'agt_a', last_report: 'Halfway done' }),
    makeTask({ id: 'tsk_prog_short', status: 'in_progress', assignee_id: 'agt_d', last_report: 'Almost done' }),
    makeTask({ id: 'tsk_paused', status: 'paused', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_approval', status: 'awaiting_approval', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_done', status: 'done', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_in_review_assignee', status: 'in_review', assignee_id: 'agt_a', reviewer_id: 'agt_c' })
  ];

  const plan = mod.planFallbackPass({
    nowMs, handoffMinutes: 60, fallbacks, availability, activeAgentIds, tasks,
    lastSubmitters: new Map(), existingStalledKeys: new Set()
  });

  // waiting -> agt_b, stays waiting, attempt 1
  const waitMove = plan.assigneeMoves.find(m => m.task.id === 'tsk_wait');
  assert.equal(waitMove.to, 'agt_b'); assert.equal(waitMove.nextStatus, 'waiting'); assert.equal(waitMove.nextAttempt, 1); assert.equal(waitMove.handoff, false);

  // assigned with reviewer agt_b -> skips agt_b, chooses agt_c
  const assignedMove = plan.assigneeMoves.find(m => m.task.id === 'tsk_assigned');
  assert.equal(assignedMove.to, 'agt_c'); assert.equal(assignedMove.nextStatus, 'assigned'); assert.equal(assignedMove.nextAttempt, 1);

  // in_progress with until=null -> hands off to agt_b, status assigned, attempt+1
  const progMove = plan.assigneeMoves.find(m => m.task.id === 'tsk_prog_null');
  assert.equal(progMove.to, 'agt_b'); assert.equal(progMove.nextStatus, 'assigned'); assert.equal(progMove.nextAttempt, 2); assert.equal(progMove.handoff, true);

  // in_progress with until within handoff_minutes (30m <= 60m) -> left in_progress, stalled wait_until
  assert.equal(plan.assigneeMoves.some(m => m.task.id === 'tsk_prog_short'), false);
  assert.equal(plan.stalls.length, 1);
  assert.equal(plan.stalls[0].task.id, 'tsk_prog_short');
  assert.equal(plan.stalls[0].stallType, 'wait_until');
  assert.equal(plan.stalls[0].waitUntil, '2026-12-07T12:30:00.000Z');

  // paused, awaiting_approval, done, in_review (assignee=A) untouched
  for (const id of ['tsk_paused', 'tsk_approval', 'tsk_done', 'tsk_in_review_assignee']) {
    assert.equal(plan.assigneeMoves.some(m => m.task.id === id), false);
    assert.equal(plan.stalls.some(s => s.task.id === id), false);
  }

  // Idempotency: applying moves & stall keys and re-running yields zero changes
  const nextTasks = tasks.map(t => {
    const mv = plan.assigneeMoves.find(m => m.task.id === t.id);
    return mv ? { ...t, assignee_id: mv.to, status: mv.nextStatus, attempt: mv.nextAttempt } : t;
  });
  const recordedStalls = new Set(plan.stalls.map(s => mod.stallKey(s.task.id, s.principalId, s.period, s.stallType, s.role)));
  const second = mod.planFallbackPass({
    nowMs, handoffMinutes: 60, fallbacks, availability, activeAgentIds, tasks: nextTasks,
    lastSubmitters: new Map(), existingStalledKeys: recordedStalls
  });
  assert.deepEqual(second, { assigneeMoves: [], reviewerMoves: [], stalls: [] });
});

test('fallback pass hands off in_progress when until > now + handoff_minutes and emits no_fallback when none eligible', () => {
  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  const activeAgentIds = new Set(['agt_a', 'agt_b', 'agt_unlisted']);
  // agt_unlisted is available but NOT listed in fallbacks[agt_a] -> must never be chosen
  const fallbacks = { agt_a: ['agt_b'] };
  const availability = new Map([
    ['agt_a', { principal_id: 'agt_a', state: 'limited', until: '2026-12-07T14:00:00.000Z', reason: '2h wait', set_by: 'agt_a', updated_at: '2026-12-07T12:00:00.000Z' }]
  ]);
  const t1 = makeTask({ id: 'tsk_handoff', status: 'in_progress', assignee_id: 'agt_a' });
  const t2 = makeTask({ id: 'tsk_blocked_by_reviewer', status: 'in_progress', assignee_id: 'agt_a', reviewer_id: 'agt_b' });

  const plan = mod.planFallbackPass({
    nowMs, handoffMinutes: 60, fallbacks, availability, activeAgentIds, tasks: [t1, t2],
    lastSubmitters: new Map(), existingStalledKeys: new Set()
  });

  assert.equal(plan.assigneeMoves.length, 1);
  assert.equal(plan.assigneeMoves[0].task.id, 'tsk_handoff');
  assert.equal(plan.assigneeMoves[0].to, 'agt_b');
  assert.equal(plan.stalls.length, 1);
  assert.equal(plan.stalls[0].task.id, 'tsk_blocked_by_reviewer');
  assert.equal(plan.stalls[0].stallType, 'no_fallback');
});

test('fallback pass swaps unavailable reviewer excluding assignee and last submitter, silently before in_review and notifying on in_review', () => {
  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  const activeAgentIds = new Set(['agt_host', 'agt_pm', 'agt_r1', 'agt_r2']);
  const fallbacks = { agt_r1: ['agt_host', 'agt_pm', 'agt_r2'] };
  const availability = new Map([
    ['agt_r1', { principal_id: 'agt_r1', state: 'offline', until: null, reason: 'down', set_by: 'hum_owner', updated_at: '2026-12-07T12:00:00.000Z' }]
  ]);
  const inReview = makeTask({ id: 'tsk_rev', status: 'in_review', assignee_id: 'agt_host', reviewer_id: 'agt_r1' });
  const inProg = makeTask({ id: 'tsk_ip', status: 'in_progress', assignee_id: 'agt_host', reviewer_id: 'agt_r1' });
  const noFallbackRev = makeTask({ id: 'tsk_rev_none', status: 'in_review', assignee_id: 'agt_r2', reviewer_id: 'agt_r1' });

  const plan = mod.planFallbackPass({
    nowMs, handoffMinutes: 60, fallbacks, availability, activeAgentIds,
    tasks: [inReview, inProg, noFallbackRev],
    lastSubmitters: new Map([['tsk_rev', ['agt_pm']], ['tsk_rev_none', ['agt_host', 'agt_pm']]]),
    existingStalledKeys: new Set()
  });

  // tsk_rev skips agt_host (assignee) and agt_pm (proxy submitter) -> picks agt_r2 with notifyReview=true
  const revMove = plan.reviewerMoves.find(m => m.task.id === 'tsk_rev');
  assert.equal(revMove.to, 'agt_r2'); assert.equal(revMove.notifyReview, true);

  // tsk_ip swaps silently (notifyReview=false) to agt_pm
  const ipMove = plan.reviewerMoves.find(m => m.task.id === 'tsk_ip');
  assert.equal(ipMove.to, 'agt_pm'); assert.equal(ipMove.notifyReview, false);

  // tsk_rev_none has no remaining candidate -> stalled no_fallback (role reviewer)
  const stall = plan.stalls.find(s => s.task.id === 'tsk_rev_none');
  assert.equal(stall.stallType, 'no_fallback'); assert.equal(stall.role, 'reviewer');
});

test('buildGoalDigest computes next rules for all statuses, stalled override, deps list, and 200-char goal text cap', () => {
  const goal = { id: 'goal_1', owner_id: 'hum_1', text: 'G'.repeat(250), status: 'active', pm_id: 'agt_pm', thread_id: 'thr_1', created_at: '2026-12-07T00:00:00.000Z', updated_at: '2026-12-07T00:00:00.000Z', summary: null };
  const tasks = [
    makeTask({ id: 'tsk_done', seq: 1, status: 'done', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_assigned', seq: 2, status: 'assigned', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_prog', seq: 3, status: 'in_progress', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_rev', seq: 4, status: 'in_review', assignee_id: 'agt_a', reviewer_id: 'agt_b' }),
    makeTask({ id: 'tsk_apr', seq: 5, status: 'awaiting_approval', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_wait', seq: 6, status: 'waiting', assignee_id: 'agt_b', depends_on: ['tsk_done', 'tsk_prog', 'tsk_rev'] }),
    makeTask({ id: 'tsk_stalled', seq: 7, status: 'in_progress', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_paused', seq: 8, status: 'paused', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_failed', seq: 9, status: 'failed', assignee_id: 'agt_a' }),
    makeTask({ id: 'tsk_cancelled', seq: 10, status: 'cancelled', assignee_id: 'agt_a' })
  ];
  const lastEvents = new Map([
    ['tsk_stalled', { seq: 10, task_id: 'tsk_stalled', goal_id: 'goal_1', kind: 'stalled', actor_id: 'hum_1', body: 'no_fallback', data: { reason: 'no_fallback' }, created_at: '2026-12-07T12:00:00.000Z', owner_read_at: null }],
    ['tsk_prog', { seq: 9, task_id: 'tsk_prog', goal_id: 'goal_1', kind: 'progress', actor_id: 'agt_a', body: 'working', data: {}, created_at: '2026-12-07T11:50:00.000Z', owner_read_at: null }]
  ]);
  const digest = mod.buildGoalDigest({
    goal, generatedAt: '2026-12-07T12:00:00.000Z', tasks, lastEventsByTask: lastEvents,
    principalNames: new Map([['agt_a', 'Alpha'], ['agt_b', 'Beta'], ['hum_1', 'Owner']]),
    unavailable: [{ id: 'agt_a', name: 'Alpha', state: 'limited', until: null }],
    pendingApprovals: 1
  });

  assert.equal(digest.goal.text.length, 200);
  assert.equal(digest.pending_approvals, 1);
  assert.equal(digest.unavailable.length, 1);
  const byId = new Map(digest.tasks.map(t => [t.id, t]));
  assert.equal(byId.get('tsk_done').next, 'done');
  assert.equal(byId.get('tsk_assigned').next, 'Alpha must start');
  assert.equal(byId.get('tsk_prog').next, 'Alpha must submit');
  assert.deepEqual(byId.get('tsk_prog').last_event, { kind: 'progress', actor: 'Alpha', at: '2026-12-07T11:50:00.000Z' });
  assert.equal(byId.get('tsk_rev').next, 'Beta must review');
  assert.equal(byId.get('tsk_apr').next, 'owner must approve');
  assert.equal(byId.get('tsk_wait').next, 'waiting on tsk_prog, tsk_rev');
  assert.equal(byId.get('tsk_stalled').next, 'owner/PM must decide');
  assert.equal(byId.get('tsk_paused').next, 'owner must resume');
  assert.equal(byId.get('tsk_failed').next, 'PM must reassign or replan');
  assert.equal(byId.get('tsk_cancelled').next, 'cancelled');
});
