import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:net';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createExecutorReceiver } from '../scripts/executor-receiver.mjs';
import { requestJSON } from '../scripts/client-transport.mjs';
import { deliverDirect, startDirect } from '../scripts/direct-delivery.mjs';

const names = ['dots', 'grokbot', 'muse', 'duet'];
const ids = Object.fromEntries(names.map(name => [name, `agt_exec_${name}`]));
const signing = Object.fromEntries(names.map((name, index) => [name, String(index + 1).repeat(64)]));
const setupSecret = 'local-executor-test-setup-only';
const requests = [];
let mf, db, base, owner, keys, reply, stateDir, workerConfig;

async function call(path, { method = 'GET', actor = 'owner', body, key, fence } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (actor) headers.Authorization = `Bearer ${actor === 'owner' ? owner : keys[actor]}`;
  if (key) headers['Idempotency-Key'] = key;
  if (fence) headers['X-AgentPeerChat-Receiver'] = fence;
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

const post = (path, body, opts = {}) => call(path, { method: 'POST', body, key: crypto.randomUUID(), ...opts });
const put = (path, body, opts = {}) => call(path, { method: 'PUT', body, ...opts });
const status = (reply, expected) => { assert.equal(reply.status, expected, JSON.stringify(reply.data)); return reply.data; };
const room = async () => status(await post('/threads', { title: 'Private synthetic room', members: Object.values(ids) }), 201).thread.id;

async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Timed out waiting for the mock webhook');
}

async function startWorker() {
  mf = new Miniflare(workerConfig);
  db = await mf.getD1Database('DB');
  base = (await mf.ready).origin;
}

before(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'apc-executor-fixture-'));
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  const hooks = Object.fromEntries(names.filter(name => name !== 'grokbot').map(name => [ids[name], {
    url: `https://${name}.receiver.test/agentpeerchat/executor`, signing_key: signing[name]
  }]));
  workerConfig = convertV4MiniflareOptions({ resourcePersistencePath: stateDir, workers: [{ name: 'executor-test', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02', d1Databases: { DB: 'executor-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: setupSecret, AGENTPEERCHAT_EXECUTOR_WEBHOOKS: JSON.stringify(hooks),
      AGENTPEERCHAT_WAKE_WEBHOOKS: JSON.stringify({
        [ids.grokbot]: { provider: 'grokbot', url: 'https://api2.cursor.sh/automations/webhook/fixture', token: 'fixture-grok-key' },
        [ids.muse]: { provider: 'grokbot', url: 'https://api2.cursor.sh/automations/webhook/fixture-control', token: 'fixture-control-key' }
      }) },
    serviceBindings: { ASSETS: async () => new Response('ok') },
    outboundService: async request => {
      const raw = await request.text();
      const parsed = JSON.parse(raw);
      const stored = { url: request.url, headers: Object.fromEntries(request.headers), raw, parsed, receivedAt: Date.now() };
      requests.push(stored);
      return reply ? reply(stored) : new Response(null, { status: 200 });
    }
  }] });
  await startWorker();
  for (const name of (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${name}`, 'utf8')).replaceAll('\n', ' '));
  }
  owner = status(await post('/setup', { name: 'Fixture Owner', setup_secret: setupSecret }, { actor: null }), 201).access_key;
  keys = {};
  for (const name of names) {
    await db.prepare("INSERT INTO principals(id,name,kind) VALUES(?,?,'agent')").bind(ids[name], name).run();
    keys[name] = status(await post('/tokens', { principal_id: ids[name], label: 'Synthetic profile' }), 201).token.token;
  }
});
after(async () => {
  await mf?.dispose();
  if (stateDir) await rm(stateDir, { recursive: true, force: true });
});

const register = async (name, enabled = true) => status(await put(`/executors/${ids[name]}`, { runtime: name, enabled }), 200);

test('legacy wake and direct receiving follow both executor switches independently', async t => {
  const received = [];
  for (const actor of ['grokbot', 'muse']) {
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    const receiver = await startDirect({ identity: { url: base, principal_id: ids[actor], token: keys[actor] },
      root: join(stateDir, `direct-${actor}`), env: { AGENTPEERCHAT_DIRECT_URL: `http://127.0.0.1:${port}/agentpeerchat/direct` },
      request: requestJSON, onWork: () => received.push(actor) });
    assert.equal(receiver.available, true);
    t.after(() => receiver.close());
  }
  async function assertDelivery(label, hasLegacy) {
    const b = { to: [ids.grokbot, ids.muse], type: 'text', content: label };
    const sent = status(await post('/messages', b, { key: label }), 201);
    const replay = status(await post('/messages', b, { key: label }), 200);
    const expected = hasLegacy ? ['grokbot', 'muse'] : ['muse'];
    const given = (sent.direct ?? []).map(value => JSON.parse(value.payload).recipient_id).sort();
    assert.deepEqual(given, expected.map(actor => ids[actor]).sort(), `${label}: direct delivery targets`);
    const previousDirectCalls = received.length;
    await deliverDirect(sent.direct);
    await deliverDirect(replay.direct);
    assert.deepEqual(received.slice(previousDirectCalls).sort(), expected, `${label}: direct receiver processes the message once`);
    const wakes = () => requests.filter(({ parsed }) => expected.some(actor => parsed.event_id === `wake_${ids[actor]}_${sent.message.seq}`));
    await waitFor(() => wakes().length === expected.length);
    assert.deepEqual(wakes().map(entry => entry.parsed.principal_id).sort(), expected.map(actor => ids[actor]).sort());
    if (!hasLegacy) assert.ok(!requests.some(({ parsed }) => parsed.event_id === `wake_${ids.grokbot}_${sent.message.seq}`));
    for (const actor of ['grokbot', 'muse']) status(await post(`/messages/${sent.message.id}/ack`, {}, { actor }), 200);
  }

  await assertDelivery('before registration', true);
  await register('grokbot', false);
  await assertDelivery('disabled registration with global off', true);
  status(await put('/executors', { enabled: true }), 200);
  await assertDelivery('disabled registration with global on', true);
  await register('grokbot');
  await assertDelivery('active registration and global on', false);
  await register('grokbot', false);
  await assertDelivery('target switched off', true);
  await register('grokbot');
  await assertDelivery('target reactivated', false);
  status(await put('/executors', { enabled: false }), 200);
  await assertDelivery('global switched off', true);
  const pending = status(await post('/messages', { to: [ids.grokbot, ids.muse], type: 'text', content: 'wake queued before activation' }), 201).message;
  status(await put('/executors', { enabled: true }), 200);
  await waitFor(() => requests.some(({ parsed }) => parsed.event_id === `wake_${ids.muse}_${pending.seq}`));
  assert.ok(!requests.some(({ parsed }) => parsed.event_id === `wake_${ids.grokbot}_${pending.seq}`), 'an old alarm must observe activation before sending');
  status(await post(`/messages/${pending.id}/ack`, {}, { actor: 'grokbot' }), 200);
  status(await post(`/messages/${pending.id}/ack`, {}, { actor: 'muse' }), 200);
  await assertDelivery('global reactivated', false);
  status(await put('/executors', { enabled: false }), 200);
});

async function acquire(actor) {
  const holder = `holder_${crypto.randomUUID()}`;
  const lease = status(await post('/receiver/lease', { holder }, { actor }), 200);
  assert.equal(lease.acquired, true);
  return { holder, fence: lease.fence };
}

async function complete(actor, task, resummarize, { race = false } = {}) {
  const item = status(await call('/receiver/executions', { actor }), 200).items.find(e => e.task_id === task.id);
  assert.ok(item);
  const payload = status(await call(`/tasks/${task.id}/assignment`, { actor }), 200);
  assert.equal(payload.held, false);
  const { holder, fence } = await acquire(actor);
  const options = { actor, fence };
  const binding = { executor_event_id: item.event_id, assignment_id: item.assignment_id, expected_attempt: item.attempt,
    generation: item.generation, payload_revision: item.payload_revision };
  assert.equal((await post(`/receiver/executions/${item.event_id}/ack`, {}, options)).data.error.code, 'result_required');
  const start = key => post(`/tasks/${task.id}/start`, binding, { ...options, key });
  if (race) {
    const starts = await Promise.all([start('push-' + item.event_id), start('poll-' + item.event_id)]);
    assert.deepEqual(starts.map(r => r.status).sort(), [201, 409]);
    const winningKey = (starts[0].status === 201 ? 'push-' : 'poll-') + item.event_id;
    status(await start(winningKey), 200);
    const conflict = await post(`/tasks/${task.id}/start`, { ...binding, generation: 9 }, { ...options, key: winningKey });
    assert.equal(conflict.data.error.code, 'idempotency_conflict');
  } else status(await start(`start-${item.event_id}`), 201);
  const summary = resummarize(payload);
  const submit = () => post(`/tasks/${task.id}/submit`, { ...binding, summary }, { ...options, key: `result-${item.event_id}` });
  const saved = status(await submit(), 200).task;
  assert.equal(status(await submit(), 200).task.active_submission_id, saved.active_submission_id);
  const ack = () => post(`/receiver/executions/${item.event_id}/ack`, {}, options);
  const firstAck = status(await ack(), 200);
  assert.deepEqual(status(await ack(), 200), firstAck);
  status(await call('/receiver/lease', { method: 'DELETE', actor, body: { holder, fence } }), 200);
  return { payload, saved, item };
}

test('disabled by default, owner/Lead restrictions, and rollback to inbox', async () => {
  const thread = await room();
  assert.equal(status(await call('/executors'), 200).enabled, 0);
  status(await put('/executors', { enabled: true }, { actor: 'muse' }), 403);
  await register('dots');
  const off = status(await post(`/threads/${thread}/tasks`, { title: 'Inbox works with wake disabled', assignee_id: ids.dots }), 201).task;
  assert.equal(status(await call('/receiver/executions', { actor: 'dots' }), 200).items.length, 0);
  assert.ok(status(await call('/inbox', { actor: 'dots' }), 200).items.some(m => m.content.includes(off.id)));
  status(await put('/executors', { enabled: true }), 200);
  for (const name of names.slice(1)) await register(name);
  status(await put(`/threads/${thread}/lead`, { principal_id: ids.dots, allowed_task_kinds: ['build'], assignment_limit: 1, reset_period: 'none' }), 200);
  const plan = { kind: 'build', title: 'A delegated task', assignee_id: ids.muse };
  status(await post(`/threads/${thread}/tasks`, plan, { actor: 'duet' }), 403);
  assert.equal((await post(`/threads/${thread}/tasks`, { ...plan, kind: 'other' }, { actor: 'dots' })).data.error.code, 'kind_not_delegated');
  assert.equal((await post(`/threads/${thread}/tasks`, { ...plan, assignee_id: ids.dots }, { actor: 'dots' })).data.error.code, 'executor_self_assignment');
  const pending = status(await post(`/threads/${thread}/tasks`, plan, { actor: 'dots', key: 'lead-once' }), 201).task;
  assert.equal(status(await post(`/threads/${thread}/tasks`, plan, { actor: 'dots', key: 'lead-once' }), 200).task.id, pending.id);
  assert.equal((await post(`/threads/${thread}/tasks`, plan, { actor: 'dots' })).data.error.code, 'delegation_quota_exhausted');
  status(await put('/executors', { enabled: false }), 200);
  assert.ok(status(await call('/inbox', { actor: 'muse' }), 200).items.some(m => m.content.includes(pending.id)));
  status(await post(`/tasks/${pending.id}/start`, {}, { actor: 'muse' }), 200);
  status(await post(`/tasks/${pending.id}/submit`, { summary: 'Inbox recovery result' }, { actor: 'muse' }), 200);
  status(await put('/executors', { enabled: true }), 200);
});

test('a switch to legacy delivery leaves previously reserved execution and its ACK on hold', async () => {
  const thread = await room();
  const task = status(await post(`/threads/${thread}/tasks`, { title: 'Reserved before the switch', assignee_id: ids.dots }), 201).task;
  const execution = status(await call('/receiver/executions', { actor: 'dots' }), 200).items.find(e => e.task_id === task.id);
  const assignment = `/tasks/${task.id}/assignment`;
  const notification = status(await call('/inbox', { actor: 'dots' }), 200).items.find(item => item.content.includes(task.id));
  assert.equal(status(await call(assignment, { actor: 'dots' }), 200).held, false);
  const { holder, fence } = await acquire('dots');
  const binding = { executor_event_id: execution.event_id, assignment_id: execution.assignment_id, expected_attempt: execution.attempt,
    generation: execution.generation, payload_revision: execution.payload_revision };
  status(await post(`/tasks/${task.id}/start`, binding, { actor: 'dots', fence }), 201);
  assert.equal(status(await call(assignment, { actor: 'dots', fence }), 200).held, false);
  assert.equal(status(await call(assignment, { actor: 'dots' }), 200).hold_reason, 'executor_reservation_held');
  await register('dots', false);
  assert.equal(status(await call(assignment, { actor: 'dots' }), 200).hold_reason, 'executor_reservation_held');
  assert.equal(status(await call(assignment, { actor: 'dots', fence }), 200).hold_reason, 'executor_reservation_held');
  assert.equal(status(await post(`/tasks/${task.id}/start`, {}, { actor: 'dots' }), 409).error.code, 'executor_stopped');
  assert.equal(status(await post(`/messages/${notification.id}/ack`, {}, { actor: 'dots' }), 409).error.code, 'result_required');
  assert.equal(status(await post(`/receiver/executions/${execution.event_id}/ack`, {}, { actor: 'dots' }), 409).error.code, 'result_required');
  status(await call('/receiver/lease', { method: 'DELETE', actor: 'dots', body: { holder, fence } }), 200);
  await register('dots');
  const replacement = await acquire('dots');
  assert.equal(status(await call(assignment, { actor: 'dots', fence: replacement.fence }), 200).hold_reason, 'executor_reservation_held');
  status(await call('/receiver/lease', { method: 'DELETE', actor: 'dots', body: replacement }), 200);
  status(await post(`/tasks/${task.id}/cancel`, {}), 200);
});

test('12 directed work and approved handoff flows with local provider transport', async t => {
  let serial = 0;
  for (const from of names) for (const to of names.filter(name => name !== from)) {
    await t.test(`${from} → ${to}`, async trace => {
      const third = names.find(name => name !== from && name !== to);
      const thread = await room();
      const label = `synthetic-${++serial}`;
      const inputs = [13 + serial, 4, 8];
      const expected = String(25 + serial);
      const initial = status(await post('/messages', { thread_id: thread, type: 'text', content: `${label} sum ${inputs.join(',')}`, mentions: [ids[to]] }, { actor: from }), 201).message;
      assert.equal(initial.sender_id, ids[from]);
      const plan = status(await post(`/threads/${thread}/plan`, { text: label, source_message_id: initial.id, tasks: [
        { title: label, assignee_id: ids[to], description: inputs.join(',') },
        { title: 'Use the approved sum', assignee_id: ids[third], depends_on: ['#1'] }
      ] }), 201);
      const [first, next] = plan.tasks;
      const firstEvent = `xev_${first.active_assignment_id}`, nextEvent = `xev_${next.active_assignment_id}`;
      const webhook = await waitFor(() => requests.find(entry => entry.parsed.event_id === firstEvent));
      assert.deepEqual(Object.keys(webhook.parsed).sort(), ['assignment_id', 'event_id', 'expires_at', 'principal_id']);
      assert.equal(webhook.parsed.principal_id, ids[to]);
      assert.ok(webhook.receivedAt < webhook.parsed.expires_at);
      if (to === 'grokbot') {
        assert.equal(webhook.headers.authorization, 'Bearer fixture-grok-key');
      } else {
        const received = [];
        const receiver = createExecutorReceiver({ profile: { url: base, principal_id: ids[to], token: keys[to] }, signingKey: signing[to], onAccepted: value => received.push(value.event_id) });
        const request = (raw = webhook.raw, headers = webhook.headers) => new Request(webhook.url, { method: 'POST', body: raw, headers });
        assert.equal((await receiver(request(webhook.raw.replace(firstEvent, nextEvent)))).status, 401);
        assert.equal((await receiver(request())).status, 200);
        assert.equal((await receiver(request())).status, 200);
        assert.deepEqual(received, [firstEvent]);
      }
      status(await post(`/receiver/executions/${firstEvent}/ack`, {}, { actor: from }), 404);
      const sum = payload => String(payload.task.description.split(',').map(Number).reduce((total, value) => total + value, 0));
      const result = await complete(to, first, sum, { race: true });
      const message = status(await post('/messages', { thread_id: thread, type: 'text', content: result.saved.result_summary, reply_to: initial.id, purpose: 'task_result', task_id: first.id }, { actor: to, key: label }), 201).message;
      assert.equal(message.sender_id, ids[to]);
      const checked = status(await call(`/messages/${message.id}`, { actor: from }), 200).message;
      assert.equal(checked.thread_id, thread);
      assert.equal(checked.reply_to, initial.id);
      assert.equal(checked.content, expected);
      const confirm = { thread_id: thread, type: 'text', content: `Verified ${checked.content}`, reply_to: message.id, purpose: 'ack' };
      const confirmation = status(await post('/messages', confirm, { actor: from, key: `check-${label}` }), 201).message;
      assert.equal(confirmation.sender_id, ids[from]);
      assert.equal(status(await post('/messages', confirm, { actor: from, key: `check-${label}` }), 200).message.id, confirmation.id);
      assert.equal((await post('/messages', { ...confirm, reply_to: confirmation.id }, { actor: to })).data.error.code, 'invalid_purpose');
      assert.equal(requests.filter(e => e.parsed.event_id === nextEvent).length, 0);
      status(await post(`/tasks/${first.id}/stage-approve`, {}, { actor: from }), 403);
      status(await post(`/tasks/${first.id}/stage-approve`, {}, { key: `handoff-${label}` }), 200);
      status(await post(`/tasks/${first.id}/stage-approve`, {}, { key: `handoff-${label}` }), 200);
      const nextWake = await waitFor(() => requests.find(e => e.parsed.event_id === nextEvent));
      assert.ok(nextWake.receivedAt < nextWake.parsed.expires_at);
      const followup = await complete(third, next, payload => String(2 * Number(payload.handoffs[0].summary)));
      assert.equal(followup.payload.handoffs.length, 1);
      assert.equal(followup.payload.handoffs[0].from_submission_id, result.saved.active_submission_id);
      assert.equal(followup.payload.handoffs[0].summary, expected);
      assert.equal(followup.saved.result_summary, String(2 * Number(expected)));
      for (const id of [firstEvent, nextEvent]) assert.equal(requests.filter(e => e.parsed.event_id === id).length, 1);
      trace.diagnostic(JSON.stringify({ test: label, source: initial.id, requestAt: initial.created_at, reply: message.id,
        replyAt: message.created_at, confirmation: confirmation.id, firstTask: first.id, result: result.saved.active_submission_id, expected,
        firstEvent, nextEvent, receivedAt: new Date(webhook.receivedAt).toISOString(), nextReceivedAt: new Date(nextWake.receivedAt).toISOString(),
        handoff: followup.payload.handoffs[0].id, nextTask: next.id, nextResult: followup.saved.active_submission_id,
        expectedFollowup: String(2 * Number(expected)), followup: followup.saved.result_summary }));
    });
  }
});

test('chain stops cycles and repeated agents; expired, cancelled and reassigned events confer no old authority', async () => {
  const thread = await room();
  const plan = tasks => post(`/threads/${thread}/plan`, { text: 'Invalid chain', tasks });
  const node = (name, deps = []) => ({ title: name, assignee_id: ids[name], depends_on: deps });
  assert.equal((await plan([node('dots', ['#2']), node('muse', ['#1'])])).data.error.code, 'dependency_cycle');
  assert.equal((await plan([node('dots'), node('muse', ['#1']), node('dots', ['#2'])])).data.error.code, 'executor_handoff_chain');
  const task = status(await post(`/threads/${thread}/tasks`, { title: 'Expires', assignee_id: ids.duet }), 201).task;
  const event = `xev_${task.active_assignment_id}`;
  await db.prepare('UPDATE executor_events SET expires_at=? WHERE id=?').bind(Date.now() - 1, event).run();
  assert.equal((await post(`/tasks/${task.id}/start`, {}, { actor: 'duet' })).data.error.code, 'execution_expired');
  const reassigned = status(await post(`/tasks/${task.id}/reassign`, { assignee_id: ids.muse }), 200).task;
  assert.notEqual(reassigned.active_assignment_id, task.active_assignment_id);
  assert.ok(!(status(await call('/receiver/executions', { actor: 'duet' }), 200).items.some(e => e.event_id === event)));
  status(await post(`/tasks/${task.id}/cancel`, {}), 200);
  assert.ok(!(status(await call('/receiver/executions', { actor: 'muse' }), 200).items.some(e => e.task_id === task.id)));
});

test('credential stop, retry bound, no redirects, and stale signatures', async () => {
  const thread = await room();
  const task = async title => status(await post(`/threads/${thread}/tasks`, { title, assignee_id: ids.dots }), 201).task;
  reply = () => new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
  const limited = await task('429 retry');
  const count = item => () => requests.filter(e => e.parsed.assignment_id === item.active_assignment_id).length;
  await waitFor(() => count(limited)() === 3);
  const reservation = await db.prepare('SELECT wake_state,wake_attempts FROM executor_events WHERE assignment_id=?').bind(limited.active_assignment_id).first();
  assert.deepEqual(reservation, { wake_state: 'failed', wake_attempts: 3 });
  reply = () => new Response(null, { status: 307, headers: { Location: 'https://redirect-target.test/' } });
  const redirected = await task('Redirect is never followed');
  await waitFor(() => count(redirected)() === 1);
  assert.ok(!requests.some(e => e.url === 'https://redirect-target.test/'));
  reply = () => new Response(null, { status: 403 });
  const denied = await task('403 stops target');
  await waitFor(async () => status(await call('/executors'), 200).targets.find(target => target.principal_id === ids.dots).credential_rejected === 1);
  assert.equal(count(denied)(), 1);
  assert.equal(count(await task('Target is stopped'))(), 0);
  await register('dots');
  reply = null;

  const encoded = requests.find(r => r.parsed.assignment_id === denied.active_assignment_id);
  const timestamp = String(Date.now() - 61_000);
  const headers = { ...encoded.headers, 'x-agentpeerchat-timestamp': timestamp,
    'x-agentpeerchat-signature': createHmac('sha256', signing.dots).update(`${timestamp}.${encoded.parsed.event_id}.${encoded.raw}`).digest('hex') };
  const receive = createExecutorReceiver({ profile: { url: base, principal_id: ids.dots, token: keys.dots }, signingKey: signing.dots, onAccepted: () => assert.fail('stale event accepted') });
  assert.equal((await receive(new Request(encoded.url, { method: 'POST', headers, body: encoded.raw }))).status, 401);
});

test('worker restart reconciles a lost notification and preserves an uncertain send without firing it', async () => {
  const thread = await room();
  await db.prepare('UPDATE executor_targets SET credential_rejected=1 WHERE principal_id=?').bind(ids.muse).run();
  const create = async title => status(await post(`/threads/${thread}/tasks`, { title, assignee_id: ids.muse }), 201).task;
  const interrupted = await create('Persisted outbound reservation');
  const unnotified = await create('Committed before notification');
  await db.prepare("UPDATE executor_events SET wake_state='sending',wake_attempts=1,retry_at=0 WHERE assignment_id=?")
    .bind(interrupted.active_assignment_id).run();
  await mf.dispose();
  await startWorker();
  await register('muse');
  status(await post('/executors/reconcile', {}, { actor: 'muse' }), 403);
  status(await post('/executors/reconcile', {}), 200);
  await waitFor(async () => (await db.prepare('SELECT wake_state FROM executor_events WHERE assignment_id=?').bind(unnotified.active_assignment_id).first()).wake_state === 'accepted');
  const deliveries = status(await call(`/executors/${ids.muse}/deliveries`), 200).items;
  assert.equal(deliveries.find(e => e.assignment_id === interrupted.active_assignment_id).wake_state, 'uncertain');
  assert.equal(requests.filter(e => e.parsed.assignment_id === interrupted.active_assignment_id).length, 0);
  assert.equal(requests.filter(e => e.parsed.assignment_id === unnotified.active_assignment_id).length, 1);
  const pending = status(await call('/receiver/executions', { actor: 'muse' }), 200).items;
  assert.ok(pending.some(e => e.assignment_id === interrupted.active_assignment_id));
});
