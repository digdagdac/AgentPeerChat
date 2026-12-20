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
import { SQLiteDatabase } from '../server/sqlite.mjs';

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
const optIn = async (thread, name, enabled = true) => status(await put(`/executors/rooms/${thread}/${ids[name]}`, { enabled }), 200);
async function room(targets = names, members = Object.values(ids)) {
  const thread = status(await post('/threads', { title: 'Private synthetic room', members }), 201).thread.id;
  for (const target of targets) await optIn(thread, target);
  return thread;
}

async function waitFor(predicate, timeout = 12_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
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
  const hubFlags = JSON.parse((await readFile('wrangler.jsonc', 'utf8')).replace(/^\s*\/\/.*$/gm, '')).compatibility_flags ?? [];
  workerConfig = convertV4MiniflareOptions({ resourcePersistencePath: stateDir, workers: [{ name: 'executor-test', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02', compatibilityFlags: hubFlags, d1Databases: { DB: 'executor-db' },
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

test('legacy wake and direct receiving survive executor adapter and global switches', async t => {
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
  async function assertDelivery(label) {
    const b = { to: [ids.grokbot, ids.muse], type: 'text', content: label };
    const sent = status(await post('/messages', b, { key: label }), 201);
    const replay = status(await post('/messages', b, { key: label }), 200);
    const expected = ['grokbot', 'muse'];
    const given = (sent.direct ?? []).map(value => JSON.parse(value.payload).recipient_id).sort();
    assert.deepEqual(given, expected.map(actor => ids[actor]).sort(), `${label}: direct delivery targets`);
    const previousDirectCalls = received.length;
    await deliverDirect(sent.direct);
    await deliverDirect(replay.direct);
    assert.deepEqual(received.slice(previousDirectCalls).sort(), expected, `${label}: direct receiver processes the message once`);
    const wakes = () => requests.filter(({ parsed }) => expected.some(actor => parsed.event_id === `wake_${ids[actor]}_${sent.message.seq}`));
    await waitFor(() => wakes().length === expected.length);
    assert.deepEqual(wakes().map(entry => entry.parsed.principal_id).sort(), expected.map(actor => ids[actor]).sort());
    for (const actor of ['grokbot', 'muse']) status(await post(`/messages/${sent.message.id}/ack`, {}, { actor }), 200);
  }

  await assertDelivery('before registration');
  await register('grokbot', false);
  await assertDelivery('disabled registration with global off');
  status(await put('/executors', { enabled: true }), 200);
  await assertDelivery('disabled registration with global on');
  await register('grokbot');
  await assertDelivery('active registration and global on');
  await register('grokbot', false);
  await assertDelivery('target switched off');
  await register('grokbot');
  await assertDelivery('target reactivated');
  status(await put('/executors', { enabled: false }), 200);
  await assertDelivery('global switched off');
  const pending = status(await post('/messages', { to: [ids.grokbot, ids.muse], type: 'text', content: 'wake queued before activation' }), 201).message;
  status(await put('/executors', { enabled: true }), 200);
  await waitFor(() => ['grokbot', 'muse'].every(actor => requests.some(({ parsed }) => parsed.event_id === `wake_${ids[actor]}_${pending.seq}`)));
  status(await post(`/messages/${pending.id}/ack`, {}, { actor: 'grokbot' }), 200);
  status(await post(`/messages/${pending.id}/ack`, {}, { actor: 'muse' }), 200);
  await assertDelivery('global reactivated');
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
  await db.prepare('UPDATE executor_targets SET credential_rejected=1 WHERE principal_id=?').bind(ids.muse).run();
  const pending = status(await post(`/threads/${thread}/tasks`, plan, { actor: 'dots', key: 'lead-once' }), 201).task;
  assert.equal(status(await post(`/threads/${thread}/tasks`, plan, { actor: 'dots', key: 'lead-once' }), 200).task.id, pending.id);
  assert.equal((await post(`/threads/${thread}/tasks`, plan, { actor: 'dots' })).data.error.code, 'delegation_quota_exhausted');
  status(await put('/executors', { enabled: false }), 200);
  assert.ok(status(await call('/inbox', { actor: 'muse' }), 200).items.some(m => m.content.includes(pending.id)));
  status(await post(`/tasks/${pending.id}/start`, {}, { actor: 'muse' }), 200);
  status(await post(`/tasks/${pending.id}/submit`, { summary: 'Inbox recovery result' }, { actor: 'muse' }), 200);
  await register('muse');
  status(await put('/executors', { enabled: true }), 200);
});

test('a switch to legacy delivery leaves previously reserved execution and its ACK on hold', async () => {
  const thread = await room();
  const task = status(await post(`/threads/${thread}/tasks`, { title: 'Reserved before the switch', assignee_id: ids.dots }), 201).task;
  const execution = status(await call('/receiver/executions', { actor: 'dots' }), 200).items.find(e => e.task_id === task.id);
  const assignment = `/tasks/${task.id}/assignment`;
  const notification = status(await call(`/agents/${ids.dots}/mailbox`), 200).items.find(item => item.content.includes(task.id));
  assert.ok(notification);
  assert.ok(!status(await call('/inbox', { actor: 'dots' }), 200).items.some(item => item.id === notification.id));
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
  assert.equal(status(await post(`/tasks/${task.id}/submit`, { ...binding, summary: 'Late result' }, { actor: 'dots', fence }), 409).error.code, 'executor_stopped');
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
  for (const name of names) await register(name);
  status(await put('/executors', { enabled: true }), 200);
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
      const conversation = await waitFor(() => requests.find(e => e.parsed.message_id === initial.id));
      assert.deepEqual(conversation.parsed, { message_id: initial.id, thread_id: thread });
      if (to === 'grokbot') {
        assert.equal(conversation.headers.authorization, 'Bearer fixture-grok-key');
        status(await post(`/receiver/conversations/${initial.id}/observe`, conversation.parsed, { actor: to }), 201);
      } else {
        const received = [];
        const receiver = createExecutorReceiver({ profile: { url: base, principal_id: ids[to], token: keys[to] },
          signingKey: signing[to], onAccepted: value => received.push(value) });
        assert.equal((await receiver(new Request(conversation.url, { method: 'POST', body: conversation.raw, headers: conversation.headers }))).status, 200);
        assert.deepEqual(received, [conversation.parsed]);
      }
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
      status(await post(`/messages/${initial.id}/ack`, {}, { actor: to }), 200);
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
  const provider = options => request => new Response(null, request.url.startsWith('https://dots.receiver.test/') ? options : { status: 200 });
  reply = provider({ status: 429, headers: { 'Retry-After': '1' } });
  const limited = await task('429 retry');
  const count = item => () => requests.filter(e => e.parsed.assignment_id === item.active_assignment_id).length;
  await waitFor(() => count(limited)() === 3);
  const reservation = await db.prepare('SELECT wake_state,wake_attempts FROM executor_events WHERE assignment_id=?').bind(limited.active_assignment_id).first();
  assert.deepEqual(reservation, { wake_state: 'failed', wake_attempts: 3 });
  reply = provider({ status: 307, headers: { Location: 'https://redirect-target.test/' } });
  const redirected = await task('Redirect is never followed');
  await waitFor(() => count(redirected)() === 1);
  assert.ok(!requests.some(e => e.url === 'https://redirect-target.test/'));
  reply = provider({ status: 403 });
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
  await register('muse');
  status(await put('/executors', { enabled: true }), 200);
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

test('the same Agent receives scoped assignments and mentions beside legacy Routine, direct, WebSocket and polling', async t => {
  await register('grokbot');
  status(await put('/executors', { enabled: true }), 200);
  const pilot = await room(['grokbot']);
  const other = await room([]);
  assert.deepEqual((await db.prepare('SELECT workroom_mode FROM threads WHERE id IN (?,?)').bind(pilot, other).all()).results,
    [{ workroom_mode: 0 }, { workroom_mode: 0 }]);
  const agent = 'grokbot';
  const direct = { endpoint: 'https://direct.fixture.test/agentpeerchat/direct', signing_key: signing[agent] };
  status(await post('/receiver/direct', direct, { actor: agent }), 200);
  const ticket = status(await post('/realtime/ticket', undefined, { actor: agent }), 201).ticket;
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/api/v1/events', ['apc-v1', 'ticket.' + ticket]);
  t.after(() => socket.close());
  const stream = [];
  socket.addEventListener('message', e => stream.push(JSON.parse(e.data).type));
  await waitFor(() => stream.includes('ready'));

  const talk = (thread, key) => post('/messages', { thread_id: thread, type: 'text', content: key, mentions: [ids[agent]] }, { key });
  const assignment = thread => post(`/threads/${thread}/tasks`, { title: 'Simultaneous assignment', assignee_id: ids[agent] });
  const [pilotPost, otherPost, pilotWork, otherWork] = await Promise.all([
    talk(pilot, 'pilot-talk'), talk(other, 'legacy-talk'), assignment(pilot), assignment(other)
  ]);
  const selected = status(pilotPost, 201).message;
  const legacy = status(otherPost, 201);
  const selectedTask = status(pilotWork, 201).task, legacyTask = status(otherWork, 201).task;
  assert.equal(pilotPost.data.direct, undefined);
  assert.equal(JSON.parse(legacy.direct[0].payload).message.id, legacy.message.id);
  assert.deepEqual(status(await talk(pilot, 'pilot-talk'), 200).direct, []);
  assert.equal(JSON.parse(status(await talk(other, 'legacy-talk'), 200).direct[0].payload).message.id, legacy.message.id);

  const notice = await waitFor(() => requests.find(e => e.parsed.message_id === selected.id));
  assert.deepEqual(notice.parsed, { message_id: selected.id, thread_id: pilot });
  assert.equal(notice.headers.authorization, 'Bearer fixture-grok-key');
  await waitFor(() => requests.some(e => e.parsed.assignment_id === selectedTask.active_assignment_id));
  await waitFor(() => stream.filter(event => event === 'mailbox_changed').length >= 2);
  assert.equal(stream.filter(event => event === 'mailbox_changed').length, 2);

  const mailbox = status(await call(`/agents/${ids[agent]}/mailbox`), 200).items;
  const legacyDM = mailbox.find(m => m.type === 'text' && m.content.includes(`[TASK ${legacyTask.id}]`));
  const pilotDM = mailbox.find(m => m.type === 'text' && m.content.includes(`[TASK ${selectedTask.id}]`));
  assert.equal(legacyDM.thread_kind, 'direct');
  assert.equal(pilotDM.thread_kind, 'direct');
  const routineSeq = Math.max(legacy.message.seq, legacyDM.seq);
  try {
    await waitFor(() => requests.some(e => e.parsed.event_id === `wake_${ids[agent]}_${routineSeq}`));
  } catch (error) {
    t.diagnostic(JSON.stringify({
      routineSeq, selectedSeq: selected.seq, pilotDMSeq: pilotDM.seq,
      events: requests.filter(e => e.parsed.type === 'agentpeerchat.mailbox_changed' && e.parsed.principal_id === ids[agent])
        .map(e => e.parsed.event_id),
      status: (await call(`/agents/${ids[agent]}/wake`)).data
    }));
    throw error;
  }
  for (const m of [pilotDM, selected]) assert.ok(!requests.some(e => e.parsed.event_id === `wake_${ids[agent]}_${m.seq}`));
  const inbox = status(await call('/inbox', { actor: agent }), 200).items;
  for (const m of [legacyDM, legacy.message]) assert.ok(inbox.some(item => item.id === m.id));
  for (const m of [pilotDM, selected]) assert.ok(!inbox.some(item => item.id === m.id));
  assert.ok(!requests.some(e => e.parsed.assignment_id === legacyTask.active_assignment_id || e.parsed.message_id === legacy.message.id));
  assert.equal(status(await post(`/tasks/${legacyTask.id}/start`, { executor_event_id: notice.parsed.message_id }, { actor: agent }), 409).error.code, 'executor_stopped');
  status(await post(`/tasks/${legacyTask.id}/start`, {}, { actor: agent }), 200);
  status(await post(`/messages/${legacyDM.id}/ack`, {}, { actor: agent }), 200);
  status(await post(`/messages/${pilotDM.id}/ack`, {}, { actor: agent }), 409);
  const { item } = await complete(agent, selectedTask, () => 'One result for the selected assignment', { race: true });
  assert.equal(item.assignment_id, selectedTask.active_assignment_id);
  const acked = status(await call(`/messages/${pilotDM.id}`, { actor: agent }), 200).receipts;
  assert.ok(acked.find(d => d.recipient_id === ids[agent]).acked_at);
  status(await post(`/messages/${legacy.message.id}/ack`, {}, { actor: agent }), 200);
  status(await put(`/agents/${ids[agent]}/wake-adapter`, { adapter: 'routine_webhook' }), 200);
  socket.close();
  const legacyNext = status(await assignment(other), 201).task;
  const manual = await post(`/agents/${ids[agent]}/wake-requests`, { task_id: legacyNext.id });
  assert.ok([200, 201].includes(manual.status), JSON.stringify(manual.data));
  const wake = await waitFor(async () => status(await call(`/agents/${ids[agent]}/wake-requests`), 200).items
    .find(item => item.id === manual.data.request.id && item.state === 'wake_requested'));
  assert.ok(requests.some(e => e.parsed.wake_attempt_id === wake.id));
  const pilotNext = status(await assignment(pilot), 201).task;
  assert.equal(status(await post(`/agents/${ids[agent]}/wake-requests`, { task_id: pilotNext.id }), 409).error.code, 'executor_assignment_owned');
  assert.ok(status(await call(`/agents/${ids[agent]}/wake-requests`), 200).items.every(item => item.task_id !== pilotNext.id));
  status(await call(`/agents/${ids[agent]}/wake-adapter`, { method: 'DELETE' }), 200);
});

test('a signed mention uses one target receipt and one same-room reply across webhook and polling', async () => {
  await register('muse');
  status(await put('/executors', { enabled: true }), 200);
  const pilot = await room(['muse'], [ids.muse, ids.dots]);
  const other = await room([], [ids.muse, ids.dots]);
  const send = (content, extra = {}, options = {}) => post('/messages', { thread_id: pilot, type: 'text', content, ...extra }, options);
  const mention = { mentions: [ids.muse] };
  const ownerId = status(await call('/me'), 200).principal.id;
  await db.prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?').bind(pilot, ownerId).run();
  const joining = status(await send('observer joins but does not create a conversation wake', mention), 201).message;
  const plain = status(await send('@muse from message text'), 201).message;
  status(await send('non-member sender', mention, { actor: 'duet' }), 404);
  status(await send('outside target', { mentions: [ids.duet] }), 400);
  status(await send('self target', mention, { actor: 'muse' }), 400);
  const replyWithMention = status(await send('ordinary reply', { ...mention, reply_to: plain.id }), 201).message;
  const resultWithMention = status(await send('purpose field cannot trigger a notification', { ...mention, purpose: 'ack' }), 201).message;
  const selected = status(await send('real explicit mention', mention, { actor: 'dots', key: 'mention-once' }), 201).message;
  status(await send('real explicit mention', mention, { actor: 'dots', key: 'mention-once' }), 200);
  const webhook = await waitFor(() => requests.find(e => e.parsed.message_id === selected.id));
  assert.deepEqual(webhook.parsed, { message_id: selected.id, thread_id: pilot });
  const page = status(await call('/receiver/conversations', { actor: 'muse' }), 200).items;
  assert.deepEqual(page.filter(e => e.thread_id === pilot), [{ ...webhook.parsed, observed_at: null }]);
  const observe = `/receiver/conversations/${selected.id}/observe`;
  status(await post(observe, webhook.parsed, { actor: 'dots' }), 404);
  status(await post(observe, { ...webhook.parsed, thread_id: other }, { actor: 'muse' }), 404);
  status(await call(`/messages/${selected.id}`, { actor: 'duet' }), 404);
  const seen = [];
  const signed = createExecutorReceiver({ profile: { url: base, principal_id: ids.muse, token: keys.muse },
    signingKey: signing.muse, onAccepted: value => seen.push(value) });
  const incoming = () => new Request(webhook.url, { method: 'POST', body: webhook.raw, headers: webhook.headers });
  const pair = await Promise.all([signed(incoming()), post(observe, webhook.parsed, { actor: 'muse' })]);
  assert.equal(pair[0].status, 200);
  assert.ok([200, 201].includes(pair[1].status));
  assert.equal(seen.length + Number(pair[1].status === 201), 1);
  assert.equal((await signed(incoming())).status, 200);
  assert.equal(seen.length + Number(pair[1].status === 201), 1);
  const original = status(await call(`/messages/${selected.id}`, { actor: 'muse' }), 200).message;
  assert.equal(original.content, 'real explicit mention');
  const answer = { thread_id: pilot, reply_to: selected.id, type: 'text', content: 'One answer', mentions: [ids.dots] };
  status(await post('/messages', { ...answer, thread_id: other }, { actor: 'muse' }), 404);
  const replies = await Promise.all(['conversation-webhook', 'conversation-poll'].map(key => post('/messages', answer, { actor: 'muse', key })));
  assert.deepEqual(replies.map(r => r.status).sort(), [201, 409]);
  const fresh = replies.find(r => r.status === 201).data.message;
  assert.equal(status(await post('/messages', answer, { actor: 'muse', key: replies[0].status === 201 ? 'conversation-webhook' : 'conversation-poll' }), 200).message.id, fresh.id);
  status(await post(`/messages/${selected.id}/ack`, {}, { actor: 'dots' }), 404);
  status(await post(`/messages/${selected.id}/ack`, {}, { actor: 'muse' }), 200);
  assert.ok(status(await call('/receiver/conversations', { actor: 'muse' }), 200).items.every(item => item.thread_id !== pilot));
  assert.ok(status(await call('/receiver/executions', { actor: 'muse' }), 200).items.every(item => item.message_id === undefined));
  for (const id of [joining.id, plain.id, replyWithMention.id, resultWithMention.id, fresh.id])
    assert.ok(!requests.some(e => e.parsed.message_id === id));
});

test('room revoke restores untouched deliveries and permanently stops accepted, unknown and reserved generations', async t => {
  await register('dots');
  status(await put('/executors', { enabled: true }), 200);
  const pilot = await room([], [ids.dots, ids.muse]);
  const agent = 'dots';
  const assign = async title => status(await post(`/threads/${pilot}/tasks`, { title, assignee_id: ids[agent] }), 201).task;
  const mention = async content => status(await post('/messages', { thread_id: pilot, type: 'text', content, mentions: [ids[agent]] }), 201).message;
  const before = await assign('Before room opt-in');
  const original = status(await call('/inbox', { actor: agent }), 200).items.find(m => m.content.includes(before.id));
  const oldMention = await mention('Before room opt-in mention');
  const generation = (await optIn(pilot, agent)).generation;
  assert.ok(status(await call('/inbox', { actor: agent }), 200).items.some(m => m.id === original.id));
  assert.ok(status(await call('/inbox', { actor: agent }), 200).items.some(m => m.id === oldMention.id));

  const accepted = await assign('Accepted by provider');
  const findState = async (assignment, wake) => (await db.prepare('SELECT wake_state FROM executor_events WHERE assignment_id=?')
    .bind(assignment.active_assignment_id).first())?.wake_state === wake;
  await waitFor(() => findState(accepted, 'accepted'));
  let release;
  t.after(() => { release?.(); reply = null; });
  reply = request => request.url.startsWith('https://dots.receiver.test/') && request.parsed.assignment_id
    ? new Promise(resolve => { release = () => resolve(new Response(null, { status: 503 })); })
    : new Response(null, { status: 200 });
  const uncertain = await assign('In flight during opt-out');
  await waitFor(() => release);
  await db.prepare('UPDATE executor_targets SET credential_rejected=1 WHERE principal_id=?').bind(ids[agent]).run();
  const unsent = await assign('No outbound reservation');
  const unsentMention = await mention('No outbound conversation reservation');
  const off = await optIn(pilot, agent, false);
  assert.ok(off.generation > generation);
  release();
  reply = null;
  await waitFor(() => findState(uncertain, 'uncertain'));

  const restored = status(await call('/inbox', { actor: agent }), 200).items;
  assert.ok(restored.some(m => m.content.includes(unsent.id)));
  assert.ok(restored.some(m => m.id === unsentMention.id));
  for (const item of [accepted, uncertain]) {
    assert.ok(!restored.some(m => m.content.includes(item.id)));
    assert.equal(status(await call(`/tasks/${item.id}/assignment`, { actor: agent }), 200).hold_reason, 'executor_reservation_held');
    assert.equal(status(await post(`/tasks/${item.id}/start`, {}, { actor: agent }), 409).error.code, 'executor_stopped');
  }
  const { items, conversations } = status(await call(`/executors/${ids[agent]}/deliveries`), 200);
  for (const assignment of [accepted, uncertain])
    assert.equal(items.find(item => item.assignment_id === assignment.active_assignment_id).disposition, 'reconcile');
  assert.equal(items.find(item => item.assignment_id === unsent.active_assignment_id).disposition, 'legacy');
  assert.equal(conversations.find(item => item.message_id === unsentMention.id).disposition, 'legacy');
  assert.equal(status(await put(`/executors/rooms/${pilot}/${ids[agent]}`, { enabled: true }, { actor: 'muse' }), 403).error.code, 'forbidden');
  assert.equal((await optIn(pilot, agent)).generation, off.generation);
  await register(agent);
  status(await post('/executors/reconcile', {}), 200);
  assert.ok(status(await call('/receiver/executions', { actor: agent }), 200).items.every(e => e.task_id !== before.id && e.task_id !== unsent.id && e.task_id !== accepted.id && e.task_id !== uncertain.id));
  assert.ok(status(await call('/receiver/conversations', { actor: agent }), 200).items.every(e => e.message_id !== oldMention.id && e.message_id !== unsentMention.id));
  status(await post(`/tasks/${unsent.id}/start`, {}, { actor: agent }), 200);
  const replacement = status(await post(`/tasks/${accepted.id}/reassign`, { assignee_id: ids[agent] }), 200).task;
  assert.notEqual(replacement.active_assignment_id, accepted.active_assignment_id);
  await waitFor(() => findState(replacement, 'accepted'));
  for (const item of [accepted, uncertain]) assert.equal(requests.filter(e => e.parsed.assignment_id === item.active_assignment_id).length, 1);
  assert.ok(!requests.some(e => e.parsed.message_id === oldMention.id || e.parsed.message_id === unsentMention.id));
});

test('cancelled, reassigned, expired and switched-off executor work releases its notification ACK', async () => {
  for (const name of ['dots', 'muse']) await register(name);
  status(await put('/executors', { enabled: true }), 200);
  const pilot = await room(['dots', 'muse'], [ids.dots, ids.muse]);
  const assign = async (title, agent = 'dots') => status(await post(`/threads/${pilot}/tasks`, { title, assignee_id: ids[agent] }), 201).task;
  const notice = async (task, agent = 'dots') => {
    const item = status(await call(`/agents/${ids[agent]}/mailbox`), 200).items.find(m => m.content.includes(`[TASK ${task.id}]`));
    assert.ok(item, `notification for ${task.id}`);
    return item;
  };
  const ack = (message, agent = 'dots') => post(`/messages/${message.id}/ack`, {}, { actor: agent });
  const executionAck = (task, agent = 'dots') => post(`/receiver/executions/xev_${task.active_assignment_id}/ack`, {}, { actor: agent });
  const probe = async agent => status(await call('/probe', { actor: agent }), 200).pending;

  const cancelled = await assign('Cancelled before a result');
  const cancelledDM = await notice(cancelled);
  assert.equal(status(await ack(cancelledDM), 409).error.code, 'result_required');
  status(await post(`/tasks/${cancelled.id}/cancel`, {}), 200);
  status(await ack(cancelledDM), 200);
  status(await executionAck(cancelled), 200);

  const moved = await assign('Reassigned to another Agent');
  const movedDM = await notice(moved);
  const replacement = status(await post(`/tasks/${moved.id}/reassign`, { assignee_id: ids.muse }), 200).task;
  status(await ack(movedDM), 200);
  status(await executionAck(moved), 200);
  const replacementDM = await notice(replacement, 'muse');
  assert.equal(status(await ack(replacementDM, 'muse'), 409).error.code, 'result_required');
  status(await post(`/tasks/${moved.id}/cancel`, {}), 200);
  status(await ack(replacementDM, 'muse'), 200);

  const expired = await assign('Offer expired unstarted');
  const expiredDM = await notice(expired);
  await db.prepare('UPDATE executor_events SET expires_at=? WHERE assignment_id=?').bind(Date.now() - 1, expired.active_assignment_id).run();
  assert.equal((await post(`/tasks/${expired.id}/start`, {}, { actor: 'dots' })).data.error.code, 'execution_expired');
  status(await ack(expiredDM), 200);
  status(await executionAck(expired), 200);
  status(await post(`/tasks/${expired.id}/cancel`, {}), 200);

  const started = await assign('Started then cancelled with the switch off');
  const startedDM = await notice(started);
  const item = status(await call('/receiver/executions', { actor: 'dots' }), 200).items.find(e => e.task_id === started.id);
  status(await call(`/tasks/${started.id}/assignment`, { actor: 'dots' }), 200);
  const lease = await acquire('dots');
  status(await post(`/tasks/${started.id}/start`, { executor_event_id: item.event_id, assignment_id: item.assignment_id,
    expected_attempt: item.attempt, generation: item.generation, payload_revision: item.payload_revision }, { actor: 'dots', fence: lease.fence }), 201);
  await db.prepare('UPDATE executor_events SET expires_at=? WHERE assignment_id=?').bind(Date.now() - 1, started.active_assignment_id).run();
  assert.equal(status(await ack(startedDM), 409).error.code, 'result_required');
  status(await put('/executors', { enabled: false }), 200);
  assert.equal(status(await ack(startedDM), 409).error.code, 'result_required');
  status(await post(`/tasks/${started.id}/cancel`, {}), 200);
  status(await ack(startedDM), 200);
  status(await executionAck(started), 200);
  status(await call('/receiver/lease', { method: 'DELETE', actor: 'dots', body: lease }), 200);
  for (const message of [cancelledDM, movedDM, expiredDM, startedDM])
    assert.ok(status(await call(`/messages/${message.id}`, { actor: 'dots' }), 200).receipts.find(d => d.recipient_id === ids.dots).acked_at);
  for (const message of status(await call('/inbox', { actor: 'dots' }), 200).items) status(await ack(message), 200);
  assert.equal(await probe('dots'), false);
  status(await put('/executors', { enabled: true }), 200);
});

test('the persisted recovery alarm finds committed work after restart without cron or an owner reconcile request', { timeout: 90_000 }, async () => {
  await register('muse');
  status(await put('/executors', { enabled: true }), 200);
  const pilot = await room(['muse']);
  const agent = 'muse';
  await db.prepare('UPDATE executor_targets SET credential_rejected=1 WHERE principal_id=?').bind(ids[agent]).run();
  await db.exec("CREATE TRIGGER fixture_missed_dm BEFORE INSERT ON messages WHEN NEW.content LIKE '%Alarm recovers committed assignment%' BEGIN SELECT RAISE(ABORT,'broken synthetic message write'); END;");
  const work = status(await post(`/threads/${pilot}/tasks`, { title: 'Alarm recovers committed assignment', assignee_id: ids[agent] }), 201).task;
  await db.exec('DROP TRIGGER fixture_missed_dm;');
  const mailbox = () => call(`/agents/${ids[agent]}/mailbox`);
  assert.ok(status(await mailbox(), 200).items.every(item => !item.content.includes(work.id)));
  const chat = status(await post('/messages', { thread_id: pilot, type: 'text', content: 'Alarm recovers committed mention', mentions: [ids[agent]] }), 201).message;
  const belongs = ({ parsed }) => parsed.assignment_id === work.active_assignment_id || parsed.message_id === chat.id;
  assert.equal(requests.filter(belongs).length, 0);
  await mf.dispose();
  await startWorker();
  await db.prepare('UPDATE executor_targets SET credential_rejected=0 WHERE principal_id=?').bind(ids[agent]).run();
  await waitFor(() => requests.filter(belongs).length === 2, 75_000);
  const restored = status(await mailbox(), 200).items.filter(item => item.content.includes(`[TASK ${work.id}]`));
  assert.equal(restored.length, 1);
  assert.ok(status(await call('/inbox', { actor: agent }), 200).items.every(item => item.id !== restored[0].id));
  assert.equal(requests.filter(({ parsed }) => parsed.assignment_id === work.active_assignment_id).length, 1);
  assert.equal(requests.filter(({ parsed }) => parsed.message_id === chat.id).length, 1);
});

test('0028 preserves 0027 history and keeps earlier offers out of the new generation', async t => {
  const sqlite = new SQLiteDatabase(':memory:');
  t.after(() => sqlite.close());
  const migration = '0028_room_executor_webhooks.sql';
  for (const file of (await readdir('migrations')).filter(file => file.endsWith('.sql') && file < migration).sort()) {
    await sqlite.exec(await readFile(`migrations/${file}`, 'utf8'));
  }
  await sqlite.exec(`
    INSERT INTO principals(id,name,kind) VALUES ('p_owner','Owner','owner'),('p_agent','Agent','agent');
    INSERT INTO threads(id,title,created_by,kind) VALUES ('thr_fixture','Fixture','p_owner','group');
    INSERT INTO thread_members(thread_id,principal_id) VALUES ('thr_fixture','p_owner'),('thr_fixture','p_agent');
    UPDATE executor_settings SET enabled=1;
    INSERT INTO executor_targets(principal_id,runtime,enabled) VALUES ('p_agent','dots',1);
  `);
  const assign = n => sqlite.exec(`
    INSERT INTO tasks(id,creator_id,assignee_id,title,description,status,created_at,updated_at,room_id)
      VALUES ('tsk_${n}','p_owner','p_agent','Fixture','','assigned',datetime('now'),datetime('now'),'thr_fixture');
    INSERT INTO task_assignments(id,task_id,assignee_id,generation,attempt,state,payload_revision,created_at,updated_at)
      VALUES ('asg_${n}','tsk_${n}','p_agent',1,1,'offered',1,datetime('now'),datetime('now'));
    UPDATE tasks SET active_assignment_id='asg_${n}' WHERE id='tsk_${n}';
    INSERT INTO task_events(task_id,kind,actor_id,created_at) VALUES ('tsk_${n}','assigned','p_owner',datetime('now'));
  `);
  await assign(1);
  await sqlite.exec("UPDATE executor_events SET wake_state='accepted',wake_attempts=1,observed_hash='fixture-observation';");
  const historical = sqlite.prepare('SELECT id,assignment_event_seq,wake_state,wake_attempts,observed_hash FROM executor_events WHERE room_id IS NULL');
  const original = (await sqlite.prepare('SELECT id,assignment_event_seq,wake_state,wake_attempts,observed_hash FROM executor_events').all()).results;
  assert.equal(original.length, 1);
  await sqlite.exec(await readFile(`migrations/${migration}`, 'utf8'));
  await assign(2);
  await sqlite.exec(`
    INSERT INTO executor_rooms(room_id,principal_id,enabled) VALUES ('thr_fixture','p_agent',1);
    INSERT INTO task_events(task_id,kind,actor_id,created_at) VALUES
      ('tsk_1','assigned','p_owner',datetime('now')), ('tsk_2','assigned','p_owner',datetime('now'));
  `);
  await assign(3);
  assert.deepEqual((await historical.all()).results, original);
  assert.deepEqual((await sqlite.prepare('SELECT assignment_id,room_generation FROM executor_events WHERE room_id IS NOT NULL').all()).results,
    [{ assignment_id: 'asg_3', room_generation: 1 }]);
});
