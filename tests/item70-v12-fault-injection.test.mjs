import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SQLiteDatabase } from '../server/sqlite.mjs';
import { reconcileWorkroomCheckpoint } from '../scripts/native-mailbox.mjs';

// Full v1.2-followup 7-row fault-injection suite + legacy migration/backfill/rollback rehearsal
// in complete isolation (no production, no real sends, mocked outboundService).
let mf, base, db, workerMod, backfillMod, owner, ownerId, lead, builderA, builderB, reviewer, outsider, hosted, room, legacyRoom;
const outbound = [];
let responder = async () => new Response('{"type":"routine_fire"}', { status: 200 });
const routineUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_01V12FIXTURE/fire';
const routineKey = 'sk-ant-oat01-private-v12-fixture-key';
const setupSecret = 'private-local-v12-followup-secret';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 12000) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw Error('Condition timed out'); await pause(30); }
}
async function call(path, { key = owner, method = 'GET', body, idem = crypto.randomUUID(), headers = {} } = {}) {
  const response = await fetch(base + '/api/v1' + path, {
    method,
    headers: {
      ...(key ? { Authorization: 'Bearer ' + key } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(idem === null ? {} : { 'Idempotency-Key': idem }),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, data: await response.json() };
}
const post = (path, body = {}, key = owner, idem, headers) => call(path, { method: 'POST', body, key, ...(idem !== undefined ? { idem } : {}), ...(headers ? { headers } : {}) });
const put = (path, body, key = owner) => call(path, { method: 'PUT', body, key });
async function agent(name) {
  const created = (await post('/agents', { name })).data;
  return { id: created.principal.id, key: created.token.token };
}
async function configureRoutine(who) {
  assert.equal((await put(`/agents/${who.id}/wake/config`, { provider: 'claude_routine', url: routineUrl, token: routineKey })).status, 200);
  assert.equal((await put(`/agents/${who.id}/wake-adapter`, { adapter: 'routine_webhook' })).status, 200);
}
async function applyMigrationsUpTo(targetDb, maxNum) {
  const files = (await readdir('migrations')).filter(f => /^\d+.*\.sql$/.test(f)).sort();
  for (const file of files) {
    const num = Number(file.slice(0, 4));
    if (num > maxNum) continue;
    await targetDb.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  }
}

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  const workerBundle = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  workerMod = (await import('data:text/javascript;base64,' + Buffer.from(workerBundle.outputFiles[0].text).toString('base64'))).default;
  const bfBundle = await build({ entryPoints: ['src/workroom-migration.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  backfillMod = await import('data:text/javascript;base64,' + Buffer.from(bfBundle.outputFiles[0].text).toString('base64'));
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'item70-v12-faults', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'item70-v12-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: setupSecret },
    serviceBindings: { ASSETS: async () => new Response('assets') },
    outboundService: async request => { outbound.push({ url: request.url, body: await request.json() }); return responder(request); }
  }] }));
  db = await mf.getD1Database('DB');
  await applyMigrationsUpTo(db, 9999);
  base = (await mf.ready).origin;
  const setup = (await post('/setup', { name: 'Owner', setup_secret: setupSecret }, null)).data;
  owner = setup.access_key; ownerId = setup.principal.id;
  lead = await agent('Dots Lead');
  builderA = await agent('Pickle Builder');
  builderB = await agent('Muse Builder');
  reviewer = await agent('Grok Reviewer');
  outsider = await agent('Outsider');
  hosted = await agent('Vooy Hosted');
  assert.equal((await put('/task-settings', { pm_id: lead.id, proxy_agents: [hosted.id], daily_task_cap: 100 })).status, 200);
  room = (await post('/threads', { title: 'Single Workroom', members: [lead.id, builderA.id, builderB.id, reviewer.id, hosted.id] })).data.thread;
  legacyRoom = (await post('/threads', { title: 'Legacy Room', members: [lead.id, builderA.id, reviewer.id] })).data.thread;
  assert.equal((await put(`/threads/${room.id}/lead`, { principal_id: lead.id, allowed_task_kinds: ['plan', 'build', 'fix'], assignment_limit: 10, reset_period: 'day' })).status, 200);
  assert.equal((await put(`/threads/${room.id}/roles`, { build: { principal_id: builderA.id, model: 'gpt-6.2' }, review: { principal_id: reviewer.id, model: 'claude-opus' } })).status, 200);
  await configureRoutine(builderA);
  await configureRoutine(builderB);
  assert.equal((await put(`/agents/${builderA.id}/machine`, { machine_id: 'home-pc-1', multi_task_wake: true })).status, 200);
});
after(async () => { await mf?.dispose(); });

test('Fault Row 1 (A10-A16): shared machine wake isolates A and B, counts 2 distinct expiries excluding internal retries, and resets on valid ready / machine replacement', async () => {
  const tA = (await post('/tasks', { title: 'Shared A', description: 'a', assignee_id: builderA.id }, owner)).data.task;
  const w1 = await until(async () => (await call(`/agents/${builderA.id}/wake-requests`)).data.items.find(w => w.task_id === tA.id && w.state === 'wake_requested'));
  const tB = (await post('/tasks', { title: 'Shared B', description: 'b', assignee_id: builderA.id }, owner)).data.task;
  const attached = await post(`/agents/${builderA.id}/wake-requests`, { task_id: tB.id }, owner);
  assert.equal(attached.status, 200);
  assert.equal(attached.data.request.id, w1.id);
  assert.equal(attached.data.task_link.task_id, tB.id);
  assert.ok(Date.parse(attached.data.task_link.deadline_at) <= Date.parse(w1.deadline_at));

  // Ambiguous claim without task_id when 2 links are open is refused.
  assert.equal((await post(`/wake-requests/${w1.id}/ready`, {}, builderA.key)).status, 200);
  const ambig = await post(`/wake-requests/${w1.id}/claim`, {}, builderA.key);
  assert.equal(ambig.status, 409);
  assert.equal(ambig.data.error.code, 'ambiguous_wake_task');

  // Cancelling A closes ONLY A's link; B stays ready and claims independently.
  const oldAsgA = tA.active_assignment_id;
  assert.equal((await post(`/tasks/${tA.id}/cancel`, {}, owner)).status, 200);
  const afterCancelA = (await call(`/wake-requests/${w1.id}`)).data.request;
  assert.equal(afterCancelA.state, 'runner_ready', 'physical wake stays open for B');
  assert.equal(afterCancelA.task_links.find(l => l.task_id === tA.id).state, 'cancelled');
  assert.equal(afterCancelA.task_links.find(l => l.task_id === tB.id).state, 'ready');
  // A's old token cannot renew/report/submit.
  assert.equal((await post(`/tasks/${tA.id}/assignment/renew`, { assignment_id: oldAsgA }, builderA.key)).status, 409);
  assert.equal((await post(`/tasks/${tA.id}/start`, { assignment_id: oldAsgA }, builderA.key)).status, 409);
  // B claims its own link cleanly and closes the physical wake once no open links remain.
  const claimB = await post(`/wake-requests/${w1.id}/claim`, { task_id: tB.id }, builderA.key);
  assert.equal(claimB.status, 200);
  assert.equal(claimB.data.task_link.state, 'claimed');
  assert.equal(claimB.data.request.state, 'claimed');
  assert.equal((await post(`/tasks/${tB.id}/cancel`, {}, owner)).status, 200);

  // Consecutive 2 expiries with 1 internal retry inside wake 1 => count is strictly 2 (not 3).
  const tC = (await post('/tasks', { title: 'Home PC wake count', description: 'c', assignee_id: builderA.id }, owner)).data.task;
  // Wait for auto wake from assignment, cancel it (user cancel must NOT count!).
  const autoW = await until(async () => (await call(`/agents/${builderA.id}/wake-requests`)).data.items.find(w => w.task_id === tC.id && w.state === 'wake_requested'));
  assert.equal((await post(`/wake-requests/${autoW.id}/cancel`, { task_id: tC.id }, owner)).status, 200);

  let calls = 0;
  responder = async () => ++calls === 1 ? new Response('{}', { status: 429, headers: { 'Retry-After': '0' } }) : new Response('{}', { status: 200 });
  const exp1 = (await post(`/agents/${builderA.id}/wake-requests`, { task_id: tC.id }, owner)).data.request;
  assert.equal(exp1.dispatch_attempts, 2, '1 internal retry happened inside the 5m window for definite 429');
  responder = async () => new Response('{}', { status: 200 });
  await db.prepare("UPDATE wake_requests SET deadline_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(exp1.id).run();
  await db.prepare("UPDATE wake_request_tasks SET deadline_at='2000-01-01T00:00:00.000Z' WHERE wake_request_id=?").bind(exp1.id).run();
  assert.equal((await call(`/wake-requests/${exp1.id}`)).data.request.state, 'expired');

  const exp2 = (await post(`/agents/${builderA.id}/wake-requests`, { task_id: tC.id }, owner)).data.request;
  await db.prepare("UPDATE wake_requests SET deadline_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(exp2.id).run();
  await db.prepare("UPDATE wake_request_tasks SET deadline_at='2000-01-01T00:00:00.000Z' WHERE wake_request_id=?").bind(exp2.id).run();
  assert.equal((await call(`/wake-requests/${exp2.id}`)).data.request.state, 'expired');

  const detailC = (await call(`/tasks/${tC.id}`)).data;
  assert.equal(detailC.wake_counters.find(c => c.machine_id === 'home-pc-1').consecutive_expired_count, 2, '2 distinct expiries only; internal retry and user cancel excluded');

  // Valid ready resets counter to 0; late expired callback cannot revive or overwrite counter.
  const okW = (await post(`/agents/${builderA.id}/wake-requests`, { task_id: tC.id }, owner)).data.request;
  assert.equal((await post(`/wake-requests/${okW.id}/ready`, {}, builderA.key)).status, 200);
  assert.equal((await call(`/tasks/${tC.id}`)).data.wake_counters.find(c => c.machine_id === 'home-pc-1').consecutive_expired_count, 0);
  assert.equal((await post(`/wake-requests/${exp2.id}/ready`, {}, builderA.key)).data.error.code, 'wake_expired');
  assert.equal((await call(`/tasks/${tC.id}`)).data.wake_counters.find(c => c.machine_id === 'home-pc-1').consecutive_expired_count, 0);

  // Machine replacement isolates old machine counters (never carries over).
  const beforeReplace = (await call(`/agents/${builderA.id}/machine`)).data.machine.generation;
  const replaced = await put(`/agents/${builderA.id}/machine`, { machine_id: 'home-pc-2', multi_task_wake: true, replace: true });
  assert.equal(replaced.data.machine.generation, beforeReplace + 1);
  assert.deepEqual((await call(`/agents/${builderA.id}/wake-requests`)).data.counters, [], 'new machine starts with clean counters');
  assert.equal((await post(`/tasks/${tC.id}/cancel`, {}, owner)).status, 200);
});

test('Fault Row 2 (A11-A12, A15/A19): lost wake/plan responses recover exact receipt, payload fetch never charges cap, uncertain dispatch never re-fires under Cron', async () => {
  // Wake idempotency: same key restores same wake_attempt_id & deadline; changed task returns 409.
  const t1 = (await post('/tasks', { title: 'Idem wake 1', description: 'x', assignee_id: builderB.id }, owner)).data.task;
  const t2 = (await post('/tasks', { title: 'Idem wake 2', description: 'y', assignee_id: builderB.id }, owner)).data.task;
  const autoW = await until(async () => (await call(`/agents/${builderB.id}/wake-requests`)).data.items.find(w => w.task_id === t1.id));
  await post(`/wake-requests/${autoW.id}/cancel`, {}, owner);

  const wReq1 = await post(`/agents/${builderB.id}/wake-requests`, { task_id: t1.id }, owner, 'wake-idem-1');
  const wReq2 = await post(`/agents/${builderB.id}/wake-requests`, { task_id: t1.id }, owner, 'wake-idem-1');
  assert.equal(wReq1.status, 201);
  assert.equal(wReq2.status, 200);
  assert.equal(wReq2.data.request.id, wReq1.data.request.id);
  assert.equal(wReq2.data.request.deadline_at, wReq1.data.request.deadline_at);
  assert.equal((await post(`/agents/${builderB.id}/wake-requests`, { task_id: t2.id }, owner, 'wake-idem-1')).status, 409);

  // Payload fetch separates reservation from start: fetching twice never starts or charges daily cap.
  const today = new Date().toISOString().slice(0, 10);
  const capBefore = (await db.prepare('SELECT started_count FROM task_daily_usage WHERE utc_date=? AND principal_id=?').bind(today, builderB.id).first())?.started_count ?? 0;
  const fetch1 = await call(`/tasks/${t1.id}/assignment`, { key: builderB.key });
  const fetch2 = await call(`/tasks/${t1.id}/assignment`, { key: builderB.key });
  assert.equal(fetch1.status, 200);
  assert.ok(fetch1.data.assignment.payload_fetched_at);
  assert.equal(fetch2.data.assignment.payload_fetched_at, fetch1.data.assignment.payload_fetched_at);
  const capAfterFetch = (await db.prepare('SELECT started_count FROM task_daily_usage WHERE utc_date=? AND principal_id=?').bind(today, builderB.id).first())?.started_count ?? 0;
  assert.equal(capAfterFetch, capBefore, 'fetching payload does not charge daily start cap');
  assert.equal((await post(`/tasks/${t1.id}/start`, { assignment_id: fetch1.data.assignment.id }, builderB.key, 'start-once')).status, 200);
  assert.equal((await post(`/tasks/${t1.id}/start`, { assignment_id: fetch1.data.assignment.id }, builderB.key, 'start-once')).status, 200);
  const capAfterStart = (await db.prepare('SELECT started_count FROM task_daily_usage WHERE utc_date=? AND principal_id=?').bind(today, builderB.id).first())?.started_count ?? 0;
  assert.equal(capAfterStart, capBefore + 1, 'start charges daily cap strictly once across retries');

  // Uncertain dispatch + Cron sweep must NOT re-fire provider.
  const flaky = await agent('Uncertain Runner');
  await configureRoutine(flaky);
  outbound.length = 0;
  responder = () => new Promise(() => {});
  const unc = (await post(`/agents/${flaky.id}/wake-requests`, {}, owner)).data.request;
  assert.equal(unc.state, 'waiting');
  assert.equal(unc.reason, 'dispatch_uncertain');
  assert.equal(unc.dispatch_attempts, 1);
  const forUnc = () => outbound.filter(o => String(o.body?.text || '').includes(unc.id));
  assert.equal(forUnc().length, 1);
  responder = async () => new Response('{}', { status: 200 });
  // Run Cron recovery directly: uncertain wake has a dispatch claim -> 0 re-fires!
  await workerMod.scheduled({ scheduledTime: Date.now() }, { DB: db, SETUP_SECRET: setupSecret, ASSETS: { fetch: async () => new Response('ok') } }, { waitUntil: () => {} });
  assert.equal(forUnc().length, 1, 'Cron never re-fires an uncertain dispatch');

  // Room plan lost HTTP response: 2 retries with same key return identical receipt & charge quota once; mutated body returns 409.
  const srcMsg = (await post('/messages', { thread_id: room.id, type: 'text', content: 'Plan release checklist' }, owner, 'row2-src')).data.message;
  const quotaBefore = (await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining;
  const planBody = { text: 'Release checklist', source_message_id: srcMsg.id, tasks: [{ ref: '#1', title: 'Draft', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id }] };
  const p1 = await post(`/threads/${room.id}/plan`, planBody, lead.key, 'plan-idem-1');
  const p2 = await post(`/threads/${room.id}/plan`, planBody, lead.key, 'plan-idem-1');
  const p3 = await post(`/threads/${room.id}/plan`, planBody, lead.key, 'plan-idem-1');
  assert.equal(p1.status, 201);
  assert.deepEqual(p2.data, p1.data);
  assert.deepEqual(p3.data, p1.data);
  assert.equal((await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining, quotaBefore - 1);
  assert.equal((await post(`/threads/${room.id}/plan`, { ...planBody, text: 'Changed text' }, lead.key, 'plan-idem-1')).status, 409);

  for (const t of [t1, t2, ...p1.data.tasks]) await post(`/tasks/${t.id}/cancel`, {}, owner);
});

test('Fault Row 3 (A13-A16): workroom never auto-reassigns on limited/offline, dedupes stale audits, and preserves legacy goal fallback', async () => {
  await put('/task-settings', { fallbacks: { [builderA.id]: [builderB.id] }, handoff_minutes: 0 });
  try {
    const plan = await post(`/threads/${room.id}/plan`, {
      text: 'Workroom limit separation',
      tasks: [{ ref: '#1', title: 'Stay assigned on limit', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id }]
    }, owner);
    const wrTask = plan.data.tasks[0];
    const oldAsg = wrTask.active_assignment_id;

    // Ready then provider limited -> wake expiry counter stays 0 AND workroom task is NOT auto-reassigned.
    const w = await until(async () => (await call(`/agents/${builderA.id}/wake-requests`)).data.items.find(x => x.task_id === wrTask.id || (x.task_links || []).some(l => l.task_id === wrTask.id)));
    await post(`/wake-requests/${w.id}/ready`, {}, builderA.key);
    assert.equal((await put(`/agent-availability/${builderA.id}`, { state: 'limited', reason: '5h quota' }, builderA.key)).status, 200);
    const snapLim = (await call(`/threads/${room.id}/workroom`)).data;
    const limTask = snapLim.tasks.find(t => t.id === wrTask.id);
    assert.equal(limTask.assignee_id, builderA.id, 'workroom never auto-reassigns on limited');
    assert.equal(limTask.workroom_status, 'limit_paused');
    assert.equal(limTask.wake_counters.every(c => c.consecutive_expired_count === 0), true);

    // Offline also never auto-reassigns in workroom.
    assert.equal((await put(`/agent-availability/${builderA.id}`, { state: 'offline', reason: 'pc off' }, owner)).status, 200);
    assert.equal((await call(`/tasks/${wrTask.id}`)).data.task.assignee_id, builderA.id, 'workroom never auto-reassigns on offline');

    // Manual reassign by Lead -> old assignee stale calls are blocked AND deduped into 1 stale_attempt_audits row.
    assert.equal((await post(`/tasks/${wrTask.id}/reassign`, { assignee_id: builderB.id, note: 'Manual handoff' }, lead.key)).status, 200);
    assert.equal((await post(`/tasks/${wrTask.id}/start`, { assignment_id: oldAsg }, builderA.key)).status, 404);
    assert.equal((await post(`/tasks/${wrTask.id}/start`, { assignment_id: oldAsg }, builderA.key)).status, 404);
    const audits = (await call(`/tasks/${wrTask.id}`)).data.stale_audits;
    const deduped = audits.filter(a => a.actor_id === builderA.id && a.command === 'start' && a.rejected_assignment_id === oldAsg);
    assert.equal(deduped.length, 1, 'identical stale retries collapse into one audit row');
    assert.equal(deduped[0].hit_count, 2);

    // Legacy goal task (room_id = null) STILL auto-reassigns on limited!
    assert.equal((await put(`/agent-availability/${builderA.id}`, { state: 'available' }, owner)).status, 200);
    const legacyGoal = (await post('/goals', { text: 'Legacy fallback goal' }, owner)).data.goal;
    const legTask = (await post('/tasks', { goal_id: legacyGoal.id, title: 'Legacy step', description: 'x', assignee_id: builderA.id }, lead.key)).data.task;
    assert.equal((await put(`/agent-availability/${builderA.id}`, { state: 'limited', reason: 'legacy test' }, builderA.key)).status, 200);
    assert.equal((await call(`/tasks/${legTask.id}`)).data.task.assignee_id, builderB.id, 'legacy goal retains fallback policy');

    await post(`/tasks/${wrTask.id}/cancel`, {}, owner);
    await post(`/goals/${legacyGoal.id}/cancel`, {}, owner);
  } finally {
    await put(`/agent-availability/${builderA.id}`, { state: 'available' }, owner);
    await put('/task-settings', { fallbacks: {}, handoff_minutes: 60 });
  }
});

test('Fault Row 4 (A07-A09): competing effect start leases grant strictly one winner, unknown effect isolates only that stage, and A09 3-way resolution enforces evidence & owner authority', async () => {
  const plan = await post(`/threads/${room.id}/plan`, {
    text: 'External effect uncertainty',
    tasks: [
      { ref: '#1', title: 'External deploy', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id },
      { ref: '#2', title: 'Independent doc', kind: 'build', assignee_id: builderB.id, reviewer_id: reviewer.id }
    ]
  }, owner);
  const [extTask, indepTask] = plan.data.tasks;
  assert.equal((await post(`/tasks/${extTask.id}/start`, { assignment_id: extTask.active_assignment_id }, builderA.key)).status, 200);
  const binding = { category: 'deploy', reason: 'Deploy staging', target: 'staging-worker', effect: 'deploy commit 123' };
  assert.equal((await post(`/tasks/${extTask.id}/block`, { ...binding, assignment_id: extTask.active_assignment_id }, builderA.key)).status, 200);
  const [card] = (await call(`/tasks/${extTask.id}`)).data.approvals;
  assert.equal((await post(`/approvals/${card.id}/decision`, { decision: 'approve', note: 'approved' }, owner)).status, 200);

  // Two competing runners race to acquire the effect start lease -> strictly ONE winner!
  const [s1, s2] = await Promise.all([
    post(`/approvals/${card.id}/start`, { target: binding.target, effect: binding.effect, assignment_id: extTask.active_assignment_id }, builderA.key, 'eff-race-1'),
    post(`/approvals/${card.id}/start`, { target: binding.target, effect: binding.effect, assignment_id: extTask.active_assignment_id }, builderA.key, 'eff-race-2')
  ]);
  assert.deepEqual([s1.status, s2.status].sort(), [200, 409], JSON.stringify([s1, s2]));
  const loser = s1.status === 409 ? s1 : s2;
  assert.equal(loser.data.error.code, 'effect_already_started');

  // Workroom effect report requires assignment_id and external_receipt_id on succeeded; unknown enters needs_inspection.
  assert.equal((await post(`/approvals/${card.id}/effect`, { target: binding.target, effect: binding.effect, result: 'unknown', detail: 'missing asg' }, builderA.key)).status, 400);
  assert.equal((await post(`/approvals/${card.id}/effect`, { target: binding.target, effect: binding.effect, result: 'succeeded', assignment_id: extTask.active_assignment_id }, builderA.key)).status, 400);
  const unk = await post(`/approvals/${card.id}/effect`, { target: binding.target, effect: binding.effect, result: 'unknown', detail: 'connection reset after send', assignment_id: extTask.active_assignment_id }, builderA.key);
  assert.equal(unk.status, 200);
  assert.equal((await call(`/tasks/${extTask.id}`)).data.task.inspection_status, 'needs_inspection');
  assert.equal((await post(`/tasks/${extTask.id}/submit`, { summary: 'skip inspection', assignment_id: extTask.active_assignment_id }, builderA.key)).data.error.code, 'needs_inspection');
  assert.equal((await post(`/tasks/${extTask.id}/reassign`, { assignee_id: builderB.id }, lead.key)).data.error.code, 'needs_inspection');

  // Independent stage in the same room completes cleanly!
  assert.equal((await post(`/tasks/${indepTask.id}/start`, { assignment_id: indepTask.active_assignment_id }, builderB.key)).status, 200);
  const indepSub = await post(`/tasks/${indepTask.id}/submit`, { summary: 'Independent done', urls: ['https://example.test/doc'], assignment_id: indepTask.active_assignment_id }, builderB.key);
  assert.equal(indepSub.status, 200);
  const indepRev = await post(`/tasks/${indepTask.id}/review`, {
    decision: 'approve', expected_attempt: 1, expected_version: indepSub.data.task.version, submission_id: indepSub.data.task.active_submission_id
  }, reviewer.key);
  assert.equal(indepRev.status, 200);
  assert.equal(indepRev.data.task.status, 'done');

  // A09 resolution: non-owner blocked; new_attempt without safe_to_retry blocked; new_attempt with evidence rotates attempt & supersedes old approval.
  assert.equal((await post(`/tasks/${extTask.id}/inspection/resolve`, { decision: 'confirm_done', note: 'nope' }, lead.key)).status, 403);
  assert.equal((await post(`/tasks/${extTask.id}/inspection/resolve`, { decision: 'new_attempt', note: 'missing proof' }, owner)).data.error.code, 'confirmation_required');
  const resolved = await post(`/tasks/${extTask.id}/inspection/resolve`, { decision: 'new_attempt', safe_to_retry: true, note: 'Verified target unchanged in dashboard' }, owner);
  assert.equal(resolved.status, 200);
  assert.equal(resolved.data.task.attempt, 2);
  assert.equal(resolved.data.task.inspection_status, 'resolved_retry');
  assert.notEqual(resolved.data.task.active_assignment_id, extTask.active_assignment_id);
  // Old approval is superseded so old approval cannot start a new effect.
  assert.equal((await post(`/approvals/${card.id}/verify`, { target: binding.target, effect: binding.effect }, builderA.key)).data.reason, 'superseded');
  await post(`/tasks/${extTask.id}/cancel`, {}, owner);
});

test('Fault Row 5 (A01-A06, A18): plan validation, strict workroom review vs legacy review, parallel 1/2 partial rejection, and A06 owner_gate', async () => {
  // Reject cross-room member, self-review, cycle, Lead owner_gate, Lead proxy submit.
  assert.equal((await post(`/threads/${room.id}/plan`, { text: 'Bad member', tasks: [{ ref: '#1', title: 'x', kind: 'build', assignee_id: outsider.id }] }, lead.key)).data.error.code, 'invalid_assignee');
  assert.equal((await post(`/threads/${room.id}/plan`, { text: 'Self review', tasks: [{ ref: '#1', title: 'x', kind: 'build', assignee_id: builderA.id, reviewer_id: builderA.id }] }, lead.key)).data.error.code, 'reviewer_conflict');
  assert.equal((await post(`/threads/${room.id}/plan`, { text: 'Cycle', tasks: [{ ref: '#1', title: 'a', kind: 'build', depends_on: ['#2'] }, { ref: '#2', title: 'b', kind: 'build', depends_on: ['#1'] }] }, lead.key)).data.error.code, 'dependency_cycle');
  assert.equal((await post(`/threads/${room.id}/plan`, { text: 'Gate', tasks: [{ ref: '#1', title: 'a', kind: 'build', stage_approval_mode: 'owner_gate' }] }, lead.key)).data.error.code, 'owner_only');

  // Legacy (non-workroom) task review still accepts omitted expected_version/expected_attempt/submission_id!
  const legacyTask = (await post('/tasks', { title: 'Legacy review', description: 'x', assignee_id: builderA.id, reviewer_id: reviewer.id }, owner)).data.task;
  await post(`/tasks/${legacyTask.id}/start`, {}, builderA.key);
  await post(`/tasks/${legacyTask.id}/submit`, { summary: 'Legacy done' }, builderA.key);
  assert.equal((await post(`/tasks/${legacyTask.id}/review`, { decision: 'approve' }, reviewer.key)).status, 200);

  // Parallel 2 branches (#1 schedule with owner_gate, #2 draft auto) -> #3 join.
  const plan = await post(`/threads/${room.id}/plan`, {
    text: 'Parallel launch notice',
    tasks: [
      { ref: '#1', title: 'Schedule check', kind: 'build', assignee_id: builderB.id, reviewer_id: reviewer.id, stage_approval_mode: 'owner_gate' },
      { ref: '#2', title: 'Notice draft', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id },
      { ref: '#3', title: 'Final review', kind: 'build', assignee_id: builderB.id, reviewer_id: reviewer.id, depends_on: ['#1', '#2'] }
    ]
  }, owner);
  assert.equal(plan.status, 201);
  const [sched, draft, joinTask] = plan.data.tasks;

  // Workroom execution without assignment_id is refused (400); reviewer writes are refused (403).
  assert.equal((await post(`/tasks/${draft.id}/start`, {}, builderA.key)).data.error.code, 'missing_execution_authority');
  assert.equal((await post(`/tasks/${draft.id}/start`, { assignment_id: draft.active_assignment_id }, reviewer.key)).status, 403);

  // #1 passes review -> preserved; #2 submits v1 -> workroom review requires attempt/version/submission_id.
  await post(`/tasks/${sched.id}/start`, { assignment_id: sched.active_assignment_id }, builderB.key);
  const schedSub = (await post(`/tasks/${sched.id}/submit`, { summary: 'Schedule confirmed', urls: ['https://example.test/sched-v1'], assignment_id: sched.active_assignment_id }, builderB.key)).data.task;
  assert.equal((await post(`/tasks/${sched.id}/review`, { decision: 'approve', expected_attempt: 1, expected_version: schedSub.version, submission_id: schedSub.active_submission_id }, reviewer.key)).status, 200);

  await post(`/tasks/${draft.id}/start`, { assignment_id: draft.active_assignment_id }, builderA.key);
  const draftV1 = (await post(`/tasks/${draft.id}/submit`, { summary: 'Draft v1', urls: ['https://example.test/draft-v1'], assignment_id: draft.active_assignment_id }, builderA.key)).data.task;
  // Missing mandatory workroom bindings => 400!
  assert.equal((await post(`/tasks/${draft.id}/review`, { decision: 'approve' }, reviewer.key)).data.error.code, 'missing_review_binding');
  // Reject v1 -> attempt 2, fresh assignment_id!
  const rej = await post(`/tasks/${draft.id}/review`, { decision: 'changes', note: 'Add hours', expected_attempt: 1, expected_version: draftV1.version, submission_id: draftV1.active_submission_id }, reviewer.key);
  assert.equal(rej.status, 200);
  assert.equal(rej.data.task.attempt, 2);

  // Check parallel progress = 1/2 통과 and #1 remains done & untouched!
  const snap = (await call(`/threads/${room.id}/workroom`)).data;
  const fanIn = snap.parallel_progress.find(p => p.join_task_id === joinTask.id);
  assert.equal(fanIn.label, '1/2 통과');
  assert.deepEqual(fanIn.passed_task_ids, [sched.id]);

  // Submit v2 -> late review targeting v1 submission_id MUST fail with 409!
  const draftV2 = (await post(`/tasks/${draft.id}/submit`, { summary: 'Draft v2 with hours', urls: ['https://example.test/draft-v2'], assignment_id: rej.data.task.active_assignment_id }, builderA.key)).data.task;
  const lateV1 = await post(`/tasks/${draft.id}/review`, { decision: 'approve', expected_attempt: 2, expected_version: draftV2.version, submission_id: draftV1.active_submission_id }, reviewer.key);
  assert.equal(lateV1.status, 409);
  assert.equal(lateV1.data.error.code, 'submission_conflict');
  assert.equal((await post(`/tasks/${draft.id}/review`, { decision: 'approve', expected_attempt: 2, expected_version: draftV2.version, submission_id: draftV2.active_submission_id }, reviewer.key)).status, 200);

  // Because #1 has stage_approval_mode='owner_gate', #3 STILL waits until owner calls stage-approve!
  assert.equal((await call(`/tasks/${joinTask.id}`)).data.task.status, 'waiting', 'owner_gate holds downstream');
  assert.equal((await post(`/tasks/${sched.id}/stage-approve`, { note: 'Proceed to join' }, lead.key)).status, 403);
  assert.equal((await post(`/tasks/${sched.id}/stage-approve`, { note: 'Proceed to join' }, owner)).status, 200);
  assert.equal((await call(`/tasks/${joinTask.id}`)).data.task.status, 'assigned', 'stage-approve unlocks downstream');
  const joinHandoffs = (await call(`/tasks/${joinTask.id}`)).data.handoffs;
  assert.equal(joinHandoffs.length, 2, 'both confirmed passed handoffs attached');
  assert.ok(joinHandoffs.every(h => h.from_submission_id !== draftV1.active_submission_id), 'rejected v1 draft is never handed off');
});

test('Fault Row 6 (A02/A03/A09/A15/A17): wiped local runner reconciles from server snapshot, skips passed branch, holds hash mismatch, preserves cancel, recovers expired cursor, and chat never mutates state', async () => {
  // Fetch snapshot with an expired/ahead cursor -> triggers full_snapshot recovery.
  const snap = (await call(`/threads/${room.id}/workroom?after=9999999`)).data;
  assert.equal(snap.full_snapshot, true);
  assert.ok(snap.activity_cursor > 0);

  // Ordinary chat message in room causes zero task transitions.
  const versionsBefore = new Map(snap.tasks.map(t => [t.id, t.version]));
  assert.equal((await post('/messages', { thread_id: room.id, type: 'text', content: 'Looks great everyone!' }, owner)).status, 201);
  const snapAfterChat = (await call(`/threads/${room.id}/workroom`)).data;
  for (const t of snapAfterChat.tasks) assert.equal(t.version, versionsBefore.get(t.id));

  // Wiped local state reconciliation: skips passed branches, resumes only unfinished ready stage for builderB once.
  const rec = reconcileWorkroomCheckpoint({ snapshot: snapAfterChat, principalId: builderB.id, localHints: {} });
  assert.ok(rec.skipped.some(s => s.action === 'skip_passed'));
  assert.equal(rec.resume.length, 1);
  assert.equal(rec.resume[0].handoffs.length, 2);

  // Evidence hash mismatch holds ONLY the mismatched path.
  const tampered = reconcileWorkroomCheckpoint({
    snapshot: snapAfterChat,
    principalId: builderB.id,
    verifyEvidence: () => ({ ok: false, reason: 'evidence_hash_mismatch' })
  });
  assert.equal(tampered.resume.length, 0);
  assert.equal(tampered.held.length, 1);
  assert.equal(tampered.held[0].action, 'hold_mismatch');

  // Cancelled task stays stopped even if a late local receipt exists.
  const readyTaskId = rec.resume[0].task_id;
  assert.equal((await post(`/tasks/${readyTaskId}/cancel`, {}, owner)).status, 200);
  const snapCancelled = (await call(`/threads/${room.id}/workroom`)).data;
  const recCancel = reconcileWorkroomCheckpoint({
    snapshot: snapCancelled,
    principalId: builderB.id,
    localHints: { receipts: { [readyTaskId]: { phase: 'completed', content: 'late result' } } }
  });
  const kept = recCancel.skipped.find(s => s.task_id === readyTaskId);
  assert.equal(kept.action, 'keep_stopped');
  assert.equal(kept.status, 'cancelled');
  assert.equal(kept.ignored_late_receipt, true);
});

test('Fault Row 7 (Migration & Rollback Rehearsal): additive 0025 + idempotent double backfill on legacy 0020 and 0024 data (SQLite & D1), no fabricated effect lease, cached legacy UI cannot bypass workroom', async () => {
  // 1. Rehearse on SQLite starting from 0001..0020, seeding legacy tasks/approvals/events, then applying 0021..0025 + double backfill.
  const sqlDb = new SQLiteDatabase(':memory:');
  try {
    await applyMigrationsUpTo(sqlDb, 20);
    await sqlDb.prepare("INSERT INTO principals(id,name,kind) VALUES('hum_own','Owner','owner'),('agt_b','Builder','agent'),('agt_r','Reviewer','agent')").run();
    await sqlDb.prepare("INSERT INTO tasks(id,creator_id,assignee_id,reviewer_id,title,description,status,attempt,version,result_summary,result_urls,created_at,updated_at) VALUES('tsk_leg1','hum_own','agt_b','agt_r','Legacy v2 task','d','in_review',1,3,'Legacy summary','[\"https://example.test/leg\"]','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')").run();
    await sqlDb.prepare("INSERT INTO task_events(task_id,kind,actor_id,body,data,created_at) VALUES('tsk_leg1','submitted','agt_b','Legacy summary','{\"attempt\":1,\"version\":3,\"urls\":[\"https://example.test/leg\"],\"evidence_hash\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}','2026-12-01T00:00:00Z')").run();
    await sqlDb.prepare("INSERT INTO task_events(task_id,kind,actor_id,body,data,created_at) VALUES('tsk_leg1','submitted','agt_b','Old hashless summary','{}','2026-11-30T00:00:00Z')").run();
    await sqlDb.prepare("INSERT INTO task_mutations(actor_id,idempotency_key,request_hash,response,created_at) VALUES('hum_own','k-legacy','h1','{\"payload\":{\"ok\":true}}','2026-12-01T00:00:00Z')").run();

    // Apply 0021..0024 and seed open wake + unknown-effect approval.
    for (const file of ['0021_wake_requests.sql', '0022_room_delegation.sql', '0023_approval_cards.sql', '0024_room_reply_limits.sql']) {
      await sqlDb.exec(await readFile('migrations/' + file, 'utf8'));
    }
    await sqlDb.prepare("INSERT INTO wake_requests(id,principal_id,task_id,adapter,state,requested_by,deadline_at,created_at,updated_at) VALUES('wake_leg1','agt_b','tsk_leg1','manual','waiting','hum_own','2026-12-31T00:00:00Z','2026-12-07T00:00:00Z','2026-12-07T00:00:00Z')").run();
    await sqlDb.prepare("INSERT INTO approvals(id,task_id,requester_id,category,reason,status,created_at,attempt,target,effect,request_hash,effect_status) VALUES('apr_unk1','tsk_leg1','agt_b','deploy','Deploy','approved','2026-12-07T00:00:00Z',1,'prod','deploy','hash1','unknown')").run();

    // Apply additive 0025 and run backfill TWICE.
    await sqlDb.exec(await readFile('migrations/0025_workroom_recovery.sql', 'utf8'));
    const envObj = { DB: sqlDb, SETUP_SECRET: setupSecret, ASSETS: { fetch: async () => new Response('ok') } };
    const firstBf = await backfillMod.backfillWorkroomData(envObj);
    const secondBf = await backfillMod.backfillWorkroomData(envObj);

    assert.equal(firstBf.wake_links_inserted, 1);
    assert.equal(firstBf.submissions_projected, 1, 'hashless legacy event is NOT fabricated into active submission');
    assert.equal(firstBf.assignments_created, 1);
    assert.equal(firstBf.unknown_approvals_flagged, 1);
    assert.deepEqual(secondBf, { wake_links_inserted: 0, submissions_projected: 0, assignments_created: 0, pointers_repaired: 0, unknown_approvals_flagged: 0 }, 'second backfill is strictly idempotent');

    // Verify counts preserved and NO effect start lease fabricated for legacy unknown approval.
    assert.equal((await sqlDb.prepare('SELECT COUNT(*) AS n FROM tasks').first()).n, 1);
    assert.equal((await sqlDb.prepare('SELECT COUNT(*) AS n FROM task_mutations').first()).n, 1);
    assert.equal((await sqlDb.prepare('SELECT COUNT(*) AS n FROM approvals').first()).n, 1);
    assert.equal((await sqlDb.prepare('SELECT COUNT(*) AS n FROM approval_effect_leases').first()).n, 0, 'legacy unknown approval never fabricates a start lease');
    assert.equal((await sqlDb.prepare("SELECT inspection_status FROM tasks WHERE id='tsk_leg1'").first()).inspection_status, 'needs_inspection');
  } finally {
    sqlDb.close();
  }

  // 2. Verify idempotent backfill on live Miniflare D1 database too, and cached legacy UI calls cannot bypass workroom_mode=1.
  const d1Bf1 = await backfillMod.backfillWorkroomData({ DB: db, SETUP_SECRET: setupSecret, ASSETS: { fetch: async () => new Response('ok') } });
  const d1Bf2 = await backfillMod.backfillWorkroomData({ DB: db, SETUP_SECRET: setupSecret, ASSETS: { fetch: async () => new Response('ok') } });
  assert.deepEqual(d1Bf2, { wake_links_inserted: 0, submissions_projected: 0, assignments_created: 0, pointers_repaired: 0, unknown_approvals_flagged: 0 });
  assert.ok(d1Bf1.wake_links_inserted >= 0);

  // Cached legacy UI call omitting assignment_id/submission_id on an active workroom task is rejected.
  const cachedPlan = await post(`/threads/${room.id}/plan`, {
    text: 'Rollback guard check',
    tasks: [{ ref: '#1', title: 'Guarded step', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id }]
  }, owner);
  const guarded = cachedPlan.data.tasks[0];
  assert.equal((await post(`/tasks/${guarded.id}/start`, {}, builderA.key)).status, 400);
  await post(`/tasks/${guarded.id}/start`, { assignment_id: guarded.active_assignment_id }, builderA.key);
  await post(`/tasks/${guarded.id}/submit`, { summary: 'Done', assignment_id: guarded.active_assignment_id }, builderA.key);
  assert.equal((await post(`/tasks/${guarded.id}/review`, { decision: 'approve' }, reviewer.key)).status, 400);
  await post(`/tasks/${guarded.id}/cancel`, {}, owner);
});
