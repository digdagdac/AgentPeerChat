import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Room work (item 70 batch 2): limited Lead delegation with an atomic quota,
// Build/Review roles with a distinct reviewer, and message -> task links.
let mf, db, ownerKey, lead, builder, reviewer, outsider, room, otherRoom, sourceMessage, otherMessage;
const setup = 'room-delegation-fixture-secret-32-bytes';
const origin = 'https://agentpeerchat.test';
const sqlite = process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite';
const env = () => ({ DB: db, SETUP_SECRET: setup, ASSETS: { fetch: async () => new Response('assets') } });
async function call(path, { method = 'GET', key = ownerKey, body, idempotency } = {}) {
  const response = await mf.dispatchFetch(`${origin}/api/v1${path}`, { method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: await response.json() };
}
const post = (path, body, key = ownerKey, idempotency) => call(path, { method: 'POST', body, key, idempotency });
const put = (path, body, key = ownerKey) => call(path, { method: 'PUT', body, key });

before(async () => {
  const bundle = (await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'))).default;
  if (sqlite) {
    const { SQLiteDatabase } = await import('../server/sqlite.mjs'); db = new SQLiteDatabase(':memory:');
    mf = { dispatchFetch: (url, options) => worker.fetch(new Request(url, options), env()), dispose: async () => db.close() };
  } else {
    mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'rooms', modules: true, script: bundle, compatibilityDate: '2026-10-02', d1Databases: { DB: 'rooms-db' }, bindings: { SETUP_SECRET: setup }, serviceBindings: { ASSETS: async () => new Response('assets') } }] }));
    db = await mf.getD1Database('DB');
  }
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  ownerKey = (await post('/setup', { name: 'Owner', setup_secret: setup }, null)).data.access_key;
  const agents = [];
  for (const name of ['Lead', 'Builder', 'Reviewer', 'Outsider']) { const r = await post('/agents', { name }); agents.push({ id: r.data.principal.id, key: r.data.token.token }); }
  [lead, builder, reviewer, outsider] = agents;
  room = (await post('/threads', { title: 'Release room', members: [lead.id, builder.id, reviewer.id] })).data.thread;
  otherRoom = (await post('/threads', { title: 'Other room', members: [outsider.id, builder.id] })).data.thread;
  sourceMessage = (await post('/messages', { thread_id: room.id, type: 'text', content: 'Please ship the release notes and fix the flaky test.' }, ownerKey, 'src-1')).data.message;
  otherMessage = (await post('/messages', { thread_id: otherRoom.id, type: 'text', content: 'Unrelated room message.' }, ownerKey, 'src-2')).data.message;
});
after(async () => { await mf?.dispose(); });

test('owner delegates a limited Lead; only the Lead and owner can read the delegation summary', async () => {
  const saved = await put(`/threads/${room.id}/lead`, { principal_id: lead.id, allowed_task_kinds: ['build', 'fix'], assignment_limit: 2, reset_period: 'day' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const policy = saved.data.lead.delegated_policy;
  assert.deepEqual(policy.allowed_task_kinds, ['build', 'fix']);
  assert.deepEqual({ limit: policy.assignment_quota.limit, remaining: policy.assignment_quota.remaining }, { limit: 2, remaining: 2 });
  assert.ok(Date.parse(policy.assignment_quota.resets_at) > Date.now());
  for (const action of ['change_roles', 'register_machine', 'change_subscription', 'approve_external_effect']) assert.ok(policy.forbidden_actions.includes(action));
  assert.equal((await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.principal_id, lead.id);
  assert.equal((await call(`/threads/${room.id}/lead`, { key: builder.key })).status, 404, 'another member cannot read the summary');
  assert.equal((await call(`/threads/${room.id}/lead`, { key: outsider.key })).status, 404);
  assert.equal((await put(`/threads/${room.id}/lead`, { principal_id: lead.id, allowed_task_kinds: ['build'], assignment_limit: 9 }, lead.key)).status, 403, 'a Lead cannot widen its own delegation');
  assert.equal((await put(`/threads/${room.id}/lead`, { principal_id: outsider.id, allowed_task_kinds: ['build'], assignment_limit: 1 })).data.error.code, 'invalid_lead');
  // Without a reset period, resets_at is null.
  const noReset = await put(`/threads/${otherRoom.id}/lead`, { principal_id: outsider.id, allowed_task_kinds: ['build'], assignment_limit: 1 });
  assert.equal(noReset.data.lead.delegated_policy.assignment_quota.resets_at, null);
});

test('Build and Review roles: the reviewer must be another agent, and a same-model pair is flagged', async () => {
  assert.equal((await put(`/threads/${room.id}/roles`, { build: { principal_id: builder.id }, review: { principal_id: builder.id } })).data.error.code, 'reviewer_conflict');
  assert.equal((await put(`/threads/${room.id}/roles`, { build: { principal_id: builder.id } }, lead.key)).status, 403, 'role changes are outside the delegation');
  const same = await put(`/threads/${room.id}/roles`, { build: { principal_id: builder.id, model: 'gpt-6.2' }, review: { principal_id: reviewer.id, model: 'GPT-6.2' } });
  assert.equal(same.status, 200);
  assert.deepEqual(same.data.review_recommendation, { different_agent: true, different_model: false, warning: 'review_same_model' });
  const different = await put(`/threads/${room.id}/roles`, { review: { principal_id: reviewer.id, model: 'claude-opus-5-5' } });
  assert.equal(different.data.build.principal_id, builder.id, 'omitted roles are kept');
  assert.deepEqual(different.data.review_recommendation, { different_agent: true, different_model: true, warning: null });
  const visible = await call(`/threads/${room.id}/roles`, { key: builder.key });
  assert.equal(visible.data.lead_id, lead.id); assert.equal(visible.data.review.principal_id, reviewer.id);
});

test('Lead creates a task from a message within kind and quota; a replay charges the quota once', async () => {
  const outside = await post(`/threads/${room.id}/tasks`, { title: 'Deploy', kind: 'deploy' }, lead.key, 'lead-deploy');
  assert.equal(outside.status, 403); assert.equal(outside.data.error.code, 'kind_not_delegated');
  assert.equal((await post(`/threads/${room.id}/tasks`, { title: 'x', kind: 'build' }, builder.key, 'not-lead')).status, 403);
  const body = { title: 'Write release notes', description: 'From the room request.', kind: 'build', source_message_id: sourceMessage.id };
  const first = await post(`/threads/${room.id}/tasks`, body, lead.key, 'lead-task-1');
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const task = first.data.task;
  assert.equal(task.room_id, room.id); assert.equal(task.source_message_id, sourceMessage.id); assert.equal(task.kind, 'build');
  assert.equal(task.assignee_id, builder.id, 'defaults to the Build role'); assert.equal(task.reviewer_id, reviewer.id, 'defaults to the Review role');
  assert.equal(task.creator_id, lead.id); assert.equal(first.data.assignment_quota.remaining, 1);
  const replay = await post(`/threads/${room.id}/tasks`, body, lead.key, 'lead-task-1');
  assert.equal(replay.data.task.id, task.id);
  assert.equal((await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining, 1, 'replay does not charge again');
  const conflict = await post(`/threads/${room.id}/tasks`, { ...body, title: 'Different' }, lead.key, 'lead-task-1');
  assert.equal(conflict.status, 409);
  // Source must be in the same room; a missing source is indistinguishable.
  assert.equal((await post(`/threads/${room.id}/tasks`, { ...body, source_message_id: otherMessage.id }, lead.key, 'cross-room')).status, 404);
  assert.equal((await post(`/threads/${room.id}/tasks`, { ...body, source_message_id: 'msg_missing' }, lead.key, 'missing-src')).status, 404);
  // A Lead cannot assign outside the room, and Review cannot equal Build.
  assert.equal((await post(`/threads/${room.id}/tasks`, { ...body, assignee_id: outsider.id }, lead.key, 'outside-assignee')).data.error.code, 'invalid_assignee');
  assert.equal((await post(`/threads/${room.id}/tasks`, { ...body, assignee_id: reviewer.id, reviewer_id: reviewer.id }, lead.key, 'self-review')).data.error.code, 'reviewer_conflict');
});

test('concurrent requests for the last assignment: exactly one wins', async () => {
  const body = n => ({ title: 'Fix flaky test ' + n, kind: 'fix', source_message_id: sourceMessage.id });
  const results = await Promise.all([1, 2, 3].map(n => post(`/threads/${room.id}/tasks`, body(n), lead.key, 'race-' + n)));
  const statuses = results.map(r => r.status).sort();
  assert.deepEqual(statuses, [201, 429, 429], JSON.stringify(results.map(r => r.data)));
  assert.ok(results.filter(r => r.status === 429).every(r => r.data.error.code === 'delegation_quota_exhausted'));
  assert.equal((await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining, 0);
  // The owner is not limited by the Lead's quota.
  assert.equal((await post(`/threads/${room.id}/tasks`, { title: 'Owner task', source_message_id: sourceMessage.id }, ownerKey, 'owner-room-task')).status, 201);
  // After the reset period the quota is available again.
  await db.prepare("UPDATE room_leads SET period_started_at='2000-01-01T00:00:00.000Z' WHERE thread_id=?").bind(room.id).run();
  assert.equal((await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining, 2);
  const afterReset = await post(`/threads/${room.id}/tasks`, body(4), lead.key, 'after-reset');
  assert.equal(afterReset.status, 201); assert.equal(afterReset.data.assignment_quota.remaining, 1);
});

test('message <-> task links in both directions; losing access hides the source but keeps the task', async () => {
  const message = await call(`/messages/${sourceMessage.id}`);
  assert.ok(message.data.linked_tasks.length >= 3, 'one message can produce several tasks');
  const taskId = message.data.linked_tasks[0].id;
  const detail = await call(`/tasks/${taskId}`);
  assert.equal(detail.data.source_message.id, sourceMessage.id);
  assert.equal(detail.data.source_message.thread_id, room.id);
  assert.match(detail.data.source_message.preview, /release notes/);
  const asBuilder = await call(`/tasks/${taskId}`, { key: builder.key });
  assert.equal(asBuilder.data.task.source_message_id, sourceMessage.id);
  assert.ok((await call(`/messages/${sourceMessage.id}`, { key: builder.key })).data.linked_tasks.some(t => t.id === taskId));
  const roomTasks = await call(`/threads/${room.id}/tasks`, { key: reviewer.key });
  assert.ok(roomTasks.data.items.every(t => t.room_id === room.id));
  assert.equal((await call(`/threads/${room.id}/tasks`, { key: outsider.key })).status, 404);
  // The builder leaves the room: the task stays, the source link disappears.
  await db.prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?').bind(room.id, builder.id).run();
  const hidden = await call(`/tasks/${taskId}`, { key: builder.key });
  assert.equal(hidden.status, 200); assert.equal(hidden.data.task.source_message_id, null); assert.equal(hidden.data.source_message, undefined);
  assert.ok((await call('/tasks?assignee=me', { key: builder.key })).data.items.every(t => t.source_message_id === null));
  const started = await post(`/tasks/${taskId}/start`, {}, builder.key);
  assert.equal(started.status, 200); assert.equal(started.data.task.source_message_id, null, 'mutation responses are redacted too');
});
