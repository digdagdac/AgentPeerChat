import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveWorkroomState, groupTasksIntoColumns } from '../public/workroom.js';

test('v2.2 deriveWorkroomState cleanly separates all 5 similar recovery states without overlap', () => {
  const receipt = deriveWorkroomState({ id: 't1', status: 'assigned', workroom_status: 'receipt_pending' }, null);
  assert.deepEqual([receipt.key, receipt.tone, receipt.icon, receipt.label], ['receipt_pending', 'sky', '?', '수령 확인 대기']);

  const limited = deriveWorkroomState({ id: 't2', status: 'in_progress', workroom_status: 'limit_paused' }, null);
  assert.deepEqual([limited.key, limited.tone, limited.icon, limited.label], ['limit_paused', 'purple', '⊘', '한도 중단']);

  const exp1 = deriveWorkroomState({ id: 't3', status: 'assigned', workroom_status: 'wake_expired', wake_counters: [{ consecutive_expired_count: 1 }] }, null);
  assert.deepEqual([exp1.key, exp1.tone, exp1.icon, exp1.label], ['wake_expired', 'danger', '✕', '기상 만료 (1/2)']);

  const exp2 = deriveWorkroomState({ id: 't3', status: 'assigned', workroom_status: 'wake_expired', wake_counters: [{ consecutive_expired_count: 2 }] }, null);
  assert.deepEqual([exp2.key, exp2.tone, exp2.icon, exp2.label], ['wake_expired', 'danger', '!', '연속 2회 만료']);

  const inspect = deriveWorkroomState({ id: 't4', status: 'in_progress', workroom_status: 'needs_inspection', inspection_status: 'needs_inspection' }, null);
  assert.deepEqual([inspect.key, inspect.tone, inspect.icon, inspect.label], ['needs_inspection', 'danger', '🛡', '확인 필요']);

  const changed = deriveWorkroomState(
    { id: 't5', status: 'in_review', version: 5, active_submission_id: 'sub_v2' },
    { taskId: 't5', submissionId: 'sub_v1', version: 3 }
  );
  assert.deepEqual([changed.key, changed.tone, changed.icon, changed.label], ['review_changed', 'warn', '↻', '검토 대상 변경됨']);
});

test('groupTasksIntoColumns arranges sequential and parallel fan-in DAG tasks by topological depth', () => {
  const cols = groupTasksIntoColumns([
    { id: 'plan', depends_on: [] },
    { id: 'sched', depends_on: ['plan'] },
    { id: 'draft', depends_on: ['plan'] },
    { id: 'join', depends_on: ['sched', 'draft'] }
  ]);
  assert.equal(cols.length, 3);
  assert.deepEqual(cols[0].map(t => t.id), ['plan']);
  assert.deepEqual(cols[1].map(t => t.id), ['sched', 'draft']);
  assert.deepEqual(cols[2].map(t => t.id), ['join']);
});
