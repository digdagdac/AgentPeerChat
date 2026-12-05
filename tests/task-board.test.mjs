import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  TASK_STATUSES,
  normalizeList,
  normalizeSettings,
  parseJsonArray,
  safeExternalUrl,
  computeGoalProgress,
  groupTasksByStatus,
  taskActionsFor,
  statusMeta,
  goalStatusMeta,
  approvalCategoryMeta,
  eventKindLabel
} from '../public/task-board.js';

test('list and settings normalizers handle all contract response shapes safely', () => {
  assert.deepEqual(normalizeList({ items: [{ id: 'g1' }] }, 'goals'), [{ id: 'g1' }]);
  assert.deepEqual(normalizeList({ goals: [{ id: 'g2' }] }, 'goals'), [{ id: 'g2' }]);
  assert.deepEqual(normalizeList([{ id: 'g3' }]), [{ id: 'g3' }]);
  assert.deepEqual(normalizeList(null, 'goals'), []);

  assert.deepEqual(normalizeSettings({ pm_id: 'agt_pm', paused: 1, daily_task_cap: 15, updated_at: '2026-01-01T00:00:00Z' }), {
    pm_id: 'agt_pm', paused: true, daily_task_cap: 15, updated_at: '2026-01-01T00:00:00Z'
  });
  assert.deepEqual(normalizeSettings({ settings: { pm_id: '', paused: 0, daily_task_cap: 0 } }), {
    pm_id: null, paused: false, daily_task_cap: 0, updated_at: null
  });
  assert.equal(normalizeSettings({ daily_task_cap: 1200 }).daily_task_cap, 1200);
  assert.equal(normalizeSettings({ daily_task_cap: -1 }).daily_task_cap, 20);
  assert.equal(normalizeSettings({ daily_task_cap: 1.5 }).daily_task_cap, 20);

  assert.deepEqual(parseJsonArray(['a', 'b']), ['a', 'b']);
  assert.deepEqual(parseJsonArray('["tsk_1","tsk_2"]'), ['tsk_1', 'tsk_2']);
  assert.deepEqual(parseJsonArray('not-json'), []);
  assert.deepEqual(parseJsonArray(null), []);
});

test('safeExternalUrl accepts only http/https URLs and rejects unsafe schemes or paths', () => {
  assert.equal(safeExternalUrl('https://github.com/org/repo/pull/1'), 'https://github.com/org/repo/pull/1');
  assert.equal(safeExternalUrl('http://localhost:3000/test'), 'http://localhost:3000/test');
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.equal(safeExternalUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safeExternalUrl('/home/ubuntu/projects/safeeats'), null);
  assert.equal(safeExternalUrl(''), null);
});

test('computeGoalProgress and groupTasksByStatus aggregate contract statuses accurately', () => {
  const goal = { id: 'goal_1', status: 'active' };
  const tasks = [
    { id: 'tsk_1', goal_id: 'goal_1', status: 'done' },
    { id: 'tsk_2', goal_id: 'goal_1', status: 'in_progress' },
    { id: 'tsk_3', goal_id: 'goal_1', status: 'failed' },
    { id: 'tsk_4', goal_id: 'goal_1', status: 'cancelled' },
    { id: 'tsk_5', goal_id: 'goal_2', status: 'done' }
  ];
  assert.deepEqual(computeGoalProgress(goal, tasks), { done: 1, total: 4, active: 1, failed: 1, cancelled: 1 });
  assert.deepEqual(computeGoalProgress({ id: 'goal_3', done_count: 2, task_count: 5 }, tasks), { done: 2, total: 5, active: 3, failed: 0, cancelled: 0 });

  const cols = groupTasksByStatus(tasks);
  assert.equal(TASK_STATUSES.length, 9);
  assert.ok(cols.some(c => c.key === 'in_progress' && c.tasks.length === 1));
  assert.ok(cols.some(c => c.key === 'done' && c.tasks.length === 2));
  assert.ok(cols.some(c => c.key === 'failed' && c.tasks.length === 1));
  assert.ok(cols.some(c => c.key === 'cancelled' && c.tasks.length === 1));
  // paused has 0 tasks and is non-core, so omitted until present
  assert.equal(cols.some(c => c.key === 'paused'), false);
});

test('taskActionsFor enforces contract transition permissions for owner, PM, and regular agent', () => {
  const owner = { id: 'hum_owner', kind: 'owner' };
  const pm = { id: 'agt_pm', kind: 'agent' };
  const worker = { id: 'agt_worker', kind: 'agent' };
  const goal = { id: 'goal_1', pm_id: 'agt_pm' };

  assert.deepEqual(taskActionsFor({ status: 'assigned' }, owner, goal), {
    canPause: true, canResume: false, canCancel: true, canReassign: true
  });
  assert.deepEqual(taskActionsFor({ status: 'in_progress' }, owner, goal), {
    canPause: true, canResume: false, canCancel: true, canReassign: false
  });
  assert.deepEqual(taskActionsFor({ status: 'paused' }, owner, goal), {
    canPause: false, canResume: true, canCancel: true, canReassign: false
  });
  assert.deepEqual(taskActionsFor({ status: 'failed' }, owner, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: true
  });
  assert.deepEqual(taskActionsFor({ status: 'done' }, owner, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: false
  });
  assert.deepEqual(taskActionsFor({ status: 'failed' }, pm, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: true
  });
  assert.deepEqual(taskActionsFor({ status: 'assigned' }, worker, goal), {
    canPause: false, canResume: false, canCancel: false, canReassign: false
  });
});

test('status, goal, approval category, and event kind labels cover contract values', () => {
  assert.equal(statusMeta('awaiting_approval').label, '승인 대기');
  assert.equal(goalStatusMeta('planning').label, '계획 중');
  assert.equal(approvalCategoryMeta('external_send').label, '외부 전송');
  assert.equal(eventKindLabel('goal_planned'), '계획 완료');
  assert.equal(eventKindLabel('changes_requested'), '수정 요청');
});

test('index.html, app.js, sw.js, and pwa-assets.js wire Tasks view, deep links, and offline cache', async () => {
  const [html, app, sw, pwaAssets] = await Promise.all([
    readFile('public/index.html', 'utf8'),
    readFile('public/app.js', 'utf8'),
    readFile('public/sw.js', 'utf8'),
    readFile('public/pwa-assets.js', 'utf8')
  ]);
  assert.match(html, /href="\/task-board\.css"/);
  assert.match(html, /data-view="tasks"/);
  assert.match(html, /id="tasks-nav-badge"/);
  assert.match(html, /id="tasks-menu-badge"/);
  assert.match(html, /id="tasks"[^>]*hidden/);

  assert.match(app, /createTaskBoard/);
  assert.match(app, /parameters\.get\('task'\)/);
  assert.match(app, /parameters\.get\('goal'\)/);
  assert.match(app, /consumePendingTask/);
  assert.match(app, /consumePendingGoal/);

  assert.match(sw, /data\.url/);
  assert.match(sw, /notificationclick/);
  assert.match(sw, /resolved\.origin===self\.location\.origin/);

  assert.match(pwaAssets, /\/task-board\.js/);
  assert.match(pwaAssets, /\/task-board\.css/);
});
