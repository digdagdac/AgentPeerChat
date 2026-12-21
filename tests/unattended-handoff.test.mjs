import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const room = 'thr_8a974b91956e4f06a83d3f846a37d561';
const origin = 'https://unattended.test';
const setupSecret = 'private-local-unattended-handoff-fixture';
const sqlite = process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite';
const schema = { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false };
let db, dispatch, close, owner, first, second, last, reviewer;

before(async () => {
  const entry = `
    import worker from './src/index.ts';
    export default { async fetch(request, env, ctx) {
      const database = env.DB;
      const goal = request.headers.get('X-Fixture-Goal');
      const fault = request.headers.get('X-Fixture-Fault');
      const fixtureDB = fault && goal ? {
        prepare: database.prepare.bind(database),
        batch: async statements => {
          if (fault === 'expire') await database.prepare(
            "UPDATE unattended_plan_approvals SET approved_at=0,expires_at=86400000 WHERE goal_id=?"
          ).bind(goal).run();
          if (fault === 'revoke') await database.prepare(
            "UPDATE unattended_plan_approvals SET revoked_at=datetime('now') WHERE goal_id=?"
          ).bind(goal).run();
          if (fault === 'rollback') statements.push(database.prepare("SELECT json_extract('injected rollback','$')"));
          return database.batch(statements);
        }
      } : database;
      const response = await worker.fetch(request, { ...env, DB: fixtureDB,
        UNATTENDED_HANDOFFS: request.headers.has('X-Fixture-Flag-Off') ? undefined : '1' }, ctx);
      return fault === 'lose-response' ? new Response(null, { status: 503 }) : response;
    } };
  `;
  const bundle = (await build({ stdin: { contents: entry, resolveDir: process.cwd() }, bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
  if (sqlite) {
    const { SQLiteDatabase } = await import('../server/sqlite.mjs');
    db = new SQLiteDatabase(':memory:');
    const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'))).default;
    dispatch = (url, options) => worker.fetch(new Request(url, options), { DB: db, SETUP_SECRET: setupSecret });
    close = () => db.close();
  } else {
    const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'unattended', modules: true, script: bundle,
      compatibilityDate: '2026-10-02', d1Databases: { DB: 'unattended' }, bindings: { SETUP_SECRET: setupSecret } }] }));
    db = await mf.getD1Database('DB');
    dispatch = (url, options) => mf.dispatchFetch(url, options);
    close = () => mf.dispose();
  }
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  }
  const initialized = await post('/setup', { name: 'Owner', setup_secret: setupSecret }, { actor: null, status: 201 });
  owner = { id: initialized.principal.id, token: initialized.access_key };
  const agents = [];
  for (const name of ['Compute', 'Transform', 'Verify', 'Reviewer']) {
    const agent = await post('/agents', { name }, { status: 201 });
    agents.push({ id: agent.principal.id, token: agent.token.token });
  }
  [first, second, last, reviewer] = agents;
  await db.batch([
    db.prepare("INSERT INTO threads(id,title,kind,created_by) VALUES(?,'Synthetic fixture','group',?)").bind(room, owner.id),
    ...agents.map(agent => db.prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES(?,?)').bind(room, agent.id))
  ]);
});
after(async () => { await close?.(); });

async function request(path, { body, actor = owner, key = randomUUID(), headers = {}, method = body === undefined ? 'GET' : 'POST' } = {}) {
  const response = await dispatch(origin + '/api/v1' + path, {
    method, headers: { ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
      'Content-Type': 'application/json', 'Idempotency-Key': key, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, value: await response.json().catch(() => null) };
}
function success({ status, value }, expected = 200) {
  assert.equal(status, expected, JSON.stringify(value));
  return value;
}
async function post(path, body, options = {}) {
  return success(await request(path, { body, ...options }), options.status ?? 200);
}

function planBody({ count = 2, review = false, seed = randomInt(20_000, 90_000) } = {}) {
  const executors = [first, second, last].slice(0, count);
  return {
    text: 'Side-effect-free fixture',
    tasks: executors.map((agent, i) => ({ ref: '#' + (i + 1), title: 'Calculate a number', kind: 'synthetic',
      assignee_id: agent.id, reviewer_id: i === 0 && review ? reviewer.id : null,
      ...(i ? { depends_on: ['#' + i] } : { description: String(seed) }) })),
    preapproval: {
      links: executors.slice(1).map((_, i) => ({ from: '#' + (i + 1), to: '#' + (i + 2) })),
      output_schemas: Object.fromEntries(executors.map((_, i) => ['#' + (i + 1), schema]))
    }
  };
}
const roomPlan = '/threads/' + room + '/plan';
const plan = options => post(roomPlan, planBody(options), { status: 201 });
const taskPath = task => '/tasks/' + task.id;
async function start(task, actor, execution) {
  const headers = execution ? { 'X-AgentPeerChat-Receiver': execution.fence } : {};
  const payload = success(await request(taskPath(task) + '/assignment', { actor, headers }));
  const { id, attempt, payload_revision } = payload.assignment;
  const binding = { assignment_id: id, expected_attempt: attempt, expected_version: payload.task.version,
    ...(execution ? { executor_event_id: execution.eventId, generation: payload.assignment.generation, payload_revision } : {}) };
  const running = await post(taskPath(task) + '/start', binding, { actor, headers, status: execution ? 201 : 200 });
  return {
    payload,
    body(result, edits) {
      return { ...binding, expected_version: running.task.version, summary: 'Synthetic result',
        unattended: { input_revision: payload_revision, previous_submission_id: payload.unattended?.input?.submission_id ?? null,
          previous_result_hash: payload.unattended?.input?.result_hash ?? null, result, ...edits } };
    }
  };
}
const submit = (task, actor, body, options) => post(taskPath(task) + '/submit', body, { actor, ...options });
const reviewBody = (task, decision = 'approve') => ({ decision, note: 'Fixture review', submission_id: task.active_submission_id,
  expected_attempt: task.attempt, expected_version: task.version });

async function assertWaiting(task, reason) {
  const state = success(await request(taskPath(task)));
  assert.equal(state.task.status, 'waiting');
  assert.equal(state.events.filter(event => event.kind === 'assigned').length, 0);
  if (reason) {
    const row = await db.prepare('SELECT stage_approval_block_reason,stage_approved_at FROM task_handoffs WHERE to_task_id=?').bind(task.id).first();
    assert.deepEqual(row, { stage_approval_block_reason: reason, stage_approved_at: null });
  }
}

test('registration requires an opted-in owner plan, exact links and synthetic tasks', async () => {
  const body = planBody();
  assert.equal((await request(roomPlan, { body, headers: { 'X-Fixture-Flag-Off': '1' } })).value.error.code, 'unattended_unavailable');
  const outside = await post('/threads', { title: 'Outside scope', members: [first.id, second.id] }, { status: 201 });
  assert.equal((await request('/threads/' + outside.thread.id + '/plan', { body })).value.error.code, 'unattended_unavailable');
  success(await request('/threads/' + room + '/lead', { method: 'PUT', body: { principal_id: first.id, allowed_task_kinds: ['synthetic'], assignment_limit: 2 } }));
  assert.equal((await request(roomPlan, { body, actor: first })).value.error.code, 'owner_only');
  const wrongLink = { ...body, preapproval: { ...body.preapproval, links: [{ from: '#2', to: '#1' }] } };
  assert.equal((await request(roomPlan, { body: wrongLink })).value.error.code, 'invalid_unattended_plan');
  body.tasks[0].kind = 'deploy';
  assert.equal((await request(roomPlan, { body })).value.error.code, 'invalid_unattended_plan');
});

test('three steps use confirmed results and persist a single receipt across concurrent retries and response loss', async () => {
  const seed = randomInt(20_000, 90_000);
  const planned = await plan({ count: 3, review: true, seed });
  const [a, b, c] = planned.tasks;
  assert.equal(planned.preapproval.owner_id, owner.id);
  assert.equal(planned.preapproval.plan_version, 1);
  assert.equal(planned.preapproval.expires_at - planned.preapproval.approved_at, 86_400_000);
  assert.equal(a.stage_approval_mode, 'owner_gate');
  await assertWaiting(b);
  const aRun = await start(a, first);
  const body = aRun.body({ value: Number(aRun.payload.task.description) + 17 });
  const key = randomUUID();
  const submissions = await Promise.all(Array.from({ length: 3 }, () => submit(a, first, body, { key })));
  for (const result of submissions) assert.deepEqual(result, submissions[0]);
  assert.equal(submissions[0].task.status, 'in_review');
  await assertWaiting(b);
  const review = reviewBody(submissions[0].task);
  const path = taskPath(a) + '/review';
  assert.equal((await request(path, { body: review, actor: first })).status, 403);
  assert.equal((await request(path, { body: { ...review, expected_version: review.expected_version - 1 }, actor: reviewer })).status, 409);
  assert.equal((await request(taskPath(a) + '/stage-approve', { body: {}, actor: first })).status, 403);
  const reviewKey = randomUUID();
  const options = { body: review, actor: reviewer, key: reviewKey };
  const lost = await request(path, { ...options, headers: { 'X-Fixture-Fault': 'lose-response' } });
  assert.equal(lost.status, 503);
  const responses = await Promise.all([request(path, options), request(path, options)]);
  const reviewed = success(responses[0]);
  assert.deepEqual(success(responses[1]), reviewed);
  assert.deepEqual(success(await request(path, options)), reviewed);
  assert.equal(reviewed.handoff_receipts.length, 1);
  const [receipt] = reviewed.handoff_receipts;
  assert.equal(receipt.approval_id, planned.preapproval.id);
  assert.equal(receipt.plan_version, 1);
  assert.equal(receipt.submitter_id, first.id);
  assert.equal(receipt.reviewer_id, reviewer.id);
  assert.equal(receipt.acting_principal, 'hub');
  assert.equal(receipt.from_assignment_id, a.active_assignment_id);
  assert.equal(receipt.to_assignment_id, b.active_assignment_id);
  assert.equal(receipt.submission_id, submissions[0].task.active_submission_id);
  const bRun = await start(b, second);
  const input = bRun.payload.unattended.input;
  assert.equal(bRun.payload.handoffs[0].stage_approval_method, 'preapproval');
  assert.equal(bRun.payload.handoffs[0].stage_approved_by, null);
  assert.equal(bRun.payload.assignment.payload_revision, 2);
  assert.equal(input.submission_id, receipt.submission_id);
  assert.equal(input.result_hash, receipt.result_hash);
  assert.deepEqual(input.result, { value: seed + 17 });
  const bResult = await submit(b, second, bRun.body({ value: input.result.value * 3 }));
  assert.equal(bResult.handoff_receipts.length, 1);
  const cRun = await start(c, last);
  const cInput = cRun.payload.unattended.input;
  assert.equal(cInput.submission_id, bResult.handoff_receipts[0].submission_id);
  assert.equal(cInput.result_hash, bResult.handoff_receipts[0].result_hash);
  const finished = await submit(c, last, cRun.body({ value: cInput.result.value - 4 }));
  assert.equal(finished.task.status, 'done');
  const saved = await db.prepare('SELECT result_json FROM unattended_submission_evidence WHERE submission_id=?').bind(finished.task.active_submission_id).first();
  assert.deepEqual(JSON.parse(saved.result_json), { value: (seed + 17) * 3 - 4 });
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id=? AND kind='assigned'").bind(b.id).first()).n, 1);

  const [pendingReview, downstream] = (await plan({ review: true })).tasks;
  const waiting = await start(pendingReview, first);
  const reviewTarget = (await submit(pendingReview, first, waiting.body({ value: seed }))).task;
  const racingReview = { actor: reviewer, key: randomUUID() };
  const raced = await Promise.all(Array.from({ length: 3 }, () =>
    post(taskPath(pendingReview) + '/review', reviewBody(reviewTarget), racingReview)));
  for (const outcome of raced) assert.deepEqual(outcome, raced[0]);
  assert.equal(raced[0].handoff_receipts[0].to_task_id, downstream.id);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id=? AND kind='assigned'").bind(downstream.id).first()).n, 1);
});

test('expiry and revocation racing a submit hold the next stage and a failed batch is retryable', async () => {
  for (const [fault, reason] of [['expire', 'approval_expired'], ['revoke', 'approval_revoked'], ['rollback', null]]) {
    const planned = await plan(), [a, b] = planned.tasks;
    const running = await start(a, first), body = running.body({ value: 123 }), key = randomUUID();
    const options = { body, key, actor: first, headers: { 'X-Fixture-Goal': planned.goal.id, 'X-Fixture-Fault': fault } };
    const response = await request(taskPath(a) + '/submit', options);
    assert.equal(response.status, fault === 'rollback' ? 409 : 200, JSON.stringify(response.value));
    await assertWaiting(b, reason);
    if (fault === 'rollback') {
      assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM task_submissions WHERE task_id=?').bind(a.id).first()).n, 0);
      assert.equal((await submit(a, first, body, { key })).handoff_receipts.length, 1);
    }
  }
});

test('wrong schema, stale revision, mismatched prior hash and replaced assignments cannot consume a link', async () => {
  for (const [reason, output, edits] of [
    ['output_schema', { value: 'wrong' }, {}],
    ['input_revision', { value: 4 }, { input_revision: 99 }],
    ['result_integrity', { value: 4 }, { result_hash: '1'.repeat(64) }]
  ]) {
    const [a, b] = (await plan()).tasks;
    const running = await start(a, first);
    await submit(a, first, running.body(output, edits));
    await assertWaiting(b, reason);
  }
  const [a, b, c] = (await plan({ count: 3 })).tasks;
  const aRun = await start(a, first);
  await submit(a, first, aRun.body({ value: 4 }));
  const bRun = await start(b, second);
  await submit(b, second, bRun.body({ value: 12 }, { previous_result_hash: '7'.repeat(64) }));
  await assertWaiting(c, 'result_integrity');
  const [stale, pending] = (await plan()).tasks;
  const old = await start(stale, first);
  const moved = await post(taskPath(stale) + '/reassign', { assignee_id: last.id, reason: 'fixture rotation' });
  assert.ok((await request(taskPath(stale) + '/submit', { body: old.body({ value: 5 }), actor: first })).status >= 400);
  const current = await start(moved.task, last);
  await submit(stale, last, current.body({ value: 5 }));
  await assertWaiting(pending, 'plan_changed');

  const editedPlan = await plan(), [parent, child] = editedPlan.tasks;
  const parentRun = await start(parent, first);
  await db.prepare("UPDATE tasks SET depends_on='[]' WHERE id=?").bind(child.id).run();
  await submit(parent, first, parentRun.body({ value: 5 }));
  await assertWaiting(child);
  const inspect = success(await request('/goals/' + editedPlan.goal.id + '/preapproval'));
  assert.equal(inspect.preapproval.invalidated_reason, 'plan_changed');
  assert.deepEqual(inspect.handoff_receipts, []);
});

test('flag off preserves receipts and owner stage approval works with older clients', async () => {
  const planned = await plan({ count: 3 }), [a, b, c] = planned.tasks;
  const aRun = await start(a, first);
  const approved = await submit(a, first, aRun.body({ value: 70 }));
  const [receipt] = approved.handoff_receipts;
  const revoke = '/goals/' + planned.goal.id + '/preapproval/revoke';
  assert.equal((await request(revoke, { body: {}, actor: first })).status, 403);
  const bRun = await start(b, second);
  await submit(b, second, bRun.body({ value: bRun.payload.unattended.input.result.value + 20 }), { headers: { 'X-Fixture-Flag-Off': '1' } });
  await assertWaiting(c, 'feature_disabled');
  await post(revoke, {});
  await post(taskPath(b) + '/stage-approve', {});
  const next = success(await request(taskPath(c) + '/assignment', { actor: last }));
  assert.equal(next.handoffs[0].stage_approval_method, 'owner');
  assert.equal(next.handoffs[0].stage_approved_by, owner.id);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM unattended_handoff_receipts WHERE approval_id=?').bind(receipt.approval_id).first()).n, 1);
  const [legacy, legacyNext] = (await plan()).tasks;
  const legacyRun = await start(legacy, first);
  const body = legacyRun.body({ value: 7 });
  delete body.unattended;
  await submit(legacy, first, body);
  await assertWaiting(legacyNext, 'missing_submission_binding');
  await post(taskPath(legacy) + '/stage-approve', {});
  assert.equal((await request(taskPath(legacyNext))).value.task.status, 'assigned');
});

test('rejection, unknown effects, changed roles and proxy submissions never open the next stage', async () => {
  const [a, b] = (await plan({ review: true })).tasks;
  const aRun = await start(a, first);
  const submitted = await submit(a, first, aRun.body({ value: 21 }));
  await post(taskPath(a) + '/review', reviewBody(submitted.task, 'changes'), { actor: reviewer });
  await assertWaiting(b);
  const [effect, effectNext] = (await plan({ review: true })).tasks;
  const effectRun = await start(effect, first);
  const effectSubmitted = await submit(effect, first, effectRun.body({ value: 21 }));
  const approvalId = 'apr_' + randomUUID().replaceAll('-', '');
  await db.batch([
    db.prepare("INSERT INTO approvals(id,task_id,requester_id,category,reason,status,attempt,created_at) VALUES(?,?,?,'external_send','Fixture','approved',1,datetime('now'))").bind(approvalId, effect.id, first.id),
    db.prepare("INSERT INTO approval_effect_leases(approval_id,effect_id,task_id,assignment_id,attempt,holder_id,request_hash,state,started_at,updated_at) VALUES(?,?,?,?,1,?,'fixture','unknown',datetime('now'),datetime('now'))").bind(approvalId, randomUUID(), effect.id, effect.active_assignment_id, first.id)
  ]);
  await post(taskPath(effect) + '/review', reviewBody(effectSubmitted.task), { actor: reviewer });
  await assertWaiting(effectNext, 'effects_or_rejection');
  const [role, roleNext] = (await plan()).tasks;
  const roleRun = await start(role, first);
  success(await request('/threads/' + room + '/roles', { method: 'PUT', body: { build: { principal_id: last.id } } }));
  await submit(role, first, roleRun.body({ value: 21 }));
  await assertWaiting(roleNext, 'role_changed');
  const [proxy, proxyNext] = (await plan()).tasks;
  const proxyRun = await start(proxy, first);
  success(await request('/task-settings', { method: 'PUT', body: { proxy_agents: [first.id] } }));
  await submit(proxy, owner, { ...proxyRun.body({ value: 21 }), on_behalf_of: first.id });
  await assertWaiting(proxyNext, 'proxy_submission');
  success(await request('/task-settings', { method: 'PUT', body: { proxy_agents: [] } }));
});

test('a retired room generation or membership change invalidates the saved policy even after restoration', async () => {
  await db.prepare('INSERT INTO executor_rooms(room_id,principal_id,enabled) VALUES(?,?,1)').bind(room, second.id).run();
  const [prior, pending] = (await plan()).tasks;
  const running = await start(prior, first);
  await db.prepare('UPDATE executor_rooms SET generation=generation+1 WHERE room_id=? AND principal_id=?').bind(room, second.id).run();
  await submit(prior, first, running.body({ value: 4 }));
  await assertWaiting(pending, 'room_generation_changed');
  const [a, b] = (await plan()).tasks;
  const aRun = await start(a, first);
  await db.batch([
    db.prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?').bind(room, second.id),
    db.prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES(?,?)').bind(room, second.id)
  ]);
  await submit(a, first, aRun.body({ value: 4 }));
  await assertWaiting(b, 'membership_changed');
});

test('the existing assignment trigger wakes an authenticated local receiver with the pinned revision', async () => {
  await db.batch([
    db.prepare('UPDATE executor_settings SET enabled=1 WHERE id=1'),
    ...[first, second].flatMap(agent => [
      db.prepare("INSERT INTO executor_targets(principal_id,runtime,enabled) VALUES(?,'dots',1)").bind(agent.id),
      db.prepare('INSERT INTO executor_rooms(room_id,principal_id,enabled) VALUES(?,?,1) ON CONFLICT(room_id,principal_id) DO UPDATE SET enabled=1').bind(room, agent.id)
    ])
  ]);
  const seed = randomInt(20_000, 90_000);
  const planned = await plan({ seed }), [a, b] = planned.tasks;
  const list = async actor => success(await request('/receiver/executions', { actor })).items;
  const run = async (task, actor, calculate) => {
    const found = (await list(actor)).find(item => item.task_id === task.id);
    assert.ok(found);
    const { event_id, principal_id, assignment_id, expires_at } = found;
    assert.equal(principal_id, actor.id);
    assert.equal(assignment_id, task.active_assignment_id);
    await post('/receiver/executions/' + event_id + '/observe', { event_id, principal_id, assignment_id, expires_at }, { actor, status: 201 });
    const lease = await post('/receiver/lease', { holder: randomUUID() }, { actor });
    const execution = await start(task, actor, { eventId: event_id, fence: lease.fence });
    assert.equal(execution.payload.assignment.payload_revision, found.payload_revision);
    const result = await submit(task, actor, execution.body(calculate(execution.payload)), { headers: { 'X-AgentPeerChat-Receiver': lease.fence } });
    const ack = await post('/receiver/executions/' + event_id + '/ack', {}, { actor });
    assert.ok(Date.parse(ack.acknowledged_at));
    return result;
  };
  assert.ok(!(await list(second)).some(item => item.task_id === b.id));
  const submitted = await run(a, first, payload => ({ value: Number(payload.task.description) + 2 }));
  const [receipt] = submitted.handoff_receipts;
  const next = await run(b, second, payload => {
    assert.equal(payload.unattended.input.result_hash, receipt.result_hash);
    assert.equal(payload.assignment.payload_revision, 2);
    return { value: payload.unattended.input.result.value * 11 };
  });
  const output = await db.prepare('SELECT result_json FROM unattended_submission_evidence WHERE submission_id=?').bind(next.task.active_submission_id).first();
  assert.deepEqual(JSON.parse(output.result_json), { value: (seed + 2) * 11 });
  const status = success(await request('/goals/' + planned.goal.id + '/preapproval'));
  assert.deepEqual(status.handoff_receipts, [receipt]);
});
