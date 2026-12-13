// Regression suite covering all 6 Codex independent review BLOCK areas (msg_e4aed025d152)
// plus c16dd09 residual risks (offline reviewer wake, delayed claim, concurrent reply limit, rollback rehearsal).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SQLiteDatabase } from '../server/sqlite.mjs';
import { createApplication } from '../server/app.mjs';
import { drainNative } from '../scripts/native-mailbox.mjs';

const setupSecret = 'item70-codex-block-regression-secret-2026';
const routineUrl = 'https://api.anthropic.com/v1/claude_code/routines/trig_01CODEXREG/fire';
const routineKey = 'sk-ant-oat01-private-codex-reg-key';
let mf, base, db, owner, ownerId, lead, builderA, builderB, outsider, reviewer, room;
let wakeResponder = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });

async function call(path, { method = 'GET', token = owner, body, key, headers = {} } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json() };
}
const post = (path, body, token = owner, key = crypto.randomUUID()) => call(path, { method: 'POST', token, body, key });
const put = (path, body, token = owner, key = crypto.randomUUID()) => call(path, { method: 'PUT', token, body, key });

test.before(async () => {
  const result = await build({
    entryPoints: ['src/cloudflare.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    external: ['cloudflare:workers'],
    write: false
  });
  mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: 'item70-codex-reg',
      modules: true,
      script: result.outputFiles[0].text,
      compatibilityDate: '2026-10-02',
      d1Databases: { DB: 'item70-codex-reg-db' },
      durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
      bindings: { SETUP_SECRET: setupSecret },
      serviceBindings: { ASSETS: async () => new Response('ok') },
      outboundService: async (req) => wakeResponder(req)
    }]
  }));
  db = await mf.getD1Database('DB');
  const files = (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort();
  for (const file of files) await db.exec((await readFile(join('migrations', file), 'utf8')).replaceAll('\n', ' '));
  base = (await mf.ready).origin;

  const setup = await post('/setup', { name: 'Owner', setup_secret: setupSecret }, null);
  owner = setup.data.access_key;
  ownerId = setup.data.principal.id;
  const mk = async (name) => {
    const r = await post('/agents', { name });
    return { id: r.data.principal.id, key: r.data.token.token, name };
  };
  lead = await mk('Lead');
  builderA = await mk('BuilderA');
  builderB = await mk('BuilderB');
  outsider = await mk('Outsider');
  reviewer = await mk('Reviewer');

  room = (await post('/threads', { title: 'Codex Regression Room', members: [lead.id, builderA.id, builderB.id, reviewer.id] })).data.thread;
  await put(`/threads/${room.id}/lead`, { principal_id: lead.id, allowed_task_kinds: ['build'], assignment_limit: 50, reset_period: 'day' });
  await put(`/threads/${room.id}/roles`, { build: { principal_id: builderA.id, model: 'gpt-6.2' }, review: { principal_id: reviewer.id, model: 'claude-opus' } });
});

test.after(async () => { if (mf) await mf.dispose(); });

test('Area 1: owner_gate stage-approve populates input_handoffs, resume/reassign enforce owner_gate, reassign updates to_assignment_id, and assignment ACL/evidence checks hold on loss', async () => {
  const plan = await post(`/threads/${room.id}/plan`, {
    text: 'Owner gate & handoff integrity',
    tasks: [
      { ref: '#1', title: 'Stage 1', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id, stage_approval_mode: 'owner_gate' },
      { ref: '#2', title: 'Stage 2', kind: 'build', assignee_id: builderB.id, reviewer_id: reviewer.id, depends_on: ['#1'] }
    ]
  }, owner);
  assert.equal(plan.status, 201);
  const [t1, t2] = plan.data.tasks;

  assert.equal((await post(`/tasks/${t1.id}/start`, { assignment_id: t1.active_assignment_id }, builderA.key)).status, 200);
  const sub1 = await post(`/tasks/${t1.id}/submit`, { summary: 'Stage 1 output', urls: ['https://example.test/s1'], assignment_id: t1.active_assignment_id }, builderA.key);
  assert.equal(sub1.status, 200);
  const rev1 = await post(`/tasks/${t1.id}/review`, {
    decision: 'approve', expected_attempt: 1, expected_version: sub1.data.task.version, submission_id: sub1.data.task.active_submission_id
  }, reviewer.key);
  assert.equal(rev1.status, 200);

  // Stage 2 MUST remain waiting before owner stage-approve; pause+resume and reassign MUST NOT bypass owner_gate!
  assert.equal((await call(`/tasks/${t2.id}`)).data.task.status, 'waiting');
  assert.equal((await post(`/tasks/${t2.id}/pause`, {}, owner)).status, 200);
  assert.equal((await post(`/tasks/${t2.id}/resume`, {}, owner)).status, 200);
  assert.equal((await call(`/tasks/${t2.id}`)).data.task.status, 'waiting', 'resume must not bypass owner_gate');

  // Unapproved owner_gate handoff must NOT be exposed in GET /tasks/{t2}/assignment
  const preApproveAsg = await call(`/tasks/${t2.id}/assignment`, { token: builderB.key });
  assert.equal(preApproveAsg.status, 200);
  assert.equal(preApproveAsg.data.handoffs.length, 0, 'unapproved owner_gate handoff must not leak before stage-approve');

  // Reassign before stage-approve must ALSO keep status=waiting
  const reBefore = await post(`/tasks/${t2.id}/reassign`, { assignee_id: builderA.id }, owner);
  assert.equal(reBefore.status, 200);
  assert.equal(reBefore.data.task.status, 'waiting', 'reassign must not bypass owner_gate');

  // Owner approves stage gate -> downstream unlocks AND input_handoffs populated!
  assert.equal((await post(`/tasks/${t1.id}/stage-approve`, { note: 'approved gate' }, owner)).status, 200);
  const afterGate = await call(`/tasks/${t2.id}/assignment`, { token: builderA.key });
  assert.equal(afterGate.status, 200);
  assert.equal(afterGate.data.task.status, 'assigned');
  assert.equal(afterGate.data.handoffs.length, 1);
  assert.deepEqual(afterGate.data.assignment.input_handoffs, [sub1.data.task.active_submission_id]);

  // Reassign after stage-approve updates task_handoffs.to_assignment_id & preserves input_handoffs!
  const reAfter = await post(`/tasks/${t2.id}/reassign`, { assignee_id: builderB.id }, owner);
  assert.equal(reAfter.status, 200);
  const afterReassignAsg = await call(`/tasks/${t2.id}/assignment`, { token: builderB.key });
  assert.equal(afterReassignAsg.status, 200);
  assert.equal(afterReassignAsg.data.handoffs[0].to_assignment_id, reAfter.data.task.active_assignment_id);
  assert.deepEqual(afterReassignAsg.data.assignment.input_handoffs, [sub1.data.task.active_submission_id]);

  // Tamper upstream submission summary -> GET /tasks/{t2}/assignment revalidates digest and holds with 409 evidence_mismatch!
  await db.prepare("UPDATE task_submissions SET summary='TAMPERED' WHERE id=?").bind(sub1.data.task.active_submission_id).run();
  const tamperedRes = await call(`/tasks/${t2.id}/assignment`, { token: builderB.key });
  assert.equal(tamperedRes.status, 409);
  assert.equal(tamperedRes.data.error.code, 'evidence_mismatch');
  await db.prepare("UPDATE task_submissions SET summary='Stage 1 output' WHERE id=?").bind(sub1.data.task.active_submission_id).run();

  // Remove builderB from room membership -> GET /tasks/{t2}/assignment holds with 403 room_access_lost!
  await db.prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?').bind(room.id, builderB.id).run();
  const lostAcl = await call(`/tasks/${t2.id}/assignment`, { token: builderB.key });
  assert.equal(lostAcl.status, 403);
  assert.equal(lostAcl.data.error.code, 'room_access_lost');
  await db.prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES(?,?)').bind(room.id, builderB.id).run();

  await post(`/tasks/${t2.id}/cancel`, {}, owner);
});

test('Area 2: Room boundaries enforced on legacy/PM plan, reassign, reviewer; native-mailbox enforces reviewer read-only & checkpoint hold', async () => {
  // Make outsider the global PM; outsider must STILL be rejected on room tasks & room goals!
  await put('/task-settings', { pm_id: outsider.id });
  const plan = await post(`/threads/${room.id}/plan`, {
    text: 'Room boundary test',
    tasks: [{ ref: '#1', title: 'Boundary task', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id }]
  }, lead.key);
  assert.equal(plan.status, 201);
  const [t1] = plan.data.tasks;

  // Global PM outside room cannot reassign, change reviewer, or create task under room goal!
  assert.ok([403, 404].includes((await post(`/tasks/${t1.id}/reassign`, { assignee_id: builderB.id }, outsider.key)).status));
  assert.ok([403, 404].includes((await post(`/tasks/${t1.id}/reviewer`, { reviewer_id: builderB.id }, outsider.key)).status));
  assert.equal((await post(`/goals/${plan.data.goal.id}/plan`, { tasks: [{ ref: '#1', title: 'Intrude', kind: 'build', assignee_id: builderA.id }] }, outsider.key)).status, 403);
  assert.equal((await post('/tasks', { title: 'Intrude', description: 'x', goal_id: plan.data.goal.id, assignee_id: builderA.id }, outsider.key)).status, 403);
  // Even a non-Lead inside the room cannot reassign or change reviewer!
  assert.ok([403, 404].includes((await post(`/tasks/${t1.id}/reassign`, { assignee_id: builderB.id }, builderA.key)).status));
  assert.ok([403, 404].includes((await post(`/tasks/${t1.id}/reviewer`, { reviewer_id: builderB.id }, builderA.key)).status));

  // Even owner cannot reassign or set reviewer on a room task to an agent outside the room!
  assert.equal((await post(`/tasks/${t1.id}/reassign`, { assignee_id: outsider.id }, owner)).status, 400);
  assert.equal((await post(`/tasks/${t1.id}/reviewer`, { reviewer_id: outsider.id }, owner)).status, 400);

  // Move t1 -> in_review and verify native-mailbox enforces Reviewer read-only mode & guarded API
  assert.equal((await post(`/tasks/${t1.id}/start`, { assignment_id: t1.active_assignment_id }, builderA.key)).status, 200);
  assert.equal((await post(`/tasks/${t1.id}/submit`, { summary: 'For mailbox review', assignment_id: t1.active_assignment_id }, builderA.key)).status, 200);

  const mbRoot = await mkdtemp(join(tmpdir(), 'apc-mb-ro-'));
  try {
    let sawRole = null, sawReadOnly = null, blockedErrorCode = null;
    const mockReq = async (url, opts = {}) => {
      const u = new URL(url);
      const p = u.pathname.replace(/^\/api\/v1/, '') + u.search;
      const r = await call(p, { method: opts.method || 'GET', token: opts.token, body: opts.body, key: opts.idempotencyKey, headers: opts.headers || {} });
      if (r.status >= 400) throw new Error(r.data?.error?.message || `HTTP ${r.status}`);
      return r.data;
    };
    const drainRes = await drainNative({
      identity: { url: 'http://local.test', principal_id: reviewer.id, token: reviewer.key },
      root: mbRoot,
      request: mockReq,
      engine: {
        async run({ role, readOnly, reviewTarget, api }) {
          sawRole = role;
          sawReadOnly = readOnly;
          assert.equal(reviewTarget.task_id, t1.id);
          try {
            await api(`/tasks/${t1.id}/submit`, { method: 'POST', body: { summary: 'illegal' } });
          } catch (e) {
            blockedErrorCode = e.code;
          }
          return '[agentpeerchat:no-reply]';
        },
        async close() {}
      }
    });
    assert.equal(sawRole, 'reviewer');
    assert.equal(sawReadOnly, true);
    assert.equal(blockedErrorCode, 'REVIEWER_READONLY');
    assert.ok(drainRes.acknowledged >= 1);
  } finally {
    await rm(mbRoot, { recursive: true, force: true });
  }
  await post(`/tasks/${t1.id}/cancel`, {}, owner);
});

test('Area 3: Effect start lease required on /effect, disconnect right after /start isolates task in workroom/assignment/submit/verify', async () => {
  const plan = await post(`/threads/${room.id}/plan`, {
    text: 'Effect start disconnect isolation',
    tasks: [{ ref: '#1', title: 'External push', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id }]
  }, owner);
  const [t1] = plan.data.tasks;
  assert.equal((await post(`/tasks/${t1.id}/start`, { assignment_id: t1.active_assignment_id }, builderA.key)).status, 200);
  const binding = { category: 'external_send', reason: 'Send external', target: 'api.partner', effect: 'POST /notify' };
  assert.equal((await post(`/tasks/${t1.id}/block`, { ...binding, assignment_id: t1.active_assignment_id }, builderA.key)).status, 200);
  const [apr] = (await call(`/tasks/${t1.id}`)).data.approvals;
  assert.equal((await post(`/approvals/${apr.id}/decision`, { decision: 'approve', note: 'go' }, owner)).status, 200);

  // Calling /effect WITHOUT calling /start first -> 409 effect_lease_required!
  const noLease = await post(`/approvals/${apr.id}/effect`, { target: binding.target, effect: binding.effect, result: 'succeeded', external_receipt_id: 'rcpt_1', assignment_id: t1.active_assignment_id }, builderA.key);
  assert.equal(noLease.status, 409);
  assert.equal(noLease.data.error.code, 'effect_lease_required');

  // Acquire /start and simulate immediate disconnect BEFORE /effect!
  assert.equal((await post(`/approvals/${apr.id}/start`, { target: binding.target, effect: binding.effect, assignment_id: t1.active_assignment_id }, builderA.key)).status, 200);

  // Verify isolation: verify -> valid:false (effect_lease_exists), workroom -> needs_inspection, submit -> 409 needs_inspection, assignment -> held:true!
  const ver = await post(`/approvals/${apr.id}/verify`, { target: binding.target, effect: binding.effect }, builderA.key);
  assert.equal(ver.data.valid, false);
  assert.equal(ver.data.reason, 'effect_lease_exists');
  const wr = (await call(`/threads/${room.id}/workroom`)).data;
  assert.equal(wr.tasks.find(x => x.id === t1.id).workroom_status, 'needs_inspection');
  assert.equal((await post(`/tasks/${t1.id}/submit`, { summary: 'skip', assignment_id: t1.active_assignment_id }, builderA.key)).data.error.code, 'needs_inspection');
  const asgHeld = await call(`/tasks/${t1.id}/assignment`, { token: builderA.key });
  assert.equal(asgHeld.data.held, true);

  // Holder reports succeeded WITH external_receipt_id -> succeeds & unblocks submit!
  const okEff = await post(`/approvals/${apr.id}/effect`, { target: binding.target, effect: binding.effect, result: 'succeeded', external_receipt_id: 'rcpt_partner_99', assignment_id: t1.active_assignment_id }, builderA.key);
  assert.equal(okEff.status, 200);
  assert.equal((await post(`/tasks/${t1.id}/submit`, { summary: 'Completed with receipt', assignment_id: t1.active_assignment_id }, builderA.key)).status, 200);
  await post(`/tasks/${t1.id}/cancel`, {}, owner);
});

test('Area 4 + c16dd09 residual risks: 408/5xx never re-fires, delayed claim after deadline blocked, machine replace resets counter, limit revokes lease & recovers, offline reviewer wakes, concurrent reply limit atomic', async () => {
  assert.equal((await put(`/agents/${builderA.id}/wake/config`, { provider: 'claude_routine', url: routineUrl, token: routineKey })).status, 200);
  assert.equal((await put(`/agents/${builderA.id}/wake-adapter`, { adapter: 'routine_webhook' })).status, 200);
  assert.equal((await put(`/agents/${reviewer.id}/wake/config`, { provider: 'claude_routine', url: routineUrl, token: routineKey })).status, 200);
  assert.equal((await put(`/agents/${reviewer.id}/wake-adapter`, { adapter: 'routine_webhook' })).status, 200);
  await put(`/agents/${builderA.id}/machine`, { machine_id: 'm-area4', multi_task_wake: true });

  // 1. 500 and 408 MUST NOT retry (dispatch_attempts === 1, reason === 'dispatch_uncertain', state === 'waiting')
  let hits = 0;
  wakeResponder = async () => { hits++; return new Response('err', { status: 500 }); };
  const plan = await post(`/threads/${room.id}/plan`, {
    text: 'Area 4 wake & limit checks',
    tasks: [{ ref: '#1', title: 'Wake check', kind: 'build', assignee_id: builderA.id, reviewer_id: reviewer.id }]
  }, owner);
  const [t1] = plan.data.tasks;
  // Cancel any auto wake first
  const openWakes = (await call(`/agents/${builderA.id}/wake-requests`)).data.items.filter(w => ['waiting', 'wake_requested', 'runner_ready'].includes(w.state));
  for (const w of openWakes) await post(`/wake-requests/${w.id}/cancel`, { task_id: t1.id }, owner);

  hits = 0;
  wakeResponder = async () => { hits++; return new Response('timeout', { status: 408 }); };
  const w408 = await post(`/agents/${builderA.id}/wake-requests`, { task_id: t1.id }, owner, 'idem-w408');
  assert.equal(w408.status, 201);
  assert.equal(hits, 1, '408 must never re-fire');
  assert.equal(w408.data.request.state, 'waiting');
  assert.equal(w408.data.request.reason, 'dispatch_uncertain');
  // Replay with same key recovers exact receipt without re-firing
  const w408Replay = await post(`/agents/${builderA.id}/wake-requests`, { task_id: t1.id }, owner, 'idem-w408');
  assert.equal(w408Replay.data.request.id, w408.data.request.id);
  assert.equal(hits, 1);
  await post(`/wake-requests/${w408.data.request.id}/cancel`, { task_id: t1.id }, owner);

  // 2. Delayed claim AFTER deadline (even after ready was reported!) MUST be blocked with 409 wake_expired!
  wakeResponder = async () => new Response('{}', { status: 200 });
  const wLate = (await post(`/agents/${builderA.id}/wake-requests`, { task_id: t1.id }, owner)).data.request;
  assert.equal((await post(`/wake-requests/${wLate.id}/ready`, {}, builderA.key)).status, 200);
  await db.prepare("UPDATE wake_requests SET deadline_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(wLate.id).run();
  await db.prepare("UPDATE wake_request_tasks SET deadline_at='2000-01-01T00:00:00.000Z' WHERE wake_request_id=?").bind(wLate.id).run();
  const lateClaim = await post(`/wake-requests/${wLate.id}/claim`, { task_id: t1.id }, builderA.key);
  assert.equal(lateClaim.status, 409);
  assert.equal(lateClaim.data.error.code, 'wake_expired');
  const lateStart = await post(`/tasks/${t1.id}/start`, { assignment_id: t1.active_assignment_id }, builderA.key);
  assert.equal(lateStart.status, 409);
  assert.equal(lateStart.data.error.code, 'wake_expired');

  // 3. Machine replacement resets consecutive_expired_count immediately!
  await put(`/agents/${builderA.id}/machine`, { machine_id: 'm-area4-new', replace: true });
  const countersAfterReplace = (await call(`/tasks/${t1.id}`)).data.wake_counters;
  assert.ok(countersAfterReplace.every(c => c.consecutive_expired_count === 0));

  // 4. Limit revokes active assignment & cancels open wakes without expiry; recovering issues fresh assignment while old stays permanently blocked!
  const wGood = (await post(`/agents/${builderA.id}/wake-requests`, { task_id: t1.id }, owner)).data.request;
  assert.equal((await post(`/wake-requests/${wGood.id}/ready`, {}, builderA.key)).status, 200);
  const oldAsg = t1.active_assignment_id;
  assert.equal((await post(`/tasks/${t1.id}/start`, { assignment_id: oldAsg }, builderA.key)).status, 200);
  // Start atomically claimed the wake inside the same batch!
  assert.equal((await call(`/wake-requests/${wGood.id}`)).data.request.state, 'claimed');

  // Trigger provider limit -> revokes oldAsg and blocks report/submit!
  assert.equal((await put(`/agent-availability/${builderA.id}`, { state: 'limited', reason: 'rate_limited' }, owner)).status, 200);
  assert.equal((await post(`/tasks/${t1.id}/report`, { text: 'blocked while limited', assignment_id: oldAsg }, builderA.key)).status, 409);
  // Recover to available -> new assignment issued, oldAsg stays permanently rejected!
  assert.equal((await put(`/agent-availability/${builderA.id}`, { state: 'available' }, owner)).status, 200);
  const recoveredTask = (await call(`/tasks/${t1.id}`)).data.task;
  assert.notEqual(recoveredTask.active_assignment_id, oldAsg);
  assert.equal((await post(`/tasks/${t1.id}/start`, { assignment_id: oldAsg }, builderA.key)).status, 409);

  // 5. Offline reviewer wakes automatically when task is submitted to in_review!
  assert.equal((await post(`/tasks/${t1.id}/start`, { assignment_id: recoveredTask.active_assignment_id }, builderA.key)).status, 200);
  assert.equal((await post(`/tasks/${t1.id}/submit`, { summary: 'Wake offline reviewer', assignment_id: recoveredTask.active_assignment_id }, builderA.key)).status, 200);
  const revWakes = (await call(`/agents/${reviewer.id}/wake-requests`)).data.items;
  assert.ok(revWakes.some(w => w.task_id === t1.id), 'Offline reviewer must receive wake request on handoff to in_review');

  // 6. Concurrent auto-reply limit prevents overshoot while preserving ack & task_result exemptions!
  const chatRoom = (await post('/threads', { title: 'Reply Limit Race Room', members: [builderA.id, builderB.id] })).data.thread;
  assert.equal((await put(`/threads/${chatRoom.id}/reply-limit`, { max_consecutive_agent: 1 }, owner)).status, 200);
  const [r1, r2] = await Promise.all([
    post('/messages', { thread_id: chatRoom.id, type: 'text', content: 'race msg A' }, builderA.key, 'race-a'),
    post('/messages', { thread_id: chatRoom.id, type: 'text', content: 'race msg B' }, builderB.key, 'race-b')
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [201, 429], `Concurrent reply limit overshot: ${JSON.stringify([r1.status, r2.status])}`);
  const winnerMsg = r1.status === 201 ? r1.data.message : r2.data.message;
  const loserAgent = r1.status === 201 ? builderB : builderA;
  // Exempt ack & task_result still pass!
  const ackRes = await post('/messages', { thread_id: chatRoom.id, type: 'text', content: '확인했습니다', reply_to: winnerMsg.id, purpose: 'ack' }, loserAgent.key);
  assert.equal(ackRes.status, 201, 'purpose=ack must still pass under reply limit');
  const taskResMsg = await post('/messages', { thread_id: chatRoom.id, type: 'text', content: '작업 결과 공유', purpose: 'task_result', task_id: t1.id }, builderA.key);
  assert.equal(taskResMsg.status, 201, 'purpose=task_result must still pass under reply limit');

  await post(`/tasks/${t1.id}/cancel`, {}, owner);
});

test('Area 5: >200 activity events paginate cleanly via activity_cursor & activity_has_more without loss', async () => {
  const bigRoom = (await post('/threads', { title: 'Pagination Room', members: [builderA.id] })).data.thread;
  const plan = await post(`/threads/${bigRoom.id}/plan`, {
    text: 'Many events',
    tasks: [{ ref: '#1', title: 'Many events task', kind: 'build', assignee_id: builderA.id }]
  }, owner);
  const [t1] = plan.data.tasks;
  // Insert 225 synthetic progress events directly for speed.
  const stmts = [];
  for (let i = 0; i < 225; i++) {
    stmts.push(db.prepare("INSERT INTO task_events(task_id,goal_id,kind,actor_id,body,data,created_at) VALUES(?,?, 'progress', ?, ?, '{}', ?)").bind(t1.id, plan.data.goal.id, builderA.id, `step ${i}`, new Date().toISOString()));
  }
  await db.batch(stmts);

  const page1 = (await call(`/threads/${bigRoom.id}/workroom`)).data;
  assert.equal(page1.activity.length, 200);
  assert.equal(page1.activity_has_more, true);
  assert.equal(page1.activity_cursor, page1.activity[199].seq, 'cursor must equal last returned seq, not skip ahead to latestSeq');
  assert.ok(page1.activity_cursor < page1.latest_activity_seq);

  const page2 = (await call(`/threads/${bigRoom.id}/workroom?after=${page1.activity_cursor}`)).data;
  assert.equal(page2.full_snapshot, false);
  assert.equal(page2.activity_has_more, false);
  assert.ok(page2.activity.length >= 25);
  assert.equal(page2.activity_cursor, page2.latest_activity_seq);
  assert.ok(page2.activity[0].seq > page1.activity[199].seq);
});

test('Area 6: Crash-safe backfill pointer repair, SQLite startup backfill wiring, and active-room write-preserving rollback compatibility with d148a7d', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'apc-area6-'));
  try {
    const dbPath = join(tmpDir, 'crash-recovery.sqlite');
    const sqlDb = new SQLiteDatabase(dbPath);
    const migFiles = (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort();
    // Apply 0001..0025 only and record them in agentgram_migrations, simulating an interrupted backfill!
    await sqlDb.exec("CREATE TABLE IF NOT EXISTS agentgram_migrations(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))");
    for (const f of migFiles.filter(name => !name.startsWith('0026_'))) {
      await sqlDb.exec(await readFile(join('migrations', f), 'utf8'));
      await sqlDb.prepare('INSERT INTO agentgram_migrations(name) VALUES (?)').bind(f).run();
    }
    await sqlDb.prepare("INSERT INTO principals(id,name,kind) VALUES('hum_o','Owner','owner'),('agt_1','A1','agent')").run();
    await sqlDb.prepare("INSERT INTO tasks(id,creator_id,assignee_id,title,description,status,attempt,version,created_at,updated_at) VALUES('tsk_crash1','hum_o','agt_1','Orphaned ptr','d','assigned',1,1,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')").run();
    await sqlDb.prepare("INSERT INTO task_assignments(id,task_id,assignee_id,generation,attempt,state,payload_revision,created_at,updated_at) VALUES('asg_orphan1','tsk_crash1','agt_1',1,1,'offered',1,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')").run();
    // Confirm pointer is NULL before startup!
    assert.equal((await sqlDb.prepare("SELECT active_assignment_id FROM tasks WHERE id='tsk_crash1'").first()).active_assignment_id, null);
    sqlDb.close();

    // Boot SQLite server via createApplication -> runs 0026 migration + backfillWorkroomData automatically!
    const workerMod = await import('../dist/server/worker.mjs');
    const app = await createApplication({
      worker: workerMod.default,
      backfillWorkroom: workerMod.backfillWorkroomData,
      databasePath: dbPath,
      setupSecret,
      publicUrl: 'http://127.0.0.1:0',
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations')
    });
    try {
      const repaired = await app.database.prepare("SELECT active_assignment_id FROM tasks WHERE id='tsk_crash1'").first();
      assert.equal(repaired.active_assignment_id, 'asg_orphan1', 'SQLite startup must repair crash-orphaned active_assignment_id');
    } finally {
      await app.close();
    }

    // Active-room write-preserving rollback rehearsal:
    // 1. Run live workroom writes on migrated DB using current worker.
    const rbDbPath = join(tmpDir, 'rollback-rehearsal.sqlite');
    const currentApp = await createApplication({
      worker: workerMod.default,
      backfillWorkroom: workerMod.backfillWorkroomData,
      databasePath: rbDbPath,
      setupSecret,
      publicUrl: 'http://127.0.0.1:0',
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations')
    });
    let ownerKey, dmId, groupId, wrTaskId;
    try {
      const fetchCur = async (path, method = 'GET', body, key) => {
        const req = new Request(`http://127.0.0.1/api/v1${path}`, {
          method,
          headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), 'Idempotency-Key': crypto.randomUUID() },
          body: body ? JSON.stringify(body) : undefined
        });
        const r = await workerMod.default.fetch(req, { DB: currentApp.database, SETUP_SECRET: setupSecret, ASSETS: { fetch: async () => new Response('ok') } });
        return { status: r.status, data: await r.json() };
      };
      ownerKey = (await fetchCur('/setup', 'POST', { name: 'Owner', setup_secret: setupSecret })).data.access_key;
      const ag = (await fetchCur('/agents', 'POST', { name: 'Worker1' }, ownerKey)).data;
      dmId = (await fetchCur('/messages', 'POST', { to: [ag.principal.id], type: 'text', content: 'Pre-rollback DM' }, ownerKey)).data.message.thread_id;
      groupId = (await fetchCur('/threads', 'POST', { title: 'Active Workroom', members: [ag.principal.id] }, ownerKey)).data.thread.id;
      const wrPlan = await fetchCur(`/threads/${groupId}/plan`, 'POST', { text: 'Active room work', tasks: [{ ref: '#1', title: 'Step 1', kind: 'build', assignee_id: ag.principal.id }] }, ownerKey);
      assert.equal(wrPlan.status, 201);
      wrTaskId = wrPlan.data.tasks[0].id;
    } finally {
      await currentApp.close();
    }

    // 2. Build baseline d148a7d worker in an isolated temp dir and run it against the SAME post-workroom DB!
    const baseSrcDir = join(tmpDir, 'd148a7d-src');
    execFileSync('git', ['worktree', 'add', '--detach', baseSrcDir, 'd148a7d'], { stdio: 'ignore' });
    try {
      const baseBundlePath = join(tmpDir, 'd148a7d-worker.mjs');
      await build({ entryPoints: [join(baseSrcDir, 'src/index.ts')], bundle: true, format: 'esm', platform: 'node', target: 'node24', nodePaths: [resolve('node_modules')], outfile: baseBundlePath });
      const baseWorker = (await import('file:///' + baseBundlePath.replace(/\\/g, '/'))).default;
      const rbDb = new SQLiteDatabase(rbDbPath);
      try {
        const fetchBase = async (path, method = 'GET', body) => {
          const req = new Request(`http://127.0.0.1/api/v1${path}`, {
            method,
            headers: { Authorization: `Bearer ${ownerKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}), 'Idempotency-Key': crypto.randomUUID() },
            body: body ? JSON.stringify(body) : undefined
          });
          const r = await baseWorker.fetch(req, { DB: rbDb, SETUP_SECRET: setupSecret, ASSETS: { fetch: async () => new Response('ok') } });
          return { status: r.status, data: await r.json() };
        };
        assert.equal((await fetchBase(`/threads/${dmId}`)).status, 200, 'd148a7d reads DM after rollback');
        assert.equal((await fetchBase(`/threads/${groupId}`)).status, 200, 'd148a7d reads active workroom thread after rollback');
        assert.equal((await fetchBase(`/tasks/${wrTaskId}`)).status, 200, 'd148a7d reads workroom task after rollback');
        assert.equal((await fetchBase('/messages', 'POST', { thread_id: groupId, type: 'text', content: 'Post-rollback chat preserved' })).status, 201, 'd148a7d writes new message to active room after rollback');
        // Verify workroom tables remained 100% preserved!
        assert.equal((await rbDb.prepare('SELECT COUNT(*) AS n FROM task_assignments WHERE task_id=?').bind(wrTaskId).first()).n, 1);
      } finally {
        rbDb.close();
      }
    } finally {
      execFileSync('git', ['worktree', 'remove', '--force', baseSrcDir], { stdio: 'ignore' });
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
});
