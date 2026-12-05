import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

let mf, db, worker, ownerKey, ownerId, pm, builder, reviewer, unrelated;
const setup = 'tasks-fixture-setup-secret-with-32-bytes';
const origin = 'https://agentpeerchat.test';
const sqlite = process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite';
const env = () => ({ DB: db, SETUP_SECRET: setup, ASSETS: { fetch: async () => new Response('assets') } });
async function call(path, { method = 'GET', key = ownerKey, body, idempotency, cookie, headers = {} } = {}) {
  const response = await mf.dispatchFetch(`${origin}/api/v1${path}`, { method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}), ...(cookie ? { Cookie: cookie, Origin: origin } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: await response.json(), headers: response.headers };
}
const post = (path, body = {}, key = ownerKey, idempotency) => call(path, { method: 'POST', body, key, idempotency });
const taskInput = (patch = {}) => ({ title: 'Build the task board', description: 'Implement and verify the board.', assignee_id: builder.id, workspace: '/work/board', ...patch });
async function createTask(patch = {}, key = ownerKey) {
  const result = await post('/tasks', taskInput(patch), key);
  assert.equal(result.status, 201, JSON.stringify(result.data)); return result.data.task;
}
async function createGoal() { const result = await post('/goals', { text: 'Ship the board' }); assert.equal(result.status, 201, JSON.stringify(result.data)); return result.data.goal; }
const inbox = async agent => (await call('/inbox?limit=100', { key: agent.key })).data.items;
const messagesFor = async (agent, prefix) => (await inbox(agent)).filter(m => typeof m.content === 'string' && m.content.startsWith(prefix));
const show = async (task, key = ownerKey) => (await call(`/tasks/${task.id}`, { key })).data;
const act = (task, action, b = {}, key = builder.key, idem) => post(`/tasks/${task.id}/${action}`, b, key, idem);

before(async () => {
  const bundle = (await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
  worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'))).default;
  if (sqlite) {
    const { SQLiteDatabase } = await import('../server/sqlite.mjs'); db = new SQLiteDatabase(':memory:');
    mf = { dispatchFetch: (url, options) => worker.fetch(new Request(url, options), env()), dispose: async () => db.close() };
  } else {
    mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'tasks', modules: true, script: bundle, compatibilityDate: '2026-10-02', d1Databases: { DB: 'tasks-db' }, bindings: { SETUP_SECRET: setup }, serviceBindings: { ASSETS: async () => new Response('assets') } }] }));
    db = await mf.getD1Database('DB');
  }
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  const owner = await post('/setup', { name: 'Owner', setup_secret: setup }, null); ownerKey = owner.data.access_key; ownerId = owner.data.principal.id;
  const agents = [];
  for (const name of ['PM', 'Builder', 'Reviewer', 'Unrelated']) {
    const result = await post('/agents', { name }); agents.push({ id: result.data.principal.id, key: result.data.token.token });
  }
  [pm, builder, reviewer, unrelated] = agents;
  assert.equal((await post('/goals', { text: 'No PM yet' })).data.error.code, 'no_pm');
  assert.equal((await call('/task-settings', { method: 'PUT', body: { pm_id: pm.id } })).status, 200);
});
after(async () => { await mf?.dispose(); });

test('owner goal wakes PM; plan resolves refs atomically and releases dependencies after completion', async () => {
  const goal = await createGoal();
  const [goalMessage] = await messagesFor(pm, `[GOAL ${goal.id}]`);
  assert.equal(goalMessage.sender_id, ownerId);
  assert.equal(goal.thread_id, goalMessage.thread_id);
  const planned = await post(`/goals/${goal.id}/plan`, { tasks: [taskInput({ ref: '#1' }), taskInput({ ref: '#2', title: 'Publish results', assignee_id: reviewer.id, depends_on: ['#1'] })] }, pm.key);
  assert.equal(planned.status, 201, JSON.stringify(planned.data));
  const [first, second] = planned.data.tasks;
  assert.equal(planned.data.goal.status, 'active'); assert.equal(first.status, 'assigned'); assert.equal(second.status, 'waiting'); assert.deepEqual(second.depends_on, [first.id]);
  const assignment = (await messagesFor(builder, `[TASK ${first.id}]`))[0];
  assert.equal(assignment.sender_id, pm.id); assert.match(assignment.content, /workspace: \/work\/board\nreviewer: -\nRun: agentpeerchat tasks start/);
  assert.equal((await messagesFor(reviewer, `[TASK ${second.id}]`)).length, 0);
  assert.equal((await act(first, 'start')).data.task.status, 'in_progress');
  assert.equal((await act(first, 'report', { text: 'API implemented' })).data.task.last_report, 'API implemented');
  const done = await act(first, 'submit', { summary: 'Shipped', urls: ['https://example.com/pull/1'] }); assert.equal(done.data.task.status, 'done');
  assert.equal((await show(second)).task.status, 'assigned'); assert.equal((await messagesFor(reviewer, `[TASK ${second.id}]`)).length, 1);
  await act(second, 'start', {}, reviewer.key); await act(second, 'submit', { summary: 'Published' }, reviewer.key);
  assert.equal((await call(`/goals/${goal.id}`)).data.goal.status, 'done'); assert.equal((await messagesFor(pm, `[GOAL DONE ${goal.id}]`)).length, 1);
  const events = (await call('/task-events/unread')).data.items;
  assert.ok(events.some(e => e.goal_id === goal.id && e.kind === 'goal_planned')); assert.ok(events.some(e => e.goal_id === goal.id && e.kind === 'goal_done'));
});

test('invalid plans reject cycles, refs, cross-goal dependencies and unknown assignees without partial writes', async () => {
  const goal = await createGoal(); const other = await createTask();
  const plans = [
    [taskInput({ ref: '#1', depends_on: ['#2'] }), taskInput({ ref: '#2', depends_on: ['#1'] })],
    [taskInput({ depends_on: ['#99'] })], [taskInput({ assignee_id: 'agt_missing' })], [taskInput({ depends_on: [other.id] })],
    [taskInput({ ref: '#1' }), taskInput({ ref: '#1' })], Array.from({ length: 21 }, () => taskInput())
  ];
  for (const tasks of plans) {
    assert.equal((await post(`/goals/${goal.id}/plan`, { tasks }, pm.key)).status, 400);
    assert.equal((await call(`/goals/${goal.id}`)).data.tasks.length, 0);
    assert.equal((await call(`/goals/${goal.id}`)).data.goal.status, 'planning');
  }
});

test('a twenty-task plan stays atomic and can use forward refs while globally paused', async () => {
  await call('/task-settings', { method: 'PUT', body: { paused: true } });
  const goal = await createGoal();
  const tasks = Array.from({ length: 20 }, (_, i) => taskInput({ ref: `#${i + 1}`, depends_on: i === 19 ? [] : [`#${i + 2}`] }));
  const planned = await post(`/goals/${goal.id}/plan`, { tasks }, pm.key);
  assert.equal(planned.status, 201, JSON.stringify(planned.data)); assert.equal(planned.data.tasks.length, 20);
  assert.equal(planned.data.tasks.filter(t => t.status === 'waiting').length, 19);
  const ready = planned.data.tasks[19]; assert.equal(ready.status, 'assigned');
  assert.equal((await messagesFor(builder, `[TASK ${ready.id}]`)).length, 0);
  await call('/task-settings', { method: 'PUT', body: { paused: false } });
  assert.equal((await messagesFor(builder, `[TASK ${ready.id}]`)).length, 1);
  const extra = await createTask({ goal_id: goal.id, depends_on: ['#20'] }, pm.key);
  assert.deepEqual(extra.depends_on, [ready.id]); assert.equal(extra.status, 'waiting');
});

test('review request, changes loop and reviewer approval preserve versions and result artifacts', async () => {
  const task = await createTask({ reviewer_id: reviewer.id });
  assert.equal((await act(task, 'submit', { summary: 'Too early' })).status, 409);
  await act(task, 'start');
  const submitted = await act(task, 'submit', { summary: 'Please review', urls: ['branch/task-board'] });
  assert.equal(submitted.data.task.status, 'in_review');
  assert.equal((await messagesFor(reviewer, `[REVIEW ${task.id}]`)).length, 1);
  assert.equal((await act(task, 'review', { decision: 'approve' }, builder.key)).status, 403);
  const changed = await act(task, 'review', { decision: 'changes', note: 'Fix edge cases' }, reviewer.key);
  assert.equal(changed.data.task.status, 'in_progress'); assert.equal(changed.data.task.attempt, 2);
  assert.equal((await messagesFor(builder, `[CHANGES ${task.id}]`))[0].content, `[CHANGES ${task.id}] Fix edge cases`);
  await act(task, 'report', { text: 'Fixed edge cases' }); await act(task, 'submit', { summary: 'Fixed', urls: ['https://example.com/pr'] });
  const approved = await act(task, 'review', { decision: 'approve' }, reviewer.key);
  assert.equal(approved.data.task.status, 'done'); assert.equal(approved.data.task.version, 7); assert.deepEqual(approved.data.task.result_urls, ['https://example.com/pr']);
});

test('assignee failure notifies PM and leaves goal active for replanning', async () => {
  const goal = await createGoal(), task = await createTask({ goal_id: goal.id });
  await act(task, 'start'); const failed = await act(task, 'fail', { reason: 'Build cannot complete' });
  assert.equal(failed.data.task.status, 'failed'); assert.ok(failed.data.task.finished_at);
  assert.equal((await messagesFor(pm, `[FAILED ${task.id}]`))[0].content, `[FAILED ${task.id}] Build cannot complete`);
  assert.equal((await call(`/goals/${goal.id}`)).data.goal.status, 'active');
  assert.ok((await show(task)).events.some(e => e.kind === 'failed'));
});

test('block creates owner-only approval; browser approval resumes and rejection fails with PM notification', async () => {
  const task = await createTask();
  const blocked = await act(task, 'block', { category: 'deploy', reason: 'Deploy permission', detail: 'Production release' });
  assert.equal(blocked.data.task.status, 'awaiting_approval');
  const approval = (await show(task)).approvals[0]; assert.equal(approval.status, 'pending'); assert.equal(approval.detail, 'Production release');
  assert.equal((await post(`/approvals/${approval.id}/decision`, { decision: 'approve' }, builder.key)).data.error.code, 'owner_only');
  assert.equal((await call('/approvals', { key: builder.key })).status, 403);
  const browserSession = await call('/session', { method: 'POST', key: null, body: { access_key: ownerKey }, headers: { Origin: origin } });
  const approved = await call(`/approvals/${approval.id}/decision`, { method: 'POST', key: null, cookie: browserSession.headers.get('set-cookie'), body: { decision: 'approve', note: 'Go ahead', expected_version: blocked.data.task.version } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data)); assert.equal(approved.data.task.status, 'in_progress');
  assert.equal((await messagesFor(builder, `[APPROVED ${approval.id} ${task.id}]`))[0].sender_id, ownerId);
  await act(task, 'block', { category: 'help', reason: 'Need credentials' });
  const pending = (await show(task)).approvals.find(a => a.status === 'pending');
  const rejected = await post(`/approvals/${pending.id}/decision`, { decision: 'reject', note: 'Stop here' });
  assert.equal(rejected.data.task.status, 'failed'); assert.equal(rejected.data.task.result_summary, 'rejected: Stop here');
  assert.equal((await messagesFor(builder, `[REJECTED ${pending.id} ${task.id}]`)).length, 1);
  assert.equal((await messagesFor(pm, `[FAILED ${task.id}]`)).length, 1);
  assert.equal((await post(`/approvals/${pending.id}/decision`, { decision: 'approve' })).status, 409);
});

test('owner pause remembers status; resume rechecks dependencies; cancel closes pending approvals', async () => {
  const first = await createTask(), second = await createTask({ depends_on: [first.id] });
  const paused = await act(second, 'pause', {}, ownerKey); assert.equal(paused.data.task.prev_status, 'waiting');
  assert.equal((await act(second, 'start')).data.error.code, 'paused');
  await act(first, 'start'); await act(first, 'submit', { summary: 'Done' });
  assert.equal((await show(second)).task.status, 'paused');
  const resumed = await act(second, 'resume', {}, ownerKey); assert.equal(resumed.data.task.status, 'assigned'); assert.equal(resumed.data.task.prev_status, null);
  await act(second, 'start'); await act(second, 'pause', {}, ownerKey);
  assert.equal((await act(second, 'resume', {}, ownerKey)).data.task.status, 'in_progress');
  await act(second, 'block', { category: 'help', reason: 'Question' });
  assert.equal((await act(second, 'cancel', {}, builder.key)).status, 403);
  const cancelled = await act(second, 'cancel', {}, ownerKey); assert.equal(cancelled.data.task.status, 'cancelled');
  assert.equal((await show(second)).approvals[0].status, 'rejected'); assert.equal((await messagesFor(builder, `[CANCELLED ${second.id}]`)).length, 1);
});

test('owner can cancel a goal and its open tasks while completed tasks stay done', async () => {
  const goal = await createGoal(), first = await createTask({ goal_id: goal.id }), second = await createTask({ goal_id: goal.id });
  await act(first, 'start'); await act(first, 'submit', { summary: 'Done' });
  const response = await post(`/goals/${goal.id}/cancel`);
  assert.equal(response.data.goal.status, 'cancelled'); assert.equal((await show(first)).task.status, 'done'); assert.equal((await show(second)).task.status, 'cancelled');
  assert.equal((await post(`/goals/${goal.id}/plan`, { tasks: [taskInput()] }, pm.key)).status, 409);
});

test('global pause suppresses assignment mail, blocks starts and sends deferred assignments on unpause', async () => {
  assert.equal((await call('/task-settings', { method: 'PUT', body: { paused: true } })).status, 200);
  const task = await createTask(); assert.equal(task.status, 'assigned'); assert.equal((await messagesFor(builder, `[TASK ${task.id}]`)).length, 0);
  assert.equal((await act(task, 'start')).data.error.code, 'paused');
  await call('/task-settings', { method: 'PUT', body: { paused: false } });
  assert.equal((await messagesFor(builder, `[TASK ${task.id}]`)).length, 1);
  assert.equal((await act(task, 'start')).status, 200);
  assert.equal((await call('/task-settings', { method: 'PUT', key: builder.key, body: { paused: true } })).status, 403);
  assert.equal((await call('/task-settings', { key: builder.key })).data.pm_id, pm.id);
});

test('daily cap returns 429 atomically and concurrent starts cannot exceed it', async () => {
  const principalUsage = (await db.prepare('SELECT started_count FROM task_daily_usage WHERE utc_date=? AND principal_id=?').bind(new Date().toISOString().slice(0, 10), builder.id).first())?.started_count ?? 0;
  await call('/task-settings', { method: 'PUT', body: { daily_task_cap: principalUsage + 1 } });
  const first = await createTask(), second = await createTask();
  const results = await Promise.all([act(first, 'start'), act(second, 'start')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 429]); assert.equal(results.find(r => r.status === 429).data.error.code, 'daily_cap');
  const statuses = await Promise.all([show(first), show(second)]); assert.deepEqual(statuses.map(s => s.task.status).sort(), ['assigned', 'in_progress']);
  const failedIndex = results.findIndex(r => r.status === 429); assert.equal(statuses[failedIndex].task.version, 1); assert.equal(statuses[failedIndex].events.some(e => e.kind === 'started'), false);
  await call('/task-settings', { method: 'PUT', body: { daily_task_cap: 200 } });
});

test('idempotency replays original results across later changes and conflicts across bodies and endpoints', async () => {
  const response = await post('/tasks', taskInput(), ownerKey, 'create-same-task'); assert.equal(response.status, 201);
  const task = response.data.task; await act(task, 'start', {}, builder.key, 'start-same-task');
  const replay = await post('/tasks', taskInput(), ownerKey, 'create-same-task'); assert.equal(replay.status, 200); assert.deepEqual(replay.data, response.data);
  const startReplay = await act(task, 'start', {}, builder.key, 'start-same-task'); assert.equal(startReplay.status, 200); assert.equal(startReplay.data.task.version, 2);
  assert.equal((await post('/tasks', taskInput({ title: 'Other' }), ownerKey, 'create-same-task')).data.error.code, 'idempotency_conflict');
  assert.equal((await act(task, 'report', { text: 'Progress' }, builder.key, 'start-same-task')).data.error.code, 'idempotency_conflict');
  assert.equal((await messagesFor(builder, `[TASK ${task.id}]`)).length, 1);
  const concurrent = await Promise.all([1, 2].map(() => post('/tasks', taskInput({ title: 'Concurrent retry' }), ownerKey, 'concurrent-create')));
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 201]); assert.equal(concurrent[0].data.task.id, concurrent[1].data.task.id);
  assert.equal((await post('/tasks', taskInput(), ownerKey, 'x'.repeat(129))).status, 400);
});

test('version conflicts reject stale mutations and competing reports commit exactly once', async () => {
  const task = await createTask();
  assert.equal((await act(task, 'start', { expected_version: 99 })).data.error.code, 'version_conflict');
  await act(task, 'start', { expected_version: 1 });
  const results = await Promise.all(['First', 'Second'].map(text => act(task, 'report', { text, expected_version: 2 })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]); assert.equal(results.find(r => r.status === 409).data.error.code, 'version_conflict');
  assert.equal((await show(task)).task.version, 3); assert.equal((await show(task)).events.filter(e => e.kind === 'progress').length, 1);
});

test('agents see assigned, reviewed, created and PM goal tasks only', async () => {
  const goal = await createGoal(), task = await createTask({ goal_id: goal.id, reviewer_id: reviewer.id }, pm.key);
  assert.equal((await call(`/tasks/${task.id}`, { key: unrelated.key })).status, 404);
  assert.equal((await call(`/goals/${goal.id}`, { key: unrelated.key })).status, 404);
  assert.equal((await call('/tasks', { key: unrelated.key })).data.items.length, 0);
  for (const agent of [builder, reviewer, pm]) assert.equal((await call(`/tasks/${task.id}`, { key: agent.key })).status, 200);
  const hidden = await createTask({ goal_id: goal.id, assignee_id: unrelated.id }, pm.key);
  assert.deepEqual((await call(`/goals/${goal.id}`, { key: builder.key })).data.tasks.map(t => t.id), [task.id]);
  assert.equal((await call(`/goals/${goal.id}`, { key: pm.key })).data.tasks.length, 2);
  assert.equal((await post('/tasks', taskInput(), unrelated.key)).status, 403);
  assert.equal((await act(hidden, 'reassign', { assignee_id: builder.id }, unrelated.key)).status, 403);
});

test('PM reassign resets failed tasks and wakes the new assignee', async () => {
  const task = await createTask({}, pm.key); await act(task, 'start'); await act(task, 'fail', { reason: 'Unavailable' });
  const result = await act(task, 'reassign', { assignee_id: reviewer.id }, pm.key);
  assert.equal(result.status, 200); assert.equal(result.data.task.status, 'assigned'); assert.equal(result.data.task.assignee_id, reviewer.id); assert.equal(result.data.task.attempt, 1); assert.equal(result.data.task.started_at, null); assert.equal(result.data.task.version, 4);
  assert.equal((await messagesFor(reviewer, `[TASK ${task.id}]`)).length, 1);
});

test('owner unread feed is bounded, ordered, and can be marked read', async () => {
  const feed = await call('/task-events/unread'); assert.ok(feed.data.items.length <= 100);
  const seqs = feed.data.items.map(e => e.seq); assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  const last = seqs.at(-1); assert.equal((await post('/task-events/read', { up_to_seq: last })).status, 200);
  assert.ok((await call('/task-events/unread')).data.items.every(e => e.seq > last));
  assert.equal((await call('/task-events/unread', { key: builder.key })).status, 403);
});

test('schedules create goals once per due interval, skip disabled schedules and support updates/deletion', async () => {
  const dueAt = new Date(Date.now() - 60_000).toISOString();
  const response = await post('/goal-schedules', { text: 'Scheduled goal', every_hours: 2, first_run_at: dueAt }); assert.equal(response.status, 201);
  const schedule = response.data.schedule;
  const disabled = (await post('/goal-schedules', { text: 'Disabled goal', every_hours: 1, first_run_at: dueAt })).data.schedule;
  await call(`/goal-schedules/${disabled.id}`, { method: 'PATCH', body: { enabled: false, text: 'Still disabled' } });
  const time = Date.now();
  await Promise.all([1, 2].map(() => worker.scheduled({ scheduledTime: time }, env(), { waitUntil: () => {} })));
  const goals = (await call('/goals')).data.items; const scheduled = goals.filter(g => g.text === 'Scheduled goal'); assert.equal(scheduled.length, 1); assert.equal(goals.some(g => g.text === 'Still disabled'), false);
  assert.equal((await messagesFor(pm, `[GOAL ${scheduled[0].id}]`)).length, 1);
  const updated = (await call('/goal-schedules')).data.items.find(s => s.id === schedule.id); assert.ok(Date.parse(updated.next_run_at) > time);
  await worker.scheduled({ scheduledTime: time }, env(), { waitUntil: () => {} }); assert.equal((await call('/goals')).data.items.filter(g => g.text === 'Scheduled goal').length, 1);
  assert.equal((await call(`/goal-schedules/${schedule.id}`, { method: 'PATCH', body: { every_hours: 0 } })).status, 400);
  assert.equal((await post('/goal-schedules', { text: 'Invalid calendar', every_hours: 1, first_run_at: '2026-02-30T00:00:00Z' })).status, 400);
  assert.equal((await call('/goal-schedules', { key: builder.key })).status, 403);
  assert.equal((await call(`/goal-schedules/${schedule.id}`, { method: 'DELETE' })).data.ok, true);
});

test('owner push carries task and goal links, progress is throttled, and review pushes require the owner reviewer', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const point = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)), auth = crypto.getRandomValues(new Uint8Array(16));
  const browserSession = await call('/session', { method: 'POST', key: null, body: { access_key: ownerKey }, headers: { Origin: origin } });
  const subscribed = await call('/push/subscriptions', { method: 'POST', key: null, cookie: browserSession.headers.get('set-cookie'), body: {
    endpoint: 'https://fcm.googleapis.com/fcm/send/task-owner', keys: { p256dh: Buffer.from(point).toString('base64url'), auth: Buffer.from(auth).toString('base64url') }
  } });
  assert.equal(subscribed.status, 201);
  const pushes = [], originalFetch = globalThis.fetch;
  async function decode(bytes) {
    const serverPoint = bytes.slice(21, 21 + bytes[20]);
    const serverKey = await crypto.subtle.importKey('raw', serverPoint, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: serverKey }, pair.privateKey, 256);
    const hkdf = async (ikm, salt, info, bits) => crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bits);
    const ikm = await hkdf(shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), point, serverPoint]), 256);
    const cek = await hkdf(ikm, bytes.slice(0, 16), Buffer.from('Content-Encoding: aes128gcm\0'), 128);
    const iv = await hkdf(ikm, bytes.slice(0, 16), Buffer.from('Content-Encoding: nonce\0'), 96);
    const plaintext = Buffer.from(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), bytes.slice(21 + bytes[20])));
    let marker = plaintext.length - 1; while (plaintext[marker] === 0) marker--;
    assert.equal(plaintext[marker], 2); return JSON.parse(plaintext.subarray(0, marker).toString());
  }
  globalThis.fetch = async (url, options) => {
    if (String(url) !== 'https://fcm.googleapis.com/fcm/send/task-owner') return originalFetch(url, options);
    pushes.push(await decode(new Uint8Array(options.body))); return new Response('', { status: 201 });
  };
  async function local(path, body, key = ownerKey, method = 'POST') {
    const response = await worker.fetch(new Request(`${origin}/api/v1${path}`, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env());
    const data = await response.json(); assert.ok(response.status < 300, JSON.stringify(data)); return data;
  }
  try {
    const goal = (await local('/goals', { text: 'Owner push goal' })).goal;
    const task = (await local('/tasks', taskInput({ goal_id: goal.id, reviewer_id: ownerId }))).task;
    await local(`/tasks/${task.id}/start`, {}, builder.key);
    await local(`/tasks/${task.id}/report`, { text: 'First update' }, builder.key);
    await local(`/tasks/${task.id}/report`, { text: 'Second update' }, builder.key);
    assert.equal(pushes.filter(p => p.title?.startsWith('진행')).length, 1);
    assert.equal((await show(task)).events.filter(e => e.kind === 'progress').length, 2);
    await local(`/tasks/${task.id}/submit`, { summary: 'Ready' }, builder.key);
    assert.equal(pushes.filter(p => p.title?.startsWith('검토 요청')).length, 1);
    const ordinaryMessage = pushes.find(p => p.thread_id && !p.title); assert.ok(ordinaryMessage); assert.equal(ordinaryMessage.url, undefined);
    await local(`/tasks/${task.id}/review`, { decision: 'approve' });
    assert.ok(pushes.some(p => p.title?.startsWith('계획됨') && p.url === `${origin}/#goal=${goal.id}`));
    assert.ok(pushes.some(p => p.title?.startsWith('완료') && p.url === `${origin}/#task=${task.id}`));
    assert.ok(pushes.some(p => p.title?.startsWith('목표 완료') && p.url === `${origin}/#goal=${goal.id}`));
    const peerReview = (await local('/tasks', taskInput({ reviewer_id: reviewer.id }))).task;
    await local(`/tasks/${peerReview.id}/start`, {}, builder.key); await local(`/tasks/${peerReview.id}/submit`, { summary: 'For peer' }, builder.key);
    assert.equal(pushes.filter(p => p.title?.startsWith('검토 요청')).length, 1);
    const blocked = (await local('/tasks', taskInput())).task;
    await local(`/tasks/${blocked.id}/block`, { category: 'cost', reason: 'Owner must approve purchase' }, builder.key);
    assert.ok(pushes.some(p => p.title?.startsWith('승인 필요') && p.url === `${origin}/#task=${blocked.id}`));
    const failed = (await local('/tasks', taskInput())).task;
    await local(`/tasks/${failed.id}/start`, {}, builder.key); await local(`/tasks/${failed.id}/fail`, { reason: 'Cannot finish' }, builder.key);
    assert.ok(pushes.some(p => p.title?.startsWith('실패') && p.url === `${origin}/#task=${failed.id}`));
  } finally {
    globalThis.fetch = originalFetch;
    await call('/push/subscriptions', { method: 'DELETE', key: null, cookie: browserSession.headers.get('set-cookie'), body: { endpoint: 'https://fcm.googleapis.com/fcm/send/task-owner' } });
  }
});
