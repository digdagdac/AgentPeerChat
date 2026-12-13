import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Isolated P0 regression tests (no production, no real messages) covering:
// 1. Reassign/cancel closes old wake & blocks stale-attempt execution/fence/approvals (A13-16)
// 2. Task-scoped wake claim restriction (A11-12)
// 3. Review bound to current attempt/version/evidence + v1 evidence preservation + reviewer read-only (A01/A05)
// 4. Owner-only manual proxy registration for proxy_agents + recorded_by + Lead forbidden_actions (A18)
// 5. Same-key retry returns original assignment_quota without duplicate charge + message purpose hash 409 (A15/A19)
let mf, base, db, owner, ownerId, pm, lead, builderA, builderB, reviewer, hosted, room;
const outbound = [];
let responder = async () => new Response('{"type":"routine_fire"}', { status: 200 });
const routineUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_01P0FIXTURE/fire';
const routineKey = 'sk-ant-oat01-private-p0-fixture-key';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 12000) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw Error('Condition timed out'); await pause(30); }
}
async function call(path, { key = owner, method = 'GET', body, idem = crypto.randomUUID(), headers = {} } = {}) {
  const response = await fetch(base + '/api/v1' + path, { method,
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), 'Idempotency-Key': idem, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}
const post = (path, body = {}, key = owner, idem, headers) => call(path, { method: 'POST', body, key, ...(idem ? { idem } : {}), ...(headers ? { headers } : {}) });
const put = (path, body, key = owner) => call(path, { method: 'PUT', body, key });
async function agent(name) {
  const created = (await post('/agents', { name })).data;
  return { id: created.principal.id, key: created.token.token };
}
const wakes = async who => (await call(`/agents/${who.id}/wake-requests`)).data.items;
async function configureRoutine(who) {
  assert.equal((await put(`/agents/${who.id}/wake/config`, { provider: 'claude_routine', url: routineUrl, token: routineKey })).status, 200);
  assert.equal((await put(`/agents/${who.id}/wake-adapter`, { adapter: 'routine_webhook' })).status, 200);
}

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'item70-p0', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02', d1Databases: { DB: 'item70-p0-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: 'private-local-item70-p0-secret' },
    serviceBindings: { ASSETS: async () => new Response('assets') },
    outboundService: async request => { outbound.push({ url: request.url, body: await request.json() }); return responder(request); }
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  base = (await mf.ready).origin;
  const setup = (await post('/setup', { name: 'Owner', setup_secret: 'private-local-item70-p0-secret' }, null)).data;
  owner = setup.access_key; ownerId = setup.principal.id;
  pm = await agent('PM Agent');
  lead = await agent('Room Lead');
  builderA = await agent('Builder A');
  builderB = await agent('Builder B');
  reviewer = await agent('Reviewer');
  hosted = await agent('Vooy Unlinked');
  assert.equal((await put('/task-settings', { pm_id: pm.id, proxy_agents: [hosted.id], daily_task_cap: 100 })).status, 200);
  room = (await post('/threads', { title: 'P0 Workroom', members: [pm.id, lead.id, builderA.id, builderB.id, reviewer.id, hosted.id] })).data.thread;
  assert.equal((await put(`/threads/${room.id}/lead`, { principal_id: lead.id, allowed_task_kinds: ['build', 'fix'], assignment_limit: 2, reset_period: 'day' })).status, 200);
  assert.equal((await put(`/threads/${room.id}/roles`, { build: { principal_id: builderA.id, model: 'gpt-6.2' }, review: { principal_id: reviewer.id, model: 'claude-opus' } })).status, 200);
  await configureRoutine(builderA);
  await configureRoutine(builderB);
});
after(async () => { await mf?.dispose(); });

test('P0-1: reassign cancels old open wake, preserves monotonic attempt, supersedes old approvals, and blocks stale attempts & receiver leases', async () => {
  const created = await post('/tasks', { title: 'Handoff guard', description: 'check', assignee_id: builderA.id, reviewer_id: reviewer.id }, owner);
  assert.equal(created.status, 201);
  const task = created.data.task;
  const oldWake = await until(async () => (await wakes(builderA)).find(w => w.task_id === task.id && w.state === 'wake_requested'));

  // Reassign before start: old wake is cancelled immediately, old assignee cannot ready/claim or revive via inbox.
  const reassigned1 = await post(`/tasks/${task.id}/reassign`, { assignee_id: builderB.id, note: 'Switch to B' }, owner);
  assert.equal(reassigned1.status, 200);
  const cancelledWake = (await call(`/wake-requests/${oldWake.id}`)).data.request;
  assert.equal(cancelledWake.state, 'cancelled');
  assert.equal(cancelledWake.reason, 'reassigned');
  assert.ok(cancelledWake.closed_at);
  assert.equal((await post(`/wake-requests/${oldWake.id}/ready`, {}, builderA.key)).status, 409);
  assert.equal((await post(`/wake-requests/${oldWake.id}/claim`, {}, builderA.key)).status, 409);
  assert.equal((await call('/inbox', { key: builderA.key })).status, 200);
  assert.equal((await call(`/wake-requests/${oldWake.id}`)).data.request.state, 'cancelled');

  // New assignee B wakes, starts, gets an approval card, and is then reassigned back to A -> attempt increments to 2 and approval is superseded.
  const bWake = await until(async () => (await wakes(builderB)).find(w => w.task_id === task.id && w.state === 'wake_requested'));
  assert.equal((await post(`/wake-requests/${bWake.id}/ready`, {}, builderB.key)).status, 200);
  assert.equal((await post(`/tasks/${task.id}/start`, {}, builderB.key)).status, 200);
  const binding = { category: 'deploy', reason: 'Deploy staging', target: 'staging', effect: 'deploy v1' };
  assert.equal((await post(`/tasks/${task.id}/block`, binding, builderB.key)).status, 200);
  const [card] = (await call(`/tasks/${task.id}`)).data.approvals;
  assert.equal((await post(`/approvals/${card.id}/decision`, { decision: 'approve' }, owner)).status, 200);
  assert.equal((await post(`/approvals/${card.id}/verify`, { target: binding.target, effect: binding.effect }, builderB.key)).data.valid, true);

  const reassigned2 = await post(`/tasks/${task.id}/reassign`, { assignee_id: builderA.id, note: 'Back to A' }, owner);
  assert.equal(reassigned2.status, 200);
  assert.equal(reassigned2.data.task.attempt, 2);

  // Old assignee B cannot report/submit/fail/block/amend/effect, and its attempt-1 approval is superseded.
  assert.equal((await post(`/tasks/${task.id}/report`, { text: 'late report' }, builderB.key)).status, 404);
  assert.equal((await post(`/tasks/${task.id}/submit`, { summary: 'late submit' }, builderB.key)).status, 404);
  assert.equal((await post(`/approvals/${card.id}/verify`, { target: binding.target, effect: binding.effect }, builderB.key)).data.valid, false);
  assert.equal((await post(`/approvals/${card.id}/effect`, { target: binding.target, effect: binding.effect, result: 'succeeded' }, builderB.key)).status, 403);

  // Reassigning again while assigned must NEVER regress attempt from 2 back to 1.
  const reassigned3 = await post(`/tasks/${task.id}/reassign`, { assignee_id: builderA.id, note: 'Keep attempt monotonic' }, owner);
  assert.equal(reassigned3.status, 200);
  assert.equal(reassigned3.data.task.attempt, 2);

  // Stale expected_attempt is rejected even for the active assignee.
  assert.equal((await post(`/tasks/${task.id}/start`, { expected_attempt: 1 }, builderA.key)).data.error.code, 'attempt_conflict');
  const startedA = await post(`/tasks/${task.id}/start`, { expected_attempt: 2 }, builderA.key);
  assert.equal(startedA.status, 200);
  assert.equal((await post(`/tasks/${task.id}/report`, { text: 'stale', expected_attempt: 1 }, builderA.key)).data.error.code, 'attempt_conflict');
  assert.equal((await post(`/tasks/${task.id}/submit`, { summary: 'stale', expected_attempt: 1 }, builderA.key)).data.error.code, 'attempt_conflict');

  // Stale receiver lease fence blocks task and wake mutations with 409 receiver_lease_lost.
  const lease1 = await post('/receiver/lease', { holder: 'holder_one_12345678' }, builderA.key);
  assert.equal(lease1.data.acquired, true);
  assert.equal((await post(`/tasks/${task.id}/report`, { text: 'live lease', expected_attempt: 2 }, builderA.key, undefined, { 'X-AgentPeerChat-Receiver': lease1.data.fence })).status, 200);
  await db.prepare('UPDATE receiver_leases SET expires_at=0 WHERE principal_id=?').bind(builderA.id).run();
  const lease2 = await post('/receiver/lease', { holder: 'holder_two_12345678' }, builderA.key);
  assert.equal(lease2.data.acquired, true);
  const fencedReport = await post(`/tasks/${task.id}/report`, { text: 'stale lease', expected_attempt: 2 }, builderA.key, undefined, { 'X-AgentPeerChat-Receiver': lease1.data.fence });
  assert.equal(fencedReport.status, 409);
  assert.equal(fencedReport.data.error.code, 'receiver_lease_lost');
  const fencedSubmit = await post(`/tasks/${task.id}/submit`, { summary: 'stale lease', expected_attempt: 2 }, builderA.key, undefined, { 'X-AgentPeerChat-Receiver': lease1.data.fence });
  assert.equal(fencedSubmit.status, 409);
  assert.equal(fencedSubmit.data.error.code, 'receiver_lease_lost');
  const fencedWake = await post('/wake-requests/ready', {}, builderA.key, undefined, { 'X-AgentPeerChat-Receiver': lease1.data.fence });
  assert.equal(fencedWake.status, 409);
  assert.equal(fencedWake.data.error.code, 'receiver_lease_lost');

  // Clean up lease & cancel task; task cancel also closes any open wake.
  assert.equal((await call('/receiver/lease', { method: 'DELETE', key: builderA.key, body: { holder: 'holder_two_12345678', fence: lease2.data.fence } })).status, 200);
  const cancelTask = (await post('/tasks', { title: 'Cancel wake', description: 'x', assignee_id: builderB.id }, owner)).data.task;
  const openCancelWake = await until(async () => (await wakes(builderB)).find(w => w.task_id === cancelTask.id && w.state === 'wake_requested'));
  assert.equal((await post(`/tasks/${cancelTask.id}/cancel`, {}, owner)).status, 200);
  assert.equal((await call(`/wake-requests/${openCancelWake.id}`)).data.request.state, 'cancelled');
  assert.equal((await call(`/wake-requests/${openCancelWake.id}`)).data.request.reason, 'task_cancelled');
  assert.equal((await post(`/tasks/${task.id}/cancel`, {}, owner)).status, 200);
});

test('P0-2: wake claim is scoped per task (starting another task never claims a different task wake; claim rejects task_mismatch and inactive tasks)', async () => {
  const t1 = (await post('/tasks', { title: 'Task 1 wake', description: 'x', assignee_id: builderA.id }, owner)).data.task;
  const w1 = await until(async () => (await wakes(builderA)).find(w => w.task_id === t1.id && w.state === 'wake_requested'));
  assert.equal((await post(`/wake-requests/${w1.id}/ready`, {}, builderA.key)).data.request.state, 'runner_ready');

  // Create a second task for the same agent while w1 (bound to t1) is open and ready.
  const t2 = (await post('/tasks', { title: 'Task 2 independent', description: 'x', assignee_id: builderA.id }, owner)).data.task;
  // Starting t2 must NOT claim w1 (which belongs to t1).
  assert.equal((await post(`/tasks/${t2.id}/start`, {}, builderA.key)).status, 200);
  assert.equal((await call(`/wake-requests/${w1.id}`)).data.request.state, 'runner_ready', 'starting t2 must not claim t1 wake');

  // Explicit claim on w1 with wrong task_id fails with 409 task_mismatch.
  const wrongClaim = await post(`/wake-requests/${w1.id}/claim`, { task_id: t2.id }, builderA.key);
  assert.equal(wrongClaim.status, 409);
  assert.equal(wrongClaim.data.error.code, 'task_mismatch');
  assert.equal((await call(`/wake-requests/${w1.id}`)).data.request.state, 'runner_ready');

  // Pausing t1 blocks claiming w1 until resumed.
  assert.equal((await post(`/tasks/${t1.id}/pause`, {}, owner)).status, 200);
  assert.equal((await post(`/wake-requests/${w1.id}/claim`, { task_id: t1.id }, builderA.key)).status, 409);
  assert.equal((await post(`/tasks/${t1.id}/resume`, {}, owner)).status, 200);

  // Starting t1 claims w1.
  assert.equal((await post(`/tasks/${t1.id}/start`, {}, builderA.key)).status, 200);
  assert.equal((await call(`/wake-requests/${w1.id}`)).data.request.state, 'claimed');

  // Wake expiry on t3 never auto-reassigns and only blocks t3, not unrelated tasks.
  const t3 = (await post('/tasks', { title: 'Expired wake task', description: 'x', assignee_id: builderB.id }, owner)).data.task;
  const w3 = await until(async () => (await wakes(builderB)).find(w => w.task_id === t3.id && w.state === 'wake_requested'));
  await db.prepare("UPDATE wake_requests SET deadline_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(w3.id).run();
  assert.equal((await call(`/wake-requests/${w3.id}`)).data.request.state, 'expired');
  assert.equal((await call(`/tasks/${t3.id}`)).data.task.assignee_id, builderB.id, 'wake expiry never auto-reassigns');
  assert.equal((await post(`/tasks/${t3.id}/start`, {}, builderB.key)).data.error.code, 'wake_expired');

  for (const t of [t1, t2, t3]) assert.equal((await post(`/tasks/${t.id}/cancel`, {}, owner)).status, 200);
});

test('P0-3: review binds to current attempt/version/evidence, preserves v1 evidence across rework, and enforces reviewer read-only even for PM', async () => {
  const goal = (await post('/goals', { text: 'P0 review integrity' }, owner)).data.goal;
  // Assign PM itself as the reviewer to verify PM cannot bypass reviewer read-only.
  const task = (await post('/tasks', { goal_id: goal.id, title: 'Write policy', description: 'x', assignee_id: builderA.id, reviewer_id: pm.id }, pm.key)).data.task;

  // Reviewer (even though PM) cannot reassign, swap reviewer, start, or proxy-submit.
  assert.equal((await post(`/tasks/${task.id}/reassign`, { assignee_id: builderB.id }, pm.key)).data.error.code, 'reviewer_readonly');
  assert.equal((await post(`/tasks/${task.id}/reviewer`, { reviewer_id: reviewer.id }, pm.key)).data.error.code, 'reviewer_readonly');
  assert.equal((await post(`/tasks/${task.id}/start`, {}, pm.key)).data.error.code, 'reviewer_readonly');

  // Builder starts and submits v1 with evidence URLs.
  await post(`/tasks/${task.id}/start`, {}, builderA.key);
  const v1Urls = ['https://example.test/v1/doc', 'https://example.test/v1/test-log'];
  const sub1 = await post(`/tasks/${task.id}/submit`, { summary: 'Draft v1', urls: v1Urls, expected_attempt: 1 }, builderA.key);
  assert.equal(sub1.status, 200);
  const v1Version = sub1.data.task.version;
  const detail1 = (await call(`/tasks/${task.id}`)).data;
  const sub1Event = detail1.events.filter(e => e.kind === 'submitted').at(-1);
  assert.equal(sub1Event.data.attempt, 1);
  assert.equal(sub1Event.data.version, v1Version);
  assert.deepEqual(sub1Event.data.urls, v1Urls);
  assert.match(sub1Event.data.evidence_hash, /^[a-f0-9]{64}$/);
  const v1Hash = sub1Event.data.evidence_hash;

  // Reviewer requests changes bound to v1.
  const changes = await post(`/tasks/${task.id}/review`, {
    decision: 'changes', note: 'Missing operating hours evidence',
    expected_attempt: 1, expected_version: v1Version, expected_evidence_hash: v1Hash
  }, pm.key);
  assert.equal(changes.status, 200);
  assert.equal(changes.data.task.attempt, 2);
  assert.equal(changes.data.task.status, 'in_progress');

  // Builder submits v2 with updated evidence.
  const v2Urls = ['https://example.test/v2/doc', 'https://example.test/v2/hours'];
  const sub2 = await post(`/tasks/${task.id}/submit`, { summary: 'Revised v2 with hours', urls: v2Urls, expected_attempt: 2 }, builderA.key);
  assert.equal(sub2.status, 200);
  const v2Version = sub2.data.task.version;

  // Verify v1 summary, URLs, attempt, version, and hash are preserved alongside v2.
  const detail2 = (await call(`/tasks/${task.id}`)).data;
  const submittedEvents = detail2.events.filter(e => e.kind === 'submitted');
  assert.equal(submittedEvents.length, 2);
  assert.equal(submittedEvents[0].body, 'Draft v1');
  assert.deepEqual(submittedEvents[0].data.urls, v1Urls);
  assert.equal(submittedEvents[0].data.attempt, 1);
  assert.equal(submittedEvents[0].data.evidence_hash, v1Hash);
  assert.equal(submittedEvents[1].body, 'Revised v2 with hours');
  assert.deepEqual(submittedEvents[1].data.urls, v2Urls);
  assert.equal(submittedEvents[1].data.attempt, 2);
  const v2Hash = submittedEvents[1].data.evidence_hash;
  assert.notEqual(v2Hash, v1Hash);

  // Stale review bound to v1 attempt, version, or evidence hash MUST fail with 409.
  assert.equal((await post(`/tasks/${task.id}/review`, { decision: 'approve', expected_attempt: 1 }, pm.key)).data.error.code, 'attempt_conflict');
  assert.equal((await post(`/tasks/${task.id}/review`, { decision: 'approve', expected_version: v1Version }, pm.key)).data.error.code, 'version_conflict');
  assert.equal((await post(`/tasks/${task.id}/review`, { decision: 'approve', expected_evidence_hash: v1Hash }, pm.key)).data.error.code, 'version_conflict');

  // Review bound to v2 succeeds and records reviewed version & evidence hash.
  const approved = await post(`/tasks/${task.id}/review`, {
    decision: 'approve', note: 'Verified v2',
    expected_attempt: 2, expected_version: v2Version, expected_evidence_hash: v2Hash
  }, pm.key);
  assert.equal(approved.status, 200);
  assert.equal(approved.data.task.status, 'done');
  const finalEvents = (await call(`/tasks/${task.id}`)).data.events;
  const revApproved = finalEvents.find(e => e.kind === 'review_approved');
  assert.equal(revApproved.data.attempt, 2);
  assert.equal(revApproved.data.reviewed_version, v2Version);
  assert.equal(revApproved.data.evidence_hash, v2Hash);
  const revChanges = finalEvents.find(e => e.kind === 'changes_requested');
  assert.equal(revChanges.data.attempt, 1);
  assert.equal(revChanges.data.next_attempt, 2);
  assert.equal(revChanges.data.evidence_hash, v1Hash);
});

test('P0-4: manual proxy registration is owner-only for proxy_agents, records recorded_by, and appears in Lead forbidden_actions', async () => {
  const leadView = (await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead;
  assert.ok(leadView.delegated_policy.forbidden_actions.includes('manual_proxy_submit'));

  const goal = (await post('/goals', { text: 'P0 proxy goal' }, owner)).data.goal;
  const pmHostedTask = (await post('/tasks', { goal_id: goal.id, title: 'PM goal unlinked step', description: 'x', assignee_id: hosted.id, reviewer_id: reviewer.id }, pm.key)).data.task;
  const hostedTask = (await post(`/threads/${room.id}/tasks`, { title: 'Lead room unlinked step', kind: 'build', assignee_id: hosted.id, reviewer_id: reviewer.id }, lead.key)).data.task;
  const autoTask = (await post(`/threads/${room.id}/tasks`, { title: 'Auto bot step', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id }, owner)).data.task;

  // Non-owners with task visibility (PM on goal task, Room Lead on room task, Reviewer) all get 403 owner_only.
  for (const [task, caller] of [[pmHostedTask, pm], [hostedTask, lead], [hostedTask, reviewer]]) {
    const blocked = await post(`/tasks/${task.id}/start`, { on_behalf_of: hosted.id }, caller.key);
    assert.equal(blocked.status, 403, JSON.stringify(blocked.data));
    assert.equal(blocked.data.error.code, 'owner_only');
  }

  // Owner cannot proxy for an auto-connected (non-proxy) agent.
  const nonProxy = await post(`/tasks/${autoTask.id}/start`, { on_behalf_of: builderA.id }, owner);
  assert.equal(nonProxy.status, 409);
  assert.equal(nonProxy.data.error.code, 'proxy_agent_required');

  // Owner proxies start, report, submit for configured proxy_agent and records recorded_by everywhere.
  assert.equal((await post(`/tasks/${hostedTask.id}/start`, { on_behalf_of: hosted.id }, owner)).status, 200);
  assert.equal((await post(`/tasks/${hostedTask.id}/report`, { text: 'Copied answer', on_behalf_of: hosted.id }, owner)).status, 200);
  const sub = await post(`/tasks/${hostedTask.id}/submit`, { summary: 'Final manual answer', urls: ['https://example.test/manual-proof'], on_behalf_of: hosted.id }, owner);
  assert.equal(sub.status, 200);
  assert.equal(sub.data.task.status, 'in_review');

  const events = (await call(`/tasks/${hostedTask.id}`)).data.events;
  for (const kind of ['started', 'progress', 'submitted']) {
    const ev = events.find(e => e.kind === kind);
    assert.equal(ev.data.recorded_by, ownerId, `${kind} must record recorded_by`);
    assert.equal(ev.data.proxy_by, ownerId);
    assert.equal(ev.data.author, hosted.id);
  }
  const subEv = events.find(e => e.kind === 'submitted');
  assert.deepEqual(subEv.data.urls, ['https://example.test/manual-proof']);
  assert.equal(subEv.data.attempt, 1);

  assert.equal((await post(`/tasks/${pmHostedTask.id}/cancel`, {}, owner)).status, 200);
  assert.equal((await post(`/tasks/${autoTask.id}/cancel`, {}, owner)).status, 200);
});

test('P0-5: same-key retry restores exact original assignment_quota without duplicate charge (sequential & concurrent), and message purpose/task_id conflicts return 409', async () => {
  await db.prepare('UPDATE room_leads SET assignment_limit=2,assignment_used=0 WHERE thread_id=?').bind(room.id).run();
  const srcMsg = (await post('/messages', { thread_id: room.id, type: 'text', content: 'Please create room tasks.' }, owner, 'p0-src-msg')).data.message;
  const reqBody = { title: 'Quota task 1', kind: 'build', source_message_id: srcMsg.id, assignee_id: builderA.id };
  const first = await post(`/threads/${room.id}/tasks`, reqBody, lead.key, 'p0-quota-key-1');
  assert.equal(first.status, 201);
  assert.equal(first.data.assignment_quota.limit, 2);
  assert.equal(first.data.assignment_quota.remaining, 1);

  // Consume the last remaining quota with a second task (remaining -> 0).
  const second = await post(`/threads/${room.id}/tasks`, { title: 'Quota task 2', kind: 'fix', source_message_id: srcMsg.id, assignee_id: builderB.id }, lead.key, 'p0-quota-key-2');
  assert.equal(second.status, 201);
  assert.equal(second.data.assignment_quota.remaining, 0);

  // Replay of key 1 AFTER quota reached 0 must still return original receipt (remaining: 1), not 429 and not missing assignment_quota!
  const replay1 = await post(`/threads/${room.id}/tasks`, reqBody, lead.key, 'p0-quota-key-1');
  assert.equal(replay1.status, 200);
  assert.deepEqual(replay1.data, first.data);
  assert.equal((await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining, 0);

  // Changed body with same key returns 409 idempotency_conflict.
  const conflict = await post(`/threads/${room.id}/tasks`, { ...reqBody, title: 'Mutated body' }, lead.key, 'p0-quota-key-1');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, 'idempotency_conflict');

  // Concurrent same-key retries on the LAST quota slot: both return identical receipt, quota charged once, never 429.
  assert.equal((await put(`/threads/${room.id}/lead`, { principal_id: lead.id, allowed_task_kinds: ['build', 'fix'], assignment_limit: 1, reset_period: 'none' })).status, 200);
  await db.prepare('UPDATE room_leads SET assignment_used=0 WHERE thread_id=?').bind(room.id).run();
  const raceBody = { title: 'Concurrent same-key task', kind: 'build', source_message_id: srcMsg.id, assignee_id: builderA.id };
  const [r1, r2] = await Promise.all([
    post(`/threads/${room.id}/tasks`, raceBody, lead.key, 'p0-race-same-key'),
    post(`/threads/${room.id}/tasks`, raceBody, lead.key, 'p0-race-same-key')
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 201], JSON.stringify([r1, r2]));
  assert.deepEqual(r1.data, r2.data);
  assert.deepEqual(r1.data.assignment_quota, { limit: 1, remaining: 0, resets_at: null });
  assert.equal((await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining, 0);

  // POST /messages with purpose + task_id hashes them so changing purpose/task_id with same key returns 409.
  const msgOk = await post('/messages', { thread_id: room.id, type: 'text', content: 'Result posted', purpose: 'task_result', task_id: first.data.task.id }, builderA.key, 'p0-purpose-key');
  assert.equal(msgOk.status, 201);
  const msgReplay = await post('/messages', { thread_id: room.id, type: 'text', content: 'Result posted', purpose: 'task_result', task_id: first.data.task.id }, builderA.key, 'p0-purpose-key');
  assert.equal(msgReplay.status, 200);
  assert.equal(msgReplay.data.replayed, true);
  assert.equal(msgReplay.data.message.id, msgOk.data.message.id);
  const msgChangedTask = await post('/messages', { thread_id: room.id, type: 'text', content: 'Result posted', purpose: 'task_result', task_id: second.data.task.id }, builderA.key, 'p0-purpose-key');
  assert.equal(msgChangedTask.status, 409);
  assert.equal(msgChangedTask.data.error.code, 'idempotency_conflict');
  const msgDroppedPurpose = await post('/messages', { thread_id: room.id, type: 'text', content: 'Result posted' }, builderA.key, 'p0-purpose-key');
  assert.equal(msgDroppedPurpose.status, 409);
  assert.equal(msgDroppedPurpose.data.error.code, 'idempotency_conflict');
});
