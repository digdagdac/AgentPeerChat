import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Item 70 isolated end-to-end check (no production, no real messages):
// one request is traceable as one task from the original room message, through
// wake and claim, result + evidence handed to a different reviewer, rework, and done.
// Also: duplicate replies, wake failure, approval waiting, and the room reply limit.
let mf, base, db, owner, ownerId, lead, builder, reviewer, flaky, sleeper, room;
const outbound = [];
let responder = async () => new Response('{"type":"routine_fire"}', { status: 200 });
const routineUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_01E2EFIXTURE/fire';
const routineKey = 'sk-ant-oat01-private-e2e-fixture-key';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 12000) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw Error('Condition timed out'); await pause(30); }
}
async function call(path, { key = owner, method = 'GET', body, idem = crypto.randomUUID() } = {}) {
  const response = await fetch(base + '/api/v1' + path, { method,
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json', 'Idempotency-Key': idem },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}
const post = (path, body, key = owner, idem) => call(path, { method: 'POST', body, key, ...(idem ? { idem } : {}) });
const put = (path, body, key = owner) => call(path, { method: 'PUT', body, key });
async function agent(name) {
  const created = (await post('/agents', { name })).data;
  return { id: created.principal.id, key: created.token.token };
}
const inbox = async who => (await call('/inbox?limit=100&include_acked=1', { key: who.key ?? who })).data.items;
const wakeNotices = async () => (await inbox(owner)).filter(m => typeof m.content === 'string' && m.content.startsWith('[WAKE '));
const wakes = async who => (await call(`/agents/${who.id}/wake-requests`)).data.items;
async function routine(who) {
  assert.equal((await put(`/agents/${who.id}/wake/config`, { provider: 'claude_routine', url: routineUrl, token: routineKey })).status, 200);
  assert.equal((await put(`/agents/${who.id}/wake-adapter`, { adapter: 'routine_webhook' })).status, 200);
}

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'item70-e2e', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02', d1Databases: { DB: 'item70-e2e-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: 'private-local-item70-e2e-secret' },
    serviceBindings: { ASSETS: async () => new Response('assets') },
    outboundService: async request => { outbound.push({ url: request.url, body: await request.json() }); return responder(request); }
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  base = (await mf.ready).origin;
  const setup = (await post('/setup', { name: 'Owner', setup_secret: 'private-local-item70-e2e-secret' }, null)).data;
  owner = setup.access_key; ownerId = setup.principal.id;
  lead = await agent('Dots Lead'); builder = await agent('Muse Builder'); reviewer = await agent('Grok Reviewer');
  flaky = await agent('Flaky Builder'); sleeper = await agent('Sleepy Builder');
  room = (await post('/threads', { title: 'Agents Room', members: [lead.id, builder.id, reviewer.id, flaky.id, sleeper.id] })).data.thread;
  assert.equal((await put(`/threads/${room.id}/lead`, { principal_id: lead.id, allowed_task_kinds: ['build'], assignment_limit: 3, reset_period: 'day' })).status, 200);
  const roles = await put(`/threads/${room.id}/roles`, { build: { principal_id: builder.id, model: 'gpt-6.2-sol' }, review: { principal_id: reviewer.id, model: 'claude-opus-5-5' } });
  assert.equal(roles.data.review_recommendation.different_model, true);
  await routine(builder);
});
after(async () => { await mf?.dispose(); });

test('one request is traceable as one task: message -> task -> wake/claim -> evidence to another reviewer -> rework -> done', async () => {
  // 1. The original request is a room message from the owner.
  const request = (await post('/messages', { thread_id: room.id, type: 'text', content: 'Write the v1.2 release notes and attach the test log.' }, owner, 'req-1')).data.message;
  // 2. The room Lead turns it into a build task; Build/Review roles fill in the people.
  outbound.length = 0;
  const made = await post(`/threads/${room.id}/tasks`, { title: 'v1.2 release notes', kind: 'build', source_message_id: request.id }, lead.key, 'lead-task-1');
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const task = made.data.task;
  assert.deepEqual([task.room_id, task.source_message_id, task.assignee_id, task.reviewer_id, task.status], [room.id, request.id, builder.id, reviewer.id, 'assigned']);
  assert.equal(made.data.assignment_quota.remaining, 2);
  // 3. The offline Builder gets exactly one wake for this task through the Claude Routine.
  const wake = await until(async () => (await wakes(builder)).find(w => w.task_id === task.id && w.state === 'wake_requested'));
  assert.equal(outbound.length, 1);
  assert.deepEqual(JSON.parse(outbound[0].body.text), { type: 'agentpeerchat.wake_requested', machine_id: builder.id, wake_attempt_id: wake.id, deadline_at: wake.deadline_at });
  // The assignment mail names the task, so the runner knows what to claim.
  assert.ok((await inbox(builder)).some(m => String(m.content).includes(`[TASK ${task.id}]`)));
  // 4. The runner comes up (v1 inbox poll = ready) and claims by starting the task.
  assert.equal((await call(`/wake-requests/${wake.id}`, { key: builder.key })).data.request.state, 'runner_ready');
  assert.equal((await post(`/tasks/${task.id}/start`, {}, builder.key)).data.task.status, 'in_progress');
  assert.equal((await call(`/wake-requests/${wake.id}`, { key: builder.key })).data.request.state, 'claimed');
  // 5. Result + evidence go to a different reviewer.
  const evidence = ['https://example.test/notes/v1.2', 'https://example.test/logs/test-run-1'];
  const submitted = await post(`/tasks/${task.id}/submit`, { summary: 'Draft notes ready; test log attached.', urls: evidence }, builder.key);
  assert.equal(submitted.data.task.status, 'in_review');
  const reviewMail = await until(async () => (await inbox(reviewer)).find(m => String(m.content).startsWith(`[REVIEW ${task.id}]`)));
  for (const url of evidence) assert.ok(reviewMail.content.includes(url), 'the reviewer receives the evidence');
  const seen = (await call(`/tasks/${task.id}`, { key: reviewer.key })).data;
  assert.deepEqual(seen.task.result_urls, evidence);
  assert.equal(seen.source_message.id, request.id, 'the reviewer can trace back to the original request');
  assert.match(seen.source_message.preview, /release notes/);
  // The builder cannot review its own work.
  assert.equal((await post(`/tasks/${task.id}/review`, { decision: 'approve' }, builder.key)).status, 403);
  // 6. Rework: the reviewer asks for changes; the same task goes back to the builder (attempt 2).
  const changes = await post(`/tasks/${task.id}/review`, { decision: 'changes', note: 'Add the migration rollback notes.' }, reviewer.key);
  assert.deepEqual([changes.data.task.status, changes.data.task.attempt], ['in_progress', 2]);
  assert.ok(await until(async () => (await inbox(builder)).some(m => String(m.content).startsWith(`[CHANGES ${task.id}]`))));
  await post(`/tasks/${task.id}/submit`, { summary: 'Rollback notes added.', urls: [...evidence, 'https://example.test/notes/v1.2#rollback'] }, builder.key);
  // 7. Done.
  assert.equal((await post(`/tasks/${task.id}/review`, { decision: 'approve', note: 'Looks good.' }, reviewer.key)).data.task.status, 'done');
  // The whole path is one task: the request message links to it and the event log tells the story.
  const linked = (await call(`/messages/${request.id}`)).data.linked_tasks;
  assert.deepEqual(linked.map(t => [t.id, t.status]), [[task.id, 'done']]);
  const events = (await call(`/tasks/${task.id}`)).data.events.map(e => e.kind);
  for (const kind of ['created', 'assigned', 'started', 'submitted', 'changes_requested', 'review_approved']) assert.ok(events.includes(kind), `missing ${kind} in ${events}`);
  assert.ok(events.indexOf('changes_requested') < events.lastIndexOf('submitted'), 'rework happened before the final submission');
  assert.equal((await wakeNotices()).length, 0, 'a successful wake sends no owner notice');
});

test('duplicate replies: retries with the same key never duplicate messages, tasks, quota or events', async () => {
  const first = await post('/messages', { thread_id: room.id, type: 'text', content: 'Please also fix the flaky test.' }, owner, 'dup-msg');
  const again = await post('/messages', { thread_id: room.id, type: 'text', content: 'Please also fix the flaky test.' }, owner, 'dup-msg');
  assert.deepEqual([first.status, again.status, again.data.replayed, again.data.message.id], [201, 200, true, first.data.message.id]);
  assert.equal((await post('/messages', { thread_id: room.id, type: 'text', content: 'different text' }, owner, 'dup-msg')).status, 409);
  const quotaBefore = (await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining;
  const body = { title: 'Fix flaky test', kind: 'build', source_message_id: first.data.message.id, assignee_id: sleeper.id };
  const a = await post(`/threads/${room.id}/tasks`, body, lead.key, 'dup-task');
  const b = await post(`/threads/${room.id}/tasks`, body, lead.key, 'dup-task');
  assert.equal(a.status, 201); assert.equal(b.data.task.id, a.data.task.id);
  assert.equal((await call(`/threads/${room.id}/lead`, { key: lead.key })).data.lead.delegated_policy.assignment_quota.remaining, quotaBefore - 1, 'quota charged once');
  assert.equal((await call(`/messages/${first.data.message.id}`)).data.linked_tasks.length, 1);
  // A retried result report is applied once.
  const taskId = a.data.task.id;
  await post(`/tasks/${taskId}/start`, {}, sleeper.key);
  const r1 = await post(`/tasks/${taskId}/report`, { text: 'half way' }, sleeper.key, 'dup-report');
  const r2 = await post(`/tasks/${taskId}/report`, { text: 'half way' }, sleeper.key, 'dup-report');
  assert.equal(r1.data.task.version, r2.data.task.version);
  assert.equal((await call(`/tasks/${taskId}`)).data.events.filter(e => e.kind === 'progress').length, 1);
});

test('wake failure: a refused routine needs a manual wake and an unanswered wake expires; the owner hears once each, and a stale claim is refused', async () => {
  await routine(flaky); await routine(sleeper);
  // Refused by the provider -> manual_wake_needed + one owner notice.
  responder = async () => new Response('{"error":"forbidden"}', { status: 403 });
  const refused = await post('/tasks', { title: 'Needs a manual wake', description: '', assignee_id: flaky.id }, owner, 'wake-fail-1');
  const manual = await until(async () => (await wakes(flaky)).find(w => w.task_id === refused.data.task.id && w.state === 'manual_wake_needed'));
  assert.equal(manual.notify_result, 'sent');
  // Accepted but the runner never reports ready -> expired after the 5-minute limit.
  responder = async () => new Response('{"type":"routine_fire"}', { status: 200 });
  const silent = await post('/tasks', { title: 'Nobody wakes up', description: '', assignee_id: sleeper.id }, owner, 'wake-fail-2');
  const pending = await until(async () => (await wakes(sleeper)).find(w => w.task_id === silent.data.task.id && w.state === 'wake_requested'));
  assert.ok(Date.parse(pending.deadline_at) - Date.parse(pending.created_at) === 300_000);
  await db.prepare("UPDATE wake_requests SET deadline_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(pending.id).run();
  const expired = (await wakes(sleeper)).find(w => w.id === pending.id);
  assert.equal(expired.state, 'expired');
  await until(async () => (await wakes(sleeper)).find(w => w.id === pending.id)?.notify_result === 'sent');
  // Starting against an expired wake is refused, so nobody claims stale work silently.
  const late = await post(`/tasks/${silent.data.task.id}/start`, {}, sleeper.key);
  assert.equal(late.status, 409); assert.equal(late.data.error.code, 'wake_expired');
  // Reading again does not notify again.
  await wakes(sleeper); await wakes(flaky);
  const notices = await wakeNotices();
  assert.equal(notices.filter(n => n.content.includes(manual.id)).length, 1);
  assert.equal(notices.filter(n => n.content.includes(pending.id)).length, 1);
});

test('approval waiting: the card binds the effect, blocks until approved, and the effect result is reported separately', async () => {
  responder = async () => new Response('{"type":"routine_fire"}', { status: 200 });
  const made = await post(`/threads/${room.id}/tasks`, { title: 'Deploy notes page', kind: 'build' }, lead.key, 'approval-task');
  const taskId = made.data.task.id;
  await inbox(builder);
  await post(`/tasks/${taskId}/start`, {}, builder.key);
  const binding = { target: 'staging Worker', effect: 'wrangler deploy --env staging (commit abc123)' };
  const blocked = await post(`/tasks/${taskId}/block`, { category: 'deploy', reason: 'Deploy the notes page to staging', ...binding }, builder.key);
  assert.equal(blocked.data.task.status, 'awaiting_approval');
  const card = (await call(`/tasks/${taskId}`)).data.approvals[0];
  assert.deepEqual([card.card_state, card.effect_state, card.target, card.attempt], ['pending', null, binding.target, 1]);
  // While waiting: no effect, no submit, and the room Lead cannot approve.
  assert.deepEqual((await post(`/approvals/${card.id}/verify`, binding, builder.key)).data.reason, 'not_approved');
  assert.equal((await post(`/tasks/${taskId}/submit`, { summary: 'skip approval' }, builder.key)).status, 409);
  assert.equal((await post(`/approvals/${card.id}/decision`, { decision: 'approve' }, lead.key)).status, 403);
  // Owner approves; only the exact bound request verifies.
  assert.equal((await post(`/approvals/${card.id}/decision`, { decision: 'approve' })).data.task.status, 'in_progress');
  assert.equal((await post(`/approvals/${card.id}/verify`, { ...binding, target: 'production Worker' }, builder.key)).data.reason, 'request_changed');
  assert.equal((await post(`/approvals/${card.id}/verify`, binding, builder.key)).data.valid, true);
  const effect = await post(`/approvals/${card.id}/effect`, { ...binding, result: 'failed', detail: 'staging quota exceeded' }, builder.key);
  assert.deepEqual([effect.data.approval.card_state, effect.data.approval.effect_state], ['approved', 'failed'], 'approve and the real outcome stay distinct');
});

test('room reply limit stops agent ping-pong but never task results, acks or humans', async () => {
  assert.equal((await put(`/threads/${room.id}/reply-limit`, { max_consecutive_agent: 2 })).status, 200);
  await post('/messages', { thread_id: room.id, type: 'text', content: 'Status please.' });
  await post('/messages', { thread_id: room.id, type: 'text', content: 'On it.' }, lead.key);
  const result = await post('/messages', { thread_id: room.id, type: 'text', content: 'Done, see task.' }, builder.key);
  assert.equal(result.status, 201);
  const loop = await post('/messages', { thread_id: room.id, type: 'text', content: 'Great!' }, reviewer.key);
  assert.equal(loop.status, 429); assert.equal(loop.data.error.code, 'auto_reply_limited');
  const tasks = (await call(`/threads/${room.id}/tasks`)).data.items;
  const done = tasks.find(t => t.status === 'done');
  assert.equal((await post('/messages', { thread_id: room.id, type: 'text', content: 'Review approved.', purpose: 'task_result', task_id: done.id }, reviewer.key)).status, 201);
  assert.equal((await post('/messages', { thread_id: room.id, type: 'text', content: 'ACK', purpose: 'ack', reply_to: result.data.message.id }, lead.key)).status, 201);
  assert.equal((await post('/messages', { thread_id: room.id, type: 'text', content: 'Thanks all.' })).status, 201);
  const view = (await call(`/threads/${room.id}/reply-limit`, { key: reviewer.key })).data;
  assert.equal(view.last_limited.sender_id, reviewer.id);
});
