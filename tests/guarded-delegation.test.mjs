import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SQLiteDatabase } from '../server/sqlite.mjs';

// Guarded Lead grants (docs/guarded-delegation.md) against the real Worker source, D1 and the executor queue.
const KIND = 'grok-duet-auto', DAY = 86_400_000;
const ids = { lead: 'agt_guard_lead', worker: 'agt_guard_worker', third: 'agt_guard_third' };
const hints = [];
const keys = {};
let mf, db, base, owner, ownerId, stateDir;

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
const ok = (reply, expected = 200) => { assert.equal(reply.status, expected, JSON.stringify(reply.data)); return reply.data; };
const refused = (reply, status, code) => assert.deepEqual([reply.status, reply.data.error?.code], [status, code], JSON.stringify(reply.data));
async function waitFor(predicate, what, timeout = 12_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for ${what}`);
}
const count = async (sql, ...values) => (await db.prepare(sql).bind(...values).first()).n;

before(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'apc-guarded-fixture-'));
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  const hook = name => ({ url: `https://${name}.receiver.test/agentpeerchat/executor`, signing_key: 'a'.repeat(64) });
  mf = new Miniflare(convertV4MiniflareOptions({ resourcePersistencePath: stateDir, workers: [{ name: 'guarded-test', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02', compatibilityFlags: ['global_fetch_strictly_public'], d1Databases: { DB: 'guarded-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: 'local-guarded-test-setup-only', AGENTPEERCHAT_EXECUTOR_WEBHOOKS: JSON.stringify({ [ids.worker]: hook('worker'), [ids.third]: hook('third') }) },
    serviceBindings: { ASSETS: async () => new Response('ok') },
    outboundService: async request => { hints.push(JSON.parse(await request.text())); return new Response(null, { status: 200 }); }
  }] }));
  db = await mf.getD1Database('DB');
  base = (await mf.ready).origin;
  for (const name of (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort())
    await db.exec((await readFile(`migrations/${name}`, 'utf8')).replaceAll('\r', '').replaceAll('\n', ' '));
  owner = ok(await post('/setup', { name: 'Fixture Owner', setup_secret: 'local-guarded-test-setup-only' }, { actor: null }), 201).access_key;
  ownerId = ok(await call('/me')).principal.id;
  for (const [name, id] of Object.entries(ids)) {
    await db.prepare("INSERT INTO principals(id,name,kind) VALUES(?,?,'agent')").bind(id, name).run();
    keys[name] = ok(await post('/tokens', { principal_id: id, label: 'Synthetic profile' }), 201).token.token;
  }
  ok(await put('/executors', { enabled: true }));
  for (const [name, runtime] of [['worker', 'duet'], ['third', 'muse']]) ok(await put(`/executors/${ids[name]}`, { runtime, enabled: true }));
});
after(async () => {
  await mf?.dispose();
  if (stateDir) await rm(stateDir, { recursive: true, force: true });
});

const inAWeek = () => new Date(Date.now() + 7 * DAY).toISOString();
async function fixture(grant = { guarded: true, expires_at: inAWeek() }) {
  const thread = ok(await post('/threads', { title: 'Guarded room', members: Object.values(ids) }), 201).thread.id;
  for (const name of ['worker', 'third']) ok(await put(`/executors/rooms/${thread}/${ids[name]}`, { enabled: true }));
  await db.prepare('UPDATE threads SET workroom_mode=1 WHERE id=?').bind(thread).run();
  const lead = (over = {}) => put(`/threads/${thread}/lead`, { principal_id: ids.lead, allowed_task_kinds: [KIND], assignment_limit: 20, reset_period: 'day', ...grant, ...over });
  if (grant) ok(await lead());
  const say = async (text, over = {}, actor = 'owner') => ok(await post('/messages', { thread_id: thread, type: 'text', content: text, ...over }, { actor }), 201).message;
  const create = (source, over = {}, opts = {}) => post(`/threads/${thread}/tasks`, { title: 'Auto task', description: 'Return the marker.', kind: KIND,
    source_message_id: source?.id, assignee_id: ids.worker, reviewer_id: ids.lead, ...over }, { actor: 'lead', ...opts });
  const policy = async (actor = 'lead') => ok(await call(`/threads/${thread}/lead`, { actor })).lead.delegated_policy;
  const tasks = () => count('SELECT count(*) AS n FROM tasks WHERE room_id=?', thread);
  return { thread, lead, say, create, policy, tasks };
}
const wakesFor = task => hints.filter(h => h.assignment_id === task.active_assignment_id);

// What the Duet connector does: list, read the payload, take the lease, start, submit, ack.
async function work(task, summary, actor = 'worker') {
  await waitFor(() => wakesFor(task).length, `the wake of ${task.active_assignment_id}`);
  const item = ok(await call('/receiver/executions', { actor })).items.find(e => e.assignment_id === task.active_assignment_id);
  assert.deepEqual([item.state, item.attempt], ['offered', task.attempt]);
  ok(await post(`/receiver/executions/${item.event_id}/observe`, wakesFor(task)[0], { actor }), 201);
  const payload = ok(await call(`/tasks/${task.id}/assignment`, { actor }));
  assert.equal(payload.held, false);
  const holder = 'guard-fixture-holder', { fence } = ok(await post('/receiver/lease', { holder }, { actor }));
  const binding = { executor_event_id: item.event_id, assignment_id: item.assignment_id, expected_attempt: item.attempt, generation: item.generation, payload_revision: item.payload_revision };
  refused(await post(`/tasks/${task.id}/start`, { ...binding, expected_attempt: item.attempt + 1 }, { actor, fence }), 409, 'execution_binding_required');
  ok(await post(`/tasks/${task.id}/start`, binding, { actor, fence, key: `duet-start-${item.event_id}` }), 201);
  const saved = ok(await post(`/tasks/${task.id}/submit`, { ...binding, summary }, { actor, fence, key: `duet-result-${item.event_id}` })).task;
  ok(await post(`/receiver/executions/${item.event_id}/ack`, {}, { actor, fence }));
  ok(await call('/receiver/lease', { method: 'DELETE', actor, body: { holder, fence } }));
  assert.equal(saved.status, 'in_review');
  return { payload, saved };
}
const review = (task, decision, note, opts = {}) => post(`/tasks/${task.id}/review`, { decision, note, submission_id: task.active_submission_id,
  expected_attempt: task.attempt, expected_version: task.version }, { actor: 'lead', key: `grok-review-${task.active_submission_id}`, ...opts });
const mail = async (task, like) => (await db.prepare(`SELECT m.sender_id,d.recipient_id,m.content FROM messages m JOIN deliveries d ON d.message_seq=m.seq
  WHERE m.content LIKE ? AND m.content LIKE ? ORDER BY m.seq`).bind(`%${task.id}%`, `%${like}%`).all()).results;

test('guarded: grant fields are validated, shown when read, and cleared by a plain grant', async () => {
  const { thread, lead, policy } = await fixture();
  const seen = await policy();
  assert.equal(seen.guarded, true); assert.equal(seen.expired, false);
  assert.ok(Date.parse(seen.expires_at) > Date.now() + 6 * DAY);
  assert.deepEqual(await policy('owner'), seen);
  assert.equal(ok(await call(`/threads/${thread}/workroom`)).lead.delegated_policy.expires_at, seen.expires_at);
  refused(await lead({ guarded: 'yes' }), 400, 'invalid_field');
  refused(await lead({ expires_at: 'soon' }), 400, 'invalid_field');
  refused(await lead({ expires_at: new Date(Date.now() - 1000).toISOString() }), 400, 'invalid_field');
  refused(await lead({ principal_id: ownerId }), 400, 'invalid_lead');
  refused(await put(`/threads/${thread}/lead`, { principal_id: ids.lead, allowed_task_kinds: [KIND], assignment_limit: 9 }, { actor: 'lead' }), 403, 'owner_only');
  assert.deepEqual(await policy(), seen, 'a refused grant changes nothing');
  ok(await lead({ guarded: undefined, expires_at: undefined }));
  assert.deepEqual(Object.keys(await policy()), ['allowed_task_kinds', 'assignment_quota', 'forbidden_actions'], 'a plain grant reads as before');
});

test('guarded: after expiry every create route is refused, at the exact instant too; a replay still answers', async () => {
  for (const guarded of [true, false]) {
    const { thread, say, create, policy, tasks } = await fixture({ guarded, expires_at: inAWeek() });
    const first = await say('Request before expiry');
    const task = ok(await create(first, {}, { key: `expiry-${guarded}` }), 201).task;
    const next = await say('Request around expiry');
    await db.prepare("UPDATE room_leads SET expires_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE thread_id=?").bind(thread).run();
    refused(await create(next), 403, 'delegation_expired');
    refused(await post(`/threads/${thread}/plan`, { text: 'p', tasks: [{ title: 'x', kind: KIND, assignee_id: ids.worker, reviewer_id: ids.lead }] }, { actor: 'lead' }), 403, 'delegation_expired');
    assert.equal((await policy()).expired, true);
    assert.equal(ok(await create(first, {}, { key: `expiry-${guarded}` })).task.id, task.id);
    assert.equal(await tasks(), 1);
    assert.equal((await policy()).assignment_quota.remaining, 19, 'refused requests charge nothing');
    await db.prepare("UPDATE room_leads SET expires_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+2 seconds') WHERE thread_id=?").bind(thread).run();
    ok(await create(next), 201);
    await new Promise(resolve => setTimeout(resolve, 2100));
    refused(await create(await say('Request after expiry')), 403, 'delegation_expired');
  }
});

test('guarded: only an owner message of this room that is not a reply can be the source', async () => {
  const { say, create, policy, tasks } = await fixture();
  const other = await fixture();
  const request = await say('Owner request');
  refused(await create(null), 403, 'guarded_source_not_owner');
  refused(await create(await say('Peer request', {}, 'third')), 403, 'guarded_source_not_owner');
  refused(await create(await say('Own request', {}, 'lead')), 403, 'guarded_source_not_owner');
  refused(await create(await say('Owner reply', { reply_to: request.id })), 403, 'guarded_source_not_owner');
  refused(await create(await other.say('Other room')), 404, 'not_found');
  refused(await create(request, { kind: 'other-kind' }), 403, 'kind_not_delegated');
  assert.equal(await tasks(), 0);
  assert.equal((await policy()).assignment_quota.remaining, 20);
  const task = ok(await create(request), 201).task;
  assert.equal(task.guarded, 1);
});

test('guarded: one task per source message with other keys, concurrent calls and other grants', async () => {
  const { thread, lead, say, create, policy, tasks } = await fixture();
  const source = await say('Race');
  const replies = await Promise.all([...Array(6)].map((_, i) => create(source, { title: `Try ${i}` }, { key: `race-${thread}-${i}` })));
  assert.deepEqual(replies.map(r => r.status).sort(), [201, 409, 409, 409, 409, 409]);
  for (const r of replies.filter(r => r.status === 409)) refused(r, 409, 'guarded_source_used');
  assert.equal(await tasks(), 1);
  assert.equal((await policy()).assignment_quota.remaining, 19);

  const same = await say('Same key');
  const pair = await Promise.all([1, 2, 3].map(() => create(same, {}, { key: `same-${thread}` })));
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 200, 201]);
  assert.equal(new Set(pair.map(r => r.data.task.id)).size, 1);
  refused(await create(same, { title: 'Changed' }, { key: `same-${thread}` }), 409, 'idempotency_conflict');

  const task = pair[0].data.task;
  ok(await post(`/tasks/${task.id}/cancel`, {}));
  refused(await create(same), 409, 'guarded_source_used');
  ok(await lead({ principal_id: ids.third }));
  refused(await create(same, {}, { actor: 'third' }), 409, 'guarded_source_used');

  // The owner is not limited, and a request the owner already turned into a task is taken.
  const taken = await say('Owner makes the task');
  for (const n of [1, 2]) ok(await create(taken, { title: `Owner ${n}`, kind: null, reviewer_id: null }, { actor: 'owner' }), 201);
  refused(await create(taken, {}, { actor: 'third' }), 409, 'guarded_source_used');
});

test('guarded: a reviewer is required, given or from the Review role', async () => {
  const { thread, say, create, tasks } = await fixture();
  const source = await say('Needs a reviewer');
  refused(await create(source, { reviewer_id: null }), 400, 'guarded_reviewer_required');
  refused(await create(source, { reviewer_id: undefined }), 400, 'guarded_reviewer_required');
  refused(await create(source, { reviewer_id: ids.worker }), 400, 'reviewer_conflict');
  assert.equal(await tasks(), 0);
  ok(await put(`/threads/${thread}/roles`, { review: { principal_id: ids.third } }));
  assert.equal(ok(await create(source, { reviewer_id: undefined }), 201).task.reviewer_id, ids.third);
});

test('guarded: plan, goal, reassign, reviewer and kind changes do not get around the rules', async () => {
  const { thread, lead, say, create, policy, tasks } = await fixture();
  const source = await say('Only request');
  const task = ok(await create(source, { reviewer_id: ids.third }), 201).task;
  const item = { title: 'x', kind: KIND, assignee_id: ids.worker, reviewer_id: ids.third };
  const goals = () => count('SELECT count(*) AS n FROM goals WHERE room_id=?', thread);
  refused(await post(`/threads/${thread}/plan`, { text: 'p', source_message_id: source.id, tasks: [item] }, { actor: 'lead' }), 403, 'guarded_action_forbidden');
  assert.equal(await goals(), 0, 'the goal is rolled back with the plan');
  const goal = ok(await post(`/threads/${thread}/plan`, { text: 'Owner plan', tasks: [{ ...item, reviewer_id: null }] }), 201).goal.id;
  refused(await post(`/goals/${goal}/plan`, { tasks: [item] }, { actor: 'lead' }), 403, 'guarded_action_forbidden');
  refused(await post('/tasks', { ...item, goal_id: goal }, { actor: 'lead' }), 403, 'guarded_action_forbidden');
  assert.equal(await tasks(), 2);

  const edits = async () => {
    refused(await post(`/tasks/${task.id}/reassign`, { assignee_id: ids.third, reviewer_id: null, kind: 'other' }, { actor: 'lead' }), 403, 'guarded_action_forbidden');
    refused(await post(`/tasks/${task.id}/reviewer`, { reviewer_id: null, kind: 'other' }, { actor: 'lead' }), 403, 'guarded_action_forbidden');
  };
  await edits();
  // An owner-made task of the same kind in the room is out of reach as well.
  const ownerTask = ok(await create(null, { reviewer_id: null }, { actor: 'owner' }), 201).task;
  await db.prepare('UPDATE tasks SET creator_id=? WHERE id=?').bind(ids.lead, ownerTask.id).run();
  refused(await post(`/tasks/${ownerTask.id}/reassign`, { assignee_id: ids.third }, { actor: 'lead' }), 403, 'guarded_action_forbidden');
  assert.equal((await policy()).assignment_quota.remaining, 19);
  // A later plain grant does not open the guarded task.
  ok(await lead({ guarded: false, expires_at: null }));
  await edits();
  const now = ok(await call(`/tasks/${task.id}`)).task;
  assert.deepEqual([now.assignee_id, now.reviewer_id, now.kind, now.version, now.guarded], [ids.worker, ids.third, KIND, task.version, 1]);
  // The owner still can.
  assert.equal(ok(await post(`/tasks/${task.id}/reviewer`, { reviewer_id: ids.lead })).task.reviewer_id, ids.lead);
  // An expired plain grant cannot edit either.
  await db.prepare("UPDATE room_leads SET expires_at='2000-01-01T00:00:00.000Z' WHERE thread_id=?").bind(thread).run();
  refused(await post(`/tasks/${ownerTask.id}/reassign`, { assignee_id: ids.third }, { actor: 'lead' }), 403, 'delegation_expired');
  refused(await post(`/tasks/${ownerTask.id}/reviewer`, { reviewer_id: ids.third }, { actor: 'lead' }), 403, 'delegation_expired');
});

test('guarded chain: PASS on the first attempt', async () => {
  const { say, create } = await fixture();
  const task = ok(await create(await say('Pass')), 201).task;
  const { payload, saved } = await work(task, 'marker');
  assert.equal(payload.rework, undefined); assert.equal(payload.task.description, 'Return the marker.');
  assert.equal(ok(await review(saved, 'approve', 'PASS: ok')).task.status, 'done');
  assert.equal(wakesFor(task).length, 1);
});

test('guarded chain: FAIL wakes the assignee once with the note, then PASS; the grant may be gone by then', async () => {
  const { thread, say, create, tasks } = await fixture();
  const task = ok(await create(await say('Fail then pass')), 201).task;
  const { saved } = await work(task, 'wrong marker');
  ok(await call(`/threads/${thread}/lead`, { method: 'DELETE' }));
  const again = ok(await review(saved, 'changes', 'FAIL: use the right marker')).task;
  assert.deepEqual([again.status, again.attempt, again.started_at, again.active_submission_id], ['assigned', 2, null, null]);
  assert.notEqual(again.active_assignment_id, task.active_assignment_id);
  assert.deepEqual(ok(await review(saved, 'changes', 'FAIL: use the right marker')).task, again, 'a replayed review changes nothing');
  refused(await review(saved, 'changes', 'FAIL', { key: 'late-review' }), 409, 'version_conflict');

  const second = await work(again, 'right marker');
  assert.deepEqual(second.payload.rework, { attempt: 2, previous_submission_id: saved.active_submission_id, review_note: 'FAIL: use the right marker', previous_summary: 'wrong marker' });
  for (const text of ['Return the marker.', 'FAIL: use the right marker', 'wrong marker']) assert.ok(second.payload.task.description.includes(text));
  assert.equal(ok(await call(`/tasks/${task.id}`)).task.description, 'Return the marker.', 'the stored description is unchanged');
  assert.equal(wakesFor(again).length, 1);
  const offers = await mail(task, '[TASK ');
  assert.equal(offers.length, 2); assert.ok(offers.every(m => m.recipient_id === ids.worker));
  assert.ok(offers[1].content.includes('FAIL: use the right marker'));
  assert.equal((await mail(task, '[CHANGES ')).length, 0);

  const done = ok(await review(second.saved, 'approve', 'PASS: ok')).task;
  assert.deepEqual([done.status, done.attempt], ['done', 2]);
  assert.equal(await tasks(), 1);
  assert.equal((await mail(task, '[REWORK STOPPED ')).length, 0);
});

test('guarded chain: FAIL twice stops with one owner message and no further wake', async () => {
  const { say, create } = await fixture();
  const task = ok(await create(await say('Fail twice')), 201).task;
  const { saved } = await work(task, 'wrong one');
  const again = ok(await review(saved, 'changes', 'FAIL: first')).task;
  const second = await work(again, 'wrong two');
  const before = hints.length, rows = () => count('SELECT count(*) AS n FROM task_assignments WHERE task_id=?', task.id);
  const replies = await Promise.all([1, 2].map(() => review(second.saved, 'changes', 'FAIL: second')));
  for (const r of replies) {
    const stopped = ok(r).task;
    assert.deepEqual([stopped.status, stopped.attempt, stopped.active_assignment_id], ['failed', 2, again.active_assignment_id]);
    assert.ok(stopped.finished_at);
  }
  assert.equal(await rows(), 2);
  assert.equal((await db.prepare('SELECT review_status FROM task_submissions WHERE id=?').bind(second.saved.active_submission_id).first()).review_status, 'changes_requested');
  const notice = await waitFor(async () => { const m = await mail(task, '[REWORK STOPPED '); return m.length && m; }, 'the owner message');
  assert.deepEqual(notice.map(m => [m.sender_id, m.recipient_id]), [[ids.lead, ownerId]]);
  assert.ok(notice[0].content.includes('FAIL: second'));
  assert.equal((await mail(task, '[FAILED ')).length + (await mail(task, '[CHANGES ')).length, 0);
  refused(await review(second.saved, 'approve', 'PASS', { key: 'too-late' }), 409, 'version_conflict');
  refused(await post(`/tasks/${task.id}/start`, {}, { actor: 'worker' }), 409, 'execution_binding_required');
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(hints.length, before, 'nothing is started');
  assert.equal((await mail(task, '[REWORK STOPPED ')).length, 1);
});

test('guarded: the owner as reviewer is told once as well, and a long note still reaches the assignee', async () => {
  const { say, create } = await fixture();
  const description = 'd'.repeat(4000), note = 'n'.repeat(3900), asOwner = { actor: 'owner' };
  const task = ok(await create(await say('Owner reviews'), { reviewer_id: ownerId, description }), 201).task;
  const { saved } = await work(task, 's'.repeat(4000));
  const again = ok(await review(saved, 'changes', note, asOwner)).task;
  const second = await work(again, 'two');
  assert.equal(second.payload.task.description.length, 8000);
  assert.ok(second.payload.task.description.includes(note));
  assert.equal(ok(await review(second.saved, 'changes', 'FAIL: again', asOwner)).task.status, 'failed');
  assert.deepEqual((await mail(task, '[REWORK STOPPED ')).map(m => [m.sender_id, m.recipient_id]), [[ids.worker, ownerId]]);
});

test('plain grants and owner tasks keep the old behaviour', async () => {
  const { thread, say, create, policy } = await fixture({});
  const peer = await say('Peer request', {}, 'third');
  const first = ok(await create(peer, { reviewer_id: null }), 201).task;
  assert.equal(first.guarded, 0);
  ok(await create(peer, {}, { key: `plain-${thread}` }), 201);
  ok(await create(null), 201);
  ok(await post(`/threads/${thread}/plan`, { text: 'p', tasks: [{ title: 'x', kind: KIND, assignee_id: ids.worker }] }, { actor: 'lead' }), 201);
  assert.equal(ok(await post(`/tasks/${first.id}/reviewer`, { reviewer_id: ids.third }, { actor: 'lead' })).task.reviewer_id, ids.third);
  assert.equal(ok(await post(`/tasks/${first.id}/reassign`, { assignee_id: ids.third, reviewer_id: null }, { actor: 'lead' })).task.assignee_id, ids.third);
  assert.equal((await policy()).assignment_quota.remaining, 15);

  const task = ok(await create(null, { reviewer_id: ids.third }, { actor: 'owner' }), 201).task;
  const { saved } = await work(task, 'try');
  const again = ok(await review(saved, 'changes', 'FAIL: plain', { actor: 'third' })).task;
  assert.deepEqual([again.status, again.attempt], ['in_progress', 2]);
  assert.equal(await count('SELECT count(*) AS n FROM executor_events WHERE assignment_id=?', again.active_assignment_id), 0);
  assert.equal((await mail(task, '[CHANGES ')).length, 1);
  assert.equal(ok(await call(`/tasks/${task.id}/assignment`, { actor: 'worker' })).rework, undefined);
});

test('0032 applies to a populated database and leaves existing grants and tasks plain', async t => {
  const sqlite = new SQLiteDatabase(':memory:');
  t.after(() => sqlite.close());
  const migration = '0032_guarded_delegation.sql';
  for (const file of (await readdir('migrations')).filter(file => file.endsWith('.sql') && file < migration).sort())
    await sqlite.exec(await readFile(`migrations/${file}`, 'utf8'));
  await sqlite.exec(`
    INSERT INTO principals(id,name,kind) VALUES ('p_owner','Owner','owner'),('p_lead','Lead','agent'),('p_worker','Worker','agent');
    INSERT INTO threads(id,title,created_by,kind) VALUES ('thr_fixture','Fixture','p_owner','group');
    INSERT INTO thread_members(thread_id,principal_id) VALUES ('thr_fixture','p_owner'),('thr_fixture','p_lead'),('thr_fixture','p_worker');
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('msg_1','thr_fixture','p_owner','text','"Go"','k1','h'),('msg_2','thr_fixture','p_owner','text','"Go"','k2','h');
    INSERT INTO room_leads(thread_id,principal_id,allowed_task_kinds,assignment_limit,assignment_used,period_started_at,updated_by,updated_at)
      VALUES ('thr_fixture','p_lead','["build"]',5,2,datetime('now'),'p_owner',datetime('now'));
  `);
  // The insert of the deployed Worker, which does not know the new column.
  const insert = (id, source, reviewer = null) => sqlite.exec(`INSERT INTO tasks(id,creator_id,assignee_id,reviewer_id,title,description,status,created_at,updated_at,room_id,source_message_id,kind)
    VALUES ('${id}','p_lead','p_worker',${reviewer ? `'${reviewer}'` : 'NULL'},'Fixture','','assigned',datetime('now'),datetime('now'),'thr_fixture','${source}','build')`);
  await insert('tsk_1', 'msg_1');
  const rows = async table => (await sqlite.prepare(`SELECT * FROM ${table}`).all()).results;
  const earlier = { lead: await rows('room_leads'), tasks: await rows('tasks'), messages: await rows('messages') };
  await sqlite.exec(await readFile(`migrations/${migration}`, 'utf8'));
  assert.deepEqual(await rows('room_leads'), earlier.lead.map(r => ({ ...r, guarded: 0, expires_at: null })));
  assert.deepEqual(await rows('tasks'), earlier.tasks.map(r => ({ ...r, guarded: 0 })));
  assert.deepEqual(await rows('messages'), earlier.messages);
  await insert('tsk_2', 'msg_1');
  await sqlite.exec("UPDATE room_leads SET guarded=1");
  await assert.rejects(async () => insert('tsk_3', 'msg_1', 'p_lead'), /guarded_source_used/);
  await assert.rejects(async () => insert('tsk_3', 'msg_2'), /guarded_reviewer_required/);
  await insert('tsk_3', 'msg_2', 'p_lead');
  assert.deepEqual((await rows('tasks')).map(r => [r.id, r.guarded]), [['tsk_1', 0], ['tsk_2', 0], ['tsk_3', 1]]);
});
