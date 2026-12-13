import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Wake paths (item 70 batch 1): WakeRequest states, the Claude Code Routine
// webhook adapter, the Oracle-relayed LAN relay protocol, the 5-minute limit,
// one owner notice per request and notification failure isolation.
let mf, base, db, owner, ownerId;
const outbound = [];
let responder = async () => new Response('{"type":"routine_fire"}', { status: 200 });
const routineUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_01FIXTURE/fire';
const routineKey = 'sk-ant-oat01-private-fixture-key';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 12000) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw Error('Condition timed out'); await pause(30); }
}
async function call(path, { key = owner, method = 'GET', body, idem = crypto.randomUUID(), auth } = {}) {
  const response = await fetch(base + '/api/v1' + path, { method,
    headers: { ...(auth ? { Authorization: auth } : key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json', 'Idempotency-Key': idem },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}
async function agent(name) {
  const created = (await call('/agents', { method: 'POST', body: { name } })).data;
  return { id: created.principal.id, key: created.token.token };
}
const notices = async () => (await call('/inbox?limit=100&include_acked=1')).data.items.filter(m => typeof m.content === 'string' && m.content.startsWith('[WAKE '));
const pastDeadline = id => db.prepare("UPDATE wake_requests SET deadline_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(id).run();

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'wake-requests', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02', d1Databases: { DB: 'wake-requests-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: 'private-local-wake-request-secret' },
    serviceBindings: { ASSETS: async () => new Response('assets') },
    outboundService: async request => {
      outbound.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.json() });
      return responder(request);
    }
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  base = (await mf.ready).origin;
  const setup = (await call('/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: 'private-local-wake-request-secret' } })).data;
  owner = setup.access_key; ownerId = setup.principal.id;
});
after(async () => { await mf?.dispose(); });

test('Claude Code Routine adapter: provider request carries only ids and deadline; waiting -> wake_requested -> runner_ready -> claimed', async () => {
  const bot = await agent('Routine Bot');
  assert.equal((await call(`/agents/${bot.id}/wake/config`, { method: 'PUT', body: { provider: 'claude_routine', url: routineUrl, token: routineKey } })).status, 200);
  const invalid = await call(`/agents/${bot.id}/wake/config`, { method: 'PUT', body: { provider: 'claude_routine', url: 'https://evil.example/v1/claude_code/routines/trig_1/fire', token: routineKey } });
  assert.equal(invalid.status, 400); assert.doesNotMatch(JSON.stringify(invalid.data), /sk-ant/);
  assert.equal((await call(`/agents/${bot.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'routine_webhook' } })).status, 200);
  outbound.length = 0;
  const created = await call(`/agents/${bot.id}/wake-requests`, { method: 'POST', body: {} });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const wake = created.data.request;
  assert.equal(wake.state, 'wake_requested'); assert.equal(created.data.limit_seconds, 300);
  assert.ok(Date.parse(wake.deadline_at) - Date.parse(wake.created_at) === 300_000);
  assert.equal(outbound.length, 1);
  const sent = outbound[0];
  assert.equal(sent.url, routineUrl);
  assert.equal(sent.headers.authorization, 'Bearer ' + routineKey);
  assert.equal(sent.headers['anthropic-version'], '2023-06-01');
  assert.equal(sent.headers['anthropic-beta'], 'experimental-cc-routine-2026-04-01');
  assert.deepEqual(Object.keys(sent.body), ['text']);
  assert.deepEqual(JSON.parse(sent.body.text), { type: 'agentpeerchat.wake_requested', machine_id: bot.id, wake_attempt_id: wake.id, deadline_at: wake.deadline_at });
  // One in-flight request per machine: a second request shares the first.
  const again = await call(`/agents/${bot.id}/wake-requests`, { method: 'POST', body: {} });
  assert.equal(again.status, 200); assert.equal(again.data.request.id, wake.id); assert.equal(again.data.created, false); assert.equal(outbound.length, 1);
  // Agents cannot read or claim another machine's wake; claim before ready is refused.
  const stranger = await agent('Stranger');
  assert.equal((await call(`/wake-requests/${wake.id}`, { key: stranger.key })).status, 404);
  assert.equal((await call(`/wake-requests/${wake.id}/claim`, { key: bot.key, method: 'POST', body: {} })).data.error.code, 'runner_not_ready');
  // A v1 receiver polling its inbox counts as a ready runner.
  assert.equal((await call('/inbox', { key: bot.key })).status, 200);
  assert.equal((await call(`/wake-requests/${wake.id}`, { key: bot.key })).data.request.state, 'runner_ready');
  const claimed = await call(`/wake-requests/${wake.id}/claim`, { key: bot.key, method: 'POST', body: {} });
  assert.equal(claimed.status, 200); assert.equal(claimed.data.request.state, 'claimed'); assert.ok(claimed.data.request.claimed_at);
  assert.equal((await call(`/wake-requests/${wake.id}/claim`, { key: bot.key, method: 'POST', body: {} })).data.request.state, 'claimed');
  assert.equal((await notices()).length, 0, 'a successful wake sends no owner notice');
});

test('explicit non-acceptance retries once; persistent rejection needs manual wake and notifies the owner exactly once', async () => {
  const bot = await agent('Retry Bot');
  await call(`/agents/${bot.id}/wake/config`, { method: 'PUT', body: { provider: 'claude_routine', url: routineUrl, token: routineKey } });
  await call(`/agents/${bot.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'routine_webhook' } });
  let calls = 0;
  responder = async () => ++calls === 1 ? new Response('{}', { status: 503, headers: { 'Retry-After': '0' } }) : new Response('{}', { status: 200 });
  const retried = (await call(`/agents/${bot.id}/wake-requests`, { method: 'POST', body: {} })).data.request;
  assert.equal(retried.state, 'wake_requested'); assert.equal(retried.dispatch_attempts, 2);
  await call(`/wake-requests/${retried.id}/cancel`, { method: 'POST', body: {} });

  const before = (await notices()).length;
  responder = async () => new Response('{}', { status: 401 });
  const rejected = (await call(`/agents/${bot.id}/wake-requests`, { method: 'POST', body: {} })).data.request;
  assert.equal(rejected.state, 'manual_wake_needed'); assert.equal(rejected.reason, 'provider_rejected'); assert.equal(rejected.last_http_status, 401);
  assert.equal(rejected.dispatch_attempts, 1, '4xx other than 408/429 is not retried');
  assert.equal(rejected.notify_result, 'sent');
  // Expiry after a manual-wake notice does not notify a second time.
  await pastDeadline(rejected.id);
  const expired = (await call(`/wake-requests/${rejected.id}`)).data.request;
  assert.equal(expired.state, 'expired'); assert.match(expired.reason, /provider_rejected; deadline_passed/);
  const mine = (await notices()).slice(before);
  assert.equal(mine.length, 1); assert.match(mine[0].content, new RegExp(`^\\[WAKE ${rejected.id}\\] Retry Bot: manual wake needed`));
  assert.doesNotMatch(mine[0].content, /sk-ant/);
  responder = async () => new Response('{}', { status: 200 });
});

test('uncertain delivery is never repeated (no provider idempotency); manual adapter asks for a manual wake', async () => {
  const bot = await agent('Uncertain Bot');
  await call(`/agents/${bot.id}/wake/config`, { method: 'PUT', body: { provider: 'claude_routine', url: routineUrl, token: routineKey } });
  await call(`/agents/${bot.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'routine_webhook' } });
  // The provider never answers: the 8 s timeout makes delivery uncertain.
  responder = () => new Promise(() => {});
  const uncertain = (await call(`/agents/${bot.id}/wake-requests`, { method: 'POST', body: {} })).data.request;
  assert.equal(uncertain.state, 'waiting'); assert.equal(uncertain.reason, 'dispatch_uncertain'); assert.equal(uncertain.dispatch_attempts, 1);
  assert.equal(uncertain.owner_notified_at, null);
  responder = async () => new Response('{}', { status: 200 });

  const manualBot = await agent('Manual Bot');
  await call(`/agents/${manualBot.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'manual' } });
  const manual = (await call(`/agents/${manualBot.id}/wake-requests`, { method: 'POST', body: {} })).data.request;
  assert.equal(manual.state, 'manual_wake_needed'); assert.equal(manual.reason, 'manual_adapter'); assert.equal(manual.notify_result, 'sent');
  // The owner started it by hand in time: ready and claim still work.
  assert.equal((await call(`/wake-requests/${manual.id}/ready`, { key: manualBot.key, method: 'POST', body: {} })).data.request.state, 'runner_ready');
  assert.equal((await call(`/wake-requests/${manual.id}/claim`, { key: manualBot.key, method: 'POST', body: {} })).data.request.state, 'claimed');
});

test('Oracle LAN relay protocol: relay token auth, minimal payload, sent -> wake_requested, late runner after expiry is refused', async () => {
  const pc = await agent('Home WSL');
  const relay = await call('/wake-relays', { method: 'POST', body: { name: 'Oracle relay', targets: [pc.id] } });
  assert.equal(relay.status, 201); assert.match(relay.data.token, /^wrl_[a-f0-9]{64}$/);
  assert.equal((await call('/wake-relays')).data.items.some(r => 'token' in r || 'token_hash' in r), false);
  const auth = 'Bearer ' + relay.data.token;
  assert.equal((await call('/wake-relay/pending', { auth: 'Bearer wrl_' + '0'.repeat(64) })).status, 401);
  assert.equal((await call('/wake-relay/pending', { key: owner })).status, 401, 'principal keys are not relay tokens');
  assert.equal((await call(`/agents/${pc.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'lan_relay', relay_id: 'wrly_missing' } })).data.error.code, 'invalid_relay');
  assert.equal((await call(`/agents/${pc.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'lan_relay', relay_id: relay.data.relay.id } })).status, 200);
  const wake = (await call(`/agents/${pc.id}/wake-requests`, { method: 'POST', body: {} })).data.request;
  assert.equal(wake.state, 'waiting');
  const pending = await call('/wake-relay/pending', { auth });
  assert.deepEqual(pending.data.items, [{ machine_id: pc.id, wake_attempt_id: wake.id, deadline_at: wake.deadline_at }]);
  assert.deepEqual((await call('/wake-relay/pending', { auth })).data.items, [], 'handed out once per redispatch window');
  const sent = await call(`/wake-relay/requests/${wake.id}/result`, { auth, method: 'POST', body: { result: 'sent' } });
  assert.equal(sent.status, 200); assert.equal(sent.data.request.state, 'wake_requested');
  // The PC took longer than the 5-minute test limit.
  await pastDeadline(wake.id);
  const late = await call(`/wake-requests/${wake.id}/ready`, { key: pc.key, method: 'POST', body: {} });
  assert.equal(late.status, 409); assert.equal(late.data.error.code, 'wake_expired');
  assert.equal((await call(`/wake-requests/${wake.id}/claim`, { key: pc.key, method: 'POST', body: {} })).data.error.code, 'wake_expired');
  const closed = (await call(`/wake-requests/${wake.id}`)).data.request;
  assert.equal(closed.state, 'expired'); assert.equal(closed.notify_result, 'sent');
  assert.equal((await notices()).filter(n => n.content.startsWith(`[WAKE ${wake.id}]`)).length, 1);
  // Relay failure path and revocation.
  const second = (await call(`/agents/${pc.id}/wake-requests`, { method: 'POST', body: {} })).data.request;
  await call('/wake-relay/pending', { auth });
  const unsupported = await call(`/wake-relay/requests/${second.id}/result`, { auth, method: 'POST', body: { result: 'unsupported' } });
  assert.equal(unsupported.data.request.state, 'manual_wake_needed');
  assert.equal((await call(`/wake-relays/${relay.data.relay.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call('/wake-relay/pending', { auth })).status, 401);
});

test('a failed owner notification is recorded but never changes the wake state', async () => {
  const pc = await agent('Notice Failure PC');
  const relay = (await call('/wake-relays', { method: 'POST', body: { name: 'Relay 2', targets: [pc.id] } })).data;
  await call(`/agents/${pc.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'lan_relay', relay_id: relay.relay.id } });
  const wake = (await call(`/agents/${pc.id}/wake-requests`, { method: 'POST', body: {} })).data.request;
  // Occupy the notice's idempotency key with a different request: the send fails.
  await db.prepare("INSERT INTO threads(id,title,created_by) VALUES ('thr_blocker','Blocker',?)").bind(pc.id).run();
  await db.prepare("INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('msg_blocker','thr_blocker',?,'text','\"x\"',?,'different')").bind(pc.id, `wake-notice-${wake.id}`).run();
  await pastDeadline(wake.id);
  const listed = (await call(`/agents/${pc.id}/wake-requests`)).data.items.find(r => r.id === wake.id);
  assert.equal(listed.state, 'expired'); assert.equal(listed.notify_result, 'failed'); assert.ok(listed.owner_notified_at);
  const again = (await call(`/wake-requests/${wake.id}`)).data.request;
  assert.equal(again.state, 'expired'); assert.equal(again.notify_result, 'failed', 'no second attempt');
});

test('assignment wakes only opted-in Agents; a task cannot be started from an expired wake until a new wake is requested', async () => {
  const pc = await agent('Assigned PC');
  const plain = await agent('Plain v1 Agent');
  const relay = (await call('/wake-relays', { method: 'POST', body: { name: 'Relay 3', targets: [pc.id] } })).data;
  await call(`/agents/${pc.id}/wake-adapter`, { method: 'PUT', body: { adapter: 'lan_relay', relay_id: relay.relay.id } });
  const task = (await call('/tasks', { method: 'POST', body: { title: 'Wake me', description: 'x', assignee_id: pc.id } })).data.task;
  const wake = await until(async () => (await call(`/agents/${pc.id}/wake-requests`)).data.items.find(r => r.task_id === task.id));
  assert.equal(wake.state, 'waiting');
  const plainTask = (await call('/tasks', { method: 'POST', body: { title: 'No wake', description: 'x', assignee_id: plain.id } })).data.task;
  await pause(200);
  assert.deepEqual((await call(`/agents/${plain.id}/wake-requests`)).data.items, [], 'v1 Agents without an adapter are unchanged');
  assert.equal((await call(`/tasks/${plainTask.id}/start`, { key: plain.key, method: 'POST', body: {} })).status, 200);

  await pastDeadline(wake.id);
  const refused = await call(`/tasks/${task.id}/start`, { key: pc.key, method: 'POST', body: {} });
  assert.equal(refused.status, 409); assert.equal(refused.data.error.code, 'wake_expired');
  const renewed = await call(`/agents/${pc.id}/wake-requests`, { method: 'POST', body: { task_id: task.id } });
  assert.equal(renewed.status, 201); assert.equal(renewed.data.request.state, 'waiting');
  const started = await call(`/tasks/${task.id}/start`, { key: pc.key, method: 'POST', body: {} });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal((await call(`/wake-requests/${renewed.data.request.id}`)).data.request.state, 'claimed');
});
