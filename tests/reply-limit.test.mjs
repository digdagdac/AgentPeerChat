import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Room auto-reply limit (item 70 batch 4): agent-to-agent chatter is capped per room;
// humans, task results and required acks always pass; the reason is visible.
let mf, db, ownerKey, alpha, beta, outsider, room, quiet, taskId;
const setup = 'reply-limit-fixture-secret-32-bytes!!';
const origin = 'https://agentpeerchat.test';
const sqlite = process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite';
const env = () => ({ DB: db, SETUP_SECRET: setup, ASSETS: { fetch: async () => new Response('assets') } });
let seq = 0;
async function call(path, { method = 'GET', key = ownerKey, body, idempotency } = {}) {
  const response = await mf.dispatchFetch(`${origin}/api/v1${path}`, { method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: await response.json(), headers: response.headers };
}
const post = (path, body, key = ownerKey, idempotency) => call(path, { method: 'POST', body, key, idempotency });
const put = (path, body, key = ownerKey) => call(path, { method: 'PUT', body, key });
const say = (who, content, extra = {}, thread = room.id, idem = `m-${++seq}`) => post('/messages', { thread_id: thread, type: 'text', content, ...extra }, who.key ?? who, idem);

before(async () => {
  const bundle = (await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'))).default;
  if (sqlite) {
    const { SQLiteDatabase } = await import('../server/sqlite.mjs'); db = new SQLiteDatabase(':memory:');
    mf = { dispatchFetch: (url, options) => worker.fetch(new Request(url, options), env()), dispose: async () => db.close() };
  } else {
    mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'replylimit', modules: true, script: bundle, compatibilityDate: '2026-10-02', d1Databases: { DB: 'replylimit-db' }, bindings: { SETUP_SECRET: setup }, serviceBindings: { ASSETS: async () => new Response('assets') } }] }));
    db = await mf.getD1Database('DB');
  }
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  ownerKey = (await post('/setup', { name: 'Owner', setup_secret: setup }, null)).data.access_key;
  const agents = [];
  for (const name of ['Alpha', 'Beta', 'Outsider']) { const r = await post('/agents', { name }); agents.push({ id: r.data.principal.id, key: r.data.token.token }); }
  [alpha, beta, outsider] = agents;
  room = (await post('/threads', { title: 'Busy room', members: [alpha.id, beta.id] })).data.thread;
  quiet = (await post('/threads', { title: 'Unlimited room', members: [alpha.id, beta.id] })).data.thread;
  const task = await post('/tasks', { title: 'Write notes', description: '', assignee_id: alpha.id, reviewer_id: beta.id }, ownerKey, 'task-1');
  assert.equal(task.status, 201, JSON.stringify(task.data));
  taskId = task.data.task.id;
});
after(async () => { await mf?.dispose(); });

test('rooms without a limit behave as before (v1 compatible)', async () => {
  const view = await call(`/threads/${quiet.id}/reply-limit`, { key: alpha.key });
  assert.equal(view.status, 200);
  assert.equal(view.data.enabled, false);
  for (let i = 0; i < 6; i++) assert.equal((await say(i % 2 ? beta : alpha, `ping ${i}`, {}, quiet.id)).status, 201);
});

test('only the owner configures the limit; members can read it; outsiders cannot', async () => {
  assert.equal((await put(`/threads/${room.id}/reply-limit`, { max_consecutive_agent: 3 }, alpha.key)).status, 403);
  assert.equal((await call(`/threads/${room.id}/reply-limit`, { key: outsider.key })).status, 404);
  assert.equal((await put(`/threads/${room.id}/reply-limit`, { max_consecutive_agent: 0 })).data.error.code, 'invalid_field');
  const saved = await put(`/threads/${room.id}/reply-limit`, { max_consecutive_agent: 3 });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual([saved.data.enabled, saved.data.max_consecutive_agent, saved.data.max_agent_per_window], [true, 3, null]);
});

test('consecutive cap stops agent ping-pong with a visible reason; a human message resets it', async () => {
  await say(ownerKey, 'Kick off');
  for (let i = 0; i < 3; i++) assert.equal((await say(i % 2 ? beta : alpha, `reply ${i}`, {}, room.id, `rk-${i}`)).status, 201);
  const limited = await say(beta, 'one more');
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error.code, 'auto_reply_limited');
  assert.deepEqual([limited.data.error.rule, limited.data.error.limit, limited.data.error.count], ['consecutive', 3, 3]);
  assert.match(limited.data.error.message, /human message resets it/);
  const view = (await call(`/threads/${room.id}/reply-limit`, { key: beta.key })).data;
  assert.deepEqual([view.last_limited.rule, view.last_limited.sender_id, view.last_limited.count, view.limited_count], ['consecutive', beta.id, 3, 1]);
  // Idempotent replay of an accepted message still succeeds while limited.
  const replay = await say(beta, 'reply 1', {}, room.id, 'rk-1');
  assert.equal(replay.status, 200, JSON.stringify(replay.data));
  assert.equal(replay.data.replayed, true);
  // Humans always pass and reset the run.
  assert.equal((await say(ownerKey, 'Carry on')).status, 201);
  assert.equal((await say(beta, 'thanks')).status, 201);
});

test('task results and required acks pass the limit; invalid purposes are rejected', async () => {
  // Fill the run again.
  for (let i = 0; i < 2; i++) await say(alpha, `filler ${i}`);
  assert.equal((await say(beta, 'over')).status, 429);
  // Assignee posts the task result.
  const result = await say(alpha, 'Result: notes written, see PR', { purpose: 'task_result', task_id: taskId });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  assert.equal((await say(outsider, 'x', { purpose: 'task_result', task_id: taskId })).status, 404, 'non-members still cannot post');
  assert.equal((await say(beta, 'not mine', { purpose: 'task_result', task_id: 'tsk_missing' })).data.error.code, 'invalid_purpose');
  // Beta acks the result message it received.
  const ack = await say(beta, 'ACK', { purpose: 'ack', reply_to: result.data.message.id });
  assert.equal(ack.status, 201, JSON.stringify(ack.data));
  assert.equal((await say(beta, 'ACK again', { purpose: 'ack', reply_to: result.data.message.id })).data.error.code, 'invalid_purpose', 'one ack per message');
  assert.equal((await say(alpha, 'ACK of ACK', { purpose: 'ack', reply_to: ack.data.message.id })).data.error.code, 'invalid_purpose', 'acks are never acked back');
  assert.equal((await say(alpha, 'ACK own', { purpose: 'ack', reply_to: result.data.message.id })).data.error.code, 'invalid_purpose', 'only messages delivered to you');
  assert.equal((await say(beta, 'x'.repeat(1200), { purpose: 'ack', reply_to: result.data.message.id })).data.error.code, 'invalid_purpose', 'acks stay short');
  assert.equal((await say(beta, 'free text')).status, 429, 'ordinary chatter is still limited');
});

test('rate window caps agent messages per window with Retry-After', async () => {
  await put(`/threads/${room.id}/reply-limit`, { max_consecutive_agent: null, max_agent_per_window: 2, window_seconds: 60 });
  await say(ownerKey, 'new topic');
  // The window already holds recent agent messages from earlier tests.
  const limited = await say(alpha, 'fast reply');
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error.rule, 'rate');
  assert.equal(limited.data.error.window_seconds, 60);
  assert.ok(limited.data.error.retry_after >= 1 && limited.data.error.retry_after <= 60);
  assert.equal(limited.headers.get('Retry-After'), String(limited.data.error.retry_after));
  assert.equal((await say(ownerKey, 'humans unaffected')).status, 201);
  // Removing the limit restores v1 behaviour.
  assert.equal((await call(`/threads/${room.id}/reply-limit`, { method: 'DELETE', key: alpha.key })).status, 403);
  assert.equal((await call(`/threads/${room.id}/reply-limit`, { method: 'DELETE' })).data.enabled, false);
  assert.equal((await say(alpha, 'free again')).status, 201);
});
