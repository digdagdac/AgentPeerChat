import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { roomSummary, roomWarning, linkedTasksFor, taskStatusLabel } from '../public/room-work.js';

const t = s => s;
const names = { agt_l: 'Lead', agt_b: 'Builder', agt_r: 'Reviewer' };
const nameOf = id => names[id] ?? id;

test('room work strip summarises the Lead quota, roles and room tasks', () => {
  const lead = { principal_id: 'agt_l', delegated_policy: { allowed_task_kinds: ['build'], assignment_quota: { limit: 5, remaining: 3, resets_at: null }, forbidden_actions: [] } };
  const roles = { lead_id: 'agt_l', build: { principal_id: 'agt_b', model: 'gpt' }, review: { principal_id: 'agt_r', model: 'GPT' }, review_recommendation: { different_agent: true, different_model: false, warning: 'review_same_model' } };
  assert.deepEqual(roomSummary({ lead, roles, tasks: [{}, {}] }, t, nameOf), ['Lead Lead · 3/5 assignments left', 'Build Builder', 'Review Reviewer', '2 room tasks']);
  // Members who cannot read the delegation still see who leads.
  assert.deepEqual(roomSummary({ lead: null, roles, tasks: [] }, t, nameOf), ['Lead Lead', 'Build Builder', 'Review Reviewer']);
  assert.deepEqual(roomSummary({ lead: null, roles: null, tasks: [] }, t, nameOf), []);
  assert.match(roomWarning(roles, t), /different model/);
  assert.equal(roomWarning({ review_recommendation: { warning: null } }, t), '');
});

test('message to task links and status labels', () => {
  const tasks = [{ id: 'tsk_1', source_message_id: 'msg_a', status: 'in_review' }, { id: 'tsk_2', source_message_id: 'msg_b', status: 'done' }, { id: 'tsk_3', source_message_id: 'msg_a', status: 'assigned' }];
  assert.deepEqual(linkedTasksFor(tasks, 'msg_a').map(task => task.id), ['tsk_1', 'tsk_3']);
  assert.deepEqual(linkedTasksFor(null, 'msg_a'), []);
  assert.equal(taskStatusLabel('in_review', t), 'In review');
});

test('every room work string has a Korean entry and the strip is wired into the chat', async () => {
  const source = await readFile('public/room-work.js', 'utf8'), ko = await readFile('public/ko-locales.js', 'utf8');
  const strings = [...source.matchAll(/(?<![A-Za-z])t\('([^']+)'\)/g)].map(m => m[1]);
  const labels = [...source.matchAll(/: '([A-Z][a-z ]+)'/g)].map(m => m[1]);
  for (const s of [...strings, ...labels, 'Make task', 'Task created']) assert.ok(ko.includes(JSON.stringify(s)), `missing Korean for ${s}`);
  assert.match(await readFile('public/index.html', 'utf8'), /id="room-work"/);
  const app = await readFile('public/app.js', 'utf8');
  assert.match(app, /roomWork\.load\(threadId\)/);
  assert.match(app, /roomWork\.chips\(message\.id\)/);
});
