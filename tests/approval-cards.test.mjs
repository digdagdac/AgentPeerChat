import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Approval cards (item 70 batch 3): bound to task, attempt, target, effect and
// expiry; a changed request needs re-approval; the decision and the actual
// effect result are separate.
let mf, db, ownerKey, builder, reviewer;
const setup = 'approval-cards-fixture-secret-32-bytes';
const origin = 'https://agentpeerchat.test';
const sqlite = process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite';
const env = () => ({ DB: db, SETUP_SECRET: setup, ASSETS: { fetch: async () => new Response('assets') } });
async function call(path, { method = 'GET', key = ownerKey, body, idempotency } = {}) {
  const response = await mf.dispatchFetch(`${origin}/api/v1${path}`, { method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: await response.json() };
}
const post = (path, body = {}, key = ownerKey, idempotency) => call(path, { method: 'POST', body, key, idempotency });
const deploy = { category: 'deploy', reason: 'Deploy the release to production', target: 'worker:agentpeerchat (production)', effect: 'wrangler deploy of commit abc123; replaces live version' };
async function runningTask(reviewerId = null) {
  const task = (await post('/tasks', { title: 'Release', description: 'x', assignee_id: builder.id, reviewer_id: reviewerId })).data.task;
  assert.equal((await post(`/tasks/${task.id}/start`, {}, builder.key)).status, 200);
  return task;
}
const approvalsOf = async task => (await call(`/tasks/${task.id}`)).data.approvals;

before(async () => {
  const bundle = (await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
  const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'))).default;
  if (sqlite) {
    const { SQLiteDatabase } = await import('../server/sqlite.mjs'); db = new SQLiteDatabase(':memory:');
    mf = { dispatchFetch: (url, options) => worker.fetch(new Request(url, options), env()), dispose: async () => db.close() };
  } else {
    mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'approvals', modules: true, script: bundle, compatibilityDate: '2026-10-02', d1Databases: { DB: 'approvals-db' }, bindings: { SETUP_SECRET: setup }, serviceBindings: { ASSETS: async () => new Response('assets') } }] }));
    db = await mf.getD1Database('DB');
  }
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  ownerKey = (await post('/setup', { name: 'Owner', setup_secret: setup }, null)).data.access_key;
  const agents = [];
  for (const name of ['Builder', 'Reviewer']) { const r = await post('/agents', { name }); agents.push({ id: r.data.principal.id, key: r.data.token.token }); }
  [builder, reviewer] = agents;
});
after(async () => { await mf?.dispose(); });

test('card binds task, attempt, target, effect and expiry; approve is not the effect; effect result is reported separately and once', async () => {
  const task = await runningTask();
  const blocked = await post(`/tasks/${task.id}/block`, { ...deploy, expires_in_minutes: 30 }, builder.key);
  assert.equal(blocked.status, 200); assert.equal(blocked.data.task.status, 'awaiting_approval');
  let [card] = await approvalsOf(task);
  assert.equal(card.card_state, 'pending'); assert.equal(card.attempt, 1); assert.equal(card.target, deploy.target); assert.equal(card.effect, deploy.effect);
  assert.ok(Math.abs(Date.parse(card.expires_at) - Date.parse(card.created_at) - 30 * 60_000) < 2000);
  assert.equal(card.effect_state, null);
  // Not approved yet: the effect may not run.
  assert.deepEqual((await post(`/approvals/${card.id}/verify`, deploy, builder.key)).data.reason, 'not_approved');
  const decided = await post(`/approvals/${card.id}/decision`, { decision: 'approve', note: 'ok' });
  assert.equal(decided.status, 200); assert.equal(decided.data.task.status, 'in_progress');
  [card] = await approvalsOf(task);
  assert.equal(card.card_state, 'approved'); assert.equal(card.effect_state, 'not_reported', 'approval alone is not the effect');
  // The exact approved request passes; anything else needs re-approval.
  assert.deepEqual((await post(`/approvals/${card.id}/verify`, deploy, builder.key)).data, { valid: true, reason: null, approval: (await post(`/approvals/${card.id}/verify`, deploy, builder.key)).data.approval });
  assert.equal((await post(`/approvals/${card.id}/verify`, { ...deploy, target: 'worker:other' }, builder.key)).data.reason, 'request_changed');
  assert.equal((await post(`/approvals/${card.id}/verify`, { ...deploy, effect: 'drop the database' }, builder.key)).data.reason, 'request_changed');
  const mismatch = await post(`/approvals/${card.id}/effect`, { ...deploy, target: 'worker:other', result: 'succeeded' }, builder.key);
  assert.equal(mismatch.status, 409); assert.equal(mismatch.data.error.code, 'approval_mismatch');
  assert.equal((await post(`/approvals/${card.id}/effect`, { ...deploy, result: 'succeeded' }, reviewer.key)).status, 404, 'unrelated agents cannot see the card');
  const reported = await post(`/approvals/${card.id}/effect`, { ...deploy, result: 'failed', detail: 'wrangler exited 1' }, builder.key, 'effect-1');
  assert.equal(reported.status, 200);
  assert.equal(reported.data.approval.status, 'approved'); assert.equal(reported.data.approval.effect_status, 'failed');
  assert.deepEqual([reported.data.approval.card_state, reported.data.approval.effect_state], ['approved', 'failed'], 'mutation responses carry the card view');
  const replayed = await post(`/approvals/${card.id}/effect`, { ...deploy, result: 'failed', detail: 'wrangler exited 1' }, builder.key, 'effect-1');
  assert.equal(replayed.status, 200, 'same report replays'); assert.equal(replayed.data.approval.effect_state, 'failed');
  assert.equal((await post(`/approvals/${card.id}/effect`, { ...deploy, result: 'succeeded' }, builder.key, 'effect-2')).data.error.code, 'effect_already_reported');
  [card] = await approvalsOf(task);
  assert.equal(card.card_state, 'approved'); assert.equal(card.effect_state, 'failed');
  const events = (await call(`/tasks/${task.id}`)).data.events;
  assert.ok(events.some(e => e.kind === 'progress' && e.data.approval_id === card.id && e.data.effect_status === 'failed'));
});

test('a changed request supersedes the old card and needs a new decision; the old card can no longer be decided', async () => {
  const task = await runningTask();
  await post(`/tasks/${task.id}/block`, deploy, builder.key);
  const [first] = await approvalsOf(task);
  const amended = await post(`/approvals/${first.id}/amend`, { target: 'worker:agentpeerchat-staging', effect: 'deploy to staging only' }, builder.key);
  assert.equal(amended.status, 200, JSON.stringify(amended.data));
  const second = amended.data.approval;
  assert.notEqual(second.id, first.id); assert.equal(second.status, 'pending'); assert.equal(second.target, 'worker:agentpeerchat-staging');
  const cards = await approvalsOf(task);
  assert.equal(cards.find(c => c.id === first.id).card_state, 'superseded');
  assert.equal((await post(`/approvals/${first.id}/decision`, { decision: 'approve' })).status, 409);
  assert.equal((await post(`/approvals/${second.id}/decision`, { decision: 'approve' })).status, 200);
  // Amending an approved card puts the task back to awaiting approval.
  const again = await post(`/approvals/${second.id}/amend`, { target: 'worker:agentpeerchat-staging', effect: 'deploy to staging and run migrations' }, builder.key);
  assert.equal(again.data.task.status, 'awaiting_approval');
  assert.equal((await post(`/approvals/${second.id}/verify`, { target: 'worker:agentpeerchat-staging', effect: 'deploy to staging only' }, builder.key)).data.reason, 'superseded');
});

test('expired cards cannot be approved; a new attempt invalidates an earlier approval', async () => {
  const task = await runningTask(reviewer.id);
  await post(`/tasks/${task.id}/block`, { ...deploy, expires_in_minutes: 1 }, builder.key);
  const [card] = await approvalsOf(task);
  await db.prepare("UPDATE approvals SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(card.id).run();
  assert.equal((await approvalsOf(task))[0].card_state, 'expired');
  const late = await post(`/approvals/${card.id}/decision`, { decision: 'approve' });
  assert.equal(late.status, 409); assert.equal(late.data.error.code, 'approval_expired');
  const renewed = (await post(`/approvals/${card.id}/amend`, deploy, builder.key)).data.approval;
  assert.equal((await post(`/approvals/${renewed.id}/decision`, { decision: 'approve' })).status, 200);
  // Reviewer asks for changes: attempt 2. The attempt-1 approval no longer covers the effect.
  assert.equal((await post(`/tasks/${task.id}/submit`, { summary: 'done' }, builder.key)).status, 200);
  assert.equal((await post(`/tasks/${task.id}/review`, { decision: 'changes', note: 'redo' }, reviewer.key)).data.task.attempt, 2);
  assert.equal((await post(`/approvals/${renewed.id}/verify`, deploy, builder.key)).data.reason, 'attempt_changed');
  assert.equal((await post(`/approvals/${renewed.id}/effect`, { ...deploy, result: 'succeeded' }, builder.key)).data.error.code, 'approval_mismatch');
});

test('legacy approvals without card fields keep working', async () => {
  const task = await runningTask();
  await post(`/tasks/${task.id}/block`, { category: 'help', reason: 'Need a hand' }, builder.key);
  const [card] = await approvalsOf(task);
  await db.prepare('UPDATE approvals SET attempt=NULL,request_hash=NULL,expires_at=NULL WHERE id=?').bind(card.id).run();
  assert.equal((await post(`/approvals/${card.id}/decision`, { decision: 'approve' })).status, 200);
  assert.equal((await post(`/approvals/${card.id}/verify`, {}, builder.key)).data.valid, true);
});
